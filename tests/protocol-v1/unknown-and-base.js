'use strict';

/**
 * Strict Protocol V1 — unknown opcodes + attacker-chosen P2P_BASE_MESSAGE types.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../../types/message');
const {
  UNKNOWN_OPCODE,
  offlinePeer,
  wireConn,
  signFrame,
  signUnknownOpcode,
  deliver,
  snapshotSideEffects,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers');

describe('protocol-v1 unknown + BASE_MESSAGE policy', function () {
  it('unregistered opcode decodes as UNKNOWN_MESSAGE (not P2P_BASE_MESSAGE)', function () {
    const key = new Key();
    const msg = signUnknownOpcode(key, UNKNOWN_OPCODE, { x: 1 });
    const restored = Message.fromBuffer(msg.toBuffer());
    assert.strictEqual(restored.type, 'UNKNOWN_MESSAGE');
    assert.strictEqual(restored.wireType, 'UNKNOWN_MESSAGE');
    assert.notStrictEqual(restored.type, 'P2P_BASE_MESSAGE');
    assert.strictEqual(msg.toBuffer().readUInt32BE(72), UNKNOWN_OPCODE);
  });

  it('UNKNOWN_MESSAGE direct: no mesh relay, no score change, no candidates', function () {
    const peer = offlinePeer({ constraints: { peers: { max: 32 } } });
    const author = new Key();
    const origin = '127.0.0.1:18000';
    const other = '127.0.0.1:18001';
    const otherWrites = [];
    peer.connections[origin] = wireConn([]);
    peer.connections[other] = wireConn(otherWrites);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer.peers[other] = { publicKey: new Key().pubkey };
    peer._addressToId[origin] = 'unk-peer';
    peer._state.peers = {
      'unk-peer': { id: 'unk-peer', address: origin, score: 200, publicKey: author.pubkey }
    };

    const before = snapshotSideEffects(peer, origin, { [other]: otherWrites });
    const wire = signUnknownOpcode(author, UNKNOWN_OPCODE, {
      type: 'INVENTORY_REQUEST',
      object: { offerBtc: true }
    }).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);
    const after = snapshotSideEffects(peer, origin, { [other]: otherWrites });

    assert.strictEqual(after.score, 200);
    assert.strictEqual(after.banned, false);
    assert.strictEqual(after.candidates, before.candidates);
    assert.strictEqual(otherWrites.length, 0, 'UNKNOWN_MESSAGE must not mesh-relay');
  });

  for (const mode of ['foreignRelay', 'peel']) {
    it(`UNKNOWN_MESSAGE ${mode}: local-observe only`, function () {
      const author = new Key();
      let peer;
      let destKey = null;
      if (mode === 'peel') {
        ({ peer, destKey } = peelReadyPeer());
      } else {
        peer = offlinePeer({ constraints: { peers: { max: 32 } } });
      }
      const inner = signUnknownOpcode(author);
      const originName = '127.0.0.1:18010';
      const other = '127.0.0.1:18011';
      const { before, after, edgeWrites } = deliver({
        peer,
        inner,
        mode,
        authorKey: author,
        destKey,
        originName,
        otherEdges: [other]
      });
      assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
      if (mode === 'foreignRelay') {
        for (const bufs of Object.values(edgeWrites)) {
          assert.ok(bufs.length <= 1, 'UNKNOWN foreignRelay must not amplify beyond outer');
          if (bufs.length === 1) {
            assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
          }
        }
      }
    });
  }

  it('P2P_BASE_MESSAGE with attacker JSON type does not escalate to first-class mesh', function () {
    const peer = offlinePeer({
      constraints: { peers: { max: 32 } },
      peering: { maxCandidates: 8 },
      serveLocalDocumentInventory: false,
      relayInventoryRequest: true
    });
    const author = new Key();
    const origin = '127.0.0.1:18100';
    const other = '127.0.0.1:18101';
    const otherWrites = [];
    peer.connections[origin] = wireConn([]);
    peer.connections[other] = wireConn(otherWrites);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer.peers[other] = { publicKey: new Key().pubkey };

    const beforeCand = peer.candidates.length;
    // Attacker claims a peering offer via generic carrier — must not enqueue as offer.
    const body = {
      type: 'P2P_PEERING_OFFER',
      object: { transport: 'fabric', host: '203.0.113.99', port: 9999, peeringHop: 5 }
    };
    const wire = signFrame(author, 'P2P_BASE_MESSAGE', body).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);

    assert.strictEqual(peer.candidates.length, beforeCand,
      'BASE_MESSAGE must not enqueue peering candidates');
    assert.ok(!peer._candidateKeys.has('203.0.113.99:9999'));
  });

  it('P2P_BASE_MESSAGE escalate types remain observe/generic (no hard ban)', function () {
    const peer = offlinePeer({
      serveLocalDocumentInventory: true,
      relayInventoryRequest: true
    });
    const author = new Key();
    const origin = '127.0.0.1:18110';
    peer.connections[origin] = wireConn([]);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer._addressToId[origin] = 'base-peer';
    peer._state.peers = {
      'base-peer': { id: 'base-peer', address: origin, score: 150, publicKey: author.pubkey }
    };

    const wire = signFrame(author, 'P2P_BASE_MESSAGE', {
      type: 'CONTRACT_MESSAGE',
      object: { op: 'withdraw', amount: 1e9 }
    }).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);

    assert.strictEqual(peer._isPeerBanned(origin), false);
    assert.strictEqual(peer._state.peers['base-peer'].score, 150);
  });
});
