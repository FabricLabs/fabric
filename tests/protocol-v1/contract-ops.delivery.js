'use strict';

/**
 * Strict Protocol V1 — CONTRACT_MESSAGE forbidden ops × delivery trust boundary.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../../types/message');
const { PEER_SCORE_CONTRACT_OPS_FORBIDDEN_PENALTY } = require('../../constants');
const {
  offlinePeer,
  signFrame,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers');

function seedContractNamespace (peer, contractId, ownerKey) {
  const ownerPub = String(ownerKey.pubkey).toLowerCase();
  peer._state.content.contracts = peer._state.content.contracts || {};
  peer._state.content.contracts[contractId] = { value: 1 };
  peer._mergeContractPatchAllowList(contractId, {
    parties: [ownerPub]
  }, ownerPub);
}

function forbiddenOpsBody (contractId) {
  return {
    contract: contractId,
    ops: [{ op: 'replace', path: '/value', value: 99 }]
  };
}

describe('protocol-v1 CONTRACT_MESSAGE forbidden ops', function () {
  this.timeout(30000);

  it('direct: hard-punishes attributable TCP peer and does not apply ops', function () {
    const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-direct';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17700';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { after } = deliver({
      peer,
      inner,
      mode: 'direct',
      authorKey: attacker,
      originName,
      otherEdges: ['127.0.0.1:17701']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assert.strictEqual(after.banned, true);
    assert.ok(after.destroyed || after.banned);
    const reg = peer._state.peers[peer._addressToId[originName]];
    assert.ok(reg.score <= 200 - PEER_SCORE_CONTRACT_OPS_FORBIDDEN_PENALTY);
  });

  it('foreignRelay: does not ban honest forwarder or apply ops', function () {
    const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-relay';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17710';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { before, after, edgeWrites } = deliver({
      peer,
      inner,
      mode: 'foreignRelay',
      authorKey: attacker,
      originName,
      otherEdges: ['127.0.0.1:17711']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assertLocalObserve(before, after, { allowMesh: true });
    for (const bufs of Object.values(edgeWrites)) {
      if (bufs.length === 1) {
        assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
      }
    }
  });

  it('peel: does not ban honest last hop or apply ops', function () {
    const { peer, destKey } = peelReadyPeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-peel';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17720';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { before, after } = deliver({
      peer,
      inner,
      mode: 'peel',
      authorKey: attacker,
      destKey,
      originName,
      otherEdges: ['127.0.0.1:17721']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assertLocalObserve(before, after, { allowMesh: false });
  });

  it('authorized party may patch on direct without ban', function () {
    const peer = offlinePeer();
    const owner = new Key();
    const contractId = 'v1-ops-ok';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17730';
    const inner = signFrame(owner, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { after } = deliver({
      peer,
      inner,
      mode: 'direct',
      authorKey: owner,
      originName,
      otherEdges: ['127.0.0.1:17731']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 99);
    assert.strictEqual(emits, 1);
    assert.strictEqual(after.banned, false);
    assert.strictEqual(after.destroyed, false);
  });
});
