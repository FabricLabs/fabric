'use strict';

// Dependencies
const crypto = require('crypto');
const { tryParseWireJson } = require('../functions/wireJson');

// Fabric Types
const Key = require('./key');

/** Signing tag for every signed token: no other Fabric signature verifies as one. */
const TOKEN_TAG = Key.TAGS.TOKEN;
/** Default lifetime of a signed token (90 days); Hub clients refresh within 30. */
const DEFAULT_TOKEN_LIFETIME_SECONDS = 90 * 24 * 60 * 60;
/** Clock skew allowed for a token's `iat`. */
const TOKEN_CLOCK_SKEW_SECONDS = 60;

/**
 * Implements a capability-based security token.
 */
class Token {
  /**
   * Create a new Fabric Token.
   * @param {Object} [settings] Configuration.
   * @returns {Token} The token instance.
   */
  constructor (settings = {}) {
    // TODO: determine rounding preference (secwise)
    this.created = Date.now();
    this.settings = Object.assign({
      capability: 'OP_0',
      issuer: null,
      subject: null,
      state: {
        status: 'READY'
      }
    }, settings);

    // Capability
    this.capability = this.settings.capability;
    this.ephemera = new Key();

    // Trust Chain
    this.issuer = this.settings.issuer ? this.settings.issuer : this.ephemera;
    this.subject = this.settings.subject ? this.settings.subject : this.ephemera.keypair.getPublic(true, 'hex');

    // ECDSA Signature
    this.signature = null;

    // State
    this._state = {
      content: this.settings.state
    };

    return this;
  }

  get state () {
    return JSON.parse(JSON.stringify(this._state.content));
  }

  static base64UrlEncode (input) {
    const base64 = Buffer.from(input, 'utf8').toString('base64');
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  static base64UrlDecode (input) {
    input = input.replace(/-/g, '+').replace(/_/g, '/');

    while (input.length % 4) {
      input += '=';
    }

    return Buffer.from(input, 'base64').toString('utf8');
  }

  static base64UrlDecodeToBuffer (input) {
    let s = input.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return Buffer.from(s, 'base64');
  }

  static base64UrlEncodeBuffer (input) {
    const b = Buffer.isBuffer(input) ? input : Buffer.from(input);
    return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * Create a signed token string: `base64url(payload).base64url(signature)`.
   * Payload: `{ cap, iss, sub, iat, exp, jti, aud?, ctx? }`, signed with BIP340
   * under its own tag (`Fabric/Token`), so no other Fabric signature by the
   * issuer key can stand in for a token.
   * @param {Object} [options]
   * @param {number} [options.expiresInSeconds=7776000] Token lifetime (default 90 days).
   * @param {string} [options.audience] Who the token is for (an origin or service id); checked by `verifySigned`'s `audience`.
   * @param {Object|null} [options.ctx] Context such as `{ contractId }`; `null` omits `settings.ctx`.
   * @returns {string}
   */
  toSignedString (options = {}) {
    const expiresInSeconds = options.expiresInSeconds ?? DEFAULT_TOKEN_LIFETIME_SECONDS;
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + expiresInSeconds;
    const iss = this.issuer.public ? this.issuer.public.encodeCompressed('hex') : this.issuer.keypair.getPublic(true, 'hex');
    const payload = {
      cap: this.capability,
      iss,
      sub: this.settings.subject ?? this.subject,
      iat,
      exp,
      // Unique id, so one token can be revoked without the others.
      jti: crypto.randomBytes(16).toString('hex')
    };
    const audience = options.audience ?? this.settings.audience;
    if (audience != null && audience !== '') payload.aud = String(audience);
    // Optional context (e.g. { contractId }). Explicit `ctx: null` suppresses settings.ctx.
    const ctx = Object.prototype.hasOwnProperty.call(options, 'ctx')
      ? options.ctx
      : this.settings.ctx;
    if (ctx != null && typeof ctx === 'object') payload.ctx = ctx;
    const payloadStr = JSON.stringify(payload);
    const payloadB64 = Token.base64UrlEncode(payloadStr);
    const signature = this.issuer.sign(payloadStr, TOKEN_TAG);
    const sigB64 = Token.base64UrlEncodeBuffer(Buffer.isBuffer(signature) ? signature : Buffer.from(signature));
    return `${payloadB64}.${sigB64}`;
  }

  /**
   * Verify a signed token string. Returns the payload when valid, else `null`.
   * @param {string} tokenString
   * @param {Key} verificationKey Key used to verify the signature (must match issuer).
   * @param {Object} [expect] Further checks.
   * @param {string|string[]} [expect.cap] Accepted capability (or list).
   * @param {string} [expect.audience] Required `aud`; a token for another audience, or none, is refused.
   * @param {number} [expect.revokedBefore] Unix seconds: tokens issued before this are revoked.
   * @param {function(Object): boolean} [expect.isRevoked] Return true to refuse a payload (e.g. by `jti`).
   * @returns {{ cap: string, iss: string, sub: string, iat: number, exp: number, jti: string, aud: (string|undefined) }|null}
   */
  static verifySigned (tokenString, verificationKey, expect = {}) {
    if (!tokenString || typeof tokenString !== 'string') return null;
    if (!verificationKey) return null;
    const parts = tokenString.split('.');
    if (parts.length !== 2) return null;
    try {
      const payloadStr = Token.base64UrlDecode(parts[0]);
      const pr = tryParseWireJson(payloadStr);
      if (!pr.ok) return null;
      const payload = pr.value;
      const sig = Token.base64UrlDecodeToBuffer(parts[1]);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.iss) return null;
      if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) return null;
      const now = Date.now() / 1000;
      if (now > payload.exp) return null;
      if (payload.iat > now + TOKEN_CLOCK_SKEW_SECONDS) return null;
      const ourIss = verificationKey.public ? verificationKey.public.encodeCompressed('hex') : verificationKey.keypair.getPublic(true, 'hex');
      if (payload.iss !== ourIss) return null;
      if (!verificationKey.verify(payloadStr, sig, TOKEN_TAG)) return null;
      const opts = expect || {};
      if (opts.cap != null) {
        const caps = Array.isArray(opts.cap) ? opts.cap : [opts.cap];
        if (!caps.includes(payload.cap)) return null;
      }
      if (opts.audience != null && payload.aud !== String(opts.audience)) return null;
      if (Number.isFinite(opts.revokedBefore) && payload.iat < opts.revokedBefore) return null;
      if (typeof opts.isRevoked === 'function' && opts.isRevoked(payload)) return null;
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * The old three-segment form was a SHA-256 "MAC" with a hardcoded secret
   * that anyone could mint; it is no longer read. Use {@link Token.verifySigned}.
   * @throws {Error} always
   */
  static fromString () {
    throw new Error('Token.fromString is removed (the legacy form was unauthenticated); use Token.verifySigned');
  }

  /**
   * A label for logs. Not a credential: use {@link Token#toSignedString}.
   * @returns {string}
   */
  toString () {
    return `[Token ${this.capability}]`;
  }

  /**
   * Sign the capability name under the token tag (never a raw hash, which
   * could double as a sighash or another protocol's signature).
   */
  sign () {
    if (!this.issuer || typeof this.issuer.signSchnorr !== 'function') {
      throw new Error('Token.sign requires issuer Key with private material');
    }
    this.signature = this.issuer.signSchnorr(Token.capabilitySigningString(this.capability), TOKEN_TAG);
  }

  verify () {
    if (!this.issuer || typeof this.issuer.verifySchnorr !== 'function') {
      return false;
    }
    if (!this.signature) return false;
    try {
      return this.issuer.verifySchnorr(Token.capabilitySigningString(this.capability), this.signature, TOKEN_TAG);
    } catch (_) {
      return false;
    }
  }

  /**
   * String signed by {@link Token#sign}; its prefix keeps it apart from signed
   * token payloads (JSON objects) under the same tag.
   * @param {string} capability
   * @returns {string}
   */
  static capabilitySigningString (capability) {
    return `fabric-token-capability:1:${String(capability)}`;
  }

  add (other) {
    const combinedCapability = [this.capability, other.capability].join(' ');
    const combinedToken = new Token({
      capability: combinedCapability,
      issuer: this.issuer.publicKey
    });

    /* combinedToken.signature = schnorr.combine([
      this.signature,
      other.signature
    ]); */

    return combinedToken;
  }
}

Token.TAG = TOKEN_TAG;
Token.DEFAULT_LIFETIME_SECONDS = DEFAULT_TOKEN_LIFETIME_SECONDS;

module.exports = Token;
