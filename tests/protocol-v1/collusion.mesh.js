'use strict';

/**
 * Strict Protocol V1 — multi-peer collusion: amplify budgets, forwarder non-ban, candidate Sybil FIFO.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../../types/message');
const {
  offlinePeer,
  wireConn,
  signFrame,
  defaultOkBody,
  Key
} = require('./helpers');

describe('protocol-v1 collusion mesh', function () {
  it('independent origins cannot share gossip budgets to amplify past per-origin cap', function () {
    const peer = offlinePeer({
      gossip: { maxRelaysPerOriginPerMinute: 2 },
      constraints: { peers: { max: 32 } }
    });
    const sink = '127.0.0.1:19099';
    const sinkWrites = [];
    peer.connections[sink] = wireConn(sinkWrites);

    const origins = [];
    for (let i = 0; i < 3; i++) {
      const author = new Key();
      const name = `127.0.0.1:${19100 + i}`;
      peer.connections[name] = wireConn([]);
      peer.peers[name] = { publicKey: author.pubkey };
      origins.push({ name, author });
    }

    for (const { name, author } of origins) {
      for (let n = 0; n < 4; n++) {
        const body = defaultOkBody('P2P_PEER_GOSSIP', { nonce: `${name}-${n}` });
        const wire = signFrame(author, 'P2P_PEER_GOSSIP', body).toBuffer();
        peer._handleFabricMessage(wire, { name }, null);
      }
    }

    // 3 origins × 2 budget = 6 relays max to sink
    assert.ok(sinkWrites.length <= 6, `expected ≤6 gossip relays, got ${sinkWrites.length}`);
    assert.ok(sinkWrites.length >= 3, 'each origin should relay at least once');
  });

  it('foreign-signed RELAY with bad nested inner does not ban honest forwarder', function () {
    const peer = offlinePeer({
      peerScore: { maxRelayNestDepth: 1, banTtlMs: 60000 }
    });
    const attacker = new Key();
    const forwarder = new Key();
    const a = '127.0.0.1:19200';
    let destroyed = false;
    peer.connections[a] = {
      _writeFabric () {},
      destroy () { destroyed = true; }
    };
    peer.connections['127.0.0.1:19201'] = wireConn([]);
    peer._addressToId[a] = 'honest-fwd';
    peer._state.peers = {
      'honest-fwd': { id: 'honest-fwd', address: a, score: 220, publicKey: forwarder.pubkey }
    };
    peer.peers[a] = { publicKey: forwarder.pubkey };

    const leaf = signFrame(attacker, 'P2P_PING', { nest: true });
    const mid = Message.fromVector(['P2P_RELAY', leaf.toBuffer()]).signWithKey(attacker);
    const outer = Message.fromVector(['P2P_RELAY', mid.toBuffer()]).signWithKey(attacker);
    peer._handleFabricMessage(outer.toBuffer(), { name: a }, null);

    assert.strictEqual(destroyed, false);
    assert.strictEqual(peer._isPeerBanned(a), false);
    assert.strictEqual(peer._state.peers['honest-fwd'].score, 220);
  });

  it('candidate Sybil flood is FIFO-capped across announce + peering offer', function () {
    const peer = offlinePeer({
      peering: { maxCandidates: 3 },
      constraints: { peers: { max: 32 } }
    });

    for (let i = 0; i < 5; i++) {
      const author = new Key();
      const origin = `127.0.0.1:${19300 + i}`;
      peer.connections[origin] = wireConn([]);
      peer.peers[origin] = { publicKey: author.pubkey };
      const type = (i % 2 === 0) ? 'P2P_PEERING_OFFER' : 'P2P_PEER_ANNOUNCE';
      const body = type === 'P2P_PEERING_OFFER'
        ? { transport: 'fabric', host: `198.51.100.${i + 1}`, port: 7777, peeringHop: 5 }
        : { host: `198.51.100.${i + 1}`, port: 7777 };
      peer._handleFabricMessage(
        signFrame(author, type, body).toBuffer(),
        { name: origin },
        null
      );
    }

    assert.strictEqual(peer.candidates.length, 3);
    const hosts = peer.candidates.map((c) => c.host).sort();
    // Newest three of 198.51.100.1..5 → .3 .4 .5
    assert.deepStrictEqual(hosts, ['198.51.100.3', '198.51.100.4', '198.51.100.5']);
  });

  it('five-origin chat storm stays within per-origin relay budgets', function () {
    const peer = offlinePeer({
      chat: { maxRelaysPerOriginPerMinute: 2 },
      constraints: { peers: { max: 64 } }
    });
    const sink = '127.0.0.1:19499';
    const sinkWrites = [];
    peer.connections[sink] = wireConn(sinkWrites);

    let chats = 0;
    peer.on('chat', () => { chats++; });

    for (let i = 0; i < 5; i++) {
      const author = new Key();
      const name = `127.0.0.1:${19400 + i}`;
      peer.connections[name] = wireConn([]);
      peer.peers[name] = { publicKey: author.pubkey };
      for (let n = 0; n < 4; n++) {
        peer._handleFabricMessage(
          signFrame(author, 'P2P_CHAT_MESSAGE', `storm-${i}-${n}`).toBuffer(),
          { name },
          null
        );
      }
    }

    assert.strictEqual(chats, 20, 'all chats emit locally');
    assert.ok(sinkWrites.length <= 10, `expected ≤10 chat relays (5×2), got ${sinkWrites.length}`);
  });
});
