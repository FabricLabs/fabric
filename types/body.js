'use strict';

/**
 * @fileoverview <strong>Body</strong>: a strict typed message body, as used by the V1 swap
 * pipeline. Each body kind (for example `SwapRequest`) is one `Body` instance.
 *
 * A body is an ordered list of fields. Encoding has exactly one form per value and decoding is
 * exact: a trailing byte, a short read, an over-long value, an unknown enum or scheme id, a
 * duplicate list key or invalid UTF-8 throws a RangeError. There are no defaults, no optional
 * fields and no extra-field bag. Values are never coerced: hashes are Buffers (not hex strings),
 * amounts are integers (u64 as bigint), and enums are names from a closed list.
 *
 * Field types: `u8`, `u16`, `u32`, `i32` (two's complement), `u64`, `bytes32`, `bytes` (`max`),
 * `string` (`max`), `enum` (`values`, one byte), `list` (`of`, `max`, `key`, u16 count) and `sig`
 * (`u8` scheme, `u16` length, bytes; see {@link SignatureScheme}).
 *
 * Signing: `sigHash = SHA-256(SHA-256(tag) ‖ SHA-256(tag) ‖ u32 opcode ‖ body bytes before sig)`,
 * with `sig` the last field. The body id is the same hash taken over the unsigned bytes.
 */

const Hash256 = require('./hash256');
const SignatureScheme = require('./signatureScheme');

/** @private */
const MAX_BODY_BYTES = 65311;
/** @private */
const TYPES = Object.freeze(['u8', 'u16', 'u32', 'i32', 'u64', 'bytes32', 'bytes', 'string', 'enum', 'list', 'sig']);
/** @private */
const SCALARS = Object.freeze(['u8', 'u16', 'u32', 'i32', 'u64', 'bytes32', 'bytes', 'string', 'enum']);
/** @private */
// ignoreBOM keeps a leading U+FEFF: decoding must give back the exact string that was encoded.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** @private */
const I32_MIN = -(2 ** 31);
/** @private */
const I32_MAX = 2 ** 31 - 1;

/** @private */
function checkField (def, inList) {
  if (!def || typeof def.name !== 'string' || !TYPES.includes(def.type)) {
    throw new TypeError(`invalid field: ${def && def.name}`);
  }
  if ((def.type === 'bytes' || def.type === 'string') && !(Number.isInteger(def.max) && def.max >= 0 && def.max <= MAX_BODY_BYTES)) {
    throw new TypeError(`field ${def.name} needs an integer max`);
  }
  if (def.type === 'enum' && !(Array.isArray(def.values) && def.values.length > 0 && def.values.length <= 256 &&
      new Set(def.values).size === def.values.length)) {
    throw new TypeError(`field ${def.name} needs unique enum values`);
  }
  if (def.type === 'list') {
    if (inList) throw new TypeError(`field ${def.name}: lists do not nest`);
    if (!(Number.isInteger(def.max) && def.max >= 1 && def.max <= 0xffff)) throw new TypeError(`field ${def.name} needs a list max`);
    if (!Array.isArray(def.of) || !def.of.length) throw new TypeError(`field ${def.name} needs element fields`);
    for (const e of def.of) {
      checkField(e, true);
      if (!SCALARS.includes(e.type)) throw new TypeError(`list element ${e.name} must be a scalar field`);
    }
    if (def.key != null && !def.of.some((e) => e.name === def.key)) throw new TypeError(`list key ${def.key} is not an element field`);
  }
  if (def.type === 'sig' && inList) throw new TypeError('sig cannot be a list element');
}

/** @private */
function checkSchema (schema) {
  if (!Array.isArray(schema) || !schema.length) throw new TypeError('schema required');
  const seen = new Set();
  schema.forEach((def, i) => {
    checkField(def, false);
    if (seen.has(def.name)) throw new TypeError(`duplicate field ${def.name}`);
    seen.add(def.name);
    if (def.type === 'sig' && i !== schema.length - 1) throw new TypeError('sig must be the last field');
  });
}

/** @private */
function uint (value, bits, name) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else throw new TypeError(`${name}: integer required`);
  const max = (1n << BigInt(bits)) - 1n;
  if (n < 0n || n > max) throw new RangeError(`${name}: out of range`);
  return n;
}

/** @private */
function bytesOf (value, name) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new TypeError(`${name}: Buffer required`);
}

/** @private */
function encodeScalar (def, value) {
  switch (def.type) {
    case 'u8': return Buffer.from([Number(uint(value, 8, def.name))]);
    case 'u16': { const b = Buffer.alloc(2); b.writeUInt16BE(Number(uint(value, 16, def.name))); return b; }
    case 'u32': { const b = Buffer.alloc(4); b.writeUInt32BE(Number(uint(value, 32, def.name))); return b; }
    case 'i32': {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < I32_MIN || value > I32_MAX) {
        throw new RangeError(`${def.name}: signed 32-bit integer required`);
      }
      const b = Buffer.alloc(4);
      b.writeInt32BE(value);
      return b;
    }
    case 'u64': { const b = Buffer.alloc(8); b.writeBigUInt64BE(uint(value, 64, def.name)); return b; }
    case 'bytes32': {
      const b = bytesOf(value, def.name);
      if (b.length !== 32) throw new RangeError(`${def.name}: 32 bytes required`);
      return Buffer.from(b);
    }
    case 'bytes': {
      const b = bytesOf(value, def.name);
      if (b.length > def.max) throw new RangeError(`${def.name}: longer than ${def.max} bytes`);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(b.length);
      return Buffer.concat([head, b]);
    }
    case 'string': {
      if (typeof value !== 'string') throw new TypeError(`${def.name}: string required`);
      const b = Buffer.from(value, 'utf8');
      if (b.toString('utf8') !== value) throw new TypeError(`${def.name}: not valid UTF-8`);
      if (b.length > def.max) throw new RangeError(`${def.name}: longer than ${def.max} bytes`);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(b.length);
      return Buffer.concat([head, b]);
    }
    case 'enum': {
      const i = typeof value === 'string' ? def.values.indexOf(value) : -1;
      if (i < 0) throw new RangeError(`${def.name}: unknown value`);
      return Buffer.from([i]);
    }
    default: throw new TypeError(`unsupported field type ${def.type}`);
  }
}

/**
 * A list entry's key as its canonical encoded bytes (hex), so a Buffer and a Uint8Array with
 * the same bytes, or any two values that encode alike, are the same key.
 * @private
 */
function listKey (def, entry) {
  const keyDef = def.of.find((e) => e.name === def.key);
  return encodeScalar(keyDef, entry[def.key]).toString('hex');
}

/** @private */
function encodeField (def, value) {
  if (def.type === 'list') {
    if (!Array.isArray(value)) throw new TypeError(`${def.name}: array required`);
    if (value.length > def.max) throw new RangeError(`${def.name}: more than ${def.max} entries`);
    const head = Buffer.alloc(2);
    head.writeUInt16BE(value.length);
    const parts = [head];
    const keys = new Set();
    for (const entry of value) {
      assertKeys(entry, def.of, `${def.name} entry`);
      for (const e of def.of) parts.push(encodeScalar(e, entry[e.name]));
      if (def.key != null) {
        const k = listKey(def, entry);
        if (keys.has(k)) throw new RangeError(`${def.name}: duplicate ${def.key}`);
        keys.add(k);
      }
    }
    return Buffer.concat(parts);
  }
  if (def.type === 'sig') {
    if (!value || typeof value !== 'object') throw new TypeError(`${def.name}: { scheme, bytes } required`);
    const s = SignatureScheme.get(value.scheme);
    if (!s) throw new RangeError(`${def.name}: unknown signature scheme`);
    const b = bytesOf(value.bytes, def.name);
    if (!s.fits(b.length)) throw new RangeError(`${def.name}: bad signature length`);
    const head = Buffer.alloc(3);
    head.writeUInt8(value.scheme, 0);
    head.writeUInt16BE(b.length, 1);
    return Buffer.concat([head, b]);
  }
  return encodeScalar(def, value);
}

/** @private */
function assertKeys (fields, schema, label) {
  if (!fields || typeof fields !== 'object') throw new TypeError(`${label}: object required`);
  const names = new Set(schema.map((d) => d.name));
  for (const k of Object.keys(fields)) {
    if (!names.has(k)) throw new TypeError(`${label}: unknown field ${k}`);
  }
  for (const d of schema) {
    if (fields[d.name] === undefined) throw new TypeError(`${label}: missing field ${d.name}`);
  }
}

/**
 * @param {Array<Object>} schema
 * @param {Object} fields
 * @param {Object} [opts]
 * @param {boolean} [opts.unsigned] Leave out a trailing `sig` field.
 * @returns {Buffer}
 * @private
 */
function encode (schema, fields, opts = {}) {
  checkSchema(schema);
  const defs = opts.unsigned && schema[schema.length - 1].type === 'sig' ? schema.slice(0, -1) : schema;
  assertKeys(fields, defs, 'body');
  const out = Buffer.concat(defs.map((d) => encodeField(d, fields[d.name])));
  if (out.length > MAX_BODY_BYTES) throw new RangeError(`body exceeds ${MAX_BODY_BYTES} bytes`);
  return out;
}

/** @private */
function need (buf, offset, n, name) {
  if (offset + n > buf.length) throw new RangeError(`truncated body at ${name}`);
}

/** @private */
function decodeScalar (def, buf, state) {
  const at = state.offset;
  switch (def.type) {
    case 'u8': need(buf, at, 1, def.name); state.offset += 1; return buf.readUInt8(at);
    case 'u16': need(buf, at, 2, def.name); state.offset += 2; return buf.readUInt16BE(at);
    case 'u32': need(buf, at, 4, def.name); state.offset += 4; return buf.readUInt32BE(at);
    case 'i32': need(buf, at, 4, def.name); state.offset += 4; return buf.readInt32BE(at);
    case 'u64': need(buf, at, 8, def.name); state.offset += 8; return buf.readBigUInt64BE(at);
    case 'bytes32': need(buf, at, 32, def.name); state.offset += 32; return Buffer.from(buf.subarray(at, at + 32));
    case 'bytes':
    case 'string': {
      need(buf, at, 4, def.name);
      const len = buf.readUInt32BE(at);
      if (len > def.max) throw new RangeError(`${def.name}: longer than ${def.max} bytes`);
      need(buf, at + 4, len, def.name);
      state.offset += 4 + len;
      const raw = buf.subarray(at + 4, at + 4 + len);
      if (def.type === 'bytes') return Buffer.from(raw);
      try { return decoder.decode(raw); } catch { throw new RangeError(`${def.name}: invalid UTF-8`); }
    }
    case 'enum': {
      need(buf, at, 1, def.name);
      state.offset += 1;
      const i = buf.readUInt8(at);
      if (i >= def.values.length) throw new RangeError(`${def.name}: unknown value`);
      return def.values[i];
    }
    default: throw new TypeError(`unsupported field type ${def.type}`);
  }
}

/**
 * Exact decode. Throws RangeError on any malformed body.
 * @param {Array<Object>} schema
 * @param {Buffer} buffer
 * @returns {Object}
 * @private
 */
function decode (schema, buffer) {
  checkSchema(schema);
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length > MAX_BODY_BYTES) throw new RangeError(`body exceeds ${MAX_BODY_BYTES} bytes`);
  const state = { offset: 0 };
  const out = {};
  for (const def of schema) {
    if (def.type === 'list') {
      need(buf, state.offset, 2, def.name);
      const count = buf.readUInt16BE(state.offset);
      state.offset += 2;
      if (count > def.max) throw new RangeError(`${def.name}: more than ${def.max} entries`);
      const rows = [];
      const keys = new Set();
      for (let i = 0; i < count; i++) {
        const row = {};
        for (const e of def.of) row[e.name] = decodeScalar(e, buf, state);
        if (def.key != null) {
          const k = listKey(def, row);
          if (keys.has(k)) throw new RangeError(`${def.name}: duplicate ${def.key}`);
          keys.add(k);
        }
        rows.push(row);
      }
      out[def.name] = rows;
    } else if (def.type === 'sig') {
      need(buf, state.offset, 3, def.name);
      const id = buf.readUInt8(state.offset);
      const len = buf.readUInt16BE(state.offset + 1);
      const s = SignatureScheme.get(id);
      if (!s) throw new RangeError(`${def.name}: unknown signature scheme`);
      if (!s.fits(len)) throw new RangeError(`${def.name}: bad signature length`);
      need(buf, state.offset + 3, len, def.name);
      out[def.name] = { scheme: id, bytes: Buffer.from(buf.subarray(state.offset + 3, state.offset + 3 + len)) };
      state.offset += 3 + len;
    } else {
      out[def.name] = decodeScalar(def, buf, state);
    }
  }
  if (state.offset !== buf.length) throw new RangeError('trailing bytes after body');
  return out;
}

class Body {
  /**
   * Define a signed or unsigned body.
   * @param {Object} settings
   * @param {string} settings.name Body name, for example `SwapRequest`.
   * @param {number} [settings.opcode] Wire opcode, folded into the signing hash.
   * @param {string} settings.tag Signing domain tag, for example `Fabric/Swap/v1/SwapRequest`.
   * @param {Array<Object>} settings.fields
   * @param {string} [settings.author] Name of the bytes32 field holding the signer's x-only key.
   */
  constructor (settings = {}) {
    if (!settings || typeof settings.name !== 'string' || typeof settings.tag !== 'string') throw new TypeError('name and tag required');
    if (!Array.isArray(settings.fields)) throw new TypeError('schema required');
    const schema = Object.freeze(settings.fields.slice());
    checkSchema(schema);
    const signed = schema[schema.length - 1].type === 'sig';
    if (signed) {
      const a = schema.find((f) => f.name === settings.author);
      if (!a || a.type !== 'bytes32') throw new TypeError(`${settings.name}: author must name a bytes32 field`);
    }
    const op = Buffer.alloc(4);
    op.writeUInt32BE(settings.opcode >>> 0);

    this.name = settings.name;
    this.opcode = settings.opcode;
    this.tag = settings.tag;
    this.author = signed ? settings.author : undefined;
    // Name of the trailing `sig` field (any name a schema declares, not only `sig`).
    this.signature = signed ? schema[schema.length - 1].name : undefined;
    this.schema = schema;
    this.signed = signed;
    Object.defineProperty(this, '_opcodeBytes', { value: op });
    Object.freeze(this);
  }

  static get MAX_BODY_BYTES () { return MAX_BODY_BYTES; }
  static get TYPES () { return TYPES; }

  /**
   * Encode fields against a bare schema (an array of field definitions).
   * @param {Array<Object>} schema
   * @param {Object} fields
   * @param {Object} [opts]
   * @param {boolean} [opts.unsigned] Leave out a trailing `sig` field.
   * @returns {Buffer}
   */
  static encode (schema, fields, opts = {}) {
    return encode(schema, fields, opts);
  }

  /**
   * Exact decode against a bare schema. Throws RangeError on any malformed body.
   * @param {Array<Object>} schema
   * @param {Buffer} buffer
   * @returns {Object}
   */
  static decode (schema, buffer) {
    return decode(schema, buffer);
  }

  /**
   * @param {Object} fields
   * @returns {Buffer}
   */
  encode (fields) {
    return encode(this.schema, fields);
  }

  /**
   * @param {Buffer} buffer
   * @returns {Object}
   */
  decode (buffer) {
    return decode(this.schema, buffer);
  }

  /**
   * @param {Object} fields Fields, with or without `sig`.
   * @returns {Buffer} Bytes of every field before the signature.
   */
  unsignedBytes (fields) {
    const copy = Object.assign({}, fields);
    if (this.signed) delete copy[this.signature];
    return encode(this.schema, copy, { unsigned: this.signed });
  }

  /**
   * @param {Object} fields
   * @returns {Buffer} 32-byte hash the author signs.
   */
  signingHash (fields) {
    return Hash256.tagged(this.tag, Buffer.concat([this._opcodeBytes, this.unsignedBytes(fields)]));
  }

  /**
   * Body id: 32 raw bytes, the same tagged hash as {@link Body#signingHash}: the body's tag over
   * the 4-byte opcode followed by the unsigned bytes. Stable across signature schemes.
   * @param {Object} fields
   * @returns {Buffer}
   */
  id (fields) {
    return this.signingHash(fields);
  }

  /**
   * @param {Object} fields Fields without the signature field (one present is replaced).
   * @param {Buffer} secretKey
   * @param {number} [schemeId] Defaults to BIP340.
   * @returns {Object} The fields with the signature field set.
   */
  sign (fields, secretKey, schemeId = SignatureScheme.BIP340) {
    if (!this.signed) throw new TypeError(`${this.name} is not a signed body`);
    const scheme = SignatureScheme.get(schemeId);
    if (!scheme) throw new RangeError('unknown signature scheme');
    const unsigned = Object.assign({}, fields);
    delete unsigned[this.signature];
    const hash = this.signingHash(unsigned);
    return Object.assign({}, unsigned, { [this.signature]: { scheme: schemeId, bytes: scheme.sign(hash, secretKey) } });
  }

  /**
   * @param {Object} fields Signed fields.
   * @returns {boolean} Whether the signature field is the author's signature over the rest.
   */
  verify (fields) {
    const sig = this.signed && fields ? fields[this.signature] : null;
    if (!sig || typeof sig !== 'object') return false;
    const scheme = SignatureScheme.get(sig.scheme);
    if (!scheme) return false;
    let hash;
    try { hash = this.signingHash(fields); } catch { return false; }
    return scheme.verify(sig.bytes, hash, fields[this.author]);
  }
}

module.exports = Body;
