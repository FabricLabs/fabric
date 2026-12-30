'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Directory = require('../types/directory');
const Document = require('../types/document');
const Message = require('../types/message');
const Peer = require('../types/peer');
const { offlinePeerSettings } = require('./helpers/peer');
const Filesystem = require('../types/filesystem');
const {
  indexPath,
  prepareLibrary,
  readLibraryBlob
} = require('../types/directory');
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

  it('splits a file into parts and keeps fetch notes out of the tree', async function () {
    const dir = tempDir();
    const file = path.join(dir, 'chain.dat');
    const bytes = crypto.randomBytes(40);
    fs.writeFileSync(file, bytes);
    const note = 'ab'.repeat(20);
    const library = indexPath(file, {
      directoryName: 'chain',
      chunkBytes: 16,
      maxDocumentBytes: 32,
      rateSats: 0,
      ingress: { note }
    });
    assert.strictEqual(library.directory.name, 'chain');
    assert.strictEqual(library.directory.children.length, 2);
    assert.strictEqual(library.directory.children[0].part, 0);
    assert.strictEqual(library.directory.children[0].parts, 2);
    assert.strictEqual(library.directory.children[0].size, 32);
    assert.strictEqual(library.directory.children[1].size, 8);
    assert.strictEqual(library.ingress.note, note);
    assert.ok(!JSON.stringify(library.directory).includes(note));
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
      assert.throws(() => store.stage(base), /contains this filesystem/);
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

  it('refuses a negative blob size when checking a library', function () {
    const dir = tempDir();
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'alpha');
    const library = indexPath(file, { chunkBytes: 8, rateSats: 0 });
    const span = library.documents[library.directory.children[0].documentId];
    span.blobs[0].size = -1;
    assert.throws(() => prepareLibrary(library), /blob extends past its span/);
  });

  it('refuses a per-chunk price below the HTLC minimum', function () {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');
    assert.throws(() => indexPath(dir, { rateSats: 1 }), new RegExp(String(HTLC_MINIMUM_SATS)));
  });
});

describe('Peer publishLibrary', function () {
  it('does not send a priced chunk until settlement is recorded', function () {
    const dir = tempDir();
    const file = path.join(dir, 'note.txt');
    fs.writeFileSync(file, 'hello fabric market');
    const library = indexPath(file, { directoryName: 'note', chunkBytes: 8, rateSats: HTLC_MINIMUM_SATS });
    const peer = new Peer(offlinePeerSettings({ autoFulfillDocumentRequests: true }));
    peer.publishLibrary(library);
    const documentId = library.directory.children[0].documentId;
    let written = 0;
    peer.connections['buyer:1'] = { _writeFabric: () => { written += 1; } };
    const ask = (routeId) => {
      const msg = Message.fromLegacyBody('DocumentRequest', { document: documentId, blobIndex: 0, routeId });
      msg.signWithKey(peer.key);
      peer._handleFabricMessage(msg.toBuffer(), { name: 'buyer:1' }, null);
    };
    ask('before-settlement');
    assert.strictEqual(written, 0);
    const refused = peer.authorizeSpanDelivery({ documentId, blobIndex: 0 });
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(peer.authorizeSpanDelivery({ documentId, blobIndex: 0, txid: 'ab'.repeat(32) }).ok, true);
    ask('after-settlement');
    assert.strictEqual(written, 1);
  });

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
    const paid = peer.connections.buyer;
    peer.connections.buyer = { _writeFabric () { return true; } };
    assert.strictEqual(peer.sendDocumentFileToPeer(documentId, 'buyer', { blobIndex: 0 }), false);
    peer.connections.buyer = paid;
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(peer._documentRequestNamesBlob(documentId, {}), false);
    assert.strictEqual(peer._documentRequestNamesBlob(documentId, { blobIndex: 0 }), true);
    assert.ok(readLibraryBlob(span, 0).equals(Buffer.from('hello fa')));
  });

  it('drops a key-reveal grant when that connection closes', function () {
    const dir = tempDir();
    const file = path.join(dir, 'note.txt');
    fs.writeFileSync(file, 'hello fabric market');
    const library = indexPath(file, { directoryName: 'note', chunkBytes: 8, rateSats: HTLC_MINIMUM_SATS });
    const peer = new Peer(offlinePeerSettings());
    peer.publishLibrary(library);
    const documentId = library.directory.children[0].documentId;
    const span = peer._documentSpan(documentId);
    const hash = 'cd'.repeat(32);
    assert.strictEqual(peer.authorizeDocumentKeyReveal({ documentId, contentHashHex: 'zz' }).ok, false);
    assert.strictEqual(peer.authorizeDocumentKeyReveal({ documentId, contentHashHex: hash }).ok, false);
    for (let i = 0; i < 4096; i++) {
      assert.strictEqual(peer.authorizeDocumentKeyReveal({
        documentId: 'extra-' + i,
        contentHashHex: hash,
        settlementId: 's'
      }).ok, true);
    }
    const socket = { _writeFabric () { return true; } };
    peer.connections.buyer = socket;
    assert.ok(peer.authorizeDocumentKeyReveal({
      documentId, contentHashHex: span.blobs[0].contentHash, peerAddress: 'buyer', settlementId: 'settled'
    }).ok);
    assert.strictEqual(peer._authorizedDocumentKeyReveals.size, 4096);
    peer._destroyFabric(socket, 'buyer');
    assert.strictEqual(peer._authorizedDocumentKeyReveals.has(JSON.stringify([
      documentId, String(span.blobs[0].contentHash).toLowerCase(), 'buyer'
    ])), false);
  });
});
