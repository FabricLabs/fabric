'use strict';

/**
 * @fileoverview A Directory is a Fabric market tree of files and directories.
 *
 * Each file is one or more {@link Document}s (a file larger than
 * {@link MAX_DOCUMENT_BYTES} is several parts). Each nested directory is
 * another Directory. The root commits the children with the same
 * domain-separated tree as a document, so a buyer checks the tree before
 * paying for a chunk. Payment uses Bitcoin on the Fabric market. A BitTorrent
 * infohash is not an input to this root.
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
