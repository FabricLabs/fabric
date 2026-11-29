'use strict';

const assert = require('assert');
const { describe, it } = require('mocha');
const {
  deliver,
  peelReadyPeer,
  signFrame,
  assertLocalObserve,
  Key
} = require('./helpers');

describe('protocol-v1 P2P_MUSIG_* delivery', function () {
  it('peel and foreignRelay START do not create a session', function () {
    const { peer, destKey } = peelReadyPeer();
    const author = new Key();
    const body = {
      sessionId: Buffer.alloc(32, 1).toString('hex'),
      msg: Buffer.from('v1-musig').toString('hex'),
      pubkeys: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(destKey.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(author.pubkey, 'hex')
      ]).toString('hex'),
      purpose: 'v1'
    };
    const inner = signFrame(author, 'P2P_MUSIG_START', body);
    for (const mode of ['peel', 'foreignRelay']) {
      const beforeSize = peer._musigSessions.size;
      const result = deliver({
        peer,
        inner,
        mode,
        authorKey: author,
        destKey,
        originName: `127.0.0.1:${mode === 'peel' ? 18001 : 18002}`
      });
      assert.strictEqual(peer._musigSessions.size, beforeSize, `${mode} must not open a session`);
      assertLocalObserve(result.before, result.after, {
        allowMesh: mode === 'foreignRelay'
      });
    }
  });
});
