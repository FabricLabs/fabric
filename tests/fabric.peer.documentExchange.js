'use strict';

const assert = require('assert');
const crypto = require('crypto');
const Peer = require('../types/peer');
const Document = require('../types/document');
const Message = require('../types/message');
const DocumentExchange = require('../types/documentExchange');

const RATE = 1000;

function offline (extra = {}) {
  const peer = new Peer(Object.assign({ listen: false, networking: false, peersDb: null, upnp: false, peers: [] }, extra));
  peer.on('warning', () => {});
  return peer;
}

/** Two Peers joined by fake connections that deliver signed frames. */
function pair (opts = {}) {
  const buyer = offline(opts.buyer);
  const seller = offline(opts.seller);
  const frames = { toSeller: [], toBuyer: [] };
  buyer.connections.seller = {
    _writeFabric: (buf) => { frames.toSeller.push(buf); setImmediate(() => seller._handleFabricMessage(buf, { name: 'buyer' }, null)); return true; }
  };
  seller.connections.buyer = {
    _writeFabric: (buf) => { frames.toBuyer.push(buf); setImmediate(() => buyer._handleFabricMessage(buf, { name: 'seller' }, null)); return true; }
  };
  buyer.peers.seller = { publicKey: seller.key.pubkey };
  seller.peers.buyer = { publicKey: buyer.key.pubkey };
  return { buyer, seller, frames };
}

function publish (seller, opts = {}) {
  const plain = opts.plain || crypto.randomBytes(5000);
  const doc = Document.seal(plain, { chunkBytes: 2048 });
  const out = seller.publishSealedDocument(doc, Object.assign({ rateSats: RATE, documentId: 'doc' }, opts.terms || {}));
  assert.ok(out.ok, out.error);
  return { plain, doc, blobs: doc.blobs.map((b) => b.index) };
}

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));

describe('@fabric/core/types/peer negotiated blob exchange', function () {
  it('htlc rail end to end: terms, private ciphertexts, funding, reveal, open', async function () {
    const { buyer, seller, frames } = pair();
    const { plain, doc, blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: RATE * blobs.length, rail: 'htlc' });
    assert.ok(opened.ok, opened.error);
    const ready = await delivered;
    assert.strictEqual(ready.priceSats, RATE * blobs.length);
    assert.strictEqual(ready.sellerPubkey, seller.key.pubkey.slice(2));
    // Nothing the seller sent repeats the public document's hashes.
    const sent = frames.toBuyer.map((b) => b.toString('hex')).join('');
    for (const leaf of doc.blobs) {
      assert.ok(!sent.includes(leaf.blobHashHex), 'no public blob hash on the wire');
      assert.ok(!sent.includes(leaf.paymentHashHex), 'no public payment hash on the wire');
    }
    assert.strictEqual(seller.documentExchangePreimage(ready.paymentHashHex), null, 'no preimage before funding');
    const funded = once(seller, 'documentExchangeFunded');
    assert.ok(buyer.fundDocumentExchange(opened.exchangeId, { txid: 'ab'.repeat(32), vout: 0 }).ok);
    const ev = await funded;
    assert.strictEqual(ev.rail, 'htlc');
    assert.strictEqual(seller.documentExchangePreimage(ready.paymentHashHex, { amountSats: RATE }), null, 'an underpaying HTLC gets no preimage');
    assert.ok(seller.documentExchangePreimage(ready.paymentHashHex, { amountSats: ready.priceSats }));
    const complete = once(buyer, 'documentExchangeComplete');
    assert.ok(seller.revealDocumentExchange(opened.exchangeId).ok);
    const done = await complete;
    assert.ok(Buffer.concat(done.blobs.map((b) => b.plaintext)).equals(plain));
  });

  it('two buyers of the same document never see the same ciphertext or payment hash', async function () {
    const { buyer, seller } = pair();
    const { blobs } = publish(seller);
    const a = once(buyer, 'documentExchangeDelivered');
    buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
    const first = await a;
    const b = once(buyer, 'documentExchangeDelivered');
    buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
    const second = await b;
    assert.notStrictEqual(first.paymentHashHex, second.paymentHashHex);
    const [x, y] = buyer.listDocumentExchanges().filter((e) => e.rail === 'htlc');
    assert.notStrictEqual(x.exchangeId, y.exchangeId);
  });

  it('channel rail: the seller hands the preimage to its channel host, the buyer opens from it', async function () {
    const { buyer, seller } = pair();
    const { plain, blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'channel' });
    const ready = await delivered;
    const funded = once(seller, 'documentExchangeFunded');
    buyer.fundDocumentExchange(opened.exchangeId, { channelId: 'c1', htlcId: '4' });
    await funded;
    const preimage = seller.documentExchangePreimage(ready.paymentHashHex, { amountSats: ready.priceSats });
    const out = buyer.openDocumentExchangeWithSecret(ready.paymentHashHex, preimage);
    assert.ok(out.ok, out.error);
    assert.ok(Buffer.concat(out.blobs.map((b) => b.plaintext)).equals(plain));
  });

  it('credit rail: the seller reveals first under its credit policy, the buyer pays after opening', async function () {
    const decisions = [];
    const { buyer, seller } = pair({ seller: { sealedBlobCredit: (r) => { decisions.push(r); return true; } } });
    const { plain, blobs } = publish(seller, { terms: { creditRateSats: 50, creditLimitSats: 1000 } });
    const complete = once(buyer, 'documentExchangeComplete');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 50 * blobs.length, rail: 'credit' });
    const done = await complete;
    assert.ok(Buffer.concat(done.blobs.map((b) => b.plaintext)).equals(plain));
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(decisions[0].ref, opened.exchangeId);
    assert.strictEqual(decisions[0].priceSats, 50 * blobs.length);
    const funded = once(seller, 'documentExchangeFunded');
    assert.ok(buyer.payDocumentExchange(opened.exchangeId, { creditRef: 'transfer-1' }).ok);
    const ev = await funded;
    // The buyer's notice alone does not complete it: the ledger must agree.
    assert.strictEqual(ev.complete, false);
    assert.ok(seller.confirmDocumentExchangeCredit(opened.exchangeId).ok);
    assert.strictEqual(seller.listDocumentExchanges().find((e) => e.exchangeId === opened.exchangeId).status, 'complete');
  });

  it('credit rail: a settled-credit hook completes the exchange on the funded notice', async function () {
    const settled = [];
    const { buyer, seller } = pair({ seller: { sealedBlobCredit: () => true, sealedBlobCreditSettled: (r) => { settled.push(r.ref); return true; } } });
    const { blobs } = publish(seller, { terms: { creditRateSats: 50 } });
    const complete = once(buyer, 'documentExchangeComplete');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 50 * blobs.length, rail: 'credit' });
    await complete;
    const funded = once(seller, 'documentExchangeFunded');
    buyer.payDocumentExchange(opened.exchangeId, { creditRef: opened.exchangeId });
    assert.strictEqual((await funded).complete, true);
    assert.deepStrictEqual(settled, [opened.exchangeId]);
  });

  it('a credit-only listing is not free, and over-limit credit opens reserve nothing', async function () {
    const decisions = [];
    const { buyer, seller } = pair({ seller: { sealedBlobCredit: (r) => { decisions.push(r); return true; } } });
    const { blobs } = publish(seller, { terms: { rateSats: 0, creditRateSats: 50 } });
    for (const [params, pattern] of [
      [{ documentId: 'doc', blobs, maxSats: 0, rail: 'free' }, /not free/],
      [{ documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' }, /credit only/],
      [{ documentId: 'doc', blobs, maxSats: 1, rail: 'credit' }, /maxSats/]
    ]) {
      const refused = once(seller, 'documentExchangeRefused');
      assert.ok(buyer.openDocumentExchange('seller', params).ok);
      assert.match((await refused).reason, pattern);
    }
    assert.strictEqual(decisions.length, 0, 'the credit hook never ran for a refused open');
  });

  it('an open the connection refuses to send is not reported as open', function () {
    const { buyer } = pair();
    buyer.connections.seller._writeFabric = () => false;
    const out = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs: [0], maxSats: 1e6, rail: 'htlc' });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(buyer.listDocumentExchanges().length, 0);
  });

  it('free rail: a free document goes out with its secret', async function () {
    const { buyer, seller } = pair();
    const { plain, blobs } = publish(seller, { terms: { rateSats: 0 } });
    const complete = once(buyer, 'documentExchangeComplete');
    buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 0, rail: 'free' });
    const done = await complete;
    assert.ok(Buffer.concat(done.blobs.map((b) => b.plaintext)).equals(plain));
  });

  it('the seller refuses opens it cannot honor, with a signed abort', async function () {
    const { buyer, seller } = pair();
    const { blobs } = publish(seller);
    const cases = [
      [{ documentId: 'nope', blobs, maxSats: 1e6, rail: 'htlc' }, /not held/],
      [{ documentId: 'doc', blobs, maxSats: 10, rail: 'htlc' }, /maxSats/],
      [{ documentId: 'doc', blobs, maxSats: 0, rail: 'free' }, /not free/],
      [{ documentId: 'doc', blobs, maxSats: 1e6, rail: 'credit' }, /no credit/]
    ];
    for (const [params, pattern] of cases) {
      const aborted = once(buyer, 'documentExchangeAborted');
      const refused = once(seller, 'documentExchangeRefused');
      const opened = buyer.openDocumentExchange('seller', params);
      assert.ok(opened.ok, opened.error);
      const [ev, why] = await Promise.all([aborted, refused]);
      assert.strictEqual(ev.exchangeId, opened.exchangeId);
      assert.match(why.reason, pattern);
    }
  });

  it('ignores exchange frames that were relayed or come from another peer', async function () {
    const { buyer, seller } = pair();
    const { blobs } = publish(seller);
    const open = DocumentExchange.createOpen({ documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' }, buyer.key.private);
    const frame = Message.fromLegacyBody('DOCUMENT_EXCHANGE', open).signWithKey(buyer.key).toBuffer();
    let quoted = 0;
    seller.on('documentExchangeQuoted', () => quoted++);
    seller._handleFabricMessage(frame, { name: 'buyer' }, null, { relayedAsIs: true });
    // An open whose body signer is not the frame's author.
    const stranger = DocumentExchange.createOpen({ documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' }, crypto.randomBytes(32));
    seller._handleFabricMessage(Message.fromLegacyBody('DOCUMENT_EXCHANGE', stranger).signWithKey(buyer.key).toBuffer(), { name: 'buyer' }, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(quoted, 0);
  });

  it('a buyer that restarts after funding still opens with the secret (export / import)', async function () {
    const { buyer, seller } = pair();
    const { plain, blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
    const ready = await delivered;
    buyer.fundDocumentExchange(opened.exchangeId, { txid: 'aa'.repeat(32) });
    const snapshot = JSON.parse(JSON.stringify(buyer.exportDocumentExchanges()));
    assert.strictEqual(snapshot.exchanges.length, 1);
    // A new process with the same key: restore, then learn the secret from the claim.
    const restarted = new Peer({ listen: false, networking: false, peersDb: null, upnp: false, peers: [], key: { private: buyer.key.private.toString('hex') } });
    restarted.on('warning', () => {});
    assert.strictEqual(restarted.importDocumentExchanges(snapshot), 1);
    const secret = seller.documentExchangePreimage(ready.paymentHashHex, { amountSats: ready.priceSats });
    const out = restarted.openDocumentExchangeWithSecret(ready.paymentHashHex, secret);
    assert.ok(out.ok, out.error);
    assert.ok(Buffer.concat(out.blobs.map((b) => b.plaintext)).equals(plain));
  });

  it('caps open exchanges per peer', function () {
    const { buyer } = pair({ buyer: { documentExchanges: { maxPerPeer: 2 } } });
    assert.ok(buyer.openDocumentExchange('seller', { documentId: 'doc', blobs: [0], maxSats: 1e6, rail: 'htlc' }).ok);
    assert.ok(buyer.openDocumentExchange('seller', { documentId: 'doc', blobs: [0], maxSats: 1e6, rail: 'htlc' }).ok);
    assert.match(buyer.openDocumentExchange('seller', { documentId: 'doc', blobs: [0], maxSats: 1e6, rail: 'htlc' }).error, /too many/);
    assert.match(buyer.openDocumentExchange('nobody', { documentId: 'doc', blobs: [0], maxSats: 1, rail: 'htlc' }).error, /not connected/);
  });
});
