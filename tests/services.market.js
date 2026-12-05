'use strict';

const ChannelBook = require('../types/channelBook');
const assert = require('assert');
const crypto = require('crypto');

const Market = require('../services/market');
const Document = require('../types/document');
const Peer = require('../types/peer');
const Message = require('../types/message');
const DocumentBook = require('../types/documentBook');
const { HTLC_MINIMUM_SATS } = require('../constants');
const bitcoin = require('bitcoinjs-lib');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');
const Bond = require('../types/bond');
const Challenge = require('../types/challenge');
const Witness = require('../types/witness');
const Tree = require('../types/tree');
const Contract = require('../types/contract');
const Key = require('../types/key');
const { signerFromPriv32 } = require('../types/htlc');
const { createBlobMerkleTree } = require('../types/challenge');
const { buildInclusion, merkleRootFromTxids, headerMeetsTarget } = require('../types/block');

// Smallest per-blob price that settles with an enforceable HTLC.
const P = HTLC_MINIMUM_SATS;
const TIP = 100;
const LOCK = 300;

const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

function quietPeer (settings = {}) {
  const peer = new Peer(Object.assign({ listen: false, networking: false, peersDb: null, upnp: false, peers: [] }, settings));
  peer.on('warning', () => {});
  return peer;
}

/**
 * A buyer Peer and named seller Peers joined by fake connections that carry
 * real signed frames, so every exchange runs through the Peer handlers.
 * Each seller publishes the same plaintext as its own sealed document.
 */
function exchangeMarket (opts = {}) {
  const plain = opts.plain || crypto.randomBytes(opts.bytes || 5000);
  const chunkBytes = opts.chunkBytes || 2048;
  const buyer = quietPeer(opts.buyer);
  const sellers = {};
  const book = new DocumentBook();
  for (const name of opts.sellers || ['alpha']) {
    const seller = quietPeer(Object.assign({ inventoryHtlcLocktimeHeight: LOCK }, (opts.sellerSettings && opts.sellerSettings[name]) || {}));
    const doc = Document.seal(plain, { chunkBytes });
    const terms = Object.assign({ rateSats: opts.rateSats != null ? opts.rateSats : P, documentId: 'doc' }, (opts.terms && opts.terms[name]) || {});
    const pub = seller.publishSealedDocument(doc, terms);
    assert.ok(pub.ok, pub.error);
    buyer.connections[name] = { _writeFabric: (buf) => { setImmediate(() => seller._handleFabricMessage(buf, { name: 'buyer' }, null)); return true; } };
    seller.connections.buyer = { _writeFabric: (buf) => { setImmediate(() => buyer._handleFabricMessage(buf, { name }, null)); return true; } };
    buyer.peers[name] = { publicKey: seller.key.pubkey };
    seller.peers.buyer = { publicKey: buyer.key.pubkey };
    book.ingestInventoryResponse({ origin: name, items: seller._sealedBlobInventoryItems({}), signerPubkeyHex: seller.key.pubkey.slice(2), latencyMs: name === 'alpha' ? 20 : 200 });
    sellers[name] = { peer: seller, doc };
  }
  const paid = [];
  const market = new Market(Object.assign({ budgetSats: 20 * P, tickMs: 0, book, tipHeight: () => TIP }, opts.market || {}));
  market.attach(Object.assign({
    peer: buyer,
    pay: async (s) => { paid.push(s.settlementId); return { txid: crypto.randomBytes(32).toString('hex') }; },
    verify: async () => true
  }, opts.attach || {}));
  const assembled = [];
  market.on('documentAssembled', (ev) => assembled.push(ev));
  // Sellers reveal once the buyer reports funding (a host would check the payment first).
  const reveal = opts.reveal !== false;
  for (const { peer } of Object.values(sellers)) {
    peer.on('documentExchangeFunded', (ev) => { if (reveal) peer.revealDocumentExchange(ev.exchangeId); });
  }
  return { plain, buyer, sellers, book, market, paid, assembled };
}

describe('services/market (negotiated exchanges)', function () {
  it('maps proximityWeight onto offer-book weights', function () {
    const near = Market.weightsForProximity(1);
    const far = Market.weightsForProximity(0);
    assert.ok(near.latency > far.latency);
    assert.ok(near.price < far.price);
  });

  it('plans from a hash-free listing, pays only after delivery, and assembles the document', async function () {
    const m = exchangeMarket();
    const offer = m.book.listOffers({ documentId: 'doc' })[0];
    assert.strictEqual(offer.exchange, true);
    assert.strictEqual(offer.contentHashHex, null, 'no payment hash in the public listing');
    m.market.want('doc');
    let paidBeforeDelivery = false;
    m.market.on('sessionVerified', (s) => { paidBeforeDelivery = m.paid.includes(s.settlementId); });
    await m.market.tick();
    await flush();
    assert.strictEqual(paidBeforeDelivery, false, 'nothing is paid before every ciphertext is held');
    assert.strictEqual(m.assembled.length, 1);
    assert.ok(m.assembled[0].buffer.equals(m.plain));
    const [session] = m.market.listSessions();
    assert.strictEqual(session.rail, 'htlc');
    assert.strictEqual(session.status, 'complete');
    assert.deepStrictEqual(session.blobIndexes, [0, 1, 2]);
    // The HTLC pays the exchange's private hash to the key that signed its terms.
    const exchange = m.sellers.alpha.peer.listDocumentExchanges()[0];
    assert.strictEqual(session.htlc.paymentHashHex, exchange.paymentHashHex);
    assert.strictEqual(session.htlc.sellerPubkey.slice(2), m.sellers.alpha.peer.key.pubkey.slice(2));
    assert.strictEqual(m.market.spentSats, 3 * P);
    assert.ok(m.market.audit().ok);
    assert.strictEqual(m.market.listWants()[0].status, 'complete');
  });

  it('a pinned sha256 accepts the right document and rejects substituted bytes', async function () {
    const good = exchangeMarket({ rateSats: 0 });
    good.market.want('doc', { sha256Hex: crypto.createHash('sha256').update(good.plain).digest('hex') });
    await good.market.tick();
    await flush();
    assert.strictEqual(good.assembled.length, 1);

    // The seller's exchange is honest about its own ciphertext, but the
    // bytes are not the document the buyer pinned.
    const bad = exchangeMarket({ rateSats: 0 });
    const rejected = [];
    bad.market.on('documentRejected', (ev) => rejected.push(ev));
    assert.throws(() => bad.market.want('doc', { sha256Hex: 'zz' }), /64 hex/);
    bad.market.want('doc', { sha256Hex: 'ab'.repeat(32) });
    await bad.market.tick();
    await flush();
    assert.strictEqual(bad.assembled.length, 0, 'never assembled or stored');
    assert.strictEqual(rejected.length, 1);
    assert.deepStrictEqual(rejected[0].sellers, ['alpha']);
    const want = bad.market.listWants()[0];
    assert.notStrictEqual(want.status, 'complete');
    assert.ok(want.failedSellers.includes('alpha'));
  });

  it('buys a free document over the free rail without paying anything', async function () {
    const m = exchangeMarket({ rateSats: 0 });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    assert.strictEqual(m.assembled.length, 1);
    assert.deepStrictEqual(m.paid, []);
    assert.strictEqual(m.market.listSessions()[0].rail, 'free');
    assert.strictEqual(m.market.spentSats, 0);
    assert.ok(m.market.audit().ok);
  });

  it('a want capped at 0 buys free listings only and never draws on the budget (S1)', async function () {
    const priced = exchangeMarket({});
    priced.market.want('doc', { maxSats: 0 });
    assert.strictEqual(priced.market.planCap(priced.market.listWants ? priced.market.listWants()[0] : { maxSats: 0 }), 0);
    await priced.market.tick();
    await flush();
    assert.deepStrictEqual(priced.paid, []);
    assert.strictEqual(priced.market.spentSats, 0);
    assert.strictEqual(priced.assembled.length, 0, 'a priced listing is not bought by a free-only want');
    const free = exchangeMarket({ rateSats: 0 });
    free.market.want('doc', { maxSats: 0 });
    await free.market.tick();
    await flush();
    assert.strictEqual(free.assembled.length, 1);
    assert.strictEqual(free.market.spentSats, 0);
  });

  it('splits a large document into exchanges of at most MAX_EXCHANGE_BLOBS blobs', async function () {
    const DocumentExchange = require('../types/documentExchange');
    const chunkBytes = 64;
    const blobs = DocumentExchange.MAX_EXCHANGE_BLOBS + 5;
    const m = exchangeMarket({ plain: crypto.randomBytes((chunkBytes - Document.GCM_TAG_BYTES) * blobs), chunkBytes, rateSats: P, market: { budgetSats: blobs * P } });
    m.market.want('doc');
    await m.market.tick();
    await flush(60);
    const sizes = m.market.listSessions().map((s) => s.blobIndexes.length).sort((a, b) => a - b);
    assert.deepStrictEqual(sizes, [5, DocumentExchange.MAX_EXCHANGE_BLOBS]);
    assert.strictEqual(m.assembled.length, 1);
    assert.ok(m.assembled[0].buffer.equals(m.plain));
  });

  it('refuses plans over the cap and HTLCs below the claimable minimum', async function () {
    const capped = exchangeMarket({ market: { budgetSats: 2 * P } });
    capped.market.want('doc');
    const out = await capped.market.tick();
    assert.strictEqual(out.opened, 0);
    assert.match(capped.market.listWants()[0].lastError, /cap/);
    const dear = exchangeMarket({ market: { claimFeerate: 1000 } });
    dear.market.want('doc');
    await dear.market.tick();
    assert.match(dear.market.listWants()[0].lastError, /HTLC minimum/);
    assert.strictEqual(dear.market.reservedSats, 0);
  });

  it('a seller that refuses is skipped for the want, and the next seller is bought from', async function () {
    const m = exchangeMarket({ sellers: ['alpha', 'beta'] });
    // alpha forgets the document after listing it: its exchange is refused.
    m.sellers.alpha.peer._forgetSealedBlobDocument('doc');
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const failed = m.market.listSessions().find((s) => s.sellerId === 'alpha');
    assert.strictEqual(failed.status, 'failed');
    assert.match(failed.error, /exchange aborted: document not held/);
    assert.deepStrictEqual(m.market.listWants()[0].failedSellers, ['alpha']);
    await m.market.tick();
    await flush();
    assert.strictEqual(m.assembled.length, 1);
    assert.strictEqual(m.market.listSessions().find((s) => s.status === 'complete').sellerId, 'beta');
    assert.ok(m.market.audit().ok);
  });

  it('a seller that never delivers times out before anything is paid', async function () {
    let t = 1000;
    const m = exchangeMarket({ market: { now: () => t, prepayTimeoutMs: 5000 } });
    // Drop everything the seller sends.
    m.sellers.alpha.peer.connections.buyer = { _writeFabric: () => true };
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    assert.strictEqual(s.status, 'quote_pending');
    assert.strictEqual(m.market.reservedSats, 3 * P);
    t += 6000;
    await m.market.tick();
    assert.strictEqual(s.status, 'failed');
    assert.deepStrictEqual(m.paid, []);
    assert.strictEqual(m.market.reservedSats, 0);
  });

  it('a pay that fails keeps the reservation, never pays twice, and resolves from the funding oracle', async function () {
    let funded = null;
    const m = exchangeMarket({
      reveal: false,
      attach: {
        pay: async () => { throw new Error('broadcast then crash'); },
        addressFunded: async () => funded
      }
    });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    assert.strictEqual(s.status, 'funding_unknown');
    assert.strictEqual(m.market.reservedSats, 3 * P);
    await m.market.tick();
    assert.strictEqual(s.payAttempts, 1, 'never paid again while unknown');
    funded = { funded: true, txid: 'cd'.repeat(32) };
    await m.market.tick();
    await flush();
    assert.strictEqual(s.status, 'delivery_pending');
    assert.strictEqual(m.market.lockedSats, 3 * P);
    assert.strictEqual(s.txid, 'cd'.repeat(32));
  });

  it('a funded HTLC stays locked through a delivery timeout; the seller\'s claim opens and spends it', async function () {
    let t = 1000;
    const m = exchangeMarket({ reveal: false, market: { now: () => t, deliveryTimeoutMs: 5000 } });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    assert.strictEqual(s.status, 'delivery_pending');
    t += 6000;
    await m.market.tick();
    assert.strictEqual(s.status, 'refund_pending');
    assert.strictEqual(m.market.lockedSats, 3 * P);
    // The seller claims on chain: its witness carries the exchange secret.
    const secret = m.sellers.alpha.peer.documentExchangePreimage(s.paymentHashHex, { amountSats: s.amountSats });
    m.market.claimObserved(s.settlementId, { preimageHex: secret, txid: 'ef'.repeat(32) });
    await flush();
    assert.strictEqual(s.status, 'complete');
    assert.strictEqual(m.market.spentSats, 3 * P);
    assert.strictEqual(m.assembled.length, 1);
    assert.ok(m.market.audit().ok);
  });

  it('a confirmed refund releases the locked sats', async function () {
    let t = 1000;
    const m = exchangeMarket({ reveal: false, market: { now: () => t, deliveryTimeoutMs: 5000 } });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    t += 6000;
    await m.market.tick();
    m.market.refundConfirmed(s.settlementId, { txid: 'aa'.repeat(32) });
    assert.strictEqual(s.status, 'refunded');
    assert.strictEqual(m.market.lockedSats, 0);
    assert.strictEqual(m.market.listWants()[0].status, 'wanted');
  });

  it('a blob that does not open under the revealed secret is fraud, never a delivery', async function () {
    const m = exchangeMarket({ reveal: false });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    m.buyer.emit('documentExchangeFraud', { exchangeId: s.exchangeId, proof: { index: 0 } });
    assert.strictEqual(s.status, 'refund_pending');
    assert.strictEqual(s.fraud.kind, 'wrong-bytes');
    assert.ok(m.market.book.providerStats('alpha').penalties > 0 || m.market.book.scoreFor('alpha') < 500);
  });

  it('forget cancels unpaid exchanges (and tells the seller) but keeps sats that may have moved', async function () {
    const m = exchangeMarket({ sellers: ['alpha'] });
    m.sellers.alpha.peer.connections.buyer = { _writeFabric: () => true };
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    assert.strictEqual(s.status, 'quote_pending');
    m.market.forget('doc');
    await flush();
    assert.strictEqual(s.status, 'cancelled');
    assert.strictEqual(m.market.reservedSats, 0);
    assert.strictEqual(m.sellers.alpha.peer.listDocumentExchanges()[0].status, 'aborted');
  });

  it('exports and imports agent state with its budget buckets', async function () {
    const m = exchangeMarket({ reveal: false });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const snap = JSON.parse(JSON.stringify(m.market.export()));
    const restored = new Market({ tickMs: 0 }).import(snap);
    assert.strictEqual(restored.lockedSats, 3 * P);
    assert.strictEqual(restored.listSessions()[0].exchangeId, m.market.listSessions()[0].exchangeId);
    assert.ok(restored.audit().ok);
  });

  it('exports opened parts so a restart still assembles the document', async function () {
    const m = exchangeMarket({ rateSats: 0 });
    m.market.want('doc');
    // Hold back the last blob's open so the document stays partial.
    const want = m.market._state.content.wants.doc;
    want.blobTotal = 3;
    m.market._parts.set('doc', new Map([[0, Buffer.from('a')], [1, Buffer.from('b')]]));
    const snap = JSON.parse(JSON.stringify(m.market.export()));
    assert.strictEqual(snap.parts[0].blobs.length, 2);
    const restored = new Market({ tickMs: 0 }).import(snap);
    const assembled = [];
    restored.on('documentAssembled', (ev) => assembled.push(ev));
    restored._parts.get('doc').set(2, Buffer.from('c'));
    restored._maybeAssemble('doc');
    await flush();
    assert.strictEqual(assembled.length, 1);
    assert.strictEqual(assembled[0].buffer.toString(), 'abc');
  });

  it('a want forgotten while the funding lookup runs is never paid', async function () {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const m = exchangeMarket({ reveal: false, attach: { addressFunded: async () => { await gate; return null; } } });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    m.market.forget('doc');
    release();
    await flush();
    assert.deepStrictEqual(m.paid, []);
    assert.strictEqual(m.market.reservedSats, 0);
  });

  it('resends a funded notice the connection refused', async function () {
    const m = exchangeMarket({ reveal: false });
    const conn = m.buyer.connections.alpha;
    const write = conn._writeFabric;
    let refuse = false;
    conn._writeFabric = (buf) => (refuse ? false : write(buf));
    m.buyer.on('documentExchangeDelivered', () => { refuse = true; });
    const funded = [];
    m.sellers.alpha.peer.on('documentExchangeFunded', (ev) => funded.push(ev));
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    assert.strictEqual(s.fundedNoticePending, true);
    assert.strictEqual(funded.length, 0);
    refuse = false;
    await m.market.tick();
    await flush();
    assert.strictEqual(funded.length, 1);
    assert.ok(!s.fundedNoticePending);
  });

  it('start/stop are idempotent and detach peer listeners', async function () {
    const m = exchangeMarket();
    const before = m.buyer.listenerCount('documentExchangeComplete');
    await m.market.start();
    await m.market.start();
    await m.market.stop();
    await m.market.stop();
    m.market._unbindPeer();
    assert.strictEqual(m.buyer.listenerCount('documentExchangeComplete'), before - 1);
  });

  it('accepts mainnet document sales and refuses an unknown network', function () {
    assert.strictEqual(new Market({ network: 'mainnet' }).settings.network, 'mainnet');
    assert.throws(() => new Market({ network: 'dogecoin' }), /refused/);
  });

  it('skips a top-ranked offer over the want cap for a cheaper seller that fits', function () {
    const m = exchangeMarket({ sellers: ['alpha', 'beta'], terms: { alpha: { rateSats: 2 * P }, beta: { rateSats: P } }, market: { budgetSats: 20 * P } });
    m.market.want('doc', { maxSats: 3 * P });
    const want = m.market.listWants()[0];
    // Rank alpha first whatever the weights say.
    const rank = m.book.rankOffers.bind(m.book);
    m.book.rankOffers = (offers, w) => rank(offers, w).sort((a, b) => (a.sellerId === 'alpha' ? -1 : 0) - (b.sellerId === 'alpha' ? -1 : 0));
    const plan = m.market.planFor(want);
    assert.ok(plan.ok, plan.error);
    assert.strictEqual(plan.offer.sellerId, 'beta');
    assert.strictEqual(plan.costSats, 3 * P);
    m.market.want('doc', { maxSats: 2 * P });
    const tight = m.market.planFor(m.market.listWants().find((w) => w.maxSats === 2 * P) || m.market.listWants()[0]);
    assert.strictEqual(tight.ok, false);
    assert.match(tight.error, /cap/);
  });

  it('deducts what a want already holds or spent from its cap', function () {
    const m = exchangeMarket({ market: { budgetSats: 20 * P } });
    m.market.want('doc', { maxSats: 3 * P });
    const want = m.market.listWants()[0];
    const before = m.market.planCap(want);
    m.market._state.content.sessions.spent = { settlementId: 'spent', documentId: 'doc', status: 'complete', amountSats: 2 * P };
    m.market._state.content.sessions.other = { settlementId: 'other', documentId: 'elsewhere', status: 'complete', amountSats: 5 * P };
    const bucket = m.market._bucketOf.bind(m.market);
    m.market._bucketOf = (s) => (s.settlementId === 'spent' || s.settlementId === 'other') ? 'spent' : bucket(s);
    assert.strictEqual(m.market._wantCommittedSats(want), 2 * P);
    assert.strictEqual(m.market.planCap(want), Math.max(0, Math.min(before, P)));
  });

  it('pays once when a second delivery races the first funding lookup', async function () {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const m = exchangeMarket({ reveal: false });
    const fundingState = m.market._fundingState.bind(m.market);
    m.market._fundingState = async (session) => { await gate; return fundingState(session); };
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [session] = m.market.listSessions();
    // A second handler for the same session, as a repeated blob frame would start.
    const first = m.market._fund(session);
    const second = m.market._fund(session);
    release();
    await Promise.all([first, second]);
    await flush();
    assert.strictEqual(m.paid.filter((id) => id === session.settlementId).length, 1);
  });
});

describe('services/market (channel and credit rails)', function () {
  const Channel = require('../types/channel');
  const NET = bitcoin.networks.regtest;

  function party () {
    const priv = crypto.randomBytes(32);
    const pub = Buffer.from(signerFromPriv32(priv).publicKey).toString('hex');
    return { priv, pub, address: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pub, 'hex'), network: NET }).address };
  }

  /** One seller with an open channel from the buyer (to the seller's Peer key); the seller's book fulfils exchange HTLCs. */
  function channelMarket (opts = {}) {
    const wire = { toSeller: [], toBuyer: [] };
    let sellerBook = null;
    const m = exchangeMarket(Object.assign({
      reveal: false,
      sellerSettings: { alpha: { sealedBlobCredit: (r) => sellerBook.extendCredit(r) } },
      market: { budgetSats: 40 * P, proximityWeight: 1 }
    }, opts.exchange || {}));
    const sellerPeer = m.sellers.alpha.peer;
    const buyerKey = party();
    const sellerPriv = Buffer.isBuffer(sellerPeer.key.private) ? sellerPeer.key.private : Buffer.from(String(sellerPeer.key.private), 'hex');
    const sellerKey = { priv: sellerPriv, pub: sellerPeer.key.pubkey, address: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(sellerPeer.key.pubkey, 'hex'), network: NET }).address };
    const buyerBook = new ChannelBook({ localPrivateKey: buyerKey.priv, network: 'regtest', tipHeight: () => TIP, publish: (body) => wire.toSeller.push(body) });
    sellerBook = new ChannelBook({
      localPrivateKey: sellerKey.priv,
      network: 'regtest',
      tipHeight: () => TIP,
      confirmations: () => 6,
      payoutAddress: sellerKey.address,
      publish: (body) => wire.toBuyer.push(body),
      creditLimitSats: opts.creditLimitSats != null ? opts.creditLimitSats : 100000,
      preimageFor: (hash, htlc) => sellerPeer.documentExchangePreimage(hash, { amountSats: htlc ? htlc.amountSats : 0 })
    });
    const tx = new bitcoin.Transaction();
    tx.addInput(crypto.randomBytes(32), 0);
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: buyerKey.pub, remotePubkey: sellerKey.pub, expireAfter: 5000 });
    tx.addOutput(bitcoin.address.toOutputScript(funding.address, NET), BigInt(100000));
    const opened = buyerBook.open({ remotePubkey: sellerKey.pub, fundedTxHex: tx.toHex(), capacitySats: 100000, expireAfter: 5000, localAddress: buyerKey.address, remoteAddress: sellerKey.address, aliases: ['alpha'] });
    const pump = () => {
      let moved = true;
      while (moved) {
        moved = false;
        if (wire.toSeller.length) { sellerBook.ingest(wire.toSeller.shift(), { sellerId: 'buyer' }); moved = true; } else if (wire.toBuyer.length) { buyerBook.ingest(wire.toBuyer.shift(), { sellerId: 'alpha' }); moved = true; }
      }
    };
    pump();
    assert.strictEqual(opened.session.status, 'open');
    m.market.attach({ channels: buyerBook });
    return Object.assign(m, { buyerBook, sellerBook, pump, channel: opened.session });
  }

  it('pays over an open channel; the seller\'s book fulfils with the exchange secret and the buyer opens from it', async function () {
    const m = channelMarket();
    m.market.want('doc');
    await m.market.tick();
    for (let i = 0; i < 10; i++) { await flush(); m.pump(); }
    const [s] = m.market.listSessions();
    assert.strictEqual(s.rail, 'channel');
    assert.strictEqual(s.status, 'complete');
    assert.strictEqual(m.assembled.length, 1);
    assert.ok(m.assembled[0].buffer.equals(m.plain));
    assert.deepStrictEqual(m.paid, [], 'no L1 payment');
    assert.strictEqual(m.market.spentSats, 3 * P);
    assert.ok(m.market.audit().ok);
  });

  it('credit: the seller reveals first under its credit policy, the buyer opens and then pays by transfer', async function () {
    const m = channelMarket({ exchange: { terms: { alpha: { creditRateSats: 50 } } } });
    const transfers = [];
    m.market.on('creditTransferred', (ev) => transfers.push(ev));
    m.market.want('doc');
    await m.market.tick();
    for (let i = 0; i < 10; i++) { await flush(); m.pump(); }
    const [s] = m.market.listSessions();
    assert.strictEqual(s.rail, 'credit');
    assert.strictEqual(s.amountSats, 150);
    assert.strictEqual(s.status, 'complete');
    assert.strictEqual(transfers.length, 1);
    assert.strictEqual(m.assembled.length, 1);
    assert.strictEqual(m.sellerBook.outstanding(m.channel.channelId), 0, 'the seller ledger settled the credit');
    assert.strictEqual(m.market.spentSats, 150);
  });

  it('credit past the seller\'s limit is refused and the want falls back to another rail', async function () {
    const m = channelMarket({ creditLimitSats: 10, exchange: { terms: { alpha: { creditRateSats: 50 } } } });
    m.market.want('doc');
    await m.market.tick();
    for (let i = 0; i < 10; i++) { await flush(); m.pump(); }
    const first = m.market.listSessions()[0];
    assert.strictEqual(first.rail, 'credit');
    assert.match(first.error, /credit refused/);
    const want = m.market.listWants()[0];
    assert.ok(!(want.failedSellers || []).includes('alpha'), 'a credit refusal does not drop the seller');
    await m.market.tick();
    for (let i = 0; i < 10; i++) { await flush(); m.pump(); }
    assert.ok(m.market.listSessions().slice(1).every((s) => s.rail !== 'credit'), 'later sessions use another rail');
  });
});

// Adversarial regressions for market fraud proofs, bonds, and the offer book:
// each case is an attack a counterparty (or a third party) could mount.
const { FraudProof } = Witness;

const KINDS = Witness.FRAUD_PROOF_KINDS;

const { Resolutions } = Contract;

function keypair () {
  const priv = crypto.randomBytes(32);
  return {
    priv,
    pub: Buffer.from(secp256k1.getPublicKey(priv, true)).toString('hex'),
    xOnly: Buffer.from(schnorr.getPublicKey(priv)).toString('hex')
  };
}

function fundingFor (address, sats = 50_000n) {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.addInput(crypto.randomBytes(32), 0);
  tx.addOutput(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest), sats);
  return tx.toHex();
}

function p2wpkh (pub) {
  return bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pub, 'hex'), network: bitcoin.networks.regtest }).address;
}

function sha256Hex (buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function signedFrame (obj, priv) {
  return Message.fromVector(['P2P_FILE_SEND', JSON.stringify(obj)]).signWithKey(new Key({ private: priv.toString('hex') })).toBuffer().toString('hex');
}

/** Header over `txids`, mined at regtest difficulty. */
function headerFor (txids) {
  const header = Buffer.alloc(80);
  header.writeInt32LE(2, 0);
  Buffer.from(merkleRootFromTxids(txids), 'hex').reverse().copy(header, 36);
  header.writeUInt32LE(0x207fffff, 72);
  while (!headerMeetsTarget(header.toString('hex'))) header.writeUInt32LE(header.readUInt32LE(76) + 1, 76);
  return header.toString('hex');
}

/** A seller-signed wrong-bytes proof against `seller`. */
function wrongBytesProof (seller, documentId = 'd') {
  const preimage = crypto.randomBytes(32);
  const paymentHashHex = sha256Hex(preimage);
  const rootHex = crypto.randomBytes(32).toString('hex');
  const offer = Witness.signArtifact({ type: 'DocumentOffer', documentId, merkleRootHex: rootHex, blobIndex: 0, blobHashHex: 'aa'.repeat(32), paymentHashHex }, seller.priv);
  const garbage = crypto.randomBytes(8);
  const frameHex = signedFrame({ name: documentId, body: garbage.toString('base64'), blobIndex: 0, blobTotal: 1, blobHashHex: sha256Hex(garbage), merkleRootHex: rootHex, paymentHashHex }, seller.priv);
  return new FraudProof({ kind: KINDS.WRONG_BYTES, artifacts: { offer, claim: { preimageHex: preimage.toString('hex') }, delivery: { frameHex } } });
}

describe('Market fraud proofs — adversarial regressions', function () {
  this.timeout(30000);

  const publisher = keypair();
  const provider = keypair();
  const stranger = keypair();
  const challenger = new Challenge({ deadlineEpochs: 2 });
  let doc;
  let hashes;
  let root;
  let total;
  let dest;

  const commitFor = (opts = {}) => Challenge.commit(Object.assign({
    merkleRootHex: root, blobTotal: total, fromEpoch: 0, untilEpoch: 100,
    providerPrivateKey: provider.priv, publisherPubkey: publisher.xOnly
  }, opts));

  before(() => {
    doc = Document.seal(crypto.randomBytes(9000), { chunkBytes: 2048, documentId: 'adversary' });
    hashes = doc.record().blobs.map((b) => b.blobHashHex);
    root = createBlobMerkleTree(hashes).rootHex;
    total = hashes.length;
    dest = p2wpkh(publisher.pub);
    assert.strictEqual(total, 5, 'odd leaf count exercises self-paired nodes');
  });

  describe('blob paths (wrong-leaf / response integrity)', function () {
    it('accepts only paths whose labels, depth, and leaf count match the committed tree', () => {
      const tree = createBlobMerkleTree(hashes);
      for (let i = 0; i < total; i++) {
        const proof = Tree.serializeProof(tree.getProof(hashes[i], i));
        assert.ok(Witness.verifyBlobPath({ merkleRootHex: root, leafHex: hashes[i], index: i, leafCount: total, proof }), `leaf ${i}`);
        if (i !== 4) assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: hashes[i], index: (i + 1) % total, leafCount: total, proof }), 'index drives every left/right choice');
        const flipped = proof.map((s, k) => (k === 0 ? Object.assign({}, s, { position: s.position === 'left' ? 'right' : 'left' }) : s));
        assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: hashes[i], index: i, leafCount: total, proof: flipped }), 'labels must agree with the index');
        assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: hashes[i], index: i, leafCount: total, proof: proof.concat([{ position: 'right', data: root }]) }), 'extra steps');
        assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: hashes[i], index: i, leafCount: total, proof: { proof, leafCount: total + 3 } }), 'proof leafCount differs');
      }
    });

    it('an inner node cannot pass as a leaf once the leaf count is pinned', () => {
      const tree = createBlobMerkleTree(hashes);
      const parent = (l, r) => {
        const rev = (h) => Buffer.from(h, 'hex').reverse();
        const once = crypto.createHash('sha256').update(Buffer.concat([rev(l), rev(r)])).digest();
        return Buffer.from(crypto.createHash('sha256').update(once).digest()).reverse().toString('hex');
      };
      const n01 = parent(hashes[0], hashes[1]);
      const n23 = parent(hashes[2], hashes[3]);
      const n44 = parent(hashes[4], hashes[4]);
      assert.strictEqual(parent(parent(n01, n23), parent(n44, n44)), root, 'helper matches the blob tree');
      const tail = Tree.serializeProof(tree.getProof(hashes[0], 0)).slice(1);
      // The same path is a valid 3-leaf proof of n01 — so the count must be the committed one.
      assert.ok(Witness.verifyBlobPath({ merkleRootHex: root, leafHex: n01, index: 0, leafCount: 3, proof: tail }));
      assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: n01, index: 0, leafCount: total, proof: tail }));
      assert.ok(!Witness.verifyBlobPath({ merkleRootHex: root, leafHex: n01, index: 0, leafCount: total, proof: { proof: tail, leafCount: 3 } }));
    });

    it('a forged pin (no Merkle proof) never convicts an honest provider', () => {
      const challenge = challenger.issue({ merkleRootHex: root, blobHashes: hashes, epoch: 20, providerPubkey: provider.xOnly, publisherPrivateKey: publisher.priv });
      const index = challenge.blobIndex;
      const other = (index + 1) % total;
      const body = Object.assign({}, challenge, { blobHashHex: hashes[other], pinProof: null });
      delete body.pubkey;
      delete body.signature;
      const forged = Witness.signArtifact(body, publisher.priv);
      assert.throws(() => challenger.respond(forged, { blobHashes: hashes, epoch: 20, providerPrivateKey: provider.priv }), /pins another blob hash/);
      const tree = createBlobMerkleTree(hashes);
      const honest = Witness.signArtifact({
        type: Challenge.TYPES.RESPONSE, version: 1, challengeHash: Witness.artifactHash(forged), merkleRootHex: root,
        blobIndex: index, blobHashHex: hashes[index], proof: { proof: Tree.serializeProof(tree.getProof(hashes[index], index)), leafCount: total },
        possessionHex: null, epoch: 20
      }, provider.priv);
      const commitment = commitFor();
      assert.match(new FraudProof({ kind: KINDS.WRONG_LEAF, artifacts: { challenge: forged, commitment, response: honest } }).verify().reason, /no wrong-leaf fraud/);
      // A "pin proof" for the other leaf at its own index does not prove the pin.
      const fakePin = { proof: Tree.serializeProof(tree.getProof(hashes[other], other)), leafCount: total };
      assert.match(new FraudProof({ kind: KINDS.WRONG_LEAF, artifacts: { challenge: forged, commitment, response: honest, pinProof: fakePin } }).verify().reason, /no wrong-leaf fraud/);
    });

    it('a wrong-leaf proof must bind to the provider\'s commitment (root, count, publisher, nonce-derived index)', () => {
      const challenge = challenger.issue({ merkleRootHex: root, blobHashes: hashes, epoch: 20, providerPubkey: provider.xOnly, publisherPrivateKey: publisher.priv });
      const tree = createBlobMerkleTree(hashes);
      const w = (challenge.blobIndex + 1) % total;
      const cheat = Witness.signArtifact({
        type: Challenge.TYPES.RESPONSE, version: 1, challengeHash: Witness.artifactHash(challenge), merkleRootHex: root,
        blobIndex: w, blobHashHex: hashes[w], proof: { proof: Tree.serializeProof(tree.getProof(hashes[w], w)), leafCount: total }, possessionHex: null, epoch: 20
      }, provider.priv);
      const verdict = (commitment) => new FraudProof({ kind: KINDS.WRONG_LEAF, artifacts: { challenge, commitment, response: cheat } }).verify();
      assert.strictEqual(verdict(commitFor()).ok, true);
      assert.match(verdict(undefined).reason, /AvailabilityCommitment required/);
      assert.match(verdict(commitFor({ blobTotal: total + 1 })).reason, /blobTotal differs/);
      assert.match(verdict(commitFor({ publisherPubkey: stranger.xOnly })).reason, /committed publisher/);
      assert.match(verdict(commitFor({ merkleRootHex: 'ab'.repeat(32) })).reason, /does not cover/);
      // A publisher that picks the index itself (instead of the nonce) proves nothing.
      const body = Object.assign({}, challenge, { blobIndex: w });
      delete body.pubkey;
      delete body.signature;
      const picked = Witness.signArtifact(body, publisher.priv);
      assert.match(new FraudProof({ kind: KINDS.WRONG_LEAF, artifacts: { challenge: picked, commitment: commitFor(), response: cheat } }).verify().reason, /nonce-derived/);
      assert.throws(() => challenger.respond(picked, { blobHashes: hashes, epoch: 20, providerPrivateKey: provider.priv }), /nonce-derived/);
    });
  });

  describe('penalty PSBT shape', function () {
    let deposit;
    let funded;
    let fundedTxid;
    let expect;

    before(() => {
      deposit = Bond.buildDeposit({ network: 'regtest', providerPubkey: provider.pub, publisherPubkey: publisher.pub, withdrawAfter: 2000, amountSats: 50000 });
      funded = fundingFor(deposit.address);
      fundedTxid = bitcoin.Transaction.fromHex(funded).getId();
      expect = { deposit: { txid: fundedTxid, vout: 0 }, deadlineHeight: 1000, depositAddress: deposit.address, destinationAddress: dest };
    });

    const mutate = (fn, feeSats = 500) => {
      const penalty = Bond.prepareDepositPenalty(deposit, { fundedTxHex: funded, deadlineHeight: 1000, destinationAddress: dest, feeSats });
      const psbt = bitcoin.Psbt.fromBase64(penalty.psbtBase64, { network: bitcoin.networks.regtest });
      if (fn) fn(psbt);
      return psbt;
    };

    it('refuses extra inputs, final sequences, timestamp locktimes, foreign outputs, and fat fees', () => {
      assert.strictEqual(Witness.checkPenaltyPsbt(mutate(), expect).ok, true);
      assert.strictEqual(Witness.checkPenaltyPsbt(mutate(), Object.assign({}, expect, { destinationAddress: undefined })).enforceable, false, 'no destination → not enforceable');
      const out = bitcoin.Transaction.fromHex(funded).outs[0];
      assert.match(Witness.checkPenaltyPsbt(mutate((p) => p.addInput({ hash: crypto.randomBytes(32), index: 0, witnessUtxo: { script: out.script, value: 1000n } })), expect).reason, /exactly one input/);
      assert.match(Witness.checkPenaltyPsbt(mutate((p) => p.setInputSequence(0, 0xffffffff)), expect).reason, /final/);
      assert.match(Witness.checkPenaltyPsbt(mutate((p) => p.setLocktime(1700000000)), Object.assign({}, expect, { deadlineHeight: 1700000000 })).reason, /block height/);
      assert.match(Witness.checkPenaltyPsbt(mutate((p) => p.setLocktime(999)), expect).reason, /not the deadline/);
      assert.match(Witness.checkPenaltyPsbt(mutate((p) => p.addOutput({ address: p2wpkh(provider.pub), value: 100n })), expect).reason, /other than/);
      assert.match(Witness.checkPenaltyPsbt(mutate(null, 25000), expect).reason, /exceeds the cap/);
      assert.strictEqual(Witness.checkPenaltyPsbt(mutate(null, 25000), Object.assign({}, expect, { maxFeeSats: 30000 })).ok, true);
      assert.match(Witness.checkPenaltyPsbt(mutate(), Object.assign({}, expect, { deposit: { txid: 'ab'.repeat(32), vout: 0 } })).reason, /challenged deposit outpoint/);
      // The provider's own signer refuses the same shapes before signing.
      const penalty = Bond.prepareDepositPenalty(deposit, { fundedTxHex: funded, deadlineHeight: 1000, destinationAddress: dest, feeSats: 25000 });
      assert.throws(() => Bond.signPenaltyAsProvider(deposit, penalty, provider.priv), /exceeds the cap/);
      assert.throws(() => Bond.prepareDepositPenalty(deposit, { fundedTxHex: funded, deadlineHeight: 500000000, destinationAddress: dest }), /block height/);
    });

    it('a deposit\'s withdraw height must clear every round deadline by the margin', () => {
      const short = Bond.buildDeposit({ network: 'regtest', providerPubkey: provider.pub, publisherPubkey: publisher.pub, withdrawAfter: 1100, amountSats: 50000 });
      const shortFunded = fundingFor(short.address);
      const preSig = Bond.signPenaltyAsProvider(short, Bond.prepareDepositPenalty(short, { fundedTxHex: shortFunded, deadlineHeight: 1000, destinationAddress: dest, feeSats: 500 }), provider.priv);
      assert.throws(() => new Bond({ network: 'regtest' }).recordRound(0, { deposit: short, penaltyPreSig: preSig, penaltyAddress: dest }), /withdrawAfter 1100/);
      assert.strictEqual(new Bond({ network: 'regtest' }).recordRound(0, { deposit: short, penaltyPreSig: preSig, penaltyAddress: dest, withdrawMarginBlocks: 50 }).resolvable, true);
      const csv = Bond.buildDeposit({ network: 'regtest', providerPubkey: provider.pub, publisherPubkey: publisher.pub, withdrawAfter: { type: 'csv', blocks: 10 }, amountSats: 50000 });
      const csvPreSig = Bond.signPenaltyAsProvider(csv, Bond.prepareDepositPenalty(csv, { fundedTxHex: fundingFor(csv.address), deadlineHeight: 1000, destinationAddress: dest, feeSats: 500 }), provider.priv);
      assert.throws(() => new Bond({ network: 'regtest' }).recordRound(0, { deposit: csv, penaltyPreSig: csvPreSig, penaltyAddress: dest }), /absolute block height/);
      assert.throws(() => challenger.issue({ merkleRootHex: root, blobHashes: hashes, epoch: 1, deadlineHeight: 500000000, deposit: { txid: 'ab'.repeat(32), vout: 0 }, providerPubkey: provider.xOnly, publisherPrivateKey: publisher.priv }), /block height/);
      const challenge = challenger.issue({ merkleRootHex: root, blobHashes: hashes, epoch: 1, deadlineHeight: 1000, deposit: { txid: 'ab'.repeat(32), vout: 0 }, providerPubkey: provider.xOnly, publisherPrivateKey: publisher.priv });
      assert.strictEqual(challenger.validate(challenge, null, { tipHeight: 1003 }).fraud, null, 'six blocks by default');
      assert.strictEqual(challenger.validate(challenge, null, { tipHeight: 1003, minConfirmations: 3 }).fraud, KINDS.NON_RESPONSE);
    });
  });

  describe('bad-key (sealed blobs)', function () {
    it('convicts a seller whose payment preimage does not decrypt the delivered ciphertext', () => {
      const sealed = Document.seal(crypto.randomBytes(3000), { chunkBytes: 2048, documentId: 'bk' });
      const blob = sealed.blob(0);
      const ct = sealed.bytesFor(0);
      const key = sealed.keyFor(0);
      assert.strictEqual(sha256Hex(Buffer.from(key, 'hex')), sealed.paymentHashFor(0));
      const proofWith = (preimageHex, extraOffer = {}) => {
        const paymentHashHex = sha256Hex(Buffer.from(preimageHex, 'hex'));
        const offer = Witness.signArtifact(Object.assign({ type: 'DocumentOffer', documentId: 'bk', merkleRootHex: sealed.merkleRootHex, blobIndex: 0, blobHashHex: blob.blobHashHex, paymentHashHex, sealed: true, iv: blob.iv }, extraOffer), provider.priv);
        const frameHex = signedFrame({ name: 'bk', body: ct.toString('base64'), blobIndex: 0, blobTotal: sealed.blobTotal, blobHashHex: blob.blobHashHex, merkleRootHex: sealed.merkleRootHex, paymentHashHex, sealed: true }, provider.priv);
        return new FraudProof({ kind: KINDS.BAD_KEY, artifacts: { offer, claim: { preimageHex }, delivery: { frameHex } } });
      };
      assert.match(proofWith(key).verify().reason, /no bad-key fraud/);
      const bad = proofWith(crypto.randomBytes(32).toString('hex')).verify();
      assert.strictEqual(bad.ok, true);
      assert.strictEqual(bad.offender, provider.xOnly);
      assert.strictEqual(bad.evidence, 'aes-gcm');
      assert.match(proofWith(crypto.randomBytes(32).toString('hex'), { sealed: false }).verify().reason, /sealed offer/);
      assert.match(proofWith(crypto.randomBytes(32).toString('hex'), { iv: 'AAAA' }).verify().reason, /12-byte IV/);
      // Wrong bytes are wrong-bytes, not bad-key.
      const wb = proofWith(key, { blobHashHex: 'cd'.repeat(32) }).verify();
      assert.match(wb.reason, /that is wrong-bytes/);
    });
  });

  describe('stale-commitment', function () {
    const channelKey = keypair();
    const n = secp256k1.Point.CURVE().n;
    const pointOf = (secret) => secp256k1.Point.BASE.multiply(BigInt(`0x${secret}`) % n).toHex(true);

    function staleTx () {
      const tx = new bitcoin.Transaction();
      tx.version = 2;
      tx.addInput(crypto.randomBytes(32), 0);
      tx.addOutput(bitcoin.address.toOutputScript(dest, bitcoin.networks.regtest), 40000n);
      return tx;
    }

    function revokeFor (tx, opts = {}) {
      const secret = opts.secret || crypto.randomBytes(32).toString('hex');
      return Witness.signArtifact(Object.assign({
        type: 'ChannelRevoke', channelId: 'ch-1', number: 3, commitmentTxid: tx.getId(),
        perCommitmentSecret: secret, perCommitmentPoint: pointOf(secret)
      }, opts.override || {}), opts.priv || channelKey.priv);
    }

    it('needs the secret to open the committed point, the right channel, and confirmed broadcast', () => {
      const tx = staleTx();
      const proof = (revoke, claim = {}, inclusion) => new FraudProof({ kind: KINDS.STALE_COMMITMENT, artifacts: { revoke, staleTxHex: tx.toHex(), inclusion }, claim });
      const revoke = revokeFor(tx);
      assert.strictEqual(proof(revoke).verify({ txConfirmations: () => 6 }).offender, channelKey.xOnly);
      assert.match(proof(revoke).verify({ txConfirmations: () => 5 }).reason, /5 of 6/);
      assert.match(proof(revoke).verify().reason, /broadcast evidence/);
      assert.match(proof(revokeFor(tx, { override: { perCommitmentPoint: pointOf(crypto.randomBytes(32).toString('hex')) } })).verify({ txConfirmations: () => 6 }).reason, /does not open/);
      assert.match(proof(revokeFor(tx, { override: { channelId: '' } })).verify({ txConfirmations: () => 6 }).reason, /no channelId/);
      assert.match(proof(revoke, { channelId: 'ch-2' }).verify({ txConfirmations: () => 6 }).reason, /another channel/);
      assert.match(proof(revoke).verify({ txConfirmations: () => 6, channelId: 'ch-2' }).reason, /another channel/);
      assert.deepStrictEqual(proof(revoke).evidenceIds(), [`stale-tx:${tx.getId()}`]);

      // Inclusion artifacts count only from a known, deep-enough block with a pinned tx count.
      const txids = [crypto.randomBytes(32).toString('hex'), tx.getId(), crypto.randomBytes(32).toString('hex')];
      const headerHex = headerFor(txids);
      const inclusion = buildInclusion({ blockHeaderHex: headerHex, txids, txid: tx.getId() });
      const chain = (over = {}) => Object.assign({ headerKnown: () => true, confirmations: () => 6, txCount: () => 3 }, over);
      assert.strictEqual(proof(revoke, {}, inclusion).verify(chain()).ok, true);
      assert.match(proof(revoke, {}, inclusion).verify(chain({ confirmations: () => 2 })).reason, /2 of 6/);
      assert.match(proof(revoke, {}, inclusion).verify(chain({ confirmations: undefined })).reason, /ctx.confirmations/);
      assert.match(proof(revoke, {}, inclusion).verify(chain({ headerKnown: () => false })).reason, /header chain/);
      assert.match(proof(revoke, {}, inclusion).verify(chain({ txCount: () => 9 })).reason, /txCount|depth/);
      assert.match(proof(revoke, {}, Object.assign({}, inclusion, { txCount: undefined })).verify(chain({ txCount: undefined })).reason, /txCount required/);
    });
  });

  describe('Contract.Resolutions signature hygiene', function () {
    let deposit;
    let base64;

    before(() => {
      deposit = Bond.buildDeposit({ network: 'regtest', providerPubkey: provider.pub, publisherPubkey: publisher.pub, withdrawAfter: 2000, amountSats: 30000 });
      base64 = Bond.prepareDepositPenalty(deposit, { fundedTxHex: fundingFor(deposit.address, 30000n), deadlineHeight: 1200, destinationAddress: dest, feeSats: 500 }).psbtBase64;
    });

    it('refuses forged signatures embedded in an exit PSBT and drops them on import', () => {
      const psbt = bitcoin.Psbt.fromBase64(base64, { network: bitcoin.networks.regtest });
      psbt.signInput(0, signerFromPriv32(provider.priv));
      const r = new Resolutions({ network: 'regtest' });
      r.addExit('genesis', { id: 'p', kind: 'penalty', psbtBase64: psbt.toBase64(), required: [publisher.pub, provider.pub] });
      assert.ok(r.getExit('genesis', 'p').signers.have[provider.xOnly], 'a valid embedded signature is harvested');

      const forged = bitcoin.Psbt.fromBase64(psbt.toBase64(), { network: bitcoin.networks.regtest });
      const sig = Buffer.from(forged.data.inputs[0].tapScriptSig[0].signature);
      sig[0] ^= 1;
      forged.data.inputs[0].tapScriptSig[0].signature = sig;
      assert.throws(() => new Resolutions({ network: 'regtest' }).addExit('genesis', { id: 'p', kind: 'penalty', psbtBase64: forged.toBase64(), required: [publisher.pub, provider.pub] }), /does not verify/);

      const clean = new Resolutions({ network: 'regtest' });
      clean.addExit('genesis', { id: 'p', kind: 'penalty', psbtBase64: base64, required: [publisher.pub, provider.pub] });
      clean.signExit('genesis', 'p', provider.priv);
      clean.signExit('genesis', 'p', publisher.priv);
      assert.ok(clean.resolvable('genesis'));
      const good = clean.getExit('genesis', 'p').signers.have[provider.xOnly];
      const bad = good.slice(0, -2) + (good.endsWith('00') ? '01' : '00');
      const snap = JSON.parse(JSON.stringify(clean.export()).split(good).join(bad));
      const back = new Resolutions({ network: 'regtest' }).import(snap);
      assert.ok(!back.getExit('genesis', 'p').signers.have[provider.xOnly], 'forged signature dropped');
      assert.ok(!back.resolvable('genesis'), 'resolvable reflects verified signatures only');
    });
  });

  describe('DocumentBook hardening', function () {
    it('caps providers (LRU over unpenalized) and offers', () => {
      const book = new DocumentBook({ maxProviders: 3, maxOffers: 2 });
      book.recordDelivery('a', { ok: true });
      book.recordDelivery('b', { ok: true });
      book.recordDelivery('c', { ok: true });
      book.recordPenalty('a', { kind: 'wrong-leaf' });
      book._providers.get('a').updatedAt = 0;
      book._providers.get('b').updatedAt = 1;
      book.recordDelivery('d', { ok: true });
      assert.ok(book.providerStats('a'), 'penalized providers are never evicted');
      assert.strictEqual(book.providerStats('b'), null, 'least recently updated unpenalized provider evicted');
      const full = new DocumentBook({ maxProviders: 1 });
      full.recordPenalty('x', { kind: 'wrong-leaf' });
      assert.strictEqual(full.recordDelivery('y', { ok: true }), null, 'no room without dropping a penalty');
      for (const id of ['d1', 'd2', 'd3']) book.ingestInventoryResponse({ origin: 'a', items: [{ documentId: id, blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      assert.deepStrictEqual(book.listOffers().map((o) => o.documentId), ['d2', 'd3']);
    });

    it('scores inventory-only sellers below neutral; key penalties stick across seller ids and forgetSeller', () => {
      const seller = keypair();
      const book = new DocumentBook();
      book.ingestInventoryResponse({ origin: 'fresh', latencyMs: 5, items: [{ documentId: 'd', blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      assert.strictEqual(book.scoreFor('fresh'), DocumentBook.SCORE_INVENTORY_ONLY);
      assert.ok(DocumentBook.SCORE_INVENTORY_ONLY < 500);
      book.ingestInventoryResponse({ origin: 'seller-a', latencyMs: 5, signerPubkeyHex: seller.pub, items: [{ documentId: 'd', blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      const proof = wrongBytesProof(seller);
      assert.deepStrictEqual(book.ingestFraudProof(proof.toBody()).penalized, ['seller-a']);
      assert.strictEqual(book.scoreFor('seller-a'), 0);
      book.forgetSeller('seller-a');
      book.ingestInventoryResponse({ origin: 'seller-a2', latencyMs: 5, signerPubkeyHex: seller.xOnly, items: [{ documentId: 'd', blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      assert.strictEqual(book.scoreFor('seller-a2'), 0, 'a new seller id under the penalized key inherits the penalty');
      assert.strictEqual(book.providerStats('seller-a2').penalties, 1);
      // Re-wrapping the same evidence (new claim fields, re-serialized) is a duplicate.
      const rewrapped = proof.toBody();
      rewrapped.claim = { note: 'again' };
      assert.strictEqual(book.ingestFraudProof(rewrapped).duplicate, true);
      assert.strictEqual(book.keyPenalties(seller.pub), 1);
    });

    it('a verdict that names no offender (non-reputational) penalizes nobody', () => {
      class Unattributed extends FraudProof {
        verify () { return { ok: true, offender: provider.xOnly, reputational: false, reason: 'timelock only' }; }
      }
      const book = new DocumentBook();
      book.ingestInventoryResponse({ origin: 'p', latencyMs: 5, signerPubkeyHex: provider.pub, items: [{ documentId: 'd', blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      const res = book.ingestFraudProof(new Unattributed({ kind: KINDS.NON_RESPONSE, artifacts: {} }));
      assert.strictEqual(res.ok, false);
      assert.deepStrictEqual(res.penalized, []);
      assert.strictEqual(book.keyPenalties(provider.pub), 0);
    });

    it('rejects items whose inline blob leaves do not build merkleRootHex', () => {
      const H = (c) => String(c).repeat(32);
      const blobs = [
        { index: 0, total: 2, blobHashHex: H('c0'), rateSats: 5, contentHash: H('d0') },
        { index: 1, total: 2, blobHashHex: H('c1'), rateSats: 5, contentHash: H('d1') }
      ];
      const book = new DocumentBook();
      assert.strictEqual(book.ingestInventoryResponse({ origin: 'liar', items: [{ id: 'doc', sealed: true, merkleRootHex: H('ee'), blobs }] }).length, 0);
      const good = book.ingestInventoryResponse({ origin: 'honest', items: [{ id: 'doc', sealed: true, merkleRootHex: Document.rootHex(blobs.map((b) => ({ blobHashHex: b.blobHashHex, paymentHashHex: b.contentHash }))), blobs }] });
      assert.deepStrictEqual(good.map((r) => r.rootVerified), [true, true]);
      // A real sealed document: swapping one blob's payment hash breaks the root.
      const real = Document.seal(crypto.randomBytes(5000), { chunkBytes: 2048 });
      const record = real.record();
      const item = {
        id: 'sealed',
        sealed: true,
        merkleRootHex: real.merkleRootHex,
        blobTotal: real.blobTotal,
        blobs: record.blobs.map((b) => ({ index: b.index, total: b.total, blobHashHex: b.blobHashHex, rateSats: 1000, contentHash: b.paymentHashHex, contentHashHex: b.paymentHashHex, iv: b.iv }))
      };
      assert.strictEqual(book.ingestInventoryResponse({ origin: 'sealed', items: [item] }).length, real.blobTotal);
      const swapped = JSON.parse(JSON.stringify(item));
      swapped.blobs[0].contentHash = swapped.blobs[0].contentHashHex = H('ab');
      assert.strictEqual(book.ingestInventoryResponse({ origin: 'sealed-liar', items: [swapped] }).length, 0);
      // The leaf check is swappable.
      const calls = [];
      const hooked = new DocumentBook({ verifyOfferLeaves: (opts) => { calls.push(opts); return false; } });
      assert.strictEqual(hooked.ingestInventoryResponse({ origin: 'x', items: [{ id: 'doc', sealed: true, merkleRootHex: H('ee'), blobs }] }).length, 0);
      assert.strictEqual(calls[0].blobTotal, 2);
      assert.strictEqual(calls[0].merkleRootHex, H('ee'));
    });

    it('telemetry: canonical hash, idempotent max-merge, penalties never reduced, foreign records refused', () => {
      const seller = keypair();
      const a = new DocumentBook({ nodeId: 'me' });
      a.recordDelivery('x', { ok: true, bytes: 10 });
      a.recordPenalty('x', { kind: 'wrong-leaf' });
      a.ingestInventoryResponse({ origin: 's', latencyMs: 5, signerPubkeyHex: seller.pub, items: [{ documentId: 'd', blobHashHex: 'aa'.repeat(32), rateSats: 1 }] });
      const proof = wrongBytesProof(seller);
      a.ingestFraudProof(proof.toBody());
      const rec = JSON.parse(JSON.stringify(a.exportTelemetry()));

      const b = new DocumentBook({ nodeId: 'me' });
      for (let i = 0; i < 5; i++) b.recordPenalty('x', { kind: 'wrong-bytes' });
      assert.strictEqual(b.importTelemetry(rec), 2);
      assert.strictEqual(b.importTelemetry(rec), 2);
      assert.strictEqual(b.providerStats('x').deliveries, 1, 're-import does not add');
      assert.strictEqual(b._providers.get('x').penalties, 5, 'an older record never lowers penalties');
      assert.strictEqual(b.keyPenalties(seller.pub), 1);
      assert.strictEqual(b.ingestFraudProof(proof.toBody()).duplicate, true, 'evidence ids survive export/import');

      const tampered = JSON.parse(JSON.stringify(rec));
      tampered.providers[0].deliveries = 1e6;
      assert.strictEqual(new DocumentBook({ nodeId: 'me' }).importTelemetry(tampered), 0);
      const negative = JSON.parse(JSON.stringify(rec));
      delete negative.hash;
      assert.strictEqual(new DocumentBook().importTelemetry(negative), 0, 'unhashed records are refused');
      assert.strictEqual(new DocumentBook({ nodeId: 'them' }).importTelemetry(rec), 0);
      assert.strictEqual(new DocumentBook({ nodeId: 'them' }).importTelemetry(rec, { allowForeign: true }), 2);
    });
  });
});

describe('services/market (delivered-terms and funding refusals)', function () {
  const SELLER = '02' + '11'.repeat(32);
  function unit (opts = {}) {
    const market = new Market(Object.assign({ budgetSats: 20 * P, tickMs: 0, tipHeight: () => TIP }, opts.settings || {}));
    const aborted = [];
    const exchanges = new Map();
    market.peer = Object.assign({
      key: { pubkey: '03' + '22'.repeat(32) },
      settings: { inventoryHtlcLocktimeHeight: LOCK },
      _documentExchanges: exchanges,
      listDocumentExchanges: () => [],
      canFundDocumentExchange: () => ({ ok: true }),
      beginDocumentExchangeFunding: () => ({ ok: true })
    }, opts.peer || {});
    const session = Object.assign({
      settlementId: 's1',
      exchangeId: 'ee'.repeat(32),
      documentId: 'doc',
      sellerId: 'alpha',
      status: 'quote_pending',
      rail: 'htlc',
      amountSats: 3 * P,
      dedupeKey: 'k1'
    }, opts.session || {});
    exchanges.set(session.exchangeId, { exchange: { abort: (r) => aborted.push(r), cancelFunding: () => ({ ok: true }), fundingStarted: false } });
    market._state.content.sessions[session.settlementId] = session;
    return { market, session, aborted };
  }
  const delivered = (over = {}) => Object.assign({ exchangeId: 'ee'.repeat(32), priceSats: 3 * P, paymentHashHex: 'ab'.repeat(32), sellerPubkey: SELLER, refundLocktime: LOCK }, over);

  it('fails terms that ask more than was reserved', async function () {
    const { market, session, aborted } = unit();
    await market._onExchangeDelivered(delivered({ priceSats: 4 * P }));
    assert.strictEqual(session.status, 'failed');
    assert.match(session.error, /above the/);
    assert.deepStrictEqual(aborted, ['price above the offer']);
  });

  it('fails terms signed by another key than the listing', async function () {
    const { market, session, aborted } = unit({ session: { channelSignerHex: '33'.repeat(32) } });
    await market._onExchangeDelivered(delivered());
    assert.match(session.error, /another key/);
    assert.deepStrictEqual(aborted, ['terms from another key']);
  });

  it('cannot build an HTLC without a buyer key or a locktime', async function () {
    const { market, session, aborted } = unit({ peer: { key: null, settings: {} } });
    await market._onExchangeDelivered(delivered({ refundLocktime: null }));
    assert.match(session.error, /buyer refund key/);
    assert.deepStrictEqual(aborted, ['cannot build the HTLC']);
  });

  it('refuses a refund locktime too close to the tip', async function () {
    const { market, session, aborted } = unit();
    await market._onExchangeDelivered(delivered({ refundLocktime: TIP + 1 }));
    assert.match(session.error, /too close/);
    assert.deepStrictEqual(aborted, ['refund locktime refused']);
  });

  it('refuses an HTLC the builder rejects', async function () {
    const { market, session, aborted } = unit();
    market._htlcFor = () => ({ error: 'bad htlc' });
    await market._onExchangeDelivered(delivered());
    assert.strictEqual(session.error, 'bad htlc');
    assert.deepStrictEqual(aborted, ['HTLC refused']);
  });

  it('a cheaper ask returns the difference to the budget; credit waits for the reveal', async function () {
    const { market, session } = unit({ session: { rail: 'credit' } });
    market._state.content.reservedSats = 3 * P;
    await market._onExchangeDelivered(delivered({ priceSats: 2 * P }));
    assert.strictEqual(session.amountSats, 2 * P);
    assert.strictEqual(market._state.content.reservedSats, 2 * P);
    assert.strictEqual(session.status, 'quote_pending', 'nothing to fund on credit');
    // Ignored once the session moved on, and for an unknown exchange.
    await market._onExchangeDelivered(delivered({ exchangeId: 'ff'.repeat(32) }));
    await market._onExchangeDelivered(null);
  });

  it('refuses to fund expired terms or a refused funding start', async function () {
    const expired = unit({ peer: { canFundDocumentExchange: () => ({ ok: false, error: 'expired' }) } });
    await expired.market._fund(expired.session);
    assert.match(expired.session.error, /cannot fund: expired/);

    const channel = unit({ session: { rail: 'channel' }, peer: { beginDocumentExchangeFunding: () => ({ ok: false, error: 'gone' }) } });
    await channel.market._fund(channel.session);
    assert.match(channel.session.error, /cannot fund: gone/);

    const host = unit({ session: { paymentAddress: 'bcrt1qexample', status: 'quote_pending' }, peer: { beginDocumentExchangeFunding: () => ({ ok: false, error: 'late' }) } });
    await host.market._fund(host.session);
    assert.match(host.session.error, /cannot fund: late/);
    assert.strictEqual(host.market._dedupeOwner('k1'), null, 'dedupe released');

    const paying = unit({ session: { paymentAddress: 'bcrt1qexample' }, peer: { beginDocumentExchangeFunding: () => ({ ok: false, error: 'late' }) } });
    paying.market._pay = async () => { throw new Error('must not pay'); };
    paying.market._fundingState = async () => ({ state: 'unfunded' });
    paying.market._bucketOf = () => 'reserved';
    await paying.market._fund(paying.session);
    assert.match(paying.session.error, /cannot fund: late/);
  });

  it('skips a seller that lists another blob count than the want', function () {
    const m = exchangeMarket();
    m.market.want('doc', { blobTotal: 7 });
    const plan = m.market.planFor(m.market.listWants()[0]);
    assert.strictEqual(plan.ok, false);
    assert.match(plan.error, /another blob count/);
  });

  it('a deferred channel payment drops its funding mark and checks the terms deadline again', async function () {
    let expired = false;
    const row = { exchange: { fundingStarted: false, abort: () => {}, cancelFunding () { this.fundingStarted = false; return { ok: true }; } } };
    const { market, session } = unit({
      session: { rail: 'channel' },
      peer: {
        canFundDocumentExchange: () => (expired ? { ok: false, error: 'terms expired' } : { ok: true }),
        beginDocumentExchangeFunding: () => { row.exchange.fundingStarted = true; return { ok: true }; }
      }
    });
    market.peer._documentExchanges.set(session.exchangeId, row);
    const offered = [];
    market._settleOverChannel = () => ({ status: 'busy', reason: 'round in flight' });
    await market._fund(session);
    assert.strictEqual(session.status, 'channel_pending');
    assert.strictEqual(row.exchange.fundingStarted, false, 'no HTLC: no funding mark');
    // The terms expire while the channel is busy: the retry must not offer.
    expired = true;
    market._settleOverChannel = () => { offered.push(session.settlementId); return { status: 'offered' }; };
    await market._fund(session);
    assert.deepStrictEqual(offered, []);
    assert.match(session.error, /cannot fund: terms expired/);
  });

  it('a stale delivery does not pay again after a payment timed out', async function () {
    const gates = [];
    const opens = [];
    for (let i = 0; i < 2; i++) gates.push(new Promise((resolve) => opens.push(resolve)));
    let calls = 0;
    const m = exchangeMarket({ reveal: false, attach: { pay: async () => { calls++; throw new Error('timed out'); } } });
    const fundingState = m.market._fundingState.bind(m.market);
    m.market._fundingState = async (session) => {
      const gate = gates.shift();
      if (gate) await gate;
      return fundingState(session);
    };
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [session] = m.market.listSessions();
    // A second handler starts its lookup before the first handler pays.
    const stale = m.market._fund(session);
    opens[0]();
    await flush();
    assert.strictEqual(session.status, 'funding_unknown');
    opens[1]();
    await stale;
    await flush();
    assert.strictEqual(calls, 1, 'paid once; reconciliation owns the rest');
    assert.strictEqual(session.status, 'funding_unknown');
  });

  it('a reveal before the last ciphertext applies the signed price before credit settles', function () {
    const { market, session } = unit({ session: { rail: 'credit' } });
    market._state.content.reservedSats = 3 * P;
    // No delivered event: the exchange completed on its last blob.
    market._onExchangeComplete({ exchangeId: session.exchangeId, priceSats: 2 * P, sellerPubkey: SELLER, paymentHashHex: 'ab'.repeat(32), secretHex: 'cd'.repeat(32), blobs: [] });
    assert.strictEqual(session.amountSats, 2 * P, 'pays the signed price, not the reservation');
    assert.strictEqual(market._state.content.reservedSats, 2 * P);
    assert.ok(session.deliveredAt);

    const over = unit({ session: { rail: 'credit' } });
    over.market._onExchangeComplete({ exchangeId: over.session.exchangeId, priceSats: 4 * P, sellerPubkey: SELLER, paymentHashHex: 'ab'.repeat(32), blobs: [{ index: 0, plaintext: Buffer.from('x') }] });
    assert.strictEqual(over.session.status, 'failed');
    assert.match(over.session.error, /above the/);
    assert.deepStrictEqual(over.aborted, ['price above the offer']);
    assert.strictEqual(over.session.creditPaid, undefined, 'nothing paid');
    assert.strictEqual(over.market._parts.has('doc'), false, 'refused terms keep no bytes');
  });

  it('a channel HTLC that fails for good ends the buyer\'s waiting exchange', function () {
    const refunded = [];
    const { market, session } = unit({
      session: { rail: 'channel', status: 'delivery_pending', channelId: 'c1', channelHtlcId: 'h1', budget: 'locked' },
      peer: { refundDocumentExchange: (id) => { refunded.push(id); return { ok: true }; } }
    });
    market.onChannelHtlcSettled({ channelId: 'c1', htlcId: 'h1', outcome: 'failed', reason: 'no route' });
    assert.deepStrictEqual(refunded, [session.exchangeId]);
    assert.strictEqual(session.status, 'failed');

    // Bytes already open: the exchange finished on its own path.
    const opened = unit({
      session: { rail: 'channel', status: 'settling', channelId: 'c2', channelHtlcId: 'h2', budget: 'locked' },
      peer: { refundDocumentExchange: (id) => { refunded.push(id); return { ok: true }; } }
    });
    opened.market.onChannelHtlcSettled({ channelId: 'c2', htlcId: 'h2', outcome: 'failed' });
    assert.strictEqual(refunded.length, 1);
  });

  it('builds each refund to its own destination, whatever the shared settings say meanwhile', async function () {
    let t = 1000;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const funded = new Map();
    const m = exchangeMarket({
      reveal: false,
      market: { now: () => t, deliveryTimeoutMs: 5000 },
      attach: {
        pay: async (s) => { const hex = fundingFor(s.paymentAddress, BigInt(s.amountSats + 10000)); const txid = bitcoin.Transaction.fromHex(hex).getId(); funded.set(txid, hex); return { txid }; },
        getTransaction: async (txid) => { await gate; return funded.get(txid); }
      }
    });
    m.market.want('doc');
    await m.market.tick();
    await flush();
    const [s] = m.market.listSessions();
    t += 6000;
    await m.market.tick();
    assert.strictEqual(s.status, 'refund_pending');
    const mine = p2wpkh(keypair().pub);
    const theirs = p2wpkh(keypair().pub);
    const pending = m.market.buildRefund(s.settlementId, { destinationAddress: mine, feeSats: 500 });
    // An overlapping caller changes the shared default while this one waits.
    m.market.settings.refundAddress = theirs;
    release();
    const built = await pending;
    assert.ok(built.ok, built.error);
    const outputs = bitcoin.Psbt.fromBase64(built.psbtBase64, { network: bitcoin.networks.regtest }).txOutputs;
    assert.deepStrictEqual(outputs.map((o) => o.address), [mine]);
    assert.strictEqual(Number(s.amountSats + 10000) - Number(outputs[0].value), 500, 'its own fee');
  });
});

