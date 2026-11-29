'use strict';

/**
 * Bech32 / Bech32m codec and Fabric routed payment strings (`fa1…`).
 * Segwit encoding uses the native addon when built, otherwise the vendored
 * sipa reference in `functions/sipa`.
 *
 * @fileoverview Bech32 codec (`Bech32.Codec`) and Fabric payment strings (`Bech32.Payment`).
 */

/**
 * Bech32 (BIP 173) and Bech32m (BIP 350) — human-readable encoding for witness programs.
 *
 * 1. **`FABRIC_NATIVE_BECH32=1`** and `fabric.node` built with `native/sipa/segwit_addr.c`
 *    → Pieter Wuille’s **C** reference ([sipa/bech32](https://github.com/sipa/bech32) `ref/c/`) via {@link ./fabricNativeAccel.js}.
 * 2. Else Wuille’s **JavaScript** reference in {@link ./sipa/bech32.js} and {@link ./sipa/segwit_addr.js}
 *    (Node and browser bundles alike; strings over 90 characters are refused).
 */

const fabricNativeAccel = require('../functions/fabricNativeAccel');
const sipa = require('../functions/sipa/bech32');
const sipaSegwit = require('../functions/sipa/segwit_addr');

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function useNativeCBech32 () {
  return fabricNativeAccel.isNativeBech32Callable();
}

/**
 * Convert bits (BIP 173 convertBits).
 * @param {number[]} data
 * @param {number} fromBits
 * @param {number} toBits
 * @param {boolean} pad
 * @returns {number[]|null}
 */
function convertBits (data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const result = [];
  for (let i = 0; i < data.length; i++) {
    const value = data[i];
    if (value < 0 || (value >> fromBits) !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) result.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return result;
}

/**
 * @param {Buffer|Uint8Array} bytes
 * @returns {number[]}
 */
function toWords (bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const w = convertBits(Array.from(u8), 8, 5, true);
  if (!w) throw new Error('bech32.toWords: invalid data');
  return w;
}

/**
 * @param {number[]} words
 * @returns {Buffer}
 */
function fromWords (words) {
  const res = convertBits(words, 5, 8, false);
  if (!res) throw new Error('bech32.fromWords: invalid padding');
  return Buffer.from(res);
}

function assertEncodeSpec (spec) {
  if (spec !== 'bech32' && spec !== 'bech32m') {
    throw new TypeError('bech32.encode: spec must be "bech32" or "bech32m"');
  }
}

function assertEncodeHrp (hrp) {
  if (typeof hrp !== 'string' || hrp.length < 1 || hrp.length > 83) {
    throw new TypeError('bech32.encode: hrp must be a non-empty string (1..83 chars)');
  }
  for (let i = 0; i < hrp.length; i++) {
    const c = hrp.charCodeAt(i);
    if (c < 33 || c > 126) {
      throw new TypeError('bech32.encode: hrp must contain printable ASCII only');
    }
  }
}

function assertEncodeWords (words) {
  if (!Array.isArray(words)) {
    throw new TypeError('bech32.encode: words must be an array of 5-bit integers');
  }
  for (let i = 0; i < words.length; i++) {
    const v = words[i];
    if (!Number.isInteger(v) || v < 0 || v > 31) {
      throw new TypeError(`bech32.encode: invalid word at index ${i}`);
    }
  }
}

/**
 * @param {string} hrp
 * @param {number[]} words — 5-bit groups (0–31)
 * @param {'bech32'|'bech32m'} spec
 * @returns {string}
 */
function encode (hrp, words, spec) {
  assertEncodeHrp(hrp);
  assertEncodeWords(words);
  assertEncodeSpec(spec);
  if (useNativeCBech32()) {
    const out = fabricNativeAccel.bech32Encode(hrp, words, spec);
    if (out != null) return out;
  }
  const enc = spec === 'bech32m' ? sipa.encodings.BECH32M : sipa.encodings.BECH32;
  return sipa.encode(hrp, words, enc);
}

/**
 * @param {string} str
 * @returns {{ hrp: string, words: number[], spec: 'bech32'|'bech32m' }}
 */
function decode (str) {
  if (typeof str !== 'string') throw new Error('Invalid bech32 string');
  if (useNativeCBech32()) {
    const out = fabricNativeAccel.bech32Decode(str);
    if (out != null) return out;
  }
  let d = sipa.decode(str, sipa.encodings.BECH32);
  let spec = 'bech32';
  if (d === null) {
    d = sipa.decode(str, sipa.encodings.BECH32M);
    spec = 'bech32m';
  }
  if (d === null) throw new Error('Invalid bech32 string');
  return { hrp: d.hrp, words: d.data, spec };
}

/**
 * Encode a native segwit address (BIP 173 / 350), e.g. `bc` + v0 + 20/32-byte program.
 * @param {string} hrp — e.g. `'bc'`, `'tb'`, `'bcrt'`
 * @param {number} version — witness version 0–16
 * @param {Buffer|Uint8Array|number[]} program — witness program bytes
 * @returns {string|null} address or null if invalid
 */
function encodeSegwitAddress (hrp, version, program) {
  try {
    assertEncodeHrp(hrp);
  } catch {
    return null;
  }
  if (!Number.isInteger(version) || version < 0 || version > 16) return null;
  let buf;
  if (Buffer.isBuffer(program)) {
    buf = program;
  } else if (program instanceof Uint8Array) {
    buf = Buffer.from(program);
  } else if (Array.isArray(program)) {
    if (!program.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) return null;
    buf = Buffer.from(program);
  } else {
    return null;
  }
  if (buf.length < 2 || buf.length > 40) return null;
  if (version === 0 && buf.length !== 20 && buf.length !== 32) return null;
  if (useNativeCBech32()) {
    return fabricNativeAccel.segwitAddrEncode(hrp, version, buf) || null;
  }
  return sipaSegwit.encode(hrp, version, Array.from(buf)) || null;
}

/**
 * Decode a native segwit address; returns null if invalid.
 * @param {string} hrp
 * @param {string} addr
 * @returns {{ version: number, program: Buffer }|null}
 */
function decodeSegwitAddress (hrp, addr) {
  if (useNativeCBech32()) {
    return fabricNativeAccel.segwitAddrDecode(hrp, addr);
  }
  const d = sipaSegwit.decode(hrp, addr);
  if (!d) return null;
  return { version: d.version, program: Buffer.from(d.program) };
}

/**
 * Fabric routed payment strings (`fa1…`, Bech32m) and classification beside Lightning `ln…`.
 */

const FABRIC_ROUTED_PAYMENT_HRP = 'fa';

/** All such strings use the `1` separator after the HRP, e.g. `fa1…`. */
const FABRIC_ROUTED_PAYMENT_PREFIX = `${FABRIC_ROUTED_PAYMENT_HRP}1`;

/** Payload format byte (first byte after decode). */
const FABRIC_PAYMENT_VERSION = 0;

/**
 * Route / binding type (second byte). `0` = 32-byte document **content hash** (see L1 document exchange).
 * @readonly
 * @enum {number}
 */
const FabricRouteType = Object.freeze({
  /** SHA256 hash as used with `purchaseContentHashHex` / canonical publish preimage chain. */
  DOCUMENT_CONTENT_HASH: 0
});

/**
 * @param {Array|unknown} arr
 * @returns {Buffer}
 */
function hash32ByteArrayToBuffer (arr) {
  if (!Array.isArray(arr) || arr.length !== 32) {
    throw new TypeError('hash32 array must have exactly 32 elements');
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    const x = arr[i];
    if (!Number.isInteger(x) || x < 0 || x > 255) {
      throw new TypeError('hash32 array elements must be integers in 0..255');
    }
    out[i] = x;
  }
  return out;
}

/**
 * @param {string|null|undefined} s
 * @returns {boolean}
 */
function isFabricRoutedPaymentString (s) {
  return String(s || '').trim().toLowerCase().startsWith(FABRIC_ROUTED_PAYMENT_PREFIX);
}

/**
 * Encode a v0 Fabric-routed payment reference: version + route type + 32-byte id (e.g. content hash).
 * @param {Object} o
 * @param {Buffer|Uint8Array|number[]} o.hash32 Exactly 32 bytes (e.g. document content hash).
 * @param {number} [o.routeType=0] {@link FabricRouteType}
 * @returns {string} bech32m string (`fa1…`)
 */
function encodeFabricRoutedPaymentV0 (o) {
  if (!o || !o.hash32) throw new TypeError('encodeFabricRoutedPaymentV0 requires hash32');
  let buf;
  if (Buffer.isBuffer(o.hash32)) buf = o.hash32;
  else if (o.hash32 instanceof Uint8Array) buf = Buffer.from(o.hash32);
  else if (Array.isArray(o.hash32)) buf = hash32ByteArrayToBuffer(o.hash32);
  else throw new TypeError('hash32 must be Buffer, Uint8Array, or byte array');
  if (buf.length !== 32) throw new TypeError('hash32 must be exactly 32 bytes');
  const routeType = o.routeType != null ? Number(o.routeType) : FabricRouteType.DOCUMENT_CONTENT_HASH;
  if (!Number.isInteger(routeType) || routeType < 0 || routeType > 255) {
    throw new TypeError('routeType must be an integer 0..255');
  }
  const payload = Buffer.concat([Buffer.from([FABRIC_PAYMENT_VERSION, routeType]), buf]);
  const words = toWords(payload);
  return encode(FABRIC_ROUTED_PAYMENT_HRP, words, 'bech32m');
}

/**
 * Decode an `fa1…` string. Returns `null` if HRP/spec mismatch or payload shape is wrong.
 * @param {string} str
 * @returns {{ version: number, routeType: number, hash32: Buffer, hrp: string, spec: string }|null}
 */
function decodeFabricRoutedPayment (str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  let d;
  try {
    d = decode(str.trim());
  } catch {
    return null;
  }
  if (d.hrp !== FABRIC_ROUTED_PAYMENT_HRP || d.spec !== 'bech32m') return null;
  let raw;
  try {
    raw = fromWords(d.words);
  } catch {
    return null;
  }
  if (raw.length !== 34) return null;
  const version = raw[0];
  const routeType = raw[1];
  const hash32 = Buffer.from(raw.slice(2, 34));
  if (version !== FABRIC_PAYMENT_VERSION) return null;
  return {
    version,
    routeType,
    hash32,
    hrp: d.hrp,
    spec: d.spec
  };
}

/**
 * Classify a payment-related encoded string: Fabric `fa1…`, then Lightning `ln…` (see {@link ./lightningBolt12}).
 * @param {string|null|undefined} s
 * @returns {string}
 */
function classifyPaymentEncodingString (s) {
  const t = String(s || '').trim();
  if (!t) return 'empty';
  if (isFabricRoutedPaymentString(t)) return 'fabric_routed_payment';
  return require('../services/lightning').Bolt12.classifyLightningEncodedString(t);
}

class Bech32 {
  constructor (input = {}) {
    this.settings = Object.assign({
      hrp: 'bc',
      separator: '1',
      content: ''
    }, input);

    return this;
  }

  get content () {
    return this.settings.content;
  }

  get hrp () {
    return this.settings.hrp;
  }

  get words () {
    const buffer = (this.content instanceof Buffer) ? this.content : Buffer.from(this.content, 'hex');
    return toWords(buffer);
  }

  static decode (input = '') {
    const d = decode(input);
    return {
      prefix: d.hrp,
      content: fromWords(d.words)
    };
  }

  toString () {
    return encode(this.hrp, this.words, 'bech32m');
  }
}

// The raw codec's `decode` returns `{ hrp, words }`, unlike `Bech32.decode`.
Bech32.Codec = {
  CHARSET,
  encode,
  decode,
  toWords,
  fromWords,
  convertBits,
  encodeSegwitAddress,
  decodeSegwitAddress
};
Bech32.CHARSET = CHARSET;
Bech32.toWords = toWords;
Bech32.fromWords = fromWords;
Bech32.convertBits = convertBits;
Bech32.encodeSegwitAddress = encodeSegwitAddress;
Bech32.decodeSegwitAddress = decodeSegwitAddress;
Bech32.Payment = {
  FABRIC_ROUTED_PAYMENT_HRP,
  FABRIC_ROUTED_PAYMENT_PREFIX,
  FABRIC_PAYMENT_VERSION,
  FabricRouteType,
  classifyPaymentEncodingString,
  decodeFabricRoutedPayment,
  encodeFabricRoutedPaymentV0,
  isFabricRoutedPaymentString
};

module.exports = Bech32;
