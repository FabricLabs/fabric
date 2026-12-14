'use strict';

const assert = require('assert');
const crypto = require('crypto');
const Peer = require('../types/peer');
const Document = require('../types/document');
const DocumentExchange = require('../types/documentExchange');
const Bolt11 = require('../types/bech32').Invoice;
const Lightning = require('../services/lightning');
const documentExchangeLightning = (node) => Lightning.documentExchangeHooks(node);

const RATE = 1000;
const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * In-memory Lightning Network: nodes share one invoice table. `pay` settles
 * an invoice and returns its preimage, as a real multi-hop payment does.
 */
function network () {
  const invoices = new Map();
  function node (opts = {}) {
    const key = crypto.randomBytes(32);
    return {
      invoices,
      async createInvoice (amountMsat, label, description, options = {}) {
        const preimage = Buffer.from(options.preimage || crypto.randomBytes(32).toString('hex'), 'hex');
        const paymentHash = crypto.createHash('sha256').update(preimage).digest('hex');
        const issuedHash = opts.wrongHash ? crypto.randomBytes(32).toString('hex') : paymentHash;
        const amount = opts.wrongAmount ? amountMsat + 1000 : amountMsat;
        const bolt11 = Bolt11.encode({ paymentHashHex: issuedHash, amountMsat: amount, expiry: options.expiry, description, network: opts.network || 'regtest' }, key);
        invoices.set(issuedHash, { preimage: preimage.toString('hex'), amountMsat: amount, status: 'unpaid', label });
        return { bolt11, paymentHash: opts.lieAboutHash ? paymentHash : issuedHash };
      },
      async pay (bolt11) {
        if (opts.payFails) throw new Error('no route');
        const d = Bolt11.decode(bolt11);
        const row = invoices.get(d.paymentHashHex);
        if (!row || row.status === 'paid') throw new Error('unknown or paid invoice');
        row.status = 'paid';
        row.amount_received_msat = d.amountMsat;
        return { payment_preimage: row.preimage, status: 'complete' };
      },
      async callRpc (method, params) {
        assert.strictEqual(method, 'listinvoices');
        const row = invoices.get(params.payment_hash);
        return { invoices: row ? [{ status: row.status, amount_msat: row.amountMsat, amount_received_msat: row.amount_received_msat }] : [] };
      }
    };
  }
  return { node, invoices };
}

function offline (extra = {}) {
  const peer = new Peer(Object.assign({ listen: false, networking: false, peersDb: null, upnp: false, peers: [] }, extra));
  peer.on('warning', () => {});
  return peer;
}

function pair (opts = {}) {
  const buyer = offline(opts.buyer);
  const seller = offline(opts.seller);
  buyer.connections.seller = { _writeFabric: (buf) => { setImmediate(() => seller._handleFabricMessage(buf, { name: 'buyer' }, null)); return true; } };
  seller.connections.buyer = { _writeFabric: (buf) => { setImmediate(() => buyer._handleFabricMessage(buf, { name: 'seller' }, null)); return true; } };
  buyer.peers.seller = { publicKey: seller.key.pubkey };
  seller.peers.buyer = { publicKey: buyer.key.pubkey };
  return { buyer, seller };
}

function publish (seller) {
  const plain = crypto.randomBytes(5000);
  const doc = Document.seal(plain, { chunkBytes: 2048 });
  const out = seller.publishSealedDocument(doc, { rateSats: RATE, documentId: 'doc' });
  assert.ok(out.ok, out.error);
  return { plain, blobs: doc.blobs.map((b) => b.index) };
}

function lightningPair (ln, sellerNodeOpts = {}, buyerNodeOpts = {}, extra = {}) {
  return pair({
    seller: Object.assign(documentExchangeLightning(ln.node(sellerNodeOpts)), extra.seller || {}),
    buyer: Object.assign(documentExchangeLightning(ln.node(buyerNodeOpts)), extra.buyer || {})
  });
}

describe('@fabric/core/types/bech32 Invoice (BOLT11)', function () {
  it('decodes the BOLT11 spec vectors and recovers the payee', function () {
    const d = Bolt11.decode('lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh');
    assert.strictEqual(d.network, 'mainnet');
    assert.strictEqual(d.amountMsat, 250000000);
    assert.strictEqual(d.expiry, 60);
    assert.strictEqual(d.paymentHashHex, '0001020304050607080900010203040506070809000102030405060708090102');
    assert.strictEqual(d.payee, '03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad');
  });

  it('round-trips an encoded invoice and rejects a corrupted one', function () {
    const hash = crypto.randomBytes(32).toString('hex');
    const inv = Bolt11.encode({ paymentHashHex: hash, amountMsat: 5000000, expiry: 600 }, crypto.randomBytes(32));
    const d = Bolt11.decode(inv);
    assert.strictEqual(d.paymentHashHex, hash);
    assert.strictEqual(d.amountMsat, 5000000);
    assert.strictEqual(d.network, 'regtest');
    const bad = inv.slice(0, 40) + (inv[40] === 'q' ? 'p' : 'q') + inv.slice(41);
    assert.throws(() => Bolt11.decode(bad), /checksum/);
  });
});

describe('@fabric/core/types/peer document exchange: lightning rail', function () {
  it('end to end over Lightning only: invoice in signed terms, pay, open, seller settles', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { plain, blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: RATE * blobs.length, rail: 'lightning' });
    assert.ok(opened.ok, opened.error);
    const ready = await delivered;
    assert.strictEqual(ready.rail, 'lightning');
    const decoded = Bolt11.decode(ready.invoice);
    assert.strictEqual(decoded.paymentHashHex, ready.paymentHashHex);
    assert.strictEqual(decoded.amountMsat, ready.priceSats * 1000);

    const settled = once(seller, 'documentExchangeLightningSettled');
    const out = await buyer.payDocumentExchangeLightning(opened.exchangeId);
    assert.ok(out.ok, out.error);
    assert.ok(Buffer.concat(out.blobs.map((b) => b.plaintext)).equals(plain));
    await settled;
    const row = seller._exchangeRowById(opened.exchangeId);
    assert.strictEqual(row.exchange.status, 'complete');
    assert.strictEqual(ln.invoices.get(ready.paymentHashHex).status, 'paid');
  });

  it('a funded notice alone releases nothing: the seller waits for its node', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    const ready = await delivered;
    const funded = once(seller, 'documentExchangeFunded');
    buyer.fundDocumentExchange(opened.exchangeId, {});
    await funded;
    await tick();
    const row = seller._exchangeRowById(opened.exchangeId);
    assert.strictEqual(row.exchange.status, 'quoted');
    assert.strictEqual(row.exchange.preimage(), null);
    assert.strictEqual(seller.revealDocumentExchange(opened.exchangeId).ok, false);
    assert.strictEqual(ln.invoices.get(ready.paymentHashHex).status, 'unpaid');
  });

  it('a seller whose node issues the wrong invoice aborts instead of quoting', async function () {
    for (const flaw of [{ wrongHash: true }, { wrongAmount: true }]) {
      const ln = network();
      const { buyer, seller } = lightningPair(ln, flaw);
      const { blobs } = publish(seller);
      const aborted = once(buyer, 'documentExchangeAborted');
      buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
      assert.match((await aborted).reason, flaw.wrongAmount ? /amount is not the price/ : /another payment hash/);
    }
  });

  it('the buyer refuses terms whose invoice pays another hash or amount', function () {
    const buyerKey = crypto.randomBytes(32);
    const sellerKey = crypto.randomBytes(32);
    const exchangeId = crypto.randomBytes(32).toString('hex');
    const openBody = DocumentExchange.createOpen({ exchangeId, documentId: 'doc', blobs: [0], maxSats: 5000, rail: 'lightning' }, buyerKey);
    const open = DocumentExchange.readOpen(openBody).open;
    const sealed = DocumentExchange.sealExchange({ exchangeId, blobs: [{ index: 0, plaintext: Buffer.from('x') }] });
    const invoice = Bolt11.encode({ paymentHashHex: sealed.paymentHashHex, amountMsat: 1000000, expiry: 7200 }, sellerKey);
    const terms = DocumentExchange.createTerms({ open, sealed, priceSats: 1000, invoice }, sellerKey);
    assert.ok(DocumentExchange.readTerms(terms, { open }).ok);
    const otherHash = Bolt11.encode({ paymentHashHex: crypto.randomBytes(32).toString('hex'), amountMsat: 1000000, expiry: 7200 }, sellerKey);
    const otherAmount = Bolt11.encode({ paymentHashHex: sealed.paymentHashHex, amountMsat: 2000000, expiry: 7200 }, sellerKey);
    assert.match(DocumentExchange.readTerms(Object.assign({}, terms, { invoice: otherHash }), { open }).error, /another payment hash/);
    assert.match(DocumentExchange.readTerms(Object.assign({}, terms, { invoice: otherAmount }), { open }).error, /amount is not the price/);
    const missing = Object.assign({}, terms);
    delete missing.invoice;
    assert.match(DocumentExchange.readTerms(missing, { open }).error, /needs an invoice/);
  });

  it('a buyer pinned to a network refuses invoices for another', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln, {}, {}, { buyer: { lightningNetwork: 'mainnet' } });
    const { blobs } = publish(seller);
    const rejected = once(buyer, 'documentExchangeRejected');
    buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    assert.match((await rejected).error, /regtest, not mainnet/);
  });

  it('a seller without a Lightning node refuses the rail with a signed abort', async function () {
    const { buyer, seller } = pair();
    const { blobs } = publish(seller);
    const aborted = once(buyer, 'documentExchangeAborted');
    buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    assert.match((await aborted).reason, /no lightning/);
  });

  it('a failed payment keeps the exchange until the host records the refund', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln, {}, { payFails: true });
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    await delivered;
    const out = await buyer.payDocumentExchangeLightning(opened.exchangeId);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.pending, true);
    const row = buyer._documentExchanges.get(opened.exchangeId);
    assert.ok(row.exchange.fundingStarted);
    assert.ok(buyer.refundDocumentExchange(opened.exchangeId).ok);
    assert.strictEqual(row.exchange.status, 'expired');
  });

  it('terms validation: only the lightning rail carries an invoice', function () {
    const buyerKey = crypto.randomBytes(32);
    const sellerKey = crypto.randomBytes(32);
    const exchangeId = crypto.randomBytes(32).toString('hex');
    const open = DocumentExchange.createOpen({ exchangeId, documentId: 'doc', blobs: [0], maxSats: 5000, rail: 'htlc' }, buyerKey);
    const sealed = DocumentExchange.sealExchange({ exchangeId, blobs: [{ index: 0, plaintext: Buffer.from('x') }] });
    const invoice = Bolt11.encode({ paymentHashHex: sealed.paymentHashHex, amountMsat: 1000000, expiry: 7200 }, sellerKey);
    assert.throws(() => DocumentExchange.createTerms({ open: DocumentExchange.readOpen(open).open, sealed, priceSats: 1000, invoice }, sellerKey), /only the lightning rail/);
  });

  it('a settled seller resends its reveal when the first write was refused', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    await delivered;
    const row = seller._exchangeRowById(opened.exchangeId);
    // The buyer's payment settles at the seller's node, but the buyer never
    // sees the preimage (a lost payment result): only the reveal can open it.
    const invoice = ln.invoices.get(row.exchange.paymentHashHex);
    assert.strictEqual(invoice.status, 'unpaid');
    invoice.status = 'paid';
    invoice.amount_received_msat = invoice.amountMsat;
    const buyerRow = buyer._documentExchanges.get(opened.exchangeId);
    assert.strictEqual(buyerRow.exchange.status, 'delivered', 'the buyer holds no preimage');
    // The reveal frame is refused.
    const write = seller.connections.buyer._writeFabric;
    seller.connections.buyer._writeFabric = () => false;
    const settledEvents = [];
    seller.on('documentExchangeLightningSettled', (ev) => settledEvents.push(ev));
    // The seller learns of the payment from its own node, not from a host call.
    seller._checkDocumentExchangeLightning(row);
    for (let i = 0; i < 10 && row.exchange.status !== 'complete'; i++) await tick();
    assert.strictEqual(row.exchange.status, 'complete');
    assert.strictEqual(settledEvents.length, 1);
    assert.strictEqual(row.keep, true, 'kept for a resend');
    assert.strictEqual(buyerRow.exchange.status, 'delivered', 'nothing reached the buyer');
    seller.connections.buyer._writeFabric = write;
    const complete = once(buyer, 'documentExchangeComplete');
    const again = seller.settleDocumentExchangeLightning(opened.exchangeId);
    assert.deepStrictEqual([again.ok, again.sent], [true, true]);
    await complete;
    assert.strictEqual(buyerRow.exchange.status, 'complete', 'opened by the resent reveal');
    assert.strictEqual(settledEvents.length, 1, 'settled once');
    assert.strictEqual(row.keep, false);
  });

  it('keeps a refused reveal before settlement listeners run, and across a snapshot', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    await delivered;
    const row = seller._exchangeRowById(opened.exchangeId);
    seller.connections.buyer._writeFabric = () => false;
    let keptAtEvent = null;
    seller.on('documentExchangeLightningSettled', () => {
      keptAtEvent = row.keep;
      // A listener that starts other work runs the admission sweep.
      seller._exchangeRoom('buyer');
    });
    seller.settleDocumentExchangeLightning(opened.exchangeId);
    assert.strictEqual(keptAtEvent, true);
    assert.strictEqual(seller._exchangeRowById(opened.exchangeId), row, 'the sweep left the row');
    // A restart keeps the owed reveal and its retry flag.
    const snapshot = seller.exportDocumentExchanges();
    const saved = snapshot.exchanges.find((e) => e.state.status === 'complete');
    assert.ok(saved, 'a settled row with an unsent reveal is saved');
    assert.strictEqual(saved.keep, true);
    const restarted = offline(documentExchangeLightning(ln.node()));
    assert.strictEqual(restarted.importDocumentExchanges(JSON.parse(JSON.stringify(snapshot))), 1);
    const restored = restarted._exchangeRowById(opened.exchangeId);
    assert.strictEqual(restored.keep, true);
    assert.strictEqual(restored.exchange.status, 'complete');
    // Once resent, a finished row is no longer saved.
    row.keep = false;
    assert.strictEqual(seller.exportDocumentExchanges().exchanges.some((e) => e.state.status === 'complete'), false);
  });

  it('a reveal that opens the blobs while the node pays is the result, not an error', async function () {
    for (const outcome of ['preimage', 'throws']) {
      const ln = network();
      const { buyer, seller } = lightningPair(ln);
      const { blobs } = publish(seller);
      const delivered = once(buyer, 'documentExchangeDelivered');
      const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
      await delivered;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const pay = buyer.settings.lightningPay;
      buyer.settings.lightningPay = async (request) => {
        const paid = await pay(request);
        await gate;
        if (outcome === 'throws') throw new Error('rpc timed out');
        return paid;
      };
      const completions = [];
      buyer.on('documentExchangeComplete', (ev) => completions.push(ev));
      const paying = buyer.payDocumentExchangeLightning(opened.exchangeId);
      // The seller's node sees the payment and reveals while the hook is pending.
      for (let i = 0; i < 10 && !ln.invoices.get(seller._exchangeRowById(opened.exchangeId).exchange.paymentHashHex).status.includes('paid'); i++) await tick();
      seller.settleDocumentExchangeLightning(opened.exchangeId);
      for (let i = 0; i < 10 && !completions.length; i++) await tick();
      assert.strictEqual(completions.length, 1, `${outcome}: opened by the reveal`);
      release();
      assert.deepStrictEqual(await paying, { ok: true, complete: true }, outcome);
      await tick();
      assert.strictEqual(completions.length, 1, `${outcome}: announced once`);
    }
  });

  it('the buyer does not ask its node to pay a finished exchange', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    await delivered;
    const out = await buyer.payDocumentExchangeLightning(opened.exchangeId);
    assert.ok(out.ok, out.error);
    let calls = 0;
    const pay = buyer.settings.lightningPay;
    buyer.settings.lightningPay = (...args) => { calls++; return pay(...args); };
    assert.deepStrictEqual(await buyer.payDocumentExchangeLightning(opened.exchangeId), { ok: true, complete: true });
    const row = buyer._documentExchanges.get(opened.exchangeId);
    row.exchange._state.status = 'aborted';
    const ended = await buyer.payDocumentExchangeLightning(opened.exchangeId);
    assert.strictEqual(ended.ok, false);
    assert.match(ended.error, /cannot pay while aborted/);
    assert.strictEqual(calls, 0);
  });

  it('a lightning quote outlives its terms while the invoice is payable or a status check runs', async function () {
    const ln = network();
    const { buyer, seller } = lightningPair(ln);
    const { blobs } = publish(seller);
    const delivered = once(buyer, 'documentExchangeDelivered');
    const opened = buyer.openDocumentExchange('seller', { documentId: 'doc', blobs, maxSats: 1e6, rail: 'lightning' });
    await delivered;
    const ex = seller._exchangeRowById(opened.exchangeId).exchange;
    ex._state.terms.expiresAt = Date.now() - 1;
    assert.strictEqual(ex._expired(), false, 'the invoice is still payable');
    ex._invoiceExpiry = Date.now() - 1;
    assert.strictEqual(ex._expired(), true);
    ex.holdSettlement(true);
    assert.strictEqual(ex._expired(), false, 'held while the node answers');
    ex.holdSettlement(false);
    ex.holdSettlement(false);
    assert.strictEqual(ex._settling, 0, 'never below zero');
    assert.strictEqual(ex._expired(), true);
    ex._invoiceExpiry = undefined;
    ex._state.terms = Object.assign({}, ex._state.terms, { invoice: 'not-an-invoice' });
    assert.strictEqual(ex._invoiceExpiresAtMs(), null);
  });
});
