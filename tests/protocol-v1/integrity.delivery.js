'use strict';

/**
 * Strict Protocol V1 — integrity failures (body-hash / bad-sig) × delivery mode.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../../types/message');
const { wrapOnionPath, xOnlyFromKey } = require('../../functions/fabricOnion');
const {
  offlinePeer,
  signFrame,
  corruptBodyHash,
  corruptSignature,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers');

const {
  PEER_SCORE_BODY_HASH_MISMATCH_PENALTY: HASH_PENALTY,
  PEER_SCORE_INVALID_SIGNATURE_PENALTY: SIG_PENALTY
} = require('../../constants');

describe('protocol-v1 integrity × delivery', function () {
  this.timeout(30000);

  const faults = [
    { name: 'body-hash', corrupt: corruptBodyHash },
    { name: 'bad-signature', corrupt: corruptSignature }
  ];

  for (const fault of faults) {
    describe(fault.name, function () {
      it('direct: hard-punishes attributable TCP peer', function () {
        const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
        const author = new Key();
        const originName = '127.0.0.1:17500';
        const good = signFrame(author, 'P2P_CHAT_MESSAGE', `integrity-${fault.name}`);
        const { before, after } = deliver({
          peer,
          inner: good,
          mode: 'direct',
          authorKey: author,
          originName,
          otherEdges: ['127.0.0.1:17501'],
          rawWire: fault.corrupt(good)
        });

        assert.strictEqual(after.banned, true, 'direct integrity fail must ban');
        const penalty = fault.name === 'body-hash' ? HASH_PENALTY : SIG_PENALTY;
        assert.strictEqual(
          after.score,
          Math.max(0, before.score - penalty),
          `${fault.name} must derank by ${penalty}`
        );
      });

      it('foreignRelay: corrupt inner does not ban honest forwarder', function () {
        const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
        const attacker = new Key();
        const forwarder = new Key();
        const originName = '127.0.0.1:17510';
        const other = '127.0.0.1:17511';

        const goodInner = signFrame(attacker, 'P2P_CHAT_MESSAGE', `relay-inner-${fault.name}`);
        const badInnerBuf = fault.corrupt(goodInner);
        const outer = Message.fromVector(['P2P_RELAY', badInnerBuf]).signWithKey(attacker);

        const { before, after } = deliver({
          peer,
          inner: goodInner,
          mode: 'foreignRelay',
          authorKey: attacker,
          forwarderKey: forwarder,
          originName,
          otherEdges: [other],
          rawWire: outer.toBuffer()
        });

        assertLocalObserve(before, after, { allowMesh: true });
        assert.strictEqual(after.banned, false);
        assert.strictEqual(after.score, before.score);
      });

      it('peel: corrupt inner does not ban honest last hop', function () {
        const { peer, destKey } = peelReadyPeer({ peerScore: { banTtlMs: 60000 } });
        const author = new Key();
        const originName = '127.0.0.1:17520';
        const other = '127.0.0.1:17521';

        const goodInner = signFrame(author, 'P2P_CHAT_MESSAGE', `peel-inner-${fault.name}`);
        const badInner = Message.fromBuffer(fault.corrupt(goodInner));
        const outer = wrapOnionPath({
          path: [xOnlyFromKey(destKey)],
          payload: badInner,
          key: author
        });

        const { before, after } = deliver({
          peer,
          inner: goodInner,
          mode: 'peel',
          authorKey: author,
          destKey,
          originName,
          otherEdges: [other],
          rawWire: outer.toBuffer()
        });

        assertLocalObserve(before, after, { allowMesh: false });
        assert.strictEqual(after.banned, false);
        assert.strictEqual(after.score, before.score);
      });
    });
  }
});
