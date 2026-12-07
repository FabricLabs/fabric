'use strict';

const assert = require('assert');
const crypto = require('crypto');
const DocumentExchange = require('../types/documentExchange');
const Document = require('../types/document');

const {
  createOpen,
  readOpen,
  readTerms,
  createTerms,
  sealExchange,
  openExchangeBlob,
  bodyId,
  verifyFraud,
  readReveal
} = DocumentExchange;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function setup (opts = {}) {
  let t = 1_000_000;
  const now = () => t;
  const plain = opts.plain || crypto.randomBytes(5000);
  const doc = Document.seal(plain, { chunkBytes: 2048 });
  const buyerKey = crypto.randomBytes(32);
  const sellerKey = crypto.randomBytes(32);
  const buyer = new DocumentExchange({ role: 'buyer', key: buyerKey, now });
  const seller = new DocumentExchange({ role: 'seller', key: sellerKey, now });
  const toSeller = [];
  const toBuyer = [];
  const deliveries = [];
  buyer.on('send', (b) => toSeller.push(b));
  seller.on('send', (b) => toBuyer.push(b));
  seller.on('deliver', (d) => deliveries.push(d));
  const plaintextFor = (i) => {
    const leaf = doc.blob(i);
    if (!leaf) return null;
    return Document.openCiphertext(doc.bytesFor(i), doc.keyFor(i), leaf.iv);
  };
  return { doc, plain, buyer, seller, buyerKey, sellerKey, toSeller, toBuyer, deliveries, plaintextFor, advance: (ms) => { t += ms; }, now };
}

function run (m, rail, priceSats) {
  const blobs = m.doc.blobs.map((b) => b.index);
  const open = m.buyer.start({ documentId: 'doc', blobs, maxSats: 5000, rail });
  const quoted = m.seller.quote(open, { plaintextFor: m.plaintextFor, priceSats });
  assert.ok(quoted.ok, quoted.error);
  assert.ok(m.buyer.receiveTerms(m.toBuyer.find((b) => b.type === DocumentExchange.TYPES.TERMS)).ok);
  return quoted;
}

describe('@fabric/core/types/documentExchange', function () {
  describe('crypto', function () {
    it('seals each exchange under a fresh secret: equal plaintext never gives equal hashes', function () {
      const plaintext = Buffer.from('Vault access code: 4821');
      const id = crypto.randomBytes(32).toString('hex');
      const a = sealExchange({ exchangeId: id, blobs: [{ index: 0, plaintext }] });
      const b = sealExchange({ exchangeId: id, blobs: [{ index: 0, plaintext }] });
      assert.notStrictEqual(a.paymentHashHex, b.paymentHashHex);
      assert.notStrictEqual(a.blobs[0].blobHashHex, b.blobs[0].blobHashHex);
      assert.strictEqual(a.paymentHashHex, sha256(Buffer.from(a.secretHex, 'hex')));
      const opened = openExchangeBlob({ secretHex: a.secretHex, exchangeId: id, index: 0, iv: a.blobs[0].iv, ciphertext: a.blobs[0].ciphertext });
      assert.ok(opened.equals(plaintext));
    });

    it('binds each blob to its exchange and index', function () {
      const id = crypto.randomBytes(32).toString('hex');
      const s = sealExchange({ exchangeId: id, blobs: [{ index: 0, plaintext: Buffer.from('a') }, { index: 1, plaintext: Buffer.from('b') }] });
      const other = crypto.randomBytes(32).toString('hex');
      assert.throws(() => openExchangeBlob({ secretHex: s.secretHex, exchangeId: other, index: 0, iv: s.blobs[0].iv, ciphertext: s.blobs[0].ciphertext }));
      assert.throws(() => openExchangeBlob({ secretHex: s.secretHex, exchangeId: id, index: 1, iv: s.blobs[0].iv, ciphertext: s.blobs[0].ciphertext }));
      assert.throws(() => openExchangeBlob({ secretHex: crypto.randomBytes(32).toString('hex'), exchangeId: id, index: 0, iv: s.blobs[0].iv, ciphertext: s.blobs[0].ciphertext }));
    });
  });

  describe('bodies', function () {
    it('open and terms are signed under the exchange tag and bound to each other', function () {
      const buyerKey = crypto.randomBytes(32);
      const sellerKey = crypto.randomBytes(32);
      const open = createOpen({ documentId: 'doc', blobs: [0, 1], maxSats: 900, rail: 'htlc' }, buyerKey);
      const read = readOpen(open);
      assert.ok(read.ok, read.error);
      assert.strictEqual(readOpen(Object.assign({}, open, { maxSats: 901 })).ok, false, 'a changed field breaks the signature');
      const sealed = sealExchange({ exchangeId: open.exchangeId, blobs: [{ index: 0, plaintext: Buffer.from('x') }, { index: 1, plaintext: Buffer.from('y') }] });
      const terms = createTerms({ open: read.open, sealed, priceSats: 800 }, sellerKey);
      assert.ok(readTerms(terms, { open: read.open }).ok);
      assert.ok(!('secretHex' in terms), 'terms never carry the secret');
      assert.ok(!JSON.stringify(terms).includes(sealed.secretHex));
      assert.throws(() => createTerms({ open: read.open, sealed, priceSats: 901 }, sellerKey), /maxSats/);
      const otherOpen = readOpen(createOpen({ documentId: 'doc', blobs: [0, 1], maxSats: 900, rail: 'htlc' }, buyerKey)).open;
      assert.match(readTerms(terms, { open: otherOpen }).error, /another open/);
      const forged = createTerms({ open: read.open, sealed, priceSats: 800 }, crypto.randomBytes(32));
      const pinned = readTerms(forged, { open: read.open, seller: Buffer.from(require('@noble/curves/secp256k1.js').schnorr.getPublicKey(sellerKey)).toString('hex') });
      assert.match(pinned.error, /another seller/);
      const tampered = Object.assign({}, terms, { priceSats: 1 });
      assert.match(readTerms(tampered, { open: read.open }).error, /signature/);
    });

    it('refuses expired opens, terms that outlive them, and blob lists out of order', function () {
      const key = crypto.randomBytes(32);
      assert.throws(() => createOpen({ documentId: 'd', blobs: [1, 0], maxSats: 1, rail: 'htlc' }, key), /increasing/);
      assert.throws(() => createOpen({ documentId: 'd', blobs: [0], maxSats: 1, rail: 'cash' }, key), /rail/);
      const open = createOpen({ documentId: 'd', blobs: [0], maxSats: 1, rail: 'htlc', now: 1000, expiresAt: 2000 }, key);
      assert.match(readOpen(open, { now: 2500 }).error, /expired/);
      const far = createOpen({ documentId: 'd', blobs: [0], maxSats: 1, rail: 'htlc', now: 0, expiresAt: DocumentExchange.MAX_EXCHANGE_TTL_MS * 2 }, key);
      assert.match(readOpen(far, { now: 1 }).error, /too long/);
    });
  });

  describe('state machine', function () {
    it('htlc rail: open → terms → delivered → funded → reveal → complete', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      assert.strictEqual(m.buyer.status, 'terms');
      assert.throws(() => m.buyer.markFunded({ txid: 'aa'.repeat(32) }), /cannot fund while terms/, 'never pay before holding every blob');
      for (const d of m.deliveries) assert.ok(m.buyer.receiveBlob(d).ok);
      assert.strictEqual(m.buyer.status, 'delivered');
      assert.strictEqual(m.seller.preimage(), null, 'no preimage before funding');
      assert.throws(() => m.seller.reveal(), /cannot reveal while quoted/);
      const funded = m.buyer.markFunded({ txid: 'aa'.repeat(32), vout: 0 });
      assert.ok(m.seller.receiveFunded(funded).ok);
      assert.strictEqual(m.seller.preimage(), m.seller.export().secretHex);
      const reveal = m.seller.reveal();
      assert.strictEqual(m.seller.status, 'complete');
      const out = m.buyer.receiveSecret({ reveal });
      assert.ok(out.ok, out.error);
      assert.strictEqual(m.buyer.status, 'complete');
      assert.ok(Buffer.concat(out.blobs.map((b) => b.plaintext)).equals(m.plain));
    });

    it('channel rail opens from a bare preimage (claim witness or fulfil)', function () {
      const m = setup();
      run(m, 'channel', 2000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      m.seller.receiveFunded(m.buyer.markFunded({ channelId: 'c1', htlcId: '7' }));
      const out = m.buyer.receiveSecret({ secretHex: m.seller.preimage() });
      assert.ok(out.ok);
      assert.match(m.buyer.receiveSecret({ secretHex: '00'.repeat(32) }).error || '', /not expected/);
    });

    it('credit rail: the secret comes first, the buyer opens, then pays', function () {
      const m = setup();
      run(m, 'credit', 100);
      const reveal = m.seller.reveal();
      assert.strictEqual(m.seller.status, 'revealed');
      // Secret before the blobs: held until the last one arrives.
      assert.deepStrictEqual(m.buyer.receiveSecret({ reveal }), { ok: true, pending: true });
      let last;
      for (const d of m.deliveries) last = m.buyer.receiveBlob(d);
      assert.ok(last.blobs, 'opened on the last blob');
      assert.strictEqual(m.buyer.status, 'complete');
      const paid = m.buyer.markPaid({ creditRef: 'ref-1', channelId: 'c1' });
      assert.ok(m.seller.receiveFunded(paid).ok);
      // A signed notice is a claim, not a transfer: complete only on confirmation.
      assert.strictEqual(m.seller.status, 'revealed');
      assert.ok(m.seller.confirmCredit().ok);
      assert.strictEqual(m.seller.status, 'complete');
      assert.strictEqual(m.seller.confirmCredit().ok, false);
      assert.throws(() => m.buyer.markPaid({ creditRef: 'ref-2' }), /nothing to pay/);
    });

    it('refuses new funding once the terms have expired, even before tick', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      assert.ok(m.buyer.canFund().ok);
      m.advance(DocumentExchange.MAX_EXCHANGE_TTL_MS + 1);
      const can = m.buyer.canFund();
      assert.strictEqual(can.ok, false);
      assert.strictEqual(m.buyer.status, 'expired');
      assert.throws(() => m.buyer.markFunded({ txid: 'ab'.repeat(32) }), /cannot fund while expired/);
    });

    it('free rail: the reveal follows the blobs with no payment', function () {
      const m = setup();
      run(m, 'free', 0);
      assert.strictEqual(m.seller.status, 'complete');
      const reveal = m.toBuyer.find((b) => b.type === DocumentExchange.TYPES.REVEAL);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      assert.ok(m.buyer.receiveSecret({ reveal }).ok);
      assert.strictEqual(m.buyer.status, 'complete');
    });

    it('refuses a blob the terms do not commit to', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      const d = m.deliveries[0];
      const flipped = Buffer.from(d.ciphertext);
      flipped[0] ^= 1;
      assert.match(m.buyer.receiveBlob({ index: d.index, ciphertext: flipped }).error, /does not match/);
      assert.match(m.buyer.receiveBlob({ index: 999, ciphertext: d.ciphertext }).error, /do not cover/);
    });

    it('records a verifiable fraud proof when the committed blob does not open', function () {
      const m = setup();
      const blobs = m.doc.blobs.map((b) => b.index);
      const open = m.buyer.start({ documentId: 'doc', blobs, maxSats: 5000, rail: 'htlc' });
      // A cheating seller commits to ciphertext sealed under a different secret.
      const read = readOpen(open, { now: m.now() }).open;
      const real = sealExchange({ exchangeId: read.exchangeId, blobs: blobs.map((i) => ({ index: i, plaintext: m.plaintextFor(i) })) });
      const decoy = sealExchange({ exchangeId: read.exchangeId, blobs: blobs.map((i) => ({ index: i, plaintext: m.plaintextFor(i) })) });
      const mixed = { paymentHashHex: real.paymentHashHex, blobs: decoy.blobs };
      const terms = createTerms({ open: read, sealed: mixed, priceSats: 1000 }, m.sellerKey);
      const accepted = m.buyer.receiveTerms(terms);
      assert.ok(accepted.ok, accepted.error);
      for (const b of decoy.blobs) m.buyer.receiveBlob(b);
      m.buyer.markFunded({ txid: 'bb'.repeat(32) });
      const out = m.buyer.receiveSecret({ secretHex: real.secretHex });
      assert.strictEqual(out.ok, false);
      assert.strictEqual(m.buyer.status, 'fraud');
      const verdict = verifyFraud(out.fraud);
      assert.deepStrictEqual(verdict, { ok: true, fraud: true });
      // An honest blob is not fraud, and an unsigned claim proves nothing.
      assert.strictEqual(verifyFraud({ terms: createTerms({ open: read, sealed: real, priceSats: 1000 }, m.sellerKey), secretHex: real.secretHex, index: 0, ciphertext: real.blobs[0].ciphertext }).fraud, false);
      assert.strictEqual(verifyFraud(Object.assign({}, out.fraud, { terms: Object.assign({}, out.fraud.terms, { priceSats: 1 }) })).ok, false);
    });

    it('reveal bodies must hash to the payment hash and come from the seller', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      m.seller.receiveFunded(m.buyer.markFunded({ txid: 'cc'.repeat(32) }));
      const reveal = m.seller.reveal();
      const imposter = Object.assign({}, reveal, { signature: '00'.repeat(64) });
      assert.match(readReveal(imposter, { terms: m.buyer.terms }).error, /signature/);
      assert.match(readReveal(Object.assign({}, reveal, { secretHex: '11'.repeat(32) }), { terms: m.buyer.terms }).error, /payment hash/);
    });

    it('aborts, expires, and keeps illegal transitions out', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      const abort = m.buyer.abort('changed my mind');
      assert.strictEqual(m.buyer.status, 'aborted');
      assert.ok(m.seller.receiveAbort(abort).ok);
      assert.strictEqual(m.seller.status, 'aborted');
      assert.strictEqual(m.buyer.abort(), null);

      const late = setup();
      run(late, 'htlc', 3000);
      late.advance(DocumentExchange.MAX_EXCHANGE_TTL_MS);
      assert.strictEqual(late.buyer.tick(), true);
      assert.strictEqual(late.buyer.status, 'expired');
      assert.strictEqual(late.seller.tick(), true);
    });

    it('keeps a payment begun before the deadline: recorded late, never expired by the clock', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      assert.ok(m.buyer.beginFunding().ok);
      assert.strictEqual(m.buyer.canFund().ok, false, 'a second payment does not start');
      m.advance(DocumentExchange.MAX_EXCHANGE_TTL_MS + 1);
      assert.strictEqual(m.buyer.tick(), false, 'the deadline is not proof of a refund');
      assert.strictEqual(m.buyer.status, 'delivered');
      assert.strictEqual(m.buyer.abort('late'), null, 'no abort while the payment is out');
      m.buyer.markFunded({ txid: 'ab'.repeat(32), vout: 0 });
      assert.strictEqual(m.buyer.status, 'funded');
      assert.strictEqual(m.buyer.tick(), false);
      // The seller's claim reveals the secret: the blobs still open.
      const out = m.buyer.receiveSecret({ secretHex: m.seller.export().secretHex });
      assert.ok(out.ok && out.blobs, out.error);
      assert.strictEqual(m.buyer.status, 'complete');
    });

    it('ends a begun payment only when the host records the refund, and keeps the mark across export', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      assert.ok(m.buyer.beginFunding().ok);
      const back = DocumentExchange.import(m.buyer.export(), { key: m.buyerKey, now: m.now });
      assert.strictEqual(back.fundingStarted, true);
      m.advance(DocumentExchange.MAX_EXCHANGE_TTL_MS + 1);
      assert.strictEqual(back.tick(), false);
      assert.ok(back.markRefunded().ok);
      assert.strictEqual(back.status, 'expired');
      assert.strictEqual(setup().buyer.markRefunded().ok, false, 'nothing to refund before funding');
    });

    it('resends the same signed funded notice', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      const first = m.buyer.markFunded({ txid: 'cd'.repeat(32), vout: 1 });
      assert.deepStrictEqual(m.buyer.resendFunded(), first);
      assert.strictEqual(setup().buyer.resendFunded(), null);
    });

    it('documents a snapshot with no plaintexts', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      assert.ok(!('plaintexts' in m.buyer.export()));
    });

    it('a seller refuses an open for blobs it does not hold', function () {
      const m = setup();
      const open = m.buyer.start({ documentId: 'doc', blobs: [0, 99], maxSats: 5000, rail: 'htlc' });
      assert.match(m.seller.quote(open, { plaintextFor: m.plaintextFor, priceSats: 10 }).error, /blob 99 is not held/);
      assert.strictEqual(m.seller.status, 'new');
    });

    it('exports and imports both sides; the public view hides secrets and bytes', function () {
      const m = setup();
      run(m, 'htlc', 3000);
      for (const d of m.deliveries) m.buyer.receiveBlob(d);
      const buyer = DocumentExchange.import(m.buyer.export(), { key: m.buyerKey, now: m.now });
      const seller = DocumentExchange.import(m.seller.export(), { key: m.sellerKey, now: m.now });
      seller.receiveFunded(buyer.markFunded({ txid: 'dd'.repeat(32) }));
      assert.ok(buyer.receiveSecret({ reveal: seller.reveal() }).ok);
      const view = JSON.stringify(m.seller);
      assert.ok(!view.includes(m.seller.export().secretHex));
      assert.ok(view.includes(m.seller.exchangeId));
      assert.strictEqual(bodyId(m.buyer.open), bodyId(buyer.open));
    });

    it('keeps refused ciphertexts across export and resends the same bytes', function () {
      const m = setup();
      let refuse = true;
      m.seller.on('deliver', (d) => { if (refuse) d.sent = false; });
      const quoted = run(m, 'free', 0);
      assert.strictEqual(m.seller.status, 'quoted', 'no reveal while blobs are unsent');
      assert.deepStrictEqual(quoted.undelivered, m.doc.blobs.map((b) => b.index));
      const restored = DocumentExchange.import(m.seller.export(), { key: m.sellerKey, now: m.now });
      assert.deepStrictEqual(restored.undelivered, quoted.undelivered);
      refuse = false;
      const resent = [];
      restored.on('deliver', (d) => resent.push(d));
      const toBuyer = [];
      restored.on('send', (b) => toBuyer.push(b));
      const out = restored.redeliver();
      assert.deepStrictEqual([out.ok, out.undelivered], [true, []]);
      // The original ciphertexts, which the signed terms commit to.
      assert.deepStrictEqual(resent.map((d) => Buffer.from(d.ciphertext).toString('hex')), quoted.deliveries.map((d) => Buffer.from(d.ciphertext).toString('hex')));
      for (const d of resent) assert.ok(m.buyer.receiveBlob(d).ok);
      const reveal = toBuyer.find((b) => b.type === DocumentExchange.TYPES.REVEAL);
      assert.ok(reveal, 'the free rail reveals once every blob went out');
      assert.ok(m.buyer.receiveSecret({ reveal }).ok);
      assert.strictEqual(m.buyer.status, 'complete');
      // A snapshot with nothing pending restores nothing pending.
      assert.deepStrictEqual(DocumentExchange.import(restored.export(), { key: m.sellerKey, now: m.now }).undelivered, []);
    });

    it('a revealed credit exchange resends a refused ciphertext without a second reveal', function () {
      const m = setup();
      let refuse = true;
      m.seller.on('deliver', (d) => { if (refuse && d.index === 1) d.sent = false; });
      run(m, 'credit', 150);
      m.seller.reveal();
      assert.strictEqual(m.seller.status, 'revealed');
      assert.deepStrictEqual(m.seller.undelivered, [1]);
      refuse = false;
      const reveals = () => m.toBuyer.filter((b) => b.type === DocumentExchange.TYPES.REVEAL).length;
      const before = reveals();
      const out = m.seller.redeliver();
      assert.deepStrictEqual([out.ok, out.undelivered], [true, []]);
      assert.strictEqual(m.seller.status, 'revealed', 'settlement state unchanged');
      assert.strictEqual(reveals(), before, 'no second reveal');
      // Only frames the connection accepted reach the buyer.
      const accepted = m.deliveries.filter((d) => d.sent !== false);
      assert.strictEqual(accepted.filter((d) => d.index === 1).length, 1, 'index 1 was resent');
      for (const d of accepted) assert.ok(m.buyer.receiveBlob(d).ok);
      assert.ok(m.buyer.receiveSecret({ reveal: m.toBuyer.find((b) => b.type === DocumentExchange.TYPES.REVEAL) }).ok);
      assert.strictEqual(m.buyer.status, 'complete');
    });

    it('restores the reveal that was sent', function () {
      const m = setup();
      run(m, 'free', 0);
      const sent = m.toBuyer.find((b) => b.type === DocumentExchange.TYPES.REVEAL);
      assert.ok(sent, 'the free rail reveals');
      const saved = m.seller.export();
      assert.strictEqual(saved.lastReveal.signature, sent.signature);
      const restored = DocumentExchange.import(saved, { key: m.sellerKey, now: m.now });
      assert.strictEqual(restored.export().lastReveal.signature, sent.signature);
    });
  });
});
