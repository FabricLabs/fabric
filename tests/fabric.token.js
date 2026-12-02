'use strict';

const assert = require('assert');

const fixtures = require('../fixtures');
const config = require('../settings/test');

const Key = require('../types/key');
const Token = require('../types/token');

describe('@fabric/core/types/token', function () {
  describe('Token', function () {
    it('should expose a constructor', function () {
      assert.equal(Token instanceof Function, true);
    });

    it('can instantiate', async function () {
      const token = new Token();
      assert.ok(token);
    });

    it('can follow common form', async function () {
      const token = new Token({
        capability: 'OP_IDENTITY',
        issuer: null,
        subject: 1
      });

      assert.ok(token);
    });

    it('can create a capability token', async function () {
      const issuer = new Key();
      const subject = new Key();
      const token = new Token({
        capability: 'OP_IDENTITY',
        issuer: issuer,
        subject: subject
      });

      assert.ok(token);
    });

    it('can be added to another', async function () {
      const token = new Token();
      const other = new Token();

      const combined = token.add(other);

      assert.ok(combined);
    });

    it('sign/verify round-trips a tagged Schnorr signature over the capability', function () {
      const issuer = new Key();
      const token = new Token({
        capability: 'OP_CUSTOM',
        issuer,
        subject: 'x'
      });
      token.sign();
      assert.ok(Buffer.isBuffer(token.signature));
      assert.strictEqual(token.verify(), true);
    });

    it('can create and verify a signed token', async function () {
      const issuer = new Key();
      const token = new Token({
        capability: 'OP_IDENTITY',
        issuer,
        subject: 'admin'
      });
      const signed = token.toSignedString();
      assert.ok(signed);
      assert.ok(signed.includes('.'));
      const payload = Token.verifySigned(signed, issuer);
      assert.ok(payload);
      assert.strictEqual(payload.cap, 'OP_IDENTITY');
      assert.strictEqual(payload.sub, 'admin');
      assert.ok(payload.iat);
      assert.ok(payload.exp > payload.iat);
      assert.strictEqual(Token.verifySigned(signed, new Key()), null);
    });

    it('explicit ctx: null suppresses settings.ctx on signed payload', function () {
      const issuer = new Key();
      const token = new Token({
        capability: 'OP_CONTRACT_READ',
        issuer,
        subject: 'sub',
        ctx: { contractId: 'aa'.repeat(32) }
      });
      const withCtx = Token.verifySigned(token.toSignedString(), issuer);
      assert.ok(withCtx.ctx);
      assert.strictEqual(withCtx.ctx.contractId, 'aa'.repeat(32));
      const without = Token.verifySigned(token.toSignedString({ ctx: null }), issuer);
      assert.ok(without);
      assert.strictEqual(without.ctx, undefined);
    });

    it('base64Url helpers round-trip string and buffer', function () {
      const raw = '{"a":1}';
      const enc = Token.base64UrlEncode(raw);
      assert.strictEqual(Token.base64UrlDecode(enc), raw);
      const buf = Buffer.from('deadbeef', 'hex');
      const encB = Token.base64UrlEncodeBuffer(buf);
      assert.ok(encB.includes('-') || encB.length > 0);
      assert.deepStrictEqual(Token.base64UrlDecodeToBuffer(encB), buf);
    });

    it('base64UrlEncode replaces every + and /', function () {
      // UTF-8 is encoded first, so the fixture must be chosen for its base64
      // output: '++++////' becomes 'KysrKy8vLy8=' and substitutes nothing.
      const raw = '௿௿';
      const enc = Token.base64UrlEncode(raw);
      assert.strictEqual(Buffer.from(raw, 'utf8').toString('base64'), '4K+/4K+/');
      assert.strictEqual(enc, '4K-_4K-_');
      assert.ok(!enc.includes('+'));
      assert.ok(!enc.includes('/'));
      assert.strictEqual(Token.base64UrlDecode(enc), raw);
    });

    it('verifySigned rejects expired, malformed, and empty tokens', function () {
      const issuer = new Key();
      const token = new Token({ capability: 'C', issuer, subject: 's' });
      const expired = token.toSignedString({ expiresInSeconds: -7200 });
      assert.strictEqual(Token.verifySigned(expired, issuer), null);
      assert.strictEqual(Token.verifySigned('', issuer), null);
      assert.strictEqual(Token.verifySigned('no-dot', issuer), null);
      assert.strictEqual(Token.verifySigned('a.b.c', issuer), null);
    });

    it('verifySigned returns null when signature segment is invalid base64url', function () {
      const issuer = new Key();
      const token = new Token({ capability: 'C', issuer, subject: 's' });
      const signed = token.toSignedString();
      const [payload] = signed.split('.');
      assert.strictEqual(Token.verifySigned(`${payload}.!!!`, issuer), null);
    });

    it('sign throws and verify returns false without Schnorr-capable issuer', function () {
      const bare = new Token({ capability: 'X', issuer: {}, subject: 'y' });
      assert.throws(() => bare.sign(), /requires issuer Key/);
      assert.strictEqual(bare.verify(), false);
    });

    it('toString is a label, not a credential', function () {
      const issuer = new Key();
      const token = new Token({ capability: 'OP_X', issuer, subject: 'subj' });
      assert.strictEqual(String(token), '[Token OP_X]');
      assert.strictEqual(Token.verifySigned(token.toString(), issuer), null);
    });

    it('fromString no longer reads the unauthenticated legacy form', function () {
      assert.throws(() => Token.fromString('a.b.c'), /removed/);
    });

    it('signs under its own tag: a generic Key#sign over the payload is not a token', function () {
      const issuer = new Key();
      const signed = new Token({ capability: 'OP_IDENTITY', issuer, subject: 'admin' }).toSignedString();
      const [payloadB64] = signed.split('.');
      const payloadStr = Token.base64UrlDecode(payloadB64);
      const generic = `${payloadB64}.${Token.base64UrlEncodeBuffer(issuer.sign(payloadStr))}`;
      assert.strictEqual(Token.verifySigned(generic, issuer), null);
      assert.strictEqual(Token.TAG, 'Fabric/Token');
      assert.ok(issuer.verify(payloadStr, Token.base64UrlDecodeToBuffer(signed.split('.')[1]), Token.TAG));
    });

    it('defaults to a 90-day lifetime with a unique jti', function () {
      const issuer = new Key();
      const token = new Token({ capability: 'C', issuer, subject: 's' });
      const a = Token.verifySigned(token.toSignedString(), issuer);
      const b = Token.verifySigned(token.toSignedString(), issuer);
      assert.strictEqual(a.exp - a.iat, Token.DEFAULT_LIFETIME_SECONDS);
      assert.strictEqual(Token.DEFAULT_LIFETIME_SECONDS, 90 * 24 * 60 * 60);
      assert.match(a.jti, /^[0-9a-f]{32}$/);
      assert.notStrictEqual(a.jti, b.jti);
    });

    it('verifySigned checks cap, audience, and revocation when asked', function () {
      const issuer = new Key();
      const signed = new Token({ capability: 'OP_IDENTITY', issuer, subject: 'admin' })
        .toSignedString({ audience: 'https://hub.example' });
      const payload = Token.verifySigned(signed, issuer);
      assert.strictEqual(payload.aud, 'https://hub.example');
      assert.ok(Token.verifySigned(signed, issuer, { cap: ['OP_X', 'OP_IDENTITY'], audience: 'https://hub.example' }));
      assert.strictEqual(Token.verifySigned(signed, issuer, { cap: 'OP_X' }), null);
      assert.strictEqual(Token.verifySigned(signed, issuer, { audience: 'https://other.example' }), null);
      const noAud = new Token({ capability: 'OP_IDENTITY', issuer, subject: 'admin' }).toSignedString();
      assert.strictEqual(Token.verifySigned(noAud, issuer, { audience: 'https://hub.example' }), null);
      assert.strictEqual(Token.verifySigned(signed, issuer, { revokedBefore: payload.iat + 1 }), null);
      assert.ok(Token.verifySigned(signed, issuer, { revokedBefore: payload.iat }));
      assert.strictEqual(Token.verifySigned(signed, issuer, { isRevoked: (p) => p.jti === payload.jti }), null);
    });

    it('verifySigned refuses a token issued in the future or with non-numeric times', function () {
      const issuer = new Key();
      const forge = (body) => {
        const str = JSON.stringify(body);
        return `${Token.base64UrlEncode(str)}.${Token.base64UrlEncodeBuffer(issuer.sign(str, Token.TAG))}`;
      };
      const iss = issuer.pubkey;
      const now = Math.floor(Date.now() / 1000);
      assert.ok(Token.verifySigned(forge({ cap: 'C', iss, sub: 's', iat: now, exp: now + 60 }), issuer));
      assert.strictEqual(Token.verifySigned(forge({ cap: 'C', iss, sub: 's', iat: now + 3600, exp: now + 7200 }), issuer), null);
      assert.strictEqual(Token.verifySigned(forge({ cap: 'C', iss, sub: 's', iat: 'x', exp: now + 60 }), issuer), null);
      assert.strictEqual(Token.verifySigned(forge({ cap: 'C', iss, sub: 's', iat: now, exp: '9999999999' }), issuer), null);
    });

    it('base64UrlEncode maps plus/slash and strips padding', function () {
      const encBuf = Token.base64UrlEncodeBuffer(Buffer.from([0xfb, 0xff, 0xfe]));
      assert.ok(!/\+/.test(encBuf));
      assert.ok(!/\//.test(encBuf));
      assert.ok(!/=/.test(encBuf));
      assert.deepStrictEqual(Token.base64UrlDecodeToBuffer(encBuf), Buffer.from([0xfb, 0xff, 0xfe]));
      // utf8 path also strips padding (=)
      const enc = Token.base64UrlEncode('a');
      assert.ok(!/=/.test(enc));
      assert.strictEqual(Token.base64UrlDecode(enc), 'a');
    });
  });
});
