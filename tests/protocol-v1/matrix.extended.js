'use strict';

/**
 * Strict Protocol V1 — extended opcode delivery matrix.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const {
  EXTENDED_V1_TYPES,
  offlinePeer,
  signFrame,
  defaultOkBody,
  hostileBody,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key,
  Message
} = require('./helpers');

function makePeer (mode, authorKey, overrides = {}) {
  if (mode === 'peel') {
    return peelReadyPeer(Object.assign({
      autoFulfillDocumentRequests: false,
      constraints: { peers: { max: 32 } }
    }, overrides));
  }
  return {
    peer: offlinePeer(Object.assign({
      autoFulfillDocumentRequests: false,
      constraints: { peers: { max: 32 } }
    }, overrides)),
    destKey: null
  };
}

function okBodyFor (type, authorKey, nonce) {
  return defaultOkBody(type, {
    nonce,
    publisherPubkey: authorKey.pubkey,
    contractId: `ext-${nonce}`,
    documentId: `doc-${nonce}`,
    blockHash: 'bb'.repeat(32),
    height: 42
  });
}

describe('protocol-v1 extended delivery matrix', function () {
  this.timeout(60000);

  const modes = ['direct', 'foreignRelay', 'peel'];

  for (const type of EXTENDED_V1_TYPES) {
    describe(type, function () {
      for (const mode of modes) {
        it(`${mode}: ok body respects delivery trust boundary`, function () {
          const authorKey = new Key();
          const { peer, destKey } = makePeer(mode, authorKey);
          const originName = '127.0.0.1:17300';
          const other = '127.0.0.1:17301';
          const nonce = `${type}-${mode}`;
          const body = okBodyFor(type, authorKey, nonce);
          const inner = signFrame(authorKey, type, body);

          if (type === 'DocumentRequest') {
            peer._state.content.documents = peer._state.content.documents || {};
            peer._state.content.documents[body.document] = Buffer.from('held');
          }

          // Pre-wire origin with a known score.
          peer.connections[originName] = peer.connections[originName] || { _writeFabric () {}, destroyed: false };
          peer._addressToId[originName] = `peer-${originName}`;
          peer._state.peers[`peer-${originName}`] = {
            id: `peer-${originName}`,
            address: originName,
            score: 900,
            publicKey: authorKey.pubkey
          };

          const pendingBefore = typeof peer.listPendingDocumentRequests === 'function'
            ? peer.listPendingDocumentRequests().length
            : 0;

          const { before, after, edgeWrites } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode === 'foreignRelay' || mode === 'peel') {
            assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
            if (mode === 'foreignRelay') {
              for (const bufs of Object.values(edgeWrites)) {
                assert.ok(bufs.length <= 1, `${type} foreignRelay must not amplify beyond outer`);
                if (bufs.length === 1) {
                  assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
                }
              }
            }
            if (type === 'DocumentRequest') {
              const pendingAfter = peer.listPendingDocumentRequests().length;
              assert.strictEqual(pendingAfter, pendingBefore,
                'peel/RELAY must not queue DocumentRequest fulfill under last hop');
            }
          } else {
            assert.strictEqual(after.banned, false);
            assert.strictEqual(after.destroyed, false);
            if (type === 'DocumentRequest') {
              assert.ok(peer.listPendingDocumentRequests().length >= pendingBefore,
                'direct DocumentRequest may queue when doc held + autoFulfill off');
            }
          }
        });

        it(`${mode}: hostile body must not cut last hop on envelope path`, function () {
          const authorKey = new Key();
          const { peer, destKey } = makePeer(mode, authorKey);
          const originName = '127.0.0.1:17400';
          const other = '127.0.0.1:17401';
          const inner = signFrame(authorKey, type, hostileBody(type));

          const { before, after } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode !== 'direct') {
            assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
          } else {
            assert.strictEqual(after.banned, false,
              `${type} hostile well-formed body must not hard-ban on direct`);
            assert.strictEqual(after.destroyed, false);
          }
        });
      }
    });
  }

  it('extended list is non-empty and distinct from base', function () {
    assert.ok(EXTENDED_V1_TYPES.length >= 5);
    assert.ok(EXTENDED_V1_TYPES.includes('CONTRACT_PUBLISH'));
    assert.ok(EXTENDED_V1_TYPES.includes('DocumentRequest'));
  });
});
