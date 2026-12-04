'use strict';

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');

const Actor = require('./actor');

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
    // A Bitcoin Script VM's stack holds bytes (as hex).
    const scriptBytes = typeof ran.scriptHex === 'string' && ran.scriptHex.length > 0;
    const tx = new Transaction({
      type: 'Run',
      programHash: ran.programHash ? String(ran.programHash) : null,
      vm: {
        ok: ran.ok === true,
        accepts: ran.accepts === true,
        stack: stackHex(ran.stack, scriptBytes),
        altstack: stackHex(ran.altstack, scriptBytes),
        error: ran.error ? String(ran.error) : null,
        tip: plainTip(ran.tip, scriptBytes)
      }
    });
    if (signingKey(key)) tx.sign(key);
    return tx;
  }
}

/**
 * Encode a run stack for the run commitment. Every item is committed as
 * bytes, in one typed binary layout (no JSON or text forms):
 * - In a Bitcoin Script VM (`scriptHex` set) the stack already holds bytes as
 *   hex, and each item (and the tip) commits exactly as the earlier encoder
 *   committed it, so existing script blocks replay to the same digest.
 * - Any other item is a tag byte plus its payload ({@link encodeStackValue}),
 *   so values of different types or contents never commit alike.
 * @param {Array} stack
 * @param {boolean} [scriptBytes] the stack belongs to a Bitcoin Script VM
 * @returns {Array<string>}
 */
function stackHex (stack, scriptBytes) {
  if (!Array.isArray(stack)) return [];
  return stack.map((item) => itemHex(item, scriptBytes));
}

/**
 * @param {*} item
 * @param {boolean} [scriptBytes]
 * @returns {string}
 */
function itemHex (item, scriptBytes) {
  if (scriptBytes) {
    // Exactly the earlier encoder, so existing script blocks still replay.
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) return Buffer.from(item).toString('hex');
    return String(item);
  }
  return encodeStackValue(item).toString('hex');
}

const STACK_TAG = { null: 0, false: 1, true: 2, number: 3, string: 4, bytes: 5, array: 6, object: 7 };
const STACK_MAX_DEPTH = 64;

/**
 * Typed binary encoding of one stack value, big-endian like message body
 * fields: `u8` tag, then for numbers a `f64`, for strings (UTF-8) and bytes a
 * `u32` length and the payload, for arrays a `u32` count and each item, for
 * objects a `u32` count and each key (as a string, in sorted order) and value.
 * `undefined` and non-finite numbers encode as null.
 * @param {*} value
 * @param {number} [depth]
 * @returns {Buffer}
 */
function encodeStackValue (value, depth = 0) {
  if (depth > STACK_MAX_DEPTH) throw new Error('stack value nests too deeply');
  const tag = (t) => Buffer.from([t]);
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
  if (value == null) return tag(STACK_TAG.null);
  if (value === false) return tag(STACK_TAG.false);
  if (value === true) return tag(STACK_TAG.true);
  if (typeof value === 'number' || typeof value === 'bigint') {
    const n = Number(value);
    if (!Number.isFinite(n)) return tag(STACK_TAG.null);
    const b = Buffer.alloc(8);
    b.writeDoubleBE(Object.is(n, -0) ? 0 : n);
    return Buffer.concat([tag(STACK_TAG.number), b]);
  }
  if (typeof value === 'string') {
    const b = Buffer.from(value, 'utf8');
    return Buffer.concat([tag(STACK_TAG.string), u32(b.length), b]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const b = Buffer.from(value);
    return Buffer.concat([tag(STACK_TAG.bytes), u32(b.length), b]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([tag(STACK_TAG.array), u32(value.length)]
      .concat(value.map((v) => encodeStackValue(v, depth + 1))));
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== 'function').sort();
    const parts = [tag(STACK_TAG.object), u32(keys.length)];
    for (const k of keys) {
      parts.push(encodeStackValue(k, depth + 1), encodeStackValue(value[k], depth + 1));
    }
    return Buffer.concat(parts);
  }
  return tag(STACK_TAG.null);
}

/**
 * The run's tip, committed like a stack item.
 * @param {*} tip
 * @param {boolean} [scriptBytes]
 * @returns {string|null}
 */
function plainTip (tip, scriptBytes) {
  if (tip == null) return null;
  if (scriptBytes) return legacyTip(tip);
  return itemHex(tip, scriptBytes);
}

/**
 * A Bitcoin Script run's tip, as the earlier encoder committed it.
 * @param {*} tip
 * @returns {*}
 * @private
 */
function legacyTip (tip) {
  if (typeof tip === 'string' || typeof tip === 'number' || typeof tip === 'boolean') return tip;
  if (Buffer.isBuffer(tip) || tip instanceof Uint8Array) return Buffer.from(tip).toString('hex');
  try {
    return JSON.parse(JSON.stringify(tip));
  } catch (_) {
    return null;
  }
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
