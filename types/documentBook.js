'use strict';

/**
 * @fileoverview Ranked, locally-held document / blob offer book with
 * per-provider telemetry. The book is the consumer-side "chunk index":
 * blob hash → ranked providers, where ranking folds in locally measured
 * inventory round-trip time, delivery outcomes, refunds, and fraud-proof
 * penalties. Nothing here is gossiped — reputation is local (see
 * `docs/L1_DOCUMENT_EXCHANGE.md`); `exportTelemetry()` is shaped so the
 * record could be signed and shared later without migration.
 *
 * The module also carries the rest of the document market around the book:
 * purchase session records (`createDocumentPurchaseSession`), private
 * `DocumentRequest` relay fees (`buildForwardedDocumentRequest`), and
 * inventory paging (`paginateInventoryItems`) for the sell side.
 */

const crypto = require('crypto');
const { contentHashHexFromObject } = require('../functions/documentPaymentHash');
const { stableStringify, jsonSafe } = require('../functions/fabricCanonicalJson');
const Document = require('./document');
const { sealDiscovery, openDiscovery } = Document;
const {
  INVENTORY_RESPONSE_PAGE_BYTES,
  MAX_DOCUMENT_BLOBS,
  MAX_DOCUMENT_ID_LENGTH,
  DOCUMENT_BID_MAX_TTL_SECONDS
} = require('../constants');
const Book = require('./book');
const Htlc = require('./htlc');
const Key = require('./key');
const Message = require('./message');

/**
 * Wire type of a chunk bid.
 * @private
 */
const BID_TYPE = 'P2P_DOCUMENT_BID';
/**
 * Wire type of a seller's answer to a bid.
 * @private
 */
const ASK_TYPE = 'P2P_DOCUMENT_ASK';
/**
 * Bid lifetime when the buyer names none.
 * @private
 */
const DEFAULT_BID_TTL_SECONDS = 10 * 60;
/**
 * Clock difference tolerated between peers when checking how far ahead a bid expires.
 * @private
 */
const BID_CLOCK_SKEW_SECONDS = 2 * 60;

/**
 * Default ranking weights (sum to 1).
 * @private
 */
const DEFAULT_WEIGHTS = Object.freeze({
  price: 45 / 100,
  latency: 25 / 100,
  peerScore: 1 / 5,
  completeness: 1 / 10
});

/**
 * Telemetry record schema version.
 * @private
 */
const TELEMETRY_VERSION = 2;
/**
 * Canonical `type` for an exported telemetry record.
 * @private
 */
const TELEMETRY_TYPE = 'ProviderTelemetry';
/**
 * Score for a provider with no observations.
 * @private
 */
const SCORE_UNKNOWN = 0;
/**
 * Maximum provider score.
 * @private
 */
const SCORE_MAX = 1000;
/**
 * A provider seen only in inventories ranks below a neutral record (500).
 * @private
 */
const SCORE_INVENTORY_ONLY = 250;
/**
 * Providers tracked before the least recently updated unpenalized one is evicted.
 * @private
 */
const MAX_PROVIDERS = 10000;
/**
 * Offer rows held before the oldest is evicted.
 * @private
 */
const MAX_OFFERS = 100000;
/**
 * Fraud-proof evidence ids remembered for dedupe.
 * @private
 */
const MAX_EVIDENCE = 10000;
const COUNTERS = ['inventories', 'deliveries', 'failures', 'refunds', 'penalties', 'bytesDelivered'];
/**
 * Each extra gossip hop counts as this many milliseconds of latency.
 * @private
 */
const HOP_PENALTY_MS = 50;

/**
 * Stable key for one offer row.
 * @param {object} row
 * @returns {string}
 * @private
 */
function offerKey (row) {
  const blob = row.blobIndex != null ? String(row.blobIndex) : 'all';
  return `${row.documentId}|${blob}|${row.sellerId || row.sellerAddress || ''}`;
}

/**
 * @private
 * @param {number} prev
 * @param {number} next
 * @param {number} alpha
 * @returns {number}
 */
function ewma (prev, next, alpha) {
  if (!Number.isFinite(prev) || prev <= 0) return next;
  return (alpha * next) + ((1 - alpha) * prev);
}

/**
 * @private
 * @param {string} v
 * @returns {string|null}
 */
function hex64 (v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

/**
 * @private
 * @param {string} v compressed or x-only hex
 * @returns {string|null} x-only hex
 */
function xOnlyKey (v) {
  const s = String(v || '').trim().toLowerCase();
  if (/^(02|03)[0-9a-f]{64}$/.test(s)) return s.slice(2);
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

/**
 * non-negative safe integer, else 0
 * @private
 */
function count (v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * An advertised price in whole sats: missing is free; anything that is not a
 * finite amount from 0 to `Number.MAX_SAFE_INTEGER` is NaN, and the row is
 * refused (a price of `1e999` or `-1e15` would otherwise skew every ranking).
 * @private
 */
function priceOf (v) {
  if (v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? Math.floor(n) : NaN;
}

/**
 * unix seconds, from `now` (seconds) or the clock
 * @private
 */
function nowSeconds (now) {
  return now != null && Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Math.floor(Date.now() / 1000);
}

/**
 * a decoded u64 as a safe integer, else null
 * @private
 */
function safeInteger (v) {
  if (typeof v === 'bigint') return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * a decoded bytes32 as hex, or null when all zero (an open selector)
 * @private
 */
function selectorHex (buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 32 || buf.equals(Buffer.alloc(32))) return null;
  return buf.toString('hex');
}

/** Prefix on a bid or ask `document` string whose selectors are sealed. */
const DISCOVERY_PREFIX = 'fsk1:';

/**
 * Private key bytes from a Key, a Buffer, or hex.
 * @param {*} key
 * @returns {Buffer|string|null}
 * @private
 */
function privateOf (key) {
  if (key == null) return null;
  if (Buffer.isBuffer(key) || typeof key === 'string') return key;
  return key.private || null;
}

/**
 * `fsk1:` token sealing the document id, tree, and leaf to one recipient.
 * @param {Object} opts
 * @returns {string}
 * @private
 */
function discoveryDocument (opts) {
  const recipient = Key.pubkeyCompressed(opts.recipientPubkey);
  if (!recipient) throw new Error('recipient pubkey required');
  const sealed = sealDiscovery({
    senderPrivateKey: opts.senderPrivateKey,
    recipientPubkey: recipient,
    documentId: opts.documentId,
    merkleRootHex: opts.merkleRootHex,
    blobHashHex: opts.blobHashHex,
    blobIndex: opts.blobIndex
  });
  return DISCOVERY_PREFIX + sealed.token;
}

/**
 * Open a discovery document field. Not a party, or no key, leaves it sealed.
 * @param {string} documentField
 * @param {*} key
 * @returns {{ ok: true, documentId: string, merkleRootHex: (string|null), blobHashHex: (string|null), blobIndex: number, senderPubkey: string } | { ok: false, sealed: true }}
 * @private
 */
function readDiscovery (documentField, key) {
  if (typeof documentField !== 'string' || !documentField.startsWith(DISCOVERY_PREFIX)) return null;
  const priv = privateOf(key);
  if (!priv) return { ok: false, sealed: true };
  const opened = openDiscovery({ token: documentField.slice(DISCOVERY_PREFIX.length), privateKey: priv });
  if (opened.error === 'invalid discovery blobIndex') return opened;
  if (!opened.ok) return { ok: false, sealed: true };
  return opened;
}

/**
 * a Message from a Message or raw frame, else null
 * @private
 */
function asMessage (message) {
  if (message instanceof Message) return message;
  if (Buffer.isBuffer(message) || message instanceof Uint8Array) {
    try { return Message.fromBuffer(Buffer.from(message)); } catch (_) { return null; }
  }
  return null;
}

/**
 * a wire document id: 1..MAX_DOCUMENT_ID_LENGTH characters after trim
 * @private
 */
function documentIdOf (v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length > 0 && s.length <= MAX_DOCUMENT_ID_LENGTH ? s : null;
}

/**
 * an advertised blob total in [1, MAX_DOCUMENT_BLOBS], else null
 * @private
 */
function blobTotalOf (v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_DOCUMENT_BLOBS ? n : null;
}

/**
 * a ranking input clamped to [0, MAX_SAFE_INTEGER] (NaN is 0)
 * @private
 */
function rankInput (v) {
  const n = Number(v);
  if (Number.isNaN(n) || n <= 0) return 0;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

/**
 * @private
 * @param {object} record telemetry record (its `hash` field is ignored)
 * @returns {string}
 */
function telemetryHash (record) {
  const body = Object.assign({}, record);
  delete body.hash;
  return crypto.createHash('sha256').update(stableStringify(jsonSafe(body))).digest('hex');
}

class DocumentBook extends Book {
  /**
   * @param {Object} [settings]
   * @param {number} [settings.alpha=0.3] EWMA smoothing for latencies
   * @param {number} [settings.hopPenaltyMs=50] latency added per gossip hop
   * @param {Object} [settings.weights] ranking weight overrides
   * @param {number} [settings.maxProviders=10000] tracked providers (LRU over unpenalized ones)
   * @param {number} [settings.maxOffers=100000] offer rows (oldest evicted)
   * @param {string} [settings.nodeId] stamped on exported telemetry; imports from another node are refused
   * @param {Function} [settings.verifyOfferLeaves] `({ merkleRootHex, blobs, blobTotal }) → boolean|null|{ ok }`
   */
  constructor (settings = {}) {
    super(Object.assign({
      alpha: 0.3,
      hopPenaltyMs: HOP_PENALTY_MS,
      weights: DEFAULT_WEIGHTS,
      maxProviders: MAX_PROVIDERS,
      maxOffers: MAX_OFFERS,
      nodeId: null,
      verifyOfferLeaves: null
    }, settings));
    /**
     * sellerId → provider telemetry
     * @type {Map<string, object>}
     */
    this._providers = new Map();
    /**
     * x-only key → `{ penalties, lastPenaltyKind }` (never cleared)
     * @type {Map<string, object>}
     */
    this._keyPenalties = new Map();
    /**
     * sellerId → x-only AMP signer keys seen on its offers
     * @type {Map<string, Set<string>>}
     */
    this._sellerKeys = new Map();
    /**
     * fraud-proof evidence ids already counted
     * @type {Set<string>}
     */
    this._evidence = new Set();
  }

  /** @returns {number} offer rows held before the oldest is evicted */
  get capacity () {
    return this.settings.maxOffers;
  }

  // ---------------------------------------------------------------------
  // Telemetry (local only)
  // ---------------------------------------------------------------------

  /**
   * @private
   * @param {string} sellerId
   * @returns {object}
   */
  _stats (sellerId) {
    const id = String(sellerId || '').trim();
    if (!id) return null;
    let s = this._providers.get(id);
    if (!s) {
      if (this._providers.size >= this.settings.maxProviders && !this._evictProvider()) return null;
      s = {
        sellerId: id,
        inventoryLatencyMs: 0,
        deliveryLatencyMs: 0,
        inventories: 0,
        deliveries: 0,
        failures: 0,
        refunds: 0,
        penalties: 0,
        bytesDelivered: 0,
        hops: 0,
        lastPenaltyKind: null,
        updatedAt: 0
      };
      this._providers.set(id, s);
    }
    return s;
  }

  /**
   * Drop the least recently updated provider that carries no penalty.
   * @private
   * @returns {boolean} whether room was made
   */
  _evictProvider () {
    let victim = null;
    for (const s of this._providers.values()) {
      if (this._penaltiesFor(s.sellerId) > 0) continue;
      if (!victim || s.updatedAt < victim.updatedAt) victim = s;
    }
    if (!victim) return false;
    this._providers.delete(victim.sellerId);
    this._sellerKeys.delete(victim.sellerId);
    return true;
  }

  /**
   * Direct penalties plus penalties on every AMP signer key the seller used.
   * @private
   * @param {string} sellerId
   * @returns {number}
   */
  _penaltiesFor (sellerId) {
    const id = String(sellerId || '').trim();
    const s = this._providers.get(id);
    let n = s ? count(s.penalties) : 0;
    const keys = this._sellerKeys.get(id);
    if (keys) {
      for (const k of keys) {
        const p = this._keyPenalties.get(k);
        if (p) n += p.penalties;
      }
    }
    return n;
  }

  /**
   * @private
   * @param {string} sellerId
   * @param {string} pubkey AMP signer (compressed or x-only)
   */
  _linkKey (sellerId, pubkey) {
    const key = xOnlyKey(pubkey);
    const id = String(sellerId || '').trim();
    if (!key || !id || !this._providers.has(id)) return;
    if (!this._sellerKeys.has(id)) this._sellerKeys.set(id, new Set());
    const keys = this._sellerKeys.get(id);
    if (keys.size < 16 || keys.has(key)) keys.add(key);
  }

  /**
   * Record an inventory round trip for a provider.
   * @param {string} sellerId
   * @param {number} latencyMs
   * @param {Object} [opts]
   * @param {number} [opts.hops] gossip hops the response travelled
   */
  recordInventoryLatency (sellerId, latencyMs, opts = {}) {
    const s = this._stats(sellerId);
    if (!s) return null;
    const ms = Number(latencyMs);
    if (Number.isFinite(ms) && ms >= 0) {
      s.inventoryLatencyMs = ewma(s.inventoryLatencyMs, ms, this.settings.alpha);
      s.inventories++;
    }
    if (opts.hops != null && Number.isFinite(Number(opts.hops))) {
      s.hops = Math.max(0, Math.round(Number(opts.hops)));
    }
    s.updatedAt = Date.now();
    return s;
  }

  /**
   * Record a delivery outcome (a blob plan or a single blob).
   * @param {string} sellerId
   * @param {Object} outcome
   * @param {boolean} outcome.ok bytes verified against the advertised hash
   * @param {number} [outcome.latencyMs]
   * @param {number} [outcome.bytes]
   */
  recordDelivery (sellerId, outcome = {}) {
    const s = this._stats(sellerId);
    if (!s) return null;
    if (outcome.ok === true) {
      s.deliveries++;
      const b = Number(outcome.bytes);
      if (Number.isFinite(b) && b > 0) s.bytesDelivered += b;
      const ms = Number(outcome.latencyMs);
      if (Number.isFinite(ms) && ms >= 0) {
        s.deliveryLatencyMs = ewma(s.deliveryLatencyMs, ms, this.settings.alpha);
      }
    } else {
      s.failures++;
    }
    s.updatedAt = Date.now();
    return s;
  }

  /**
   * Record that a purchase from this provider ended in an HTLC refund.
   * @param {string} sellerId
   */
  recordRefund (sellerId) {
    const s = this._stats(sellerId);
    if (!s) return null;
    s.refunds++;
    s.updatedAt = Date.now();
    return s;
  }

  /**
   * Record a verified fraud proof against this provider.
   * @param {string} sellerId
   * @param {Object} [proof] `{ kind }` from `types/witness` FraudProof
   */
  recordPenalty (sellerId, proof = {}) {
    const s = this._stats(sellerId);
    if (!s) return null;
    s.penalties++;
    s.lastPenaltyKind = proof && proof.kind ? String(proof.kind) : null;
    s.updatedAt = Date.now();
    return s;
  }

  /**
   * Verify a `FraudProof` body (`types/witness`) and penalize the offender
   * locally, then returns a gossip body any peer may broadcast. The body names
   * the offender and carries the signed penalty transaction. It does not carry
   * the proof's artifacts, so a content key in the evidence stays out of the
   * flood. The first confirmed broadcast of `penaltyTxHex` spends the output.
   * @param {Object} body `CONTRACT_MESSAGE` body
   * @param {Object} [ctx] chain view / epoch for the proof kind
   * @param {string} penaltyTxHex signed penalty transaction
   * @returns {{ ok: boolean, offender: string|null, reason: string|null, penalized: string[], duplicate: (boolean|undefined), announcement: (Object|null) }}
   */
  gossipPenalty (body, ctx = {}, penaltyTxHex) {
    const tx = String(penaltyTxHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{2,}$/.test(tx) || tx.length % 2 !== 0) {
      return { ok: false, offender: null, reason: 'penalty transaction required', penalized: [], announcement: null };
    }
    const { FraudProof } = require('./witness');
    const proof = body instanceof FraudProof ? body : FraudProof.fromBody(body);
    const evidenceIds = proof && typeof proof.evidenceIds === 'function' ? proof.evidenceIds().slice() : [];
    const kind = proof && proof.kind ? String(proof.kind) : null;
    const verdict = this.ingestFraudProof(body, ctx);
    if (!verdict.ok) return Object.assign({ announcement: null }, verdict);
    return Object.assign({
      announcement: {
        type: 'PenaltyGossip',
        offender: verdict.offender,
        kind,
        evidenceIds,
        penaltyTxHex: tx
      }
    }, verdict);
  }

  /**
   * Verify a `FraudProof` body (`types/witness`) and penalize the offender
   * locally. The penalty lands on the offender's x-only key and sticks: every
   * seller whose offers carry that key as their verified AMP signer
   * (`ampSignerPubkey`, from `signerPubkeyHex` at ingest) scores with it, now
   * and on later ingests. Self-asserted `sellerPubkey` / `sellerId` never
   * route a penalty. Each evidence id counts once; verdicts that name no
   * offender (`reputational: false`) penalize nobody. Gossip of a proven
   * penalty is {@link DocumentBook#gossipPenalty}.
   * @param {Object} body `CONTRACT_MESSAGE` body
   * @param {Object} [ctx] chain view / epoch for the proof kind
   * @returns {{ ok: boolean, offender: string|null, reason: string|null, penalized: string[], duplicate: (boolean|undefined) }}
   */
  ingestFraudProof (body, ctx = {}) {
    const { FraudProof } = require('./witness');
    const proof = body instanceof FraudProof ? body : FraudProof.fromBody(body);
    if (!proof) return { ok: false, offender: null, reason: 'not a FraudProof', penalized: [] };
    const verdict = proof.verify(ctx);
    if (!verdict.ok) return Object.assign(verdict, { penalized: [] });
    const key = xOnlyKey(verdict.offender);
    if (!key || verdict.reputational === false) {
      return Object.assign(verdict, { ok: false, reason: verdict.reason || 'verdict names no offender', penalized: [] });
    }
    const ids = typeof proof.evidenceIds === 'function' ? proof.evidenceIds() : [];
    if (!ids.length) return Object.assign(verdict, { ok: false, reason: 'proof has no evidence id', penalized: [] });
    if (ids.some((id) => this._evidence.has(id))) {
      return Object.assign(verdict, { ok: false, duplicate: true, reason: 'evidence already counted', penalized: [] });
    }
    for (const id of ids) this._rememberEvidence(id);

    if (!this._keyPenalties.has(key) && this._keyPenalties.size >= this.settings.maxProviders) {
      // Self-incriminating proofs against throwaway keys are cheap: drop a key
      // no known seller signs with before one that still routes a penalty.
      const linked = new Set();
      for (const keys of this._sellerKeys.values()) for (const k of keys) linked.add(k);
      let victim = null;
      for (const k of this._keyPenalties.keys()) {
        if (!linked.has(k)) { victim = k; break; }
      }
      this._keyPenalties.delete(victim || this._keyPenalties.keys().next().value);
    }
    const kp = this._keyPenalties.get(key) || { penalties: 0, lastPenaltyKind: null };
    kp.penalties++;
    kp.lastPenaltyKind = String(proof.kind);
    this._keyPenalties.set(key, kp);

    const penalized = [];
    for (const [sellerId, keys] of this._sellerKeys) {
      if (!keys.has(key)) continue;
      const s = this._providers.get(sellerId);
      if (s) {
        s.lastPenaltyKind = String(proof.kind);
        s.updatedAt = Date.now();
      }
      penalized.push(sellerId);
    }
    return Object.assign(verdict, { penalized });
  }

  /**
   * @private
   * @param {string} id
   */
  _rememberEvidence (id) {
    if (this._evidence.size >= MAX_EVIDENCE) this._evidence.delete(this._evidence.values().next().value);
    this._evidence.add(String(id));
  }

  /**
   * Penalty count recorded against an AMP signer key.
   * @param {string} pubkey compressed or x-only
   * @returns {number}
   */
  keyPenalties (pubkey) {
    const p = this._keyPenalties.get(xOnlyKey(pubkey));
    return p ? p.penalties : 0;
  }

  /**
   * Derived 0..1000 score. Unknown providers score `SCORE_UNKNOWN`,
   * inventory-only ones `SCORE_INVENTORY_ONLY` (below a neutral
   * record); a verified penalty — direct or on any AMP signer key the seller
   * used — is weighted as ten failed deliveries.
   * @param {string} sellerId
   * @returns {number}
   */
  scoreFor (sellerId) {
    const s = this._providers.get(String(sellerId || '').trim());
    if (!s) return SCORE_UNKNOWN;
    const penalties = this._penaltiesFor(s.sellerId);
    const attempts = s.deliveries + s.failures + s.refunds + (penalties * 10);
    if (attempts <= 0) {
      return s.inventories > 0 ? SCORE_INVENTORY_ONLY : SCORE_UNKNOWN;
    }
    const ratio = s.deliveries / attempts;
    return Math.max(0, Math.min(SCORE_MAX, Math.round(ratio * SCORE_MAX)));
  }

  /**
   * Effective latency for ranking: measured RTT plus a per-hop penalty.
   * @param {string} sellerId
   * @returns {number}
   */
  latencyFor (sellerId) {
    const s = this._providers.get(String(sellerId || '').trim());
    if (!s) return 0;
    const base = s.inventoryLatencyMs || s.deliveryLatencyMs || 0;
    return base + (s.hops * this.settings.hopPenaltyMs);
  }

  /**
   * @param {string} sellerId
   * @returns {object|null}
   */
  providerStats (sellerId) {
    const s = this._providers.get(String(sellerId || '').trim());
    if (!s) return null;
    return Object.assign({}, s, {
      penalties: this._penaltiesFor(s.sellerId),
      score: this.scoreFor(sellerId),
      latencyMs: this.latencyFor(sellerId)
    });
  }

  /**
   * All known providers with derived score, best first.
   * @returns {object[]}
   */
  listProviders () {
    return Array.from(this._providers.keys())
      .map((id) => this.providerStats(id))
      .sort((a, b) => (b.score - a.score) || (a.latencyMs - b.latencyMs));
  }

  /**
   * Signable, versioned telemetry record (local persistence; future gossip).
   * `hash` is SHA-256 over the canonical JSON (`stableStringify`) of every
   * other field, so it survives a JSON round trip.
   * @returns {{ type: string, version: number, nodeId: (string|null), providers: object[], keys: object[], evidence: string[], hash: string }}
   */
  exportTelemetry () {
    const providers = Array.from(this._providers.values())
      .map((s) => ({
        sellerId: s.sellerId,
        inventoryLatencyMs: s.inventoryLatencyMs,
        deliveryLatencyMs: s.deliveryLatencyMs,
        inventories: s.inventories,
        deliveries: s.deliveries,
        failures: s.failures,
        refunds: s.refunds,
        penalties: s.penalties,
        bytesDelivered: s.bytesDelivered,
        hops: s.hops,
        lastPenaltyKind: s.lastPenaltyKind || null,
        updatedAt: s.updatedAt
      }))
      .sort((a, b) => String(a.sellerId).localeCompare(String(b.sellerId)));
    const keys = Array.from(this._keyPenalties)
      .map(([pubkey, p]) => ({ pubkey, penalties: p.penalties, lastPenaltyKind: p.lastPenaltyKind || null }))
      .sort((a, b) => a.pubkey.localeCompare(b.pubkey));
    const body = {
      type: TELEMETRY_TYPE,
      version: TELEMETRY_VERSION,
      nodeId: this.settings.nodeId != null ? String(this.settings.nodeId) : null,
      providers,
      keys,
      evidence: Array.from(this._evidence).sort()
    };
    return Object.assign(body, { hash: telemetryHash(body) });
  }

  /**
   * Merge a telemetry record exported earlier by this node. The hash must
   * match; a record stamped with another `nodeId` is refused unless
   * `opts.allowForeign`. Counters merge by maximum (re-importing is
   * idempotent and cannot inflate a provider), penalties are never reduced,
   * and latencies take the newer sample.
   * @param {object} record
   * @param {Object} [opts]
   * @param {boolean} [opts.allowForeign]
   * @returns {number} providers merged
   */
  importTelemetry (record, opts = {}) {
    if (!record || record.type !== TELEMETRY_TYPE || !Array.isArray(record.providers)) return 0;
    if (!record.hash || telemetryHash(record) !== String(record.hash)) return 0;
    const own = this.settings.nodeId != null ? String(this.settings.nodeId) : null;
    if (record.nodeId != null && own != null && String(record.nodeId) !== own && opts.allowForeign !== true) return 0;
    let n = 0;
    for (const p of record.providers) {
      if (!p || typeof p.sellerId !== 'string' || !p.sellerId.trim()) continue;
      const s = this._stats(p.sellerId);
      if (!s) continue;
      for (const k of COUNTERS) s[k] = Math.max(count(s[k]), count(p[k]));
      const at = count(p.updatedAt);
      if (at >= count(s.updatedAt)) {
        const inv = Number(p.inventoryLatencyMs);
        const del = Number(p.deliveryLatencyMs);
        if (Number.isFinite(inv) && inv >= 0) s.inventoryLatencyMs = inv;
        if (Number.isFinite(del) && del >= 0) s.deliveryLatencyMs = del;
        s.hops = count(p.hops);
        s.updatedAt = at || s.updatedAt;
        if (p.lastPenaltyKind) s.lastPenaltyKind = String(p.lastPenaltyKind);
      }
      n++;
    }
    for (const k of Array.isArray(record.keys) ? record.keys : []) {
      const key = xOnlyKey(k && k.pubkey);
      const penalties = count(k && k.penalties);
      if (!key || !penalties) continue;
      const prev = this._keyPenalties.get(key);
      if (!prev && this._keyPenalties.size >= this.settings.maxProviders) continue;
      this._keyPenalties.set(key, {
        penalties: Math.max(prev ? prev.penalties : 0, penalties),
        lastPenaltyKind: (prev && prev.lastPenaltyKind) || (k.lastPenaltyKind ? String(k.lastPenaltyKind) : null)
      });
    }
    for (const id of Array.isArray(record.evidence) ? record.evidence : []) {
      if (typeof id === 'string' && id) this._rememberEvidence(id);
    }
    return n;
  }

  // ---------------------------------------------------------------------
  // Offers
  // ---------------------------------------------------------------------

  /**
   * Ingest an `INVENTORY_RESPONSE`. Caller-supplied `peerScore` / `latencyMs`
   * win; otherwise local telemetry for the seller is applied.
   * @param {object} opts
   * @param {string} opts.origin seller address / peer key
   * @param {object[]} opts.items inventory items
   * @param {number} [opts.peerScore]
   * @param {number} [opts.latencyMs] measured round trip for this response
   * @param {number} [opts.hops] gossip hops travelled
   * @param {string} [opts.sellerId]
   * @param {string} [opts.sellerPubkey]
   * @param {string} [opts.signerPubkeyHex] AMP signer (preferred identity)
   */
  ingestInventoryResponse (opts = {}) {
    const origin = String(opts.origin || '').trim();
    const items = Array.isArray(opts.items) ? opts.items : [];
    const sellerId = opts.sellerId != null ? String(opts.sellerId) : origin;
    const sellerPubkey = opts.sellerPubkey != null
      ? String(opts.sellerPubkey).trim().toLowerCase()
      : null;
    const ampSignerPubkey = opts.signerPubkeyHex != null
      ? String(opts.signerPubkeyHex).trim().toLowerCase()
      : (opts.ampSignerPubkey != null ? String(opts.ampSignerPubkey).trim().toLowerCase() : null);

    if (opts.latencyMs != null && Number.isFinite(Number(opts.latencyMs))) {
      this.recordInventoryLatency(sellerId, Number(opts.latencyMs), { hops: opts.hops });
    } else if (opts.hops != null) {
      const s = this._stats(sellerId);
      if (s) s.hops = Math.max(0, Math.round(Number(opts.hops) || 0));
    }
    if (ampSignerPubkey && this._stats(sellerId)) this._linkKey(sellerId, ampSignerPubkey);

    const peerScore = Number.isFinite(Number(opts.peerScore)) ? Number(opts.peerScore) : this.scoreFor(sellerId);
    const latencyMs = Number.isFinite(Number(opts.latencyMs)) ? Number(opts.latencyMs) : this.latencyFor(sellerId);
    const hops = Number.isFinite(Number(opts.hops)) ? Math.max(0, Math.round(Number(opts.hops))) : 0;
    const now = Date.now();
    const upserted = [];

    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const documentId = String(it.id || it.documentId || '').trim();
      if (!documentId) continue;
      const rateSats = priceOf(it.rateSats != null ? it.rateSats : it.purchasePriceSats);
      if (Number.isNaN(rateSats)) continue;
      const contentHashHex = contentHashHexFromObject(it);
      const sealed = it.sealed === true;
      const blobs = Array.isArray(it.blobs) ? it.blobs : null;
      const indexObj = it.documentBlobIndex && typeof it.documentBlobIndex === 'object'
        ? it.documentBlobIndex
        : null;
      const merkleRootHex = hex64(it.merkleRootHex || (indexObj && indexObj.merkleRootHex));
      let rootVerified = false;
      if (blobs && blobs.length && merkleRootHex) {
        const leaves = this._verifyLeaves(it, merkleRootHex, blobs, indexObj);
        if (leaves === false) continue;
        rootVerified = leaves != null;
      }
      const base = {
        documentId,
        sellerId,
        sellerAddress: origin,
        sellerPubkey: sellerPubkey || (it.sellerPubkey ? String(it.sellerPubkey).toLowerCase() : null),
        ampSignerPubkey: ampSignerPubkey || null,
        merkleRootHex,
        rootVerified,
        mime: it.mime || null,
        sealed,
        // Sealed only: the convergence scope, and a pay-after-verify price
        // (channel balance transfer once the chunk opened) next to the HTLC ask.
        convergence: sealed && (it.convergence === 'public' || it.convergence === 'scoped') ? it.convergence : null,
        creditRateSats: sealed && Number.isSafeInteger(Number(it.creditRateSats)) && Number(it.creditRateSats) > 0 ? Number(it.creditRateSats) : null,
        paymentModes: Array.isArray(it.paymentModes) ? it.paymentModes.filter((m) => m === 'htlc' || m === 'credit') : null,
        peerScore,
        latencyMs,
        hops,
        observedAt: now
      };
      if (blobs && blobs.length) {
        for (const b of blobs) {
          if (!b || typeof b !== 'object') continue;
          // Per-blob payment hash when present (sealed K_i or unsealed tagged
          // hash). Never bind to blobHashHex. On a verified root the paid hash
          // must be one the root commits: an unsealed leaf's tagged hash is
          // derived from its committed blobHashHex, and the item-level hash is
          // only a fallback for unverified rows.
          let paymentHash = contentHashHexFromObject(b);
          if (!paymentHash && rootVerified && !sealed) {
            try {
              paymentHash = Document.blobPaymentHash({ documentId, blobIndex: Number(b.index), blobHashHex: b.blobHashHex });
            } catch (_) {
              paymentHash = null;
            }
          }
          if (!paymentHash && !rootVerified) paymentHash = contentHashHex;
          const blobRate = b.rateSats != null ? priceOf(b.rateSats) : rateSats;
          if (Number.isNaN(blobRate)) continue;
          const row = Object.assign({}, base, {
            blobIndex: Number(b.index),
            blobTotal: blobTotalOf(b.total != null ? b.total : blobs.length),
            rateSats: blobRate,
            contentHashHex: paymentHash,
            blobHashHex: hex64(b.blobHashHex),
            iv: typeof b.iv === 'string' && /^[A-Za-z0-9+/]{16,64}={0,2}$/.test(b.iv) ? b.iv : null,
            proof: Array.isArray(b.proof) ? b.proof.slice(0, 64) : null,
            size: b.size != null ? Number(b.size) : (it.size != null ? Number(it.size) : null),
            htlc: b.htlc || it.htlc || null,
            completeness: 1
          });
          this._putOffer(row);
          upserted.push(row);
        }
      } else {
        const row = Object.assign({}, base, {
          blobIndex: it.blobIndex != null ? Number(it.blobIndex) : null,
          blobTotal: blobTotalOf(it.blobTotal),
          rateSats,
          contentHashHex,
          blobHashHex: hex64(it.blobHashHex),
          size: it.size != null ? Number(it.size) : null,
          htlc: it.htlc || null,
          completeness: it.completeness != null ? Number(it.completeness) : 1
        });
        this._putOffer(row);
        upserted.push(row);
      }
    }
    return upserted;
  }

  /**
   * Record a seller's answer to one of our bids as an offer row for that
   * chunk, ranked with every other offer. The seller is its signing key.
   * @param {object} ask from {@link DocumentBook.readAsk} (checked against the bid)
   * @param {Object} [opts]
   * @param {string} [opts.origin] connection the ask arrived on
   * @param {number} [opts.latencyMs] time from sending the bid to this ask
   * @returns {object|null} the row, or null for a malformed ask
   */
  ingestAsk (ask, opts = {}) {
    if (!ask || !hex64(ask.seller) || !hex64(ask.bidId) || !documentIdOf(ask.documentId)) return null;
    const sellerId = ask.seller;
    if (opts.latencyMs != null && Number.isFinite(Number(opts.latencyMs))) {
      this.recordInventoryLatency(sellerId, Number(opts.latencyMs));
    }
    const row = {
      documentId: ask.documentId,
      sellerId,
      sellerAddress: opts.origin != null ? String(opts.origin) : null,
      sellerPubkey: sellerId,
      ampSignerPubkey: sellerId,
      merkleRootHex: hex64(ask.merkleRootHex),
      rootVerified: false,
      sealed: false,
      blobIndex: ask.blobIndex,
      blobTotal: null,
      blobHashHex: hex64(ask.blobHashHex),
      rateSats: ask.priceSats,
      contentHashHex: null,
      bidId: ask.bidId,
      expiresAt: ask.expiresAt,
      peerScore: this.scoreFor(sellerId),
      latencyMs: this.latencyFor(sellerId),
      hops: 0,
      completeness: 1,
      observedAt: Date.now()
    };
    this._putOffer(row);
    return Object.assign({}, row);
  }

  // ---------------------------------------------------------------------
  // Chunk bids and asks (P2P_DOCUMENT_BID / P2P_DOCUMENT_ASK)
  // ---------------------------------------------------------------------

  /**
   * Id of a bid: sha256(author ‖ body). Binding the author means a copy of the
   * body signed by another key is another bid, so it cannot take over the
   * route asks travel back on.
   * @param {Message|Buffer} message
   * @returns {string|null}
   */
  static bidId (message) {
    const msg = asMessage(message);
    if (!msg || !Buffer.isBuffer(msg.raw.author) || !Buffer.isBuffer(msg.raw.data)) return null;
    return crypto.createHash('sha256').update(Buffer.concat([msg.raw.author, msg.raw.data])).digest('hex');
  }

  /**
   * Build a signed bid to buy one chunk. Unless `opts.key` is given, each bid
   * is signed by a fresh key, so bids do not link to the buyer's Peer identity.
   * @param {Object} opts
   * @param {string} opts.documentId
   * @param {number} opts.blobIndex
   * @param {number} opts.maxSats most the buyer pays for the chunk (at least 1)
   * @param {string} [opts.merkleRootHex] only this document tree
   * @param {string} [opts.blobHashHex] only a chunk with this leaf hash
   * @param {number} [opts.ttlSeconds=600] at most `DOCUMENT_BID_MAX_TTL_SECONDS`
   * @param {number} [opts.now] unix seconds
 * @param {Key} [opts.key] signer. Also the recipient when `recipientPubkey` is omitted, so only the signer can read the selectors.
 * @param {string} [opts.recipientPubkey] compressed or x-only pubkey the selectors are sealed to
 * @returns {{ message: Message, bid: object, key: Key }}
 */
static createBid (opts = {}) {
  const fail = (reason) => { throw new Error(`DocumentBook.createBid: ${reason}`); };
  const documentId = documentIdOf(opts.documentId);
  if (!documentId) fail(`documentId must be 1..${MAX_DOCUMENT_ID_LENGTH} characters`);
  const blobIndex = Number(opts.blobIndex);
  if (!Number.isSafeInteger(blobIndex) || blobIndex < 0 || blobIndex >= MAX_DOCUMENT_BLOBS) fail('blobIndex out of range');
  const maxSats = Number(opts.maxSats);
  if (!Number.isSafeInteger(maxSats) || maxSats < 1) fail('maxSats must be a whole number of sats, at least 1');
  const root = opts.merkleRootHex != null ? hex64(opts.merkleRootHex) : null;
  if (opts.merkleRootHex != null && !root) fail('merkleRootHex must be 64 hex characters');
  const leaf = opts.blobHashHex != null ? hex64(opts.blobHashHex) : null;
  if (opts.blobHashHex != null && !leaf) fail('blobHashHex must be 64 hex characters');
  const ttl = opts.ttlSeconds != null ? Number(opts.ttlSeconds) : DEFAULT_BID_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > DOCUMENT_BID_MAX_TTL_SECONDS) {
    fail(`ttlSeconds must be 1..${DOCUMENT_BID_MAX_TTL_SECONDS}`);
  }
  const now = nowSeconds(opts.now);
  const key = opts.key || new Key();
  let documentField;
  try {
    documentField = discoveryDocument({
      senderPrivateKey: key.private,
      recipientPubkey: opts.recipientPubkey || key.pubkey,
      documentId,
      merkleRootHex: root,
      blobHashHex: leaf,
      blobIndex
    });
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
  }
  const message = Message.fromFields(BID_TYPE, {
    document: documentField,
    merkleRoot: Buffer.alloc(32),
    blobIndex,
    blobHash: Buffer.alloc(32),
    maxSats,
    expiresAt: now + ttl,
    nonce: crypto.randomBytes(32)
  }).signWithKey(key);
  const read = DocumentBook.readBid(message, { now, verify: false, key });
  if (!read.ok) fail(read.error);
  return { message, bid: read.bid, key };
}

  /**
   * Read and check a bid. Pure apart from the clock.
   * @param {Message|Buffer} message
   * @param {Object} [opts]
   * @param {number} [opts.now] unix seconds
 * @param {boolean} [opts.verify=true] check the author signature (Peer already has)
 * @param {Key|Buffer|string} [opts.key] open the sealed selectors when this key is a party
 * @returns {{ ok: true, bid: object } | { ok: false, error: string }}
 */
static readBid (message, opts = {}) {
  const no = (error) => ({ ok: false, error });
  const msg = asMessage(message);
  if (!msg) return no('unparseable frame');
  if (msg.type !== BID_TYPE) return no(`not a ${BID_TYPE}`);
  if (opts.verify !== false && !Message.verifyFrameAuthor(msg.toBuffer()).ok) return no('signature invalid');
  const f = msg.toFields();
  if (!f) return no('malformed body');
  const discovered = readDiscovery(f.document, opts.key);
  let documentId;
  let merkleRootHex;
  let blobHashHex;
  let blobIndex = f.blobIndex;
  let replyPubkey = null;
  if (discovered) {
    if (discovered.error) return no(discovered.error);
    if (discovered.ok) {
      documentId = documentIdOf(discovered.documentId);
      if (!documentId) return no('invalid document id');
      if (discovered.merkleRootHex) {
        merkleRootHex = hex64(discovered.merkleRootHex);
        if (!merkleRootHex) return no('invalid merkle root pin');
      } else merkleRootHex = null;
      if (discovered.blobHashHex) {
        blobHashHex = hex64(discovered.blobHashHex);
        if (!blobHashHex) return no('invalid chunk hash pin');
      } else blobHashHex = null;
      if (f.blobIndex !== discovered.blobIndex) {
        return no('chunk index does not match the sealed bid');
      }
      blobIndex = discovered.blobIndex;
      replyPubkey = discovered.senderPubkey;
    } else {
      documentId = null;
      merkleRootHex = null;
      blobHashHex = null;
    }
  } else {
    documentId = documentIdOf(f.document);
    if (!documentId) return no('invalid document id');
    merkleRootHex = selectorHex(f.merkleRoot);
    blobHashHex = selectorHex(f.blobHash);
  }
  if (!(blobIndex < MAX_DOCUMENT_BLOBS)) return no('blobIndex out of range');
  const maxSats = safeInteger(f.maxSats);
  if (!maxSats) return no('maxSats must be at least 1');
  const expiresAt = safeInteger(f.expiresAt);
  const now = nowSeconds(opts.now);
  if (expiresAt == null || expiresAt <= now) return no('expired');
  if (expiresAt > now + DOCUMENT_BID_MAX_TTL_SECONDS + BID_CLOCK_SKEW_SECONDS) return no('expires too far ahead');
  return {
    ok: true,
    bid: {
      id: DocumentBook.bidId(msg),
      author: msg.author,
      documentId,
      merkleRootHex,
      blobIndex,
      blobHashHex,
      replyPubkey,
      sealed: !!discovered,
      maxSats,
      expiresAt,
      nonce: Buffer.isBuffer(f.nonce) ? f.nonce.toString('hex') : null
    }
  };
}

  /**
   * Build a seller's signed answer to a bid for a chunk it holds. The ask is a
   * quote: payment terms are agreed later.
   * @param {object} bid from {@link DocumentBook.readBid}
   * @param {Object} opts
   * @param {Key} opts.key seller key
   * @param {string} opts.merkleRootHex the seller's document tree
   * @param {string} opts.blobHashHex the seller's leaf hash for the chunk
   * @param {number} opts.priceSats at most the bid's `maxSats`
   * @param {number} [opts.expiresAt] unix seconds, no later than the bid's
   * @param {number} [opts.now] unix seconds
   * @returns {{ message: Message, ask: object }}
   */
  static createAsk (bid, opts = {}) {
    const fail = (reason) => { throw new Error(`DocumentBook.createAsk: ${reason}`); };
    if (!bid || !hex64(bid.id)) fail('a bid from DocumentBook.readBid is required');
    if (!opts.key) fail('seller key required');
    const root = hex64(opts.merkleRootHex);
    if (!root) fail('merkleRootHex must be 64 hex characters');
    const leaf = hex64(opts.blobHashHex);
    if (!leaf) fail('blobHashHex must be 64 hex characters');
    const priceSats = Number(opts.priceSats);
    if (!Number.isSafeInteger(priceSats) || priceSats < 0) fail('priceSats must be a whole number of sats');
    const expiresAt = opts.expiresAt != null ? Number(opts.expiresAt) : bid.expiresAt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) fail('expiresAt must be unix seconds');
  if (!bid.documentId) fail('bid selectors are sealed');
  if (!bid.replyPubkey) fail('bid has no reply key');
  let documentField;
  try {
    documentField = discoveryDocument({
      senderPrivateKey: opts.key.private,
      recipientPubkey: bid.replyPubkey,
      documentId: bid.documentId,
      merkleRootHex: root,
      blobHashHex: leaf,
      blobIndex: bid.blobIndex
    });
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
  }
  const message = Message.fromFields(ASK_TYPE, {
    bid: bid.id,
    document: documentField,
    merkleRoot: Buffer.alloc(32),
    blobIndex: bid.blobIndex,
    blobHash: Buffer.alloc(32),
    priceSats,
    expiresAt
  }).signWithKey(opts.key);
  const read = DocumentBook.readAsk(message, { bid, key: opts.key, now: opts.now, verify: false });
  if (!read.ok) fail(read.error);
  if (!read.ask.documentId) fail('ask seal did not open');
  return { message, ask: read.ask };
}

  /**
   * Read and check an ask; with `opts.bid`, also that it answers that bid:
   * same document, index, root and leaf where the bid named them, price within
   * the bid, and expiring no later than it.
   * @param {Message|Buffer} message
   * @param {Object} [opts]
   * @param {object} [opts.bid] from {@link DocumentBook.readBid}
   * @param {number} [opts.now] unix seconds
 * @param {boolean} [opts.verify=true] check the author signature (Peer already has)
 * @param {Key|Buffer|string} [opts.key] open the sealed selectors when this key is a party
 * @returns {{ ok: true, ask: object } | { ok: false, error: string }}
 */
static readAsk (message, opts = {}) {
  const no = (error) => ({ ok: false, error });
  const msg = asMessage(message);
  if (!msg) return no('unparseable frame');
  if (msg.type !== ASK_TYPE) return no(`not a ${ASK_TYPE}`);
  if (opts.verify !== false && !Message.verifyFrameAuthor(msg.toBuffer()).ok) return no('signature invalid');
  const f = msg.toFields();
  if (!f) return no('malformed body');
  const bidId = selectorHex(f.bid);
  if (!bidId) return no('names no bid');
  const discovered = readDiscovery(f.document, opts.key);
  let documentId;
  let merkleRootHex;
  let blobHashHex;
  let blobIndex = f.blobIndex;
  if (discovered) {
    if (discovered.error) return no(discovered.error);
    if (discovered.ok) {
      documentId = documentIdOf(discovered.documentId);
      if (!documentId) return no('invalid document id');
      merkleRootHex = discovered.merkleRootHex ? hex64(discovered.merkleRootHex) : null;
      if (discovered.merkleRootHex && !merkleRootHex) return no('names no merkleRoot');
      blobHashHex = discovered.blobHashHex ? hex64(discovered.blobHashHex) : null;
      if (discovered.blobHashHex && !blobHashHex) return no('names no blobHash');
      if (f.blobIndex !== discovered.blobIndex) {
        return no('chunk index does not match the sealed ask');
      }
      blobIndex = discovered.blobIndex;
    } else {
      documentId = null;
      merkleRootHex = null;
      blobHashHex = null;
    }
  } else {
    documentId = documentIdOf(f.document);
    if (!documentId) return no('invalid document id');
    merkleRootHex = selectorHex(f.merkleRoot);
    if (!merkleRootHex) return no('names no merkleRoot');
    blobHashHex = selectorHex(f.blobHash);
    if (!blobHashHex) return no('names no blobHash');
  }
  const priceSats = safeInteger(f.priceSats);
  if (priceSats == null) return no('priceSats out of range');
  const expiresAt = safeInteger(f.expiresAt);
  if (expiresAt == null || expiresAt <= nowSeconds(opts.now)) return no('expired');
  const ask = {
    bidId,
    seller: msg.author,
    documentId,
    merkleRootHex,
    blobIndex,
    blobHashHex,
    sealed: !!discovered,
    priceSats,
    expiresAt
  };
  const bid = opts.bid;
  if (bid) {
    if (bidId !== bid.id) return no('answers another bid');
    if (documentId && bid.documentId && documentId !== bid.documentId) return no('names another document');
    if (ask.blobIndex !== bid.blobIndex) return no('names another chunk');
    if (bid.merkleRootHex && merkleRootHex && merkleRootHex !== bid.merkleRootHex) return no('names another document tree');
    if (bid.blobHashHex && blobHashHex && blobHashHex !== bid.blobHashHex) return no('names another leaf hash');
    if (priceSats > bid.maxSats) return no('price over the bid');
    if (expiresAt > bid.expiresAt) return no('outlives the bid');
  }
  return { ok: true, ask };
}

  /**
   * Insert or refresh a row; past `maxOffers` the oldest row goes.
   * @private
   * @param {object} row
   */
  _putOffer (row) {
    this._put(offerKey(row), row);
  }

  /**
   * Check an item's inline blob leaves against its `merkleRootHex`
   * (`settings.verifyOfferLeaves`, else `Document.verifyOfferLeaves`).
   * @private
   * @returns {boolean|null} `false` = reject the item; `null` = a subset
   *   without inclusion proofs (rows kept with `rootVerified: false`); else
   *   `true` when the root checks out
   */
  _verifyLeaves (it, merkleRootHex, blobs, indexObj) {
    const first = blobs.find((b) => b && b.total != null);
    const blobTotal = Number(
      it.blobTotal != null ? it.blobTotal
        : (indexObj && indexObj.blobTotal != null ? indexObj.blobTotal
          : (first ? first.total : blobs.length))
    );
    if (!Number.isSafeInteger(blobTotal) || blobTotal < 1 || blobTotal > MAX_DOCUMENT_BLOBS) return false;
    const sealed = it.sealed === true;
    const documentId = String(it.id || it.documentId || '').trim();
    const leaves = [];
    for (const b of blobs) {
      if (!b || typeof b !== 'object') return false;
      const pay = contentHashHexFromObject(b);
      // Unsealed roots commit zero payment hashes, so the tagged hash is checked by recomputing it.
      if (!sealed && pay) {
        try {
          if (pay !== Document.blobPaymentHash({ documentId, blobIndex: Number(b.index), blobHashHex: b.blobHashHex })) return false;
        } catch (_) {
          return false;
        }
      }
      leaves.push({
        index: Number(b.index),
        blobHashHex: b.blobHashHex,
        paymentHashHex: sealed ? pay : null,
        iv: b.iv,
        proof: b.proof
      });
    }
    const indexes = new Set(leaves.map((l) => l.index));
    const full = indexes.size === blobTotal && leaves.length === blobTotal;
    if (!full && !leaves.every((l) => Array.isArray(l.proof))) return null;
    const verify = typeof this.settings.verifyOfferLeaves === 'function'
      ? this.settings.verifyOfferLeaves
      : Document.verifyOfferLeaves;
    try {
      const out = verify({ merkleRootHex, blobs: leaves, blobTotal });
      if (out === null) return null;
      if (out === true || (out != null && typeof out === 'object' && out.ok === true)) return true;
      return false;
    } catch (err) {
      return false;
    }
  }

  /**
   * Drop every offer from one seller (disconnect, fraud, expiry).
   * @param {string} sellerId
   * @returns {number} rows removed
   */
  forgetSeller (sellerId) {
    const id = String(sellerId || '');
    return this._forget((row) => String(row.sellerId) === id || String(row.sellerAddress) === id);
  }

  /**
   * @param {Object} [filter]
   * @param {string} [filter.documentId]
   * @param {number} [filter.blobIndex]
   * @param {string} [filter.blobHashHex] chunk selector
   * @param {string} [filter.merkleRootHex] tree selector
   * @param {string} [filter.sellerId]
   * @returns {object[]}
   */
  listOffers (filter = {}) {
    const blobHash = hex64(filter.blobHashHex);
    const root = hex64(filter.merkleRootHex);
    const out = [];
    for (const row of this._rows()) {
      if (filter.documentId && row.documentId !== filter.documentId) continue;
      if (filter.blobIndex != null && row.blobIndex !== Number(filter.blobIndex)) continue;
      if (blobHash && row.blobHashHex !== blobHash) continue;
      if (root && row.merkleRootHex !== root) continue;
      if (filter.sellerId && String(row.sellerId) !== String(filter.sellerId) &&
          String(row.sellerAddress) !== String(filter.sellerId)) continue;
      out.push(Object.assign({}, row));
    }
    return out;
  }

  /**
   * Chunk index: ranked providers for one blob hash.
   * @param {string} blobHashHex
   * @param {Object} [opts] see {@link DocumentBook#pickBest}
   * @returns {object[]} ranked offers, best first
   */
  providersForBlob (blobHashHex, opts = {}) {
    let offers = this.listOffers({ blobHashHex });
    offers = this._applyFilters(offers, opts);
    return this.rankOffers(offers, opts.weights);
  }

  /**
   * Full chunk index: blob hash → ranked offers.
   * @param {Object} [filter] `{ merkleRootHex, documentId }`
   * @returns {Map<string, object[]>}
   */
  indexByBlobHash (filter = {}) {
    const index = new Map();
    for (const row of this.listOffers(filter)) {
      if (!row.blobHashHex) continue;
      if (!index.has(row.blobHashHex)) index.set(row.blobHashHex, []);
      index.get(row.blobHashHex).push(row);
    }
    for (const [k, rows] of index) index.set(k, this.rankOffers(rows));
    return index;
  }

  /**
   * @private
   */
  _applyFilters (offers, opts = {}) {
    let out = offers;
    if (opts.maxSats != null && Number.isFinite(Number(opts.maxSats))) {
      const max = Number(opts.maxSats);
      out = out.filter((o) => (Number(o.rateSats) || 0) <= max);
    }
    if (opts.minPaidSats != null && Number.isFinite(Number(opts.minPaidSats))) {
      // Free offers stay; a paid one must be large enough to settle.
      const min = Number(opts.minPaidSats);
      out = out.filter((o) => {
        const rate = Number(o.rateSats) || 0;
        return rate <= 0 || rate >= min;
      });
    }
    if (Array.isArray(opts.excludeSellers) && opts.excludeSellers.length) {
      const ex = new Set(opts.excludeSellers.map(String));
      out = out.filter((o) => !ex.has(String(o.sellerId)) && !ex.has(String(o.sellerAddress)));
    }
    // Only a sealed sale makes payment release the chunk: an unsealed seller can
    // claim without delivering, so a paid unsealed offer never beats a sealed one.
    if (opts.paidSealedOnly === true || out.some((o) => o.sealed === true)) {
      out = out.filter((o) => o.sealed === true || !(Number(o.rateSats) > 0));
    }
    return out;
  }

  /**
   * @param {object[]} offers
   * @param {Object} [weights]
   * @returns {object[]} offers with `rankScore`, best first
   */
  rankOffers (offers, weights) {
    const list = Array.isArray(offers) ? offers.slice() : [];
    if (!list.length) return list;
    const w = Object.assign({}, DEFAULT_WEIGHTS, this.settings.weights || {}, weights || {});
    const hopMs = this.settings.hopPenaltyMs;
    // Clamped so a hand-built offer (negative, Infinity, NaN) cannot turn the
    // min/max normalization into NaN and leave the list in arrival order.
    const prices = list.map((o) => rankInput(o.rateSats));
    const lats = list.map((o) => rankInput(rankInput(o.latencyMs) + (rankInput(o.hops) * hopMs)));
    const scores = list.map((o) => rankInput(o.peerScore));
    const comps = list.map((o) => {
      const c = Number(o.completeness);
      return Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 1;
    });
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const minL = Math.min(...lats);
    const maxL = Math.max(...lats);
    const minS = Math.min(...scores);
    const maxS = Math.max(...scores);
    const normLowBetter = (v, min, max) => (max <= min ? 1 : 1 - ((v - min) / (max - min)));
    const normHighBetter = (v, min, max) => (max <= min ? 1 : (v - min) / (max - min));

    return list.map((o, i) => {
      const priceN = normLowBetter(prices[i], minP, maxP);
      const latN = normLowBetter(lats[i], minL, maxL);
      const scoreN = normHighBetter(scores[i], minS, maxS);
      const compN = comps[i];
      const rankScore = (w.price * priceN) + (w.latency * latN) + (w.peerScore * scoreN) + (w.completeness * compN);
      return Object.assign({}, o, { rankScore: Number.isFinite(rankScore) ? rankScore : -Infinity });
    }).sort((a, b) => (b.rankScore - a.rankScore) || 0);
  }

  /**
   * @param {string} documentId
   * @param {Object} [opts]
   * @param {number} [opts.blobIndex]
   * @param {number} [opts.maxSats]
   * @param {number} [opts.minPaidSats] drop paid offers below this (free offers stay)
   * @param {boolean} [opts.paidSealedOnly] `true`: drop every paid unsealed
   *   offer, even when no sealed offer is left. Unset: drop paid unsealed
   *   offers only while a sealed offer remains after the other filters.
   * @param {string[]} [opts.excludeSellers]
   * @param {string} [opts.merkleRootHex] only offers for this tree root
   * @param {Object} [opts.weights]
   * @returns {object|null}
   */
  pickBest (documentId, opts = {}) {
    let offers = this.listOffers({ documentId, blobIndex: opts.blobIndex, merkleRootHex: opts.merkleRootHex });
    offers = this._applyFilters(offers, opts);
    const ranked = this.rankOffers(offers, opts.weights);
    return ranked[0] || null;
  }

  /**
   * One offer per blob index. Prefers seller diversity when rank scores are
   * within 10%. With per-blob sealing (every blob has its own `K_i` and
   * payment hash) sealed trees split across sellers exactly like unsealed
   * ones; a legacy document-level seal (`opts.singleKey`) stays on one seller.
   * @param {string} documentId
   * @param {number} blobTotal
   * @param {Object} [opts]
   * @param {boolean} [opts.singleKey] legacy whole-document key: lock one seller
   * @param {number} [opts.maxSats] per-blob ceiling
   * @param {number} [opts.minPaidSats] drop paid offers below this (free offers stay)
   * @param {boolean} [opts.paidSealedOnly] `true`: drop every paid unsealed
   *   offer, even when no sealed offer is left. Unset: drop paid unsealed
   *   offers only while a sealed offer remains after the other filters.
   * @param {string[]} [opts.excludeSellers]
   * @param {string} [opts.merkleRootHex] only offers for this tree root; when
   *   omitted the plan still stays on **one** root (the first pick's), so
   *   blobs from different trees are never mixed into a single document
   * @returns {Map<number, object>}
   */
  pickBlobPlan (documentId, blobTotal, opts = {}) {
    const n = Math.round(Number(blobTotal));
    const plan = new Map();
    if (!Number.isFinite(n) || n < 1 || n > MAX_DOCUMENT_BLOBS) return plan;
    const all = this._applyFilters(this.listOffers({ documentId, merkleRootHex: opts.merkleRootHex }), opts);
    const lockToOne = opts.singleKey === true || this._usesSingleKey(all, opts);
    const used = [];
    let lockedSeller = null;
    let lockedRoot = hex64(opts.merkleRootHex) || null;
    for (let i = 0; i < n; i++) {
      let offers = all.filter((o) => o.blobIndex === i);
      if (!offers.length) offers = all.filter((o) => o.blobIndex == null);
      if (lockedRoot) offers = offers.filter((o) => !o.merkleRootHex || o.merkleRootHex === lockedRoot);
      if (lockToOne && lockedSeller) {
        offers = offers.filter((o) => String(o.sellerId || o.sellerAddress) === lockedSeller);
      }
      const ranked = this.rankOffers(offers, opts.weights);
      if (!ranked.length) continue;
      const top = ranked[0];
      let pick = top;
      if (!lockToOne && used.length && ranked.length > 1) {
        const band = top.rankScore * 0.9;
        const diverse = ranked.find((o) => {
          return o.rankScore >= band && !used.includes(String(o.sellerId || o.sellerAddress));
        });
        if (diverse) pick = diverse;
      }
      plan.set(i, pick);
      used.push(String(pick.sellerId || pick.sellerAddress));
      if (lockToOne && !lockedSeller) lockedSeller = String(pick.sellerId || pick.sellerAddress);
      if (!lockedRoot && pick.merkleRootHex) lockedRoot = pick.merkleRootHex;
    }
    return plan;
  }

  /**
   * A sealed tree whose blobs all share one payment hash is a legacy
   * document-level seal (one K for the ciphertext) and must stay on one
   * seller. Per-blob seals carry a distinct SHA256(K_i) per index.
   * @private
   * @param {object[]} offers
   * @param {Object} opts
   * @returns {boolean}
   */
  _usesSingleKey (offers, opts = {}) {
    const sealedRows = offers.filter((o) => o && o.sealed === true && o.blobIndex != null);
    if (!sealedRows.length) return opts.sealed === true && offers.some((o) => o.blobIndex == null);
    const byIndex = new Map();
    const blobHashes = new Set();
    for (const o of sealedRows) {
      if (o.blobHashHex) blobHashes.add(o.blobHashHex);
      if (!o.contentHashHex) continue;
      byIndex.set(o.blobIndex, o.contentHashHex);
    }
    const distinct = new Set(byIndex.values());
    // One convergent chunk repeated at every index is one key for one
    // ciphertext, not a document-level seal.
    if (byIndex.size > 1 && blobHashes.size === 1) return false;
    return distinct.size <= 1;
  }

  /**
   * Group a blob plan by seller: the MVP economic unit (one L1 HTLC per
   * seller covering every blob picked from them).
   * @param {Map<number, object>} plan from {@link DocumentBook#pickBlobPlan}
   * @returns {object[]} `[{ sellerId, sellerAddress, blobIndexes, totalSats, offers }]`
   */
  groupPlanBySeller (plan) {
    const groups = new Map();
    for (const [index, offer] of plan) {
      const id = String(offer.sellerId || offer.sellerAddress);
      if (!groups.has(id)) {
        groups.set(id, { sellerId: id, sellerAddress: offer.sellerAddress, blobIndexes: [], totalSats: 0, offers: [] });
      }
      const g = groups.get(id);
      g.blobIndexes.push(index);
      g.totalSats += Number(offer.rateSats) || 0;
      g.offers.push(offer);
    }
    return Array.from(groups.values());
  }
}

/**
 * Dedup key for paid settlements: (documentId, blobIndex|all, contentHash).
 * @param {Object} session
 * @param {string} session.documentId
 * @param {number} [session.blobIndex]
 * @param {string} [session.contentHashHex]
 * @returns {string}
 * @private
 */
function settlementDedupeKey (session = {}) {
  const doc = String(session.documentId || '');
  const blob = session.blobIndex != null ? String(session.blobIndex) : 'all';
  const hash = String(session.contentHashHex || '').toLowerCase();
  return `${doc}|${blob}|${hash}`;
}

/**
 * A buyer/seller document purchase session record (whole document or one blob).
 * @param {Object} opts
 * @param {string} opts.documentId
 * @param {string} opts.seller
 * @param {string} opts.contentHashHex
 * @param {number} opts.amountSats
 * @param {string} opts.paymentAddress
 * @param {string} [opts.bitcoinUri]
 * @param {string} [opts.network]
 * @param {number} [opts.blobIndex]
 * @param {number} [opts.blobTotal]
 * @param {Object} [opts.htlc]
 * @returns {Object}
 * @private
 */
function createDocumentPurchaseSession (opts = {}) {
  const documentId = String(opts.documentId || '').trim();
  if (!documentId) throw new Error('documentId is required');
  const amountSats = Math.round(Number(opts.amountSats || 0));
  if (!Number.isFinite(amountSats) || amountSats < 0) {
    throw new Error('amountSats must be a non-negative number');
  }
  const contentHashHex = String(opts.contentHashHex || '').trim().toLowerCase();
  if (contentHashHex && !/^[0-9a-f]{64}$/.test(contentHashHex)) {
    throw new Error('contentHashHex must be 64 hex chars');
  }
  const settlementId = opts.settlementId || crypto.randomBytes(16).toString('hex');
  const paymentAddress = String(opts.paymentAddress || '').trim();
  let bitcoinUri = opts.bitcoinUri || '';
  if (!bitcoinUri && paymentAddress && amountSats > 0) {
    bitcoinUri = Htlc.fundingHints({
      paymentAddress,
      amountSats,
      label: documentId.slice(0, 32)
    }).bitcoinUri;
  }
  const session = {
    settlementId,
    documentId,
    seller: opts.seller != null ? String(opts.seller) : null,
    contentHashHex: contentHashHex || null,
    amountSats,
    paymentAddress: paymentAddress || null,
    bitcoinUri: bitcoinUri || null,
    network: opts.network || 'regtest',
    htlc: opts.htlc || null,
    created: Date.now(),
    status: 'open'
  };
  if (opts.blobIndex != null && Number.isFinite(Number(opts.blobIndex))) {
    session.blobIndex = Math.round(Number(opts.blobIndex));
  }
  if (opts.blobTotal != null && Number.isFinite(Number(opts.blobTotal))) {
    session.blobTotal = Math.round(Number(opts.blobTotal));
  }
  if (opts.blobHashHex) session.blobHashHex = String(opts.blobHashHex).toLowerCase();
  if (opts.merkleRootHex) session.merkleRootHex = String(opts.merkleRootHex).toLowerCase();
  session.dedupeKey = settlementDedupeKey(session);
  return session;
}

/**
 * True when this (documentId, blobIndex, contentHash) was already settled.
 * @param {Set|Map|Object} paidKeys
 * @param {Object} session
 * @returns {boolean}
 * @private
 */
function isDuplicateSettlement (paidKeys, session) {
  if (!paidKeys || !session) return false;
  const key = session.dedupeKey || settlementDedupeKey(session);
  if (paidKeys instanceof Set) return paidKeys.has(key);
  if (paidKeys instanceof Map) return paidKeys.has(key);
  return !!paidKeys[key];
}

/**
 * @param {Set|Map|Object} paidKeys
 * @param {Object} session
 * @private
 */
function rememberSettlement (paidKeys, session) {
  if (!paidKeys || !session) return;
  const key = session.dedupeKey || settlementDedupeKey(session);
  if (paidKeys instanceof Set) paidKeys.add(key);
  else if (paidKeys instanceof Map) paidKeys.set(key, session);
  else paidKeys[key] = session;
}

/**
 * @param {Map|Object} store
 * @param {string} key settlementId or documentId
 * @returns {Object|null}
 * @private
 */
function findSession (store, key) {
  if (!store || key == null) return null;
  const k = String(key);
  if (store instanceof Map) {
    if (store.has(k)) return store.get(k);
    for (const row of store.values()) {
      if (row && (row.settlementId === k || row.documentId === k)) return row;
    }
    return null;
  }
  if (store[k]) return store[k];
  for (const id of Object.keys(store)) {
    const row = store[id];
    if (row && (row.settlementId === k || row.documentId === k)) return row;
  }
  return null;
}

/**
 * Classify purchase sessions for refund listing.
 * @param {Map|Iterable|Object} store purchase sessions
 * @param {number|null} tipHeight
 * @param {Object} [opts]
 * @param {string} [opts.filter='outstanding'] outstanding|mature|failed|pending|refunded|all
 * @returns {Array<Object>}
 * @private
 */
function listRefundCandidates (store, tipHeight, opts = {}) {
  const filter = String(opts.filter || 'outstanding').toLowerCase();
  const tip = tipHeight != null && Number.isFinite(Number(tipHeight)) ? Number(tipHeight) : null;
  const rows = [];
  const values = store instanceof Map
    ? store.values()
    : (Array.isArray(store) ? store : Object.values(store || {}));

  for (const session of values) {
    if (!session || typeof session !== 'object') continue;
    const htlc = session.htlc || {};
    const lock = htlc.refundLocktimeHeight != null
      ? Number(htlc.refundLocktimeHeight)
      : null;
    const hasHtlc = !!(session.paymentAddress || htlc.paymentAddress);
    const status = String(session.status || 'open');
    const mature = tip != null && Number.isFinite(lock) && Htlc.refundMature(tip, lock);
    const isComplete = status === 'complete';
    const isRefunded = status === 'refunded';
    const isFailed = status === 'fraud';

    let bucket = null;
    if (isRefunded) bucket = 'refunded';
    else if (isFailed) bucket = 'failed';
    else if (isComplete) bucket = 'complete';
    else if (hasHtlc && mature) bucket = 'mature';
    else if (hasHtlc) bucket = 'pending';
    else continue;

    const include =
      filter === 'all' ||
      (filter === 'outstanding' && (bucket === 'mature' || bucket === 'failed' || bucket === 'pending')) ||
      (filter === 'mature' && bucket === 'mature') ||
      (filter === 'failed' && bucket === 'failed') ||
      (filter === 'pending' && bucket === 'pending') ||
      (filter === 'refunded' && bucket === 'refunded');

    if (!include) continue;

    rows.push({
      settlementId: session.settlementId,
      documentId: session.documentId,
      status,
      bucket,
      amountSats: session.amountSats,
      paymentAddress: session.paymentAddress || htlc.paymentAddress || null,
      refundLocktimeHeight: Number.isFinite(lock) ? lock : null,
      tipHeight: tip,
      mature: !!mature,
      blocksRemaining: (tip != null && Number.isFinite(lock) && tip < lock) ? (lock - tip) : 0,
      txid: session.txid || null,
      refundTxid: session.refundTxid || null,
      error: session.error || null,
      seller: session.seller || null
    });
  }

  const order = { failed: 0, mature: 1, pending: 2, refunded: 3, complete: 4 };
  rows.sort((a, b) => (order[a.bucket] - order[b.bucket]) || String(a.settlementId).localeCompare(String(b.settlementId)));
  return rows;
}

/**
 * Fee a private `DocumentRequest` relay skims from the buyer's budget.
 * @param {Object} policy
 * @param {number} maxSatsIn
 * @returns {{ ok: boolean, feeSats: (number|undefined), maxSatsOut: (number|undefined), error: (string|undefined) }}
 * @private
 */
function computeRelayFee (policy = {}, maxSatsIn) {
  const M = Math.round(Number(maxSatsIn));
  if (!Number.isFinite(M) || M < 1) return { ok: false, error: 'maxSats must be >= 1' };
  const minRemaining = Math.max(1, Math.round(Number(policy.documentRelayMinRemainingSats != null
    ? policy.documentRelayMinRemainingSats
    : 1)));
  let fee = 0;
  if (policy.documentRelayFeeSats != null && Number.isFinite(Number(policy.documentRelayFeeSats))) {
    fee = Math.round(Number(policy.documentRelayFeeSats));
  } else if (policy.documentRelayFeeBps != null && Number.isFinite(Number(policy.documentRelayFeeBps))) {
    fee = Math.floor((M * Number(policy.documentRelayFeeBps)) / 10000);
  } else {
    fee = Math.max(1, Math.floor(M * 0.01)); // default 1%
  }
  if (fee < 0) fee = 0;
  if (fee > M - minRemaining) fee = M - minRemaining;
  const Mout = M - fee;
  if (Mout < minRemaining) return { ok: false, error: 'insufficient budget after fee' };
  return { ok: true, feeSats: fee, maxSatsOut: Mout };
}

/**
 * Rewrite an inbound `DocumentRequest` for the next hop: a fresh route id, one
 * hop fewer, and the budget less this relay's fee.
 * @param {Object} inbound parsed DocumentRequest body
 * @param {Object} policy
 * @returns {{ ok: boolean, body: (Object|undefined), feeSats: (number|undefined), error: (string|undefined) }}
 * @private
 */
function buildForwardedDocumentRequest (inbound = {}, policy = {}) {
  const document = inbound.document || inbound.id;
  if (!document) return { ok: false, error: 'missing document' };
  const hopIn = inbound.relayHop != null ? Math.round(Number(inbound.relayHop)) : Number(policy.documentRelayMaxHops || 4);
  const maxHops = Math.round(Number(policy.documentRelayMaxHops != null ? policy.documentRelayMaxHops : 4));
  if (!Number.isFinite(hopIn) || hopIn <= 0) return { ok: false, error: 'relayHop exhausted' };
  if (hopIn > maxHops) return { ok: false, error: 'relayHop exceeds max' };

  const M = inbound.maxSats != null ? Number(inbound.maxSats) : null;
  if (M == null || !Number.isFinite(M)) return { ok: false, error: 'maxSats required for private relay' };

  const feeRes = computeRelayFee(policy, M);
  if (!feeRes.ok) return feeRes;

  const body = {
    document: String(document),
    maxSats: feeRes.maxSatsOut,
    relayHop: hopIn - 1,
    routeId: crypto.randomBytes(8).toString('hex')
  };
  if (inbound.blobIndex != null) body.blobIndex = Number(inbound.blobIndex);
  if (inbound.blobTotal != null) body.blobTotal = Number(inbound.blobTotal);
  if (inbound.contentHashHex || inbound.contentHash) {
    body.contentHashHex = String(inbound.contentHashHex || inbound.contentHash).toLowerCase();
  }
  return { ok: true, body, feeSats: feeRes.feeSats, maxSatsOut: feeRes.maxSatsOut };
}

/**
 * @param {number} maxSatsIn
 * @param {number} maxSatsOut
 * @returns {boolean} the forwarded budget is smaller and still at least 1 sat
 * @private
 */
function assertMonotoneBudget (maxSatsIn, maxSatsOut) {
  const a = Number(maxSatsIn);
  const b = Number(maxSatsOut);
  return Number.isFinite(a) && Number.isFinite(b) && b < a && b >= 1;
}

/**
 * @private
 * @param {*} value
 * @returns {number}
 */
function jsonBytes (value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * @private
 * @param {Object} item
 * @param {number} pageBytes
 * @returns {Object[]|null} slices, or null when even one blob per slice does not fit
 */
function sliceItemBlobs (item, pageBytes) {
  const blobs = Array.isArray(item.blobs) ? item.blobs : [];
  if (blobs.length < 2) return null;
  const base = Object.assign({}, item, { blobs: [], blobsPartial: true });
  if (base.documentBlobIndex && typeof base.documentBlobIndex === 'object') {
    base.documentBlobIndex = Object.assign({}, base.documentBlobIndex, { leavesInline: false, blobs: [] });
  }
  const baseBytes = jsonBytes(base);
  if (baseBytes >= pageBytes) return null;

  const slices = [];
  let current = [];
  let used = baseBytes;
  for (const blob of blobs) {
    const size = jsonBytes(blob) + 1;
    if (baseBytes + size > pageBytes) return null;
    if (current.length && used + size > pageBytes) {
      slices.push(Object.assign({}, base, { blobs: current }));
      current = [];
      used = baseBytes;
    }
    current.push(blob);
    used += size;
  }
  if (current.length) slices.push(Object.assign({}, base, { blobs: current }));
  return slices;
}

/**
 * Split `P2P_INVENTORY_RESPONSE` items into pages whose JSON fits one AMP
 * frame. Items that fit are packed greedily. An item larger than a page (e.g.
 * a sealed document with ~130 per-blob rows) is repeated with consecutive
 * slices of its `blobs` (`blobsPartial: true`) and its `documentBlobIndex`
 * leaves dropped (`leavesInline: false`); every slice still carries the item
 * id, root, and blob total, so a receiving {@link DocumentBook} upserts the
 * pages per blob without further work. Items that cannot be made to fit are
 * returned in `skipped`.
 * @param {Object[]} items
 * @param {Object} [opts]
 * @param {number} [opts.pageBytes=INVENTORY_RESPONSE_PAGE_BYTES] Max JSON bytes of one page's `items` array.
 * @returns {{ pages: Object[][], skipped: Object[] }}
 * @private
 */
function paginateInventoryItems (items, opts = {}) {
  const requested = Math.floor(Number(opts.pageBytes));
  const pageBytes = Number.isFinite(requested) && requested > 2 ? requested : INVENTORY_RESPONSE_PAGE_BYTES;
  const pages = [];
  const skipped = [];
  let current = [];
  let used = 2;

  const place = (entry, size) => {
    if (current.length && used + size + 1 > pageBytes) {
      pages.push(current);
      current = [];
      used = 2;
    }
    current.push(entry);
    used += size + (current.length > 1 ? 1 : 0);
  };

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const size = jsonBytes(item);
    if (size + 2 <= pageBytes) {
      place(item, size);
      continue;
    }
    const slices = sliceItemBlobs(item, pageBytes - 2);
    if (!slices) {
      skipped.push(item);
      continue;
    }
    for (const slice of slices) place(slice, jsonBytes(slice));
  }
  if (current.length) pages.push(current);
  return { pages, skipped };
}

module.exports = DocumentBook;
module.exports.DocumentBook = DocumentBook;
module.exports.DEFAULT_WEIGHTS = DEFAULT_WEIGHTS;
module.exports.TELEMETRY_TYPE = TELEMETRY_TYPE;
module.exports.TELEMETRY_VERSION = TELEMETRY_VERSION;
module.exports.HOP_PENALTY_MS = HOP_PENALTY_MS;
module.exports.offerKey = offerKey;
module.exports.BID_TYPE = BID_TYPE;
module.exports.ASK_TYPE = ASK_TYPE;
module.exports.DEFAULT_BID_TTL_SECONDS = DEFAULT_BID_TTL_SECONDS;
module.exports.SCORE_UNKNOWN = SCORE_UNKNOWN;
module.exports.SCORE_INVENTORY_ONLY = SCORE_INVENTORY_ONLY;
module.exports.MAX_PROVIDERS = MAX_PROVIDERS;
module.exports.settlementDedupeKey = settlementDedupeKey;
module.exports.createDocumentPurchaseSession = createDocumentPurchaseSession;
module.exports.isDuplicateSettlement = isDuplicateSettlement;
module.exports.rememberSettlement = rememberSettlement;
module.exports.findSession = findSession;
module.exports.listRefundCandidates = listRefundCandidates;
module.exports.computeRelayFee = computeRelayFee;
module.exports.buildForwardedDocumentRequest = buildForwardedDocumentRequest;
module.exports.assertMonotoneBudget = assertMonotoneBudget;
module.exports.paginateInventoryItems = paginateInventoryItems;

const DocumentBlobTransferBook = (function () {
/**
 * @fileoverview Buyer-side reassembly of indexed `P2P_FILE_SEND` blob frames
 * into a {@link Document}: purchase expectations, per-origin quotas, and
 * verify-before-pay for sealed per-blob frames.
 */

const crypto = require('crypto');
const { MAX_DOCUMENT_BLOBS, DOCUMENT_SEALED_CHUNK_BYTES } = require('../constants');

const INCOMPLETE_TRANSFER_TTL_MS = 10 * 60 * 1000;
// Default lifetime of a purchase expectation (refreshed by matching frames).
const EXPECTATION_TTL_MS = 60 * 60 * 1000;
// Max concurrent unsolicited incomplete transfers.
const MAX_PENDING_BLOB_TRANSFERS = 64;
// Max unsolicited incomplete transfers one origin may hold.
const MAX_PENDING_BLOB_TRANSFERS_PER_ORIGIN = 8;
// Byte budget across every incomplete transfer: one maximum sealed file
// (ciphertext; the last chunk is short, so this is a few mebibytes over the
// 2^32 − 1 byte plaintext cap).
const MAX_PENDING_BLOB_BYTES = MAX_DOCUMENT_BLOBS * DOCUMENT_SEALED_CHUNK_BYTES;

/**
 * @param {*} v
 * @returns {string|null}
 * @private
 */
function _hex64OrNull (v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

/**
 * Pending-transfer map key: document id + Merkle root (`unindexed` when rootless).
 * @param {string} documentId
 * @param {string|null} merkleRootHex
 * @returns {string}
 * @private
 */
function transferKey (documentId, merkleRootHex) {
  return `${documentId}|${merkleRootHex || 'unindexed'}`;
}

/**
 * Buyer-side reassembly of indexed blob transfers. Extends {@link Book}:
 * assembly rows are the book map (oldest first). Expectations stay in their
 * own map so a purchase pin is not evicted as an ordinary row.
 *
 * Two tables:
 * - **Expectations** (`expectTransfer`): what the buyer asked / paid for.
 *   Only the local caller writes them; unsolicited frames can never evict
 *   them. Each lives until `expiresAt` (caller-set, default an hour), is
 *   refreshed by matching frames
 *   ({@link DocumentBlobTransferBook#touch}), and ends with
 *   {@link DocumentBlobTransferBook#releaseTransfer} or completion.
 * - **Assembly rows** (`ingest`): bytes received so far. Rows backed by an
 *   expectation are *pinned*; others are unsolicited and bounded by
 *   `maxPending` rows overall, `maxPendingPerOrigin` rows and
 *   `maxPendingBytesPerOrigin` bytes per sending peer, idle `ttlMs`, and are
 *   evicted (oldest first) before any pinned row. A row whose `total`
 *   contradicts the expectation (planted before the purchase) is replaced.
 */
class DocumentBlobTransferBook extends Book {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.ttlMs] drop unsolicited incomplete transfers idle this long
   * @param {number} [opts.expectationTtlMs] default expectation lifetime
   * @param {number} [opts.maxPending] max concurrent unsolicited incomplete transfers
   * @param {number} [opts.maxExpectations] max concurrent expectations (oldest released first; defaults to `maxPending`)
   * @param {number} [opts.maxPendingPerOrigin] max unsolicited rows one origin may hold
   * @param {number} [opts.maxPendingBytesPerOrigin] unsolicited byte quota per origin (default a quarter of `maxPendingBytes`)
   * @param {number} [opts.maxParts] max `blobTotal` for one transfer
   * @param {number} [opts.maxPendingBytes] byte budget across every incomplete transfer
   * @param {Function} [opts.now] clock in ms (tests)
   */
  constructor (opts = {}) {
    const positive = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const maxPending = positive(opts.maxPending, MAX_PENDING_BLOB_TRANSFERS);
    const bookSettings = { maxEntries: maxPending };
    if (typeof opts.now === 'function') bookSettings.now = opts.now;
    super(bookSettings);
    // Assembly rows are the Book map. Expectations stay separate.
    /** @type {Map<string, object>} */
    this._pending = this._entries;
    // Purchase expectations.
    /** @type {Map<string, object>} */
    this._expectations = new Map();
    // Unsolicited bytes per origin.
    /** @type {Map<string, number>} */
    this._originBytes = new Map();
    this._pendingBytes = 0;
    this.ttlMs = opts.ttlMs != null ? Number(opts.ttlMs) : INCOMPLETE_TRANSFER_TTL_MS;
    this.expectationTtlMs = positive(opts.expectationTtlMs, EXPECTATION_TTL_MS);
    this.maxPending = maxPending;
    this.maxExpectations = positive(opts.maxExpectations, this.maxPending);
    this.maxPendingPerOrigin = positive(opts.maxPendingPerOrigin, MAX_PENDING_BLOB_TRANSFERS_PER_ORIGIN);
    this.maxParts = positive(opts.maxParts, MAX_DOCUMENT_BLOBS);
    this.maxPendingBytes = positive(opts.maxPendingBytes, MAX_PENDING_BLOB_BYTES);
    this.maxPendingBytesPerOrigin = positive(opts.maxPendingBytesPerOrigin, Math.floor(this.maxPendingBytes / 4));
  }

  /**
   * Maximum number of unsolicited assembly rows (`maxPending`). Pinned expectations are not counted against this maximum.
   * @returns {number}
   */
  get capacity () {
    return this.maxPending;
  }

  /**
   * @param {object} obj P2P_FILE_SEND JSON object
   * @returns {{ ok: boolean, error: (string|undefined), unindexed: (boolean|undefined), documentId: (string|undefined), bytes: (Buffer|undefined), blobIndex: (number|undefined), blobTotal: (number|undefined), blobHashHex: (string|undefined), merkleRootHex: (string|undefined), contentSha256: (string|undefined) }}
   */
  static parseFrame (obj) {
    if (!obj || typeof obj !== 'object') return { ok: false, error: 'missing object' };
    const documentId = String(obj.name || obj.documentId || '').trim();
    if (!documentId) return { ok: false, error: 'missing document id' };
    const bodyB64 = obj.body != null ? String(obj.body) : '';
    let bytes;
    try {
      bytes = Buffer.from(bodyB64, 'base64');
    } catch (_) {
      return { ok: false, error: 'invalid base64 body' };
    }

    const hasIndex = obj.blobIndex != null || obj.blobHashHex != null || obj.merkleRootHex != null;
    if (!hasIndex) {
      return {
        ok: true,
        unindexed: true,
        documentId,
        bytes,
        blobIndex: 0,
        blobTotal: 1,
        blobHashHex: crypto.createHash('sha256').update(bytes).digest('hex'),
        merkleRootHex: null,
        contentSha256: crypto.createHash('sha256').update(bytes).digest('hex')
      };
    }

    const blobIndex = Math.round(Number(obj.blobIndex));
    const blobTotal = Math.round(Number(obj.blobTotal != null ? obj.blobTotal : 1));
    const blobHashHex = String(obj.blobHashHex || '').trim().toLowerCase();
    const merkleRootHex = obj.merkleRootHex != null
      ? String(obj.merkleRootHex).trim().toLowerCase()
      : null;
    if (!Number.isFinite(blobIndex) || blobIndex < 0) {
      return { ok: false, error: 'invalid blobIndex' };
    }
    if (!Number.isFinite(blobTotal) || blobTotal < 1) {
      return { ok: false, error: 'invalid blobTotal' };
    }
    if (!/^[0-9a-f]{64}$/.test(blobHashHex)) {
      return { ok: false, error: 'invalid blobHashHex' };
    }
    if (!Document.verifyBlob(bytes, blobHashHex)) {
      return { ok: false, error: 'blob hash mismatch' };
    }
    return {
      ok: true,
      unindexed: false,
      documentId,
      bytes,
      blobIndex,
      blobTotal,
      blobHashHex,
      merkleRootHex,
      contentSha256: obj.contentSha256 != null
        ? String(obj.contentSha256).trim().toLowerCase()
        : null,
      paymentHashHex: _hex64OrNull(obj.paymentHashHex),
      // Only per-blob leaves commit their IV; a whole-document sale's IV is not in the tree.
      leafIv: obj.perBlob === true && obj.iv != null && obj.iv !== '' ? String(obj.iv) : null,
      chunkBytes: obj.chunkBytes != null ? Number(obj.chunkBytes) : null
    };
  }

  /**
   * Verify-before-pay: check one free sealed per-blob `P2P_FILE_SEND` body
   * (ciphertext of blob `i`) against the document root **before** funding the
   * HTLC for `K_i`. The ciphertext must hash to its `blobHashHex` and the leaf
   * `(blobHash, paymentHash, iv)` must open to the root with the frame's
   * inclusion proof (or `expected.proof`). Pins from verified offer leaves
   * ({@link Document.verifyOfferLeaves}) are enforced when given.
   * @param {Object} obj raw `P2P_FILE_SEND` body (`sealed`, `perBlob`)
   * @param {Object} expected
   * @param {string} expected.merkleRootHex
   * @param {number} expected.blobTotal
   * @param {number} [expected.blobIndex]
   * @param {string} [expected.blobHashHex]
   * @param {string} [expected.paymentHashHex]
   * @param {string} [expected.iv]
   * @param {string[]} [expected.proof]
   * @returns {{ ok: boolean, error: (string|undefined), blobIndex: (number|undefined), blobHashHex: (string|undefined), paymentHashHex: (string|null|undefined), iv: (string|null|undefined), bytes: (Buffer|undefined) }}
   */
  static verifySealedFrame (obj, expected = {}) {
    const frame = DocumentBlobTransferBook.parseFrame(obj);
    if (!frame.ok) return { ok: false, error: frame.error };
    if (frame.unindexed) return { ok: false, error: 'not an indexed blob frame' };
    const root = _hex64OrNull(expected.merkleRootHex);
    if (!root) return { ok: false, error: 'expected merkleRootHex required' };
    if (frame.merkleRootHex !== root) return { ok: false, error: 'merkleRootHex mismatch', blobIndex: frame.blobIndex };
    const total = Math.round(Number(expected.blobTotal));
    if (frame.blobTotal !== total) return { ok: false, error: 'blobTotal mismatch', blobIndex: frame.blobIndex };
    if (expected.blobIndex != null && frame.blobIndex !== Number(expected.blobIndex)) {
      return { ok: false, error: 'blobIndex mismatch', blobIndex: frame.blobIndex };
    }
    const paymentHashHex = _hex64OrNull(obj.paymentHashHex);
    const iv = obj.iv != null && obj.iv !== '' ? String(obj.iv) : null;
    const wantBlob = _hex64OrNull(expected.blobHashHex);
    if (wantBlob && wantBlob !== frame.blobHashHex) return { ok: false, error: 'blob hash is not the advertised leaf', blobIndex: frame.blobIndex };
    const wantPay = _hex64OrNull(expected.paymentHashHex);
    if (wantPay && wantPay !== paymentHashHex) return { ok: false, error: 'payment hash is not the advertised leaf', blobIndex: frame.blobIndex };
    if (expected.iv != null && expected.iv !== '' && !Document.sameIv(expected.iv, iv)) {
      return { ok: false, error: 'iv is not the advertised leaf', blobIndex: frame.blobIndex };
    }
    const out = { ok: true, blobIndex: frame.blobIndex, blobHashHex: frame.blobHashHex, paymentHashHex, iv, bytes: frame.bytes };
    const proof = Array.isArray(obj.proof) ? obj.proof : expected.proof;
    if (!Array.isArray(proof)) return { ok: false, error: 'missing inclusion proof', blobIndex: frame.blobIndex };
    if (!Document.verifyInclusion({ merkleRootHex: root, blobTotal: total, blobIndex: frame.blobIndex, blobHashHex: frame.blobHashHex, paymentHashHex, iv: frame.leafIv, proof })) {
      return { ok: false, error: 'inclusion proof does not open to merkleRootHex', blobIndex: frame.blobIndex };
    }
    return out;
  }

  /**
   * @param {object} row
   * @param {number} delta
   * @private
   */
  _countOriginBytes (row, delta) {
    if (row.pinned || !row.origin) return;
    const next = (this._originBytes.get(row.origin) || 0) + delta;
    if (next > 0) this._originBytes.set(row.origin, next);
    else this._originBytes.delete(row.origin);
  }

  /**
   * Remove an assembly row and release its bytes from the budgets.
   * @param {string} key
   * @private
   */
  _drop (key) {
    const row = this._pending.get(key);
    if (!row) return;
    this._pendingBytes -= row.bytes || 0;
    this._countOriginBytes(row, -(row.bytes || 0));
    this._pending.delete(key);
  }

  /**
   * Mark a row as backed by an expectation (moves its bytes out of the
   * unsolicited per-origin quota).
   * @param {object} row
   * @private
   */
  _pin (row) {
    if (row.pinned) return;
    this._countOriginBytes(row, -(row.bytes || 0));
    row.pinned = true;
  }

  /**
   * Pre-register expected leaves (from inventory DocumentBlobIndex).
   * @param {object} opts
   * @param {string[]} [opts.blobHashHexes] expected blob hash per blob index; empty or null
   * entries leave that index unchecked here (the sealed per-blob path refuses them once any
   * index is pinned: that blob was not bought)
   * @param {string[]} [opts.paymentHashHexes] expected sealed payment hash (SHA256(K_i)) per blob index
   * @param {string[]} [opts.ivs] advertised AES-GCM IV (base64) per blob index
   * @param {string[]} [opts.origins] peer the index was bought from (its frame may displace
   * another origin's alternate when the IV is not advertised)
   * @param {boolean} [opts.merge] add these pins to an existing expectation for the same
   * document and root (same `total`) instead of replacing it, so buying blob j keeps blob i pinned
   * @param {number} [opts.expiresAt] epoch ms the expectation lapses (session lifetime)
   * @param {number} [opts.ttlMs] lifetime from now (and refresh step) when `expiresAt` is not given
   * @returns {Object|null} the expectation row
   */
  expectTransfer (opts = {}) {
    this._purgeExpired();
    const documentId = String(opts.documentId || '').trim();
    if (!documentId) return null;
    const merkleRootHex = opts.merkleRootHex
      ? String(opts.merkleRootHex).toLowerCase()
      : null;
    const total = Math.round(Number(opts.total || opts.blobTotal || 0));
    if (total > this.maxParts) return null;
    if (Array.isArray(opts.blobHashHexes) && opts.blobHashHexes.length > this.maxParts) return null;
    for (const list of [opts.paymentHashHexes, opts.ivs, opts.origins]) {
      if (Array.isArray(list) && list.length > this.maxParts) return null;
    }
    const pins = (list, lower = true) => (Array.isArray(list)
      ? Array.from(list, (h) => (h ? (lower ? String(h).toLowerCase() : String(h)) : null))
      : null);
    const expectedHashes = pins(opts.blobHashHexes);
    const expectedPaymentHashes = pins(opts.paymentHashHexes);
    // IVs are base64 and origins are peer names: case matters.
    const expectedIvs = pins(opts.ivs, false);
    const expectedOrigins = pins(opts.origins, false);
    const key = transferKey(documentId, merkleRootHex);
    const now = this.now();
    const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : this.expectationTtlMs;
    const expiresAt = Number(opts.expiresAt) > 0 ? Number(opts.expiresAt) : now + ttlMs;
    const prior = opts.merge ? this._expectations.get(key) : null;
    if (prior && (!prior.total || !(total > 0) || prior.total === total)) {
      const merge = (a, b) => {
        if (!a || !b) return a || b;
        return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => b[i] || a[i] || null);
      };
      prior.expectedHashes = merge(prior.expectedHashes, expectedHashes);
      prior.expectedPaymentHashes = merge(prior.expectedPaymentHashes, expectedPaymentHashes);
      prior.expectedIvs = merge(prior.expectedIvs, expectedIvs);
      prior.expectedOrigins = merge(prior.expectedOrigins, expectedOrigins);
      if (!prior.total && total > 0) prior.total = total;
      prior.ttlMs = Math.max(prior.ttlMs || 0, ttlMs);
      prior.expiresAt = Math.max(prior.expiresAt || 0, expiresAt);
      prior.updated = now;
      this._reconcileRow(prior, true);
      return prior;
    }
    this._expectations.delete(key);
    const row = {
      key,
      documentId,
      merkleRootHex,
      total: Number.isFinite(total) && total > 0 ? total : null,
      expectedHashes,
      expectedPaymentHashes,
      expectedIvs,
      expectedOrigins,
      contentSha256: opts.contentSha256
        ? String(opts.contentSha256).toLowerCase()
        : null,
      ttlMs,
      expiresAt,
      created: now,
      updated: now
    };
    this._expectations.set(key, row);
    while (this._expectations.size > this.maxExpectations) {
      this.releaseTransfer(this._expectations.keys().next().value);
    }
    this._reconcileRow(row, true);
    return row;
  }

  /**
   * Line the assembly row up with its expectation. A row built before the
   * purchase is unsolicited (possibly planted), and a part it holds would
   * shadow the seller's frame for that index, so it is dropped; a pinned row
   * loses only parts that contradict newly merged pins, or all of them when
   * the total disagrees.
   * @param {object} exp
   * @param {boolean} [checkParts] re-hash held parts against the pins (after a merge)
   * @private
   */
  _reconcileRow (exp, checkParts = false) {
    const row = this._pending.get(exp.key);
    if (!row) return;
    if (!row.pinned || (exp.total && row.total !== exp.total)) {
      this._drop(exp.key);
      return;
    }
    if (!checkParts) return;
    const hashes = exp.expectedHashes;
    const pays = exp.expectedPaymentHashes;
    if (!hashes && !pays) return;
    for (const [index, bytes] of row.parts) {
      const pin = hashes && hashes[index];
      const wantPay = pays && pays[index];
      const held = row.leaves.get(index);
      const hashMiss = !!(pin && !Document.verifyBlob(bytes, pin));
      const payMiss = !!(wantPay && (!held || held.paymentHashHex !== wantPay));
      if (!hashMiss && !payMiss) continue;
      row.parts.delete(index);
      row.leaves.delete(index);
      row.bytes -= bytes.length;
      this._pendingBytes -= bytes.length;
    }
  }

  /**
   * Expectations registered for a document (any root). Lets the per-blob
   * sealed path refuse frames whose root / total disagree with what the buyer
   * actually asked for.
   * @param {string} documentId
   * @returns {Object[]} rows from {@link DocumentBlobTransferBook#expectTransfer}
   */
  expectedFor (documentId) {
    this._purgeExpired();
    const id = String(documentId || '').trim();
    const out = [];
    for (const row of this._expectations.values()) if (row.documentId === id) out.push(row);
    return out;
  }

  /**
   * Extend an expectation by its refresh step (a matching frame arrived).
   * @param {string} documentId
   * @param {string|null} [merkleRootHex]
   * @returns {boolean} true when an expectation was refreshed
   */
  touch (documentId, merkleRootHex = null) {
    const exp = this._expectations.get(transferKey(String(documentId || '').trim(), merkleRootHex ? String(merkleRootHex).toLowerCase() : null));
    if (!exp) return false;
    const now = this.now();
    exp.updated = now;
    exp.expiresAt = Math.max(exp.expiresAt || 0, now + (exp.ttlMs || this.expectationTtlMs));
    return true;
  }

  /**
   * End a purchase session: drop its expectation and any partial bytes.
   * @param {Object|string} opts `{ documentId, merkleRootHex }` or a transfer key
   * @returns {boolean}
   */
  releaseTransfer (opts = {}) {
    const key = typeof opts === 'string'
      ? opts
      : transferKey(String(opts.documentId || '').trim(), opts.merkleRootHex ? String(opts.merkleRootHex).toLowerCase() : null);
    const had = this._expectations.delete(key);
    if (this._pending.has(key)) {
      this._drop(key);
      return true;
    }
    return had;
  }

  /**
   * Drop expectations past `expiresAt` and unsolicited rows idle longer than
   * `ttlMs`; a pinned row outlives the idle limit while its expectation does.
   * @private
   */
  _purgeExpired () {
    const now = this.now();
    for (const [k, exp] of this._expectations.entries()) {
      if (now <= exp.expiresAt) continue;
      this._expectations.delete(k);
      const row = this._pending.get(k);
      // A pin lasts only while the expectation does. After that the row is
      // unsolicited: idle expiry, caps, and origin quotas apply to it.
      if (row && row.pinned) {
        row.pinned = false;
        this._countOriginBytes(row, row.bytes || 0);
      }
    }
    for (const [k, row] of this._pending.entries()) {
      if (row.pinned && this._expectations.has(k)) continue;
      if (now - (row.updated || row.created) > this.ttlMs) this._drop(k);
    }
    this._evictOldestIfOverCap();
  }

  /**
   * Evict oldest unsolicited rows until under `maxPending` (never a pinned row).
   * @param {string} [keep] key that must not be evicted to make room
   * @private
   */
  _evictOldestIfOverCap (keep = null) {
    let unsolicited = 0;
    for (const row of this._pending.values()) if (!row.pinned) unsolicited++;
    for (const [k, row] of this._pending.entries()) {
      if (unsolicited <= this.maxPending) break;
      if (row.pinned || k === keep) continue;
      this._drop(k);
      unsolicited--;
    }
  }

  /**
   * Evict oldest unsolicited rows until `need` more bytes fit the global budget.
   * @param {number} need
   * @param {string} keep
   * @returns {boolean} whether the bytes now fit
   * @private
   */
  _makeRoom (need, keep) {
    for (const [k, row] of this._pending.entries()) {
      if (this._pendingBytes + need <= this.maxPendingBytes) break;
      if (row.pinned || k === keep) continue;
      this._drop(k);
    }
    return this._pendingBytes + need <= this.maxPendingBytes;
  }

  /**
   * @param {object} frame from {@link DocumentBlobTransferBook.parseFrame}
   * @param {Object} [opts]
   * @param {string} [opts.origin] sending peer (per-origin quotas for unsolicited rows)
   * @returns {{ status: string, error: (string|undefined), documentId: (string|undefined), buffer: (Buffer|undefined), merkleRootHex: (string|undefined), verified: (boolean|undefined), unindexed: (boolean|undefined), blobIndex: (number|undefined), received: (number|undefined), total: (number|undefined) }}
   */
  ingest (frame, opts = {}) {
    this._purgeExpired();
    const origin = opts && opts.origin != null && opts.origin !== '' ? String(opts.origin) : null;
    if (!frame || !frame.ok) {
      return { status: 'reject', error: (frame && frame.error) || 'bad frame' };
    }

    // Unindexed whole-body frame: accept as a single verified document.
    if (frame.unindexed) {
      return {
        status: 'complete',
        documentId: frame.documentId,
        buffer: frame.bytes,
        merkleRootHex: Document.rootHexFromBlobHashes([frame.blobHashHex]),
        verified: true,
        unindexed: true,
        blobIndex: 0,
        received: 1,
        total: 1
      };
    }

    if (!Document.verifyBlob(frame.bytes, frame.blobHashHex)) {
      return {
        status: 'reject',
        error: 'blob hash mismatch',
        documentId: frame.documentId,
        blobIndex: frame.blobIndex
      };
    }
    if (frame.blobTotal > this.maxParts) {
      return {
        status: 'reject',
        error: `blobTotal exceeds ${this.maxParts}`,
        documentId: frame.documentId
      };
    }
    if (frame.blobIndex >= frame.blobTotal) {
      return {
        status: 'reject',
        error: 'blobIndex out of range',
        documentId: frame.documentId,
        blobIndex: frame.blobIndex
      };
    }

    const key = transferKey(frame.documentId, frame.merkleRootHex);
    const reject = (error) => ({ status: 'reject', error, documentId: frame.documentId, blobIndex: frame.blobIndex });
    const exp = this._expectations.get(key) || null;
    if (exp) {
      if (exp.total != null && exp.total !== frame.blobTotal) return reject('blobTotal mismatch');
      if (exp.expectedHashes && exp.expectedHashes[frame.blobIndex] &&
          exp.expectedHashes[frame.blobIndex] !== frame.blobHashHex) {
        return reject('blob hash not in advertised index');
      }
      const wantPay = exp.expectedPaymentHashes && exp.expectedPaymentHashes[frame.blobIndex];
      if (wantPay && frame.paymentHashHex !== wantPay) return reject('payment hash not in advertised index');
    }
    let row = this._pending.get(key);
    if (row && exp) this._reconcileRow(exp);
    row = this._pending.get(key);
    if (!row) {
      if (!exp && origin) {
        let held = 0;
        for (const r of this._pending.values()) if (!r.pinned && r.origin === origin) held++;
        if (held >= this.maxPendingPerOrigin) return reject('too many pending blob transfers from this peer');
      }
      row = {
        key,
        documentId: frame.documentId,
        merkleRootHex: frame.merkleRootHex,
        total: exp && exp.total != null ? exp.total : frame.blobTotal,
        contentSha256: frame.contentSha256,
        origin,
        pinned: !!exp,
        parts: new Map(),
        leaves: new Map(),
        bytes: 0,
        created: this.now(),
        updated: this.now()
      };
      this._pending.set(key, row);
      this._evictOldestIfOverCap(row.pinned ? null : key);
      // Cap eviction may have dropped this brand-new row under pressure.
      if (!this._pending.has(key)) return reject('too many pending blob transfers');
    }
    row.updated = this.now();
    if (exp) this.touch(frame.documentId, frame.merkleRootHex);
    if (row.total == null) row.total = frame.blobTotal;
    if (row.total !== frame.blobTotal) return reject('blobTotal mismatch');
    if (row.merkleRootHex && frame.merkleRootHex && row.merkleRootHex !== frame.merkleRootHex) {
      return reject('merkleRootHex mismatch');
    }
    if (!row.merkleRootHex && frame.merkleRootHex) {
      row.merkleRootHex = frame.merkleRootHex;
    }

    if (!row.parts.has(frame.blobIndex)) {
      const need = frame.bytes.length;
      if (!row.pinned && row.origin && (this._originBytes.get(row.origin) || 0) + need > this.maxPendingBytesPerOrigin) {
        return reject('pending blob bytes exceeded for this peer');
      }
      if (!(row.pinned ? this._makeRoom(need, key) : this._pendingBytes + need <= this.maxPendingBytes)) {
        return reject('pending blob bytes exceeded');
      }
      row.parts.set(frame.blobIndex, frame.bytes);
      row.leaves.set(frame.blobIndex, { paymentHashHex: frame.paymentHashHex || null, iv: frame.leafIv || null });
      row.bytes += need;
      this._pendingBytes += need;
      this._countOriginBytes(row, need);
    }

    if (row.parts.size < row.total) {
      return {
        status: 'need_more',
        documentId: frame.documentId,
        blobIndex: frame.blobIndex,
        received: row.parts.size,
        total: row.total,
        merkleRootHex: row.merkleRootHex
      };
    }

    const assembled = Document.reassemble(row.parts, row.total, row.merkleRootHex, { leaves: row.leaves });
    this._drop(key);
    if (!assembled.ok) {
      return {
        status: 'reject',
        error: assembled.error || 'reassemble failed',
        documentId: frame.documentId
      };
    }
    if (exp) this._expectations.delete(key);
    const contentSha256 = (exp && exp.contentSha256) || row.contentSha256;
    if (contentSha256) {
      const full = crypto.createHash('sha256').update(assembled.buffer).digest('hex');
      if (full !== contentSha256) {
        return {
          status: 'reject',
          error: 'contentSha256 mismatch',
          documentId: frame.documentId
        };
      }
    }
    return {
      status: 'complete',
      documentId: frame.documentId,
      buffer: assembled.buffer,
      merkleRootHex: assembled.merkleRootHex || row.merkleRootHex,
      verified: true,
      unindexed: false,
      received: row.total,
      total: row.total
    };
  }

  /**
   * Number of in-flight transfers (expected or with bytes held).
   * @type {number}
   */
  get pendingCount () {
    let count = this._expectations.size;
    for (const k of this._pending.keys()) if (!this._expectations.has(k)) count++;
    return count;
  }

  /**
   * Bytes held across every in-flight transfer.
   * @type {number}
   */
  get pendingBytes () {
    return this._pendingBytes;
  }
}

DocumentBlobTransferBook.MAX_PENDING_PER_ORIGIN = MAX_PENDING_BLOB_TRANSFERS_PER_ORIGIN;
  return DocumentBlobTransferBook;
})();
module.exports.DocumentBlobTransferBook = DocumentBlobTransferBook;
