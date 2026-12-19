'use strict';

const assert = require('assert');
const crypto = require('crypto');
const Key = require('../types/key');
const Message = require('../types/message');
const { MAX_FRAME_BYTES } = require('../constants');
const {
  ChannelSession,
  isSessionFrame,
  readSessionFrame,
  sdpFingerprint,
  xOnlyHex
} = require('../functions/channelSession');

function fp () {
  return `sha-256:${crypto.randomBytes(32).toString('hex')}`;
}

function sdp (fingerprint) {
  const hex = fingerprint.split(':')[1].toUpperCase().match(/../g).join(':');
  return `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 ${hex}\r\na=setup:actpass\r\n`;
}

function pair () {
  const aKey = new Key({ private: crypto.randomBytes(32).toString('hex') });
  const bKey = new Key({ private: crypto.randomBytes(32).toString('hex') });
  const aFp = fp();
  const bFp = fp();
  const a = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
  const b = new ChannelSession({ key: bKey, localFingerprint: bFp, remoteFingerprint: aFp });
  return { a, b, aKey, bKey, aFp, bFp };
}

/** Run the exchange: both offers cross, then each answers. */
function run (a, b) {
  const aOffer = a.start();
  const bOffer = b.start();
  const aStep = a.receive(bOffer);
  const bStep = b.receive(aOffer);
  assert.strictEqual(aStep.error, null);
  assert.strictEqual(bStep.error, null);
  const aDone = a.receive(bStep.send[0]);
  const bDone = b.receive(aStep.send[0]);
  return { aOffer, bOffer, aOpen: aStep.send[0], bOpen: bStep.send[0], aDone, bDone };
}

describe('@fabric/core/functions/channelSession', function () {
  it('reads the DTLS fingerprint from SDP, strongest algorithm first', function () {
    const f = fp();
    assert.strictEqual(sdpFingerprint(sdp(f)), f);
    const both = `${sdp(f)}a=fingerprint:sha-512 ${'AB:'.repeat(63)}AB\r\n`;
    assert.strictEqual(sdpFingerprint(both), `sha-512:${'ab'.repeat(64)}`);
    assert.strictEqual(sdpFingerprint('v=0\r\n'), null);
  });

  it('establishes both sides with each other\'s public key', function () {
    const { a, b, aKey, bKey } = pair();
    const r = run(a, b);
    assert.ok(r.aDone.established && r.bDone.established);
    assert.strictEqual(a.remotePubkey, bKey.pubkey);
    assert.strictEqual(b.remotePubkey, aKey.pubkey);
    assert.strictEqual(a.remoteId, xOnlyHex(bKey.pubkey));
    assert.ok(isSessionFrame(r.aOffer) && isSessionFrame(r.bOpen));
    assert.strictEqual(Message.verifyFrameAuthor(r.aOffer).author, xOnlyHex(aKey.pubkey));
  });

  it('refuses a handshake relayed onto another connection', function () {
    const { a, b } = pair();
    const offer = b.start();
    // The signaling server bridges b's offer into a different connection with c.
    const c = new ChannelSession({ key: new Key({ private: crypto.randomBytes(32).toString('hex') }), localFingerprint: fp(), remoteFingerprint: fp() });
    const step = c.receive(offer);
    assert.match(step.error, /channel binding does not match/);
    assert.strictEqual(c.established, false);
    // The real counterpart still accepts it.
    assert.strictEqual(a.receive(offer).error, null);
  });

  it('refuses an open that does not answer this side\'s challenge (replay)', function () {
    const first = pair();
    const r = run(first.a, first.b);
    // Same keys and fingerprints, new session: the old open carries the old challenge.
    const a2 = new ChannelSession({ key: first.aKey, localFingerprint: first.aFp, remoteFingerprint: first.bFp });
    a2.start();
    assert.strictEqual(a2.receive(r.bOffer).error, null);
    assert.match(a2.receive(r.bOpen).error, /does not answer our challenge/);
  });

  it('refuses frames signed by a key other than the one they name, stale frames, and our own key', function () {
    const { a, b, bKey, aFp, bFp } = pair();
    const mallory = new Key({ private: crypto.randomBytes(32).toString('hex') });
    const forged = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: { challenge: 'ab'.repeat(32), maxFrameBytes: 1000, channelBinding: { kind: 'dtls', local: bFp, remote: aFp }, at: Date.now() }
    }).signWithKey(mallory).toBuffer();
    assert.match(a.receive(forged).error, /not signed by the key it names/);

    const old = new ChannelSession({ key: bKey, localFingerprint: bFp, remoteFingerprint: aFp, now: () => Date.now() - 60 * 60 * 1000 });
    const fresh = new ChannelSession({ key: new Key({ private: crypto.randomBytes(32).toString('hex') }), localFingerprint: aFp, remoteFingerprint: bFp });
    assert.match(fresh.receive(old.start()).error, /too old/);

    const self = new ChannelSession({ key: b.key, localFingerprint: aFp, remoteFingerprint: bFp });
    const twin = new ChannelSession({ key: b.key, localFingerprint: bFp, remoteFingerprint: aFp });
    assert.match(self.receive(twin.start()).error, /our own key/);
  });

  it('refuses an open before the offer, other frame types, and stops after a failure', function () {
    const { a, b } = pair();
    const r = run(new ChannelSession({ key: a.key, localFingerprint: a.localFingerprint, remoteFingerprint: a.remoteFingerprint }), b);
    const fresh = new ChannelSession({ key: a.key, localFingerprint: a.localFingerprint, remoteFingerprint: a.remoteFingerprint });
    assert.match(fresh.receive(r.bOpen).error, /before the peer's offer/);
    assert.match(fresh.receive(r.bOffer).error, /before the peer's offer/, 'a failed session stays failed');
    const ping = Message.fromVector(['GenericMessage', '{}']).signWithKey(a.key).toBuffer();
    const other = new ChannelSession({ key: a.key, localFingerprint: a.localFingerprint, remoteFingerprint: a.remoteFingerprint });
    assert.match(other.receive(ping).error, /not a session frame/);
    assert.strictEqual(readSessionFrame(Buffer.alloc(10), { localFingerprint: fp(), remoteFingerprint: fp() }).ok, false);
  });

  it('normalises fingerprints and public keys, and rejects a session that cannot be built', function () {
    assert.strictEqual(sdpFingerprint(null), null);
    assert.strictEqual(sdpFingerprint('a=fingerprint:sha-256 AA:BB\r\n'), null);
    const first = fp();
    const second = fp();
    const dup = `a=fingerprint:sha-256 ${first.slice(8).match(/../g).join(':')}\r\n` +
      `a=fingerprint:sha-256 ${second.slice(8).match(/../g).join(':')}\r\n`;
    assert.strictEqual(sdpFingerprint(dup), first);
    const sha384 = 'cd'.repeat(48);
    assert.strictEqual(
      sdpFingerprint(`a=fingerprint:sha-384 ${sha384.match(/../g).join(':')}\r\na=fingerprint:md5 ${'ab'.repeat(16).match(/../g).join(':')}\r\n`),
      `sha-384:${sha384}`
    );
    assert.strictEqual(xOnlyHex(null), null);
    assert.strictEqual(xOnlyHex('zz'), null);
    const x = 'ab'.repeat(32);
    assert.strictEqual(xOnlyHex(`  ${x.toUpperCase()}  `), x);
    assert.strictEqual(xOnlyHex(`03${x}`), x);

    const key = new Key({ private: crypto.randomBytes(32).toString('hex') });
    const local = fp();
    const remote = fp();
    assert.throws(() => new ChannelSession(), /key required/);
    assert.throws(() => new ChannelSession({ key }), /both DTLS fingerprints required/);
    assert.throws(() => new ChannelSession({ key, localFingerprint: 'sha-256:abcd', remoteFingerprint: remote }), /both DTLS fingerprints required/);
    assert.throws(() => new ChannelSession({
      key: { public: { encodeCompressed: () => '00' } },
      localFingerprint: local,
      remoteFingerprint: remote
    }), /compressed pubkey/);
    const fromBuffer = new ChannelSession({
      key: { pubkey: Buffer.from(key.pubkey, 'hex') },
      localFingerprint: local,
      remoteFingerprint: remote
    });
    assert.strictEqual(fromBuffer.pubkey, key.pubkey.toLowerCase());

    const named = new ChannelSession({
      key,
      localFingerprint: local.toUpperCase(),
      remoteFingerprint: remote,
      id: 'pilot',
      now: 0,
      maxSkewMs: NaN,
      maxFrameBytes: NaN
    });
    const parsed = Message.tryParseLegacyBody(Message.fromBuffer(named.start()));
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.value.actor.id, 'pilot');
    assert.strictEqual(parsed.value.object.maxFrameBytes, MAX_FRAME_BYTES);
    assert.strictEqual(named.remotePubkey, null);
    assert.strictEqual(named.remoteId, null);
    assert.strictEqual(named.established, false);
  });

  it('returns an error, never throws, on object-valued fields in a signed offer', function () {
    const { aKey, bKey, aFp, bFp } = pair();
    const binding = { kind: 'dtls', local: bFp, remote: aFp };
    const hostile = { toString: null };
    function offer (object, actor) {
      return Message.fromLegacyBody('P2P_SESSION_OFFER', {
        type: 'P2P_SESSION_OFFER',
        actor: Object.assign({ id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey }, actor),
        object: Object.assign({ challenge: 'ab'.repeat(32), maxFrameBytes: 1000, channelBinding: binding, at: Date.now() }, object)
      }).signWithKey(bKey).toBuffer();
    }
    const cases = [
      [offer({ at: hostile }), /too old or from the future/],
      [offer({ challenge: hostile }), /no usable challenge/],
      [offer({ channelBinding: { kind: 'dtls', local: hostile, remote: aFp } }), /malformed DTLS/],
      [offer({}, { pubkey: hostile }), /not signed by the key it names/]
    ];
    for (const [frame, error] of cases) {
      const listener = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
      let step;
      assert.doesNotThrow(() => { step = listener.receive(frame); });
      assert.match(step.error, error);
      assert.strictEqual(listener.failed, step.error);
    }
    const odd = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    const step = odd.receive(offer({ maxFrameBytes: hostile }, { id: hostile }));
    assert.strictEqual(step.error, null);
    assert.strictEqual(odd.remote.id, xOnlyHex(bKey.pubkey));
    assert.strictEqual(odd.remote.maxFrameBytes, null);
  });

  it('reports a compressed remotePubkey when the offer names an x-only key', function () {
    const { aKey, bKey, aFp, bFp } = pair();
    const binding = { kind: 'dtls', local: bFp, remote: aFp };
    const offer = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: xOnlyHex(bKey.pubkey) },
      object: { challenge: 'ab'.repeat(32), maxFrameBytes: 1000, channelBinding: binding, at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    const listener = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    assert.strictEqual(listener.receive(offer).error, null);
    assert.match(listener.remotePubkey, /^02[0-9a-f]{64}$/);
    assert.strictEqual(listener.remoteId, xOnlyHex(bKey.pubkey));
  });

  it('refuses a frame over the frame limit before checking its signature', function () {
    const { a, b } = pair();
    const capped = new ChannelSession({ key: a.key, localFingerprint: a.localFingerprint, remoteFingerprint: a.remoteFingerprint, maxFrameBytes: 200 });
    const offer = b.start();
    assert.ok(offer.length > 200);
    const original = Message.verifyFrameAuthor;
    let called = false;
    Message.verifyFrameAuthor = (...args) => { called = true; return original.apply(Message, args); };
    try {
      assert.match(capped.receive(offer).error, /exceeds the frame limit/);
    } finally {
      Message.verifyFrameAuthor = original;
    }
    assert.strictEqual(called, false);
  });

  it('refuses a bad offer, a second offer, and an open from the wrong party', function () {
    const { aKey, bKey, aFp, bFp } = pair();
    const binding = { kind: 'dtls', local: bFp, remote: aFp };
    function listener () {
      return new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    }
    function offer (object, key) {
      const signer = key || bKey;
      return Message.fromLegacyBody('P2P_SESSION_OFFER', {
        type: 'P2P_SESSION_OFFER',
        actor: { id: xOnlyHex(signer.pubkey), pubkey: signer.pubkey },
        object: Object.assign({ challenge: 'ab'.repeat(32), maxFrameBytes: 1000, channelBinding: binding, at: Date.now() }, object)
      }).signWithKey(signer).toBuffer();
    }

    assert.match(listener().receive(offer({ challenge: 'abc' })).error, /no usable challenge/);
    assert.match(listener().receive(offer({ channelBinding: { kind: 'noise', local: bFp, remote: aFp } })).error, /no DTLS channel binding/);
    assert.match(listener().receive(offer({ channelBinding: { kind: 'dtls', local: 'sha-256:abcd', remote: aFp } })).error, /malformed DTLS/);
    assert.match(listener().receive(offer({ at: Date.now() + 60 * 60 * 1000 })).error, /too old or from the future/);

    const noId = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: '', pubkey: bKey.pubkey },
      object: { challenge: 'cd'.repeat(32), channelBinding: binding, at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    const takenBy = listener();
    const taken = takenBy.receive(new Uint8Array(noId));
    assert.strictEqual(taken.error, null);
    assert.strictEqual(takenBy.remote.id, xOnlyHex(bKey.pubkey));
    assert.strictEqual(takenBy.remote.maxFrameBytes, null);
    assert.match(takenBy.receive(offer()).error, /second session offer/);

    const viaEncode = new ChannelSession({
      key: { public: { encodeCompressed: () => bKey.pubkey } },
      localFingerprint: bFp,
      remoteFingerprint: aFp
    });
    assert.strictEqual(viaEncode.pubkey, bKey.pubkey.toLowerCase());

    const fresh = listener();
    assert.strictEqual(fresh.receive(offer()).error, null);
    const mallory = new Key({ private: crypto.randomBytes(32).toString('hex') });
    const foreignOpen = Message.fromLegacyBody('P2P_SESSION_OPEN', {
      type: 'P2P_SESSION_OPEN',
      actor: { id: xOnlyHex(mallory.pubkey), pubkey: mallory.pubkey },
      object: {
        initiator: aKey.pubkey,
        counterparty: mallory.pubkey,
        solution: fresh.challenge,
        channelBinding: { kind: 'dtls', local: bFp, remote: aFp },
        at: Date.now()
      }
    }).signWithKey(mallory).toBuffer();
    assert.match(fresh.receive(foreignOpen).error, /another key than the offer/);

    const again = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    assert.strictEqual(again.receive(offer()).error, null);
    const wrongInitiator = Message.fromLegacyBody('P2P_SESSION_OPEN', {
      type: 'P2P_SESSION_OPEN',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: {
        initiator: mallory.pubkey,
        counterparty: bKey.pubkey,
        solution: again.challenge,
        channelBinding: { kind: 'dtls', local: bFp, remote: aFp },
        at: Date.now()
      }
    }).signWithKey(bKey).toBuffer();
    assert.match(again.receive(wrongInitiator).error, /another initiator/);

    const done = pair();
    const exchanged = run(done.a, done.b);
    assert.match(done.a.receive(exchanged.bOpen).error, /second session open/);
    assert.strictEqual(isSessionFrame(null), false);
    assert.strictEqual(isSessionFrame(1), false);
    assert.strictEqual(isSessionFrame(Buffer.alloc(80)), false);
    assert.strictEqual(readSessionFrame(new Uint8Array(exchanged.aOffer), {
      localFingerprint: done.b.localFingerprint,
      remoteFingerprint: done.a.localFingerprint
    }).ok, true);
  });

  it('covers empty fields, a custom frame cap, and a pubkey that is not hex', function () {
    const { aKey, bKey, aFp, bFp } = pair();
    const binding = { kind: 'dtls', local: bFp, remote: aFp };
    const expect = { localFingerprint: aFp, remoteFingerprint: bFp };
    const noActor = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      object: { challenge: 'ab'.repeat(32), at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    assert.match(readSessionFrame(noActor, expect).error, /no actor or object/);
    assert.match(readSessionFrame(null, expect).error, /shorter than an AMP header/);

    const noPubkey = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: 'x' },
      object: { challenge: 'ab'.repeat(32), channelBinding: binding, at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    assert.match(readSessionFrame(noPubkey, expect).error, /not signed by the key it names/);

    assert.throws(() => new ChannelSession({
      key: { public: { encodeCompressed: () => 1 } },
      localFingerprint: aFp,
      remoteFingerprint: bFp
    }), /compressed pubkey/);

    const capped = new ChannelSession({
      key: aKey,
      localFingerprint: aFp,
      remoteFingerprint: bFp,
      maxSkewMs: 1000,
      maxFrameBytes: 4096
    });
    const cappedBody = Message.tryParseLegacyBody(Message.fromBuffer(capped.start()));
    assert.strictEqual(cappedBody.value.object.maxFrameBytes, 4096);
    const stale = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: { challenge: 'ab'.repeat(32), channelBinding: binding, at: Date.now() - 5000 }
    }).signWithKey(bKey).toBuffer();
    assert.match(capped.receive(stale).error, /too old/);

    const noChallenge = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: { channelBinding: binding, at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    const openSide = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    assert.match(openSide.receive(noChallenge).error, /no usable challenge/);

    const offered = new ChannelSession({ key: aKey, localFingerprint: aFp, remoteFingerprint: bFp });
    const peerOffer = Message.fromLegacyBody('P2P_SESSION_OFFER', {
      type: 'P2P_SESSION_OFFER',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: { challenge: 'ef'.repeat(32), channelBinding: binding, at: Date.now() }
    }).signWithKey(bKey).toBuffer();
    assert.strictEqual(offered.receive(peerOffer).error, null);
    const noSolution = Message.fromLegacyBody('P2P_SESSION_OPEN', {
      type: 'P2P_SESSION_OPEN',
      actor: { id: xOnlyHex(bKey.pubkey), pubkey: bKey.pubkey },
      object: {
        initiator: aKey.pubkey,
        counterparty: bKey.pubkey,
        channelBinding: binding,
        at: Date.now()
      }
    }).signWithKey(bKey).toBuffer();
    assert.match(offered.receive(noSolution).error, /does not answer our challenge/);

    const junk = new Message({ type: 'P2P_SESSION_OFFER', data: Buffer.from('not-a-field-body') });
    const junkFrame = junk.signWithKey(bKey).toBuffer();
    assert.match(readSessionFrame(junkFrame, { localFingerprint: aFp, remoteFingerprint: bFp }).error, /unreadable session body/);
  });
});
