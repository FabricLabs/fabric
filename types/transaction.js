'use strict';

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');

const Actor = require('./actor');
const { stableStringify, jsonSafe } = require('../functions/fabricCanonicalJson');

/**
 * 32-byte id for a Fabric transaction, used as the Bitcoin encoding's commitment.
 * @param {string} id
 * @returns {Buffer}
 * @private
 */
function commitment32 (id) {
  const hex = String(id || '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  return crypto.createHash('sha256').update(Buffer.from(String(id || ''), 'utf8')).digest();
}

class Transaction extends Actor {
  constructor (settings = {}) {
    if (settings instanceof Transaction) return settings;

    super(settings);

    this.settings = Object.assign({
      type: 'Transaction'
    }, settings);

    this._state = {
      settings: this.settings,
      content: Object.assign({
        type: this.settings.type,
      }, settings)
    };

    Object.defineProperty(this, 'history', { enumerable: false });

    return this;
  }

  /**
   * Standard encoding: a Bitcoin transaction.
   * A raw transaction already on the object is returned as-is. Otherwise the
   * Fabric id is committed in an OP_RETURN of a coinbase-shaped transaction.
   * JSON remains {@link Actor#toJSON}.
   * @returns {bitcoin.Transaction}
   */
  toBitcoin () {
    const raw = this.settings.raw != null
      ? this.settings.raw
      : (this._state && this._state.content && this._state.content.raw);
    if (raw != null) {
      const hex = Buffer.isBuffer(raw) ? raw.toString('hex') : String(raw).replace(/\s+/g, '');
      if (/^[0-9a-fA-F]+$/.test(hex) && hex.length >= 20 && hex.length % 2 === 0) {
        return bitcoin.Transaction.fromHex(hex);
      }
    }
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    const marker = Buffer.concat([Buffer.from('fab1', 'utf8'), commitment32(this.id)]);
    tx.addInput(Buffer.alloc(32, 0), 0xffffffff, 0xffffffff, marker);
    tx.addOutput(Buffer.concat([Buffer.from([0x6a, 0x20]), commitment32(this.id)]), 0n);
    return tx;
  }

  /**
   * Bitcoin txid of {@link Transaction#toBitcoin}. This is the run commitment.
   * @returns {string}
   */
  get txid () {
    return this.toBitcoin().getId();
  }

  /**
   * Schnorr signature over the Bitcoin serialization, or null when unsigned.
   * The signature is not part of the Bitcoin bytes and does not change the txid.
   * @returns {string|null}
   */
  get signature () {
    return this._state && this._state.signature ? this._state.signature : null;
  }

  /**
   * Sign the Bitcoin serialization under the tag <code>Fabric/Run</code>.
   * @param {Key|Object} key
   * @returns {string} signature hex
   */
  sign (key) {
    const signer = signingKey(key);
    if (!signer) throw new Error('run commitment requires a signing key');
    const sig = signer.signSchnorr(this.toBitcoin().toBuffer(), require('./key').TAGS.RUN);
    const hex = Buffer.isBuffer(sig) ? sig.toString('hex') : Buffer.from(sig).toString('hex');
    this._state.signature = hex;
    return hex;
  }

  /**
   * @param {Key|Object} key
   * @returns {boolean}
   */
  verify (key) {
    if (!this.signature) return false;
    const signer = signingKey(key);
    if (!signer) return false;
    return signer.verifySchnorr(
      this.toBitcoin().toBuffer(),
      Buffer.from(this.signature, 'hex'),
      require('./key').TAGS.RUN
    ) === true;
  }

  /**
   * A run's Bitcoin transaction. The id commits the program hash and the VM
   * result. A key signs it; without one the encoding is still produced.
   * @param {Object} result
   * @param {Key|Object} [key]
   * @returns {Transaction}
   */
  static fromRun (result, key) {
    const ran = result && typeof result === 'object' ? result : {};
    const tx = new Transaction({
      type: 'Run',
      programHash: ran.programHash ? String(ran.programHash) : null,
      vm: {
        ok: ran.ok === true,
        accepts: ran.accepts === true,
        stack: stackHex(ran.stack),
        altstack: stackHex(ran.altstack),
        error: ran.error ? String(ran.error) : null,
        tip: plainTip(ran.tip)
      }
    });
    if (signingKey(key)) tx.sign(key);
    return tx;
  }
}

/**
 * Encode a run stack for the run commitment. Bytes stay bare lowercase hex
 * (script stacks commit as before); every other item is `json:` plus its
 * canonical JSON, so objects, arrays, numbers and strings each commit to
 * their own value and never to the same text as bytes or one another.
 * @param {Array} stack
 * @returns {Array<string>}
 */
function stackHex (stack) {
  if (!Array.isArray(stack)) return [];
  return stack.map((item) => {
    if (Buffer.isBuffer(item)) return item.toString('hex');
    if (item instanceof Uint8Array) return Buffer.from(item).toString('hex');
    if (item === undefined) return 'json:null';
    return `json:${stableStringify(jsonSafe(item))}`;
  });
}

/**
 * @param {*} tip
 * @returns {*}
 */
function plainTip (tip) {
  if (tip == null || typeof tip === 'string' || typeof tip === 'number' || typeof tip === 'boolean') return tip;
  if (Buffer.isBuffer(tip)) return tip.toString('hex');
  if (itemIsBytes(tip)) return Buffer.from(tip).toString('hex');
  try {
    return JSON.parse(JSON.stringify(tip));
  } catch (_) {
    return null;
  }
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function itemIsBytes (value) {
  return value instanceof Uint8Array;
}

/**
 * @param {Key|Object} key
 * @returns {Key|null}
 */
function signingKey (key) {
  if (!key) return null;
  const Key = require('./key');
  const signer = key instanceof Key ? key : new Key(key);
  if (!signer.private) return null;
  return signer;
}

module.exports = Transaction;
