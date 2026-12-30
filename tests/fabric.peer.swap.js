'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { schnorr } = require('@noble/curves/secp256k1.js');
const Message = require('../types/message');
const Peer = require('../types/peer');
const Key = require('../types/key');
const bodies = require('../types/swap/bodies');
const { offlinePeerSettings } = require('./helpers/peer');

const secret = crypto.randomBytes(32);
const author = Buffer.from(schnorr.getPublicKey(secret));
const market = Buffer.alloc(32, 7);
const authorKey = new Key({ private: secret.toString('hex') });

function ad (marketId = market) {
  return bodies.SwapAd.sign({
    marketId,
    author,
    network: 'regtest',
    createdAt: 1n,
    expiresAt: 100n,
    nonce: crypto.randomBytes(32),
    entries: [{ slot: 0, asset: 'btc', side: 'ask', premiumPpm: 0, feeSats: 0n, minSats: 100000n, maxSats: 200000n, prepaySats: 0n, refundLockBlocks: 144 }]
  }, secret);
}

/** A swap frame, AMP-signed by `signer` (default: the body's author, as a peer sends it). */
function frame (fields, name = 'SwapAd', signer = authorKey) {
  const m = Message.fromFields(name, fields);
  m.signWithKey(signer);
  return m.toBuffer();
}

function harness (settings = {}) {
  const peer = new Peer(Object.assign(offlinePeerSettings(), settings));
  const seen = [];
  const relayed = [];
  peer.on('swap:message', (e) => seen.push(e));
  peer.relayFrom = (origin, message) => relayed.push(message.type);
  return { peer, seen, relayed };
}

describe('Peer swap bodies (opt-in gossip)', function () {
  it('accepts nothing public until the market is subscribed', function () {
    const { peer, seen } = harness();
    peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 0);
    peer.subscribeMarket(market);
    peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].name, 'SwapAd');
    assert.ok(seen[0].signer.equals(author));
  });

  it('ignores a subscribed market other than the ad\'s and drops it silently', function () {
    const { peer, seen } = harness();
    peer.subscribeMarket(Buffer.alloc(32, 9));
    peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 0);
  });

  it('does not relay unless relay is on and the market is subscribed', function () {
    const off = harness();
    off.peer.subscribeMarket(market);
    off.peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.deepStrictEqual(off.relayed, []);
    const on = harness({ swap: { relay: true } });
    on.peer.subscribeMarket(market);
    on.peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.deepStrictEqual(on.relayed, ['SWAP_AD']);
    on.peer.unsubscribeMarket(market);
    on.peer._handleFabricMessage(frame(ad()), { name: 'a:1' }, null);
    assert.strictEqual(on.relayed.length, 1);
  });

  it('delivers a direct body without a subscription and never relays it', function () {
    const { peer, seen, relayed } = harness({ swap: { relay: true } });
    const key = crypto.randomBytes(32);
    const cancel = bodies.SwapCancel.sign({ swapId: key, author, reason: 'declined', createdAt: 3n }, secret);
    peer._handleFabricMessage(frame(cancel, 'SwapCancel'), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].name, 'SwapCancel');
    assert.deepStrictEqual(relayed, []);
  });

  it('applies the swap relay policy to bodies inside a P2P_RELAY envelope', function () {
    const envelope = (inner) => Message.fromVector(['P2P_RELAY', inner]).signWithKey(new Key()).toBuffer();
    const cancel = bodies.SwapCancel.sign({ swapId: crypto.randomBytes(32), author, reason: 'declined', createdAt: 3n }, secret);

    const directed = harness({ swap: { relay: true } });
    directed.peer.subscribeMarket(market);
    directed.peer._handleFabricMessage(envelope(frame(cancel, 'SwapCancel')), { name: 'a:1' }, null);
    assert.deepStrictEqual(directed.relayed, []);

    const off = harness();
    off.peer.subscribeMarket(market);
    off.peer._handleFabricMessage(envelope(frame(ad())), { name: 'a:1' }, null);
    assert.deepStrictEqual(off.relayed, []);

    const unsubscribed = harness({ swap: { relay: true } });
    unsubscribed.peer._handleFabricMessage(envelope(frame(ad())), { name: 'a:1' }, null);
    assert.deepStrictEqual(unsubscribed.relayed, []);

    const on = harness({ swap: { relay: true } });
    on.peer.subscribeMarket(market);
    on.peer._handleFabricMessage(envelope(frame(ad())), { name: 'a:1' }, null);
    assert.deepStrictEqual(on.relayed, ['P2P_RELAY']);
  });

  it('exempts public swap bodies, and only those, from connection-key pinning', function () {
    const { isRelayAsIsWireType } = require('../types/network');
    assert.strictEqual(isRelayAsIsWireType('SWAP_AD'), true);
    assert.strictEqual(isRelayAsIsWireType('SWAP_ADVISORY'), true);
    for (const t of ['SWAP_REQUEST', 'SWAP_AGREEMENT', 'SWAP_FUNDED', 'SWAP_CANCEL', 'SWAP_COOP']) {
      assert.strictEqual(isRelayAsIsWireType(t), false, t);
    }
  });

  it('drops a directed body whose author is not the sending peer', function () {
    const { peer, seen } = harness();
    const warnings = [];
    peer.on('warning', (w) => warnings.push(w));
    const cancel = bodies.SwapCancel.sign({ swapId: crypto.randomBytes(32), author, reason: 'declined', createdAt: 3n }, secret);
    peer._handleFabricMessage(frame(cancel, 'SwapCancel', new Key()), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 0);
    assert.ok(warnings.some((w) => /body author is not the sending peer/.test(w)));
    peer._handleFabricMessage(frame(cancel, 'SwapCancel'), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 1);
  });

  it('drops a directed body that arrives inside another peer\'s envelope', function () {
    const envelope = (inner) => Message.fromVector(['P2P_RELAY', inner]).signWithKey(new Key()).toBuffer();
    const { peer, seen } = harness();
    const warnings = [];
    peer.on('warning', (w) => warnings.push(w));
    peer.subscribeMarket(market);
    const cancel = bodies.SwapCancel.sign({ swapId: crypto.randomBytes(32), author, reason: 'declined', createdAt: 3n }, secret);
    peer._handleFabricMessage(envelope(frame(cancel, 'SwapCancel')), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 0);
    assert.ok(warnings.some((w) => /not delivered by its author/.test(w)));
    // A public ad in the same kind of envelope is still accepted.
    peer._handleFabricMessage(envelope(frame(ad())), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 1);
  });

  it('still accepts a public ad forwarded by a peer that is not its author', function () {
    const { peer, seen } = harness();
    peer.subscribeMarket(market);
    peer._handleFabricMessage(frame(ad(), 'SwapAd', new Key()), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 1);
  });

  it('drops a badly signed or malformed body', function () {
    const { peer, seen } = harness();
    peer.subscribeMarket(market);
    const bad = Object.assign({}, ad(), { createdAt: 2n });
    const warnings = [];
    peer.on('warning', (w) => warnings.push(w));
    peer._handleFabricMessage(frame(bad), { name: 'a:1' }, null);
    const body = Message.fromFields('SwapAd', ad()).bodyBuffer;
    const trailing = new Message({ type: 'SWAP_AD', data: Buffer.concat([body, Buffer.from([0])]) });
    trailing.signWithKey(new Key());
    peer._handleFabricMessage(trailing.toBuffer(), { name: 'a:1' }, null);
    assert.strictEqual(seen.length, 0);
    assert.strictEqual(warnings.length, 2);
  });

  it('sends direct to one connection only', function () {
    const { peer } = harness();
    const written = [];
    peer.connections = { a: { _writeFabric: (b) => written.push(['a', b.length]) }, b: { _writeFabric: (b) => written.push(['b', b.length]) } };
    const m = Message.fromFields('SwapAd', ad());
    assert.strictEqual(peer.sendDirect('b', m), true);
    assert.strictEqual(peer.sendDirect('zzz', m), false);
    assert.deepStrictEqual(written.map((w) => w[0]), ['b']);
  });
});
