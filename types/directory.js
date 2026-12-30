'use strict';

/**
 * @fileoverview A Directory is a Fabric market tree of files and directories.
 *
 * Each file is one or more {@link Document}s (a file larger than
 * {@link MAX_DOCUMENT_BYTES} is several parts). Each nested directory is
 * another Directory. The root commits the children with the same
 * domain-separated tree as a document, so a buyer checks the tree before
 * paying for a chunk. Payment uses Bitcoin on the Fabric market.
 */

const crypto = require('crypto');

const Document = require('./document');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');

const DIRECTORY_TYPE = 'Directory';
const MAX_NAME_LENGTH = 255;
const MAX_DEPTH = 32;
const MAX_CHILDREN = 100000;
const EMPTY_LEAF_TEXT = 'Fabric/Directory/empty';
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * @param {string} name
 * @returns {string}
 * @private
 */
function cleanName (name) {
  const text = String(name == null ? '' : name);
  if (!text || text.length > MAX_NAME_LENGTH || text === '.' || text === '..') {
    throw new Error('directory name must be one path segment');
  }
  if (/[\0/\\]/.test(text)) throw new Error('directory name must be one path segment');
  return text;
}

/**
 * @param {*} value
 * @param {string} label
 * @returns {string}
 * @private
 */
function hex64 (value, label) {
  const text = String(value || '').trim().toLowerCase();
  if (!HEX64.test(text)) throw new Error(`${label} must be 64 hex characters`);
  return text;
}

/**
 * @param {*} value
 * @param {string} label
 * @returns {number}
 * @private
 */
function whole (value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label} must be a non-negative integer`);
  return n;
}

/**
 * Leaf hash of one child record. The bytes are the canonical child, not the file.
 * @param {object} child
 * @returns {string}
 * @private
 */
function childLeafHex (child) {
  return crypto.createHash('sha256').update(fabricCanonicalJson(child)).digest('hex');
}

/**
 * @param {object} a
 * @param {object} b
 * @returns {number}
 * @private
 */
function compareChildren (a, b) {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  if (a.kind < b.kind) return -1;
  if (a.kind > b.kind) return 1;
  return (a.part || 0) - (b.part || 0);
}

/**
 * @param {object} child
 * @returns {object}
 * @private
 */
function fileChild (child) {
  const name = cleanName(child.name);
  const merkleRootHex = hex64(child.merkleRootHex, 'merkleRootHex');
  const documentId = hex64(child.documentId || merkleRootHex, 'documentId');
  if (documentId !== merkleRootHex) throw new Error('file documentId is its merkle root');
  const chunkBytes = whole(child.chunkBytes, 'chunkBytes');
  if (chunkBytes < 1) throw new Error('chunkBytes must be at least 1');
  const size = whole(child.size, 'size');
  const fileSize = whole(child.fileSize, 'fileSize');
  const blobCount = whole(child.blobCount, 'blobCount');
  const expected = size === 0 ? 1 : Math.ceil(size / chunkBytes);
  if (blobCount !== expected) throw new Error('blobCount does not match size and chunkBytes');
  return {
    kind: 'file',
    name,
    part: whole(child.part, 'part'),
    parts: whole(child.parts, 'parts'),
    documentId,
    merkleRootHex,
    contentSha256: hex64(child.contentSha256, 'contentSha256'),
    fileSha256: hex64(child.fileSha256, 'fileSha256'),
    size,
    fileSize,
    chunkBytes,
    blobCount
  };
}

/**
 * @param {object} child
 * @returns {object}
 * @private
 */
function directoryChild (child) {
  const merkleRootHex = hex64(child.merkleRootHex, 'merkleRootHex');
  const documentId = hex64(child.documentId || merkleRootHex, 'documentId');
  if (documentId !== merkleRootHex) throw new Error('nested directory documentId is its merkle root');
  return {
    kind: 'directory',
    name: cleanName(child.name),
    documentId,
    merkleRootHex,
    size: whole(child.size, 'size')
  };
}

/**
 * @param {object} child
 * @returns {object}
 * @private
 */
function normalizeChild (child) {
  if (!child || (child.kind !== 'file' && child.kind !== 'directory')) {
    throw new Error('directory child kind must be file or directory');
  }
  return child.kind === 'file' ? fileChild(child) : directoryChild(child);
}

/**
 * Parts of one file name are 0..n-1 and share the file hash and length.
 * @param {object[]} children sorted
 * @private
 */
function assertFileParts (children) {
  /** @type {Map<string, object[]>} */
  const groups = new Map();
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.kind !== 'file') continue;
    const group = groups.get(child.name) || [];
    group.push(child);
    groups.set(child.name, group);
  }
  for (const [name, parts] of groups) {
    const count = parts[0].parts;
    if (count < 1 || parts.length !== count) {
      throw new Error(`${name} declares ${count} parts and lists ${parts.length}`);
    }
    let sum = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.part !== i) throw new Error(`${name} is missing part ${i}`);
      if (part.parts !== count) throw new Error(`${name} parts disagree`);
      if (part.fileSha256 !== parts[0].fileSha256) throw new Error(`${name} part hashes disagree`);
      if (part.fileSize !== parts[0].fileSize) throw new Error(`${name} file sizes disagree`);
      sum += part.size;
    }
    if (sum !== parts[0].fileSize) throw new Error(`${name} part sizes do not add up to the file`);
  }
}

/**
 * A market-tree directory. Constructing checks the root against the children.
 */
class Directory {
  /**
   * @param {object} [record]
   */
  constructor (record = {}) {
    const checked = Directory.verify(record);
    this['@type'] = DIRECTORY_TYPE;
    this.name = checked.name;
    this.merkleRootHex = checked.merkleRootHex;
    this.size = checked.size;
    this.children = checked.children;
  }

  /**
   * Commit children into a directory root.
   * An empty directory has one well-known leaf so the tree still binds a count.
   * @param {object} [opts]
   * @param {string} opts.name
   * @param {object[]} [opts.children]
   * @returns {object}
   */
  static commit (opts = {}) {
    const name = cleanName(opts.name);
    const input = Array.isArray(opts.children) ? opts.children : [];
    if (input.length > MAX_CHILDREN) throw new Error('directory has too many children');
    const children = input.map(normalizeChild).sort(compareChildren);
    const seen = new Set();
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const key = `${child.kind}\0${child.name}\0${child.part || 0}`;
      if (seen.has(key)) throw new Error(`duplicate directory child ${child.name}`);
      seen.add(key);
    }
    assertFileParts(children);
    const kindByName = new Map();
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const previous = kindByName.get(child.name);
      if (previous && previous !== child.kind) {
        throw new Error(`${child.name} is both a file and a directory`);
      }
      kindByName.set(child.name, child.kind);
    }
    const leaves = children.length
      ? children.map(childLeafHex)
      : [crypto.createHash('sha256').update(EMPTY_LEAF_TEXT).digest('hex')];
    let size = 0;
    for (let i = 0; i < children.length; i++) {
      size += children[i].size;
      if (!Number.isSafeInteger(size)) throw new Error('directory size is too large');
    }
    return {
      '@type': DIRECTORY_TYPE,
      name,
      merkleRootHex: Document.rootHexFromBlobHashes(leaves),
      size,
      children
    };
  }

  /**
   * Recompute the root. Throws when the record does not match its children.
   * @param {object} record
   * @returns {object} canonical record
   */
  static verify (record) {
    if (!record || record['@type'] !== DIRECTORY_TYPE) throw new Error('not a Directory');
    const again = Directory.commit({ name: record.name, children: record.children });
    const root = hex64(record.merkleRootHex, 'merkleRootHex');
    if (again.merkleRootHex !== root) throw new Error('directory root does not match its children');
    if (again.size !== whole(record.size, 'size')) throw new Error('directory size does not match its children');
    return again;
  }
}

Directory.TYPE = DIRECTORY_TYPE;
Directory.MAX_DEPTH = MAX_DEPTH;
Directory.EMPTY_LEAF_TEXT = EMPTY_LEAF_TEXT;

module.exports = Directory;
const directoryLibrary = (function () {

/**
 * Build a Directory market tree from files already on disk, and check the
 * library a local Fabric node serves.
 *
 * File bytes stay on disk. The library records each chunk's hash, offset,
 * and Bitcoin payment hash (`Document.blobPaymentHash`). Buyers find those
 * chunks on the Fabric market.
 *
 * @fileoverview Directory library index and chunk reads. The Filesystem state message stores the root.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  DOCUMENT_CHUNK_BYTES,
  HTLC_MINIMUM_SATS,
  MAX_DOCUMENT_BYTES
} = require('../constants');
const Directory = require('./directory');
const Document = require('./document');
const LIBRARY_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Compare two sha256 hex digests without a byte-wise early exit.
 * @param {string} actualHex
 * @param {string} expectedHex
 * @returns {boolean}
 * @private
 */
function sameHash (actualHex, expectedHex) {
  if (!HEX64.test(String(actualHex || '')) || !HEX64.test(String(expectedHex || ''))) return false;
  return crypto.timingSafeEqual(Buffer.from(String(actualHex), 'hex'), Buffer.from(String(expectedHex), 'hex'));
}

/**
 * @param {*} rateSats
 * @returns {number}
 */
function normalizeRate (rateSats) {
  if (rateSats == null || rateSats === '') return 0;
  const rate = Number(rateSats);
  if (!Number.isSafeInteger(rate) || rate < 0) throw new Error('rate must be a whole number of sats');
  if (rate !== 0 && rate < HTLC_MINIMUM_SATS) {
    throw new Error(`per-chunk rate must be 0 (free) or at least ${HTLC_MINIMUM_SATS} sats`);
  }
  return rate;
}

/**
 * @param {*} chunkBytes
 * @returns {number}
 * @private
 */
function normalizeChunk (chunkBytes) {
  const size = chunkBytes == null ? DOCUMENT_CHUNK_BYTES : Number(chunkBytes);
  if (!Number.isSafeInteger(size) || size < 1 || size > DOCUMENT_CHUNK_BYTES) {
    throw new Error(`chunkBytes must be 1..${DOCUMENT_CHUNK_BYTES}`);
  }
  return size;
}

/**
 * @param {number} fd
 * @param {number} start
 * @param {number} end exclusive
 * @param {number} chunkBytes
 * @param {Object} fileHash updated across parts
 * @returns {{ start: number, end: number, size: number, contentSha256: string, blobHashes: string[], blobs: object[] }}
 * @private
 */
function hashPart (fd, start, end, chunkBytes, fileHash) {
  const content = crypto.createHash('sha256');
  const blobHashes = [];
  const blobs = [];
  let offset = start;
  while (offset < end || (end === start && blobs.length === 0)) {
    const size = end === start ? 0 : Math.min(chunkBytes, end - offset);
    const buf = Buffer.alloc(size);
    let got = 0;
    while (got < size) {
      const n = fs.readSync(fd, buf, got, size - got, offset + got);
      if (n === 0) throw new Error('short read while indexing');
      got += n;
    }
    if (size > 0) {
      content.update(buf);
      fileHash.update(buf);
    }
    const blobHashHex = crypto.createHash('sha256').update(buf).digest('hex');
    blobHashes.push(blobHashHex);
    blobs.push({ index: blobs.length, blobHashHex, size, offset });
    offset += size;
    if (end === start) break;
  }
  return {
    start,
    end: offset,
    size: offset - start,
    contentSha256: content.digest('hex'),
    blobHashes,
    blobs
  };
}

/**
 * Split one file into document parts and chunk hashes. Does not keep the bytes.
 * @param {string} filePath
 * @param {object} [opts]
 * @param {number} [opts.chunkBytes]
 * @param {number} [opts.maxDocumentBytes]
 * @param {number} [opts.rateSats]
 * @param {string} [opts.indexedAt]
 * @returns {{ parts: object[] }}
 */
function indexFile (filePath, opts = {}) {
  const chunkBytes = normalizeChunk(opts.chunkBytes);
  const maxDocumentBytes = opts.maxDocumentBytes == null ? MAX_DOCUMENT_BYTES : Number(opts.maxDocumentBytes);
  if (!Number.isSafeInteger(maxDocumentBytes) || maxDocumentBytes < chunkBytes) {
    throw new Error('maxDocumentBytes must be at least one chunk');
  }
  const rateSats = normalizeRate(opts.rateSats);
  const indexedAt = opts.indexedAt || new Date().toISOString();
  const resolved = path.resolve(filePath);
  const fd = fs.openSync(resolved, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${resolved} is not a file`);
    const fileSize = stat.size;
    if (fileSize > Number.MAX_SAFE_INTEGER) throw new Error('file is too large to index');
    const fileHash = crypto.createHash('sha256');
    /** @type {object[]} */
    const raw = [];
    let offset = 0;
    while (offset < fileSize || (fileSize === 0 && raw.length === 0)) {
      const partEnd = Math.min(fileSize, offset + maxDocumentBytes);
      raw.push(hashPart(fd, offset, partEnd, chunkBytes, fileHash));
      offset = raw[raw.length - 1].end;
      if (fileSize === 0) break;
    }
    const fileSha256 = fileHash.digest('hex');
    const name = path.basename(resolved);
    const count = raw.length;
    const parts = raw.map((part, i) => {
      const merkleRootHex = Document.rootHexFromBlobHashes(part.blobHashes);
      const blobs = part.blobs.map((blob) => Object.assign({}, blob, {
        contentHash: Document.blobPaymentHash({
          documentId: merkleRootHex,
          blobIndex: blob.index,
          blobHashHex: blob.blobHashHex
        })
      }));
      const child = {
        kind: 'file',
        name,
        part: i,
        parts: count,
        documentId: merkleRootHex,
        merkleRootHex,
        contentSha256: part.contentSha256,
        fileSha256,
        size: part.size,
        fileSize,
        chunkBytes,
        blobCount: blobs.length
      };
      const span = {
        documentId: merkleRootHex,
        name,
        path: resolved,
        start: part.start,
        end: part.end,
        chunkBytes,
        merkleRootHex,
        contentSha256: part.contentSha256,
        fileSha256,
        size: part.size,
        fileSize,
        part: i,
        parts: count,
        rateSats,
        indexedAt,
        blobs
      };
      return { child, span };
    });
    return { parts };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} dirPath
 * @param {string} name
 * @param {object} opts
 * @param {number} depth
 * @param {object} directories
 * @param {object} documents
 * @returns {object} directory record
 * @private
 */
function indexDirectory (dirPath, name, opts, depth, directories, documents) {
  if (depth > Directory.MAX_DEPTH) throw new Error('directory nested too deeply');
  const entries = fs.readdirSync(dirPath).sort();
  const children = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === '.fabric') continue;
    const full = path.join(dirPath, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`refusing to follow symlink ${entry}`);
    if (stat.isDirectory()) {
      const nested = indexDirectory(full, entry, opts, depth + 1, directories, documents);
      children.push({
        kind: 'directory',
        name: entry,
        documentId: nested.merkleRootHex,
        merkleRootHex: nested.merkleRootHex,
        size: nested.size
      });
    } else if (stat.isFile()) {
      const indexed = indexFile(full, opts);
      for (let p = 0; p < indexed.parts.length; p++) {
        const part = indexed.parts[p];
        if (!documents[part.span.documentId]) documents[part.span.documentId] = part.span;
        children.push(part.child);
      }
    } else {
      throw new Error(`unsupported file type: ${entry}`);
    }
  }
  const directory = Directory.commit({ name, children });
  directories[directory.merkleRootHex] = directory;
  return directory;
}

/**
 * Index a file or directory into a library. Bytes stay where they are.
 * @param {string} root
 * @param {object} [opts]
 * @param {string} [opts.directoryName] name of the root Directory
 * @param {number} [opts.chunkBytes]
 * @param {number} [opts.maxDocumentBytes]
 * @param {number} [opts.rateSats] sats per Fabric chunk (0 = free)
 * @param {object} [opts.ingress] how the bytes were fetched; not part of the tree
 * @returns {object}
 */
function indexPath (root, opts = {}) {
  const resolved = path.resolve(root);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) throw new Error('refusing to follow a symlink');
  const rateSats = normalizeRate(opts.rateSats);
  const indexedAt = new Date().toISOString();
  const fileOpts = Object.assign({}, opts, { rateSats, indexedAt });
  const directories = {};
  const documents = {};
  let directory;
  if (stat.isFile()) {
    const indexed = indexFile(resolved, fileOpts);
    const children = [];
    for (let i = 0; i < indexed.parts.length; i++) {
      documents[indexed.parts[i].span.documentId] = indexed.parts[i].span;
      children.push(indexed.parts[i].child);
    }
    directory = Directory.commit({
      name: opts.directoryName || path.basename(resolved),
      children
    });
    directories[directory.merkleRootHex] = directory;
  } else if (stat.isDirectory()) {
    directory = indexDirectory(
      resolved,
      opts.directoryName || path.basename(resolved),
      fileOpts,
      0,
      directories,
      documents
    );
  } else {
    throw new Error(`${resolved} is not a file or directory`);
  }
  return {
    version: LIBRARY_VERSION,
    rateSats,
    indexedAt,
    directory,
    directories,
    documents,
    ...(opts.ingress ? { ingress: opts.ingress } : {})
  };
}

/**
 * Check a library against its trees and the files it names.
 * Does not re-read chunk bytes; {@link readLibraryBlob} checks a chunk on send.
 * @param {object} library
 * @param {object} [opts]
 * @param {number} [opts.rateSats] replace the stored per-chunk rate
 * @returns {object} canonical library
 */
function prepareLibrary (library, opts = {}) {
  if (!library || library.version !== LIBRARY_VERSION) throw new Error('unreadable document library');
  if (!library.directory || !library.directories || !library.documents) {
    throw new Error('document library is missing its tree');
  }
  const rateSats = normalizeRate(opts.rateSats != null ? opts.rateSats : library.rateSats);
  const directories = {};
  const ids = Object.keys(library.directories);
  for (let i = 0; i < ids.length; i++) {
    const record = Directory.verify(library.directories[ids[i]]);
    if (record.merkleRootHex !== ids[i]) throw new Error('directory id is not its merkle root');
    directories[record.merkleRootHex] = record;
  }
  const root = Directory.verify(library.directory);
  if (!directories[root.merkleRootHex]) throw new Error('library root is not in the directory map');
  const reachable = new Set();
  const pending = [root.merkleRootHex];
  while (pending.length) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    reachable.add(id);
    const record = directories[id];
    if (!record) throw new Error('library root is not in the directory map');
    for (let c = 0; c < record.children.length; c++) {
      const child = record.children[c];
      if (child.kind === 'directory') pending.push(child.documentId);
    }
  }
  for (let i = 0; i < ids.length; i++) {
    if (!reachable.has(ids[i])) throw new Error(`directory ${ids[i]} is not reachable from the library root`);
  }
  /** @type {Set<string>} */
  const referenced = new Set();
  for (let i = 0; i < ids.length; i++) {
    const children = directories[ids[i]].children;
    for (let c = 0; c < children.length; c++) {
      const child = children[c];
      if (child.kind === 'directory') {
        const nested = directories[child.documentId];
        if (!nested) throw new Error(`missing nested directory ${child.name}`);
        if (nested.name !== child.name || nested.size !== child.size) {
          throw new Error(`nested directory ${child.name} does not match its parent entry`);
        }
      } else {
        referenced.add(child.documentId);
        const span = library.documents[child.documentId];
        if (!span) throw new Error(`missing file ${child.name}`);
        if (span.size !== child.size || span.fileSha256 !== child.fileSha256 || span.merkleRootHex !== child.merkleRootHex) {
          throw new Error(`file ${child.name} does not match its span`);
        }
      }
    }
  }
  const documents = {};
  const docIds = Object.keys(library.documents);
  for (let i = 0; i < docIds.length; i++) {
    const span = library.documents[docIds[i]];
    if (!span || span.documentId !== docIds[i]) throw new Error('span id does not match its key');
    if (!referenced.has(span.documentId)) throw new Error(`span ${span.documentId} is not in the tree`);
    if (!HEX64.test(String(span.merkleRootHex || '')) || span.merkleRootHex !== span.documentId) {
      throw new Error('span merkle root is not its document id');
    }
    const hashes = (span.blobs || []).map((blob) => blob.blobHashHex);
    const again = Document.rootHexFromBlobHashes(hashes);
    if (again !== span.merkleRootHex) throw new Error('span blob hashes do not match its root');
    if (!span.path || !path.isAbsolute(span.path)) throw new Error('span path must be absolute');
    const stat = fs.statSync(span.path);
    if (!stat.isFile()) throw new Error(`span path is not a file: ${span.path}`);
    if (stat.size < span.end) throw new Error(`span extends past the end of ${span.path}`);
    const blobs = (span.blobs || []).map((blob, index) => {
      if (blob.index !== index) throw new Error('span blobs are not packed in order');
      const offset = Number(blob.offset);
      const blobSize = Number(blob.size);
      if (!Number.isSafeInteger(offset) || offset < Number(span.start)) {
        throw new Error('blob starts before its span');
      }
      if (!Number.isSafeInteger(blobSize) || blobSize < 0 || offset + blobSize > Number(span.end)) {
        throw new Error('blob extends past its span');
      }
      if (index > 0) {
        const prev = span.blobs[index - 1];
        if (offset !== Number(prev.offset) + Number(prev.size)) {
          throw new Error('span blobs are not contiguous');
        }
      }
      const contentHash = Document.blobPaymentHash({
        documentId: span.documentId,
        blobIndex: index,
        blobHashHex: blob.blobHashHex
      });
      if (blob.contentHash !== contentHash) throw new Error('span payment hash does not match the chunk');
      return Object.assign({}, blob);
    });
    documents[span.documentId] = Object.assign({}, span, { rateSats, blobs });
  }
  if (referenced.size !== docIds.length) throw new Error('directory names a file the library does not hold');
  const out = {
    version: LIBRARY_VERSION,
    rateSats,
    indexedAt: library.indexedAt || null,
    directory: directories[root.merkleRootHex],
    directories,
    documents
  };
  if (library.ingress && typeof library.ingress === 'object') out.ingress = library.ingress;
  return out;
}

/**
 * Read one chunk and check its hash. The payment hash is not this hash:
 * buyers pay `Document.blobPaymentHash` for these bytes.
 * @param {object} span
 * @param {number} blobIndex
 * @returns {Buffer}
 */
function readLibraryBlob (span, blobIndex) {
  const index = Math.round(Number(blobIndex));
  const blob = span && Array.isArray(span.blobs) ? span.blobs[index] : null;
  if (!blob) throw new Error('blob is not in this document');
  const size = Number(blob.size);
  if (!Number.isSafeInteger(size) || size < 0 || size > DOCUMENT_CHUNK_BYTES) {
    throw new Error('blob size is out of range');
  }
  const offset = Number(blob.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('blob offset is out of range');
  if (size === 0) {
    const empty = Buffer.alloc(0);
    const hash = crypto.createHash('sha256').update(empty).digest('hex');
    if (!sameHash(hash, blob.blobHashHex)) throw new Error('blob hash mismatch');
    return empty;
  }
  const fd = fs.openSync(span.path, 'r');
  try {
    const buf = Buffer.alloc(size);
    let got = 0;
    while (got < size) {
      const n = fs.readSync(fd, buf, got, size - got, offset + got);
      if (n === 0) throw new Error('short read');
      got += n;
    }
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (!sameHash(hash, blob.blobHashHex)) throw new Error('blob hash mismatch');
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Stream a file's digest. Used to check a catalog checksum after a download.
 * @param {string} filePath
 * @param {string} [algorithm]
 * @returns {Promise<string>}
 */
function hashFile (filePath, algorithm = 'sha256') {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

const library = {
  LIBRARY_VERSION,
  normalizeRate,
  indexFile,
  indexPath,
  prepareLibrary,
  readLibraryBlob,
  hashFile
};
Object.assign(Directory, library);
return library;

})();
Directory.library = directoryLibrary;
