'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Directory = require('../types/directory');
const Document = require('../types/document');
const Peer = require('../types/peer');
const { offlinePeerSettings } = require('./helpers/peer');
const Filesystem = require('../types/filesystem');
const {
  indexPath,
  readLibraryBlob
} = require('../functions/documentLibrary');
const { HTLC_MINIMUM_SATS } = require('../constants');

function tempDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-library-'));
}

describe('Directory market tree', function () {
  it('commits files and nested directories, independent of child order', function () {
    const file = {
      kind: 'file',
      name: 'a.txt',
      part: 0,
      parts: 1,
      documentId: '11'.repeat(32),
      merkleRootHex: '11'.repeat(32),
      contentSha256: '22'.repeat(32),
      fileSha256: '22'.repeat(32),
      size: 4,
      fileSize: 4,
      chunkBytes: 4,
      blobCount: 1
    };
    const nested = Directory.commit({ name: 'sub', children: [] });
    const forward = Directory.commit({
      name: 'root',
      children: [
        file,
        { kind: 'directory', name: 'sub', documentId: nested.merkleRootHex, merkleRootHex: nested.merkleRootHex, size: 0 }
      ]
    });
    const backward = Directory.commit({
      name: 'root',
      children: [
        { kind: 'directory', name: 'sub', documentId: nested.merkleRootHex, merkleRootHex: nested.merkleRootHex, size: 0 },
        file
      ]
    });
    assert.strictEqual(forward.merkleRootHex, backward.merkleRootHex);
    assert.strictEqual(Directory.verify(forward).merkleRootHex, forward.merkleRootHex);
    const tampered = JSON.parse(JSON.stringify(forward));
    tampered.children[0].contentSha256 = '33'.repeat(32);
    assert.throws(() => Directory.verify(tampered), /root/);
  });

  it('splits a file into parts and leaves the torrent infohash out of the tree', async function () {
    const dir = tempDir();
    const file = path.join(dir, 'chain.dat');
    const bytes = crypto.randomBytes(40);
    fs.writeFileSync(file, bytes);
    const infoHash = 'ab'.repeat(20);
    const library = indexPath(file, {
      directoryName: 'chain',
      chunkBytes: 16,
      maxDocumentBytes: 32,
      rateSats: 0,
      ingress: { transport: 'bittorrent', infoHash }
    });
    assert.strictEqual(library.directory.name, 'chain');
    assert.strictEqual(library.directory.children.length, 2);
    assert.strictEqual(library.directory.children[0].part, 0);
    assert.strictEqual(library.directory.children[0].parts, 2);
    assert.strictEqual(library.directory.children[0].size, 32);
    assert.strictEqual(library.directory.children[1].size, 8);
    assert.strictEqual(library.ingress.infoHash, infoHash);
    assert.ok(!JSON.stringify(library.directory).includes(infoHash));
    const part = library.documents[library.directory.children[0].documentId];
    assert.strictEqual(readLibraryBlob(part, 0).length, 16);
    assert.ok(readLibraryBlob(part, 0).equals(bytes.subarray(0, 16)));
    const pay = Document.blobPaymentHash({
      documentId: part.documentId,
      blobIndex: 0,
      blobHashHex: part.blobs[0].blobHashHex
    });
    assert.strictEqual(part.blobs[0].contentHash, pay);
    const home = tempDir();
    fs.copyFileSync(file, path.join(home, 'chain.dat'));
    const filesystem = new Filesystem({ path: home });
    await filesystem.start();
    filesystem.stage(path.join(home, 'chain.dat'), {
      directoryName: 'chain',
      chunkBytes: 16,
      maxDocumentBytes: 32,
      rateSats: 0
    });
    const loaded = filesystem.staged();
    assert.strictEqual(loaded.directory.merkleRootHex, library.directory.merkleRootHex);
    const reopened = new Filesystem({ path: home });
    await reopened.start();
    assert.strictEqual(reopened.staged().directory.merkleRootHex, library.directory.merkleRootHex);
    assert.strictEqual(fs.existsSync(path.join(home, '.fabric', 'STATE.json')), false);
  });

  it('commits copied bytes under a new root with an aliased parent', async function () {
    const base = tempDir();
    try {
      const alias = path.join(base, 'alias');
      fs.symlinkSync(base, alias);
      const store = new Filesystem({ path: path.join(alias, 'new') });
      await store.start();
      const bytes = Buffer.alloc(150000, 99);
      const name = 'source.bin';
      fs.writeFileSync(path.join(base, name), bytes);
      store.stage(path.join(base, name));
      const sha = value => crypto.createHash('sha256').update(value).digest('hex');
      assert.strictEqual(store.treeRoot().toString('hex'), sha(sha(name + ':' + sha(bytes))));
      assert.throws(() => store.stage(base), /into itself/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('indexes a directory of files and refuses a symlink', function () {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'b.txt'), 'beta');
    const library = indexPath(dir, { chunkBytes: 8, rateSats: 0 });
    const names = library.directory.children.map((child) => `${child.kind}:${child.name}`);
    assert.deepStrictEqual(names, ['file:a.txt', 'directory:nested']);
    const nestedId = library.directory.children[1].documentId;
    assert.strictEqual(library.directories[nestedId].children[0].name, 'b.txt');
    fs.symlinkSync(path.join(dir, 'a.txt'), path.join(dir, 'link.txt'));
    assert.throws(() => indexPath(dir), /symlink/);
  });

  it('refuses a per-chunk price below the HTLC minimum', function () {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');
    assert.throws(() => indexPath(dir, { rateSats: 1 }), new RegExp(String(HTLC_MINIMUM_SATS)));
  });
});

describe('Peer publishLibrary', function () {
  it('lists the directory and serves a chunk from disk', function () {
    const dir = tempDir();
    const file = path.join(dir, 'note.txt');
    fs.writeFileSync(file, 'hello fabric market');
    const library = indexPath(file, { directoryName: 'note', chunkBytes: 8, rateSats: 0 });
    const peer = new Peer(offlinePeerSettings());
    const published = peer.publishLibrary(library);
    assert.strictEqual(published.root, library.directory.merkleRootHex);
    const items = peer._collectDocumentCatalogInventoryItems();
    const directory = items.find((item) => item.directory === true);
    const chunk = items.find((item) => item.merkleRootHex === library.directory.children[0].documentId && !item.directory);
    assert.ok(directory);
    assert.strictEqual(directory.id, library.directory.merkleRootHex);
    assert.strictEqual(directory.contentBase64, undefined);
    assert.ok(chunk);
    assert.strictEqual(chunk.contentBase64, undefined);
    const documentId = chunk.id;
    assert.strictEqual(peer.getDocumentBuffer(documentId), null);
    const span = peer._documentSpan(documentId);
    const held = peer._heldChunkForBid({
      documentId,
      blobIndex: 0,
      merkleRootHex: documentId,
      blobHashHex: span.blobs[0].blobHashHex
    });
    assert.strictEqual(held.blobHashHex, span.blobs[0].blobHashHex);
    assert.strictEqual(peer._heldChunkForBid({
      documentId,
      blobIndex: 0,
      merkleRootHex: documentId,
      blobHashHex: '00'.repeat(32)
    }), null);
    const frames = [];
    peer.connections.buyer = { _writeFabric (buf) { frames.push(buf); return true; } };
    assert.strictEqual(peer._sendP2pFileSendToPeer(documentId, 'buyer', { blobIndex: 0 }), true);
    span.rateSats = HTLC_MINIMUM_SATS;
    assert.strictEqual(peer.sendDocumentFileToPeer(documentId, 'buyer', { blobIndex: 0 }), false);
    const auth = peer.authorizeDocumentKeyReveal({
      documentId, contentHashHex: span.blobs[0].contentHash, peerAddress: 'buyer', settlementId: 'settled'
    });
    assert.ok(auth.ok);
    peer.connections.unpaid = peer.connections.buyer;
    assert.strictEqual(peer.sendDocumentFileToPeer(documentId, 'unpaid', { blobIndex: 0 }), false);
    assert.strictEqual(peer.sendDocumentFileToPeer(documentId, 'buyer', { blobIndex: 1 }), false);
    assert.strictEqual(peer.sendDocumentFileToPeer(documentId, 'buyer', { blobIndex: 0 }), true);
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(peer._documentRequestNamesBlob(documentId, {}), false);
    assert.strictEqual(peer._documentRequestNamesBlob(documentId, { blobIndex: 0 }), true);
    assert.ok(readLibraryBlob(span, 0).equals(Buffer.from('hello fa')));
  });
});
