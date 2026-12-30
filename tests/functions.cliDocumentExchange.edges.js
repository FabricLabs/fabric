'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('mocha');

const { CliDocumentExchange } = require('../types/documentBook').exchange;
const {
  DocumentBook,
  createDocumentPurchaseSession
} = require('../types/documentBook');

describe('functions/cliDocumentExchange path & publish edges', function () {
  it('rejects null-byte paths and oversized paths', function () {
    const exchange = new CliDocumentExchange({});
    assert.strictEqual(exchange.importFile('evil\0.txt').ok, false);
    assert.strictEqual(exchange.importFile('a'.repeat(4097)).ok, false);
    assert.strictEqual(exchange.importFile('   ').ok, false);
    assert.strictEqual(exchange.importFile(undefined).ok, false);
    assert.strictEqual(exchange.importFile(123).ok, false);
  });

  it('rejects directories (not a regular file)', function () {
    const exchange = new CliDocumentExchange({});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-doc-dir-'));
    try {
      const res = exchange.importFile(dir);
      assert.strictEqual(res.ok, false);
    } finally {
      fs.rmdirSync(dir);
    }
  });

  it('accepts absolute paths outside cwd when the file exists', function () {
    const tmp = path.join(os.tmpdir(), `fabric-abs-${Date.now()}.txt`);
    fs.writeFileSync(tmp, 'absolute-ok');
    const exchange = new CliDocumentExchange({
      getPeer: () => ({
        _state: { content: { documents: {}, documentRates: {} } },
        settings: {},
        _publishDocument () {}
      }),
      getFilesystem: () => null
    });
    try {
      const res = exchange.importFile(tmp);
      assert.ok(res.ok, res.error);
      assert.ok(res.data.documentId);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('trims surrounding whitespace on import paths', function () {
    const tmp = path.join(os.tmpdir(), `fabric-trim-${Date.now()}.txt`);
    fs.writeFileSync(tmp, 'trim-me');
    const exchange = new CliDocumentExchange({
      getPeer: () => ({
        _state: { content: { documents: {}, documentRates: {} } },
        settings: {},
        _publishDocument () {}
      }),
      getFilesystem: () => null
    });
    try {
      const res = exchange.importFile(`  ${tmp}  `);
      assert.ok(res.ok, res.error);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('publish rejects non-finite and negative rateSats; accepts finite fractions', function () {
    const published = [];
    const exchange = new CliDocumentExchange({
      getPeer: () => ({
        _state: { content: { documents: {}, documentRates: {} } },
        settings: {},
        _publishDocument (id, body, rate) { published.push(rate); }
      })
    });
    exchange.documents.docA = Buffer.from('x');
    for (const bad of [NaN, Infinity, -Infinity, -1, 'nope']) {
      assert.strictEqual(exchange.publish('docA', bad).ok, false, String(bad));
    }
    // Paid rates start at the HTLC minimum; above it, finite fractions are accepted.
    assert.strictEqual(exchange.publish('docA', 1.5).ok, false);
    assert.strictEqual(exchange.publish('docA', 716.5).ok, true);
    assert.deepStrictEqual(published, [716.5]);
  });

  it('publish propagates host getPeer errors (not swallowed)', function () {
    const exchange = new CliDocumentExchange({
      getPeer: () => { throw new Error('peer boom'); }
    });
    exchange.documents.docB = Buffer.from('y');
    assert.throws(() => exchange.publish('docB', 0), /peer boom/);
  });

  it('buyerPrivateKey32 accepts hex string private + wallet.watchHtlc registers', function () {
    const Key = require('../types/key');
    const buyer = new Key();
    const watched = [];
    const privHex = Buffer.isBuffer(buyer.private)
      ? buyer.private.toString('hex')
      : String(buyer.private);
    const exchange = new CliDocumentExchange({
      getPeer: () => ({
        key: { private: privHex },
        settings: {}
      }),
      getWallet: () => ({
        watchHtlc (row) { watched.push(row); }
      })
    });
    assert.strictEqual(exchange.buyerPrivateKey32().length, 32);
    exchange.registerSessionHtlcWatch({
      settlementId: 's1',
      documentId: 'd1',
      paymentAddress: 'bcrt1q',
      contentHashHex: 'aa'.repeat(32)
    });
    assert.strictEqual(watched.length, 1);
    assert.strictEqual(watched[0].settlementId, 's1');

    const warn = [];
    const boom = new CliDocumentExchange({
      getWallet: () => ({
        watchHtlc () { throw new Error('watch fail'); }
      }),
      onWarning: (m) => warn.push(m)
    });
    boom.registerSessionHtlcWatch({ settlementId: 's2', documentId: 'd2' });
    assert.ok(warn.some((w) => /watch fail/.test(w)));
  });

  it('buy by seller id + AMP signer mismatch refuse', function () {
    const Key = require('../types/key');
    const Htlc = require('../types/htlc');
    const seller = new Key();
    const other = new Key();
    const buyer = new Key();
    const contentHash = 'ab'.repeat(32);
    const lock = 900_000;
    const built = new Htlc({
      network: 'regtest',
      claimPubkey: Buffer.from(String(seller.pubkey), 'hex'),
      refundPubkey: Buffer.from(String(buyer.pubkey), 'hex'),
      paymentHash: Buffer.from(contentHash, 'hex'),
      refundLocktime: lock
    });
    const book = new DocumentBook();
    book.ingestInventoryResponse({
      origin: 'seller-named',
      sellerPubkey: String(seller.pubkey).toLowerCase(),
      // Wire AMP signer deliberately mismatches the seller pubkey claimed in the offer.
      ampSignerPubkey: String(other.pubkey).toLowerCase(),
      peerScore: 2,
      latencyMs: 5,
      items: [{
        id: 'doc-named',
        rateSats: 1000,
        contentHash,
        sellerPubkey: String(seller.pubkey).toLowerCase(),
        sellerAddress: 'seller-named',
        htlc: { paymentAddress: built.address, paymentHashHex: contentHash }
      }]
    });
    const exchange = new CliDocumentExchange({
      offerBook: book,
      getPeer: () => ({
        settings: { inventoryHtlcLocktimeHeight: lock },
        key: {
          public: {
            encodeCompressed (enc) {
              return enc === 'hex' ? String(buyer.pubkey).toLowerCase() : Buffer.from(String(buyer.pubkey), 'hex');
            }
          }
        },
        peers: {
          'seller-named': {
            id: 'seller-named',
            name: 'seller-named',
            publicKey: String(seller.pubkey).toLowerCase()
          }
        }
      }),
      getNetworkName: () => 'regtest',
      getWallet: () => null
    });
    const mismatch = exchange.buy('doc-named', 'seller-named');
    assert.ok(!mismatch.ok);
    assert.match(mismatch.error, /AMP signer|seller pubkey/i);

    // Drop AMP mismatch and buy by seller filter via registry pubkey resolve.
    book.ingestInventoryResponse({
      origin: 'seller-named',
      sellerPubkey: String(seller.pubkey).toLowerCase(),
      peerScore: 2,
      latencyMs: 5,
      items: [{
        id: 'doc-named-2',
        rateSats: 1000,
        contentHash: 'ac'.repeat(32),
        sellerAddress: 'seller-named',
        htlc: {
          paymentAddress: new Htlc({
            network: 'regtest',
            claimPubkey: Buffer.from(String(seller.pubkey), 'hex'),
            refundPubkey: Buffer.from(String(buyer.pubkey), 'hex'),
            paymentHash: Buffer.from('ac'.repeat(32), 'hex'),
            refundLocktime: lock
          }).address,
          paymentHashHex: 'ac'.repeat(32)
        }
      }]
    });
    const ok = exchange.buy('doc-named-2', 'seller-named');
    assert.ok(ok.ok, ok.error);
    assert.strictEqual(ok.session.documentId, 'doc-named-2');
  });

  it('refund broadcasts mature buyer refund and stores hex on broadcast fail', async function () {
    const crypto = require('crypto');
    const bitcoin = require('bitcoinjs-lib');
    const ecc = require('../types/ecc');
    const Htlc = require('../types/htlc');
    bitcoin.initEccLib(ecc);

    const sellerPriv = crypto.randomBytes(32);
    const buyerPriv = crypto.randomBytes(32);
    const sellerPub = Buffer.from(ecc.pointFromScalar(sellerPriv, true));
    const buyerPub = Buffer.from(ecc.pointFromScalar(buyerPriv, true));
    const preimage = crypto.randomBytes(32);
    const paymentHash32 = Htlc.sha256(preimage);
    const lock = 100;
    const built = new Htlc({
      network: 'regtest',
      claimPubkey: sellerPub,
      refundPubkey: buyerPub,
      paymentHash: paymentHash32,
      refundLocktime: lock
    });
    const fundingTx = new bitcoin.Transaction();
    fundingTx.version = 2;
    fundingTx.addInput(Buffer.alloc(32, 4), 0, 0xffffffff);
    fundingTx.addOutput(built.output, 40_000n);
    const destAddr = bitcoin.payments.p2wpkh({
      pubkey: buyerPub,
      network: bitcoin.networks.regtest
    }).address;

    const session = createDocumentPurchaseSession({
      documentId: 'doc-refund-ok',
      seller: 'seller:1',
      contentHashHex: paymentHash32.toString('hex'),
      amountSats: 1000,
      paymentAddress: built.address,
      network: 'regtest',
      htlc: {
        paymentAddress: built.address,
        claimScriptHex: built.claimScript.toString('hex'),
        refundScriptHex: built.refundScript.toString('hex'),
        refundLocktimeHeight: lock
      }
    });
    session.status = 'confirmed';
    session.txid = 'dd'.repeat(32);
    session.fundedTxHex = fundingTx.toHex();

    const broadcasts = [];
    let refundDepth = null;
    let inMempool = true;
    const bitcoinOk = {
      async _makeRPCRequest (method, params) {
        if (method === 'getblockchaininfo') return { blocks: 200 };
        if (method === 'sendrawtransaction') {
          broadcasts.push(params[0]);
          return 'ee'.repeat(32);
        }
        if (method === 'getrawtransaction') return refundDepth == null ? null : { confirmations: refundDepth };
        if (method === 'getmempoolentry') {
          if (inMempool) return {};
          throw new Error('Transaction not in mempool');
        }
        return null;
      },
      async getUnusedAddress () { return destAddr; }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => ({
        settings: {},
        key: { private: buyerPriv }
      }),
      getBitcoin: () => bitcoinOk,
      getNetworkName: () => 'regtest'
    });
    exchange.purchaseSessions.set(session.settlementId, session);
    const ok = await exchange.refund(session.settlementId);
    assert.ok(ok.ok, ok.error);
    // Broadcast is not settlement: refunded waits for a confirmation.
    assert.strictEqual(session.status, 'refunding');
    assert.strictEqual(broadcasts.length, 1);

    // Unknown to bitcoind (replaced or dropped): rebuilt and broadcast again.
    const rebroadcast = await exchange.refund(session.settlementId);
    assert.ok(rebroadcast.ok, rebroadcast.error);
    assert.strictEqual(broadcasts.length, 2);
    assert.strictEqual(session.status, 'refunding');

    refundDepth = 0;
    const waiting = await exchange.refund(session.settlementId);
    assert.ok(waiting.ok);
    assert.match(waiting.message, /waiting for its first confirmation/);
    assert.strictEqual(session.status, 'refunding');
    assert.strictEqual(broadcasts.length, 2, 'not broadcast again while in the mempool');

    // Still known to the wallet at depth 0, but the mempool dropped it: rebuilt.
    inMempool = false;
    const dropped = await exchange.refund(session.settlementId);
    assert.ok(dropped.ok, dropped.error);
    assert.strictEqual(broadcasts.length, 3);
    assert.strictEqual(session.status, 'refunding');
    inMempool = true;

    refundDepth = 1;
    const confirmed = await exchange.refund(session.settlementId);
    assert.ok(confirmed.ok);
    assert.strictEqual(session.status, 'refunded');

    const again = await exchange.refund(session.settlementId);
    assert.ok(again.ok);
    assert.match(again.message, /already refunded/i);

    // Broadcast failure keeps signed hex on the session
    const session2 = createDocumentPurchaseSession({
      documentId: 'doc-refund-fail',
      seller: 'seller:1',
      contentHashHex: paymentHash32.toString('hex'),
      amountSats: 1000,
      paymentAddress: built.address,
      network: 'regtest',
      htlc: {
        paymentAddress: built.address,
        claimScriptHex: built.claimScript.toString('hex'),
        refundScriptHex: built.refundScript.toString('hex'),
        refundLocktimeHeight: lock
      }
    });
    session2.status = 'confirmed';
    session2.fundedTxHex = fundingTx.toHex();
    const bitcoinFail = {
      async _makeRPCRequest (method) {
        if (method === 'getblockchaininfo') return { blocks: 200 };
        if (method === 'sendrawtransaction') throw new Error('reject');
        return null;
      }
    };
    const failEx = new CliDocumentExchange({
      getPeer: () => ({ settings: {}, key: { private: buyerPriv } }),
      getBitcoin: () => bitcoinFail,
      getNetworkName: () => 'regtest'
    });
    failEx.purchaseSessions.set(session2.settlementId, session2);
    const failed = await failEx.refund(session2.settlementId, destAddr, 1000);
    assert.ok(!failed.ok);
    assert.match(failed.error, /broadcast failed/);
    assert.ok(session2.refundTxHex && session2.refundTxHex.length > 100);
  });

  it('confirm wires blobTransfers.expectTransfer when merkle root present', async function () {
    const expected = [];
    const session = createDocumentPurchaseSession({
      documentId: 'doc-blob',
      seller: 'seller:1',
      contentHashHex: 'cd'.repeat(32),
      amountSats: 0,
      paymentAddress: '',
      network: 'regtest',
      blobIndex: 0,
      blobTotal: 2,
      blobHashHex: 'ce'.repeat(32),
      merkleRootHex: 'cf'.repeat(32)
    });
    const peer = {
      settings: {},
      blobTransfers: {
        expectTransfer (row) { expected.push(row); }
      },
      requestDocument () { return true; }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => ({
        async _makeRPCRequest (method) {
          if (method === 'getrawtransaction') return '00';
          return null;
        }
      }),
      getSettings: () => ({})
    });
    exchange.purchaseSessions.set(session.settlementId, session);
    const ok = await exchange.confirm(session.settlementId, 'af'.repeat(32));
    assert.ok(ok.ok, ok.error);
    assert.strictEqual(expected.length, 1);
    assert.strictEqual(expected[0].merkleRootHex, 'cf'.repeat(32));
    assert.strictEqual(session.status, 'delivery_pending');
  });
});

describe('functions/cliDocumentExchange retired claimwatch', function () {
  it('names a legacy session still awaiting delivery, with its way out', async function () {
    const purchaseSessions = new Map();
    purchaseSessions.set('legacy-1', { settlementId: 'legacy-1', documentId: 'doc', status: 'delivery_pending' });
    purchaseSessions.set('done-1', { settlementId: 'done-1', documentId: 'other', status: 'complete' });
    const exchange = new CliDocumentExchange({ purchaseSessions });
    const plain = await exchange.claimWatch();
    assert.strictEqual(plain.ok, false);
    assert.match(plain.error, /retired/);
    assert.strictEqual(plain.session, undefined);
    const legacy = await exchange.claimWatch('legacy-1');
    assert.strictEqual(legacy.ok, false);
    assert.strictEqual(legacy.session.settlementId, 'legacy-1');
    assert.match(legacy.error, /\/refund legacy-1/);
    const done = await exchange.claimWatch('done-1');
    assert.strictEqual(done.session, undefined);
  });
});

describe('functions/cliDocumentExchange exchange seller selection', function () {
  const Market = require('../services/market');
  const pub = '02' + 'ab'.repeat(32);
  function book () {
    const offerBook = new DocumentBook();
    offerBook.listOffers = () => [
      { documentId: 'doc', exchange: true, sellerId: '10.0.0.1:7777', sellerAddress: '10.0.0.1:7777', sellerPubkey: pub },
      { documentId: 'doc', exchange: true, sellerId: '10.0.0.2:7777', sellerAddress: '10.0.0.2:7777', sellerPubkey: '03' + 'cd'.repeat(32) },
      { documentId: 'doc', exchange: false, sellerId: '10.0.0.3:7777', sellerAddress: '10.0.0.3:7777' }
    ];
    return offerBook;
  }

  it('matches a seller by address, public key, or connected Fabric id', function () {
    const peer = { _resolveToAddress: (ref) => (ref === 'fabric-id-alpha' ? '10.0.0.1:7777' : null) };
    const exchange = new CliDocumentExchange({ offerBook: book(), getPeer: () => peer });
    assert.strictEqual(exchange.exchangeListings('doc', 'auto').length, 2, 'exchange listings only');
    assert.strictEqual(exchange.exchangeListings('doc').length, 2);
    assert.deepStrictEqual(exchange.exchangeListings('doc', '10.0.0.2:7777').map((o) => o.sellerId), ['10.0.0.2:7777']);
    assert.deepStrictEqual(exchange.exchangeListings('doc', pub).map((o) => o.sellerId), ['10.0.0.1:7777']);
    assert.deepStrictEqual(exchange.exchangeListings('doc', 'ab'.repeat(32)).map((o) => o.sellerId), ['10.0.0.1:7777']);
    assert.deepStrictEqual(exchange.exchangeListings('doc', 'fabric-id-alpha').map((o) => o.sellerId), ['10.0.0.1:7777']);
    assert.deepStrictEqual(exchange.exchangeListings('doc', 'nobody'), []);
    assert.ok(Market.sellerMatches({ sellerId: 'x' }, ''));
  });

  it('gives the market agent the chain tip from bitcoind, and nothing without one', async function () {
    const onBlock = [];
    const market = { onBlock: (o) => onBlock.push(o) };
    let height = 812345;
    const bitcoin = { _makeRPCRequest: async (method) => { assert.strictEqual(method, 'getblockcount'); if (height instanceof Error) throw height; return height; } };
    const exchange = new CliDocumentExchange({ offerBook: book(), getBitcoin: () => bitcoin });
    assert.strictEqual(await exchange.refreshMarketTip(), null, 'no market yet');
    exchange._market = market;
    assert.strictEqual(await exchange.refreshMarketTip(), 812345);
    assert.deepStrictEqual(onBlock, [{ height: 812345 }]);
    height = 0;
    assert.strictEqual(await exchange.refreshMarketTip(), null);
    height = new Error('rpc down');
    assert.strictEqual(await exchange.refreshMarketTip(), null);
    assert.strictEqual(onBlock.length, 1);
    const bare = new CliDocumentExchange({ offerBook: book() });
    bare._market = market;
    assert.strictEqual(await bare.refreshMarketTip(), null, 'no bitcoind');
  });
});

describe('functions/cliDocumentExchange exchange refund and confirm', function () {
  function withMarket (opts = {}) {
    const sessions = { 'ex-1': { settlementId: 'ex-1', documentId: 'doc', status: 'refund_pending' } };
    const builds = [];
    const market = {
      settings: {},
      builds,
      _state: { content: { sessions } },
      buildRefund: async (id, refundOpts) => {
        builds.push({ id, opts: refundOpts });
        if (opts.beforeBuild) await opts.beforeBuild(refundOpts);
        return opts.refused ? { ok: false, error: 'not mature' } : { ok: true, txid: 'aa'.repeat(32), txHex: '0200' };
      },
      confirm: (id, txid) => ({ settlementId: id, txid })
    };
    const exchange = new CliDocumentExchange({ getBitcoin: () => opts.bitcoin || null });
    exchange._market = market;
    return { exchange, market };
  }

  it('refunds an exchange through the market agent and broadcasts it when it can', async function () {
    const usage = withMarket();
    assert.match((await usage.exchange.refund('ex-1')).error, /Usage: \/refund ex-1/);

    const refused = withMarket({ refused: true });
    assert.strictEqual((await refused.exchange.refund('ex-1', 'bcrt1qdest')).error, 'not mature');

    const offline = withMarket();
    const signed = await offline.exchange.refund('ex-1', 'bcrt1qdest', '250');
    assert.ok(signed.ok);
    assert.match(signed.message, /broadcast it yourself/);
    // Each refund's destination and fee go to buildRefund, never into the shared settings.
    assert.deepStrictEqual(offline.market.builds, [{ id: 'ex-1', opts: { destinationAddress: 'bcrt1qdest', feeSats: 250 } }]);
    assert.strictEqual(offline.market.settings.refundAddress, undefined);
    assert.strictEqual(offline.market.settings.refundFeeSats, undefined);

    const sent = [];
    const online = withMarket({ bitcoin: { _makeRPCRequest: async (m, p) => { sent.push([m, p]); return 'bb'.repeat(32); } } });
    online.market._state.content.sessions['ex-1'].refund = { txid: 'aa'.repeat(32), broadcastAt: null };
    const broadcast = await online.exchange.refund('ex-1', 'bcrt1qdest');
    assert.match(broadcast.message, /Refund broadcast for ex-1/);
    assert.deepStrictEqual(sent, [['sendrawtransaction', ['0200']]]);
    // Recorded on the session, where the market tick checks its confirmations.
    const refund = online.market._state.content.sessions['ex-1'].refund;
    assert.strictEqual(refund.txid, 'bb'.repeat(32));
    assert.ok(Number.isFinite(refund.broadcastAt));

    // Overlapping refunds each keep their own destination.
    let releaseFirst;
    const firstWaits = new Promise((resolve) => { releaseFirst = resolve; });
    const overlap = withMarket({ beforeBuild: (o) => (o.destinationAddress === 'bcrt1qfirst' ? firstWaits : null) });
    const first = overlap.exchange.refund('ex-1', 'bcrt1qfirst', '300');
    const second = overlap.exchange.refund('ex-1', 'bcrt1qsecond', '400');
    await second;
    releaseFirst();
    await first;
    assert.deepStrictEqual(overlap.market.builds.map((b) => b.opts), [
      { destinationAddress: 'bcrt1qfirst', feeSats: 300 },
      { destinationAddress: 'bcrt1qsecond', feeSats: 400 }
    ]);

    const failing = withMarket({ bitcoin: { _makeRPCRequest: async () => { throw new Error('rejected'); } } });
    assert.match((await failing.exchange.refund('ex-1', 'bcrt1qdest')).error, /refund broadcast failed: rejected/);
  });

  it('confirms an exchange funding only once the txid pays its HTLC', async function () {
    const { exchange } = withMarket();
    exchange.verifyL1PaymentForSession = async () => ({ ok: false, error: 'does not pay the HTLC' });
    assert.strictEqual((await exchange.confirm('ex-1', 'cc'.repeat(32))).error, 'does not pay the HTLC');
    exchange.verifyL1PaymentForSession = async () => ({ ok: true });
    const ok = await exchange.confirm('ex-1', 'cc'.repeat(32));
    assert.ok(ok.ok);
    assert.match(ok.message, /recorded for exchange ex-1/);
  });
});
