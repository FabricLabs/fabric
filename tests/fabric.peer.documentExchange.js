'use strict';

const assert = require('assert');
const crypto = require('crypto');
const Peer = require('../types/peer');
const Key = require('../types/key');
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
    // Completion names the terms' signer, so a listener can check the terms
    // even when no delivered event came first.
    assert.strictEqual(String(done.sellerPubkey).slice(-64), seller.key.pubkey.slice(2));
    assert.strictEqual(done.priceSats, 50 * blobs.length);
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

  it('a document published free is listed for exchange and bought on the free rail', async function () {
    const { buyer, seller } = pair();
    const plain = 'free text '.repeat(500);
    seller._publishDocument('note', plain, 0);
    const items = seller._sealedBlobInventoryItems({});
    const item = items.find((i) => (i.id || i.documentId) === 'note');
    assert.ok(item, 'listed for exchange');
    assert.strictEqual(Number(item.rateSats) || 0, 0);
    assert.ok(!seller._documentPriced('note'));
    const doc = seller._getSealedBlobDocument('note');
    const complete = once(buyer, 'documentExchangeComplete');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'note', blobs: doc.blobs.map((b) => b.index), maxSats: 0, rail: 'free' });
    assert.ok(opened.ok, opened.error);
    const done = await complete;
    assert.strictEqual(Buffer.concat(done.blobs.map((b) => b.plaintext)).toString('utf8'), plain);

    // Keys are not kept across restarts: a free listing is sealed again.
    seller._sealedBlobSecrets.clear();
    assert.ok(seller._getSealedBlobDocument('note'), 'resealed from the plaintext');
    // Repriced, then free again: the priced listing is replaced.
    seller._publishDocument('note', plain, 1000);
    assert.ok(seller._documentPriced('note'));
    seller._publishDocument('note', plain, 0);
    assert.ok(!seller._documentPriced('note'));
    assert.ok(!seller._state.content.documentCreditRates.note);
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
  describe('review fixes (R10)', function () {
    it('releases no preimage for an amount that is not a whole number of sats', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
      const ready = await delivered;
      for (const amountSats of ['not a number', NaN, -1, 1.5, Infinity]) {
        assert.strictEqual(seller.documentExchangePreimage(ready.paymentHashHex, { amountSats }), null, String(amountSats));
      }
      assert.ok(seller.documentExchangePreimage(ready.paymentHashHex, { amountSats: ready.priceSats }), 'the exact price still works');
    });

    it('a restored seller row follows its buyer to a new address by signed key', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
      await delivered;
      // The seller restarts; the buyer reconnects from another port.
      const snapshot = JSON.parse(JSON.stringify(seller.exportDocumentExchanges()));
      const restarted = offline({ key: { private: seller.key.private.toString('hex') } });
      assert.strictEqual(restarted.importDocumentExchanges(snapshot), 1);
      restarted.connections['buyer:40001'] = {
        _writeFabric: (buf) => { setImmediate(() => buyer._handleFabricMessage(buf, { name: 'seller' }, null)); return true; }
      };
      buyer.connections.seller._writeFabric = (buf) => { setImmediate(() => restarted._handleFabricMessage(buf, { name: 'buyer:40001' }, null)); return true; };
      const funded = once(restarted, 'documentExchangeFunded');
      assert.ok(buyer.fundDocumentExchange(opened.exchangeId, { txid: 'ab'.repeat(32), vout: 0 }).ok);
      const ev = await funded;
      assert.strictEqual(ev.origin, 'buyer:40001');
      assert.strictEqual(restarted.listDocumentExchanges()[0].peer, 'buyer:40001');

      // Another key on the new address is not the counterparty.
      const stranger = offline();
      const forged = Message.fromLegacyBody('DOCUMENT_EXCHANGE', { type: DocumentExchange.TYPES.ABORT, exchangeId: opened.exchangeId }).signWithKey(stranger.key).toBuffer();
      restarted._handleFabricMessage(forged, { name: 'stranger:1' }, null);
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(restarted.listDocumentExchanges()[0].peer, 'buyer:40001');
    });

    it('refuses an open for a blob it does not hold before the credit hook runs', async function () {
      const decisions = [];
      const { buyer, seller } = pair({ seller: { sealedBlobCredit: (r) => { decisions.push(r); return true; } } });
      const { blobs } = publish(seller, { terms: { creditRateSats: 50 } });
      const refused = once(seller, 'documentExchangeRefused');
      buyer.openDocumentExchange('seller', { documentId: 'doc', blobs: [blobs.length + 5], maxSats: 1e6, rail: 'credit' });
      assert.match((await refused).reason, /not held/);
      assert.strictEqual(decisions.length, 0);
    });

    it('reports a funded notice the connection refused, and resends it', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
      await delivered;
      const write = buyer.connections.seller._writeFabric;
      buyer.connections.seller._writeFabric = () => false;
      const out = buyer.fundDocumentExchange(opened.exchangeId, { txid: 'ab'.repeat(32), vout: 0 });
      assert.strictEqual(out.ok, false);
      assert.strictEqual(out.recorded, true);
      buyer.connections.seller._writeFabric = write;
      const funded = once(seller, 'documentExchangeFunded');
      assert.ok(buyer.resendDocumentExchangeFunded(opened.exchangeId).ok);
      assert.strictEqual((await funded).exchangeId, opened.exchangeId);
    });

    it('an overdue unsettled credit exchange frees its slot but can still be confirmed', async function () {
      const { buyer, seller } = pair({ seller: { sealedBlobCredit: () => true, documentExchanges: { maxPerPeer: 1 } } });
      const { blobs } = publish(seller, { terms: { creditRateSats: 50 } });
      const complete = once(buyer, 'documentExchangeComplete');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'credit', ttlMs: 60000 });
      await complete;
      const row = seller._documentExchanges.get(opened.exchangeId);
      row.exchange._state.terms.expiresAt = Date.now() - 1;
      assert.ok(seller._exchangeRoom('buyer'), 'the abandoned credit no longer holds the slot');
      assert.strictEqual(seller.listDocumentExchanges().find((e) => e.exchangeId === opened.exchangeId).creditOverdue, true);
      assert.ok(seller.confirmDocumentExchangeCredit(opened.exchangeId).ok, 'a late transfer still settles it');
      assert.strictEqual(seller._creditReceivables.size, 0);
    });

    it('keeps a funded notice pending when the seller has no authenticated connection', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
      await delivered;
      const write = buyer.connections.seller._writeFabric;
      buyer.connections.seller._writeFabric = () => false;
      assert.strictEqual(buyer.fundDocumentExchange(opened.exchangeId, { txid: 'ab'.repeat(32), vout: 0 }).recorded, true);
      // Someone else now holds the seller's old address.
      let wrote = 0;
      buyer.connections.seller = { _writeFabric: () => { wrote++; return true; } };
      buyer._connectionPeerKey = () => 'ee'.repeat(32);
      const out = buyer.resendDocumentExchangeFunded(opened.exchangeId);
      assert.deepStrictEqual(out, { ok: false, error: 'seller not connected' });
      assert.strictEqual(wrote, 0);
      // The seller reconnects on another address: the notice goes there.
      const sellerKey = Key.pubkeyXOnly(seller.key.pubkey);
      buyer.connections['seller:2'] = { _writeFabric: write };
      buyer._connectionPeerKey = (addr) => (addr === 'seller:2' ? sellerKey : 'ee'.repeat(32));
      const funded = once(seller, 'documentExchangeFunded');
      assert.ok(buyer.resendDocumentExchangeFunded(opened.exchangeId).ok);
      await funded;
      assert.strictEqual(buyer._documentExchanges.get(opened.exchangeId).peer, 'seller:2');
    });

    it('cancelFunding lets a buyer whose payment never started abort and expire again', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'htlc' });
      await delivered;
      const ex = buyer._documentExchanges.get(opened.exchangeId).exchange;
      assert.ok(ex.cancelFunding().ok, 'nothing begun');
      assert.ok(ex.beginFunding().ok);
      assert.strictEqual(ex.fundingStarted, true);
      assert.ok(ex.cancelFunding().ok);
      assert.strictEqual(ex.fundingStarted, false);
      ex._state.terms.expiresAt = Date.now() - 1;
      assert.strictEqual(ex._expired(), true);
      const sellerEx = seller._exchangeRowById(opened.exchangeId).exchange;
      assert.strictEqual(sellerEx.cancelFunding().ok, false);
    });

    it('a refused ciphertext keeps a free exchange open until it is redelivered', async function () {
      const { buyer, seller } = pair();
      const { blobs } = publish(seller, { terms: { rateSats: 0 } });
      const write = seller._writeExchangeFrame.bind(seller);
      let refuse = true;
      seller._writeExchangeFrame = (to, type, body) => (refuse && type === 'DOCUMENT_EXCHANGE_BLOB') ? false : write(to, type, body);
      const undelivered = once(seller, 'documentExchangeUndelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 0, rail: 'free' });
      const report = await undelivered;
      assert.deepStrictEqual(report.blobs, blobs);
      const row = seller._documentExchanges.get(opened.exchangeId);
      assert.strictEqual(row.exchange.toJSON().status, 'quoted', 'no reveal while blobs are missing');
      assert.deepStrictEqual(row.exchange.undelivered, blobs);
      refuse = false;
      const complete = once(buyer, 'documentExchangeComplete');
      const again = seller.redeliverDocumentExchange(opened.exchangeId);
      assert.strictEqual(again.ok, true);
      assert.deepStrictEqual(again.undelivered, []);
      await complete;
      assert.deepStrictEqual(row.exchange.undelivered, []);
      assert.strictEqual(seller.redeliverDocumentExchange('00'.repeat(32)).ok, false);
    });

    it('an evicted credit receivable is reported and can still be reconciled', async function () {
      const { buyer, seller } = pair({ seller: { sealedBlobCredit: () => true, documentExchanges: { maxPerPeer: 1, maxOpen: 1 } } });
      const { blobs } = publish(seller, { terms: { creditRateSats: 50 } });
      const complete = once(buyer, 'documentExchangeComplete');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'credit', ttlMs: 60000 });
      await complete;
      const row = seller._documentExchanges.get(opened.exchangeId);
      row.exchange._state.terms.expiresAt = Date.now() - 1;
      seller._exchangeRoom('buyer');
      // Fill past the bound (maxOpen * 4) with stand-in receivables.
      for (let i = 0; i < 4; i++) seller._creditReceivables.set('ff'.repeat(31) + String(i).padStart(2, '0'), row);
      const evicted = once(seller, 'documentExchangeCreditEvicted');
      seller._exchangeRoom('buyer');
      const receivable = await evicted;
      assert.strictEqual(receivable.exchangeId, opened.exchangeId);
      assert.strictEqual(receivable.origin, row.peer);
      assert.ok(Number.isFinite(receivable.evictedAt));
      assert.ok(!seller._creditReceivables.has(opened.exchangeId));
      const late = seller.confirmDocumentExchangeCredit(opened.exchangeId);
      assert.strictEqual(late.ok, true);
      assert.strictEqual(late.evicted, true);
      assert.strictEqual(late.receivable.exchangeId, opened.exchangeId);
      assert.strictEqual(seller.confirmDocumentExchangeCredit(opened.exchangeId).ok, false, 'reconciled once');
    });

    it('bans the address a hostname connection reached, and checks it before dialing', function () {
      const peer = offline();
      peer.connections['seed.example:7777'] = { remoteAddress: '203.0.113.9' };
      peer._banPeer('seed.example:7777', 'test');
      assert.ok(peer._peerBans.has('ip:203.0.113.9'));
      delete peer.connections['seed.example:7777'];
      peer._peerBans.delete('addr:seed.example:7777');
      const warnings = [];
      peer.on('warning', (w) => warnings.push(String(w)));
      // Refused, not thrown: this runs from an async lookup callback.
      assert.doesNotThrow(() => peer._connect('seed.example:7777', { address: '203.0.113.9', trusted: true }));
      assert.ok(warnings.some((w) => /203\.0\.113\.9 is banned/.test(w)));
      assert.ok(!peer._outboundDialTargets.has('seed.example:7777'), 'no dial state left behind');
    });
  });
});
