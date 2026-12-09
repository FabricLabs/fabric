'use strict';

/**
 * @fileoverview **DocumentExchange** — one negotiated sale of sealed blobs
 * between a buyer and a seller, private to the two of them.
 *
 * Public listings (inventory items, bids, asks) name only a document id, its
 * byte size, its blob count, and a price. Everything an attacker could test a
 * guess against stays inside an exchange, and differs for every buyer:
 *
 * 1. **Open** (buyer → seller, `DocumentExchangeOpen`): which blobs, the most
 *    the buyer will pay, the payment rail, and the buyer's key.
 * 2. **Terms** (seller → buyer, `DocumentExchangeTerms`): the seller draws a
 *    fresh 32-byte secret `S`, re-encrypts each requested blob under
 *    `K'_i = HKDF(S, exchangeId, i)` with a random IV, and signs terms that
 *    commit to `SHA256(C'_i)` and the IV of every blob, the price, and
 *    `paymentHash = SHA256(S)`. The ciphertexts follow, free.
 * 3. **Delivery**: the buyer keeps each `C'_i` whose hash the terms commit to.
 * 4. **Funded** (buyer → seller, `DocumentExchangeFunded`): an HTLC (L1 or
 *    channel) locked to `paymentHash`, or a credit transfer reference.
 *    On the `lightning` rail the buyer pays the BOLT11 invoice in the terms
 *    instead; the notice is informational.
 * 5. **Reveal**: `S` reaches the buyer by the seller's HTLC claim, a channel
 *    fulfil, the Lightning payment's preimage, or `DocumentExchangeReveal`.
 *    The buyer derives every `K'_i` and opens what it already holds.
 *
 * Lightning rail: the seller's Lightning node issues an invoice locked to
 * the preimage `S` itself (`paymentHash = SHA256(S)`), and the signed terms
 * carry it. The buyer checks that the invoice pays exactly that hash and
 * `priceSats`, and that it outlives the terms, before paying. Paying
 * releases `S` to the buyer atomically, through the Lightning Network; the
 * seller's {@link DocumentExchange#settleLightning} then completes its side
 * once its node reports the invoice paid. Fabric channels are not involved.
 *
 * What it guarantees: delivery of decryptable committed ciphertext. The
 * buyer pays only for ciphertext it holds and the terms commit to, and the
 * payment releases exactly the secret that opens it. If a blob does not open,
 * the signed terms, `S`, and that ciphertext are a
 * {@link DocumentExchange.verifyFraud} proof anyone can check. It does **not**
 * prove the plaintext is the document the buyer asked for: public listings
 * carry no content hash, so a seller could commit to other bytes. That
 * binding needs a commitment the buyer already trusts (a signed revision, a
 * pinned SHA-256): `Market#want(id, { sha256Hex })` checks the assembled
 * document against it and rejects (and penalizes) a mismatch. A blob is
 * never encrypted the same way twice, so no two buyers (and no observer) see
 * the same hash for the same content.
 *
 * Credit: the buyer's signed funded notice is only a claim. A seller's
 * exchange stays `revealed` until its host confirms the ledger transfer
 * ({@link DocumentExchange#confirmCredit}). New funding is refused once the
 * terms expire ({@link DocumentExchange#canFund}), even before `tick`.
 *
 * Bodies are JSON objects signed with BIP340 under the `Fabric/DocumentExchange`
 * tag over their canonical form without `signature`. The class below is the
 * state machine for one side of one exchange; it produces and consumes
 * bodies and leaves transport to its host (`Peer`).
 */

const crypto = require('crypto');
const EventEmitter = require('events');
const { schnorr } = require('@noble/curves/secp256k1.js');
const { stableStringify, jsonSafe } = require('../functions/fabricCanonicalJson');
const HKDF = require('./hkdf');
const Bolt11 = require('./bech32').Invoice;
const Key = require('./key');

const EXCHANGE_VERSION = 1;
const EXCHANGE_TAG = Key.TAGS.DOCUMENT_EXCHANGE;
const KEY_INFO_PREFIX = 'Fabric/DocumentExchange/v1/blob/';

const TYPES = Object.freeze({
  OPEN: 'DocumentExchangeOpen',
  TERMS: 'DocumentExchangeTerms',
  FUNDED: 'DocumentExchangeFunded',
  REVEAL: 'DocumentExchangeReveal',
  ABORT: 'DocumentExchangeAbort'
});

/**
 * How the buyer pays: an L1 HTLC, a Fabric channel HTLC, a BOLT11 invoice on
 * the Lightning Network, credit (secret first, transfer after), or nothing.
 */
const RAILS = Object.freeze(['htlc', 'channel', 'lightning', 'credit', 'free']);
/** Longest BOLT11 invoice terms may carry (one frame). */
const MAX_INVOICE_LENGTH = 2048;

/** Most blobs one exchange may cover: its terms (about 130 bytes a blob) fit one frame. A bigger document takes several exchanges. */
const MAX_EXCHANGE_BLOBS = 128;
/** Longest an exchange may stay open. */
const MAX_EXCHANGE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXCHANGE_TTL_MS = 60 * 60 * 1000;
const MAX_DOCUMENT_ID_LENGTH = 256;
const MAX_REASON_LENGTH = 140;
const GCM_TAG_BYTES = 16;
const IV_BYTES = 12;

const HEX32 = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{128}$/;
const XONLY = HEX32;

const BUYER_STATES = Object.freeze(['new', 'opened', 'terms', 'delivered', 'funded', 'complete', 'fraud', 'aborted', 'expired']);
const SELLER_STATES = Object.freeze(['new', 'quoted', 'funded', 'revealed', 'complete', 'aborted', 'expired']);

/** Allowed transitions per role. Terminal states have none. */
const TRANSITIONS = Object.freeze({
  buyer: Object.freeze({
    new: ['opened', 'aborted'],
    opened: ['terms', 'aborted', 'expired'],
    terms: ['delivered', 'complete', 'fraud', 'aborted', 'expired'],
    delivered: ['funded', 'complete', 'fraud', 'aborted', 'expired'],
    funded: ['complete', 'fraud', 'expired'],
    complete: [],
    fraud: [],
    aborted: [],
    expired: []
  }),
  seller: Object.freeze({
    new: ['quoted', 'aborted'],
    quoted: ['funded', 'revealed', 'aborted', 'expired'],
    funded: ['revealed', 'expired'],
    revealed: ['complete'],
    complete: [],
    aborted: [],
    expired: []
  })
});

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function hexOf (name, value, bytes) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  // A literal pattern plus a length check (no RegExp built from a value).
  if (s.length !== bytes * 2 || !/^[0-9a-f]+$/.test(s)) throw new Error(`${name} must be ${bytes} bytes of hex`);
  return s;
}

function xOnlyOf (name, value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (/^0[23][0-9a-f]{64}$/.test(s)) return s.slice(2);
  if (XONLY.test(s)) return s;
  throw new Error(`${name} must be a public key`);
}

function satsOf (name, value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function documentIdOf (value) {
  const s = String(value == null ? '' : value).trim();
  if (!s || s.length > MAX_DOCUMENT_ID_LENGTH) throw new Error('documentId required');
  return s;
}

function indicesOf (value) {
  if (!Array.isArray(value) || !value.length) throw new Error('blobs must list at least one index');
  if (value.length > MAX_EXCHANGE_BLOBS) throw new Error(`at most ${MAX_EXCHANGE_BLOBS} blobs per exchange`);
  const out = value.map((v) => Number(v));
  for (let i = 0; i < out.length; i++) {
    if (!Number.isSafeInteger(out[i]) || out[i] < 0) throw new Error('blob indices must be non-negative integers');
    if (i && out[i] <= out[i - 1]) throw new Error('blob indices must be strictly increasing');
  }
  return out;
}

function railOf (value) {
  const r = String(value || '').trim();
  if (!RAILS.includes(r)) throw new Error(`rail must be one of ${RAILS.join(', ')}`);
  return r;
}

function timeOf (name, value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a time in ms`);
  return n;
}

function sha256 (buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function bufferOf (value, name) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string' && /^[0-9a-fA-F]*$/.test(value) && value.length % 2 === 0) return Buffer.from(value, 'hex');
  throw new Error(`${name} must be bytes`);
}

function privOf (priv) {
  const p = Buffer.isBuffer(priv) ? priv : (priv && priv.private ? Buffer.from(priv.private) : Buffer.from(String(priv || ''), 'hex'));
  if (p.length !== 32) throw new Error('a 32-byte private key is required to sign');
  return p;
}

/**
 * Canonical signing string: the body without `signature`.
 * @param {Object} body
 * @returns {string}
 */
function signingString (body) {
  const copy = Object.assign({}, body);
  delete copy.signature;
  return stableStringify(jsonSafe(copy));
}

/**
 * Id of a body: SHA-256 hex of its signing string. Terms name their open by
 * it, and funded / reveal bodies name their terms.
 * @param {Object} body
 * @returns {string}
 */
function bodyId (body) {
  return sha256(Buffer.from(signingString(body), 'utf8')).toString('hex');
}

function signBody (body, priv) {
  const p = privOf(priv);
  const digest = Key.schnorrMessageHash(signingString(body), EXCHANGE_TAG);
  return Object.assign({}, body, { signature: Buffer.from(schnorr.sign(digest, p)).toString('hex') });
}

function verifyBody (body, xOnlyPubkey) {
  try {
    const sig = String(body && body.signature || '').toLowerCase();
    if (!HEX64.test(sig) || !XONLY.test(String(xOnlyPubkey || ''))) return false;
    const digest = Key.schnorrMessageHash(signingString(body), EXCHANGE_TAG);
    return schnorr.verify(Buffer.from(sig, 'hex'), digest, Buffer.from(xOnlyPubkey, 'hex'));
  } catch (_) {
    return false;
  }
}

function xOnlyFromPriv (priv) {
  return Buffer.from(schnorr.getPublicKey(privOf(priv))).toString('hex');
}

function fail (error) {
  return { ok: false, error };
}

// ---------------------------------------------------------------------------
// Keys and per-exchange encryption
// ---------------------------------------------------------------------------

/**
 * The key for blob `index` of one exchange: HKDF-SHA256 over the exchange
 * secret, salted with the exchange id.
 * @param {string|Buffer} secret 32-byte `S`
 * @param {string} exchangeId 32-byte hex
 * @param {number} index
 * @returns {Buffer}
 */
function blobKey (secret, exchangeId, index) {
  const s = bufferOf(secret, 'secret');
  if (s.length !== 32) throw new Error('secret must be 32 bytes');
  const hkdf = new HKDF({ algorithm: 'sha256', initial: s, salt: Buffer.from(hexOf('exchangeId', exchangeId, 32), 'hex') });
  return Buffer.from(hkdf.derive(Buffer.from(`${KEY_INFO_PREFIX}${Number(index)}`, 'utf8'), 32));
}

function blobAad (exchangeId, index) {
  const i = Buffer.alloc(4);
  i.writeUInt32BE(Number(index) >>> 0);
  return Buffer.concat([Buffer.from(exchangeId, 'hex'), i]);
}

/**
 * Seller: re-encrypt plaintext blobs for one exchange under a fresh secret.
 * @param {Object} opts
 * @param {string} opts.exchangeId
 * @param {Array<{ index: number, plaintext: Buffer }>} opts.blobs
 * @param {string|Buffer} [opts.secret] fixed `S` (tests); random by default
 * @returns {{ secretHex: string, paymentHashHex: string, blobs: Array<{ index: number, size: number, blobHashHex: string, iv: string, ciphertext: Buffer }> }}
 */
function sealExchange (opts = {}) {
  const exchangeId = hexOf('exchangeId', opts.exchangeId, 32);
  const secret = opts.secret != null ? bufferOf(opts.secret, 'secret') : crypto.randomBytes(32);
  if (secret.length !== 32) throw new Error('secret must be 32 bytes');
  const blobs = (opts.blobs || []).map((b) => {
    const index = Number(b.index);
    const plaintext = bufferOf(b.plaintext, 'plaintext');
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', blobKey(secret, exchangeId, index), iv);
    cipher.setAAD(blobAad(exchangeId, index));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { index, size: ciphertext.length, blobHashHex: sha256(ciphertext).toString('hex'), iv: iv.toString('hex'), ciphertext };
  });
  return { secretHex: secret.toString('hex'), paymentHashHex: sha256(secret).toString('hex'), blobs };
}

/**
 * Open one exchange blob with the revealed secret. Throws when it does not open.
 * @param {Object} opts `{ secretHex, exchangeId, index, iv, ciphertext }`
 * @returns {Buffer} plaintext
 */
function openExchangeBlob (opts = {}) {
  const exchangeId = hexOf('exchangeId', opts.exchangeId, 32);
  const ct = bufferOf(opts.ciphertext, 'ciphertext');
  if (ct.length < GCM_TAG_BYTES) throw new Error('ciphertext too short');
  const iv = Buffer.from(hexOf('iv', opts.iv, IV_BYTES), 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', blobKey(opts.secretHex, exchangeId, opts.index), iv);
  decipher.setAAD(blobAad(exchangeId, opts.index));
  decipher.setAuthTag(ct.subarray(ct.length - GCM_TAG_BYTES));
  return Buffer.concat([decipher.update(ct.subarray(0, ct.length - GCM_TAG_BYTES)), decipher.final()]);
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

/**
 * Buyer: open an exchange.
 * @param {Object} params
 * @param {string} params.documentId
 * @param {number[]} params.blobs strictly increasing indices
 * @param {number} params.maxSats most the buyer pays for all of them
 * @param {string} params.rail one of {@link RAILS}
 * @param {string} [params.exchangeId] random 32 bytes by default
 * @param {number} [params.expiresAt] ms; default one hour, at most a day
 * @param {number} [params.now]
 * @param {Buffer|string|Key} buyerPriv
 * @returns {Object} signed `DocumentExchangeOpen`
 */
function createOpen (params = {}, buyerPriv) {
  const now = params.now != null ? Number(params.now) : Date.now();
  const body = {
    type: TYPES.OPEN,
    v: EXCHANGE_VERSION,
    exchangeId: params.exchangeId ? hexOf('exchangeId', params.exchangeId, 32) : crypto.randomBytes(32).toString('hex'),
    documentId: documentIdOf(params.documentId),
    blobs: indicesOf(params.blobs),
    maxSats: satsOf('maxSats', params.maxSats),
    rail: railOf(params.rail),
    buyer: xOnlyFromPriv(buyerPriv),
    expiresAt: params.expiresAt != null ? timeOf('expiresAt', params.expiresAt) : now + DEFAULT_EXCHANGE_TTL_MS
  };
  return signBody(body, buyerPriv);
}

/**
 * @param {Object} body
 * @param {Object} [options] `{ now }`
 * @returns {{ ok: boolean, open: (Object|undefined), id: (string|undefined), error: (string|undefined) }}
 */
function readOpen (body, options = {}) {
  try {
    if (!body || body.type !== TYPES.OPEN || Number(body.v) !== EXCHANGE_VERSION) return fail('not a DocumentExchangeOpen');
    const open = {
      type: TYPES.OPEN,
      v: EXCHANGE_VERSION,
      exchangeId: hexOf('exchangeId', body.exchangeId, 32),
      documentId: documentIdOf(body.documentId),
      blobs: indicesOf(body.blobs),
      maxSats: satsOf('maxSats', body.maxSats),
      rail: railOf(body.rail),
      buyer: xOnlyOf('buyer', body.buyer),
      expiresAt: timeOf('expiresAt', body.expiresAt),
      signature: String(body.signature || '').toLowerCase()
    };
    const now = options.now != null ? Number(options.now) : Date.now();
    if (open.expiresAt <= now) return fail('the open has expired');
    if (open.expiresAt > now + MAX_EXCHANGE_TTL_MS) return fail('the open lasts too long');
    if (!verifyBody(open, open.buyer)) return fail('bad buyer signature');
    return { ok: true, open, id: bodyId(open) };
  } catch (err) {
    return fail(err.message);
  }
}

/**
 * Check a BOLT11 invoice against the terms it is carried in: it pays exactly
 * `paymentHashHex` and `priceSats`, and can still be paid until `expiresAt`.
 * @param {string} invoice
 * @param {Object} expect `{ paymentHashHex, priceSats, expiresAt, network? }`
 * @returns {Object} decoded invoice
 * @private
 */
function lightningInvoiceOf (invoice, expect) {
  const s = String(invoice == null ? '' : invoice).trim();
  if (!s || s.length > MAX_INVOICE_LENGTH) throw new Error('the lightning rail needs an invoice');
  const decoded = Bolt11.decode(s);
  if (decoded.paymentHashHex !== expect.paymentHashHex) throw new Error('the invoice pays another payment hash');
  if (decoded.amountMsat !== expect.priceSats * 1000) throw new Error('the invoice amount is not the price');
  if (decoded.expiresAt * 1000 < expect.expiresAt) throw new Error('the invoice expires before the terms');
  if (expect.network && decoded.network !== expect.network) throw new Error(`the invoice is for ${decoded.network}, not ${expect.network}`);
  return decoded;
}

/**
 * Seller: terms for an open. `sealed` is {@link sealExchange} output for the
 * open's blobs; only hashes, sizes, and IVs go into the terms.
 * @param {Object} params
 * @param {Object} params.open verified open (from {@link readOpen})
 * @param {Object} params.sealed `{ paymentHashHex, blobs }`
 * @param {number} params.priceSats total for every blob
 * @param {number} [params.expiresAt] default the open's
 * @param {number} [params.refundLocktime] L1 HTLC refund height (htlc rail)
 * @param {string} [params.invoice] BOLT11 locked to `sealed.paymentHashHex` (lightning rail)
 * @param {Buffer|string|Key} sellerPriv
 * @returns {Object} signed `DocumentExchangeTerms`
 */
function createTerms (params = {}, sellerPriv) {
  const open = params.open;
  if (!open || open.type !== TYPES.OPEN) throw new Error('terms need the open they answer');
  const sealed = params.sealed || {};
  const byIndex = new Map((sealed.blobs || []).map((b) => [Number(b.index), b]));
  const blobs = open.blobs.map((index) => {
    const b = byIndex.get(index);
    if (!b) throw new Error(`blob ${index} was not sealed for this exchange`);
    return { index, size: satsOf('size', b.size), blobHashHex: hexOf('blobHashHex', b.blobHashHex, 32), iv: hexOf('iv', b.iv, IV_BYTES) };
  });
  const priceSats = satsOf('priceSats', params.priceSats);
  if (priceSats > open.maxSats) throw new Error('price is above the buyer\'s maxSats');
  if (open.rail === 'free' && priceSats !== 0) throw new Error('the free rail has no price');
  if (open.rail === 'lightning' && priceSats < 1) throw new Error('the lightning rail needs a price');
  if (open.rail !== 'lightning' && params.invoice != null) throw new Error('only the lightning rail carries an invoice');
  const body = {
    type: TYPES.TERMS,
    v: EXCHANGE_VERSION,
    exchangeId: open.exchangeId,
    open: bodyId(open),
    documentId: open.documentId,
    rail: open.rail,
    buyer: open.buyer,
    seller: xOnlyFromPriv(sellerPriv),
    blobs,
    priceSats,
    paymentHashHex: hexOf('paymentHashHex', sealed.paymentHashHex, 32),
    expiresAt: params.expiresAt != null ? Math.min(timeOf('expiresAt', params.expiresAt), open.expiresAt) : open.expiresAt
  };
  if (params.refundLocktime != null) body.refundLocktime = satsOf('refundLocktime', params.refundLocktime);
  if (open.rail === 'lightning') {
    lightningInvoiceOf(params.invoice, body);
    body.invoice = String(params.invoice).trim();
  }
  return signBody(body, sellerPriv);
}

/**
 * Buyer: check terms against the open it sent.
 * @param {Object} body
 * @param {Object} options `{ open, seller?, now?, network? }` — `seller` pins the expected x-only key;
 *   `network` pins a lightning invoice's network
 * @returns {{ ok: boolean, terms: (Object|undefined), id: (string|undefined), error: (string|undefined) }}
 */
function readTerms (body, options = {}) {
  try {
    const open = options.open;
    if (!open) return fail('terms are read against their open');
    if (!body || body.type !== TYPES.TERMS || Number(body.v) !== EXCHANGE_VERSION) return fail('not DocumentExchangeTerms');
    const blobs = Array.isArray(body.blobs) ? body.blobs.map((b) => ({
      index: Number(b.index),
      size: satsOf('size', b.size),
      blobHashHex: hexOf('blobHashHex', b.blobHashHex, 32),
      iv: hexOf('iv', b.iv, IV_BYTES)
    })) : [];
    const terms = {
      type: TYPES.TERMS,
      v: EXCHANGE_VERSION,
      exchangeId: hexOf('exchangeId', body.exchangeId, 32),
      open: hexOf('open', body.open, 32),
      documentId: documentIdOf(body.documentId),
      rail: railOf(body.rail),
      buyer: xOnlyOf('buyer', body.buyer),
      seller: xOnlyOf('seller', body.seller),
      blobs,
      priceSats: satsOf('priceSats', body.priceSats),
      paymentHashHex: hexOf('paymentHashHex', body.paymentHashHex, 32),
      expiresAt: timeOf('expiresAt', body.expiresAt),
      signature: String(body.signature || '').toLowerCase()
    };
    if (body.refundLocktime != null) terms.refundLocktime = satsOf('refundLocktime', body.refundLocktime);
    if (body.invoice != null) terms.invoice = String(body.invoice);
    if (terms.exchangeId !== open.exchangeId || terms.open !== bodyId(open)) return fail('the terms answer another open');
    if (terms.documentId !== open.documentId || terms.rail !== open.rail || terms.buyer !== open.buyer) return fail('the terms change the open');
    if (blobs.length !== open.blobs.length || blobs.some((b, i) => b.index !== open.blobs[i])) return fail('the terms cover other blobs');
    if (terms.priceSats > open.maxSats) return fail('the price is above maxSats');
    if (terms.rail === 'free' && terms.priceSats !== 0) return fail('the free rail has no price');
    if (terms.rail !== 'lightning' && terms.invoice != null) return fail('only the lightning rail carries an invoice');
    if (terms.rail === 'lightning') {
      if (terms.priceSats < 1) return fail('the lightning rail needs a price');
      lightningInvoiceOf(terms.invoice, Object.assign({ network: options.network }, terms));
    }
    if (terms.expiresAt > open.expiresAt) return fail('the terms outlive the open');
    const now = options.now != null ? Number(options.now) : Date.now();
    if (terms.expiresAt <= now) return fail('the terms have expired');
    if (options.seller && xOnlyOf('seller', options.seller) !== terms.seller) return fail('the terms are from another seller');
    if (!verifyBody(terms, terms.seller)) return fail('bad seller signature');
    return { ok: true, terms, id: bodyId(terms) };
  } catch (err) {
    return fail(err.message);
  }
}

/**
 * Buyer: tell the seller how it paid.
 * @param {Object} params `{ terms, txid?, vout?, channelId?, htlcId?, creditRef? }`
 * @param {Buffer|string|Key} buyerPriv
 * @returns {Object} signed `DocumentExchangeFunded`
 */
function createFunded (params = {}, buyerPriv) {
  const terms = params.terms;
  if (!terms || terms.type !== TYPES.TERMS) throw new Error('funded needs the terms it pays');
  const body = { type: TYPES.FUNDED, v: EXCHANGE_VERSION, exchangeId: terms.exchangeId, terms: bodyId(terms), rail: terms.rail };
  if (params.txid != null) body.txid = hexOf('txid', params.txid, 32);
  if (params.vout != null) body.vout = satsOf('vout', params.vout);
  if (params.channelId != null) body.channelId = String(params.channelId).slice(0, 128);
  if (params.htlcId != null) body.htlcId = String(params.htlcId).slice(0, 128);
  if (params.creditRef != null) body.creditRef = String(params.creditRef).slice(0, 128);
  return signBody(body, buyerPriv);
}

/**
 * Seller: read a funded notice. The seller still checks the payment itself.
 * @param {Object} body
 * @param {Object} options `{ terms }`
 * @returns {{ ok: boolean, funded: (Object|undefined), error: (string|undefined) }}
 */
function readFunded (body, options = {}) {
  const terms = options.terms;
  if (!terms) return fail('funded is read against its terms');
  if (!body || body.type !== TYPES.FUNDED || Number(body.v) !== EXCHANGE_VERSION) return fail('not DocumentExchangeFunded');
  if (body.exchangeId !== terms.exchangeId || body.terms !== bodyId(terms) || body.rail !== terms.rail) return fail('funded names other terms');
  if (!verifyBody(body, terms.buyer)) return fail('bad buyer signature');
  return { ok: true, funded: Object.assign({}, body) };
}

/**
 * Seller: reveal the exchange secret (after payment, or first on the credit and free rails).
 * @param {Object} params `{ terms, secretHex }`
 * @param {Buffer|string|Key} sellerPriv
 * @returns {Object} signed `DocumentExchangeReveal`
 */
function createReveal (params = {}, sellerPriv) {
  const terms = params.terms;
  if (!terms || terms.type !== TYPES.TERMS) throw new Error('reveal needs its terms');
  const secretHex = hexOf('secretHex', params.secretHex, 32);
  if (sha256(Buffer.from(secretHex, 'hex')).toString('hex') !== terms.paymentHashHex) throw new Error('secret does not match the payment hash');
  return signBody({ type: TYPES.REVEAL, v: EXCHANGE_VERSION, exchangeId: terms.exchangeId, terms: bodyId(terms), secretHex }, sellerPriv);
}

/**
 * Buyer: read a reveal. The secret must hash to the terms' payment hash.
 * @param {Object} body
 * @param {Object} options `{ terms }`
 * @returns {{ ok: boolean, secretHex: (string|undefined), error: (string|undefined) }}
 */
function readReveal (body, options = {}) {
  const terms = options.terms;
  if (!terms) return fail('reveal is read against its terms');
  if (!body || body.type !== TYPES.REVEAL || Number(body.v) !== EXCHANGE_VERSION) return fail('not DocumentExchangeReveal');
  if (body.exchangeId !== terms.exchangeId || body.terms !== bodyId(terms)) return fail('reveal names other terms');
  let secretHex;
  try { secretHex = hexOf('secretHex', body.secretHex, 32); } catch (err) { return fail(err.message); }
  if (sha256(Buffer.from(secretHex, 'hex')).toString('hex') !== terms.paymentHashHex) return fail('secret does not match the payment hash');
  if (!verifyBody(body, terms.seller)) return fail('bad seller signature');
  return { ok: true, secretHex };
}

/**
 * Either side: end an exchange early.
 * @param {Object} params `{ exchangeId, reason? }`
 * @param {Buffer|string|Key} priv
 * @returns {Object} signed `DocumentExchangeAbort`
 */
function createAbort (params = {}, priv) {
  return signBody({
    type: TYPES.ABORT,
    v: EXCHANGE_VERSION,
    exchangeId: hexOf('exchangeId', params.exchangeId, 32),
    from: xOnlyFromPriv(priv),
    reason: String(params.reason || '').slice(0, MAX_REASON_LENGTH)
  }, priv);
}

/**
 * @param {Object} body
 * @param {Object} options `{ exchangeId, from }` — `from` is the counterparty's x-only key
 * @returns {{ ok: boolean, reason: (string|undefined), error: (string|undefined) }}
 */
function readAbort (body, options = {}) {
  if (!body || body.type !== TYPES.ABORT || Number(body.v) !== EXCHANGE_VERSION) return fail('not DocumentExchangeAbort');
  if (options.exchangeId && body.exchangeId !== options.exchangeId) return fail('abort names another exchange');
  if (options.from && body.from !== options.from) return fail('abort is not from the counterparty');
  if (!verifyBody(body, body.from)) return fail('bad signature');
  return { ok: true, reason: String(body.reason || '') };
}

/**
 * Check a fraud claim: the seller signed terms committing to a blob hash and
 * a payment hash, the secret hashes to that payment hash, the ciphertext
 * hashes to that blob hash, and yet it does not open. Anyone can run it.
 * @param {Object} evidence `{ terms (signed), secretHex, index, ciphertext }`
 * @returns {{ ok: boolean, fraud: boolean, error: (string|undefined) }}
 */
function verifyFraud (evidence = {}) {
  const terms = evidence.terms;
  if (!terms || terms.type !== TYPES.TERMS || !verifyBody(terms, terms.seller)) return { ok: false, fraud: false, error: 'terms are not signed by their seller' };
  let secretHex;
  try { secretHex = hexOf('secretHex', evidence.secretHex, 32); } catch (err) { return { ok: false, fraud: false, error: err.message }; }
  if (sha256(Buffer.from(secretHex, 'hex')).toString('hex') !== terms.paymentHashHex) return { ok: false, fraud: false, error: 'secret does not match the payment hash' };
  const leaf = (terms.blobs || []).find((b) => Number(b.index) === Number(evidence.index));
  if (!leaf) return { ok: false, fraud: false, error: 'the terms do not cover that blob' };
  let ct;
  try { ct = bufferOf(evidence.ciphertext, 'ciphertext'); } catch (err) { return { ok: false, fraud: false, error: err.message }; }
  if (sha256(ct).toString('hex') !== leaf.blobHashHex) return { ok: false, fraud: false, error: 'ciphertext is not the committed blob' };
  try {
    openExchangeBlob({ secretHex, exchangeId: terms.exchangeId, index: leaf.index, iv: leaf.iv, ciphertext: ct });
    return { ok: true, fraud: false };
  } catch (_) {
    return { ok: true, fraud: true };
  }
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

/**
 * One side of one exchange.
 *
 * Buyer: `new → opened → terms → delivered → funded → complete`, or `fraud`,
 * `aborted`, `expired`. On the credit and free rails the secret may arrive
 * before payment (`terms`/`delivered → complete`); a credit buyer then pays
 * and reports it with {@link DocumentExchange#markPaid}.
 *
 * Seller: `new → quoted → funded → revealed → complete`; on the credit and
 * free rails `quoted → revealed → (funded) → complete`.
 *
 * Events: `state` `{ from, to }`, `send` (a body for the counterparty),
 * `deliver` `{ index, ciphertext }` (seller: ciphertext to send),
 * `complete` `{ blobs: [{ index, plaintext }] }` (buyer), `fraud` (buyer).
 */
class DocumentExchange extends EventEmitter {
  /**
   * @param {Object} settings
   * @param {'buyer'|'seller'} settings.role
   * @param {Buffer|string|Key} settings.key this side's signing key (32-byte private)
   * @param {function(): number} [settings.now]
   */
  constructor (settings = {}) {
    super();
    if (settings.role !== 'buyer' && settings.role !== 'seller') throw new Error('role must be buyer or seller');
    this.role = settings.role;
    this._priv = privOf(settings.key);
    this.pubkey = xOnlyFromPriv(this._priv);
    this._now = typeof settings.now === 'function' ? settings.now : () => Date.now();
    // Lightning rail: the network a buyer accepts invoices for (any when unset).
    this._lightningNetwork = settings.lightningNetwork || null;
    this._state = {
      status: 'new',
      open: null,
      terms: null,
      termsId: null,
      secretHex: null,
      funded: null,
      fundingStarted: null,
      paid: false,
      ciphertexts: new Map(),
      plaintexts: null,
      fraud: null,
      reason: null,
      history: []
    };
  }

  get status () { return this._state.status; }
  get exchangeId () { return this._state.open ? this._state.open.exchangeId : null; }
  get open () { return this._state.open; }
  get terms () { return this._state.terms; }
  get paymentHashHex () { return this._state.terms ? this._state.terms.paymentHashHex : null; }
  get priceSats () { return this._state.terms ? this._state.terms.priceSats : null; }
  get counterparty () {
    if (!this._state.open) return null;
    return this.role === 'buyer' ? (this._state.terms ? this._state.terms.seller : null) : this._state.open.buyer;
  }

  /** @private */
  _to (next, detail = {}) {
    const from = this._state.status;
    if (from === next) return;
    const allowed = TRANSITIONS[this.role][from] || [];
    if (!allowed.includes(next)) throw new Error(`exchange cannot go from ${from} to ${next}`);
    this._state.status = next;
    this._state.history.push(Object.assign({ from, to: next, at: this._now() }, detail));
    this.emit('state', { from, to: next });
  }

  /** @private */
  _send (body) {
    this.emit('send', body);
    return body;
  }

  /** @private */
  /**
   * Whether the buyer began funding: a start time is recorded. Compared with
   * `null`, so a clock reading 0 still counts.
   * @private
   */
  _fundingBegun () {
    return this._state.fundingStarted != null;
  }

  _expired () {
    // A buyer whose payment has started (or is recorded) is not expired by
    // the clock: the terms deadline is not proof of a refund. It stays until
    // the secret opens it, fraud, or the host records the refund
    // (`markRefunded`).
    if (this.role === 'buyer' && (this._fundingBegun() || this._state.status === 'funded')) return false;
    // A seller that accepted a funded notice keeps its secret past the terms
    // deadline while its host verifies the payment: the buyer's HTLC is
    // funded, and expiring here would leave the seller unable to reveal or
    // claim it.
    if (this.role === 'seller' && this._state.status === 'funded') return false;
    // A seller on the lightning rail keeps a quote while its node is asked
    // whether the invoice is paid, and while the invoice itself is payable
    // (its expiry runs past the terms deadline by a margin).
    if (this.role === 'seller' && this._state.status === 'quoted' && this._state.terms && this._state.terms.rail === 'lightning') {
      if (this._settling > 0) return false;
      const until = this._invoiceExpiresAtMs();
      if (until != null && until > this._now()) return false;
    }
    const t = this._state.terms || this._state.open;
    return !!(t && t.expiresAt <= this._now());
  }

  /**
   * The lightning invoice's expiry, in milliseconds (null when it cannot be read).
   * @returns {number|null}
   * @private
   */
  _invoiceExpiresAtMs () {
    if (this._invoiceExpiry === undefined) {
      try {
        this._invoiceExpiry = Bolt11.decode(this._state.terms.invoice).expiresAt * 1000;
      } catch (_) {
        this._invoiceExpiry = null;
      }
    }
    return this._invoiceExpiry;
  }

  /**
   * Seller on the lightning rail: the host is asking its node whether the
   * invoice is paid; the quote does not expire until it answers.
   * @param {boolean} on
   */
  holdSettlement (on) {
    this._settling = Math.max(0, (this._settling || 0) + (on ? 1 : -1));
  }

  // ----- buyer -----

  /**
   * Buyer: start an exchange.
   * @param {Object} params see {@link createOpen}
   * @returns {Object} the signed open (also emitted as `send`)
   */
  start (params = {}) {
    if (this.role !== 'buyer') throw new Error('only a buyer opens an exchange');
    const open = createOpen(Object.assign({ now: this._now() }, params), this._priv);
    const read = readOpen(open, { now: this._now() });
    if (!read.ok) throw new Error(read.error);
    this._state.open = read.open;
    this._to('opened');
    return this._send(open);
  }

  /**
   * Buyer: accept terms for the open.
   * @param {Object} body
   * @param {Object} [options] `{ seller }` expected seller key
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  receiveTerms (body, options = {}) {
    if (this.role !== 'buyer' || this._state.status !== 'opened') return fail(`terms are not expected while ${this._state.status}`);
    const read = readTerms(body, { open: this._state.open, seller: options.seller, now: this._now(), network: options.network || this._lightningNetwork || undefined });
    if (!read.ok) return read;
    this._state.terms = read.terms;
    this._state.termsId = read.id;
    this._to('terms');
    return { ok: true };
  }

  /**
   * Buyer: keep one delivered ciphertext when the terms commit to it.
   * @param {Object} blob `{ index, ciphertext }`
   * @returns {{ ok: boolean, delivered: (boolean|undefined), error: (string|undefined) }}
   */
  receiveBlob (blob = {}) {
    if (this.role !== 'buyer' || !['terms', 'delivered'].includes(this._state.status)) return fail(`blobs are not expected while ${this._state.status}`);
    const leaf = this._state.terms.blobs.find((b) => b.index === Number(blob.index));
    if (!leaf) return fail('the terms do not cover that blob');
    let ct;
    try { ct = bufferOf(blob.ciphertext, 'ciphertext'); } catch (err) { return fail(err.message); }
    if (ct.length !== leaf.size || sha256(ct).toString('hex') !== leaf.blobHashHex) return fail('blob does not match the terms');
    this._state.ciphertexts.set(leaf.index, Buffer.from(ct));
    const delivered = this._state.ciphertexts.size === this._state.terms.blobs.length;
    if (delivered && this._state.status === 'terms') this._to('delivered');
    if (delivered && this._state.secretHex && this._state.status !== 'complete') {
      const opened = this._openAll(this._state.secretHex);
      return Object.assign({ delivered }, opened);
    }
    return { ok: true, delivered };
  }

  /** Buyer: every committed ciphertext is held. */
  get delivered () {
    return !!this._state.terms && this._state.ciphertexts.size === this._state.terms.blobs.length;
  }

  /**
   * Buyer: may new funding start now? Every ciphertext is held and the
   * terms' deadline has not passed (an expired exchange expires here, even
   * before `tick`). Call before committing funds. Settling an HTLC already
   * funded is not new funding and does not go through this check.
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  canFund () {
    if (this.role !== 'buyer') return fail('only a buyer funds');
    if (this._fundingBegun()) return fail('funding already started');
    if (this._state.status === 'delivered' && this._expired()) this._to('expired');
    if (this._state.status !== 'delivered') return fail(`cannot fund while ${this._state.status}`);
    return { ok: true };
  }

  /**
   * Buyer: a payment is about to start (checked by {@link canFund}). From
   * here the terms deadline no longer expires the exchange, so a payment
   * that confirms late is still recorded and its secret can still open it.
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  beginFunding () {
    const can = this.canFund();
    if (!can.ok) return can;
    this._state.fundingStarted = this._now();
    return { ok: true };
  }

  /**
   * Buyer: a payment marked with {@link beginFunding} will not happen (no
   * HTLC was offered and none will be), so the exchange can be aborted and
   * expire again. Refused once a payment is recorded.
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  cancelFunding () {
    if (this.role !== 'buyer') return fail('only a buyer funds');
    if (!this._fundingBegun()) return { ok: true };
    if (!['terms', 'delivered'].includes(this._state.status)) return fail(`payment recorded while ${this._state.status}`);
    this._state.fundingStarted = null;
    return { ok: true };
  }

  /** Buyer: a payment has started (see {@link beginFunding}). */
  get fundingStarted () {
    return this._fundingBegun();
  }

  /**
   * Buyer: record the payment and produce the funded notice. Only once every
   * ciphertext is held (pay for nothing you have not checked). A payment
   * begun with {@link beginFunding} is recorded even past the deadline; a
   * new one goes through {@link canFund}.
   * @param {Object} [details] `{ txid?, vout?, channelId?, htlcId?, creditRef? }`
   * @returns {Object} signed funded body (also emitted as `send`)
   */
  markFunded (details = {}) {
    if (this.role !== 'buyer') throw new Error('only a buyer funds');
    if (!this._fundingBegun() || this._state.status !== 'delivered') {
      const can = this.canFund();
      if (!can.ok) throw new Error(can.error);
    }
    const body = createFunded(Object.assign({ terms: this._state.terms }, details), this._priv);
    this._state.funded = body;
    this._to('funded');
    return this._send(body);
  }

  /**
   * Buyer: send the recorded funded notice again (a send that was refused, or
   * a reconnect). The body is the same signed notice.
   * @returns {Object|null} the funded body, or null when none is recorded
   */
  resendFunded () {
    if (this.role !== 'buyer' || this._state.status !== 'funded' || !this._state.funded) return null;
    return this._send(this._state.funded);
  }

  /**
   * Buyer on the credit rail: the secret came first and the blobs opened, so
   * pay now. Records the transfer and sends the funded notice.
   * @param {Object} details `{ creditRef, channelId? }`
   * @returns {Object} signed funded body
   */
  markPaid (details = {}) {
    if (this.role !== 'buyer') throw new Error('only a buyer pays');
    if (this._state.status !== 'complete' || this._state.terms.rail !== 'credit' || this._state.paid) throw new Error('nothing to pay on credit');
    const body = createFunded(Object.assign({ terms: this._state.terms }, details), this._priv);
    this._state.funded = body;
    this._state.paid = true;
    return this._send(body);
  }

  /**
   * Buyer: the secret arrived (reveal body, HTLC claim witness, or channel
   * fulfil). Opens every held ciphertext, or records fraud.
   * @param {Object} input `{ secretHex }` or `{ reveal }` (a signed reveal body)
   * @returns {{ ok: boolean, fraud: (Object|undefined), blobs: (Array|undefined), error: (string|undefined) }}
   */
  receiveSecret (input = {}) {
    if (this.role !== 'buyer') return fail('only a buyer opens');
    const status = this._state.status;
    if (!['terms', 'delivered', 'funded'].includes(status)) return fail(`a secret is not expected while ${status}`);
    let secretHex;
    if (input.reveal) {
      const read = readReveal(input.reveal, { terms: this._state.terms });
      if (!read.ok) return read;
      secretHex = read.secretHex;
    } else {
      try { secretHex = hexOf('secretHex', input.secretHex, 32); } catch (err) { return fail(err.message); }
      if (sha256(Buffer.from(secretHex, 'hex')).toString('hex') !== this._state.terms.paymentHashHex) return fail('secret does not match the payment hash');
    }
    // The secret may come before the last blob (free and credit rails):
    // hold it and open once every committed ciphertext is here.
    if (!this.delivered) {
      this._state.secretHex = secretHex;
      return { ok: true, pending: true };
    }
    return this._openAll(secretHex);
  }

  /** @private */
  _openAll (secretHex) {
    this._state.secretHex = secretHex;
    const out = [];
    for (const leaf of this._state.terms.blobs) {
      const ciphertext = this._state.ciphertexts.get(leaf.index);
      try {
        out.push({ index: leaf.index, plaintext: openExchangeBlob({ secretHex, exchangeId: this._state.terms.exchangeId, index: leaf.index, iv: leaf.iv, ciphertext }) });
      } catch (_) {
        const proof = { terms: Object.assign({}, this._state.terms), secretHex, index: leaf.index, ciphertext: ciphertext.toString('hex') };
        this._state.fraud = proof;
        this._to('fraud', { index: leaf.index });
        this.emit('fraud', proof);
        return { ok: false, fraud: proof, error: `blob ${leaf.index} does not open under the revealed secret` };
      }
    }
    this._state.plaintexts = out;
    this._to('complete');
    this.emit('complete', { exchangeId: this.exchangeId, documentId: this._state.terms.documentId, blobs: out });
    return { ok: true, blobs: out };
  }

  // ----- seller -----

  /**
   * Seller: answer an open with terms, and emit the ciphertexts to deliver.
   * @param {Object} body the buyer's open
   * @param {Object} offer
   * @param {function(number): Buffer} offer.plaintextFor blob index → plaintext (null when not held)
   * @param {number} offer.priceSats total for the requested blobs (0 on the free rail)
   * @param {number} [offer.refundLocktime]
   * @param {number} [offer.expiresAt]
   * @param {string} [offer.secret] fixed secret: the preimage the lightning
   *   rail's invoice is locked to (random otherwise; fixed in tests)
   * @param {string} [offer.invoice] BOLT11 locked to `SHA256(offer.secret)` (lightning rail)
   * @returns {{ ok: boolean, terms: (Object|undefined), deliveries: (Array|undefined), error: (string|undefined) }}
   */
  quote (body, offer = {}) {
    if (this.role !== 'seller' || this._state.status !== 'new') return fail(`cannot quote while ${this._state.status}`);
    const read = readOpen(body, { now: this._now() });
    if (!read.ok) return read;
    const open = read.open;
    const plaintexts = [];
    for (const index of open.blobs) {
      const plaintext = typeof offer.plaintextFor === 'function' ? offer.plaintextFor(index) : null;
      if (!plaintext) return fail(`blob ${index} is not held`);
      plaintexts.push({ index, plaintext });
    }
    let terms;
    let sealed;
    try {
      sealed = sealExchange({ exchangeId: open.exchangeId, blobs: plaintexts, secret: offer.secret });
      terms = createTerms({ open, sealed, priceSats: offer.priceSats, refundLocktime: offer.refundLocktime, expiresAt: offer.expiresAt, invoice: offer.invoice }, this._priv);
    } catch (err) {
      return fail(err.message);
    }
    this._state.open = open;
    this._state.terms = Object.assign({}, terms);
    this._state.termsId = bodyId(terms);
    this._state.secretHex = sealed.secretHex;
    this._to('quoted');
    this._send(terms);
    const deliveries = sealed.blobs.map((b) => ({ exchangeId: open.exchangeId, index: b.index, ciphertext: b.ciphertext }));
    const undelivered = this._deliver(deliveries);
    // Free: the secret goes with the blobs, once they all went out.
    if (open.rail === 'free' && !undelivered.length) this.reveal();
    return { ok: true, terms, deliveries, undelivered: undelivered.map((d) => d.index) };
  }

  /**
   * Emit `deliver` for each ciphertext. A listener that could not send one
   * sets `sent = false` on it; those stay pending for {@link redeliver}.
   * @private
   * @param {Object[]} deliveries
   * @returns {Object[]} the refused deliveries
   */
  _deliver (deliveries) {
    const refused = [];
    for (const d of deliveries) {
      this.emit('deliver', d);
      if (d.sent === false) refused.push({ exchangeId: d.exchangeId, index: d.index, ciphertext: d.ciphertext });
    }
    this._undelivered = refused;
    return refused;
  }

  /**
   * Seller: resend ciphertexts a connection refused. On the free rail the
   * secret follows once every blob has gone out. A credit exchange that
   * revealed (or completed) with a blob still unsent resends only the blob:
   * no second reveal, and its settlement state does not change.
   * @returns {{ ok: boolean, undelivered: (number[]|undefined), error: (string|undefined) }}
   */
  redeliver () {
    if (this.role !== 'seller') return fail('only a seller delivers');
    const pendingAfterReveal = ['revealed', 'complete'].includes(this._state.status) && this._undelivered && this._undelivered.length;
    if (!['quoted', 'funded'].includes(this._state.status) && !pendingAfterReveal) {
      return fail(`cannot deliver while ${this._state.status}`);
    }
    const pending = (this._undelivered || []).map((d) => ({ exchangeId: d.exchangeId, index: d.index, ciphertext: d.ciphertext }));
    if (!pending.length) return { ok: true, undelivered: [] };
    const left = this._deliver(pending);
    if (!left.length && this._state.open && this._state.open.rail === 'free' && this._state.status === 'quoted') this.reveal();
    return { ok: !left.length, undelivered: left.map((d) => d.index), error: left.length ? 'delivery refused' : undefined };
  }

  /**
   * Indices of ciphertexts a connection refused and that await {@link redeliver}.
   * @type {number[]}
   */
  get undelivered () {
    return (this._undelivered || []).map((d) => d.index);
  }

  /**
   * Seller: the buyer reports payment. The host verifies the payment (L1,
   * channel, or credit ledger) before calling {@link DocumentExchange#reveal}.
   * @param {Object} body signed funded notice
   * @returns {{ ok: boolean, funded: (Object|undefined), error: (string|undefined) }}
   */
  receiveFunded (body) {
    if (this.role !== 'seller' || !['quoted', 'revealed'].includes(this._state.status)) return fail(`funded is not expected while ${this._state.status}`);
    const read = readFunded(body, { terms: this._state.terms });
    if (!read.ok) return read;
    this._state.funded = read.funded;
    // Lightning: the notice is a claim. Only the seller's own node saying
    // the invoice is paid moves the exchange (settleLightning).
    if (this._state.terms.rail === 'lightning') return read;
    // Credit: the secret went first. A signed notice says who claims to have
    // paid, not that the transfer happened: the exchange stays `revealed`
    // until the host confirms the ledger transfer (confirmCredit).
    if (this._state.status !== 'revealed') this._to('funded');
    return read;
  }

  /**
   * Seller on the lightning rail: the host's Lightning node reports the
   * terms' invoice paid (which already released `S` to the buyer through
   * the network). Records the payment and sends a signed reveal as well, so
   * a buyer that lost the payment result can still open its ciphertexts.
   * @returns {Object} signed reveal (also emitted as `send`)
   */
  settleLightning () {
    if (this.role !== 'seller' || !this._state.terms || this._state.terms.rail !== 'lightning') throw new Error('not a lightning exchange');
    if (this._state.status === 'quoted') this._to('funded', { rail: 'lightning' });
    // Settled already: send the same reveal again (a buyer that lost its
    // payment result, or a refused write), without settling twice.
    if (this._state.status === 'complete' && this._lastReveal) return this._send(this._lastReveal);
    return this.reveal();
  }

  /**
   * Seller on the credit rail: the host's ledger shows the buyer's transfer
   * for this exchange; the exchange completes.
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  confirmCredit () {
    if (this.role !== 'seller' || this._state.status !== 'revealed' || !this._state.terms || this._state.terms.rail !== 'credit') {
      return fail(`no credit to confirm while ${this._state.status}`);
    }
    this._to('complete');
    return { ok: true };
  }

  /**
   * Seller: release the secret to the buyer. After payment on the htlc,
   * channel and lightning rails; at once on credit (pay after verify) and free.
   * @returns {Object} signed reveal (also emitted as `send`)
   */
  reveal () {
    if (this.role !== 'seller') throw new Error('only a seller reveals');
    const status = this._state.status;
    const rail = this._state.terms && this._state.terms.rail;
    const early = status === 'quoted' && (rail === 'credit' || rail === 'free');
    if (status !== 'funded' && !early) throw new Error(`cannot reveal while ${status}`);
    const body = createReveal({ terms: this._state.terms, secretHex: this._state.secretHex }, this._priv);
    this._lastReveal = body;
    this._to('revealed');
    if (rail === 'free' || (status === 'funded')) this._to('complete');
    return this._send(body);
  }

  /**
   * Seller: the HTLC preimage for this exchange (to claim on chain or fulfil
   * a channel HTLC, which reveals it to the buyer). Only after funding.
   * @returns {string|null}
   */
  preimage () {
    if (this.role !== 'seller' || !['funded', 'revealed', 'complete'].includes(this._state.status)) return null;
    return this._state.secretHex;
  }

  // ----- either side -----

  /**
   * End the exchange (sends a signed abort).
   * @param {string} [reason]
   * @returns {Object|null} abort body, or null when already finished
   */
  abort (reason = '') {
    const allowed = TRANSITIONS[this.role][this._state.status] || [];
    if (!allowed.includes('aborted') || !this.exchangeId) return null;
    // A buyer's payment is under way: keep the ciphertexts its secret opens.
    if (this.role === 'buyer' && this._fundingBegun()) return null;
    const body = createAbort({ exchangeId: this.exchangeId, reason }, this._priv);
    this._state.reason = String(reason || '');
    this._to('aborted', { reason: this._state.reason });
    return this._send(body);
  }

  /**
   * The counterparty aborted.
   * @param {Object} body
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  receiveAbort (body) {
    const read = readAbort(body, { exchangeId: this.exchangeId, from: this.counterparty || (this.role === 'seller' && this._state.open ? this._state.open.buyer : null) });
    if (!read.ok) return read;
    const allowed = TRANSITIONS[this.role][this._state.status] || [];
    if (!allowed.includes('aborted')) return fail(`cannot abort while ${this._state.status}`);
    if (this.role === 'buyer' && this._fundingBegun()) return fail('payment under way: kept until it settles');
    this._state.reason = read.reason;
    this._to('aborted', { reason: read.reason, by: 'counterparty' });
    return { ok: true };
  }

  /**
   * Buyer: the host refunded (or gave up) the payment for this exchange, so
   * its ciphertexts can go. Ends a funded exchange, or one whose funding had
   * started.
   * @returns {{ ok: boolean, error: (string|undefined) }}
   */
  markRefunded () {
    if (this.role !== 'buyer') return fail('only a buyer refunds');
    const status = this._state.status;
    if (status !== 'funded' && !(status === 'delivered' && this._fundingBegun())) return fail(`nothing to refund while ${status}`);
    this._to('expired', { reason: 'refunded' });
    // Refunded: the secret will never open these; keep only the metadata.
    this._state.ciphertexts = new Map();
    return { ok: true };
  }

  /**
   * Expire an exchange past its terms (or open) deadline. A buyer whose
   * payment has started does not expire here; the host ends it with
   * {@link markRefunded} once the HTLC is refunded.
   * @returns {boolean} whether it expired now
   */
  tick () {
    const allowed = TRANSITIONS[this.role][this._state.status] || [];
    if (!allowed.includes('expired') || !this._expired()) return false;
    this._to('expired');
    return true;
  }

  /**
   * Persistable state: status, open, terms, funded and paid records, the
   * seller's secret, and the buyer's ciphertexts (hex), with fraud, reason
   * and history. No plaintexts. Store it as sensitive: the seller's secret
   * opens the buyer's ciphertexts.
   * @returns {Object}
   */
  export () {
    return {
      role: this.role,
      status: this._state.status,
      open: this._state.open,
      terms: this._state.terms,
      secretHex: this._state.secretHex,
      funded: this._state.funded,
      fundingStarted: this._fundingBegun() ? this._state.fundingStarted : null,
      paid: this._state.paid,
      ciphertexts: [...this._state.ciphertexts.entries()].map(([index, ct]) => ({ index, ciphertext: ct.toString('hex') })),
      fraud: this._state.fraud,
      reason: this._state.reason,
      history: this._state.history.slice(),
      // Seller: ciphertexts a connection refused, as sent (resealing would
      // change the hashes the signed terms commit to).
      undelivered: (this._undelivered || []).map((d) => ({ index: d.index, ciphertext: Buffer.from(d.ciphertext).toString('hex') })),
      // The reveal already sent. Restoring these bytes lets a restarted
      // seller resend it; re-signing is only the fallback.
      lastReveal: this._lastReveal && this._lastReveal.type === TYPES.REVEAL ? this._lastReveal : null
    };
  }

  /**
   * Restore from {@link DocumentExchange#export}.
   * @param {Object} data
   * @param {Object} settings `{ key, now? }`
   * @returns {DocumentExchange}
   */
  static import (data = {}, settings = {}) {
    const ex = new DocumentExchange(Object.assign({}, settings, { role: data.role }));
    const states = data.role === 'buyer' ? BUYER_STATES : SELLER_STATES;
    if (!states.includes(data.status)) throw new Error('unknown exchange status');
    Object.assign(ex._state, {
      status: data.status,
      open: data.open || null,
      terms: data.terms || null,
      termsId: data.terms ? bodyId(data.terms) : null,
      secretHex: data.secretHex || null,
      funded: data.funded || null,
      fundingStarted: data.fundingStarted != null && Number.isFinite(Number(data.fundingStarted)) ? Number(data.fundingStarted) : null,
      paid: !!data.paid,
      ciphertexts: new Map((data.ciphertexts || []).map((c) => [Number(c.index), Buffer.from(c.ciphertext, 'hex')])),
      fraud: data.fraud || null,
      reason: data.reason || null,
      history: Array.isArray(data.history) ? data.history.slice() : []
    });
    // The reveal that was sent, unchanged. A seller that already revealed
    // and has no saved reveal re-signs one, so settleLightning can resend
    // after a restart instead of calling reveal() on a completed exchange.
    if (data.role === 'seller' && data.lastReveal && data.lastReveal.type === TYPES.REVEAL && ex._state.terms && verifyBody(data.lastReveal, ex._state.terms.seller)) {
      ex._lastReveal = data.lastReveal;
    } else if (data.role === 'seller' && (data.status === 'revealed' || data.status === 'complete') && ex._state.terms && ex._state.secretHex && ex._priv) {
      ex._lastReveal = createReveal({ terms: ex._state.terms, secretHex: ex._state.secretHex }, ex._priv);
    }
    if (data.role === 'seller' && Array.isArray(data.undelivered) && data.undelivered.length) {
      const exchangeId = ex.exchangeId;
      const blobs = ex._state.open && Array.isArray(ex._state.open.blobs) ? ex._state.open.blobs : [];
      ex._undelivered = data.undelivered
        .filter((d) => d && blobs.includes(Number(d.index)) && typeof d.ciphertext === 'string' && d.ciphertext.length > 0 && d.ciphertext.length % 2 === 0 && /^[0-9a-f]+$/i.test(d.ciphertext))
        .map((d) => ({ exchangeId, index: Number(d.index), ciphertext: Buffer.from(d.ciphertext, 'hex') }));
    }
    return ex;
  }

  /** Public view: never the secret or the bytes. */
  toJSON () {
    return {
      role: this.role,
      status: this._state.status,
      exchangeId: this.exchangeId,
      documentId: this._state.open ? this._state.open.documentId : null,
      blobs: this._state.open ? this._state.open.blobs.slice() : [],
      rail: this._state.open ? this._state.open.rail : null,
      priceSats: this.priceSats,
      paymentHashHex: this.paymentHashHex,
      counterparty: this.counterparty
    };
  }
}

DocumentExchange.VERSION = EXCHANGE_VERSION;
DocumentExchange.TAG = EXCHANGE_TAG;
DocumentExchange.TYPES = TYPES;
DocumentExchange.RAILS = RAILS;
DocumentExchange.MAX_INVOICE_LENGTH = MAX_INVOICE_LENGTH;
DocumentExchange.BUYER_STATES = BUYER_STATES;
DocumentExchange.SELLER_STATES = SELLER_STATES;
DocumentExchange.TRANSITIONS = TRANSITIONS;
DocumentExchange.MAX_EXCHANGE_BLOBS = MAX_EXCHANGE_BLOBS;
DocumentExchange.MAX_EXCHANGE_TTL_MS = MAX_EXCHANGE_TTL_MS;
DocumentExchange.signingString = signingString;
DocumentExchange.bodyId = bodyId;
DocumentExchange.blobKey = blobKey;
DocumentExchange.sealExchange = sealExchange;
DocumentExchange.openExchangeBlob = openExchangeBlob;
DocumentExchange.createOpen = createOpen;
DocumentExchange.readOpen = readOpen;
DocumentExchange.createTerms = createTerms;
DocumentExchange.readTerms = readTerms;
DocumentExchange.createFunded = createFunded;
DocumentExchange.readFunded = readFunded;
DocumentExchange.createReveal = createReveal;
DocumentExchange.readReveal = readReveal;
DocumentExchange.createAbort = createAbort;
DocumentExchange.readAbort = readAbort;
DocumentExchange.verifyFraud = verifyFraud;

module.exports = DocumentExchange;
