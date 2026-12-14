'use strict';

const assert = require('assert');
const crypto = require('crypto');

const Document = require('../types/document');
const Peer = require('../types/peer');
const { paymentHashHexFromKey } = require('../types/document');
const Message = require('../types/message');
const { HTLC_MINIMUM_SATS } = require('../constants');
const DocumentBlobTransferBook = require('../types/documentBook').DocumentBlobTransferBook;
const { MAX_MESSAGE_SIZE } = require('../constants');
const Key = require('../types/key');
const { DOCUMENT_LIST_TYPE, compactDocumentRow, buildDocumentList, chunkDocumentList, documentListFits, foldDocumentList, contractMessageEnvelopeReserve, ampObjectBudget } = require('../types/document');
const { createCollection, collectionTipId, ingest } = require('../types/block').messages;
const { COMPACTABLE_TYPES, compactJournalEntries } = require('../types/contract').Journal.accumulate;

const RATE = HTLC_MINIMUM_SATS;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * A sealed `P2P_FILE_SEND` as an old or hostile sender would write it.
 * Sealed documents travel only inside negotiated exchanges now.
 */
function hostileSealedFrame (doc, documentId, signer) {
  const b = doc.blob(0);
  const body = {
    name: documentId,
    body: doc.bytesFor(0).toString('base64'),
    blobIndex: 0,
    blobTotal: doc.blobTotal,
    blobHashHex: b.blobHashHex,
    merkleRootHex: doc.merkleRootHex,
    sealed: true,
    perBlob: true,
    paymentHashHex: b.paymentHashHex,
    iv: b.iv,
    scheme: b.scheme,
    proof: doc.proofFor(0) || []
  };
  const msg = Message.fromLegacyBody('P2P_FILE_SEND', body).signWithKey(signer);
  return { body, msg };
}

describe('types/document (sealed blob tree)', function () {
  it('seals one key per blob; blob hash = SHA256(ciphertext), payment hash = SHA256(K_i)', function () {
    const plain = crypto.randomBytes(Document.CHUNK_BYTES * 2 + 100);
    const doc = Document.seal(plain);
    assert.strictEqual(doc.sealed, true);
    assert.strictEqual(doc.blobTotal, 3);
    assert.ok(doc.bytesFor(0).length <= Document.CHUNK_BYTES, 'ciphertext blob fits an AMP frame');
    const pays = new Set();
    for (const b of doc.blobs) {
      assert.strictEqual(sha256(doc.bytesFor(b.index)), b.blobHashHex);
      assert.strictEqual(paymentHashHexFromKey(doc.keyFor(b.index)), b.paymentHashHex);
      assert.strictEqual(doc.paymentHashFor(b.index), b.paymentHashHex);
      pays.add(b.paymentHashHex);
    }
    assert.strictEqual(pays.size, 3, 'distinct K_i per blob');
    assert.strictEqual(doc.chunkBytes, Document.SEALED_CHUNK_BYTES, 'leaves room for the inclusion proof');
    assert.strictEqual(doc.merkleRootHex, Document.rootHex(doc.blobs));
    assert.notStrictEqual(doc.merkleRootHex, Document.rootHexFromBlobHashes(doc.blobs.map((b) => b.blobHashHex)));
    assert.strictEqual(doc.hash, doc.merkleRootHex);
    assert.strictEqual(doc.contract.integrity, `sha256-${doc.merkleRootHex}`);
    assert.ok(doc.content().equals(plain));
  });

  it('record() is hash-only, and the public listing names only id, size, blob count, and price', function () {
    const doc = Document.seal(Buffer.from('hello world'), { publisher: '02' + 'ab'.repeat(32) });
    const rec = doc.record();
    for (const k of ['name', 'mime', 'url', 'title']) assert.ok(!(k in rec));
    const item = doc.inventoryItem({ rateSats: 5, documentId: 'doc' });
    assert.deepStrictEqual(Object.keys(item).sort(), ['blobTotal', 'exchange', 'id', 'rateSats', 'sealed', 'size']);
    assert.strictEqual(item.exchange, Document.EXCHANGE_LISTING_VERSION);
    const json = JSON.stringify(item);
    for (const b of doc.blobs) {
      assert.ok(!json.includes(b.blobHashHex), 'no blob hash in the listing');
      assert.ok(!json.includes(b.paymentHashHex), 'no payment hash in the listing');
    }
    assert.ok(!json.includes(doc.merkleRootHex), 'no root in the listing');
  });

  it('manifest blob convention: encode/decode canonical DocumentManifest', function () {
    const bytes = Document.encodeManifest({ title: 'Page', url: 'https://example.com', merkleRootHex: 'cc'.repeat(32) });
    const again = Document.encodeManifest({ url: 'https://example.com', merkleRootHex: 'cc'.repeat(32), title: 'Page' });
    assert.ok(bytes.equals(again), 'key order is canonical');
    const m = Document.decodeManifest(bytes);
    assert.strictEqual(m.type, Document.MANIFEST_TYPE);
    assert.strictEqual(m.title, 'Page');
    assert.strictEqual(Document.decodeManifest(Buffer.from('{"a":1}')), null);
    const manifestDoc = Document.seal(bytes);
    assert.strictEqual(manifestDoc.blobTotal, 1, 'manifest is one more sealed blob');
  });

  it('fromPlain keeps the Document.split leaves and binds payment hash to the blob hash', function () {
    const plain = crypto.randomBytes(3000);
    const doc = Document.fromPlain(plain, { chunkBytes: 1024 });
    assert.strictEqual(doc.sealed, false);
    assert.strictEqual(doc.blobTotal, 3);
    assert.strictEqual(doc.paymentHashFor(1), doc.blob(1).blobHashHex);
    assert.ok(doc.complete);
    assert.ok(doc.content().equals(plain));
  });

  describe('seller secrets and payment hashes', function () {
    it('keys and ciphertext live outside _state; the state row is the public record', function () {
      const seller = new Peer({ listen: false });
      const doc = Document.seal(crypto.randomBytes(4000), { chunkBytes: 2048 });
      const { documentId } = seller.publishSealedDocument(doc, { rateSats: RATE });
      const json = JSON.stringify(seller._state.content);
      for (let i = 0; i < doc.blobTotal; i++) {
        assert.ok(!json.includes(doc.keyFor(i)), `K_${i} leaked into state`);
        assert.ok(!json.includes(doc.bytesFor(i).toString('base64').slice(0, 64)), `ciphertext ${i} in state`);
      }
      assert.deepStrictEqual(Object.keys(seller._state.content.documentSealedBlobs[documentId]), ['record']);
      assert.ok(!('plaintextSha256' in seller._state.content.documentSealedBlobs[documentId].record));
      // Served from the cached private copy (no decrypt per request).
      assert.strictEqual(seller._getSealedBlobDocument(documentId), seller._getSealedBlobDocument(documentId));
      const written = [];
      seller.connections.buyer = { _writeFabric: (buf) => written.push(buf) };
      assert.strictEqual(seller._sendP2pFileSendToPeer(documentId, 'buyer', { blobIndex: 1 }), false, 'sold by exchange only');
      assert.strictEqual(written.length, 0);
    });

    it('rows written by older versions move keys and ciphertext out of _state on first use', function () {
      const seller = new Peer({ listen: false });
      const doc = Document.seal(crypto.randomBytes(3000), { chunkBytes: 2048 });
      seller._state.content.documentSealedBlobs = {
        old: {
          record: doc.record(),
          keys: doc.blobs.map((b) => doc.keyFor(b.index)),
          ciphertextsBase64: doc.blobs.map((b) => doc.bytesFor(b.index).toString('base64'))
        }
      };
      const held = seller._getSealedBlobDocument('old');
      assert.ok(held);
      assert.strictEqual(held.keyFor(0), doc.keyFor(0));
      assert.deepStrictEqual(Object.keys(seller._state.content.documentSealedBlobs.old), ['record']);
    });

  });

  describe('binary documents', function () {
    it('a non-UTF-8 document bought through an exchange keeps its exact bytes', async function () {
      const plain = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, ...crypto.randomBytes(3000)]);
      const seller = new Peer({ listen: false, peersDb: null });
      const buyer = new Peer({ listen: false, peersDb: null });
      for (const p of [seller, buyer]) p.on('warning', () => {});
      buyer.connections.seller = { _writeFabric: (buf) => { setImmediate(() => seller._handleFabricMessage(buf, { name: 'buyer' }, null)); return true; } };
      seller.connections.buyer = { _writeFabric: (buf) => { setImmediate(() => buyer._handleFabricMessage(buf, { name: 'seller' }, null)); return true; } };
      buyer.peers.seller = { publicKey: seller.key.pubkey };
      seller.peers.buyer = { publicKey: buyer.key.pubkey };
      const doc = Document.seal(plain, { chunkBytes: 2048 });
      const { documentId } = seller.publishSealedDocument(doc, { rateSats: 0, documentId: 'bin' });
      const done = new Promise((resolve) => buyer.once('documentExchangeComplete', resolve));
      buyer.openDocumentExchange('seller', { documentId, blobs: doc.blobs.map((b) => b.index), maxSats: 0, rail: 'free' });
      const ev = await done;
      const bytes = Buffer.concat(ev.blobs.map((b) => b.plaintext));
      assert.ok(bytes.equals(plain));
      buyer._storeReceivedDocument(documentId, bytes);
      assert.ok(buyer.getDocumentBuffer(documentId).equals(plain));
      assert.strictEqual(buyer._state.content.documentEncodings[documentId], 'base64');
    });

    it('UTF-8 documents are still stored as strings', function () {
      const peer = new Peer({ listen: false });
      peer._storeReceivedDocument('t', Buffer.from('héllo'));
      assert.strictEqual(peer._state.content.documents.t, 'héllo');
      assert.ok(peer.getDocumentBuffer('t').equals(Buffer.from('héllo')));
      peer._storeReceivedDocument('t', Buffer.from('other'), { overwrite: false });
      assert.strictEqual(peer._state.content.documents.t, 'héllo');
      assert.strictEqual(peer.getDocumentBuffer('missing'), null);
    });
  });

  describe('sealed file frames (retired path)', function () {
    it('a buyer refuses a sealed P2P_FILE_SEND and stores nothing', function () {
      const seller = new Peer({ listen: false });
      const doc = Document.seal(crypto.randomBytes(3000), { chunkBytes: 2048 });
      const { body, msg } = hostileSealedFrame(doc, 'doc-sealed', seller.key);
      const buyer = new Peer({ listen: false });
      const out = buyer._ingestP2pFileSend({ object: body }, { name: 'mallory' });
      assert.strictEqual(out.status, 'reject');
      assert.match(out.error, /retired/);
      const rejected = [];
      buyer.on('documentBlobRejected', (ev) => rejected.push(ev));
      buyer._handleFabricMessage(msg.toBuffer(), { name: 'mallory' }, null);
      assert.strictEqual(rejected.length, 1);
      assert.ok(!buyer._state.content.documents || !buyer._state.content.documents['doc-sealed']);
    });
  });

  it('compile keeps the [env, ui] Jade contract', async function () {
    const doc = Document.seal(Buffer.from('x'), { documentId: 'doc-1' });
    const out = await doc.compile(['./layout.jade', 'fabric-document']);
    // Valid @fabric/http page fragment: layout slot + hash-only attributes only.
    assert.ok(/^extends \.\/layout\.jade\nblock content\n {2}fabric-document\(state="[0-9a-f]{64}", data-merkle-root="[0-9a-f]{64}", data-document-id="doc-1"\)$/.test(out), out);
    assert.ok(out.includes(doc.merkleRootHex));
    assert.ok(!out.includes('{{'));
  });
});

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

describe('Document blob tree', function () {
  it('defaults to 32 KiB blobs, inside the AMP body budget', function () {
    assert.strictEqual(Document.CHUNK_BYTES, 32 * 1024);
    assert.strictEqual(Document.SEALED_CHUNK_BYTES, 32 * 1024);
    assert.ok(Document.CHUNK_BYTES < MAX_MESSAGE_SIZE);
  });

  it('always emits an index — single blob for small files', function () {
    const data = Buffer.from('hello fabric');
    const split = Document.split(data, Document.CHUNK_BYTES, 'doc/small');
    assert.strictEqual(split.blobs.length, 1);
    assert.ok(split.index);
    assert.strictEqual(split.index['@type'], Document.BLOB_INDEX_TYPE);
    assert.strictEqual(split.index.schemaVersion, undefined);
    assert.strictEqual(split.index.merkle, 'DocumentTree');
    assert.strictEqual(split.index.blobs.length, 1);
    assert.strictEqual(split.index.total, 1);
    assert.ok(Document.verifyBlob(split.blobs[0].bytes, split.blobs[0].blobHashHex));
    assert.strictEqual(Document.verifyBlobIndex(split.index).ok, true);
  });

  it('lists many blobs for content larger than the chunk limit', function () {
    const chunk = 1000;
    const data = Buffer.alloc(3500, 9);
    const split = Document.split(data, chunk, 'doc/big');
    assert.strictEqual(split.blobs.length, 4);
    assert.strictEqual(split.index.blobs.length, 4);
    assert.strictEqual(split.index.total, 4);
    const map = new Map(split.blobs.map((b) => [b.index, b.bytes]));
    const out = Document.reassemble(map, 4, split.merkleRootHex);
    assert.strictEqual(out.ok, true);
    assert.ok(out.buffer.equals(data));
  });

  it('split root is the document tree over the blob hashes', function () {
    const data = Buffer.alloc(5000, 3);
    const split = Document.split(data, 1200);
    const fromHashes = Document.rootHexFromBlobHashes(split.blobs.map((b) => b.blobHashHex));
    assert.strictEqual(fromHashes, split.merkleRootHex);
    assert.strictEqual(Document.rootHex(split.blobs.map((b) => ({ blobHashHex: b.blobHashHex }))), split.merkleRootHex);
  });

  it('empty content is one empty blob with a document root', function () {
    const split = Document.split(Buffer.alloc(0), 64, 'empty');
    assert.strictEqual(split.blobs.length, 1);
    assert.strictEqual(split.blobs[0].size, 0);
    assert.ok(/^[0-9a-f]{64}$/.test(split.merkleRootHex));
    assert.strictEqual(Document.verifyBlobIndex(split.index).ok, true);
  });

  it('caps a document at the FAT16 and FAT32 file size', function () {
    const {
      MAX_DOCUMENT_BYTES,
      MAX_DOCUMENT_BLOBS,
      DOCUMENT_SEALED_PLAINTEXT_BYTES,
      MAX_FRAME_BYTES
    } = require('../constants');
    assert.strictEqual(MAX_DOCUMENT_BYTES, 0xFFFFFFFF);
    assert.strictEqual(Document.MAX_BYTES, MAX_DOCUMENT_BYTES);
    assert.ok(DOCUMENT_SEALED_PLAINTEXT_BYTES < Document.CHUNK_BYTES);
    assert.strictEqual(MAX_DOCUMENT_BLOBS, Math.ceil(MAX_DOCUMENT_BYTES / DOCUMENT_SEALED_PLAINTEXT_BYTES));
    assert.ok(Math.ceil(MAX_DOCUMENT_BYTES / Document.CHUNK_BYTES) <= MAX_DOCUMENT_BLOBS);
    Document.checkFileSize(MAX_DOCUMENT_BYTES);
    assert.throws(() => Document.checkFileSize(MAX_DOCUMENT_BYTES + 1), /4294967295/);

    const layers = [MAX_DOCUMENT_BLOBS];
    let width = MAX_DOCUMENT_BLOBS;
    while (width > 1) {
      width = Math.ceil(width / 2);
      layers.push(width);
    }
    let proofLen = 0;
    for (let i = 0; i < MAX_DOCUMENT_BLOBS; i++) {
      let idx = i;
      let len = 0;
      for (let level = 0; level < layers.length - 1; level++) {
        const sibling = idx % 2 ? idx - 1 : idx + 1;
        if (sibling < layers[level]) len++;
        idx = idx >> 1;
      }
      if (len > proofLen) proofLen = len;
    }
    const body = Buffer.alloc(Document.SEALED_CHUNK_BYTES, 0x41).toString('base64');
    const frame = {
      name: 'ab'.repeat(32),
      body,
      blobIndex: MAX_DOCUMENT_BLOBS - 1,
      blobTotal: MAX_DOCUMENT_BLOBS,
      blobHashHex: 'ab'.repeat(32),
      merkleRootHex: 'cd'.repeat(32),
      chunkBytes: Document.SEALED_CHUNK_BYTES,
      sealed: true,
      perBlob: true,
      paymentHashHex: 'ef'.repeat(32),
      iv: Buffer.alloc(12).toString('base64'),
      scheme: 'aes-256-gcm-convergent',
      convergence: 'public',
      proof: Array.from({ length: proofLen }, () => '12'.repeat(32))
    };
    // The largest sealed blob frame, deepest proof included, fits one frame.
    const Message = require('../types/message');
    const wire = Message.fromLegacyBody('P2P_FILE_SEND', frame).toBuffer();
    assert.ok(wire.length <= MAX_FRAME_BYTES, `${wire.length} > ${MAX_FRAME_BYTES}`);
  });

  it('refuses to split into more than MAX_DOCUMENT_BLOBS blobs before hashing any', function () {
    const { MAX_DOCUMENT_BLOBS } = require('../constants');
    const data = Buffer.alloc(MAX_DOCUMENT_BLOBS + 1, 1);
    assert.throws(() => Document.split(data, 1), new RegExp(`${MAX_DOCUMENT_BLOBS + 1} blobs`));
    assert.strictEqual(Document.split(data.subarray(0, MAX_DOCUMENT_BLOBS), 1).blobs.length, MAX_DOCUMENT_BLOBS);
  });

  it('verifyBlobIndex reports too many leaves and a malformed payment hash instead of throwing', function () {
    const { MAX_DOCUMENT_BLOBS } = require('../constants');
    const leaf = sha('leaf');
    const many = new Array(MAX_DOCUMENT_BLOBS + 1).fill(leaf);
    const tooMany = Document.verifyBlobIndex({ merkleRootHex: '' }, many);
    assert.strictEqual(tooMany.ok, false);
    assert.ok(/blobs/.test(tooMany.error));
    const badHash = Document.verifyBlobIndex({ merkleRootHex: '' }, [leaf], { paymentHashHex: 'zz' });
    assert.strictEqual(badHash.ok, false);
    assert.ok(/paymentHashHex/.test(badHash.error));
  });

  it('Document.compactBlobIndex drops leaves when over budget', function () {
    const many = [];
    // Enough leaves (~120 B each) to exceed the ~64 KiB body cap.
    const LEAVES = 800;
    for (let i = 0; i < LEAVES; i++) {
      many.push({
        index: i,
        total: LEAVES,
        blobHashHex: crypto.createHash('sha256').update(String(i)).digest('hex'),
        size: Document.CHUNK_BYTES
      });
    }
    const root = Document.rootHexFromBlobHashes(many.map((b) => b.blobHashHex));
    const full = Document.blobIndex({
      documentId: 'huge',
      merkleRootHex: root,
      contentSha256: crypto.createHash('sha256').update('x').digest('hex'),
      chunkBytes: Document.CHUNK_BYTES,
      blobs: many
    });
    assert.ok(Buffer.byteLength(JSON.stringify(full), 'utf8') > MAX_MESSAGE_SIZE);
    const compact = Document.compactBlobIndex(full, MAX_MESSAGE_SIZE);
    assert.strictEqual(compact.leavesInline, false);
    assert.deepStrictEqual(compact.blobs, []);
    assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_MESSAGE_SIZE);
    assert.strictEqual(Document.verifyBlobIndex(compact, many.map((b) => b.blobHashHex)).ok, true);
  });

  it('Document.advertise always attaches index + payment hashes', function () {
    const adv = Document.advertise(Buffer.from('paid'), {
      documentId: 'd1',
      rateSats: 100,
      chunkBytes: 64
    });
    assert.ok(adv.index);
    assert.ok(adv.itemBlobs.length >= 1);
    assert.ok(adv.itemBlobs[0].contentHash);
    assert.strictEqual(
      adv.itemBlobs[0].contentHash,
      Document.blobPaymentHash({
        documentId: 'd1',
        blobIndex: 0,
        blobHashHex: adv.itemBlobs[0].blobHashHex
      })
    );
  });

  it('sealed Document roots commit blob hash, payment hash, IV and count', function () {
    const Document = require('../types/document');
    const doc = Document.seal(Buffer.alloc(5000, 7), { chunkBytes: 2048, documentId: 'sealed' });
    const leaves = doc.blobs.map((b) => b.blobHashHex);
    assert.strictEqual(Document.rootHex(doc.blobs), doc.hash);
    assert.notStrictEqual(Document.rootHexFromBlobHashes(leaves), doc.hash);
    const offer = doc.blobs.map((b) => ({ blobHashHex: b.blobHashHex, paymentHashHex: b.paymentHashHex, iv: b.iv }));
    assert.deepStrictEqual(
      Document.verifyOfferLeaves({ merkleRootHex: doc.merkleRootHex, blobTotal: doc.blobTotal, blobs: offer }),
      { ok: true, indexes: [0, 1, 2] }
    );
    for (const leaf of doc.blobs) {
      assert.strictEqual(Document.verifyBlob(doc.bytesFor(leaf.index), leaf.blobHashHex), true);
      // Sealed payment hash is SHA256(K_i), not the plain-blob derivation.
      assert.notStrictEqual(leaf.paymentHashHex, Document.blobPaymentHash({
        documentId: 'sealed',
        blobIndex: leaf.index,
        blobHashHex: leaf.blobHashHex
      }));
    }
    // A plain-blob tree over the same plaintext has a different root (ciphertext leaves).
    const plain = Document.fromPlain(Buffer.alloc(5000, 7), { chunkBytes: 2048 });
    assert.notStrictEqual(plain.merkleRootHex, doc.merkleRootHex);
    assert.strictEqual(plain.merkleRootHex, Document.rootHexFromBlobHashes(
      Document.split(Buffer.alloc(5000, 7), 2048).blobs.map((b) => b.blobHashHex)
    ));
  });

  describe('CVE-2012-2459 (duplicated last leaf)', function () {
    const a = sha('a');
    const b = sha('b');
    const c = sha('c');

    it('a mutated list has its own root and never verifies against the original', function () {
      const root = Document.rootHexFromBlobHashes([a, b, c]);
      assert.notStrictEqual(root, Document.rootHexFromBlobHashes([a, b, c, c]));
      assert.strictEqual(Document.verifyBlobIndex({ merkleRootHex: root, total: 3 }, [a, b, c]).ok, true);
      assert.strictEqual(Document.verifyBlobIndex({ merkleRootHex: root }, [a, b, c, c]).error, 'merkle/root mismatch');
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 4, blobs: [a, b, c, c].map((h) => ({ blobHashHex: h })) }).ok, false);
      const parts = ['x', 'y', 'z', 'z'].map((s) => Buffer.from(s));
      const threeRoot = Document.rootHexFromBlobHashes(parts.slice(0, 3).map((p) => sha(p)));
      assert.strictEqual(Document.reassemble(parts, 4, threeRoot).error, 'merkle/root mismatch');
    });

    it('repeated content is committed by the count-bound root, end to end', function () {
      const twin = [a, b, c, c];
      const root = Document.rootHex(twin.map((h) => ({ blobHashHex: h })));
      assert.strictEqual(Document.rootHexFromBlobHashes(twin), root);
      assert.strictEqual(Document.verifyBlobIndex({ merkleRootHex: root, total: 4 }, twin).ok, true);
      // A zero-filled file: four identical chunks.
      const zeros = Buffer.alloc(4 * 1024);
      const split = Document.split(zeros, 1024, 'zeros');
      assert.strictEqual(Document.verifyBlobIndex(split.index).ok, true);
      const book = new DocumentBlobTransferBook();
      book.expectTransfer({ documentId: 'zeros', merkleRootHex: split.merkleRootHex, total: 4 });
      let done = null;
      for (const blob of split.blobs) {
        const res = book.ingest(DocumentBlobTransferBook.parseFrame({
          name: 'zeros',
          body: blob.bytes.toString('base64'),
          blobIndex: blob.index,
          blobTotal: blob.total,
          blobHashHex: blob.blobHashHex,
          merkleRootHex: split.merkleRootHex,
          contentSha256: split.contentSha256,
          chunkBytes: split.chunkBytes
        }));
        assert.notStrictEqual(res.status, 'reject', res.error);
        if (res.status === 'complete') done = res;
      }
      assert.ok(done && done.buffer.equals(zeros), 'the buyer reassembles the zero-filled file');
    });

    it('roots bind the blob count, so the padded list has a different root', function () {
      const three = [a, b, c].map((h) => ({ blobHashHex: h }));
      const four = [a, b, c, c].map((h) => ({ blobHashHex: h }));
      assert.notStrictEqual(Document.rootHex(three), Document.rootHex(four));
      const root = Document.rootHex(three);
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 3, blobs: three }).ok, true);
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 4, blobs: four }).ok, false);
      // Repeated content is fine anywhere (the count disambiguates).
      const dup = Document.rootHex(four);
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: dup, blobTotal: 4, blobs: four }).ok, true);
    });
  });

  describe('document tree', function () {
    const blobsOf = (n) => Array.from({ length: n }, (_, i) => ({
      blobHashHex: sha(`blob${i}`),
      paymentHashHex: sha(`pay${i}`),
      iv: crypto.createHash('sha256').update(`iv${i}`).digest().subarray(0, 12).toString('base64')
    }));

    it('inclusion proofs open to the root for every index and size', function () {
      for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 17, 33]) {
        const blobs = blobsOf(n);
        const root = Document.rootHex(blobs);
        const proofs = Document.inclusionProofs(blobs);
        for (let i = 0; i < n; i++) {
          assert.deepStrictEqual(proofs[i], Document.inclusionProof(blobs, i));
          assert.strictEqual(Document.verifyInclusion(Object.assign({ merkleRootHex: root, blobTotal: n, blobIndex: i, proof: proofs[i] }, blobs[i])), true, `n=${n} i=${i}`);
        }
      }
    });

    it('proofs fail on a wrong index, count, payment hash, IV, or extra node', function () {
      const blobs = blobsOf(5);
      const root = Document.rootHex(blobs);
      const proof = Document.inclusionProof(blobs, 2);
      const base = Object.assign({ merkleRootHex: root, blobTotal: 5, blobIndex: 2, proof }, blobs[2]);
      assert.strictEqual(Document.verifyInclusion(base), true);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { blobIndex: 3 })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { blobTotal: 6 })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { paymentHashHex: sha('other') })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { iv: Buffer.alloc(12).toString('base64') })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { iv: 'ab'.repeat(12) })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { proof: proof.concat([sha('x')]) })), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, base, { proof: proof.slice(1) })), false);
    });

    it('compares IVs as decoded bytes, accepting only canonical 12-byte base64', function () {
      const blobs = blobsOf(3);
      const root = Document.rootHex(blobs);
      const raw = Buffer.from(blobs[1].iv, 'base64');
      assert.strictEqual(Document.sameIv(blobs[1].iv, raw), true);
      assert.strictEqual(Document.sameIv(blobs[1].iv, blobs[2].iv), false);
      assert.strictEqual(Document.sameIv(blobs[1].iv, `${blobs[1].iv}\n`), true);
      assert.strictEqual(Document.sameIv('ab'.repeat(12), 'ab'.repeat(12)), false);
      assert.strictEqual(Document.sameIv(null, null), false);
      assert.strictEqual(Document.verifyInclusion(Object.assign({}, blobs[1], {
        iv: raw, merkleRootHex: root, blobTotal: 3, blobIndex: 1, proof: Document.inclusionProof(blobs, 1)
      })), true);
    });

    it('Document.verifyOfferLeaves checks a partial offer only through per-blob proofs', function () {
      const blobs = blobsOf(6);
      const root = Document.rootHex(blobs);
      const subset = [1, 4].map((i) => Object.assign({ index: i, proof: Document.inclusionProof(blobs, i) }, blobs[i]));
      assert.deepStrictEqual(
        Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 6, blobs: subset }),
        { ok: true, indexes: [1, 4] }
      );
      const noProof = subset.map((b) => Object.assign({}, b, { proof: undefined }));
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 6, blobs: noProof }).ok, false);
      const swapped = [Object.assign({}, subset[0], { paymentHashHex: sha('swap') }), subset[1]];
      const out = Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 6, blobs: swapped });
      assert.strictEqual(out.ok, false);
      assert.strictEqual(out.index, 1);
      // contentHashHex is accepted as the payment-hash alias (offer-book rows).
      const alias = subset.map((b) => Object.assign({}, b, { paymentHashHex: undefined, contentHashHex: b.paymentHashHex }));
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: root, blobTotal: 6, blobs: alias }).ok, true);
    });

    it('Document.verifyOfferLeaves rejects a root that does not commit the payment hashes', function () {
      const blobs = blobsOf(3);
      const bare = Document.rootHexFromBlobHashes(blobs.map((b) => b.blobHashHex));
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: bare, blobTotal: 3, blobs }).ok, false);
      assert.strictEqual(Document.verifyOfferLeaves({ merkleRootHex: Document.rootHex(blobs), blobTotal: 3, blobs: [blobs[0], blobs[0]].map((b) => Object.assign({ index: 0 }, b)) }).error, 'duplicate blob index');
    });

    it('reassemble accepts a whole-content hash as the root only without leaf metadata', function () {
      const parts = [crypto.randomBytes(64), crypto.randomBytes(64)];
      const full = crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
      assert.strictEqual(Document.reassemble(parts, 2, full).ok, true);
      const leaves = [{ paymentHashHex: sha('a') }, { paymentHashHex: sha('a') }];
      assert.strictEqual(Document.reassemble(parts, 2, full, { leaves }).error, 'merkle/root mismatch');
    });
  });
});

const DOC = 'ab'.repeat(32);

const CONTRACT = 'cd'.repeat(32);

describe('functions/documentList', function () {
  it('drops bytes and blob indexes from a catalog row', function () {
    const row = compactDocumentRow({
      id: DOC,
      sha256: DOC,
      name: 'notes.txt',
      mime: 'text/plain',
      size: 12,
      content: 'secret bytes',
      contentBase64: 'AAAA',
      blobs: [{ content: 'nope' }],
      documentBlobIndex: { blobs: [{ content: 'nope' }] },
      merkleRootHex: 'ef'.repeat(32),
      purchasePriceSats: 4
    });
    assert.ok(row);
    const json = JSON.stringify(row);
    assert.strictEqual(json.includes('secret'), false);
    assert.strictEqual(json.includes('contentBase64'), false);
    assert.strictEqual(json.includes('documentBlobIndex'), false);
    assert.strictEqual(row.id, DOC);
    assert.strictEqual(row.sha256, DOC);
    assert.strictEqual(row.name, 'notes.txt');
    assert.strictEqual(row.merkleRootHex, 'ef'.repeat(32));
    assert.strictEqual(row.purchasePriceSats, 4);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'blobs'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'content'), false);
  });

  it('chunks an oversize catalog under the AMP body cap', function () {
    const documents = [];
    for (let i = 0; i < 400; i++) {
      documents.push({
        id: i.toString(16).padStart(64, 'a'),
        sha256: i.toString(16).padStart(64, 'b'),
        name: 'document-' + i + '-' + 'n'.repeat(80),
        mime: 'application/octet-stream',
        size: i
      });
    }
    const chunks = chunkDocumentList({
      libraryId: CONTRACT,
      contract: CONTRACT,
      publisher: '02' + '11'.repeat(32),
      recipient: '02' + '22'.repeat(32),
      observedAt: '2026-10-30T00:00:00.000Z',
      documents
    });
    assert.ok(chunks.length > 1, 'expected multiple frames, got ' + chunks.length);
    let counted = 0;
    for (const list of chunks) {
      assert.strictEqual(list.type, DOCUMENT_LIST_TYPE);
      assert.strictEqual(documentListFits(list, CONTRACT), true);
      const msg = Message.fromLegacyBody('CONTRACT_MESSAGE', Object.assign({ contract: CONTRACT }, list));
      assert.ok(msg.raw.data.length <= MAX_MESSAGE_SIZE);
      assert.strictEqual(JSON.stringify(list).includes('documentBlobIndex'), false);
      counted += list.documents.length;
    }
    assert.strictEqual(counted, documents.length);
  });

  it('folds the same catalog in either order, and a later removal sticks', function () {
    const id = 'aa'.repeat(32);
    const addEarly = {
      type: DOCUMENT_LIST_TYPE,
      observedAt: '2026-01-01T00:00:00.000Z',
      hash: '11'.repeat(32),
      documents: [{ id, name: 'early', mime: 'text/plain', size: 1 }]
    };
    const addLate = {
      type: DOCUMENT_LIST_TYPE,
      observedAt: '2026-06-01T00:00:00.000Z',
      hash: '22'.repeat(32),
      documents: [{ id, name: 'late', mime: 'text/plain', size: 2 }]
    };
    const remove = {
      type: DOCUMENT_LIST_TYPE,
      observedAt: '2026-06-01T00:00:00.000Z',
      hash: 'ff'.repeat(32),
      documents: [{ id, removed: true }]
    };
    const forward = foldDocumentList([addEarly, addLate]);
    const reverse = foldDocumentList([addLate, addEarly]);
    assert.deepStrictEqual(forward, reverse);
    assert.strictEqual(forward.documents.length, 1);
    assert.strictEqual(forward.documents[0].name, 'late');

    const removedForward = foldDocumentList([addEarly, addLate, remove]);
    const removedReverse = foldDocumentList([remove, addLate, addEarly]);
    assert.deepStrictEqual(removedForward.documents, []);
    assert.deepStrictEqual(removedReverse.documents, []);

    const tied = {
      type: DOCUMENT_LIST_TYPE,
      observedAt: '2026-06-01T00:00:00.000Z',
      documents: [{ id, name: 'listed', mime: 'text/plain', size: 1 }]
    };
    const tiedRemove = {
      type: DOCUMENT_LIST_TYPE,
      observedAt: '2026-06-01T00:00:00.000Z',
      documents: [{ id, removed: true }]
    };
    assert.deepStrictEqual(foldDocumentList([tied, tiedRemove]).documents, []);
    assert.deepStrictEqual(foldDocumentList([tiedRemove, tied]).documents, []);
  });

  it('does not emit a chunk that only fits while marked truncated', function () {
    const observedAt = '2026-10-30T00:00:00.000Z';
    const row = (i, name) => ({ id: i.toString(16).padStart(64, '0'), name, mime: 'text/plain', size: 1 });
    const listed = (documents, truncated) => buildDocumentList({
      libraryId: CONTRACT,
      documents,
      observedAt,
      truncated
    });
    const documents = [];
    let full = null;
    for (let i = 0; i < 5000; i++) {
      documents.push(row(i, 'f'));
      const tight = listed(documents, true);
      if (!tight || !documentListFits(tight, CONTRACT)) {
        documents.pop();
        full = documents.slice();
        break;
      }
    }
    assert.ok(full && full.length > 1, 'expected a catalog that fills one frame');
    let boundary = null;
    const last = full.length - 1;
    for (let n = 1; n <= 128; n++) {
      const trial = full.slice();
      trial[last] = row(last, 'f'.repeat(n));
      const tight = listed(trial, true);
      const loose = listed(trial, false);
      if (tight && documentListFits(tight, CONTRACT) && loose && !documentListFits(loose, CONTRACT)) {
        boundary = trial;
        break;
      }
    }
    assert.ok(boundary, 'expected a catalog that fits only while truncated');
    const chunks = chunkDocumentList({
      libraryId: CONTRACT,
      contract: CONTRACT,
      observedAt,
      documents: boundary
    });
    assert.ok(chunks.length >= 1);
    for (const list of chunks) assert.strictEqual(documentListFits(list, CONTRACT), true);
  });

  it('does not treat DocumentList as a compactable journal row', function () {
    assert.strictEqual(COMPACTABLE_TYPES.includes('DocumentList'), false);
    const kept = compactJournalEntries([
      { type: 'DocumentList', hash: 'ff' },
      { type: 'GroupChat', hash: '01' },
      { type: 'GroupChat', hash: '02' }
    ], 2);
    assert.ok(kept.some((row) => row.type === 'DocumentList'));
  });

  it('chains the next frame parent to the collection tip', function () {
    const key = new Key();
    const collection = createCollection();
    assert.strictEqual(collectionTipId(collection), Message.ZERO_PARENT);
    const list = buildDocumentList({
      libraryId: CONTRACT,
      publisher: key.pubkey,
      observedAt: '2026-10-30T00:00:00.000Z',
      documents: [{ id: DOC, name: 'a', mime: 'text/plain', size: 1 }]
    });
    const msg = Message.fromLegacyBody('CONTRACT_MESSAGE', Object.assign({ contract: CONTRACT }, list));
    Message.setMessageParent(msg, collectionTipId(collection));
    msg.signWithKey(key);
    const saved = ingest(collection, msg);
    assert.strictEqual(saved.accepted, true, saved.error);
    assert.strictEqual(collectionTipId(collection), msg.id);
  });

  it('measures an envelope reserve inside the body cap', function () {
    const reserve = contractMessageEnvelopeReserve();
    assert.ok(reserve > 0);
    assert.ok(reserve < MAX_MESSAGE_SIZE);
    assert.strictEqual(ampObjectBudget(), Math.max(1024, MAX_MESSAGE_SIZE - reserve));
  });

  it('keeps a retained document out of inventory and sends it when a request is approved', function () {
    const peer = new Peer({ listen: false, peersDb: null });
    const id = 'retained-doc';
    const body = Buffer.from('hello library');
    assert.strictEqual(peer.retainLocalDocument(id, body), true);
    const listed = peer._collectDocumentCatalogInventoryItems();
    assert.strictEqual(listed.some((item) => item.id === id), false);
    assert.ok(peer.getDocumentBuffer(id).equals(body));

    const sent = [];
    peer.connections.peer = {
      _writeFabric (buf) {
        sent.push(buf);
        return true;
      }
    };
    peer.pendingDocumentRequests.k = {
      key: 'k',
      documentId: id,
      peerAddress: 'peer',
      parsed: {}
    };
    const approved = peer.approveDocumentRequest('k');
    assert.strictEqual(approved.ok, true, approved.error);
    assert.ok(sent.length >= 1);
    assert.strictEqual(peer._collectDocumentCatalogInventoryItems().some((item) => item.id === id), false);
  });
});


const { CONTRACT_BODY_TYPES } = require('../types/contract').namespaces;
const revisions = require('../types/document');

function version (text, name = 'notes.txt') {
  return { id: sha(text), sha256: sha(text), name, mime: 'text/plain', size: Buffer.byteLength(text) };
}

describe('@fabric/core functions/documentRevisions', function () {
  const editor = new Key();
  const other = new Key();
  const outsider = new Key();

  function makeContract (opts = {}) {
    const definition = revisions.buildDocumentContractGenesis(Object.assign({
      name: 'notes.txt',
      mime: 'text/plain',
      publisher: editor.pubkey,
      editors: [other.pubkey],
      created: '2026-11-08T00:00:00.000Z'
    }, opts));
    const publish = revisions.buildDocumentContractPublishMessage({ definition, key: editor });
    const contract = revisions.documentContractId(definition);
    return { definition, publish, contract };
  }

  function revise (contract, previous, revision, text, previousText, key = editor) {
    return revisions.buildDocumentRevisionMessage({
      contract,
      previous,
      document: version(text),
      revision,
      previousDocumentIdentifier: previousText == null ? null : sha(previousText),
      editedAt: '2026-11-08T00:00:0' + revision + '.000Z',
      key
    });
  }

  function chain () {
    const c = makeContract();
    const r1 = revise(c.contract, c.publish, 1, 'one');
    const r2 = revise(c.contract, r1, 2, 'two', 'one', other);
    const r3 = revise(c.contract, r2, 3, 'three', 'two');
    return Object.assign(c, { r1, r2, r3 });
  }

  it('registers DocumentRevision as a shared contract body type', function () {
    assert.strictEqual(CONTRACT_BODY_TYPES.DocumentRevision, 'DocumentRevision');
    assert.strictEqual(revisions.DOCUMENT_REVISION_TYPE, 'DocumentRevision');
  });

  it('builds a genesis with the publisher as an editor', function () {
    const { definition, contract } = makeContract({ nonce: 'ab'.repeat(16) });
    assert.strictEqual(definition.type, 'DocumentContract');
    assert.ok(definition.members.signers.includes(editor.pubkey.slice(2)));
    assert.ok(definition.members.signers.includes(other.pubkey.slice(2)));
    assert.deepStrictEqual(definition.primitives.messageTypes, ['DocumentRevision']);
    assert.match(contract, /^[0-9a-f]{64}$/);
    const again = makeContract({ nonce: 'ab'.repeat(16) });
    assert.strictEqual(again.contract, contract, 'same genesis, same id');
    assert.notStrictEqual(makeContract().contract, makeContract().contract, 'random nonce separates contracts');
  });

  it('refuses a publish signed by a non-editor', function () {
    const definition = revisions.buildDocumentContractGenesis({ name: 'x', publisher: editor.pubkey });
    assert.throws(() => revisions.buildDocumentContractPublishMessage({ definition, key: outsider }), /editors/);
  });

  it('chains revisions with header parents and folds them in any order', function () {
    const c = chain();
    assert.strictEqual(c.r1.parent, c.publish.id);
    assert.strictEqual(c.r2.parent, c.r1.id);
    const frames = [c.r3, c.publish, c.r2, c.r1].map((m) => m.toBuffer().toString('hex'));
    const fold = revisions.foldDocumentRevisions(frames);
    assert.strictEqual(fold.ok, true);
    assert.strictEqual(fold.contractId, c.contract);
    assert.deepStrictEqual(fold.revisions.map((r) => r.revision), [1, 2, 3]);
    assert.strictEqual(fold.head.documentIdentifier, sha('three'));
    assert.strictEqual(fold.revisions[1].author, other.pubkey.slice(2));
    assert.strictEqual(fold.forks.length, 0);
    assert.strictEqual(fold.invalid.length, 0);
    assert.strictEqual(fold.frames.length, 4);
    assert.strictEqual(fold.frames[0].id, c.publish.id);
  });

  it('rejects a revision signed by a non-editor', function () {
    const c = chain();
    const forged = revise(c.contract, c.r3, 4, 'four', 'three', outsider);
    const fold = revisions.foldDocumentRevisions([c.publish, c.r1, c.r2, c.r3, forged].map((m) => m.toBuffer()));
    assert.strictEqual(fold.head.revision, 3);
    assert.ok(fold.invalid.some((row) => row.id === forged.id && /editor/.test(row.reason)));
  });

  it('rejects a revision gap and a wrong previous identifier', function () {
    const c = chain();
    const gap = revise(c.contract, c.r3, 5, 'five', 'three');
    const wrongPrevious = revise(c.contract, c.r3, 4, 'four', 'one');
    const fold = revisions.foldDocumentRevisions([c.publish, c.r1, c.r2, c.r3, gap, wrongPrevious].map((m) => m.toBuffer()));
    assert.strictEqual(fold.head.revision, 3);
    assert.ok(fold.invalid.some((row) => row.id === gap.id && /follow/.test(row.reason)));
    assert.ok(fold.invalid.some((row) => row.id === wrongPrevious.id && /previousDocumentIdentifier/.test(row.reason)));
  });

  it('keeps both edits of a forked parent and picks a deterministic head', function () {
    const c = chain();
    const a = revise(c.contract, c.r2, 3, 'three-b', 'two', other);
    const fold = revisions.foldDocumentRevisions([c.publish, c.r1, c.r2, c.r3, a].map((m) => m.toBuffer()));
    const expectedHead = c.r3.id < a.id ? c.r3 : a;
    assert.strictEqual(fold.head.frameId, expectedHead.id);
    assert.strictEqual(fold.forks.length, 1);
    assert.strictEqual(fold.forks[0].revision, 3);
    const reversed = revisions.foldDocumentRevisions([a, c.r3, c.r2, c.r1, c.publish].map((m) => m.toBuffer()));
    assert.strictEqual(reversed.head.frameId, fold.head.frameId);
  });

  it('reports a revision whose parent is missing', function () {
    const c = chain();
    const fold = revisions.foldDocumentRevisions([c.publish, c.r1, c.r3].map((m) => m.toBuffer()));
    assert.strictEqual(fold.head.revision, 1);
    assert.ok(fold.invalid.some((row) => row.id === c.r3.id && /missing/.test(row.reason)));
  });

  it('builds provenance for an older version without later edits, and verifies it offline', function () {
    const c = chain();
    const frames = [c.publish, c.r1, c.r2, c.r3].map((m) => m.toBuffer().toString('hex'));
    const provenance = revisions.documentProvenance(frames, sha('two'));
    assert.strictEqual(provenance.type, 'DocumentProvenance');
    assert.strictEqual(provenance.revision, 2);
    assert.strictEqual(provenance.collection.type, 'FabricMessageCollection');
    assert.strictEqual(provenance.collection.count, 3);
    const roundTrip = JSON.parse(JSON.stringify(provenance));
    const checked = revisions.verifyDocumentProvenance(roundTrip, { documentIdentifier: sha('two'), sha256: sha('two') });
    assert.strictEqual(checked.ok, true, checked.reason);
    assert.strictEqual(checked.contractId, c.contract);
    assert.strictEqual(checked.revision, 2);
    assert.deepStrictEqual(checked.revisions.map((r) => r.documentIdentifier), [sha('one'), sha('two')]);
    assert.strictEqual(revisions.documentProvenance(frames, sha('missing')), null);
  });

  it('gives a renamed version (same content id) the provenance of its latest revision', function () {
    const c = makeContract();
    const r1 = revise(c.contract, c.publish, 1, 'same');
    const r2 = revisions.buildDocumentRevisionMessage({
      contract: c.contract,
      previous: r1,
      document: version('same', 'renamed.txt'),
      revision: 2,
      previousDocumentIdentifier: sha('same'),
      key: editor
    });
    const provenance = revisions.documentProvenance([c.publish, r1, r2].map((m) => m.toBuffer()), sha('same'));
    assert.strictEqual(provenance.revision, 2);
    assert.strictEqual(revisions.verifyDocumentProvenance(provenance).ok, true);
  });

  it('refuses a tampered provenance', function () {
    const c = chain();
    const provenance = revisions.documentProvenance([c.publish, c.r1, c.r2].map((m) => m.toBuffer()), sha('two'));
    const tampered = JSON.parse(JSON.stringify(provenance));
    const last = tampered.collection.messages[2];
    const buf = Buffer.from(last.hex, 'hex');
    buf[buf.length - 3] ^= 0x01;
    last.hex = buf.toString('hex');
    delete last.hash;
    const checked = revisions.verifyDocumentProvenance(tampered);
    assert.strictEqual(checked.ok, false);
    const claimed = revisions.verifyDocumentProvenance(provenance, { documentIdentifier: sha('one') });
    assert.strictEqual(claimed.ok, false);
    assert.match(claimed.reason, /another document/);
    const wrongRevision = Object.assign({}, provenance, { revision: 3 });
    assert.strictEqual(revisions.verifyDocumentProvenance(wrongRevision).ok, false);
  });

  it('passes a content-hash check only when the last revision commits to that hash', function () {
    const c = makeContract();
    const named = revisions.buildDocumentRevisionMessage({
      contract: c.contract,
      previous: c.publish,
      document: { id: 'release-notes', name: 'notes.txt', mime: 'text/plain' },
      revision: 1,
      key: editor
    });
    const unbound = revisions.documentProvenance([c.publish, named].map((m) => m.toBuffer()), 'release-notes');
    assert.strictEqual(revisions.verifyDocumentProvenance(unbound, { documentIdentifier: 'release-notes' }).ok, true);
    const noHash = revisions.verifyDocumentProvenance(unbound, { documentIdentifier: 'release-notes', sha256: sha('anything') });
    assert.strictEqual(noHash.ok, false);
    assert.match(noHash.reason, /does not commit/);

    const byIdentifier = revisions.buildDocumentRevisionMessage({
      contract: c.contract,
      previous: c.publish,
      document: { id: sha('body'), name: 'notes.txt', mime: 'text/plain' },
      revision: 1,
      key: editor
    });
    const idOnly = revisions.documentProvenance([c.publish, byIdentifier].map((m) => m.toBuffer()), sha('body'));
    assert.strictEqual(revisions.verifyDocumentProvenance(idOnly, { sha256: sha('body') }).ok, true);
    assert.match(revisions.verifyDocumentProvenance(idOnly, { sha256: sha('other') }).reason, /does not match/);

    const full = chain();
    const provenance = revisions.documentProvenance([full.publish, full.r1, full.r2].map((m) => m.toBuffer()), sha('two'));
    assert.strictEqual(revisions.verifyDocumentProvenance(provenance, { sha256: sha('two').toUpperCase() }).ok, true);
    assert.match(revisions.verifyDocumentProvenance(provenance, { sha256: sha('one') }).reason, /does not match/);
    const malformed = revisions.verifyDocumentProvenance(provenance, { sha256: 'not-a-digest' });
    assert.strictEqual(malformed.ok, false);
    assert.match(malformed.reason, /64-hex/);
    const empty = revisions.verifyDocumentProvenance(provenance, { sha256: '' });
    assert.strictEqual(empty.ok, false);
    assert.match(empty.reason, /expected sha256/);
    const badContract = revisions.verifyDocumentProvenance(provenance, { contractId: 'abc' });
    assert.strictEqual(badContract.ok, false);
    assert.match(badContract.reason, /64-hex/);
    assert.strictEqual(revisions.foldDocumentRevisions(provenance, {}).ok, true);
  });

  it('checks a content hash against the signed sha256 before the identifier, in any case', function () {
    const c = makeContract();
    function signed (sha256) {
      const body = revisions.buildDocumentRevisionBody({
        contract: c.contract,
        document: { id: sha('identifier'), name: 'notes.txt', mime: 'text/plain' },
        revision: 1
      });
      body.sha256 = sha256;
      const message = Message.fromLegacyBody('CONTRACT_MESSAGE', body);
      message.parent = c.publish.id;
      message.signWithKey(editor);
      return revisions.documentProvenance([c.publish, message].map((m) => m.toBuffer()), sha('identifier'));
    }

    const distinct = signed(sha('content'));
    assert.strictEqual(revisions.verifyDocumentProvenance(distinct, { sha256: sha('content') }).ok, true);
    assert.match(revisions.verifyDocumentProvenance(distinct, { sha256: sha('identifier') }).reason, /does not match/);

    const upper = signed(sha('content').toUpperCase());
    assert.strictEqual(revisions.verifyDocumentProvenance(upper, { sha256: sha('content') }).ok, true);

    const malformed = revisions.verifyDocumentProvenance(signed('not-a-digest'), { sha256: sha('identifier') });
    assert.strictEqual(malformed.ok, false);
    assert.match(malformed.reason, /revision sha256/);

    const empty = revisions.verifyDocumentProvenance(signed(''), { sha256: sha('identifier') });
    assert.strictEqual(empty.ok, false, 'an empty signed sha256 does not fall back to the identifier');
    assert.match(empty.reason, /revision sha256/);

    const asArray = revisions.verifyDocumentProvenance(signed([sha('content')]), { sha256: sha('content') });
    assert.strictEqual(asArray.ok, false, 'a signed digest must be a string');
    assert.match(asArray.reason, /revision sha256/);

    const explicitNull = revisions.verifyDocumentProvenance(signed(null), { sha256: sha('identifier') });
    assert.strictEqual(explicitNull.ok, false, 'a signed null sha256 does not fall back to the identifier');
    assert.match(explicitNull.reason, /revision sha256/);
  });

  it('parses frames into publish and revision views', function () {
    const c = chain();
    const pub = revisions.parseDocumentContractFrame(c.publish.toBuffer());
    assert.strictEqual(pub.kind, 'publish');
    assert.strictEqual(pub.contractId, c.contract);
    assert.ok(Message.isZeroParent(pub.parent));
    const rev = revisions.parseDocumentContractFrame('fabric:' + c.r1.toBuffer().toString('hex'));
    assert.strictEqual(rev.ok, true);
    assert.strictEqual(rev.kind, 'revision');
    assert.strictEqual(rev.body.documentIdentifier, sha('one'));
    const unrelated = Message.fromLegacyBody('CONTRACT_MESSAGE', { contract: c.contract, type: 'GroupChat', text: 'hi' });
    unrelated.signWithKey(editor);
    assert.strictEqual(revisions.parseDocumentContractFrame(unrelated.toBuffer()).ok, false);
  });
});

describe('discovery seals', function () {
  it('refuses a blob index past the document cap', function () {
    const { signerFromPriv32 } = require('../types/htlc');
    const { MAX_DOCUMENT_BLOBS } = require('../constants');
    const sender = crypto.randomBytes(32);
    const recipient = Buffer.from(signerFromPriv32(crypto.randomBytes(32)).publicKey).toString('hex');
    const sealed = Document.sealDiscovery({
      senderPrivateKey: sender,
      recipientPubkey: recipient,
      documentId: 'doc-1',
      blobIndex: MAX_DOCUMENT_BLOBS
    });
    const opened = Document.openDiscovery({ token: sealed.token, privateKey: sender });
    assert.strictEqual(opened.ok, false);
    assert.match(opened.error, /blobIndex/);
  });
});
