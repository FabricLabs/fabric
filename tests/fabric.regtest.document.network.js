'use strict';

/**
 * A local Fabric mesh and the regtest chain it pays on.
 *
 * Three peers (seller, relay, buyer). The seller publishes a free text note,
 * a one-chunk private document, and a multi-chunk private document. The note
 * is fetched by both the buyer and the relay. The private documents move as
 * ciphertext over the mesh; their content keys are sealed to the buyer on
 * that same link. Payment is a channel whose funding output this test's
 * bitcoind confirms. Mining the commitment publishes the final balances
 * and the two channel keys. It does not publish the documents, their
 * keys, or the per-chunk price.
 *
 *   FABRIC_E2E_REGTEST=1 npm run test:e2e-documents
 */

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');

const ecc = require('../types/ecc');
const Message = require('../types/message');
const Peer = require('../types/peer');
const Channel = require('../types/channel');
const ChannelBook = require('../types/channelBook');
const Document = require('../types/document');
const Bitcoin = require('../services/bitcoin');
const { privateChunkPayment, openKeyForBuyer } = require('../types/document');
const { getFreePort } = require('./helpers/peer');
const { isolatedManagedRegtestSettings } = require('./helpers/bitcoinRegtest');

bitcoin.initEccLib(ecc);

const NET = bitcoin.networks.regtest;
const CHUNK_SATS = 1000;
const CAPACITY = 100000;
const CHANNEL_FEE = 500;

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor (predicate, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(label || 'timed out');
}

function peerSettings (extra) {
  return Object.assign({
    verbosity: 0,
    listen: false,
    upnp: false,
    peersDb: null,
    networking: true,
    peers: [],
    key: {}
  }, extra);
}

function freshKey () {
  let priv;
  do {
    priv = crypto.randomBytes(32);
  } while (!ecc.isPrivate(priv));
  return priv;
}

function p2wpkh (pubHex) {
  return bitcoin.payments.p2wpkh({
    pubkey: Buffer.from(pubHex, 'hex'),
    network: NET
  }).address;
}

function sendApp (from, link, type, object) {
  const conn = from.connections[link];
  if (!conn || !conn._writeFabric) throw new Error(`no link ${link} on sender`);
  const msg = new Message({ type: 'GenericMessage', data: { type, object } });
  msg.signWithKey(from.key);
  if (conn._writeFabric(msg.toBuffer()) === false) throw new Error(`rejected ${type}`);
}

function heldPart (peer, documentId, root, index) {
  const row = peer.pendingSealedBlobs && peer.pendingSealedBlobs[`${documentId}|${root}`];
  return row && row.parts ? row.parts.get(index) : null;
}

/**
 * Bytes a confirmed transaction must not contain. Text is matched as UTF-8.
 * Hex secrets of 16 or more characters are matched in the raw transaction.
 * @param {string} txHex
 * @param {string[]} secrets
 * @param {string} label
 */
function assertChainHides (txHex, secrets, label) {
  const raw = Buffer.from(String(txHex).trim(), 'hex');
  const hex = raw.toString('hex');
  for (const secret of secrets) {
    const text = String(secret || '');
    if (text.length >= 8 && raw.includes(Buffer.from(text, 'utf8'))) {
      throw new Error(`${label} contains "${text.slice(0, 32)}"`);
    }
    if (/^[0-9a-f]{16,}$/i.test(text) && hex.includes(text.toLowerCase())) {
      throw new Error(`${label} contains ${text.slice(0, 16)}…`);
    }
  }
  const tx = bitcoin.Transaction.fromHex(raw);
  for (const out of tx.outs) {
    assert.notStrictEqual(out.script[0], 0x6a, `${label} carries an OP_RETURN`);
  }
  return tx;
}

/**
 * Tapscript witness of a commitment spend: two 64-byte signatures, the
 * revealed script, and the control block.
 * @param {Buffer[]} items
 * @returns {{ sigs: Buffer[], script: Buffer, control: Buffer }}
 */
function commitmentWitness (items) {
  const sigs = items.filter((item) => item.length === 64);
  const control = items.find((item) => item.length >= 33 && (item[0] === 0xc0 || item[0] === 0xc1));
  const script = items.find((item) => item !== control && item.length !== 64);
  return { sigs, script, control };
}

describe('local Fabric network document exchange on its own regtest', function () {
  if (!process.env.FABRIC_E2E_REGTEST) {
    console.log('[SKIP] Set FABRIC_E2E_REGTEST=1 to run the local document network');
    return;
  }
  this.timeout(180000);

  let node;
  const peers = [];

  after(async function () {
    for (const peer of peers) {
      try {
        if (peer && typeof peer.stop === 'function') await peer.stop();
      } catch (err) {
        console.warn('[TEST:REGTEST-DOCS] peer stop:', err && err.message);
      }
    }
    peers.length = 0;
    if (node) {
      try { await node.stop(); } catch (err) {
        console.warn('[TEST:REGTEST-DOCS] bitcoin stop:', err && err.message);
      }
    }
  });

  it('publishes a note, a postcard, and an archive, and settles the private ones on this chain', async function () {
    node = new Bitcoin(await isolatedManagedRegtestSettings());
    node.on('error', (msg) => console.warn(String(msg)));
    await node.start();
    const rpc = (method, params = []) => node._makeRPCRequest(method, params);
    await node.getUnusedAddress();
    const miner = await rpc('getnewaddress', ['', 'bech32']);
    let tip = 0;
    const mine = async (n) => {
      await rpc('generatetoaddress', [n, miner]);
      tip = await rpc('getblockcount');
    };
    await mine(101);

    const sellerPort = await getFreePort();
    const seller = new Peer(peerSettings({
      listen: true,
      port: sellerPort,
      interface: '127.0.0.1',
      networking: false,
      autoFulfillDocumentRequests: true
    }));
    const relay = new Peer(peerSettings({
      peers: [`${seller.key.pubkey}@127.0.0.1:${sellerPort}`]
    }));
    const buyer = new Peer(peerSettings({
      peers: [`${seller.key.pubkey}@127.0.0.1:${sellerPort}`]
    }));
    for (const peer of [seller, relay, buyer]) peer.on('error', () => {});
    peers.push(seller, relay, buyer);

    const note = 'A free note on the local mesh.';
    const postcard = 'A private postcard, one chunk.';
    const archive = Buffer.concat([
      Buffer.from('archive-head:', 'utf8'),
      crypto.randomBytes(180)
    ]);
    const postcardDoc = Document.seal(Buffer.from(postcard, 'utf8'), {
      private: true,
      chunkBytes: 80,
      documentId: 'cards/postcard'
    });
    const archiveDoc = Document.seal(archive, {
      private: true,
      chunkBytes: 80,
      documentId: 'files/archive'
    });
    assert.strictEqual(postcardDoc.blobTotal, 1);
    assert.ok(archiveDoc.blobTotal > 1, 'archive should be more than one chunk');

    const published = [];
    const noteFiles = [];
    const leakedKeys = [];
    relay.on('documentPublish', (ev) => published.push(['relay', ev.documentId, ev.source]));
    buyer.on('documentPublish', (ev) => published.push(['buyer', ev.documentId, ev.source]));
    relay.on('file', (ev) => noteFiles.push(['relay', ev]));
    buyer.on('file', (ev) => noteFiles.push(['buyer', ev]));
    relay.on('generic', (ev) => {
      if (ev.type === 'RegtestKey') leakedKeys.push(ev);
    });

    await seller.start();
    await relay.start();
    await waitFor(() => Object.keys(seller.connections).length >= 1, 15000, 'relay did not connect');
    const relayLink = Object.keys(seller.connections)[0];
    await buyer.start();
    await waitFor(() => Object.keys(seller.connections).length >= 2, 15000, 'buyer did not connect');
    const buyerLink = Object.keys(seller.connections).find((key) => key !== relayLink);
    const sellerLink = Object.keys(buyer.connections)[0];
    assert.ok(buyerLink && sellerLink, 'buyer and seller links');

    assert.notStrictEqual(seller._publishDocument('notes/readme', note, 0), false);
    // _publishDocument returns false only on a bad id; success is undefined / implicit.
    const postcardPub = seller.publishSealedDocument(postcardDoc, { rateSats: 0, documentId: 'cards/postcard' });
    const archivePub = seller.publishSealedDocument(archiveDoc, { rateSats: 0, documentId: 'files/archive' });
    assert.strictEqual(postcardPub.ok, true, postcardPub.error);
    assert.strictEqual(archivePub.ok, true, archivePub.error);
    // Sealed listings always use random per-blob keys (the old
    // `sealedBlobPaymentMode` setting is gone). Keys stay in
    // `_sealedBlobSecrets`, not in the catalog record.
    assert.ok(postcardDoc.sealed && archiveDoc.sealed);
    assert.ok(seller._sealedBlobSecrets.has('cards/postcard'));
    assert.ok(seller._sealedBlobSecrets.has('files/archive'));
    assert.strictEqual(
      seller._state.content.documentSealedBlobs['cards/postcard'].record.blobs[0].key,
      undefined
    );

    await waitFor(() => published.some((row) => row[0] === 'relay' && row[1] === 'notes/readme' && row[2] === 'canonical'), 10000, 'relay missed the note');
    await waitFor(() => published.some((row) => row[0] === 'buyer' && row[1] === 'notes/readme' && row[2] === 'canonical'), 10000, 'buyer missed the note');

    assert.strictEqual(buyer.requestDocument('notes/readme'), true);
    assert.strictEqual(relay.requestDocument('notes/readme'), true);
    await waitFor(() => noteFiles.filter((row) => {
      const obj = row[1] && row[1].message && row[1].message.object;
      return obj && obj.name === 'notes/readme';
    }).length >= 2, 10000, `note was not delivered to both peers (${noteFiles.map((row) => {
      const obj = row[1] && row[1].message && row[1].message.object;
      return row[0] + ':' + (obj ? Object.keys(obj).join('+') + '=' + obj.name : typeof row[1]);
    }).join(', ') || 'no file events'})`);
    for (const [who, ev] of noteFiles) {
      const obj = ev.message.object;
      if (!obj || obj.name !== 'notes/readme') continue;
      assert.strictEqual(Buffer.from(obj.body, 'base64').toString('utf8'), note, who);
    }

    for (const spec of [
      { id: 'cards/postcard', doc: postcardDoc },
      { id: 'files/archive', doc: archiveDoc }
    ]) {
      for (let i = 0; i < spec.doc.blobTotal; i++) {
        assert.strictEqual(buyer.requestDocument(spec.id, null, { blobIndex: i }), true);
      }
    }
    await waitFor(() => {
      return heldPart(buyer, 'cards/postcard', postcardDoc.merkleRootHex, 0)
        && heldPart(buyer, 'files/archive', archiveDoc.merkleRootHex, archiveDoc.blobTotal - 1);
    }, 8000, 'ciphertext did not arrive');

    const confirmed = new Map();
    const outbound = { toSeller: [], toBuyer: [] };
    const buyerKey = freshKey();
    const sellerKey = freshKey();
    const buyerBook = new ChannelBook({
      localPrivateKey: buyerKey,
      network: 'regtest',
      tipHeight: () => tip,
      publish: (body) => outbound.toSeller.push(body)
    });
    const sellerBook = new ChannelBook({
      localPrivateKey: sellerKey,
      network: 'regtest',
      tipHeight: () => tip,
      confirmations: (txid) => confirmed.get(String(txid).toLowerCase()) || 0,
      payoutAddress: () => p2wpkh(sellerBook.localPubkey),
      publish: (body) => outbound.toBuyer.push(body)
    });
    buyer.on('generic', (ev) => {
      if (ev.type === 'RegtestChannel') buyerBook.ingest(ev.body.object, { sellerId: 'seller' });
    });
    seller.on('generic', (ev) => {
      if (ev.type === 'RegtestChannel') sellerBook.ingest(ev.body.object, { sellerId: 'buyer' });
    });

    const expireAfter = tip + 4000;
    const funding = Channel.buildFunding({
      network: 'regtest',
      localPubkey: buyerBook.localPubkey,
      remotePubkey: sellerBook.localPubkey,
      expireAfter,
      capacitySats: CAPACITY
    });
    assert.strictEqual(funding.internalKeyMode, 'musig2');
    const fundingTxid = await rpc('sendtoaddress', [funding.address, CAPACITY / 1e8]);
    const funded = await rpc('gettransaction', [fundingTxid]);
    const fundedTxHex = funded && funded.hex ? funded.hex : await rpc('getrawtransaction', [fundingTxid]);
    const fundedTx = bitcoin.Transaction.fromHex(String(fundedTxHex).trim());
    const want = bitcoin.address.toOutputScript(funding.address, NET);
    if (!fundedTx.outs.some((out) => Buffer.from(out.script).equals(want))) {
      const seen = fundedTx.outs.map((out) => {
        try { return bitcoin.address.fromOutputScript(Buffer.from(out.script), NET); } catch (err) { return out.script.toString('hex'); }
      }).join(',');
      throw new Error(`funding tx ${fundingTxid} pays ${seen || 'unknown'} instead of ${funding.address}`);
    }
    await mine(1);
    confirmed.set(String(fundingTxid).toLowerCase(), 1);
    buyerBook.setTip(tip);
    sellerBook.setTip(tip);

    const opened = buyerBook.open({
      remotePubkey: sellerBook.localPubkey,
      fundedTxHex,
      capacitySats: CAPACITY,
      expireAfter,
      localAddress: p2wpkh(buyerBook.localPubkey),
      remoteAddress: p2wpkh(sellerBook.localPubkey),
      feeSats: CHANNEL_FEE,
      aliases: ['seller']
    });
    if (opened.session.funding.fundingTxid) {
      confirmed.set(String(opened.session.funding.fundingTxid).toLowerCase(), 1);
    }

    const keysForBuyer = [];
    const transferRefs = [];
    buyer.on('generic', (ev) => {
      if (ev.type === 'RegtestKey') keysForBuyer.push(ev.body.object);
    });

    async function pump (done, timeoutMs) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        while (outbound.toSeller.length) sendApp(buyer, sellerLink, 'RegtestChannel', outbound.toSeller.shift());
        while (outbound.toBuyer.length) sendApp(seller, buyerLink, 'RegtestChannel', outbound.toBuyer.shift());
        if (done() && !outbound.toSeller.length && !outbound.toBuyer.length) {
          await sleep(40);
          if (done() && !outbound.toSeller.length && !outbound.toBuyer.length) return;
        }
        await sleep(20);
      }
      const buyerSession = buyerBook.sessionFor(sellerBook.localPubkey);
      const sellerSession = sellerBook.sessionFor(buyerBook.localPubkey);
      throw new Error(`channel round stalled buyer=${buyerSession && buyerSession.status} seller=${sellerSession && sellerSession.status} busy=${buyerSession && buyerSession.busy}`);
    }

    await pump(() => {
      const left = buyerBook.sessionFor(sellerBook.localPubkey);
      const right = sellerBook.sessionFor(buyerBook.localPubkey);
      return left && right && left.status === 'open' && right.status === 'open' && left.fullySigned && right.fullySigned && !left.busy && !right.busy;
    }, 15000);

    async function buyDocument (doc) {
      const id = doc.documentId;
      const pieces = [];
      for (let i = 0; i < doc.blobTotal; i++) {
        const chunk = heldPart(buyer, id, doc.merkleRootHex, i);
        assert.ok(chunk, `missing ciphertext ${id}#${i}`);
        const pay = privateChunkPayment({
          keyHex: doc.keyFor(i),
          documentId: id,
          merkleRootHex: doc.merkleRootHex,
          blobIndex: i,
          amountSats: CHUNK_SATS,
          buyerPubkey: buyer.key.pubkey,
          sellerPrivateKey: seller.key.private
        });
        assert.strictEqual(JSON.stringify(pay.sealed).includes(doc.keyFor(i)), false);
        sendApp(seller, buyerLink, 'RegtestKey', { sealed: pay.sealed, blobIndex: i });
        await waitFor(() => keysForBuyer.some((row) => row.sealed && row.sealed.ref === pay.sealed.ref), 5000, `key for ${id}#${i} did not arrive`);
        const sealed = keysForBuyer.find((row) => row.sealed && row.sealed.ref === pay.sealed.ref).sealed;
        const clear = openKeyForBuyer({
          sealed,
          buyerPrivateKey: buyer.key.private,
          ciphertext: chunk.ciphertext,
          iv: chunk.iv,
          blobHashHex: chunk.blobHashHex
        });
        assert.strictEqual(clear.ok, true, clear.error);
        pieces.push(clear.plaintext);
        const before = sellerBook.sessionFor(buyerBook.localPubkey).balances.localSats;
        transferRefs.push(pay.transfer.ref);
        buyerBook.transfer(sellerBook.localPubkey, pay.transfer.amountSats, pay.transfer.ref);
        await pump(() => {
          const right = sellerBook.sessionFor(buyerBook.localPubkey);
          const left = buyerBook.sessionFor(sellerBook.localPubkey);
          return right && left && right.balances.localSats === before + CHUNK_SATS && right.fullySigned && left.fullySigned && !right.busy && !left.busy;
        }, 10000);
      }
      return Buffer.concat(pieces);
    }

    assert.strictEqual((await buyDocument(postcardDoc)).toString('utf8'), postcard);
    assert.deepStrictEqual(await buyDocument(archiveDoc), archive);
    assert.strictEqual(leakedKeys.length, 0, 'the relay does not learn content keys');

    const sellerSession = sellerBook.sessionFor(buyerBook.localPubkey);
    const paid = CHUNK_SATS * (postcardDoc.blobTotal + archiveDoc.blobTotal);
    assert.strictEqual(sellerSession.balances.localSats, paid);

    const chainTx = await rpc('getrawtransaction', [fundingTxid, true]);
    assert.ok(chainTx.confirmations >= 1, 'funding output is on this regtest');
    const paidOutput = chainTx.vout.find((out) => out.scriptPubKey && out.scriptPubKey.address === funding.address);
    assert.ok(paidOutput, 'funding transaction pays the channel');
    assert.strictEqual(Math.round(paidOutput.value * 1e8), CAPACITY);

    const secrets = [
      'notes/readme', 'cards/postcard', 'files/archive',
      note, postcard, 'archive-head:',
      postcardDoc.merkleRootHex, archiveDoc.merkleRootHex
    ].concat(transferRefs);
    for (const doc of [postcardDoc, archiveDoc]) {
      for (let i = 0; i < doc.blobTotal; i++) {
        secrets.push(doc.keyFor(i), doc.paymentHashFor(i), doc.blob(i).blobHashHex);
        const chunk = heldPart(buyer, doc.documentId, doc.merkleRootHex, i);
        if (chunk && chunk.ciphertext) secrets.push(chunk.ciphertext.toString('hex'));
      }
    }

    const fundingRaw = assertChainHides(fundedTxHex, secrets, 'funding transaction');
    const channelOut = fundingRaw.outs.find((out) => Buffer.from(out.script).equals(want));
    assert.ok(channelOut, 'funding transaction pays the channel');
    assert.strictEqual(Number(channelOut.value), CAPACITY);
    assert.strictEqual(channelOut.script.length, 34, 'channel output is a bare 32-byte taproot program');
    assert.strictEqual(channelOut.script[0], 0x51);
    assert.strictEqual(channelOut.script[1], 0x20);

    const commitment = buyerBook.sessionFor(sellerBook.localPubkey).finalize();
    const accepted = (await rpc('testmempoolaccept', [[commitment.txHex]]))[0];
    assert.strictEqual(accepted.allowed, true, JSON.stringify(accepted));
    const spendTxid = await rpc('sendrawtransaction', [commitment.txHex]);
    await mine(1);
    const spendHex = await rpc('getrawtransaction', [spendTxid]);
    const spendTx = assertChainHides(spendHex, secrets, 'commitment transaction');
    assert.strictEqual(spendTx.getId(), commitment.txid);
    assert.strictEqual(Buffer.from(spendTx.ins[0].hash).reverse().toString('hex'), fundingTxid);

    const witness = commitmentWitness(spendTx.ins[0].witness.map((item) => Buffer.from(item)));
    assert.strictEqual(witness.sigs.length, 2, 'the spend reveals two signatures and the script');
    assert.ok(witness.script && witness.control, 'commitment witness is a script-path spend');
    const buyerX = Buffer.from(buyerBook.localPubkey.slice(2), 'hex');
    const sellerX = Buffer.from(sellerBook.localPubkey.slice(2), 'hex');
    assert.ok(witness.script.includes(buyerX) && witness.script.includes(sellerX), 'the two channel keys are the script the chain sees');
    for (const doc of [postcardDoc, archiveDoc]) {
      for (let i = 0; i < doc.blobTotal; i++) {
        const key = Buffer.from(doc.keyFor(i), 'hex');
        assert.strictEqual(witness.sigs.some((sig) => sig.subarray(0, 32).equals(key)), false);
        assert.strictEqual(witness.script.includes(key), false);
      }
    }

    const values = spendTx.outs.map((out) => Number(out.value));
    assert.ok(values.includes(paid), 'the final channel balance is the public amount');
    assert.strictEqual(values.includes(CHUNK_SATS), false, 'a single chunk price is not an output');
    assert.strictEqual(values.reduce((sum, value) => sum + value, 0) + CHANNEL_FEE, CAPACITY);
    assert.strictEqual(opened.session.channelId, sellerSession.channelId);
  });
});
