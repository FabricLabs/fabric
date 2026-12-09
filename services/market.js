'use strict';

/**
 * @fileoverview Consumer budget agent for the Fabric document market.
 *
 * A `Market` holds a sats budget and a list of wanted documents. On each
 * `tick()` it refreshes peer inventories, asks the local `DocumentBook` for
 * the best seller of each wanted document (public listings name only a
 * document id, its size, blob count, and price), and buys the blobs it still
 * needs through negotiated exchanges (`types/documentExchange`, driven by
 * `Peer#openDocumentExchange`), at most `DocumentExchange.MAX_EXCHANGE_BLOBS`
 * blobs per exchange.
 *
 * One exchange is one purchase session. The seller re-encrypts the blobs
 * under a fresh secret for this buyer and sends signed terms (price, the
 * ciphertext hashes, `paymentHash = SHA256(S)`) and the ciphertexts. Only once
 * every committed ciphertext is held (`documentExchangeDelivered`) does the
 * session pay: an L1 HTLC built here from the terms (funded through the
 * injected `pay` callback), or an HTLC on an open payment channel. Credit
 * (pay after the blobs open, by channel transfer) and free exchanges get the
 * secret first. The secret arrives as the seller's reveal, its on-chain claim
 * witness (`claimObserved` / `observeTransaction`), or a channel fulfil; a
 * blob that does not open under it is a fraud proof against the signed
 * terms. Delivery, refund, and fraud outcomes feed the book's local telemetry.
 *
 * Budget: every sat is in exactly one bucket — `reservedSats` (committed to
 * a session that has not paid yet, including fundings whose outcome is
 * unknown), `lockedSats` (paid into an HTLC that is not resolved: delivery
 * pending, timed out awaiting refund, channel HTLC in flight), `spentSats`
 * (delivered, claimed, or fulfilled). `spentSats + reservedSats + lockedSats
 * <= budgetSats` always holds; sats return to the budget only once an HTLC
 * provably cannot pay out (refund confirmed, channel HTLC failed, or funding
 * definitively absent past `fundingSafetyMs`).
 *
 * Opened blobs are kept in memory until the document is whole, then emitted
 * as `documentAssembled` (and stored on the Peer when it can). Follows the
 * Fabric Agent contract: `start()` / `stop()` / `tick()`, state under
 * `_state.content`, `debug` / `error` events.
 */

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const { HTLC_MINIMUM_SATS, MAX_DOCUMENT_BLOBS } = require('../constants');
const Service = require('../types/service');
const DocumentBook = require('../types/documentBook');
const DocumentExchange = require('../types/documentExchange');
const Htlc = require('../types/htlc');
const { networkForFabricName } = require('../types/policy');
const { isTestNetwork, normalizeNetworkName } = require('../types/channel');

/** @private */
const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * statuses whose amount is reserved (nothing paid, or payment outcome unknown)
 * @private
 */
const RESERVED_STATUSES = ['open', 'quote_pending', 'awaiting_funding', 'funding', 'funding_unknown', 'channel_pending'];
/**
 * statuses whose amount sits in an unresolved HTLC
 * @private
 */
const LOCKED_STATUSES = ['delivery_pending', 'settling', 'refund_pending'];
/**
 * sessions that block another purchase of the same blob
 * @private
 */
const BLOCKING_STATUSES = RESERVED_STATUSES.concat(['delivery_pending', 'settling']);

/**
 * Translate `proximityWeight` (0..1) into offer-book ranking weights: higher
 * proximity shifts weight from price toward measured latency + hops.
 * @param {number} proximityWeight
 * @returns {{ price: number, latency: number, peerScore: number, completeness: number }}
 * @private
 */
function weightsForProximity (proximityWeight) {
  const p = Math.min(1, Math.max(0, Number(proximityWeight) || 0));
  // Keep reliability (peerScore) and completeness fixed; split the remaining 0.7.
  const latency = 0.1 + (0.5 * p);
  const price = 0.7 - latency;
  return { price, latency, peerScore: 0.2, completeness: 0.1 };
}

/**
 * Seller-scoped settlement key: one purchase of a set of blobs per seller. A
 * failed or refunded purchase from one seller never blocks buying the blobs
 * from another.
 * @param {Object} session
 * @returns {string}
 * @private
 */
function sellerDedupeKey (session = {}) {
  const blobs = Array.isArray(session.blobIndexes) ? session.blobIndexes.join(',') : String(session.blobIndex != null ? session.blobIndex : 'all');
  return `${session.documentId}|${blobs}|${String(session.sellerId || session.seller || '')}`;
}

/**
 * a budget in whole sats: anything that is not a finite, safe amount is 0
 * @private
 */
function budgetOf (sats) {
  const n = Math.floor(Number(sats));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * Own-property read of a document-keyed record, so peer-supplied ids such as
 * `constructor` or `__proto__` are ordinary ids, never `Object.prototype`.
 * @private
 */
function ownRecord (map, key) {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/**
 * own-property write (`map['__proto__'] = v` would set the prototype)
 * @private
 */
function setRecord (map, key, value) {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

/** @private */
function errorMessage (e) {
  return e && e.message ? e.message : String(e);
}

/** @private */
/**
 * 64-hex x-only form of an x-only or compressed key, else null.
 * @private
 */
function xOnlyHex (key) {
  const hex = String(key || '').trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(hex)) return hex;
  if (/^0[23][0-9a-f]{64}$/.test(hex)) return hex.slice(2);
  return null;
}

/**
 * @param {Buffer|string} buf
 * @returns {string}
 * @private
 */
function sha256Hex (buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Document L1 sales may settle on mainnet. Payment channels stay refused
 * in `types/channel.js`. Unknown names are refused.
 * @param {*} name
 * @returns {string}
 * @private
 */
function marketNetwork (name) {
  const n = normalizeNetworkName(name || 'regtest');
  if (n === 'main' || n === 'mainnet' || n === 'bitcoin' || n === 'livenet') return 'mainnet';
  if (isTestNetwork(n)) return n;
  throw new Error(`Market: network "${n || String(name)}" refused`);
}

/**
 * origin name from a Peer event origin (object or string)
 * @private
 */
function originName (origin) {
  if (!origin) return null;
  if (typeof origin === 'object') return origin.name || origin.address || origin.id || null;
  return String(origin);
}

/**
 * Whether an offer is from the named seller: its id, its address, or its
 * public key (compressed or x-only).
 * @param {Object} offer
 * @param {string} seller
 * @returns {boolean}
 * @private
 */
function sellerMatches (offer, seller) {
  const want = String(seller || '').trim();
  if (!want) return true;
  if (String(offer.sellerId) === want || String(offer.sellerAddress) === want) return true;
  const xOnly = (v) => {
    const h = String(v || '').toLowerCase();
    return /^(02|03)[0-9a-f]{64}$/.test(h) ? h.slice(2) : (/^[0-9a-f]{64}$/.test(h) ? h : null);
  };
  const named = xOnly(want);
  return !!named && (named === xOnly(offer.sellerPubkey) || named === xOnly(offer.ampSignerPubkey));
}

class Market extends Service {
  /**
   * @param {Object} [settings]
   * @param {number} [settings.budgetSats=0] Total sats this agent may commit.
   * @param {number} [settings.perPlanMaxSats=0] Cap per document plan (0 = only the budget caps).
   * @param {number} [settings.proximityWeight=0.5] 0 = cheapest wins, 1 = nearest / fastest wins.
   * @param {number} [settings.tickMs=15000] Scheduler interval (0 = manual `tick()` only).
   * @param {number} [settings.inventoryEveryMs=30000] Minimum spacing between inventory refreshes per want.
   * @param {number} [settings.deliveryTimeoutMs=600000] Paid sessions without delivery time out after this (0 = never); funded L1 HTLCs then wait for refund.
   * @param {number} [settings.prepayTimeoutMs=60000] Wait this long for an exchange's terms and every ciphertext before giving up on the seller (nothing is paid before).
   * @param {boolean} [settings.credit=true] Take a seller's credit offer (`creditRateSats`) when a channel with it can pay: the secret comes first, and the blobs are paid with a channel transfer only once they open. Blobs that do not open are never paid.
   * @param {number} [settings.fundingSafetyMs=3600000] A funding whose outcome is unknown is released only after the address is reported unfunded this long after the last pay attempt.
   * @param {number} [settings.minHtlcLockBlocks=24] Refuse L1 HTLCs whose refund locktime is closer than this to the tip (or past).
   * @param {number} [settings.maxHtlcLockBlocks=4032] Refuse L1 HTLCs that lock funds longer than this (0 = no cap).
   * @param {number} [settings.channelExpirySlackBlocks=6] Blocks added to the channel's minimum HTLC expiry delta (tip skew).
   * @param {string|Function} [settings.refundAddress] Destination for buyer refunds (`(session) => address` allowed).
   * @param {number} [settings.refundFeeSats=150] Fee for the buyer refund transaction.
   * @param {number} [settings.refundConfirmations=1] Confirmations before a refund releases its budget.
   * @param {string|Buffer} [settings.refundPrivateKey] Buyer refund key (defaults to the Peer key when it matches).
   * @param {Function} [settings.tipHeight] `() => number` chain tip (else `attach({ tipHeight })`, the channel book, or `onBlock`).
   * @param {Function} [settings.now] clock override (`() => ms`), for tests.
   * @param {number} [settings.claimFeerate=1] sat/vB assumed when opening an L1 document HTLC. No fee oracle.
   * @param {string} [settings.network='regtest'] `regtest` / `signet` / `testnet` / `testnet4` / `testnet5` / `mainnet`.
   * @param {Object} [settings.book] `DocumentBook` settings.
   */
  constructor (settings = {}) {
    super(settings);

    this.settings = Object.assign({
      name: 'Market',
      budgetSats: 0,
      perPlanMaxSats: 0,
      proximityWeight: 0.5,
      tickMs: 15000,
      inventoryEveryMs: 30000,
      deliveryTimeoutMs: 10 * 60 * 1000,
      prepayTimeoutMs: 60 * 1000,
      credit: true,
      fundingSafetyMs: 60 * 60 * 1000,
      minHtlcLockBlocks: 24,
      maxHtlcLockBlocks: 4032,
      channelExpirySlackBlocks: 6,
      refundFeeSats: 150,
      refundConfirmations: 1,
      claimFeerate: 1,
      network: 'regtest',
      book: {}
    }, settings);
    this.settings.network = marketNetwork(this.settings.network);

    this.peer = null;
    this.book = (settings.book instanceof DocumentBook) ? settings.book : new DocumentBook(this.settings.book || {});
    this._pay = null;
    this._verify = null;
    this._addressFunded = null;
    this._getTransaction = null;
    this._broadcast = null;
    this._confirmations = null;
    this._tipFn = null;
    this._tip = null;
    this._timer = null;
    this._bound = null;
    this._opening = null;
    this._channels = null;
    this._channelsBound = null;
    // seller-scoped dedupe key → settlementId of the session that may have paid it
    this.paidSettlements = new Map();
    // documentId → Map(blobIndex → plaintext): opened blobs until the document
    // is whole. Saved in `export()`, so blobs already paid for survive a restart.
    this._parts = new Map();

    this._state.content = {
      status: 'idle',
      budgetSats: budgetOf(this.settings.budgetSats),
      spentSats: 0,
      reservedSats: 0,
      lockedSats: 0,
      wants: {},
      sessions: {},
      completed: {},
      lastTick: null
    };

    return this;
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  /**
   * @param {Object} deps
   * @param {Object} deps.peer `@fabric/core` Peer (inventory, document exchanges).
   * @param {DocumentBook} [deps.book] shared offer book (defaults to the agent's own).
   * @param {Function} [deps.pay] `async (session) => txid | { txid, txHex }` — funds the session HTLC address.
   * @param {Function} [deps.verify] `async (session, txid) => boolean` — L1 / Hub payment proof.
   * @param {Function} [deps.addressFunded] `async (address, session) => boolean | { funded, txid?, txHex? } | null` — `null` = unknown.
   * @param {Function} [deps.getTransaction] `async (txid) => txHex` — funding tx for refunds.
   * @param {Function} [deps.broadcast] `async (txHex, session) => txid` — broadcast a signed refund.
   * @param {Function} [deps.confirmations] `async (txid) => number` — refund confirmation depth.
   * @param {Function} [deps.tipHeight] `() => number` chain tip.
   * @param {Object} [deps.channels] `ChannelBook` (`types/channelBook`, or `{ sessionFor, tipHeight, publish }`).
   * @returns {Market}
   */
  attach (deps = {}) {
    if (deps.book instanceof DocumentBook) this.book = deps.book;
    if (typeof deps.pay === 'function') this._pay = deps.pay;
    if (typeof deps.verify === 'function') this._verify = deps.verify;
    if (typeof deps.addressFunded === 'function') this._addressFunded = deps.addressFunded;
    if (typeof deps.getTransaction === 'function') this._getTransaction = deps.getTransaction;
    if (typeof deps.broadcast === 'function') this._broadcast = deps.broadcast;
    if (typeof deps.confirmations === 'function') this._confirmations = deps.confirmations;
    if (typeof deps.tipHeight === 'function') this._tipFn = deps.tipHeight;
    if (deps.channels && typeof deps.channels.sessionFor === 'function') {
      this._unbindChannels();
      this._channels = deps.channels;
      if (typeof deps.channels.on === 'function') {
        this._channelsBound = {
          settled: (ev) => this.onChannelHtlcSettled(ev),
          action: (ev) => this._onChannelAction(ev)
        };
        deps.channels.on('htlcSettled', this._channelsBound.settled);
        deps.channels.on('channelAction', this._channelsBound.action);
      }
      this._reconcileChannels();
    }
    if (deps.peer) this._bindPeer(deps.peer);
    return this;
  }

  /** @private */
  _unbindChannels () {
    if (this._channels && this._channelsBound && typeof this._channels.removeListener === 'function') {
      this._channels.removeListener('htlcSettled', this._channelsBound.settled);
      this._channels.removeListener('channelAction', this._channelsBound.action);
    }
    this._channelsBound = null;
  }

  /** @private */
  _now () {
    return typeof this.settings.now === 'function' ? Number(this.settings.now()) : Date.now();
  }

  /**
   * Current chain tip: `settings.tipHeight`, then `attach({ tipHeight })`,
   * the channel book, then the last `onBlock` height.
   * @returns {number|null}
   */
  tipHeight () {
    for (const fn of [this.settings.tipHeight, this._tipFn, this._channels && this._channels.tipHeight && (() => this._channels.tipHeight())]) {
      if (typeof fn !== 'function') continue;
      let h = null;
      try { h = Number(fn()); } catch (_) { h = null; }
      if (Number.isFinite(h) && h > 0) return Math.floor(h);
    }
    return this._tip;
  }

  /**
   * HTLC helpers know regtest / testnet / signet address params only
   * @private
   */
  _htlcNetwork () {
    const n = this.settings.network;
    return (n === 'testnet4' || n === 'testnet5') ? 'testnet' : n;
  }

  /**
   * Phase 4 rail: when a Fabric payment channel (`Channel.Session`) is open
   * with the seller and holds enough balance, pay for the chunk with an
   * off-chain HTLC instead of an L1 funding transaction.
   * @private
   * @param {Object} offer
   * @param {number} amountSats
   * @returns {Object|null} open `Channel.Session` able to pay `amountSats`
   */
  _channelFor (offer, amountSats) {
    if (!this._channels) return null;
    const channel = this._sellerChannel(String(offer.sellerId || offer.sellerAddress || ''), this._verifiedSellerPubkeyHex(offer));
    if (!channel || channel.status !== 'open' || channel.balances.localSats < amountSats) return null;
    return channel;
  }

  /**
   * Credit rail: the seller offers the blob on credit (`creditRateSats`) and
   * an open channel with it can pay that on top of every credit purchase
   * not yet paid on it, above the channel reserve.
   * @private
   * @param {Object} offer
   * @returns {{ channel: Object, rateSats: number }|null}
   */
  _creditFor (offer) {
    if (this.settings.credit === false || !this._channels || !offer || offer.sealed !== true) return null;
    const rateSats = Math.floor(Number(offer.creditRateSats) || 0);
    if (!(rateSats > 0)) return null;
    if (Array.isArray(offer.paymentModes) && !offer.paymentModes.includes('credit')) return null;
    const channel = this._sellerChannel(String(offer.sellerId || offer.sellerAddress || ''), this._verifiedSellerPubkeyHex(offer));
    if (!channel || channel.status !== 'open' || typeof channel.transfer !== 'function') return null;
    const reserve = channel.state && channel.state.policy ? Math.max(0, Number(channel.state.policy.channelReserveSats) || 0) : 0;
    const owed = Object.values(this._state.content.sessions)
      .filter((s) => s.rail === 'credit' && !s.creditPaid && String(s.channelId) === String(channel.channelId) && BLOCKING_STATUSES.includes(s.status))
      .reduce((n, s) => n + s.amountSats, 0);
    if (channel.balances.localSats - reserve - owed < rateSats) return null;
    return { channel, rateSats };
  }

  /**
   * What a blob from this offer costs us: its credit price when that rail is
   * usable and no dearer than the HTLC ask, else the HTLC ask.
   * @private
   */
  _priceOf (offer) {
    const rate = Math.max(0, Math.floor(Number(offer.rateSats) || 0));
    const credit = this._creditFor(offer);
    return credit && (rate === 0 || credit.rateSats <= rate) ? credit.rateSats : rate;
  }

  /**
   * The rail and price for `count` blobs from `offer`, the same choice
   * {@link Market#openSession} makes. Credit is used only while the channel
   * has room for it (after `owedSats` already planned on that channel) and
   * the seller has not refused this want credit.
   * @private
   * @param {Object} want
   * @param {Object} offer
   * @param {number} count blobs
   * @param {Map<string, number>} [planned] credit already planned per channel id
   * @returns {{ rail: (string|null), amountSats: number, credit: (Object|null), channel: (Object|null), error: (string|undefined) }}
   */
  _railFor (want, offer, count, planned = null) {
    const rate = Math.max(0, Math.floor(Number(offer.rateSats) || 0));
    const refused = want && Array.isArray(want.creditRefused) && want.creditRefused.includes(String(offer.sellerId || offer.sellerAddress || ''));
    const credit = refused ? null : this._creditFor(offer);
    const plannedOwed = credit && planned ? (planned.get(String(credit.channel.channelId)) || 0) : 0;
    const onCredit = !!credit && (rate === 0 || credit.rateSats <= rate) &&
      credit.rateSats * count + this._creditOwed(credit.channel) + plannedOwed <= this._creditRoom(credit.channel);
    if (onCredit) return { rail: 'credit', amountSats: credit.rateSats * count, credit, channel: null };
    if (rate === 0) {
      // A credit-only listing is priced, never free.
      if (Math.floor(Number(offer.creditRateSats) || 0) > 0) return { rail: null, amountSats: 0, credit: null, channel: null, error: 'credit unavailable for a credit-only listing' };
      return { rail: 'free', amountSats: 0, credit: null, channel: null };
    }
    const amountSats = rate * count;
    const channel = this._channelFor(offer, amountSats);
    return { rail: channel ? 'channel' : 'htlc', amountSats, credit: null, channel };
  }

  /**
   * Price of buying `indexes` from `offer` in runs of
   * `DocumentExchange.MAX_EXCHANGE_BLOBS`, each on the rail it would use.
   * @private
   * @returns {{ costSats: number, groups: Array<{ indexes: number[], rail: (string|null), amountSats: number }>, error: (string|undefined) }}
   */
  _planGroups (want, offer, indexes) {
    const size = DocumentExchange.MAX_EXCHANGE_BLOBS;
    const planned = new Map();
    const groups = [];
    let costSats = 0;
    for (let i = 0; i < indexes.length; i += size) {
      const group = indexes.slice(i, i + size);
      const r = this._railFor(want, offer, group.length, planned);
      if (!r.rail) return { costSats, groups, error: r.error };
      if (r.rail === 'credit') {
        const id = String(r.credit.channel.channelId);
        planned.set(id, (planned.get(id) || 0) + r.amountSats);
      }
      groups.push({ indexes: group, rail: r.rail, amountSats: r.amountSats });
      costSats += r.amountSats;
    }
    return { costSats, groups };
  }

  /**
   * The channel with a seller. With a verified signer it is only the channel
   * whose remote key is that signer (either parity), never one that the
   * seller id or the item JSON's `sellerPubkey` names.
   * @private
   * @param {string} sellerId
   * @param {string|null} signerHex verified signer, x-only or compressed
   * @returns {Object|null}
   */
  _sellerChannel (sellerId, signerHex) {
    const x = xOnlyHex(signerHex);
    if (!x) return this._channels.sessionFor(sellerId, null);
    const channel = this._channels.sessionFor(null, `02${x}`) || this._channels.sessionFor(null, `03${x}`) || this._channels.sessionFor(sellerId, null);
    const remote = channel && channel.funding ? xOnlyHex(channel.funding.remotePubkey) : null;
    return remote === x ? channel : null;
  }

  /**
   * the channel session a purchase was opened on, by its `channelId`
   * @private
   */
  _channelOf (session) {
    if (!this._channels || !session.channelId) return null;
    const byId = typeof this._channels.get === 'function'
      ? this._channels.get(String(session.channelId))
      : null;
    if (byId) return byId;
    const ch = this._sellerChannel(session.sellerId, session.channelSignerHex || null);
    return ch && String(ch.channelId) === String(session.channelId) ? ch : null;
  }

  /**
   * `expireAfter` for a new channel HTLC: the channel's minimum delta
   * (`toSelfDelay + closeMarginBlocks + htlcSafetyBlocks`) plus
   * `channelExpirySlackBlocks`, clamped to what the channel lifetime allows.
   * @private
   * @param {Object} channel
   * @returns {{ height: (number|undefined), busy: (boolean|undefined), error: (string|undefined) }}
   */
  _channelExpiry (channel) {
    let bounds = null;
    if (typeof channel.htlcExpiryBounds === 'function') {
      bounds = channel.htlcExpiryBounds();
    } else {
      const tip = this.tipHeight();
      if (tip != null) {
        const Channel = require('../types/channel');
        bounds = { min: tip + Channel.minHtlcExpiryDelta(channel), max: Infinity };
      }
    }
    if (!bounds) return { busy: true, error: 'chain tip unknown' };
    const slack = Math.max(0, Math.floor(Number(this.settings.channelExpirySlackBlocks) || 0));
    let height = bounds.min + slack;
    if (this.settings.channelCltvDelta != null) {
      const tip = this.tipHeight();
      if (tip != null) height = Math.max(height, tip + Math.floor(Number(this.settings.channelCltvDelta) || 0));
    }
    if (height > bounds.max) height = bounds.max;
    if (!(height >= bounds.min)) return { error: `channel too close to expiry for an HTLC (min ${bounds.min} > max ${bounds.max})` };
    return { height };
  }

  /**
   * Offer the session's HTLC on its channel.
   * @private
   * @param {Object} session
   * @returns {{ status: ('offered'|'busy'|'unavailable'), reason: (string|undefined) }} `busy` = retry next tick (a round is mid-flight); `unavailable` = no usable channel (never confirm unpaid)
   */
  _settleOverChannel (session) {
    const paymentHashHex = session.paymentHashHex || session.contentHashHex;
    if (session.rail !== 'channel' || !this._channels || !paymentHashHex || !(session.amountSats > 0)) return { status: 'unavailable', reason: 'not a channel session' };
    // The channel chosen (and checked) when the session opened; `sellerPubkeyHex` is unverified.
    const channel = this._channelOf(session);
    if (!channel || channel.status !== 'open') return { status: 'unavailable', reason: 'channel not open' };
    if (channel.balances.localSats < session.amountSats) return { status: 'unavailable', reason: 'insufficient channel balance' };
    if (channel.busy) return { status: 'busy', reason: 'channel round in flight' };
    const expiry = this._channelExpiry(channel);
    if (expiry.busy) return { status: 'busy', reason: expiry.error };
    if (expiry.error) return { status: 'unavailable', reason: expiry.error };
    let body;
    try {
      body = channel.offerHtlc({
        amountSats: session.amountSats,
        paymentHashHex,
        blobHashHex: session.blobHashHex || null,
        expireAfter: expiry.height
      });
    } catch (e) {
      const msg = errorMessage(e);
      return { status: /busy|tip unknown|in-flight|in flight/i.test(msg) ? 'busy' : 'unavailable', reason: msg };
    }
    session.rail = 'channel';
    session.channelId = channel.channelId;
    session.channelHtlcId = body.htlc ? body.htlc.id : null;
    session.channelExpireAfter = expiry.height;
    // The sats are in an HTLC from here on, whatever the publish does.
    this._moveBudget(session, 'locked');
    if (typeof this._channels.publish === 'function') this._channels.publish(body, channel);
    this.emit('channelHtlcOffered', { session, body });
    return { status: 'offered' };
  }

  /**
   * Channel-book settlement events (seller-fulfils), also used by the tick
   * reconcile and by hosts resolving an HTLC on chain. A fulfilled HTLC hands
   * the buyer the preimage and is spent; a failed one returns the sats to the
   * budget without blaming the seller for our own channel trouble. Each HTLC
   * outcome is applied once.
   * @param {Object} ev `{ channelId, htlcId, outcome: 'fulfilled'|'failed', preimageHex?, reason? }`
   * @returns {Object|null} the session
   */
  onChannelHtlcSettled (ev) {
    if (!ev || !ev.htlcId) return null;
    const session = Object.values(this._state.content.sessions).find((s) => s.rail === 'channel' && String(s.channelId) === String(ev.channelId) && String(s.channelHtlcId) === String(ev.htlcId));
    if (!session || session.htlcOutcome) return session || null;
    if (ev.outcome === 'fulfilled' && ev.preimageHex) {
      session.htlcOutcome = 'fulfilled';
      session.channelSettled = true;
      session.revealedKeyHex = String(ev.preimageHex).toLowerCase();
      // The sats left the channel whatever this session's status: always count them.
      this._moveBudget(session, 'spent');
      if (session.status === 'complete' || session.status === 'fraud') {
        this.commit();
        return session;
      }
      if (session.status === 'settling') this._complete(session, { keyHex: session.revealedKeyHex });
      else this._tryOpenWithKey(session);
    } else if (ev.outcome === 'failed') {
      session.htlcOutcome = 'failed';
      this._moveBudget(session, 'released');
      if (session.status === 'settling') {
        // Bytes already open; the HTLC simply never paid out.
        this._finish(session, 'complete', { buffer: null });
      } else if (!['complete', 'failed', 'fraud'].includes(session.status)) {
        // The HTLC resolved without paying: the buyer's exchange (still
        // waiting for the secret, and exempt from its deadline) ends too.
        if (session.exchangeId && this.peer && typeof this.peer.refundDocumentExchange === 'function') {
          try { this.peer.refundDocumentExchange(session.exchangeId); } catch (_) {}
        }
        this._fail(session, `channel HTLC failed: ${ev.reason || 'unknown'}`, { penalize: false });
      }
    }
    this.commit();
    return session;
  }

  /**
   * channel watchdog actions for our HTLCs (on-chain timeout / claim)
   * @private
   */
  _onChannelAction (action) {
    if (!action || !action.htlcId) return;
    const session = Object.values(this._state.content.sessions).find((s) => s.rail === 'channel' && String(s.channelId) === String(action.channelId) && String(s.channelHtlcId) === String(action.htlcId));
    if (!session || session.htlcOutcome) return;
    session.channelAction = { type: action.type, reason: action.reason || null, deadline: action.deadline || null };
    this.emit('sessionChannelAction', { session, action });
  }

  /**
   * Reconcile channel purchases against the book: a settlement whose
   * `htlcSettled` event was lost is applied from the session's `settled`
   * rows; an offered HTLC past its expiry is failed back (when the channel
   * is idle); an offer dropped from the channel releases its reservation.
   * @private
   */
  _reconcileChannels () {
    if (!this._channels) return;
    for (const s of Object.values(this._state.content.sessions)) {
      if (s.rail !== 'channel' || !s.channelHtlcId || s.htlcOutcome) continue;
      try { this._reconcileChannel(s); } catch (e) { this.emit('warning', `[MARKET] channel reconcile failed for ${s.settlementId}: ${errorMessage(e)}`); }
    }
  }

  /** @private */
  _reconcileChannel (session) {
    const channel = this._channelOf(session);
    if (!channel || !channel.state) return;
    const id = String(session.channelHtlcId);
    const st = channel.state;
    const settled = (st.settled || []).find((x) => String(x.id) === id);
    if (settled) {
      const pre = settled.outcome === 'fulfilled' && typeof channel.preimageFor === 'function' ? channel.preimageFor(settled.paymentHashHex) : null;
      if (settled.outcome === 'fulfilled' && pre) this.onChannelHtlcSettled({ channelId: session.channelId, htlcId: id, outcome: 'fulfilled', preimageHex: pre });
      else if (settled.outcome === 'failed') this.onChannelHtlcSettled({ channelId: session.channelId, htlcId: id, outcome: 'failed', reason: settled.reason || null });
      return;
    }
    const open = (st.htlcs || []).find((h) => String(h.id) === id);
    const signed = st.lastSigned && (st.lastSigned.htlcs || []).some((h) => String(h.id) === id);
    const queued = (st.rolledBack || []).some((i) => i && i.kind === 'offer' && i.htlc && String(i.htlc.id) === id);
    const dropped = (st.droppedIntents || []).some((i) => i && i.kind === 'offer' && i.htlc && String(i.htlc.id) === id);
    if (!open) {
      if (dropped || (!signed && !queued && !channel.busy)) {
        this.onChannelHtlcSettled({ channelId: session.channelId, htlcId: id, outcome: 'failed', reason: 'offer dropped from the channel' });
      }
      return;
    }
    const tip = this.tipHeight();
    const lock = open.expireAfter && typeof open.expireAfter === 'object' ? Number(open.expireAfter.height) : Number(open.expireAfter);
    if (tip == null || !(lock > 0) || tip < lock || channel.busy || channel.status !== 'open') return;
    try {
      const body = channel.failHtlc(id, 'expired');
      if (typeof this._channels.publish === 'function') this._channels.publish(body, channel);
    } catch (_) { return; }
    this.onChannelHtlcSettled({ channelId: session.channelId, htlcId: id, outcome: 'failed', reason: 'expired' });
  }

  /**
   * Open a session's exchange with a secret learned out of band (channel
   * fulfil, on-chain claim witness). The Peer emits the outcome.
   * @private
   * @returns {boolean} opened
   */
  _tryOpenWithKey (session, keyHex = null) {
    const key = keyHex || session.revealedKeyHex;
    if (!key || !session.exchangeId || !this.peer || typeof this.peer.openDocumentExchangeWithSecret !== 'function') return false;
    let res = null;
    try {
      res = this.peer.openDocumentExchangeWithSecret(session.exchangeId, key);
    } catch (e) {
      res = { ok: false, error: errorMessage(e) };
    }
    return !!(res && res.ok && res.blobs);
  }

  /** @private */
  _bindPeer (peer) {
    if (this.peer === peer) return;
    this._unbindPeer();
    this.peer = peer;
    this._bound = {
      inventory: (ev) => this._onInventoryResponse(ev),
      delivered: (ev) => this._onExchangeDelivered(ev),
      complete: (ev) => this._onExchangeComplete(ev),
      fraud: (ev) => this._onExchangeFraud(ev),
      aborted: (ev) => this._onExchangeEnded(ev, 'aborted'),
      rejected: (ev) => this._onExchangeEnded(ev, 'rejected')
    };
    peer.on('inventoryResponse', this._bound.inventory);
    peer.on('documentExchangeDelivered', this._bound.delivered);
    peer.on('documentExchangeComplete', this._bound.complete);
    peer.on('documentExchangeFraud', this._bound.fraud);
    peer.on('documentExchangeAborted', this._bound.aborted);
    peer.on('documentExchangeRejected', this._bound.rejected);
  }

  /** @private */
  _unbindPeer () {
    if (!this.peer || !this._bound) return;
    this.peer.removeListener('inventoryResponse', this._bound.inventory);
    this.peer.removeListener('documentExchangeDelivered', this._bound.delivered);
    this.peer.removeListener('documentExchangeComplete', this._bound.complete);
    this.peer.removeListener('documentExchangeFraud', this._bound.fraud);
    this.peer.removeListener('documentExchangeAborted', this._bound.aborted);
    this.peer.removeListener('documentExchangeRejected', this._bound.rejected);
    this._bound = null;
  }

  // ---------------------------------------------------------------------
  // Budget + wants
  // ---------------------------------------------------------------------

  get budgetSats () { return this._state.content.budgetSats; }
  get spentSats () { return this._state.content.spentSats; }
  get reservedSats () { return this._state.content.reservedSats; }
  get lockedSats () { return this._state.content.lockedSats; }
  get committedSats () { return this.spentSats + this.reservedSats + this.lockedSats; }
  get remainingSats () { return Math.max(0, this.budgetSats - this.committedSats); }

  /**
   * Set the budget. It never drops below what is already committed
   * (`spent + reserved + locked`): lowering it that far just stops new buys.
   * @param {number} sats
   * @returns {Market}
   */
  setBudget (sats) {
    let n = budgetOf(sats);
    if (n < this.committedSats) {
      this.emit('warning', `[MARKET] budget ${n} is below the ${this.committedSats} sats already committed; holding at ${this.committedSats}`);
      n = this.committedSats;
    }
    this._state.content.budgetSats = n;
    this.commit();
    return this;
  }

  /**
   * Budget bucket a session's amount is counted in.
   * @private
   * @param {Object} session
   * @returns {('none'|'reserved'|'locked'|'spent'|'released')}
   */
  _bucketOf (session) {
    if (session.budget) return session.budget;
    // Sessions from before buckets were tracked.
    if (session._channelSpent) return 'spent';
    if (RESERVED_STATUSES.includes(session.status)) return 'reserved';
    if (LOCKED_STATUSES.includes(session.status)) return 'locked';
    if (session.status === 'complete' || session.status === 'claimed') return 'spent';
    return 'released';
  }

  /**
   * Move a session's amount between budget buckets. `spent` is final;
   * `released` is final except when money is later seen to have moved
   * after all (a funding the oracle missed), which is counted and flagged.
   * @private
   * @param {Object} session
   * @param {('reserved'|'locked'|'spent'|'released')} to
   * @returns {boolean} moved
   */
  _moveBudget (session, to) {
    const c = this._state.content;
    const from = session.budget ? session.budget : (session._reservedOnce ? this._bucketOf(session) : 'none');
    if (from === to || from === 'spent') return false;
    if (from === 'released' && to === 'released') return false;
    const amount = Math.max(0, Math.floor(Number(session.amountSats) || 0));
    const field = { reserved: 'reservedSats', locked: 'lockedSats', spent: 'spentSats' };
    if (field[from]) c[field[from]] = Math.max(0, c[field[from]] - amount);
    if (field[to]) c[field[to]] += amount;
    session.budget = to;
    session._reservedOnce = true;
    if (from === 'released' && amount > 0) {
      this.emit('warning', `[MARKET] session ${session.settlementId} moved ${amount} sats after it was released`);
    }
    this._checkBudget();
    return true;
  }

  /**
   * Invariant: `spentSats + reservedSats + lockedSats <= budgetSats`. Only a
   * payment discovered after its reservation was released can break it; that
   * is reported (`budgetExceeded`) and no new purchase fits until resolved.
   * @private
   * @returns {boolean}
   */
  _checkBudget () {
    const c = this._state.content;
    const committed = c.spentSats + c.reservedSats + c.lockedSats;
    if (committed <= c.budgetSats) return true;
    this.emit('budgetExceeded', { budgetSats: c.budgetSats, spentSats: c.spentSats, reservedSats: c.reservedSats, lockedSats: c.lockedSats });
    this.emit('warning', `[MARKET] budget invariant violated: spent ${c.spentSats} + reserved ${c.reservedSats} + locked ${c.lockedSats} > budget ${c.budgetSats}`);
    return false;
  }

  /**
   * Recompute the buckets from the sessions and compare with the counters.
   * @returns {{ ok: boolean, withinBudget: boolean, reservedSats: number, lockedSats: number, spentSats: number, counted: { reservedSats: number, lockedSats: number, spentSats: number } }}
   */
  audit () {
    const c = this._state.content;
    const counted = { reservedSats: 0, lockedSats: 0, spentSats: 0 };
    for (const s of Object.values(c.sessions)) {
      const amount = Math.max(0, Math.floor(Number(s.amountSats) || 0));
      const b = this._bucketOf(s);
      if (b === 'reserved') counted.reservedSats += amount;
      else if (b === 'locked') counted.lockedSats += amount;
      else if (b === 'spent') counted.spentSats += amount;
    }
    const withinBudget = c.spentSats + c.reservedSats + c.lockedSats <= c.budgetSats;
    const ok = withinBudget && counted.reservedSats === c.reservedSats && counted.lockedSats === c.lockedSats && counted.spentSats <= c.spentSats;
    return { ok, withinBudget, reservedSats: c.reservedSats, lockedSats: c.lockedSats, spentSats: c.spentSats, counted };
  }

  /**
   * Register a document to acquire.
   * @param {string} documentId
   * @param {Object} [opts]
   * @param {number} [opts.blobTotal] Known blob count (else the first offer's).
   * @param {number} [opts.maxSats] Per-document cap (defaults to `perPlanMaxSats`);
   * `0` buys from free listings only and spends nothing. Omitting it does not
   * mean free only, even when `perPlanMaxSats` is 0: the plan may then spend
   * the remaining budget (`planCap`). Pass `maxSats: 0` for free-only buys.
   * @param {string} [opts.sha256Hex] SHA-256 of the plaintext from a source
   * the buyer already trusts (a signed revision, a pinned hash). An exchange
   * proves only that the seller's committed ciphertext opens; without this
   * pin a seller could deliver other bytes under the requested id. With it,
   * an assembled document that does not match is rejected (never stored) and
   * its sellers penalized.
   * @param {string} [opts.seller] Buy only from this seller (its id or address).
   * @returns {Object} want record
   */
  want (documentId, opts = {}) {
    const id = String(documentId || '').trim();
    if (!id) throw new Error('documentId is required');
    const pin = opts.sha256Hex != null ? String(opts.sha256Hex).trim().toLowerCase() : null;
    if (pin != null && !/^[0-9a-f]{64}$/.test(pin)) throw new Error('sha256Hex must be 64 hex characters');
    const record = {
      sha256Hex: pin,
      documentId: id,
      blobTotal: opts.blobTotal != null ? Math.max(1, Math.round(Number(opts.blobTotal))) : null,
      maxSats: opts.maxSats != null ? Math.max(0, Math.floor(Number(opts.maxSats))) : null,
      seller: opts.seller != null && String(opts.seller).trim() !== '' ? String(opts.seller).trim() : null,
      status: 'wanted',
      created: this._now(),
      lastInventoryAt: 0,
      sessions: [],
      lastError: null
    };
    setRecord(this._state.content.wants, id, record);
    this.commit();
    this.emit('debug', `[MARKET] want ${id}`);
    return record;
  }

  /**
   * Stop wanting a document. Sessions that never paid (`open`,
   * `quote_pending`, `channel_pending`) are cancelled and their reservations
   * released; sessions whose sats may already have moved (funding in flight
   * or unknown, awaiting host funding, HTLC unresolved) keep their budget and
   * still resolve through funding checks, refunds, or claims.
   * @param {string} documentId
   * @returns {boolean}
   */
  forget (documentId) {
    const id = String(documentId || '').trim();
    const w = ownRecord(this._state.content.wants, id);
    if (!w) return false;
    for (const sid of w.sessions) {
      const s = this._state.content.sessions[sid];
      if (!s) continue;
      if (['open', 'quote_pending', 'channel_pending'].includes(s.status)) {
        this._abortExchange(s, 'want forgotten');
        s.status = 'cancelled';
        s.error = 'want forgotten';
        this._moveBudget(s, 'released');
        this._dropDedupe(s);
      } else if (BLOCKING_STATUSES.includes(s.status) || LOCKED_STATUSES.includes(s.status)) {
        s.forgotten = true;
      }
    }
    delete this._state.content.wants[id];
    this._parts.delete(id);
    this.commit();
    return true;
  }

  /** @returns {Object[]} */
  listWants () {
    return Object.values(this._state.content.wants);
  }

  /** @returns {Object[]} */
  listSessions () {
    return Object.values(this._state.content.sessions);
  }

  /** @returns {Object} status summary (safe to expose over HTTP). */
  status () {
    const c = this._state.content;
    return {
      type: 'MarketAgentStatus',
      status: c.status,
      budgetSats: c.budgetSats,
      spentSats: c.spentSats,
      reservedSats: c.reservedSats,
      lockedSats: c.lockedSats,
      remainingSats: this.remainingSats,
      perPlanMaxSats: Math.max(0, Math.floor(Number(this.settings.perPlanMaxSats) || 0)),
      proximityWeight: Math.min(1, Math.max(0, Number(this.settings.proximityWeight) || 0)),
      wants: Object.values(c.wants).map((w) => ({
        documentId: w.documentId,
        blobTotal: w.blobTotal,
        maxSats: w.maxSats,
        status: w.status,
        sessions: w.sessions.length,
        lastError: w.lastError
      })),
      sessions: Object.values(c.sessions).map((s) => ({
        settlementId: s.settlementId,
        exchangeId: s.exchangeId || null,
        documentId: s.documentId,
        blobIndexes: Array.isArray(s.blobIndexes) ? s.blobIndexes.slice() : [],
        rail: s.rail || null,
        seller: s.seller,
        amountSats: s.amountSats,
        status: s.status,
        budget: this._bucketOf(s),
        txid: s.txid || null
      })),
      completed: Object.keys(c.completed).length,
      lastTick: c.lastTick
    };
  }

  // ---------------------------------------------------------------------
  // Planning
  // ---------------------------------------------------------------------

  /** @returns {Object} offer-book weights derived from `proximityWeight`. */
  weights () {
    return weightsForProximity(this.settings.proximityWeight);
  }

  /**
   * Cap for one document plan: min(perPlanMaxSats, want.maxSats, remaining budget).
   * @param {Object} want
   * @returns {number}
   */
  planCap (want) {
    const caps = [this.remainingSats];
    const perPlan = Math.floor(Number(this.settings.perPlanMaxSats) || 0);
    if (perPlan > 0) caps.push(perPlan);
    // A cap of 0 means free only (S1): it never draws on the remaining budget.
    if (want && want.maxSats === 0) return 0;
    // A want's cap covers the whole document: deduct what its earlier
    // batches and plans hold or spent, until a reservation is released.
    if (want && want.maxSats != null && want.maxSats > 0) caps.push(want.maxSats - this._wantCommittedSats(want));
    return Math.max(0, Math.min(...caps));
  }

  /**
   * Sats this want's sessions hold (reserved, locked) or spent.
   * @private
   * @param {Object} want
   * @returns {number}
   */
  _wantCommittedSats (want) {
    let sum = 0;
    for (const s of Object.values(this._state.content.sessions)) {
      if (s.documentId !== want.documentId) continue;
      if (!['reserved', 'locked', 'spent'].includes(this._bucketOf(s))) continue;
      sum += Math.max(0, Math.floor(Number(s.amountSats) || 0));
    }
    return sum;
  }

  /**
   * Plan a want without spending anything: the best-ranked seller listing
   * the document (sellers that failed this want are skipped), and the blobs
   * still needed (not opened, and not in a live session).
   * @param {Object} want
   * @returns {{ ok: boolean, offer: (Object|undefined), indexes: (number[]|undefined), costSats: (number|undefined), blobTotal: (number|undefined), error: (string|undefined) }}
   */
  planFor (want) {
    const id = want.documentId;
    const failed = Array.isArray(want.failedSellers) ? want.failedSellers : [];
    const freeOnly = want.maxSats === 0;
    const offers = this.book.listOffers({ documentId: id }).filter((o) => o.exchange === true && !failed.includes(String(o.sellerId)) &&
      (!want.seller || sellerMatches(o, want.seller)) &&
      (!freeOnly || (Math.floor(Number(o.rateSats) || 0) === 0 && !(Number(o.creditRateSats) > 0))));
    if (!offers.length) return { ok: false, error: 'no offers' };
    const ranked = this.book.rankOffers(offers.filter((o) => {
      const rate = Math.max(0, Math.floor(Number(o.rateSats) || 0));
      return rate === 0 || rate >= 1;
    }), this.weights());
    if (!ranked.length) return { ok: false, error: 'no offers' };
    // Take the best-ranked offer that prices: one whose rail is unusable here
    // (say, credit-only with no credit channel) must not hide the rest.
    let error = 'no offers';
    const cap = this.planCap(want);
    for (const offer of ranked) {
      const blobTotal = want.blobTotal || Number(offer.blobTotal) || 1;
      if (!Number.isSafeInteger(blobTotal) || blobTotal < 1 || blobTotal > MAX_DOCUMENT_BLOBS) {
        error = `blob total ${blobTotal} exceeds ${MAX_DOCUMENT_BLOBS}`;
        continue;
      }
      if (Number(offer.blobTotal) && Number(offer.blobTotal) !== blobTotal) {
        error = 'seller lists another blob count';
        continue;
      }
      const indexes = [];
      for (let i = 0; i < blobTotal; i++) if (!this._blobCovered(id, i)) indexes.push(i);
      const priced = this._planGroups(want, offer, indexes);
      if (priced.error) {
        error = priced.error;
        continue;
      }
      // Over the cap: a lower-ranked seller may still fit.
      if (priced.costSats > cap) {
        error = `plan costs ${priced.costSats} sats > cap ${cap}`;
        continue;
      }
      return { ok: true, offer, indexes, costSats: priced.costSats, groups: priced.groups, blobTotal };
    }
    return { ok: false, error };
  }

  /**
   * True when a blob is opened already, or a live session is buying it.
   * @private
   */
  _blobCovered (documentId, blobIndex) {
    const parts = this._parts.get(documentId);
    if (parts && parts.has(Number(blobIndex))) return true;
    return Object.values(this._state.content.sessions).some((s) => s.documentId === documentId &&
      Array.isArray(s.blobIndexes) && s.blobIndexes.includes(Number(blobIndex)) &&
      (BLOCKING_STATUSES.includes(s.status) || s.status === 'settling'));
  }

  // ---------------------------------------------------------------------
  // Scheduler
  // ---------------------------------------------------------------------

  /**
   * Start the agent: mark `running` and arm the periodic `tick` when `tickMs > 0`.
   * @returns {Promise<Market>}
   */
  async start () {
    this.settings.network = marketNetwork(this.settings.network);
    this._state.content.status = 'running';
    this.emit('debug', `[MARKET] starting budget agent (${this.budgetSats} sats)`);
    if (this.settings.tickMs > 0 && !this._timer) {
      this._timer = setInterval(() => {
        this.tick().catch((e) => this.emit('error', `[MARKET] tick failed: ${errorMessage(e)}`));
      }, this.settings.tickMs);
      if (typeof this._timer.unref === 'function') this._timer.unref();
    }
    this.commit();
    return this;
  }

  /**
   * Stop the agent: clear the tick timer and detach peer / channel listeners.
   * @returns {Promise<Market>}
   */
  async stop () {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._unbindPeer();
    this._unbindChannels();
    this._state.content.status = 'stopped';
    this.commit();
    return this;
  }

  /**
   * One scheduler pass: time out stale sessions, advance in-flight ones
   * (verify-before-pay, deferred channel rounds, unknown fundings, refunds,
   * channel reconcile), then refresh inventories, plan, and purchase within
   * budget.
   * @returns {Promise<Object>} summary `{ planned, opened, skipped, retried }`
   */
  async tick () {
    const summary = { planned: 0, opened: 0, skipped: 0, retried: 0 };
    this._state.content.lastTick = this._now();
    this._sweepTimeouts();
    this._reconcileChannels();
    for (const s of Object.values(this._state.content.sessions)) {
      try {
        switch (s.status) {
          case 'open': await this._settle(s); summary.retried++; break;
          case 'quote_pending': this._advanceExchange(s); summary.retried++; break;
          case 'channel_pending': await this._fund(s); summary.retried++; break;
          case 'settling': this._complete(s, {}); summary.retried++; break;
          case 'awaiting_funding':
          case 'funding_unknown': await this._reconcileFunding(s); summary.retried++; break;
          case 'refund_pending': await this._refundStep(s); break;
          default: break;
        }
      } catch (e) {
        this.emit('warning', `[MARKET] session ${s.settlementId} step failed: ${errorMessage(e)}`);
      }
    }
    for (const want of Object.values(this._state.content.wants)) {
      // Nothing working on it any more: plan again for what is still missing.
      if (want.status === 'buying' && !this._wantLive(want.documentId)) want.status = 'wanted';
      if (want.status !== 'wanted') continue;
      this._refreshInventory(want);
      const planned = this.planFor(want);
      if (!planned.ok) {
        want.lastError = planned.error;
        summary.skipped++;
        continue;
      }
      if (!planned.indexes.length) continue;
      summary.planned++;
      const cap = this.planCap(want);
      if (planned.costSats > cap) {
        want.lastError = `plan costs ${planned.costSats} sats > cap ${cap}`;
        summary.skipped++;
        continue;
      }
      try {
        planned.capSats = cap;
        const opened = await this.purchasePlan(want, planned);
        summary.opened += opened.length;
      } catch (e) {
        want.lastError = errorMessage(e);
        this.emit('error', `[MARKET] purchase failed for ${want.documentId}: ${want.lastError}`);
      }
    }
    this.commit();
    return summary;
  }

  /** @private */
  _refreshInventory (want) {
    const peer = this.peer;
    if (!peer || !peer.connections) return;
    const now = this._now();
    if (now - (want.lastInventoryAt || 0) < this.settings.inventoryEveryMs) return;
    want.lastInventoryAt = now;
    const opts = { offerBtc: true };
    for (const address of Object.keys(peer.connections)) {
      try { peer.requestPeerInventory(address, opts); } catch (_) { /* skip dead connection */ }
    }
  }

  /** @returns {string|null} compressed buyer refund key (Peer identity). */
  buyerRefundPubkeyHex () {
    const peer = this.peer;
    const key = peer && peer.key;
    const pub = key && key.pubkey;
    if (!pub) return null;
    const hex = Buffer.isBuffer(pub) ? pub.toString('hex') : String(pub);
    return /^[0-9a-f]{66}$/i.test(hex) ? hex.toLowerCase() : null;
  }

  // ---------------------------------------------------------------------
  // Purchasing
  // ---------------------------------------------------------------------

  /**
   * Open, verify, fund, confirm, and request every blob in a plan.
   * @param {Object} want
   * @param {{ plan: Map<number, Object>, blobTotal: number, costSats: number }} planned
   * @returns {Promise<Object[]>} opened sessions
   */
  /**
   * smallest L1 output the configured feerate can still claim to taproot
   * @private
   */
  _l1MinimumSats () {
    try {
      return Htlc.minimumForFeerate(this.settings.claimFeerate);
    } catch (_) {
      return HTLC_MINIMUM_SATS;
    }
  }

  /**
   * Open one exchange session per run of at most
   * `DocumentExchange.MAX_EXCHANGE_BLOBS` needed blobs from the planned
   * seller, and start each.
   * @param {Object} want
   * @param {{ offer: Object, indexes: number[], blobTotal: number }} planned
   * @returns {Promise<Object[]>} opened sessions
   */
  async purchasePlan (want, planned) {
    const sessions = [];
    const size = DocumentExchange.MAX_EXCHANGE_BLOBS;
    const cap = Number.isFinite(Number(planned.capSats)) ? Number(planned.capSats) : Infinity;
    let committed = 0;
    for (let i = 0; i < planned.indexes.length; i += size) {
      const group = planned.indexes.slice(i, i + size);
      // The rail can differ from the plan (credit room used meanwhile): check
      // the price it will really reserve against what is left of the cap.
      const r = this._railFor(want, planned.offer, group.length);
      if (!r.rail || committed + r.amountSats > cap) {
        want.lastError = r.rail ? `plan would cost ${committed + r.amountSats} sats > cap ${cap}` : r.error;
        break;
      }
      const session = this.openSession(want, planned.offer, group, planned.blobTotal);
      if (session) {
        sessions.push(session);
        committed += session.amountSats;
      }
    }
    if (!sessions.length) return sessions;
    want.status = 'buying';
    for (const session of sessions) await this._settle(session);
    return sessions;
  }

  /**
   * One exchange session with one seller for some blobs. The most it may cost
   * (the listed price) is reserved here; refused when it does not fit the
   * remaining budget, or when this seller was already paid (or may have been)
   * for the same blobs.
   * @param {Object} want
   * @param {Object} offer
   * @param {number[]} blobIndexes
   * @param {number} blobTotal
   * @returns {Object|null}
   */
  openSession (want, offer, blobIndexes, blobTotal) {
    const indexes = (Array.isArray(blobIndexes) ? blobIndexes : [blobIndexes]).map(Number).sort((a, b) => a - b);
    if (!indexes.length) return null;
    const chosen = this._railFor(want, offer, indexes.length);
    if (!chosen.rail) {
      want.lastError = chosen.error;
      return null;
    }
    const { rail, amountSats, credit, channel } = chosen;
    if (rail === 'htlc' && amountSats < this._l1MinimumSats()) {
      want.lastError = `purchase of ${amountSats} sats is below the ${this._l1MinimumSats()}-sat HTLC minimum at ${this.settings.claimFeerate} sat/vB`;
      return null;
    }
    if (amountSats > this.remainingSats) {
      want.lastError = `purchase of ${amountSats} sats exceeds the ${this.remainingSats} sats left in the budget`;
      return null;
    }
    const sellerId = String(offer.sellerId || offer.sellerAddress || '');
    const session = {
      settlementId: crypto.randomBytes(16).toString('hex'),
      documentId: want.documentId,
      seller: String(offer.sellerAddress || offer.sellerId || ''),
      sellerId,
      blobIndexes: indexes,
      blobTotal,
      amountSats,
      rail,
      network: this.settings.network,
      status: 'open',
      exchangeId: null,
      paymentHashHex: null,
      contentHashHex: null,
      paymentAddress: null,
      htlc: null
    };
    session.dedupeKey = sellerDedupeKey(session);
    if (this._dedupeOwner(session.dedupeKey)) {
      want.lastError = `already paid ${sellerId} for these blobs`;
      return null;
    }
    session.channelSignerHex = xOnlyHex(this._verifiedSellerPubkeyHex(offer));
    if (channel) session.channelId = channel.channelId;
    if (rail === 'credit') session.channelId = credit.channel.channelId;
    session.openedAt = this._now();
    session.created = session.openedAt;
    this._state.content.sessions[session.settlementId] = session;
    this._moveBudget(session, 'reserved');
    if (!this._checkBudget()) {
      this._moveBudget(session, 'released');
      delete this._state.content.sessions[session.settlementId];
      want.lastError = 'budget invariant would be violated';
      return null;
    }
    want.sessions.push(session.settlementId);
    this.emit('sessionOpened', session);
    return session;
  }

  /**
   * Sats still owed on credit sessions over this channel.
   * @private
   */
  _creditOwed (channel) {
    return Object.values(this._state.content.sessions)
      .filter((s) => s.rail === 'credit' && !s.creditPaid && String(s.channelId) === String(channel.channelId) && (BLOCKING_STATUSES.includes(s.status) || s.status === 'settling'))
      .reduce((n, s) => n + s.amountSats, 0);
  }

  /**
   * What this channel can pay above its reserve.
   * @private
   */
  _creditRoom (channel) {
    const reserve = channel.state && channel.state.policy ? Math.max(0, Number(channel.state.policy.channelReserveSats) || 0) : 0;
    return Math.max(0, channel.balances.localSats - reserve);
  }

  /**
   * settlement id holding a dedupe key, or null
   * @private
   */
  _dedupeOwner (key) {
    if (!this.paidSettlements.has(key)) return null;
    const owner = this.paidSettlements.get(key);
    return owner || key;
  }

  /** @private */
  _dropDedupe (session) {
    if (session.dedupeKey && this.paidSettlements.get(session.dedupeKey) === session.settlementId) {
      this.paidSettlements.delete(session.dedupeKey);
    }
  }

  /**
   * Refund-locktime check against the tip: refuse a locktime that is past,
   * closer than `minHtlcLockBlocks`, or further than `maxHtlcLockBlocks`.
   * @private
   * @param {number} lock absolute height
   * @returns {string|null} error
   */
  _lockError (lock) {
    const tip = this.tipHeight();
    if (tip == null) return 'chain tip unknown — cannot check the HTLC refund locktime';
    const left = Math.floor(Number(lock)) - tip;
    const min = Math.max(
      Htlc.minimumLockBlocks(),
      Math.max(1, Math.floor(Number(this.settings.minHtlcLockBlocks) || 0))
    );
    const max = Math.max(0, Math.floor(Number(this.settings.maxHtlcLockBlocks) || 0));
    if (left < min) return `HTLC refund locktime ${lock} is ${left <= 0 ? 'already past' : 'too close'} at tip ${tip} (needs ≥ ${min} blocks)`;
    if (max > 0 && left > max) return `HTLC refund locktime ${lock} locks funds ${left} blocks past tip ${tip} (max ${max})`;
    return null;
  }

  /**
   * buyer-bound HTLC for one payment hash
   * @private
   */
  _htlcFor (opts) {
    try {
      const verdict = Htlc.validateOffer({
        network: this._htlcNetwork(),
        claimPubkey: opts.sellerHex,
        refundPubkey: opts.buyerHex,
        paymentHash: opts.paymentHashHex,
        refundLocktime: opts.lock,
        paymentAddress: opts.offerAddress
      });
      if (!verdict.ok) return { error: verdict.error || 'HTLC offer validation failed' };
      const built = verdict.htlc;
      const hints = built.fundingHints({
        amountSats: opts.amountSats,
        label: String(opts.documentId).slice(0, 32)
      });
      return {
        htlc: {
          paymentAddress: built.address,
          paymentHashHex: built.paymentHashHex,
          claimScriptHex: built.claimScript.toString('hex'),
          refundScriptHex: built.refundScript.toString('hex'),
          refundLocktimeHeight: opts.lock,
          bitcoinUri: hints.bitcoinUri,
          sellerPubkey: opts.sellerHex,
          buyerRefundPubkey: opts.buyerHex
        }
      };
    } catch (e) {
      return { error: `could not build local HTLC: ${e.message}` };
    }
  }

  /**
   * The seller key a payment channel may be chosen by: the AMP signer the
   * inventory was verified under. `sellerPubkey` is whatever the item JSON
   * says, so a peer could name any open channel with it.
   * @private
   */
  _verifiedSellerPubkeyHex (offer) {
    // `Peer` verifies the wire author as a 64-hex x-only key; older rows hold the compressed key.
    const signer = offer && String(offer.ampSignerPubkey || '').trim().toLowerCase();
    return signer && /^(0[23])?[0-9a-f]{64}$/.test(signer) ? signer : null;
  }

  /**
   * Start a session: open its exchange with the seller. Nothing is paid
   * until every committed ciphertext is held (`documentExchangeDelivered`).
   * @private
   */
  async _settle (session) {
    if (session.status !== 'open') return session;
    const owner = this._dedupeOwner(session.dedupeKey);
    if (owner && owner !== session.settlementId) return this._fail(session, 'another session already asked this seller for these blobs', { penalize: false });
    if (!this.peer || typeof this.peer.openDocumentExchange !== 'function') return this._fail(session, 'no Peer to exchange with', { penalize: false });
    let out = null;
    try {
      out = this.peer.openDocumentExchange(session.seller, {
        documentId: session.documentId,
        blobs: session.blobIndexes,
        maxSats: session.amountSats,
        rail: session.rail,
        ttlMs: this.settings.exchangeTtlMs || undefined
      });
    } catch (e) {
      out = { ok: false, error: errorMessage(e) };
    }
    if (!out || !out.ok) return this._fail(session, `could not open an exchange: ${(out && out.error) || 'unknown'}`, { penalize: false });
    session.exchangeId = out.exchangeId;
    session.status = 'quote_pending';
    session.prepayAt = this._now();
    this.emit('sessionExchangeOpened', session);
    this.commit();
    return session;
  }

  /**
   * End a session's exchange with the seller (signed abort), when it is open.
   * @private
   */
  _abortExchange (session, reason) {
    if (!session.exchangeId || !this.peer || typeof this.peer.listDocumentExchanges !== 'function') return;
    const row = this.peer._documentExchanges && this.peer._documentExchanges.get(session.exchangeId);
    // A channel purchase that never offered its HTLC will not pay: end the
    // funding mark, or the buyer's exchange refuses the abort and never expires.
    if (row && session.rail === 'channel' && !session.channelHtlcId && typeof row.exchange.cancelFunding === 'function') {
      try { row.exchange.cancelFunding(); } catch (_) {}
    }
    if (row && typeof row.exchange.abort === 'function') {
      try { row.exchange.abort(reason); } catch (_) {}
    }
  }

  /**
   * An exchange that never delivered within `prepayTimeoutMs` fails (nothing
   * was paid).
   * @private
   */
  _advanceExchange (session) {
    if (session.status !== 'quote_pending') return session;
    const timeout = Math.max(0, Number(this.settings.prepayTimeoutMs) || 0);
    if (timeout && this._now() - (session.prepayAt || 0) >= timeout) {
      this._abortExchange(session, 'timed out');
      return this._fail(session, 'seller sent no terms or ciphertext before payment', { kind: 'prepay' });
    }
    return session;
  }

  /**
   * Pay a credit purchase whose blob opened: a channel transfer naming the
   * session (`ChannelBook#transfer`, else the channel's own `transfer` +
   * `publish`). False when it cannot go out now (channel busy or gone); the
   * session then waits in `settling` and the tick retries.
   * @private
   * @returns {boolean} paid
   */
  _payCredit (session) {
    const channel = this._channelOf(session);
    if (!channel || channel.status !== 'open') {
      session.lastError = 'channel not open';
      return false;
    }
    if (channel.busy) {
      session.lastError = 'channel round in flight';
      return false;
    }
    let body = null;
    try {
      // The seller extended this credit under the exchange id.
      const ref = session.exchangeId || session.settlementId;
      if (typeof this._channels.transfer === 'function') {
        body = this._channels.transfer(channel.channelId, session.amountSats, ref);
      } else {
        body = channel.transfer({ amountSats: session.amountSats, ref });
        if (typeof this._channels.publish === 'function') this._channels.publish(body, channel);
      }
    } catch (e) {
      const msg = errorMessage(e);
      // Sent before a restart lost the session's flag.
      if (!/already paid/.test(msg)) {
        session.lastError = msg;
        return false;
      }
    }
    session.creditPaid = true;
    session.creditPaidAt = this._now();
    session.lastError = null;
    if (session.exchangeId && this.peer && typeof this.peer.payDocumentExchange === 'function') {
      try { this.peer.payDocumentExchange(session.exchangeId, { creditRef: session.exchangeId, channelId: String(session.channelId) }); } catch (_) {}
    }
    this.emit('creditTransferred', { session, body });
    return true;
  }

  /**
   * Fund a verified session: channel HTLC, or L1 HTLC through `pay`. The
   * seller-scoped dedupe key is written before `pay` runs, and an address
   * that may already hold our funding is never paid again.
   * @private
   */
  async _fund (session) {
    // Never commit sats to terms that have expired (or an exchange gone).
    if (session.exchangeId && this.peer && typeof this.peer.canFundDocumentExchange === 'function' && !session.fundingStartedAt && !this._exchangeFundingBegun(session)) {
      const can = this.peer.canFundDocumentExchange(session.exchangeId);
      if (!can.ok) {
        this._abortExchange(session, 'cannot fund');
        return this._fail(session, `cannot fund: ${can.error}`, { penalize: false });
      }
    }
    if (session.rail === 'channel') {
      const begun = this._beginExchangeFunding(session);
      if (!begun.ok) {
        this._abortExchange(session, 'cannot fund');
        return this._fail(session, `cannot fund: ${begun.error}`, { penalize: false });
      }
      const r = this._settleOverChannel(session);
      if (r.status === 'offered') return this.confirm(session.settlementId, null);
      if (r.status === 'busy') {
        // Defer: a channel round is in flight. The tick retries; nothing is
        // confirmed until the HTLC is offered. No HTLC exists yet, so the
        // funding mark goes too: the retry checks the terms deadline again.
        this._cancelExchangeFunding(session);
        session.status = 'channel_pending';
        session.lastError = r.reason || null;
        this.emit('sessionDeferred', session);
        return session;
      }
      // Channel gone / underfunded after planning: that is our failure, not
      // the seller's — release the session without a reputation penalty.
      this._abortExchange(session, 'channel unavailable');
      return this._fail(session, `channel unavailable: ${r.reason || 'unknown'}`, { penalize: false });
    }
    const needsFunding = session.amountSats > 0 && !!session.paymentAddress;
    if (!needsFunding) return this.confirm(session.settlementId, session.txid || null);
    const lockError = session.htlc ? this._lockError(session.htlc.refundLocktimeHeight) : null;
    if (lockError) return this._fail(session, lockError, { penalize: false });
    const owner = this._dedupeOwner(session.dedupeKey);
    if (owner && owner !== session.settlementId) return this._fail(session, 'another session already paid this seller for this blob', { penalize: false });
    this.paidSettlements.set(session.dedupeKey, session.settlementId);
    if (!this._pay) {
      // The host pays: mark the exchange funding now, or its terms can
      // expire while the host's payment confirms and the notice is refused.
      const begun = this._beginExchangeFunding(session);
      if (!begun.ok) {
        this._dropDedupe(session);
        this._abortExchange(session, 'cannot fund');
        return this._fail(session, `cannot fund: ${begun.error}`, { penalize: false });
      }
      session.status = 'awaiting_funding';
      session.fundingRequestedAt = this._now();
      this.emit('fundingRequired', session);
      return session;
    }
    // The deterministic HTLC address may already hold our sats (an earlier
    // attempt, or a crash between pay and confirm): never pay it twice.
    const before = await this._fundingState(session);
    if (before.state === 'funded') return this._onFunded(session, before);
    // The lookup awaited: the want may have been forgotten (its reservation
    // released) or the terms may have expired meanwhile. Start no new payment then.
    // A second delivery's handler may have started this payment meanwhile
    // (and it may have ended `funding_unknown`): reconciliation owns it then.
    if (session.status === 'cancelled' || session.status === 'funding' || session.fundingStartedAt || session.forgotten || this._bucketOf(session) !== 'reserved' ||
        this._dedupeOwner(session.dedupeKey) !== session.settlementId) {
      return session;
    }
    const begun = this._beginExchangeFunding(session);
    if (!begun.ok) {
      this._dropDedupe(session);
      this._abortExchange(session, 'cannot fund');
      return this._fail(session, `cannot fund: ${begun.error}`, { penalize: false });
    }
    return this._payOnce(session);
  }

  /**
   * Tell the exchange a payment is starting, so its deadline no longer ends
   * it before the payment settles. A retried payment was begun already.
   * @private
   */
  _beginExchangeFunding (session) {
    if (!session.exchangeId || !this.peer || typeof this.peer.beginDocumentExchangeFunding !== 'function') return { ok: true };
    if (this._exchangeFundingBegun(session)) return { ok: true };
    return this.peer.beginDocumentExchangeFunding(session.exchangeId);
  }

  /**
   * Undo {@link Market#_beginExchangeFunding} for a payment that did not
   * start (no channel HTLC was offered), so the terms deadline applies again.
   * @private
   */
  _cancelExchangeFunding (session) {
    const row = session.exchangeId && this.peer && this.peer._documentExchanges && this.peer._documentExchanges.get(session.exchangeId);
    if (row && row.exchange && typeof row.exchange.cancelFunding === 'function') {
      try { row.exchange.cancelFunding(); } catch (_) {}
    }
  }

  /** @private */
  _exchangeFundingBegun (session) {
    const row = session.exchangeId && this.peer && this.peer._documentExchanges && this.peer._documentExchanges.get(session.exchangeId);
    return !!(row && row.exchange && row.exchange.fundingStarted);
  }

  /**
   * one `pay` call; any doubt leaves the session `funding_unknown`
   * @private
   */
  async _payOnce (session) {
    session.status = 'funding';
    session.payAttempts = (session.payAttempts || 0) + 1;
    session.fundingStartedAt = this._now();
    session.unfundedSince = null;
    let paid = null;
    try {
      paid = Market.normalizePayResult(await this._pay(session));
    } catch (e) {
      return this._fundingUnknown(session, `pay failed: ${errorMessage(e)}`);
    }
    if (!paid || !paid.txid) return this._fundingUnknown(session, 'pay returned no txid');
    session.txid = paid.txid;
    if (paid.txHex) session.fundedTxHex = paid.txHex;
    if (this._verify) {
      let ok = false;
      try { ok = await this._verify(session, paid.txid); } catch (_) { ok = false; }
      if (!ok) return this._fundingUnknown(session, `payment to ${session.paymentAddress} not verified`);
    }
    return this._onFunded(session, paid);
  }

  /**
   * `pay` result → `{ txid, txHex }`.
   * @param {*} res `txid` string or `{ txid, txHex|hex }`
   * @returns {{ txid: string, txHex: (string|null) }|null}
   */
  static normalizePayResult (res) {
    if (!res) return null;
    if (typeof res === 'string') return { txid: res, txHex: null };
    if (typeof res === 'object' && res.txid) return { txid: String(res.txid), txHex: res.txHex || res.hex || null };
    return null;
  }

  /** @private */
  _fundingUnknown (session, reason) {
    session.status = 'funding_unknown';
    session.fundingUnknownAt = this._now();
    session.lastError = reason;
    this.emit('sessionFundingUnknown', session);
    this.emit('warning', `[MARKET] funding of ${session.settlementId} unknown (${reason}); reservation kept`);
    return session;
  }

  /**
   * Funding state of a session's HTLC address: `funded` (verified txid, or the
   * `addressFunded` oracle / an observed transaction says so), `unfunded`
   * (oracle says definitively not), or `unknown`.
   * @private
   * @returns {Promise<{ state: ('funded'|'unfunded'|'unknown'), txid: (string|undefined), txHex: (string|undefined) }>}
   */
  async _fundingState (session) {
    if (session.observedFunding) return Object.assign({ state: 'funded' }, session.observedFunding);
    if (session.txid && this._verify) {
      try {
        if (await this._verify(session, session.txid)) return { state: 'funded', txid: session.txid, txHex: session.fundedTxHex || null };
      } catch (_) { /* unknown */ }
    }
    if (!this._addressFunded || !session.paymentAddress) return { state: 'unknown' };
    let r;
    try { r = await this._addressFunded(session.paymentAddress, session); } catch (_) { return { state: 'unknown' }; }
    if (r === true) return { state: 'funded', txid: session.txid || null, txHex: session.fundedTxHex || null };
    if (r === false) return { state: 'unfunded' };
    if (r && typeof r === 'object' && r.funded === true) return { state: 'funded', txid: r.txid ? String(r.txid) : (session.txid || null), txHex: r.txHex || r.hex || session.fundedTxHex || null };
    if (r && typeof r === 'object' && r.funded === false) return { state: 'unfunded' };
    return { state: 'unknown' };
  }

  /**
   * Resolve `funding_unknown` / `awaiting_funding`: funded → continue to
   * delivery; reported unfunded for `fundingSafetyMs` after the last pay
   * attempt → release (no re-pay of the same session; the want re-plans and
   * a new session checks the address again before paying); unknown → keep.
   * @private
   */
  async _reconcileFunding (session) {
    const st = await this._fundingState(session);
    if (st.state === 'funded') return this._onFunded(session, st);
    if (session.status !== 'funding_unknown') return session;
    if (st.state !== 'unfunded') {
      session.unfundedSince = null;
      return session;
    }
    const now = this._now();
    if (!session.unfundedSince) session.unfundedSince = now;
    const since = Math.max(session.fundingStartedAt || 0, session.fundingUnknownAt || 0);
    if (now - since < Math.max(0, Number(this.settings.fundingSafetyMs) || 0)) return session;
    this._dropDedupe(session);
    return this._fail(session, 'funding never arrived', { penalize: false });
  }

  /** @private */
  _onFunded (session, st = {}) {
    if (st.txid) session.txid = String(st.txid);
    if (st.txHex) session.fundedTxHex = st.txHex;
    if (session.status === 'failed' || session.status === 'cancelled') {
      // Released on a wrong "unfunded" report: the sats are in the HTLC after all.
      session.status = 'refund_pending';
      session.error = 'funding seen after release';
      this._moveBudget(session, 'locked');
      return session;
    }
    return this.confirm(session.settlementId, session.txid || null);
  }

  /**
   * Mark a session funded (sats now locked in its HTLC) and tell the seller
   * (`DocumentExchangeFunded`); the secret comes back by reveal, claim, or
   * channel fulfil.
   * @param {string} settlementId
   * @param {string|null} [txid]
   * @returns {Object} session
   */
  confirm (settlementId, txid = null) {
    const session = this._state.content.sessions[settlementId];
    if (!session) throw new Error(`unknown session ${settlementId}`);
    if (!RESERVED_STATUSES.includes(session.status)) return session;
    const owner = this._dedupeOwner(session.dedupeKey);
    if (owner && owner !== session.settlementId) return session;
    this.paidSettlements.set(session.dedupeKey, session.settlementId);
    if (txid) session.txid = String(txid);
    session.status = 'delivery_pending';
    session.confirmedAt = this._now();
    this._moveBudget(session, 'locked');
    const details = session.rail === 'channel'
      ? { channelId: String(session.channelId), htlcId: session.channelHtlcId != null ? String(session.channelHtlcId) : undefined }
      : { txid: session.txid || undefined, vout: session.fundingVout != null ? Number(session.fundingVout) : undefined };
    let sent = null;
    try { sent = this.peer && session.exchangeId ? this.peer.fundDocumentExchange(session.exchangeId, details) : null; } catch (e) { sent = { ok: false, error: errorMessage(e) }; }
    // Not sent (refused frame, no connection): resent on each tick until it goes out.
    session.fundedNoticePending = !!(session.exchangeId && sent && sent.recorded && !sent.ok);
    if (!sent || !sent.ok) this.emit('debug', `[MARKET] could not report funding for ${settlementId}: ${(sent && sent.error) || 'no exchange'}`);
    this.emit('sessionConfirmed', session);
    this.commit();
    return session;
  }

  /**
   * Fail a session that never paid: its reservation is released and the want
   * goes back to `wanted` when nothing else is working on it. A session whose
   * sats are locked in an HTLC keeps them locked (it resolves by refund,
   * claim, or channel settlement instead).
   * @private
   * @param {Object} session
   * @param {string} reason
   * @param {Object} [opts] `{ penalize: boolean, kind: string }` — `penalize: false` when the failure is local (our channel / funding)
   * @returns {Object} session
   */
  _fail (session, reason, opts = {}) {
    session.status = 'failed';
    session.error = reason;
    if (this._bucketOf(session) === 'reserved') this._moveBudget(session, 'released');
    if (opts.penalize !== false) {
      this.book.recordDelivery(session.sellerId, { ok: false, kind: opts.kind || 'settlement' });
      const want = ownRecord(this._state.content.wants, session.documentId);
      if (want) {
        if (!Array.isArray(want.failedSellers)) want.failedSellers = [];
        if (!want.failedSellers.includes(session.sellerId)) want.failedSellers.push(session.sellerId);
      }
    }
    this._wantBack(session, reason);
    this.emit('sessionFailed', session);
    return session;
  }

  /**
   * hand the want back to the scheduler when nothing else works on it
   * @private
   */
  _wantBack (session, reason) {
    const want = ownRecord(this._state.content.wants, session.documentId);
    if (!want || want.status !== 'buying') return;
    if (!this._wantLive(session.documentId, session)) want.status = 'wanted';
    want.lastError = reason;
  }

  /**
   * a session other than `except` is still working on the document
   * @private
   */
  _wantLive (documentId, except = null) {
    return Object.values(this._state.content.sessions).some((s) => s.documentId === documentId && s !== except && BLOCKING_STATUSES.includes(s.status));
  }

  /**
   * terminal state with its budget outcome already applied
   * @private
   */
  _finish (session, status, ev = {}) {
    session.status = status;
    session.completedAt = this._now();
    if (status === 'complete') {
      {
        const latencyMs = session.confirmedAt ? this._now() - session.confirmedAt : null;
        this.book.recordDelivery(session.sellerId, {
          ok: true,
          latencyMs,
          bytes: ev.buffer ? ev.buffer.length : (ev.bytes || 0)
        });
      }
      this.emit('sessionComplete', session);
    }
  }

  /** @private */
  _complete (session, ev = {}) {
    if (session.status === 'complete' || session.status === 'fraud') return;
    if (session.rail === 'credit' && !session.creditPaid) {
      // Pay only for a blob this seller's key opened; otherwise we owe nothing.
      if (!session.creditOpened) {
        this._moveBudget(session, 'released');
        session.status = 'cancelled';
        session.error = 'blobs opened without this seller';
        this._wantBack(session, session.error);
        return;
      }
      if (!this._payCredit(session)) {
        session.status = 'settling';
        this.emit('sessionSettling', session);
        return;
      }
      this._moveBudget(session, 'spent');
      this._finish(session, 'complete', ev);
      return;
    }
    if (session.rail === 'channel' && session.channelHtlcId && !session.channelSettled && this._channels) {
      // Seller-fulfils is the normal path (`htlcSettled`). If the seller
      // revealed the key out of band instead, honour the deal by settling the
      // HTLC we offered — that only ever pays the counterparty. Nothing is
      // counted as spent until the settlement actually goes through.
      const keyHex = ev.keyHex || session.revealedKeyHex;
      const channel = keyHex ? this._channelOf(session) : null;
      if (channel) {
        try {
          const body = channel.fulfillHtlc(session.channelHtlcId, keyHex);
          if (typeof this._channels.publish === 'function') this._channels.publish(body, channel);
          session.channelSettled = true;
          session.htlcOutcome = 'fulfilled';
          this.emit('channelHtlcFulfilled', { session, body });
        } catch (e) {
          this.emit('warning', `[FABRIC:MARKET] channel settle failed: ${e.message}`);
        }
      }
      if (!session.channelSettled) {
        // Bytes are in hand but the HTLC is still open: keep the session
        // alive for `htlcSettled` / the next tick instead of booking a spend.
        session.status = 'settling';
        session.revealedKeyHex = keyHex || session.revealedKeyHex || null;
        this.emit('sessionSettling', session);
        return;
      }
    }
    const bucket = this._bucketOf(session);
    if (bucket === 'reserved') this._moveBudget(session, 'released');
    else if (bucket === 'locked') this._moveBudget(session, 'spent');
    this._finish(session, 'complete', ev);
  }

  /**
   * A revealed key that does not open the committed blob: fraud evidence,
   * never a delivery. The seller is penalized locally (`recordPenalty` with
   * the fraud kind) and `sessionFraud` is emitted. A funded L1 HTLC waits for
   * its refund (or the seller's claim); a channel HTLC is not fulfilled.
   * @private
   * @param {Object} session
   * @param {('bad-key'|'wrong-bytes')} kind
   * @param {string} error
   */
  _onFraud (session, kind, error) {
    if (session.fraud || session.status === 'complete') return;
    session.fraud = { kind, error, at: this._now() };
    session.error = `fraud (${kind}): ${error}`;
    this.book.recordPenalty(session.sellerId, { kind });
    this.book.recordDelivery(session.sellerId, { ok: false, kind });
    const bucket = this._bucketOf(session);
    if (session.rail !== 'channel' && bucket === 'locked') session.status = 'refund_pending';
    else {
      session.status = 'fraud';
      if (bucket === 'reserved') this._moveBudget(session, 'released');
    }
    this._wantBack(session, session.error);
    this.emit('sessionFraud', { session, kind, error });
    this.commit();
  }

  // ---------------------------------------------------------------------
  // Peer events
  // ---------------------------------------------------------------------

  /** @private */
  _onInventoryResponse (ev) {
    if (!ev || !ev.message) return;
    try {
      // Peers may hand us the raw body (string / Buffer) or an already-parsed object.
      const raw = ev.message.body != null ? ev.message.body : ev.message.object;
      let payload;
      if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) payload = raw;
      else payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '{}'));
      if (!payload || !Array.isArray(payload.items)) return;
      const origin = originName(ev.origin);
      this.book.ingestInventoryResponse({
        origin: origin ? String(origin) : '',
        items: payload.items,
        // Verified AMP signer: links fraud proofs and HTLC keys to this seller.
        signerPubkeyHex: ev.signerPubkeyHex || null,
        latencyMs: ev.latencyMs,
        hops: ev.hops
      });
    } catch (_) { /* malformed inventory bodies are ignored */ }
  }

  /**
   * Session for an exchange id.
   * @private
   */
  _sessionForExchange (exchangeId) {
    const id = String(exchangeId || '').toLowerCase();
    return Object.values(this._state.content.sessions).find((s) => s.exchangeId === id) || null;
  }

  /**
   * Every committed ciphertext is held: price, payment hash, and seller key
   * are known. Pay now (L1 HTLC or channel); credit and free sessions wait
   * for the secret instead.
   * @private
   */
  async _onExchangeDelivered (ev) {
    const session = ev && this._sessionForExchange(ev.exchangeId);
    if (!session || session.status !== 'quote_pending') return;
    if (!this._acceptTerms(session, ev)) return;
    if (session.rail === 'credit' || session.rail === 'free') {
      // The seller reveals first; nothing to fund now.
      this.commit();
      return;
    }
    if (session.rail === 'htlc') {
      const lock = ev.refundLocktime != null ? Number(ev.refundLocktime) : (this.peer && this.peer.settings && this.peer.settings.inventoryHtlcLocktimeHeight);
      const buyerHex = this.buyerRefundPubkeyHex();
      if (!buyerHex || !session.sellerPubkeyHex || !lock) {
        this._abortExchange(session, 'cannot build the HTLC');
        this._fail(session, 'need a buyer refund key, the seller key, and a refund locktime to build the HTLC', { penalize: false });
        return;
      }
      const lockError = this._lockError(lock);
      if (lockError) {
        this._abortExchange(session, 'refund locktime refused');
        this._fail(session, lockError, { penalize: false });
        return;
      }
      const built = this._htlcFor({ sellerHex: session.sellerPubkeyHex, buyerHex, paymentHashHex: session.paymentHashHex, lock: Number(lock), amountSats: session.amountSats, documentId: session.documentId });
      if (built.error) {
        this._abortExchange(session, 'HTLC refused');
        this._fail(session, built.error, { penalize: false });
        return;
      }
      session.htlc = built.htlc;
      session.paymentAddress = built.htlc.paymentAddress;
      session.bitcoinUri = built.htlc.bitcoinUri;
    }
    try {
      await this._fund(session);
    } catch (e) {
      this.emit('warning', `[MARKET] funding ${session.settlementId} failed: ${errorMessage(e)}`);
    }
    this.commit();
  }

  /**
   * Check signed terms against the session (price within the reservation,
   * signed by the listing's key) and adopt them: the session pays what the
   * terms ask, and the difference goes back to the budget. Runs once, on
   * whichever of delivered / complete arrives first.
   * @private
   * @param {Object} session
   * @param {Object} ev `{ priceSats, sellerPubkey, paymentHashHex }`
   * @returns {boolean} false when the terms were refused (session failed)
   */
  _acceptTerms (session, ev) {
    if (session.deliveredAt) return true;
    const price = Math.max(0, Math.floor(Number(ev.priceSats) || 0));
    if (price > session.amountSats) {
      this._abortExchange(session, 'price above the offer');
      this._fail(session, `terms ask ${price} sats, above the ${session.amountSats} reserved`);
      return false;
    }
    if (session.channelSignerHex && ev.sellerPubkey && xOnlyHex(ev.sellerPubkey) !== session.channelSignerHex) {
      this._abortExchange(session, 'terms from another key');
      this._fail(session, 'terms are signed by another key than the listing');
      return false;
    }
    if (price < session.amountSats) {
      // Pay what the seller asks; the difference goes back to the budget.
      this._state.content.reservedSats = Math.max(0, this._state.content.reservedSats - (session.amountSats - price));
      session.amountSats = price;
    }
    session.paymentHashHex = String(ev.paymentHashHex || '').toLowerCase();
    session.contentHashHex = session.paymentHashHex;
    session.sellerPubkeyHex = xOnlyHex(ev.sellerPubkey) ? `02${xOnlyHex(ev.sellerPubkey)}` : null;
    session.deliveredAt = this._now();
    this.emit('sessionVerified', session);
    return true;
  }

  /**
   * The secret arrived and every blob opened. Keep the plaintext until the
   * document is whole, then complete the session's budget and emit the
   * document. A seller that revealed before the last ciphertext arrived
   * completes the exchange without a delivered event: its terms are checked
   * here first, so credit pays the signed price, never the reservation.
   * @private
   */
  _onExchangeComplete (ev) {
    const session = ev && this._sessionForExchange(ev.exchangeId);
    if (!session) return;
    if (session.status === 'quote_pending' && !this._acceptTerms(session, ev)) return;
    let parts = this._parts.get(session.documentId);
    if (!parts) {
      parts = new Map();
      this._parts.set(session.documentId, parts);
    }
    for (const b of ev.blobs || []) parts.set(Number(b.index), Buffer.from(b.plaintext));
    if (ev.secretHex) session.revealedKeyHex = String(ev.secretHex).toLowerCase();
    if (session.rail === 'credit') session.creditOpened = true;
    if (session.status === 'quote_pending' && (session.rail === 'free' || session.rail === 'credit')) {
      // Opened before payment: the reservation becomes locked until paid (credit) or released (free).
      if (session.rail === 'free') {
        this._moveBudget(session, 'released');
        this._finish(session, 'complete', { bytes: (ev.blobs || []).reduce((n, b) => n + b.plaintext.length, 0) });
      } else {
        session.status = 'delivery_pending';
        session.confirmedAt = this._now();
        this._complete(session, { keyHex: session.revealedKeyHex });
      }
    } else if (!['complete', 'fraud', 'refunded', 'failed', 'cancelled'].includes(session.status)) {
      if (session.status === 'claimed') this._finish(session, 'complete', {});
      else this._complete(session, { keyHex: session.revealedKeyHex });
    }
    this._maybeAssemble(session.documentId);
    this.commit();
  }

  /**
   * Every blob of a wanted document is open: emit it whole
   * (`documentAssembled`) and store it on the Peer when it can.
   * @private
   */
  _maybeAssemble (documentId) {
    const want = ownRecord(this._state.content.wants, documentId);
    const parts = this._parts.get(documentId);
    if (!want || !parts || !want.blobTotal) {
      if (want && !want.blobTotal) {
        const session = Object.values(this._state.content.sessions).find((s) => s.documentId === documentId && s.blobTotal);
        if (session) want.blobTotal = session.blobTotal;
      }
      if (!want || !parts || !want.blobTotal) return;
    }
    for (let i = 0; i < want.blobTotal; i++) if (!parts.has(i)) return;
    const buffer = Buffer.concat([...Array(want.blobTotal).keys()].map((i) => parts.get(i)));
    this._parts.delete(documentId);
    if (want.sha256Hex) {
      const got = crypto.createHash('sha256').update(buffer).digest('hex');
      if (got !== want.sha256Hex) {
        // The exchanges were honest about their own ciphertext, not about
        // the document: drop the bytes, penalize every seller that sold a
        // part, and plan again without them.
        const sellers = new Set();
        for (const sid of want.sessions || []) {
          const sess = this._state.content.sessions[sid];
          if (!sess || sess.status !== 'complete' || !sess.sellerId) continue;
          sellers.add(String(sess.sellerId));
          sess.contentMismatch = true;
        }
        for (const seller of sellers) {
          this.book.recordPenalty(seller, { kind: 'wrong-document' });
          this.book.recordDelivery(seller, { ok: false, kind: 'wrong-document' });
        }
        want.failedSellers = Array.from(new Set([...(want.failedSellers || []), ...sellers]));
        want.status = 'wanted';
        want.lastError = `assembled document does not match the pinned sha256 (${got})`;
        this.emit('documentRejected', { documentId, expected: want.sha256Hex, got, sellers: Array.from(sellers) });
        this.commit();
        return;
      }
    }
    want.status = 'complete';
    setRecord(this._state.content.completed, documentId, { at: this._now(), size: buffer.length });
    if (this.peer && typeof this.peer._storeReceivedDocument === 'function') {
      try { this.peer._storeReceivedDocument(documentId, buffer); } catch (_) {}
    }
    this.emit('documentAssembled', { documentId, buffer });
  }

  /**
   * A blob did not open under the revealed secret: the Peer holds the
   * proof (signed terms, secret, ciphertext). Fraud, never a delivery.
   * @private
   */
  _onExchangeFraud (ev) {
    const session = ev && this._sessionForExchange(ev.exchangeId);
    if (!session) return;
    session.fraudProof = ev.proof || null;
    this._onFraud(session, 'wrong-bytes', 'a committed blob does not open under the revealed secret');
  }

  /**
   * The seller aborted, or its terms were refused. Nothing was paid when the
   * session is still waiting for delivery.
   * @private
   */
  _onExchangeEnded (ev, how) {
    const session = ev && this._sessionForExchange(ev.exchangeId);
    if (!session || session.status !== 'quote_pending') return;
    const reason = String(ev.reason || ev.error || 'no reason');
    if (session.rail === 'credit' && /credit refused|no credit on this document/i.test(reason)) {
      // Refusing credit is not failing to deliver: the seller's other rails
      // stay open for this want.
      const want = ownRecord(this._state.content.wants, session.documentId);
      if (want) {
        if (!Array.isArray(want.creditRefused)) want.creditRefused = [];
        if (!want.creditRefused.includes(session.sellerId)) want.creditRefused.push(session.sellerId);
      }
      this._fail(session, `exchange ${how}: ${reason}`, { penalize: false });
      this.commit();
      return;
    }
    this._fail(session, `exchange ${how}: ${reason}`);
    this.commit();
  }

  /**
   * Delivery timeouts (`deliveryTimeoutMs`). The seller is marked failed in
   * the offer book and the want returns to `wanted` so the next tick can
   * re-plan around that provider. Sats in an L1 HTLC stay **locked**
   * (`refund_pending`) until the refund confirms or the seller's claim is
   * seen; an open channel HTLC ends through its settlement instead.
   * @private
   */
  _sweepTimeouts () {
    this._resendFundedNotices();
    const timeout = Math.max(0, Number(this.settings.deliveryTimeoutMs) || 0);
    if (!timeout) return;
    const now = this._now();
    for (const s of Object.values(this._state.content.sessions)) {
      if (s.status !== 'delivery_pending' || !s.confirmedAt) continue;
      if (now - s.confirmedAt < timeout) continue;
      // An open channel HTLC still moves sats if the seller fulfils late; it
      // ends through `htlcSettled` (fulfil, or fail at CLTV expiry) instead.
      if (s.rail === 'channel' && s.channelHtlcId && !s.htlcOutcome) continue;
      this.book.recordDelivery(s.sellerId, { ok: false, kind: 'timeout' });
      if (this._bucketOf(s) === 'locked' && s.amountSats > 0) {
        s.status = 'refund_pending';
        s.error = 'delivery timed out';
        s.timedOutAt = now;
        this.emit('sessionTimedOut', s);
        this._wantBack(s, 'delivery timed out');
      } else {
        this._fail(s, 'delivery timed out', { penalize: false });
      }
    }
  }

  /**
   * Resend funded notices that did not go out, so a lost notice does not
   * stall a paid delivery until its timeout.
   * @private
   */
  _resendFundedNotices () {
    if (!this.peer || typeof this.peer.resendDocumentExchangeFunded !== 'function') return;
    for (const s of Object.values(this._state.content.sessions)) {
      if (s.status !== 'delivery_pending' || !s.fundedNoticePending || !s.exchangeId) continue;
      let r = null;
      try { r = this.peer.resendDocumentExchangeFunded(s.exchangeId); } catch (_) {}
      if (r && r.ok) s.fundedNoticePending = false;
    }
  }

  // ---------------------------------------------------------------------
  // L1 refunds and on-chain observation
  // ---------------------------------------------------------------------

  /**
   * Refund path for a timed-out (or defrauded) L1 HTLC: once the tip reaches
   * the refund locktime, build the buyer refund (PSBT, signed when the buyer
   * key is available), emit `refundReady`, and broadcast through
   * `attach({ broadcast })` when given. The sats stay locked until the refund
   * has `refundConfirmations` (`attach({ confirmations })`, `onBlock`, or
   * `refundConfirmed`).
   * @private
   */
  async _refundStep (session) {
    if (session.status !== 'refund_pending' || !session.htlc) return session;
    if (session.refund && session.refund.txid && this._confirmations) {
      let n = 0;
      try { n = Number(await this._confirmations(session.refund.txid)) || 0; } catch (_) { n = 0; }
      if (n >= Math.max(1, Math.floor(Number(this.settings.refundConfirmations) || 1))) return this.refundConfirmed(session.settlementId, { txid: session.refund.txid });
    }
    if (session.refund) return session;
    const tip = this.tipHeight();
    if (tip == null || !Htlc.refundMature(tip, session.htlc.refundLocktimeHeight)) return session;
    const built = await this.buildRefund(session.settlementId);
    if (!built.ok) {
      if (session.refundError !== built.error) this.emit('warning', `[MARKET] refund for ${session.settlementId} not ready: ${built.error}`);
      session.refundError = built.error;
      return session;
    }
    if (this._broadcast && built.txHex) {
      try {
        const txid = await this._broadcast(built.txHex, session);
        session.refund.broadcastAt = this._now();
        if (txid) session.refund.txid = String(txid);
      } catch (e) {
        session.refundError = `broadcast failed: ${errorMessage(e)}`;
      }
    }
    return session;
  }

  /**
   * Build the buyer refund for a funded L1 session (refund leaf, after the
   * locktime). Signs with `settings.refundPrivateKey`, or the Peer key when
   * it is the HTLC's buyer refund key; otherwise returns the PSBT only.
   * Emits `refundReady` `{ session, psbtBase64, txHex, txid }`.
   * @param {string} settlementId
   * @param {Object} [opts] this refund's own parameters (default: settings)
   * @param {string} [opts.destinationAddress] instead of `settings.refundAddress`
   * @param {number} [opts.feeSats] instead of `settings.refundFeeSats`
   * @returns {Promise<{ ok: boolean, error: (string|undefined), psbtBase64: (string|undefined), txHex: (string|null|undefined), txid: (string|null|undefined) }>}
   */
  async buildRefund (settlementId, opts = {}) {
    const session = this._state.content.sessions[settlementId];
    if (!session || !session.htlc) return { ok: false, error: 'no L1 HTLC for that session' };
    let fundedTxHex = session.fundedTxHex || null;
    if (!fundedTxHex && session.txid && this._getTransaction) {
      try { fundedTxHex = await this._getTransaction(session.txid); } catch (_) { fundedTxHex = null; }
      if (fundedTxHex) session.fundedTxHex = String(fundedTxHex);
    }
    if (!fundedTxHex) return { ok: false, error: 'funding transaction unknown (pay → { txHex } or attach({ getTransaction }))' };
    // A call's own destination and fee come in its arguments, so a
    // concurrent refund cannot change them while the lookup above awaits.
    const dest = opts.destinationAddress
      ? String(opts.destinationAddress)
      : (typeof this.settings.refundAddress === 'function' ? this.settings.refundAddress(session) : this.settings.refundAddress);
    const feeSats = opts.feeSats != null && Number.isFinite(Number(opts.feeSats))
      ? Math.max(1, Math.floor(Number(opts.feeSats)))
      : this.settings.refundFeeSats;
    if (!dest) return { ok: false, error: 'settings.refundAddress required' };
    let bundle;
    try {
      bundle = Htlc.prepareRefundPsbt({
        networkName: this._htlcNetwork(),
        fundedTxHex,
        paymentAddress: session.htlc.paymentAddress,
        claimScript: session.htlc.claimScriptHex,
        refundScript: session.htlc.refundScriptHex,
        refundLocktimeHeight: session.htlc.refundLocktimeHeight,
        destinationAddress: String(dest),
        feeSats
      });
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
    const psbtBase64 = bundle.psbt.toBase64();
    let txHex = null;
    let txid = null;
    const priv = this._refundKeyFor(session);
    if (priv) {
      try {
        const signed = Htlc.signRefund(bundle, priv);
        txHex = signed.txHex;
        txid = signed.txid;
      } catch (e) {
        this.emit('warning', `[MARKET] refund signing failed for ${settlementId}: ${errorMessage(e)}`);
      }
    }
    session.fundingVout = bundle.vout;
    session.refund = { psbtBase64, txHex, txid, readyAt: this._now(), broadcastAt: null, confirmedAt: null };
    this.emit('refundReady', { session, psbtBase64, txHex, txid });
    this.commit();
    return { ok: true, psbtBase64, txHex, txid };
  }

  /**
   * 32-byte buyer refund key matching the HTLC, or null
   * @private
   */
  _refundKeyFor (session) {
    const want = session.htlc && session.htlc.buyerRefundPubkey ? String(session.htlc.buyerRefundPubkey).toLowerCase() : null;
    const candidates = [this.settings.refundPrivateKey, this.peer && this.peer.key && this.peer.key.private];
    for (const c of candidates) {
      if (!c) continue;
      const priv = Buffer.isBuffer(c) ? c : (/^[0-9a-f]{64}$/i.test(String(c)) ? Buffer.from(String(c), 'hex') : null);
      if (!priv || priv.length !== 32) continue;
      try {
        const pub = Buffer.from(Htlc.signerFromPriv32(priv).publicKey).toString('hex');
        if (!want || pub === want) return priv;
      } catch (_) { /* not a key */ }
    }
    return null;
  }

  /**
   * The buyer refund confirmed: the HTLC can no longer pay the seller, so its
   * sats go back to the budget. The seller is charged a refund in the book.
   * @param {string} settlementId
   * @param {Object} [opts] `{ txid }`
   * @returns {Object|null} session
   */
  refundConfirmed (settlementId, opts = {}) {
    const session = this._state.content.sessions[settlementId];
    if (!session || this._bucketOf(session) !== 'locked' || session.rail === 'channel') return session || null;
    session.refund = Object.assign(session.refund || {}, { txid: opts.txid ? String(opts.txid) : (session.refund && session.refund.txid) || null, confirmedAt: this._now() });
    this._moveBudget(session, 'released');
    session.status = 'refunded';
    session.completedAt = this._now();
    if (session.exchangeId && this.peer && typeof this.peer.refundDocumentExchange === 'function') {
      try { this.peer.refundDocumentExchange(session.exchangeId); } catch (_) {}
    }
    this.book.recordRefund(session.sellerId);
    this._wantBack(session, session.error || 'refunded');
    this.emit('sessionRefunded', session);
    this.commit();
    return session;
  }

  /**
   * The seller claimed the L1 HTLC (the preimage is public in the claim
   * witness): the sats are spent. The preimage opens the blob when its
   * ciphertext is held.
   * @param {string} settlementId
   * @param {Object} opts `{ preimageHex, txid? }`
   * @returns {Object|null} session
   */
  claimObserved (settlementId, opts = {}) {
    const session = this._state.content.sessions[settlementId];
    if (!session || session.rail === 'channel') return session || null;
    const pre = String(opts.preimageHex || '').toLowerCase();
    const hash = session.paymentHashHex || session.contentHashHex;
    if (!HEX64.test(pre) || !hash || sha256Hex(Buffer.from(pre, 'hex')) !== hash) return session;
    if (this._bucketOf(session) === 'spent') return session;
    session.claim = { txid: opts.txid ? String(opts.txid) : null, preimageHex: pre, at: this._now() };
    session.revealedKeyHex = pre;
    this._moveBudget(session, 'spent');
    if (session.status !== 'complete') {
      const fraud = !!session.fraud;
      session.status = 'claimed';
      session.completedAt = this._now();
      if (!fraud) this._tryOpenWithKey(session, pre);
    }
    this.emit('sessionClaimed', session);
    this.commit();
    return session;
  }

  /**
   * Classify a transaction against our L1 HTLCs: an output paying a session's
   * HTLC address is its funding; an input spending a funded HTLC is the
   * seller's claim (its witness carries the preimage) or our refund.
   * @param {string} txHex
   * @param {Object} [opts] `{ confirmed: boolean }` — a refund releases budget only once confirmed
   * @returns {Object[]} `{ settlementId, kind: ('funding'|'claim'|'refund') }`
   */
  observeTransaction (txHex, opts = {}) {
    let tx;
    try { tx = bitcoin.Transaction.fromHex(String(txHex).trim()); } catch (_) { return []; }
    const txid = tx.getId();
    const network = networkForFabricName(this._htlcNetwork());
    const out = [];
    const sessions = Object.values(this._state.content.sessions).filter((s) => s.rail !== 'channel' && s.paymentAddress && s.htlc);
    // A funding output belongs to one session: the live one for that address,
    // else one released after we paid it (its "unfunded" report was wrong).
    // Several sessions share an address when the same seller/blob/lock repeats.
    const claimed = new Set();
    for (const s of sessions) {
      const vout = Htlc.findVout(tx, s.paymentAddress, network);
      if (vout < 0) continue;
      if (s.txid === txid && !s.fundedTxHex) s.fundedTxHex = String(txHex).trim();
      if (claimed.has(s.paymentAddress)) continue;
      if (sessions.some((o) => o.paymentAddress === s.paymentAddress && o.observedFunding && o.observedFunding.txid === txid)) continue;
      const live = ['awaiting_funding', 'funding', 'funding_unknown'].includes(s.status);
      const busy = sessions.some((o) => o !== s && o.paymentAddress === s.paymentAddress &&
        (['awaiting_funding', 'funding', 'funding_unknown'].includes(o.status) || LOCKED_STATUSES.includes(o.status)));
      const late = ['failed', 'cancelled'].includes(s.status) && s.payAttempts > 0 && this._bucketOf(s) === 'released' && !busy;
      if (!live && !late) continue;
      claimed.add(s.paymentAddress);
      s.observedFunding = { txid, txHex: String(txHex).trim(), vout };
      s.fundingVout = vout;
      this._onFunded(s, s.observedFunding);
      out.push({ settlementId: s.settlementId, kind: 'funding' });
    }
    for (const s of sessions) {
      if (!s.txid || s.txid === txid || this._bucketOf(s) !== 'locked') continue;
      const spends = tx.ins.some((i) => Buffer.from(i.hash).reverse().toString('hex') === s.txid && (s.fundingVout == null || i.index === Number(s.fundingVout)));
      if (!spends) continue;
      const hit = Htlc.extractPreimage(tx, s.paymentHashHex || s.contentHashHex);
      if (hit.ok) {
        this.claimObserved(s.settlementId, { preimageHex: hit.preimageHex, txid });
        out.push({ settlementId: s.settlementId, kind: 'claim' });
      } else {
        s.refund = Object.assign(s.refund || {}, { txid, seenAt: this._now() });
        if (opts.confirmed === true) this.refundConfirmed(s.settlementId, { txid });
        out.push({ settlementId: s.settlementId, kind: 'refund' });
      }
    }
    if (out.length) this.commit();
    return out;
  }

  /**
   * New-block hook: record the tip and observe the block's transactions as
   * confirmed.
   * @param {Object} opts `{ height, txHexes? }`
   * @returns {Object[]} observations
   */
  onBlock (opts = {}) {
    const h = Math.floor(Number(opts.height) || 0);
    if (h > 0) this._tip = h;
    const out = [];
    for (const hex of opts.txHexes || []) out.push(...this.observeTransaction(hex, { confirmed: true }));
    return out;
  }

  // ---------------------------------------------------------------------
  // Persistence helpers (hosts persist `export()` however they like)
  // ---------------------------------------------------------------------

  /** @returns {Object} JSON-safe snapshot including offer-book telemetry. */
  export () {
    const c = this._state.content;
    return {
      type: 'MarketAgentState',
      version: 2,
      budgetSats: c.budgetSats,
      spentSats: c.spentSats,
      wants: c.wants,
      sessions: c.sessions,
      completed: c.completed,
      paidSettlements: Array.from(this.paidSettlements.entries()),
      // Opened blobs of documents not yet whole (plaintext the buyer paid
      // for): store the snapshot as private.
      parts: Array.from(this._parts.entries()).map(([documentId, parts]) => ({
        documentId,
        blobs: Array.from(parts.entries()).map(([index, plaintext]) => ({ index, plaintext: Buffer.from(plaintext).toString('base64') }))
      })),
      telemetry: this.book.exportTelemetry()
    };
  }

  /**
   * Restore a snapshot. Reserved and locked sats are recomputed from the
   * sessions; a session caught mid-`pay` becomes `funding_unknown` (it may
   * have paid). Channel purchases are reconciled against the attached book.
   * @param {Object} snapshot output of `export()`
   * @returns {Market}
   */
  import (snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return this;
    const c = this._state.content;
    if (snapshot.budgetSats != null) c.budgetSats = budgetOf(snapshot.budgetSats);
    if (snapshot.wants && typeof snapshot.wants === 'object') c.wants = snapshot.wants;
    if (snapshot.sessions && typeof snapshot.sessions === 'object') c.sessions = snapshot.sessions;
    // Opened blobs belong to the state being replaced: never assemble a
    // restored want from bytes the snapshot does not carry.
    if ((snapshot.wants && typeof snapshot.wants === 'object') || Array.isArray(snapshot.parts)) this._parts = new Map();
    if (snapshot.completed && typeof snapshot.completed === 'object') c.completed = snapshot.completed;
    if (Array.isArray(snapshot.paidSettlements)) {
      this.paidSettlements = new Map(snapshot.paidSettlements.map((e) => (Array.isArray(e) ? [String(e[0]), e[1] || null] : [String(e), null])));
    }
    if (Array.isArray(snapshot.parts)) {
      // Blobs opened before the restart: the next batch assembles with them
      // instead of planning (and paying for) them again.
      for (const entry of snapshot.parts) {
        if (!entry || !ownRecord(c.wants, String(entry.documentId))) continue;
        const parts = new Map();
        for (const b of Array.isArray(entry.blobs) ? entry.blobs : []) {
          const index = Number(b && b.index);
          if (!Number.isSafeInteger(index) || index < 0 || typeof b.plaintext !== 'string') continue;
          parts.set(index, Buffer.from(b.plaintext, 'base64'));
        }
        if (parts.size) this._parts.set(String(entry.documentId), parts);
      }
    }
    c.reservedSats = 0;
    c.lockedSats = 0;
    let spent = 0;
    for (const s of Object.values(c.sessions)) {
      if (s.status === 'funding') {
        s.status = 'funding_unknown';
        s.fundingUnknownAt = this._now();
        s.lastError = 'restarted while paying';
      }
      const bucket = this._bucketOf(s);
      s.budget = bucket;
      s._reservedOnce = true;
      const amount = Math.max(0, Math.floor(Number(s.amountSats) || 0));
      if (bucket === 'reserved') c.reservedSats += amount;
      else if (bucket === 'locked') c.lockedSats += amount;
      else if (bucket === 'spent') spent += amount;
    }
    c.spentSats = Math.max(spent, snapshot.spentSats != null ? Math.max(0, Math.floor(Number(snapshot.spentSats) || 0)) : 0);
    if (snapshot.telemetry) this.book.importTelemetry(snapshot.telemetry);
    this._reconcileChannels();
    this._checkBudget();
    for (const documentId of Array.from(this._parts.keys())) this._maybeAssemble(documentId);
    return this;
  }
}

Market.weightsForProximity = weightsForProximity;
Market.sellerDedupeKey = sellerDedupeKey;
Market.randomId = () => crypto.randomBytes(8).toString('hex');
Market.STATUSES = Object.freeze({ reserved: RESERVED_STATUSES, locked: LOCKED_STATUSES });

Market.sellerMatches = sellerMatches;

module.exports = Market;
