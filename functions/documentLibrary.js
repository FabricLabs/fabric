'use strict';

/**
 * Build a Directory market tree from files already on disk, and check the
 * library a local Fabric node serves.
 *
 * File bytes stay on disk. The library records each chunk's hash, offset,
 * and Bitcoin payment hash (`Document.blobPaymentHash`). Buyers find those
 * chunks on the Fabric market. The tree does not commit a BitTorrent infohash.
 *
 * @fileoverview Directory library index and chunk reads. The Filesystem state message stores the root.
 * @module functions/documentLibrary
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  DOCUMENT_CHUNK_BYTES,
  HTLC_MINIMUM_SATS,
  MAX_DOCUMENT_BYTES
} = require('../constants');
const Directory = require('../types/directory');
const Document = require('../types/document');
const LIBRARY_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;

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
 * @param {import('crypto').Hash} fileHash updated across parts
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
    if (hash !== blob.blobHashHex) throw new Error('blob hash mismatch');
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
    if (hash !== blob.blobHashHex) throw new Error('blob hash mismatch');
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

module.exports = {
  LIBRARY_VERSION,
  normalizeRate,
  indexFile,
  indexPath,
  prepareLibrary,
  readLibraryBlob,
  hashFile
};
