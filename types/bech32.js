'use strict';

/**
 * Bech32 / Bech32m codec and Fabric routed payment strings (`fa1…`).
 * Segwit encoding uses the native addon when built, otherwise the vendored
 * sipa reference in `functions/sipa`.
 *
 * @fileoverview Bech32 codec (`Bech32.Codec`), Fabric payment strings (`Bech32.Payment`),
 * and BOLT11 Lightning invoices (`Bech32.Invoice`).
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
const { classifyLightningEncodedString } = require('../functions/lightningBolt12');
const { sha256: nobleSha256 } = require('@noble/hashes/sha2.js');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { randomBytes: nobleRandomBytes } = require('@noble/hashes/utils.js');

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
 * Classify a payment-related encoded string: Fabric `fa1…`, then Lightning `ln…` (see `functions/lightningBolt12`).
 * @param {string|null|undefined} s
 * @returns {string}
 */
function classifyPaymentEncodingString (s) {
  const t = String(s || '').trim();
  if (!t) return 'empty';
  if (isFabricRoutedPaymentString(t)) return 'fabric_routed_payment';
  return classifyLightningEncodedString(t);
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
// ---------------------------------------------------------------------------
// BOLT11 Lightning invoices (bech32 without the 90-character limit)
// ---------------------------------------------------------------------------

/** @private */
// BIP173 generators as Number('0x…') so PMD InaccurateNumericLiteral does not
// fire on either hex literals or large decimal forms of the same values.
const INVOICE_GENERATOR = Object.freeze([
  Number('0x3b6a57b2'),
  Number('0x26508e6d'),
  Number('0x1ea119fa'),
  Number('0x3d4233dd'),
  Number('0x2a1462b3')
]);
/** @private */
const INVOICE_POLYMOD_MASK = Number('0x1ffffff');
/**
 * Longest invoice accepted (BOLT11 has no limit; this bounds the work).
 * @private
 */
const INVOICE_MAX_LENGTH = 7089;
/** @private */
const INVOICE_NETWORKS = Object.freeze({ bc: 'mainnet', tb: 'testnet', tbs: 'signet', bcrt: 'regtest', sb: 'simnet' });
/** @private */
const INVOICE_MSAT_PER_BTC = 100000000000n;
/** @private */
const INVOICE_DEFAULT_EXPIRY_SECONDS = 3600;

/** @private */
function invoicePolymod (values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & INVOICE_POLYMOD_MASK) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= INVOICE_GENERATOR[i];
  }
  return chk >>> 0;
}

/** @private */
function invoiceHrpExpand (hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

/** @private */
function invoiceWordsToBytes (words, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return Buffer.from(out);
}

/** @private */
function invoiceWordsToInt (words) {
  let n = 0;
  for (const w of words) n = n * 32 + w;
  return n;
}

/** @private */
function invoiceAmountMsatOf (text) {
  if (!text) return null;
  const m = /^([0-9]+)([munp]?)$/.exec(text);
  if (!m || (m[1].length > 1 && m[1][0] === '0')) throw new Error('bad invoice amount');
  const n = BigInt(m[1]);
  let msat;
  switch (m[2]) {
    case 'm': msat = n * INVOICE_MSAT_PER_BTC / 1000n; break;
    case 'u': msat = n * INVOICE_MSAT_PER_BTC / 1000000n; break;
    case 'n': msat = n * INVOICE_MSAT_PER_BTC / 1000000000n; break;
    case 'p':
      if (n % 10n !== 0n) throw new Error('bad invoice amount: sub-millisatoshi');
      msat = n / 10n;
      break;
    default: msat = n * INVOICE_MSAT_PER_BTC;
  }
  if (msat > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('invoice amount too large');
  return Number(msat);
}

/**
 * Decode a BOLT11 invoice and recover its payee. Throws unless the invoice
 * carries exactly one valid payment secret (`s`), which BOLT11 requires of
 * an invoice a payer may pay.
 * @param {string} invoice
 * @returns {Object} `{ network, amountMsat (null when open), timestamp,
 *   expiry, expiresAt (seconds), paymentHashHex, paymentSecretHex,
 *   descriptionHashHex, payee (compressed hex) }`
 * @private
 */
function decodeInvoice (invoice) {
  const raw = String(invoice || '').trim();
  if (!raw || raw.length > INVOICE_MAX_LENGTH) throw new Error('invoice length out of range');
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) throw new Error('invoice mixes case');
  const str = raw.toLowerCase();
  const sep = str.lastIndexOf('1');
  if (sep < 3 || sep + 7 > str.length) throw new Error('not a bech32 invoice');
  const hrp = str.slice(0, sep);
  const words = [];
  for (const ch of str.slice(sep + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) throw new Error('invalid invoice character');
    words.push(v);
  }
  if (invoicePolymod(invoiceHrpExpand(hrp).concat(words)) !== 1) throw new Error('bad invoice checksum');
  const data = words.slice(0, -6);
  const m = /^ln(bcrt|bc|tbs|tb|sb)([0-9]*[munp]?)$/.exec(hrp);
  if (!m) throw new Error('unknown invoice prefix');
  if (data.length < 7 + 104) throw new Error('invoice too short');

  const sigWords = data.slice(-104);
  const body = data.slice(0, -104);
  const out = {
    network: INVOICE_NETWORKS[m[1]],
    amountMsat: invoiceAmountMsatOf(m[2]),
    timestamp: invoiceWordsToInt(body.slice(0, 7)),
    expiry: INVOICE_DEFAULT_EXPIRY_SECONDS,
    paymentHashHex: null,
    paymentSecretHex: null,
    descriptionHashHex: null,
    payee: null
  };
  let declaredPayee = null;
  let secrets = 0;
  let i = 7;
  while (i < body.length) {
    if (i + 3 > body.length) throw new Error('truncated invoice field');
    const type = body[i];
    const len = body[i + 1] * 32 + body[i + 2];
    const chunk = body.slice(i + 3, i + 3 + len);
    if (chunk.length !== len) throw new Error('truncated invoice field');
    i += 3 + len;
    // Fields of the wrong length are skipped, as BOLT11 requires.
    if (type === 1 && len === 52 && out.paymentHashHex == null) out.paymentHashHex = invoiceWordsToBytes(chunk, false).toString('hex');
    else if (type === 23 && len === 52) out.descriptionHashHex = invoiceWordsToBytes(chunk, false).toString('hex');
    else if (type === 6) out.expiry = invoiceWordsToInt(chunk);
    else if (type === 16 && len === 52) {
      secrets++;
      if (out.paymentSecretHex == null) out.paymentSecretHex = invoiceWordsToBytes(chunk, false).toString('hex');
    }
    else if (type === 19 && len === 53) declaredPayee = invoiceWordsToBytes(chunk, false).toString('hex');
  }
  if (!out.paymentHashHex) throw new Error('invoice has no payment hash');
  // BOLT11: a payer must not pay without exactly one valid payment secret.
  if (secrets !== 1) throw new Error(secrets ? 'invoice has more than one payment secret' : 'invoice has no payment secret');

  const sig = invoiceWordsToBytes(sigWords, false);
  const recovery = sig[64];
  if (recovery > 3) throw new Error('bad invoice signature recovery id');
  const digest = Buffer.from(nobleSha256(Buffer.concat([Buffer.from(hrp, 'utf8'), invoiceWordsToBytes(body, true)])));
  const compact = sig.subarray(0, 64);
  if (declaredPayee) {
    if (!secp256k1.verify(compact, digest, Buffer.from(declaredPayee, 'hex'), { prehash: false, lowS: false })) throw new Error('bad invoice signature');
    out.payee = declaredPayee;
  } else {
    const recovered = Buffer.concat([Buffer.from([recovery]), compact]);
    const pub = secp256k1.recoverPublicKey(recovered, digest, { prehash: false });
    out.payee = Buffer.from(pub).toString('hex');
  }
  out.expiresAt = out.timestamp + out.expiry;
  return out;
}

/** @private */
function invoiceBytesToWords (bytes) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

/** @private */
function invoiceIntToWords (n, minLength = 0) {
  const out = [];
  let v = Math.floor(Number(n));
  while (v > 0) {
    out.unshift(v % 32);
    v = Math.floor(v / 32);
  }
  while (out.length < minLength) out.unshift(0);
  return out;
}

/** @private */
function invoiceField (type, words) {
  // A field's length is two 5-bit words: at most 1023 data words.
  if (words.length > 1023) throw new Error('invoice field too long');
  return [type, Math.floor(words.length / 32), words.length % 32].concat(words);
}

/**
 * Encode and sign a BOLT11 invoice. For tests and for hosts without a node
 * that must hand out a well-formed invoice; it carries no route hints.
 * @param {Object} opts
 * @param {string} opts.paymentHashHex 32-byte hex
 * @param {number} [opts.amountMsat] whole multiple of 100 msat; omitted for an open amount
 * @param {string} [opts.network='regtest']
 * @param {number} [opts.timestamp] seconds, default now
 * @param {number} [opts.expiry=3600] seconds
 * @param {string} [opts.description=''] at most 639 bytes (UTF-8)
 * @param {string} [opts.paymentSecretHex] 32-byte payment secret; random when omitted
 * @param {Buffer|string} privateKey payee key (32 bytes)
 * @returns {string} bolt11
 * @private
 */
function encodeInvoice (opts = {}, privateKey) {
  const network = opts.network || 'regtest';
  const prefix = Object.keys(INVOICE_NETWORKS).find((k) => INVOICE_NETWORKS[k] === network);
  if (!prefix) throw new Error(`unknown network ${network}`);
  let amount = '';
  if (opts.amountMsat != null) {
    const msat = Number(opts.amountMsat);
    if (!Number.isSafeInteger(msat) || msat <= 0) throw new Error('amountMsat must be a positive integer');
    // In BigInt: `msat * 10` as a double rounds near MAX_SAFE_INTEGER.
    amount = `${BigInt(msat) * 10n}p`;
  }
  const hrp = `ln${prefix}${amount}`;
  const hash = Buffer.from(String(opts.paymentHashHex || ''), 'hex');
  if (hash.length !== 32) throw new Error('paymentHashHex must be 32 bytes');
  const timestamp = opts.timestamp != null ? Number(opts.timestamp) : Math.floor(Date.now() / 1000);
  const expiry = opts.expiry != null ? Number(opts.expiry) : INVOICE_DEFAULT_EXPIRY_SECONDS;
  // The timestamp is 35 bits; expiry is bounded so a field stays short.
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp >= 2 ** 35) throw new Error('timestamp must be a 35-bit non-negative integer');
  if (!Number.isSafeInteger(expiry) || expiry < 0 || expiry >= 2 ** 35) throw new Error('expiry must be a 35-bit non-negative integer');
  // BOLT11 requires exactly one payment secret (`s`), and the features that
  // say the payer must send it (var_onion_optin, payment_secret: bits 8, 14).
  const secret = opts.paymentSecretHex != null
    ? Buffer.from(String(opts.paymentSecretHex), 'hex')
    : Buffer.from(nobleRandomBytes(32));
  if (secret.length !== 32) throw new Error('paymentSecretHex must be 32 bytes');
  let words = invoiceIntToWords(timestamp, 7);
  words = words.concat(invoiceField(1, invoiceBytesToWords(hash)));
  words = words.concat(invoiceField(16, invoiceBytesToWords(secret)));
  words = words.concat(invoiceField(13, invoiceBytesToWords(Buffer.from(String(opts.description || ''), 'utf8'))));
  words = words.concat(invoiceField(6, invoiceIntToWords(expiry, 1)));
  words = words.concat(invoiceField(5, invoiceIntToWords((1 << 14) | (1 << 8))));
  const digest = Buffer.from(nobleSha256(Buffer.concat([Buffer.from(hrp, 'utf8'), invoiceWordsToBytes(words, true)])));
  const priv = Buffer.isBuffer(privateKey) ? privateKey : Buffer.from(String(privateKey), 'hex');
  const rec = Buffer.from(secp256k1.sign(digest, priv, { prehash: false, format: 'recovered' }));
  const sig = Buffer.concat([rec.subarray(1, 65), rec.subarray(0, 1)]);
  const data = words.concat(invoiceBytesToWords(sig));
  const mod = invoicePolymod(invoiceHrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + data.concat(checksum).map((w) => CHARSET[w]).join('');
}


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

/**
 * BOLT11 invoices: {@link decodeInvoice} reads network, amount, timestamp,
 * expiry, payment hash and the payee (recovered from the signature);
 * {@link encodeInvoice} signs one (tests, node-less hosts). Pure: no RPC.
 * Route hints and features are left to the paying node.
 */
Bech32.Invoice = {
  NETWORKS: INVOICE_NETWORKS,
  decode: decodeInvoice,
  encode: encodeInvoice
};

module.exports = Bech32;
