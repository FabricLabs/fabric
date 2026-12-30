'use strict';

/**
 * @fileoverview <strong>SignatureScheme</strong>: one way to sign a 32-byte hash, and the
 * registry of schemes by id. A signature on the wire is `u8 scheme ‖ u16 length ‖ bytes`
 * (see {@link Body}); the scheme id picks the sizes and the verifier.
 *
 * Scheme 1 is BIP340 Schnorr over secp256k1 (64-byte signatures, x-only keys). Other schemes
 * are registered with {@link SignatureScheme.register}; nothing outside a scheme may assume a
 * signature is 64 bytes.
 */

const { schnorr } = require('@noble/curves/secp256k1.js');

/**
 * Scheme id of BIP340 Schnorr.
 * @private
 */
const BIP340 = 1;
/**
 * Largest signature a `u16` length can carry.
 * @private
 */
const MAX_SIGNATURE_BYTES = 0xffff;
/**
 * Registered schemes by id.
 * @private
 */
const schemes = new Map();

class SignatureScheme {
  /**
   * @param {Object} settings
   * @param {number} settings.id Scheme id, 1 to 255.
   * @param {string} settings.name
   * @param {number|Object} settings.signatureBytes A size, or `{ min, max }` up to 65535.
   * @param {number} [settings.publicKeyBytes]
   * @param {Function} settings.sign `(hash32, secretKey) → Buffer`
   * @param {Function} settings.verify `(signature, hash32, publicKey) → boolean`
   */
  constructor (settings = {}) {
    const { id, name, signatureBytes, publicKeyBytes, sign, verify } = settings;
    if (!Number.isInteger(id) || id < 1 || id > 255) throw new RangeError('scheme id must be 1 to 255');
    if (typeof name !== 'string' || typeof sign !== 'function' || typeof verify !== 'function') {
      throw new TypeError('scheme needs name, sign and verify');
    }
    const range = typeof signatureBytes === 'number' ? { min: signatureBytes, max: signatureBytes } : signatureBytes;
    if (!range || !Number.isInteger(range.min) || !Number.isInteger(range.max) || range.min < 1 ||
        range.max < range.min || range.max > MAX_SIGNATURE_BYTES) {
      throw new RangeError('scheme signatureBytes must be a size or a { min, max } range up to 65535');
    }
    this.id = id;
    this.name = name;
    this.publicKeyBytes = publicKeyBytes;
    this.range = Object.freeze({ min: range.min, max: range.max });
    this._sign = sign;
    this._verify = verify;
    Object.freeze(this);
  }

  static get BIP340 () { return BIP340; }
  static get MAX_SIGNATURE_BYTES () { return MAX_SIGNATURE_BYTES; }

  /**
   * Add a scheme to the registry. Ids are never reused.
   * @param {SignatureScheme|Object} scheme A scheme, or the settings for one.
   * @returns {SignatureScheme}
   */
  static register (scheme) {
    const instance = scheme instanceof SignatureScheme ? scheme : new SignatureScheme(scheme);
    if (schemes.has(instance.id)) throw new Error(`signature scheme ${instance.id} is already registered`);
    schemes.set(instance.id, instance);
    return instance;
  }

  /**
   * @param {number} id
   * @returns {SignatureScheme|null}
   */
  static get (id) {
    return schemes.get(id) || null;
  }

  /**
   * @param {number} length Signature length in bytes.
   * @returns {boolean} Whether this scheme allows a signature of that length.
   */
  fits (length) {
    return length >= this.range.min && length <= this.range.max;
  }

  /**
   * @param {Buffer} hash32
   * @param {Buffer} secretKey
   * @returns {Buffer}
   */
  sign (hash32, secretKey) {
    return Buffer.from(this._sign(hash32, secretKey));
  }

  /**
   * @param {Buffer} signature
   * @param {Buffer} hash32
   * @param {Buffer} publicKey
   * @returns {boolean} False, never a throw, for any bad input.
   */
  verify (signature, hash32, publicKey) {
    if (!signature || !this.fits(signature.length)) return false;
    try {
      return this._verify(signature, hash32, publicKey) === true;
    } catch {
      return false;
    }
  }
}

SignatureScheme.register({
  id: BIP340,
  name: 'bip340',
  signatureBytes: 64,
  publicKeyBytes: 32,
  sign: (hash32, secretKey) => schnorr.sign(hash32, secretKey),
  verify: (signature, hash32, publicKey) => schnorr.verify(signature, hash32, publicKey)
});

module.exports = SignatureScheme;
