'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  CliDocumentExchange,
  DOCUMENT_EXCHANGE_CLI_PACKS,
  listDocumentExchangeCliContracts,
  listDocumentExchangeCommands
} = require('../types/documentBook').exchange;
const { DocumentBook, createDocumentPurchaseSession } = require('../types/documentBook');
const { HTLC_MINIMUM_SATS } = require('../constants');
const Document = require('../types/document');

describe('functions/cliDocumentExchange (headless CLI surface)', function () {
  it('catalog exposes documents + documents-market packs and commands', function () {
    assert.deepStrictEqual(DOCUMENT_EXCHANGE_CLI_PACKS, ['documents', 'documents-market']);
    const packs = listDocumentExchangeCliContracts();
    assert.strictEqual(packs.length, 2);
    const cmds = listDocumentExchangeCommands();
    for (const required of [
      'import', 'publish', 'inventory',
      'offers', 'buy', 'confirm', 'claimwatch', 'refund', 'refunds'
    ]) {
      assert.ok(cmds.includes(required), `missing command ${required}`);
    }
  });

  it('importFile + publish (rate 0) sync into peer document store', function () {
    const tmp = path.join(os.tmpdir(), `fabric-doc-ex-${Date.now()}.txt`);
    fs.writeFileSync(tmp, 'hello fabric document exchange');
    const peerState = { content: { documents: {}, documentRates: {} } };
    const published = [];
    const peer = {
      _state: peerState,
      settings: {},
      _publishDocument (id, body, rate) {
        published.push({ id, body, rate });
      }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getFilesystem: () => null,
      getSettings: () => ({ network: 'regtest' }),
      getNetworkName: () => 'regtest'
    });

    const imported = exchange.importFile(tmp);
    assert.ok(imported.ok, imported.error);
    assert.ok(imported.data.documentId);
    assert.ok(exchange.documents[imported.data.documentId]);
    assert.strictEqual(
      peerState.content.documents[imported.data.documentId],
      'hello fabric document exchange'
    );

    const pub = exchange.publish(imported.data.documentId, 0);
    assert.ok(pub.ok, pub.error);
    assert.strictEqual(published.length, 1);
    assert.strictEqual(published[0].rate, 0);
    fs.unlinkSync(tmp);
  });

  it('importFile rejects empty, missing, and cwd-escaping relative paths', function () {
    const exchange = new CliDocumentExchange({});
    assert.strictEqual(exchange.importFile('').ok, false);
    assert.strictEqual(exchange.importFile(null).ok, false);
    assert.strictEqual(exchange.importFile('/no/such/fabric-import-' + Date.now()).ok, false);
    // Relative escape of cwd (when path would resolve outside).
    const escape = exchange.importFile(path.join('..', '..', 'etc', 'passwd'));
    // On some layouts this may resolve to an absolute path outside cwd → rejected;
    // if the file happens to exist as absolute, still must not throw.
    assert.ok(escape && typeof escape.ok === 'boolean');
    if (!path.isAbsolute(path.join('..', '..', 'etc', 'passwd'))) {
      // relative form under resolveImportFilePath must refuse cwd escape
      assert.strictEqual(escape.ok, false);
    }
  });

  it('publish validates args and peer readiness', function () {
    const exchange = new CliDocumentExchange({
      getPeer: () => null
    });
    assert.ok(!exchange.publish('', 0).ok);
    assert.ok(!exchange.publish('missing-id', null).ok);
    exchange.documents['doc1'] = Buffer.from('x');
    assert.ok(!exchange.publish('doc1', -1).ok);
    assert.ok(!exchange.publish('doc1', 1).ok);
    assert.ok(!exchange.publish('doc1', 1000).ok); // peer not ready
  });

  it('publish sets the floor per advertised blob, as a real Peer advertises them', function () {
    const { HTLC_MINIMUM_SATS } = require('../constants');
    const Peer = require('../types/peer');
    const Message = require('../types/message');
    const peer = new Peer({ listen: false });
    const exchange = new CliDocumentExchange({ getPeer: () => peer, getFilesystem: () => null });
    // One chunk of plaintext, two once sealed (the 16-byte GCM tag spills over).
    exchange.documents.d = Buffer.alloc(Document.CHUNK_BYTES - 8, 0x61);
    const low = exchange.publish('d', HTLC_MINIMUM_SATS);
    assert.strictEqual(low.ok, false);
    assert.match(low.error, new RegExp(`at least ${2 * HTLC_MINIMUM_SATS}`));
    assert.ok(exchange.publish('d', 2 * HTLC_MINIMUM_SATS).ok);
    const written = [];
    peer.connections.b = { _writeFabric: (buf) => { written.push(buf); return true; } };
    peer._respondInventoryFromLocalDocuments({ object: { offerBtc: true } }, { name: 'b' });
    const item = Message.tryParseLegacyBody(Message.fromBuffer(written[0])).value.items[0];
    // The listing names the blob count and one per-blob rate, never hashes.
    assert.strictEqual(item.blobTotal, 2);
    assert.strictEqual(item.exchange, 1);
    assert.ok(Number(item.rateSats) >= HTLC_MINIMUM_SATS, String(item.rateSats));
    assert.strictEqual(item.blobs, undefined);
    assert.strictEqual(item.documentBlobIndex, undefined);
  });

  it('inventory skips a document too large to advertise and serves the rest', function () {
    const Peer = require('../types/peer');
    const Message = require('../types/message');
    const { MAX_DOCUMENT_BLOBS } = require('../constants');
    const peer = new Peer({ listen: false });
    peer.settings.inventoryBlobChunkBytes = 1;
    peer._publishDocument('small', Buffer.from('ok').toString('base64'), 0);
    // Larger than one AMP frame, so it is stored directly. Inventory still
    // has to skip it: at one byte per blob it exceeds MAX_DOCUMENT_BLOBS.
    peer._state.content.documents.huge = Buffer.alloc(MAX_DOCUMENT_BLOBS + 1, 0x61).toString('base64');
    peer._state.content.documentRates.huge = 0;
    const warnings = [];
    peer.on('warning', (w) => warnings.push(String(w)));
    const written = [];
    peer.connections.b = { _writeFabric: (buf) => { written.push(buf); return true; } };
    peer._respondInventoryFromLocalDocuments({ object: { offerBtc: true } }, { name: 'b' });
    const ids = Message.tryParseLegacyBody(Message.fromBuffer(written[0])).value.items.map((i) => i.id);
    assert.deepStrictEqual(ids, ['small']);
    assert.ok(warnings.some((w) => w.includes('inventory skipped huge')), warnings.join('\n'));
  });

  it('publish refuses a paid rate under the HTLC minimum', function () {
    const { HTLC_MINIMUM_SATS } = require('../constants');
    const published = [];
    const exchange = new CliDocumentExchange({
      getPeer: () => ({ _state: { content: {} }, _publishDocument: (id, body, rate) => published.push(rate) })
    });
    exchange.documents.doc1 = Buffer.from('x');
    const low = exchange.publish('doc1', HTLC_MINIMUM_SATS - 1);
    assert.strictEqual(low.ok, false);
    assert.match(low.error, /HTLC minimum/);
    assert.ok(exchange.publish('doc1', 0).ok);
    assert.ok(exchange.publish('doc1', HTLC_MINIMUM_SATS).ok);
    assert.deepStrictEqual(published, [0, HTLC_MINIMUM_SATS]);
  });

  it('buy opens a session from the offer book without double-pay', function () {
    const Key = require('../types/key');
    const Htlc = require('../types/htlc');
    const seller = new Key();
    const buyer = new Key();
    const contentHash = 'aa'.repeat(32);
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
      origin: 'seller1',
      sellerPubkey: String(seller.pubkey).toLowerCase(),
      peerScore: 1,
      latencyMs: 10,
      items: [{
        id: 'doc-a',
        rateSats: 1000,
        contentHash,
        sellerPubkey: String(seller.pubkey).toLowerCase(),
        htlc: {
          paymentAddress: built.address,
          paymentHashHex: contentHash
        }
      }]
    });
    const buyerPeerKey = {
      public: {
        encodeCompressed (enc) {
          return enc === 'hex' ? String(buyer.pubkey).toLowerCase() : Buffer.from(String(buyer.pubkey), 'hex');
        }
      }
    };
    const exchange = new CliDocumentExchange({
      offerBook: book,
      getPeer: () => ({
        settings: { inventoryHtlcLocktimeHeight: lock },
        key: buyerPeerKey,
        peers: {
          seller1: { id: 'seller1', publicKey: String(seller.pubkey).toLowerCase() }
        }
      }),
      getSettings: () => ({ network: 'regtest' }),
      getNetworkName: () => 'regtest',
      getWallet: () => null
    });

    const refuse = new CliDocumentExchange({
      offerBook: book,
      getPeer: () => ({ settings: {}, key: null }),
      getWallet: () => null,
      getNetworkName: () => 'regtest'
    });
    const poisoned = refuse.buy('doc-a', 'auto');
    assert.ok(!poisoned.ok);
    assert.match(poisoned.error, /buyer-bound HTLC|seller pubkey/i);

    const dusty = exchange.buy('doc-a', 'seller1', HTLC_MINIMUM_SATS - 1);
    assert.ok(!dusty.ok);
    assert.match(dusty.error, /HTLC minimum/);
    assert.strictEqual(exchange.purchaseSessions.size, 0);

    const first = exchange.buy('doc-a', 'auto');
    assert.ok(first.ok, first.error);
    assert.ok(first.session);
    assert.strictEqual(first.session.amountSats, 1000);
    assert.strictEqual(first.session.paymentAddress, built.address);
    assert.strictEqual(exchange.purchaseSessions.size, 1);

    const dup = exchange.buy('doc-a', 'auto');
    assert.ok(!dup.ok);
    assert.match(dup.error, /Open session already exists|Already settled/);
  });

  it('buy refuses seller HTLC address that does not match buyer-bound script', function () {
    const Key = require('../types/key');
    const seller = new Key();
    const buyer = new Key();
    const book = new DocumentBook();
    book.ingestInventoryResponse({
      origin: 'seller1',
      sellerPubkey: String(seller.pubkey).toLowerCase(),
      items: [{
        id: 'doc-evil',
        rateSats: 1000,
        contentHash: 'bb'.repeat(32),
        sellerPubkey: String(seller.pubkey).toLowerCase(),
        htlc: { paymentAddress: 'bcrt1qattackercontrolledxxxxxxxxxxxxxxxxxxxxxxxxx' }
      }]
    });
    const exchange = new CliDocumentExchange({
      offerBook: book,
      getPeer: () => ({
        settings: { inventoryHtlcLocktimeHeight: 900_000 },
        key: {
          public: {
            encodeCompressed (enc) {
              return enc === 'hex' ? String(buyer.pubkey).toLowerCase() : Buffer.from(String(buyer.pubkey), 'hex');
            }
          }
        },
        peers: { seller1: { id: 'seller1', publicKey: String(seller.pubkey).toLowerCase() } }
      }),
      getNetworkName: () => 'regtest',
      getWallet: () => null
    });
    const bad = exchange.buy('doc-evil', 'auto');
    assert.ok(!bad.ok);
    assert.match(bad.error, /does not match buyer-bound/i);
  });

  it('listOffers ranks ingested inventory rows', function () {
    const book = new DocumentBook();
    book.ingestInventoryResponse({
      origin: 'a',
      peerScore: 2,
      latencyMs: 5,
      items: [{ id: 'd1', rateSats: 50, contentHash: 'bb'.repeat(32) }]
    });
    book.ingestInventoryResponse({
      origin: 'b',
      peerScore: 1,
      latencyMs: 20,
      items: [{ id: 'd1', rateSats: 40, contentHash: 'cc'.repeat(32) }]
    });
    const exchange = new CliDocumentExchange({ offerBook: book });
    const result = exchange.listOffers('d1');
    assert.ok(result.ok);
    assert.ok(result.offers.length >= 2);
    assert.match(result.message, /Document offers/);
    const empty = exchange.listOffers('missing');
    assert.ok(empty.ok);
    assert.strictEqual(empty.offers.length, 0);
  });

  it('requestInventory lists local catalog and forwards remote requests', function () {
    const pending = [{ documentId: 'x' }];
    let requested = null;
    const peer = {
      _state: { content: { documentRates: {} } },
      listPendingDocumentRequests () { return pending; },
      requestPeerInventory (ref, opts) {
        requested = { ref, opts };
        return true;
      }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => peer
    });
    exchange.documents.abc = Buffer.from('hi');
    const local = exchange.requestInventory(null);
    assert.ok(local.ok);
    assert.ok(local.data.local);
    assert.strictEqual(local.data.pendingCount, 1);

    const remote = exchange.requestInventory('peer:1', { offerBtc: true });
    assert.ok(remote.ok);
    assert.strictEqual(requested.ref, 'peer:1');
    assert.strictEqual(requested.opts.offerBtc, true);

    peer.requestPeerInventory = () => false;
    assert.ok(!exchange.requestInventory('peer:2').ok);
  });

  it('confirm marks session delivery_pending and requests the document', async function () {
    const txid = 'ab'.repeat(32);
    const session = createDocumentPurchaseSession({
      documentId: 'doc-c',
      seller: 'seller:1',
      contentHashHex: 'cd'.repeat(32),
      amountSats: 0,
      paymentAddress: '',
      network: 'regtest'
    });
    let requested = null;
    const peer = {
      settings: {},
      blobTransfers: null,
      requestDocument (id, seller, opts) {
        requested = { id, seller, opts };
        return true;
      }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => null,
      getSettings: () => ({})
    });
    exchange.purchaseSessions.set(session.settlementId, session);

    const bad = await exchange.confirm(null, null);
    assert.ok(!bad.ok);
    const missing = await exchange.confirm('nope', txid);
    assert.ok(!missing.ok);
    const badTx = await exchange.confirm(session.settlementId, 'zz');
    assert.ok(!badTx.ok);

    const ok = await exchange.confirm(session.settlementId, txid);
    assert.ok(ok.ok, ok.error);
    assert.strictEqual(session.status, 'delivery_pending');
    assert.strictEqual(requested.id, 'doc-c');
    assert.strictEqual(requested.seller, 'seller:1');

    const again = await exchange.confirm(session.settlementId, txid);
    assert.ok(!again.ok);
    assert.match(again.error, /Already confirmed/);
  });

  it('confirm verifies L1 payment amount when bitcoind is available', async function () {
    const txid = '11'.repeat(32);
    const session = createDocumentPurchaseSession({
      documentId: 'doc-pay',
      seller: 'seller:1',
      contentHashHex: '22'.repeat(32),
      amountSats: 5000,
      paymentAddress: 'bcrt1qpayme',
      network: 'regtest'
    });
    const notices = [];
    const bitcoin = {
      async _makeRPCRequest (method, params) {
        if (method === 'getrawtransaction' && params[1] === true) {
          return {
            vout: [{
              value: 0.00005,
              scriptPubKey: { address: 'bcrt1qpayme' }
            }]
          };
        }
        if (method === 'getrawtransaction') return '00';
        return null;
      }
    };
    const peer = {
      settings: {},
      requestDocument () { return true; }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => bitcoin,
      getSettings: () => ({}),
      onNotice: (m) => notices.push(m)
    });
    exchange.purchaseSessions.set(session.settlementId, session);
    const ok = await exchange.confirm(session.settlementId, txid);
    assert.ok(ok.ok, ok.error);
    assert.ok(notices.some((n) => /L1 verified/.test(n)));

    const short = createDocumentPurchaseSession({
      documentId: 'doc-short',
      seller: 'seller:1',
      contentHashHex: '33'.repeat(32),
      amountSats: 9000,
      paymentAddress: 'bcrt1qpayme',
      network: 'regtest'
    });
    exchange.purchaseSessions.set(short.settlementId, short);
    const fail = await exchange.confirm(short.settlementId, txid);
    assert.ok(!fail.ok);
    assert.match(fail.error, /insufficient/);
  });

  it('confirm fails closed when paid L1 verify is missing or throws', async function () {
    const txid = '12'.repeat(32);
    const session = createDocumentPurchaseSession({
      documentId: 'doc-failclose',
      seller: 'seller:1',
      contentHashHex: '34'.repeat(32),
      amountSats: 1000,
      paymentAddress: 'bcrt1qfailclose',
      network: 'regtest'
    });
    const peer = { settings: {}, requestDocument () { return true; } };

    const noBtc = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => null,
      getSettings: () => ({})
    });
    noBtc.purchaseSessions.set(session.settlementId, session);
    const missing = await noBtc.confirm(session.settlementId, txid);
    assert.ok(!missing.ok);
    assert.match(missing.error, /L1 verify required|bitcoind|hubRpcUrl/i);
    assert.notStrictEqual(session.status, 'delivery_pending');
    assert.notStrictEqual(session.status, 'confirmed');

    const session2 = createDocumentPurchaseSession({
      documentId: 'doc-failclose-2',
      seller: 'seller:1',
      contentHashHex: '35'.repeat(32),
      amountSats: 1000,
      paymentAddress: 'bcrt1qfailclose',
      network: 'regtest'
    });
    const throwing = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => ({
        async _makeRPCRequest () { throw new Error('rpc down'); }
      }),
      getSettings: () => ({})
    });
    throwing.purchaseSessions.set(session2.settlementId, session2);
    const failed = await throwing.confirm(session2.settlementId, txid);
    assert.ok(!failed.ok);
    assert.match(failed.error, /L1 verify failed/);
    assert.ok(!throwing.paidSettlements.has(session2.dedupeKey));
  });

  it('refund and listRefunds handle maturity / missing HTLC', async function () {
    const session = createDocumentPurchaseSession({
      documentId: 'doc-ref',
      seller: 'seller:1',
      contentHashHex: '66'.repeat(32),
      amountSats: 1000,
      paymentAddress: 'bcrt1qrefund',
      network: 'regtest',
      htlc: {
        paymentAddress: 'bcrt1qrefund',
        claimScriptHex: '51',
        refundScriptHex: '52',
        refundLocktimeHeight: 200
      }
    });
    session.status = 'confirmed';
    session.txid = '77'.repeat(32);
    const bitcoin = {
      async _makeRPCRequest (method) {
        if (method === 'getblockchaininfo') return { blocks: 50 };
        return null;
      }
    };
    const exchange = new CliDocumentExchange({
      getPeer: () => ({ settings: {} }),
      getBitcoin: () => bitcoin,
      getSettings: () => ({}),
      getNetworkName: () => 'regtest'
    });
    exchange.purchaseSessions.set(session.settlementId, session);

    assert.ok(!(await exchange.refund(null)).ok);
    const immature = await exchange.refund(session.settlementId);
    assert.ok(!immature.ok);
    assert.match(immature.error, /not mature|Missing fundedTxHex|Need local bitcoind/);

    const listed = await exchange.listRefunds('all');
    assert.ok(listed.ok);
    assert.ok(Array.isArray(listed.rows));

    const badFilter = await exchange.listRefunds('nope');
    assert.ok(!badFilter.ok);

    session.status = 'complete';
    assert.ok(!(await exchange.refund(session.settlementId)).ok);
  });

  it('buy auto opens a multi-blob plan when blobTotal > 1', function () {
    const Key = require('../types/key');
    const Htlc = require('../types/htlc');
    const seller = new Key();
    const buyer = new Key();
    const contentHash = 'ee'.repeat(32);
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
      origin: 'seller-blobs',
      sellerPubkey: String(seller.pubkey).toLowerCase(),
      peerScore: 5,
      latencyMs: 5,
      items: [{
        id: 'doc-multi',
        rateSats: 1000,
        contentHash,
        sealed: true,
        blobs: [
          { index: 0, total: 2, blobHashHex: 'f1'.repeat(32), rateSats: 1000 },
          { index: 1, total: 2, blobHashHex: 'f2'.repeat(32), rateSats: 1000 }
        ],
        merkleRootHex: Document.rootHexFromBlobHashes(['f1'.repeat(32), 'f2'.repeat(32)]),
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
          'seller-blobs': { id: 'seller-blobs', publicKey: String(seller.pubkey).toLowerCase() }
        }
      }),
      getSettings: () => ({ network: 'regtest' }),
      getNetworkName: () => 'regtest',
      getWallet: () => null
    });
    const plan = exchange.buy('doc-multi', 'auto');
    assert.ok(plan.ok, plan.error);
    assert.ok(plan.sessions && plan.sessions.length === 2);
    assert.match(plan.message, /Buy plan/);
  });

  it('confirm via Hub RPC marks session confirmed', async function () {
    const session = createDocumentPurchaseSession({
      documentId: 'doc-hub',
      seller: 'seller:hub',
      contentHashHex: '99'.repeat(32),
      amountSats: 1,
      paymentAddress: 'bcrt1qhub',
      network: 'regtest'
    });
    const prevFetch = global.fetch;
    global.fetch = async () => ({
      async json () {
        return { result: { ok: true, settlementId: session.settlementId } };
      }
    });
    try {
      const exchange = new CliDocumentExchange({
        getPeer: () => ({ settings: {} }),
        getSettings: () => ({ hubRpcUrl: 'http://127.0.0.1:9' })
      });
      exchange.purchaseSessions.set(session.settlementId, session);
      const ok = await exchange.confirm(session.settlementId, 'aa'.repeat(32));
      assert.ok(ok.ok, ok.error);
      assert.strictEqual(session.status, 'confirmed');
      assert.match(ok.message, /Hub confirmed/);
    } finally {
      global.fetch = prevFetch;
    }
  });

  it('listRefunds reports empty outstanding set', async function () {
    const exchange = new CliDocumentExchange({
      getBitcoin: () => ({
        async _makeRPCRequest (method) {
          if (method === 'getblockchaininfo') return { blocks: 1 };
          return null;
        }
      })
    });
    const empty = await exchange.listRefunds('outstanding');
    assert.ok(empty.ok);
    assert.strictEqual(empty.rows.length, 0);
    assert.match(empty.message, /No outstanding refunds/);
  });

  it('formatLocalInventory and buyer helpers tolerate missing peer', function () {
    const empty = new CliDocumentExchange({});
    assert.match(empty.formatLocalInventory(), /empty/);
    assert.strictEqual(empty.buyerRefundPubkeyHex(), null);
    assert.strictEqual(empty.buyerPrivateKey32(), null);

    const key = {
      public: { encodeCompressed () { return '02' + 'ab'.repeat(32); } },
      private: Buffer.alloc(32, 9)
    };
    const withPeer = new CliDocumentExchange({
      getPeer: () => ({
        key,
        _state: { content: { documentRates: { d: 7 } } }
      })
    });
    withPeer.documents.d = Buffer.from('abc');
    assert.match(withPeer.formatLocalInventory(), /rate=7/);
    assert.strictEqual(withPeer.buyerRefundPubkeyHex().length, 66);
    assert.strictEqual(withPeer.buyerPrivateKey32().length, 32);
  });
});

describe('@fabric/core/functions/contractSidechainLocal path hardening', function () {
  const local = require('../types/contract').sidechain.local;

  it('rejects path-traversal contract ids and contains under storeRoot', function () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-csl-sec-'));
    assert.throws(() => local.storePathsForLocalContract('../evil', root));
    assert.throws(() => local.storePathsForLocalContract('a/b', root));
    assert.throws(() => local.storePathsForLocalContract('a\\b', root));
    const id = 'ab'.repeat(32);
    const paths = local.storePathsForLocalContract(id, root);
    assert.ok(paths.state.startsWith(path.resolve(root)));
    assert.ok(paths.state.endsWith(path.join('sidechains', id, 'STATE.json')));
  });

  it('rejects invalid storeRoot and recovers from corrupt STATE.json', function () {
    const id = 'ef'.repeat(32);
    assert.throws(() => local.storePathsForLocalContract(id, null));
    assert.throws(() => local.storePathsForLocalContract(id, ''));
    assert.throws(() => local.storePathsForLocalContract(id, 'bad\0root'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-csl-bad-'));
    const ensured = local.ensureLocalContractChain(root, id);
    fs.writeFileSync(ensured.paths.state, '{not-json');
    const recovered = local.loadState(root, id);
    assert.strictEqual(recovered.clock, 0);
    assert.deepStrictEqual(recovered.content, {});
    // Second ensure is not created
    const again = local.ensureLocalContractChain(root, id);
    assert.strictEqual(again.created, false);
  });

  it('buys free and priced exchange listings through one protocol (the market agent)', async function () {
    const EventEmitter = require('events');
    const DocumentExchange = require('../types/documentExchange');
    const opened = [];
    const peer = Object.assign(new EventEmitter(), {
      _state: { content: { documents: {}, documentRates: {} } },
      settings: {},
      connections: { 's:1': {} },
      _documentExchanges: new Map(),
      openDocumentExchange (seller, opts) { opened.push({ seller, opts }); return { ok: true, exchangeId: `x${opened.length}` }; }
    });
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getFilesystem: () => null,
      getSettings: () => ({ network: 'regtest', documentMarketTickMs: 0 }),
      getNetworkName: () => 'regtest'
    });
    const blobTotal = DocumentExchange.MAX_EXCHANGE_BLOBS + 1;
    const offers = [{ documentId: 'doc', exchange: true, sellerAddress: 's:1', sellerId: 's', rateSats: 0, blobTotal }];
    const book = exchange.offerBook;
    book.listOffers = (f = {}) => offers.filter((o) => !f.documentId || o.documentId === f.documentId);
    book.rankOffers = (o) => o;

    const free = exchange.buy('doc');
    assert.ok(free.ok, free.error);
    assert.match(free.message, /free/);
    await exchange.market().tick();
    assert.ok(opened.length >= 1, 'a free exchange is opened');
    assert.ok(opened.every((o) => o.opts.rail === 'free' && o.opts.maxSats === 0));

    offers.push({ documentId: 'paid', exchange: true, sellerAddress: 's:1', sellerId: 's', rateSats: 1000, blobTotal: 1 });
    const before = opened.length;
    const refused = exchange.buy('paid', 'auto', 0);
    assert.strictEqual(refused.ok, false, 'a priced listing needs a cap above 0');
    const paid = exchange.buy('paid');
    assert.ok(paid.ok, paid.error);
    assert.match(paid.message, /up to 1000 sats/);
    await exchange.market().tick();
    const mine = opened.slice(before);
    assert.ok(mine.length >= 1, 'the priced listing opens an exchange too');
    assert.ok(mine.every((o) => o.opts.documentId === 'paid' && o.opts.rail !== 'free' && o.opts.maxSats <= 1000));
    await exchange.market().stop();
  });

  it('stores a bought document at once, tracks refund confirmations, and lists the market\'s refunds', async function () {
    const EventEmitter = require('events');
    const peer = Object.assign(new EventEmitter(), {
      _state: { content: { documents: {}, documentRates: {} } },
      settings: {},
      connections: {},
      _documentExchanges: new Map(),
      openDocumentExchange () { return { ok: false, error: 'unused' }; }
    });
    let rawFails = false;
    const bitcoin = {
      async _makeRPCRequest (method, params) {
        if (method === 'getblockchaininfo') return { blocks: 50 };
        if (method === 'getrawtransaction') {
          if (rawFails) throw new Error('No such mempool or blockchain transaction');
          return { confirmations: params[0] === 'deep' ? 6 : 0 };
        }
        if (method === 'gettransaction') return { confirmations: 2 };
        return null;
      }
    };
    const stored = [];
    const exchange = new CliDocumentExchange({
      getPeer: () => peer,
      getBitcoin: () => bitcoin,
      getFilesystem: () => null,
      getSettings: () => ({ network: 'regtest', documentMarketTickMs: 0 }),
      getNetworkName: () => 'regtest',
      onDocumentStored: (id, buffer) => stored.push({ id, buffer })
    });
    const market = exchange.market();
    try {
      // A completed exchange reaches the host's store, not only memory.
      market.emit('documentAssembled', { documentId: 'doc', buffer: Buffer.from('bytes') });
      assert.deepStrictEqual(stored.map((s) => [s.id, s.buffer.toString()]), [['doc', 'bytes']]);
      assert.strictEqual(exchange.documents.doc.toString(), 'bytes');

      // The market agent can ask bitcoind how deep a refund is.
      assert.strictEqual(await market._confirmations('deep'), 6);
      rawFails = true;
      assert.strictEqual(await exchange.transactionConfirmations('wallet-tx'), 2, 'falls back to the wallet');
      assert.strictEqual(await exchange.transactionConfirmations(''), 0);

      // /refunds lists the market's L1 HTLCs beside legacy purchases.
      market._state.content.sessions['ex-9'] = {
        settlementId: 'ex-9',
        documentId: 'doc',
        status: 'refund_pending',
        rail: 'htlc',
        budget: 'locked',
        amountSats: 1000,
        paymentAddress: 'bcrt1qmarket',
        htlc: { paymentAddress: 'bcrt1qmarket', refundLocktimeHeight: 10 },
        refund: { txid: 'ab'.repeat(32) }
      };
      market._state.content.sessions['ex-free'] = { settlementId: 'ex-free', documentId: 'doc', status: 'complete', rail: 'free' };
      const listed = await exchange.listRefunds('outstanding');
      assert.ok(listed.ok, listed.error);
      assert.deepStrictEqual(listed.rows.map((r) => [r.settlementId, r.bucket, r.refundTxid]), [['ex-9', 'mature', 'ab'.repeat(32)]]);
      assert.match(listed.message, /ex-9/);
    } finally {
      await market.stop();
    }
  });
});
