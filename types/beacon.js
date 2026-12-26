'use strict';

/**
 * @fileoverview Beacon — L1-tied epoch chain that seals sidechain / contracts digests.
 *
 * Regtest: `createEpoch()` mines one block (`generatetoaddress`) then appends
 * a `BEACON_EPOCH` entry. Non-regtest: `recordEpochFromBlock` follows tips.
 *
 * Hub and Sensemaker each keep a thin subclass (`contracts/beacon.js`) that
 * only sets the name. Ready-round retry finalize is implemented here so Hub
 * and CLI share it.
 *
 * Federation rounds seal in clock order: a round seals only directly on top of
 * the sealed tip (`clock === tip.clock + 1`, higher L1 height). Rounds above a
 * reorg, rounds left below the sealed tip, and rounds older than
 * `federationRoundTtlMs` are cancelled (`federation:round-cancelled`); late
 * signatures for them are refused.
 */

const crypto = require('crypto');
const merge = require('lodash.merge');

const Actor = require('./actor');
const Hash256 = require('./hash256');
const Chain = require('./chain');
const Key = require('./key');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const { jsonSafe } = fabricCanonicalJson;
const bls = require('./witness').BLS;
const Federation = require('./federation');

const SATS_PER_BTC = 100_000_000;
const BEACON_CHAIN_PATH = 'beacon/CHAIN';
const MAX_REMEMBERED_CANCELLED_ROUNDS = 1024;

/**
 * Id of a stored epoch entry: double-SHA256 of the epoch's canonical JSON, taken
 * over the payload as `beacon/CHAIN` stores it (JSON drops an unset field, which
 * canonical JSON would hash as `null`). Epochs are never sent as frames, so no
 * Message is built. Older entries keep the ids they were stored with.
 * @private
 * @param {object} payload
 * @returns {string}
 */
function epochEntryId (payload) {
  // Canonical JSON first, so a Symbol or BigInt still fails closed rather than vanishing.
  fabricCanonicalJson(payload);
  return Hash256.doubleDigest(fabricCanonicalJson(fabricCanonicalJson.jsonSafe(payload)));
}

/**
 * @param {object} round
 * @returns {number}
 * @private
 */
function roundClock (round) {
  return Number(round && round.payload ? round.payload.clock : NaN);
}

/**
 * @param {object} round
 * @returns {number}
 * @private
 */
function roundHeight (round) {
  return Number(round && round.payload ? round.payload.height : NaN);
}

/**
 * Result of {@link Beacon#adoptFederationSignRequest}.
 * @typedef {Object} FederationRoundAdoption
 * @memberof Beacon
 * @property {boolean} ok
 * @property {Object} [round] the pending round (adopted or already held)
 * @property {boolean} [created] whether this call created the round
 * @property {string} [error] why the request was refused
 */

/**
 * Result of {@link Beacon#signPendingFederationRoundAsLocalValidator}.
 * @typedef {Object} FederationRoundSignature
 * @memberof Beacon
 * @property {boolean} ok
 * @property {Object} [response] `FederationSignResponse` body to gossip
 * @property {Object} [submit] result of submitting the signature locally
 * @property {string} [error] why the round could not be signed
 */

class Beacon extends Actor {
  /**
   * @param {Object} [settings]
   * @param {number} [settings.interval=60000] regtest epoch interval in ms (0 = none)
   * @param {boolean} [settings.regtest=true] mine epochs; false follows L1 tips only
   * @param {boolean} [settings.mineOnStart=true] mine one epoch on start (regtest)
   * @param {string[]} [settings.federationValidators] pubkeys (compressed or x-only hex) that witness
   * epochs; stored lowercase compressed, one per signing key
   * @param {number|null} [settings.federationThreshold=null] k (clamped to the distinct validators,
   * with a `warning`); null = strict majority of validators
   * @param {string} [settings.federationSignatureScheme='schnorr'] `schnorr` or `bls`
   * @param {boolean} [settings.federationWitnessFailClosed=true] truncate the stored chain at the first epoch without k valid witnesses
   * @param {number} [settings.federationRoundTtlMs=3600000] cancel a pending round (and the rounds
   * above it) this long after it opened; 0 = never
   * @param {number} [settings.maxReorgDepth=100] most epochs walked back looking for the fork point
   * @param {boolean} [settings.followBlocks=false] follow bitcoind `block` events on regtest
   */
  constructor (settings = {}) {
    super(settings);

    this.settings = merge({
      name: 'FABRIC:BEACON',
      debug: false,
      interval: 60000,
      regtest: true,
      // When false, start() does not mine an initial epoch (regtest).
      mineOnStart: true,
      federationValidators: [],
      // k-of-n; null = strict majority of federationValidators.
      federationThreshold: null,
      federationSignatureScheme: 'schnorr',
      federationWitnessFailClosed: true,
      federationRoundTtlMs: 60 * 60 * 1000,
      maxReorgDepth: 100,
      // When true (or when federation validators are set), also follow bitcoind
      // `block` events on regtest so every validator advances from local L1 tips.
      followBlocks: false
    }, settings);

    this.bitcoin = null;
    this.fs = null;
    this.key = null;
    this.timer = null;
    this._blockHandler = null;
    this._blockQueue = null;
    this._bitcoinChainInfo = null;
    this._epochChain = Chain.create({ consensus: 'federation' });
    this._federationValidators = Federation.normalizeValidators(this.settings.federationValidators);
    this._federationThresholdSetting = this.settings.federationThreshold;
    this._federationSignatureScheme = bls.normalizeSignatureScheme(this.settings.federationSignatureScheme);
    this._getSidechainSnapshotForEpoch = null;
    this._getContractsSnapshotForEpoch = null;
    this._pendingEpochRounds = new Map();
    this._cancelledEpochRounds = new Map();
    this._drainingRounds = false;
    this._registryProposals = new Map();
    this._registryState = {
      version: 1,
      clock: 0,
      content: { namespaces: {} }
    };
    this._state = {
      content: {
        clock: 0,
        status: 'STOPPED',
        lastBlockHash: null,
        height: 0,
        balance: 0,
        balanceSats: 0
      }
    };

    return this;
  }

  /**
   * Live epoch state: `clock`, `status`, `lastBlockHash`, `height`, `balance`, `balanceSats`.
   * Tracks the newest epoch recorded, which may still be a pending federation round.
   * @type {Object}
   */
  get state () {
    return this._state.content;
  }

  /**
   * k for epoch witnesses: the configured threshold (clamped to the distinct
   * validators), else a strict majority.
   * @returns {number}
   * @private
   */
  get _federationThreshold () {
    return Federation.resolveThreshold(this._federationThresholdSetting, this._federationValidators);
  }

  get merkleRoot () {
    return this._computeMerkleRoot();
  }

  getEpochChainSummary () {
    const last = this._epochChain.tip;
    return {
      length: this._epochChain.height,
      last: last
        ? {
          payload: last.payload,
          federationWitness: last.federationWitness || null
        }
        : null
    };
  }

  /**
   * @param {Object} [deps]
   * @param {Object} [deps.bitcoin]
   * @param {Object} [deps.fs]
   * @param {Object} [deps.key]
   * @param {Array.<string>} [deps.federationValidators]
   * @param {number|null} [deps.federationThreshold] `null` resets to the strict-majority default
   * @param {string} [deps.federationSignatureScheme] `schnorr` (default) or `bls`
   * @param {function(): (Object|null)} [deps.getSidechainSnapshotForEpoch]
   * @param {function(): (Object|null)} [deps.getContractsSnapshotForEpoch]
   */
  attach (deps = {}) {
    if (deps.bitcoin) this.bitcoin = deps.bitcoin;
    if (deps.fs) this.fs = deps.fs;
    if (deps.key) this.key = deps.key;
    if (Array.isArray(deps.federationValidators)) {
      this._federationValidators = Federation.normalizeValidators(deps.federationValidators);
    }
    if (deps.federationThreshold !== undefined) {
      this._federationThresholdSetting = deps.federationThreshold;
    }
    if (Array.isArray(deps.federationValidators) || deps.federationThreshold !== undefined) {
      this._warnIfThresholdClamped();
    }
    if (deps.federationSignatureScheme != null) {
      this._federationSignatureScheme = bls.normalizeSignatureScheme(deps.federationSignatureScheme);
      this.settings.federationSignatureScheme = this._federationSignatureScheme;
    }
    if (deps.federationWitnessFailClosed != null) {
      this.settings.federationWitnessFailClosed = deps.federationWitnessFailClosed !== false;
    }
    if (deps.followBlocks != null) {
      this.settings.followBlocks = !!deps.followBlocks;
    }
    if (typeof deps.getSidechainSnapshotForEpoch === 'function') {
      this._getSidechainSnapshotForEpoch = deps.getSidechainSnapshotForEpoch;
    }
    if (typeof deps.getContractsSnapshotForEpoch === 'function') {
      this._getContractsSnapshotForEpoch = deps.getContractsSnapshotForEpoch;
    }
    return this;
  }

  getFederationPolicy () {
    return {
      validators: this._federationValidators.slice(),
      threshold: this._federationThreshold,
      signatureScheme: this._federationSignatureScheme
    };
  }

  /**
   * @private
   */
  _warnIfThresholdClamped () {
    if (!Federation.thresholdExceedsValidators(this._federationThresholdSetting, this._federationValidators)) return;
    const n = Federation.uniqueValidatorPubkeys(this._federationValidators).length;
    this.emit('warning', `[BEACON] federationThreshold ${this._federationThresholdSetting} exceeds the ${n} distinct federation validators; using ${n}`);
  }

  /**
   * @param {string} pubkey
   * @returns {boolean}
   * @private
   */
  _isFederationValidator (pubkey) {
    return !!Federation.findValidatorEntry(this._federationValidators, pubkey);
  }

  _compressedPubkeyHex () {
    if (!this.key || !this.key.public || typeof this.key.public.encodeCompressed !== 'function') {
      return null;
    }
    try {
      return this.key.public.encodeCompressed('hex');
    } catch (_) {
      return null;
    }
  }

  /** @deprecated Hub alias — use {@link Beacon#_compressedPubkeyHex} */
  _hubCompressedPubkeyHex () {
    return this._compressedPubkeyHex();
  }

  _mergeSidechainIntoEpoch (epoch) {
    const out = { ...epoch };
    if (typeof this._getSidechainSnapshotForEpoch === 'function') {
      try {
        const snap = this._getSidechainSnapshotForEpoch();
        if (snap && typeof snap === 'object') {
          out.sidechain = {
            clock: Number(snap.clock) || 0,
            stateDigest: snap.stateDigest != null ? String(snap.stateDigest) : null
          };
        }
      } catch (err) {
        this.emit('warning', '[BEACON] sidechain snapshot failed:', err && err.message ? err.message : err);
      }
    }
    if (typeof this._getContractsSnapshotForEpoch === 'function') {
      try {
        const snap = this._getContractsSnapshotForEpoch();
        if (snap && typeof snap === 'object') {
          const merkle = snap.merkleRoot != null ? String(snap.merkleRoot) : null;
          const digest = snap.stateDigest != null ? String(snap.stateDigest) : merkle;
          out.contracts = {
            clock: Number(snap.clock) || 0,
            stateDigest: digest,
            merkleRoot: merkle || digest,
            kind: snap.kind || 'TrackedApplicationContracts',
            acceptedCount: Number.isFinite(snap.acceptedCount) ? Number(snap.acceptedCount) : undefined
          };
        }
      } catch (err) {
        this.emit('warning', '[BEACON] contracts snapshot failed:', err && err.message ? err.message : err);
      }
    }
    if (!out.contracts) {
      const registrySnap = this._registryContractsSnapshot();
      if (registrySnap) out.contracts = registrySnap;
    }
    if (this._federationValidators.length) {
      return Beacon.canonicalEpochForFederation(out);
    }
    return out;
  }

  _makeFederationWitnessForEpoch (epochPayload) {
    if (!this._federationValidators.length) return null;
    if (!this.key || !this.key.private) return null;
    const pk = this._compressedPubkeyHex();
    const member = pk ? Federation.findValidatorEntry(this._federationValidators, pk) : null;
    if (!member) return null;
    const msg = Buffer.from(Beacon.signingStringForBeaconEpoch(epochPayload), 'utf8');
    if (this._federationSignatureScheme === bls.SCHEME_BLS) {
      try {
        const bundle = bls.createFederationBlsBundle(msg, this.key);
        return {
          version: 1,
          scheme: bls.SCHEME_BLS,
          signatures: { [member]: bundle }
        };
      } catch (_) {
        return null;
      }
    }
    let sig;
    try {
      sig = this.key.signSchnorr(msg, Beacon.FEDERATION_WITNESS_TAG);
    } catch (_) {
      return null;
    }
    return {
      version: 1,
      signatures: { [member]: Buffer.isBuffer(sig) ? sig.toString('hex') : String(sig) }
    };
  }

  _buildEpochEntry (epochBase, witnessOverride = null) {
    const fullEpoch = this._mergeSidechainIntoEpoch(epochBase);
    const entry = { type: 'BEACON_EPOCH', payload: fullEpoch, id: epochEntryId(fullEpoch) };
    const witness = witnessOverride || this._makeFederationWitnessForEpoch(fullEpoch);
    if (witness) entry.federationWitness = witness;
    return entry;
  }

  /**
   * Append one epoch exactly as committed (no snapshot re-read).
   * @param {object} payload
   * @param {object|null} witness
   * @returns {object} the appended entry
   * @private
   */
  _appendSealedEpoch (payload, witness = null) {
    const entry = { type: 'BEACON_EPOCH', payload, id: epochEntryId(payload) };
    if (witness) entry.federationWitness = witness;
    this._epochChain.append(entry);
    return entry;
  }

  /**
   * @returns {object|null} payload of the newest sealed epoch
   * @private
   */
  _sealedTipPayload () {
    const tip = this._epochChain.tip;
    return tip && tip.payload ? tip.payload : null;
  }

  /**
   * Set live state from the sealed tip (zero state on an empty chain), then
   * from the newest pending round above it so its clock stays reserved.
   * @private
   */
  _restoreStateFromTip () {
    const s = this._state.content;
    const tip = this._sealedTipPayload();
    s.clock = tip && tip.clock != null ? (Number(tip.clock) || 0) : 0;
    s.lastBlockHash = tip ? (tip.blockHash || null) : null;
    s.height = tip && tip.height != null ? (Number(tip.height) || 0) : 0;
    s.balance = tip && tip.balance != null ? tip.balance : 0;
    s.balanceSats = tip && tip.balanceSats != null ? tip.balanceSats : 0;
    const rounds = this._pendingRoundsByClock();
    const top = rounds.length ? rounds[rounds.length - 1] : null;
    if (top && roundClock(top) > s.clock && roundHeight(top) > s.height) {
      s.clock = roundClock(top);
      s.lastBlockHash = top.payload.blockHash || null;
      s.height = roundHeight(top);
    }
  }

  /**
   * @returns {object[]} in-memory pending rounds, lowest clock first
   * @private
   */
  _pendingRoundsByClock () {
    return [...this._pendingEpochRounds.values()]
      .filter((r) => r && r.payload)
      .sort((a, b) => roundClock(a) - roundClock(b));
  }

  /**
   * @returns {boolean}
   * @private
   */
  _canQueryBitcoin () {
    return !!(this.bitcoin && typeof this.bitcoin._makeRPCRequest === 'function');
  }

  /**
   * Whether `blockHash` is the best-chain block at `height`. RPC failures throw.
   * @param {number} height
   * @param {string} blockHash
   * @param {number|null} [bestHeight] known best height (saves a `getblockcount`)
   * @returns {Promise<boolean>}
   * @private
   */
  async _blockOnBestChain (height, blockHash, bestHeight = null) {
    if (!blockHash || !Number.isFinite(height)) return false;
    const best = bestHeight != null
      ? bestHeight
      : Number(await this.bitcoin._makeRPCRequest('getblockcount', []));
    if (!Number.isFinite(best)) throw new Error('[BEACON] getblockcount returned no height');
    if (height > best) return false;
    const at = await this.bitcoin._makeRPCRequest('getblockhash', [height]);
    return at != null && String(at) === String(blockHash);
  }

  /**
   * @param {string} digest
   * @param {string} reason
   * @private
   */
  _rememberCancelledRound (digest, reason) {
    this._cancelledEpochRounds.delete(digest);
    this._cancelledEpochRounds.set(digest, reason);
    while (this._cancelledEpochRounds.size > MAX_REMEMBERED_CANCELLED_ROUNDS) {
      this._cancelledEpochRounds.delete(this._cancelledEpochRounds.keys().next().value);
    }
  }

  /**
   * Remove matching rounds from memory and the pending store, remember them so
   * late signatures are refused, and emit `federation:round-cancelled` for each.
   * Does not touch live state; callers restore it.
   * @param {function(object): boolean} predicate
   * @param {string} reason `reorg` | `orphaned` | `stale` | `expired` | `invalid`
   * @returns {object[]} cancelled rounds
   * @private
   */
  _cancelPendingRounds (predicate, reason) {
    const cancelled = new Map();
    for (const [digest, round] of this._pendingEpochRounds) {
      if (!predicate(round)) continue;
      this._pendingEpochRounds.delete(digest);
      cancelled.set(digest, round);
    }
    const doc = Beacon.loadPendingDoc(this.fs);
    let changed = false;
    for (const digest of Object.keys(doc.rounds)) {
      if (!cancelled.has(digest)) {
        if (!predicate(doc.rounds[digest])) continue;
        cancelled.set(digest, doc.rounds[digest]);
      }
      delete doc.rounds[digest];
      changed = true;
    }
    if (changed) {
      Beacon.persistPendingDoc(this.fs, doc).catch((err) => {
        this.emit('warning', '[BEACON] Failed to persist cancelled epoch rounds:', err && err.message ? err.message : err);
      });
    }
    for (const [digest, round] of cancelled) {
      this._rememberCancelledRound(digest, reason);
      const p = (round && round.payload) || {};
      this.emit('federation:round-cancelled', {
        commitmentDigest: digest,
        clock: p.clock != null ? p.clock : null,
        height: p.height != null ? p.height : null,
        blockHash: p.blockHash || null,
        reason
      });
    }
    return [...cancelled.values()];
  }

  /**
   * @param {number} minHeight
   * @param {string} reason
   * @returns {object[]}
   * @private
   */
  _cancelRoundsFromHeight (minHeight, reason) {
    return this._cancelPendingRounds((r) => roundHeight(r) >= minHeight, reason);
  }

  /**
   * Cancel `round` and restore live state. A round that can no longer seal
   * blocks every round above it, so `expired` / `orphaned` take those too.
   * @param {object} round
   * @param {string} reason
   * @private
   */
  _cancelRoundForReason (round, reason) {
    const clock = roundClock(round);
    const digest = round && round.commitmentDigest;
    const cascade = (reason === 'expired' || reason === 'orphaned') && Number.isFinite(clock);
    this._cancelPendingRounds((r) => r === round ||
      (digest != null && r && r.commitmentDigest === digest) ||
      (cascade && roundClock(r) >= clock), reason);
    this._restoreStateFromTip();
  }

  /**
   * @param {object} round
   * @param {number} [now]
   * @returns {boolean}
   * @private
   */
  _roundExpired (round, now = Date.now()) {
    const ttl = Number(this.settings.federationRoundTtlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) return false;
    const opened = Date.parse(round && round.createdAt);
    return Number.isFinite(opened) && now - opened > ttl;
  }

  /**
   * Why a pending round must be cancelled, or null while it can still seal.
   * @param {string} digest
   * @param {object} round
   * @returns {string|null}
   * @private
   */
  _roundCancelReason (digest, round) {
    if (!round || !round.payload) return 'invalid';
    if (this._epochAlreadySealed(digest, round)) return null;
    const tip = this._sealedTipPayload();
    if (tip && (!(roundHeight(round) > Number(tip.height)) || !(roundClock(round) > Number(tip.clock)))) {
      return 'stale';
    }
    if (this._roundExpired(round)) return 'expired';
    return null;
  }

  /**
   * Whether `round` may seal now: directly above the sealed tip, or the
   * lowest pending clock on an empty chain.
   * @param {object} round
   * @returns {{ ok: boolean, reason: (string|undefined) }}
   * @private
   */
  _roundSealable (round) {
    const clock = roundClock(round);
    const height = roundHeight(round);
    if (!Number.isFinite(clock) || !Number.isFinite(height)) return { ok: false, reason: 'stale' };
    const tip = this._sealedTipPayload();
    if (tip) {
      if (!(height > Number(tip.height)) || !(clock > Number(tip.clock))) return { ok: false, reason: 'stale' };
      if (clock !== Number(tip.clock) + 1) return { ok: false, reason: 'out-of-order' };
      return { ok: true };
    }
    for (const other of this._pendingEpochRounds.values()) {
      if (other !== round && roundClock(other) < clock) return { ok: false, reason: 'out-of-order' };
    }
    return { ok: true };
  }

  /**
   * Find a pending round in memory or the pending store, cancelling it when it
   * can no longer seal.
   * @param {string} digest
   * @returns {{ round: (object|null|undefined), cancelled: (string|undefined) }}
   * @private
   */
  _lookupPendingRound (digest) {
    if (!digest) return { round: null };
    if (this._cancelledEpochRounds.has(digest)) {
      return { cancelled: this._cancelledEpochRounds.get(digest) };
    }
    let round = this._pendingEpochRounds.get(digest) || null;
    if (!round) {
      const doc = Beacon.loadPendingDoc(this.fs);
      round = doc.rounds[digest] || null;
      if (!round) return { round: null };
      this._pendingEpochRounds.set(digest, round);
    }
    const reason = this._roundCancelReason(digest, round);
    if (reason) {
      this._cancelRoundForReason(round, reason);
      return { cancelled: reason };
    }
    return { round };
  }

  /**
   * @param {string} digest
   * @param {string} reason
   * @returns {object}
   * @private
   */
  _cancelledRoundResult (digest, reason) {
    return {
      status: 'error',
      cancelled: true,
      reason,
      commitmentDigest: digest,
      message: `epoch round cancelled (${reason})`
    };
  }

  /**
   * Cancel rounds that fell below the sealed tip or outlived the TTL.
   * @private
   */
  _sweepPendingRounds () {
    for (const round of this._pendingRoundsByClock()) {
      const digest = round.commitmentDigest;
      if (!this._pendingEpochRounds.has(digest)) continue;
      const reason = this._roundCancelReason(digest, round);
      if (reason) this._cancelRoundForReason(round, reason);
    }
  }

  async _commitEpochWithFederation (epochBase) {
    const fullEpoch = this._mergeSidechainIntoEpoch(epochBase);

    if (!this._federationValidators.length) {
      const entry = this._appendSealedEpoch(fullEpoch, null);
      await this._persistEpochChain();
      return entry.payload;
    }

    const localWitness = this._makeFederationWitnessForEpoch(fullEpoch);
    const round = Beacon.createRound(
      fullEpoch,
      {
        validators: this._federationValidators,
        threshold: this._federationThreshold,
        signatureScheme: this._federationSignatureScheme
      },
      localWitness
    );

    if (round.status === 'ready' && this._roundSealable(round).ok) {
      const entry = this._appendSealedEpoch(round.payload, round.witness);
      await this._persistEpochChain();
      return entry.payload;
    }

    this._cancelledEpochRounds.delete(round.commitmentDigest);
    this._pendingEpochRounds.set(round.commitmentDigest, round);
    try {
      const doc = Beacon.loadPendingDoc(this.fs);
      doc.rounds[round.commitmentDigest] = round;
      await Beacon.persistPendingDoc(this.fs, doc);
    } catch (err) {
      this.emit('warning', '[BEACON] Failed to persist pending epoch round:', err && err.message ? err.message : err);
    }

    const signRequest = Beacon.encodeSignRequest(round);
    this.emit('federation:sign-request', signRequest);
    return {
      pending: true,
      commitmentDigest: round.commitmentDigest,
      payload: round.payload,
      signRequest
    };
  }

  async submitFederationEpochSignature (commitmentDigest, pubkey, signatureHex) {
    const digest = String(commitmentDigest || '').trim();
    const found = this._lookupPendingRound(digest);
    if (found.cancelled) return this._cancelledRoundResult(digest, found.cancelled);
    const round = found.round;
    if (!round) {
      return { status: 'error', message: 'unknown pending epoch round' };
    }

    // addSignature marks the round `ready` before durable persist. A crash or
    // persist failure then makes retries hit `round not open`. Finalize the
    // existing ready round instead of reopening it for new signatures.
    if (round.status === 'ready' || round.status === 'sealed') {
      if (!this._recoveredRoundWitnessOk(digest, round)) {
        return { status: 'error', message: 'recovered round failed federation threshold' };
      }
      return this._finalizeReadyFederationRound(digest, round);
    }

    const added = Beacon.addSignature(round, pubkey, signatureHex);
    if (!added.ok) {
      if (added.error === 'round not open') {
        const again = this._pendingEpochRounds.get(digest);
        if (again && (again.status === 'ready' || again.status === 'sealed')) {
          if (!this._recoveredRoundWitnessOk(digest, again)) {
            return { status: 'error', message: 'recovered round failed federation threshold' };
          }
          return this._finalizeReadyFederationRound(digest, again);
        }
      }
      return { status: 'error', message: added.error || 'signature rejected' };
    }

    this._pendingEpochRounds.set(digest, round);
    try {
      const doc = Beacon.loadPendingDoc(this.fs);
      doc.rounds[digest] = round;
      await Beacon.persistPendingDoc(this.fs, doc);
    } catch (_) { /* ignore */ }

    if (!added.sealed) {
      return {
        status: 'success',
        pending: true,
        commitmentDigest: digest,
        signatureCount: Object.keys(round.witness.signatures || {}).length,
        threshold: round.threshold
      };
    }

    return this._finalizeReadyFederationRound(digest, round);
  }

  /**
   * Ready/sealed rounds loaded from disk must still satisfy the round witness
   * and, when this Beacon has federation validators, those configured keys —
   * not an attacker-emptied `round.validators` list.
   * @param {string} digest
   * @param {object} round
   * @returns {boolean}
   * @private
   */
  _recoveredRoundWitnessOk (digest, round) {
    if (this._epochAlreadySealed(digest, round)) return true;
    if (!this._federationValidators.length) return false;
    if (!Beacon.roundMeetsThreshold(round)) return false;
    return Beacon.verifyFederationWitnessOnMessage(
      Beacon.messageBufferForPayload(round.payload),
      round.witness,
      this._federationValidators,
      this._federationThreshold
    );
  }

  /**
   * Drop a round that is on the epoch chain from memory and the pending store.
   * @param {string} digest
   * @param {object} round
   * @returns {Promise<object>}
   * @private
   */
  async _finishAlreadySealedRound (digest, round) {
    const persisted = await this._persistEpochChain();
    if (!persisted) {
      return {
        status: 'error',
        pending: true,
        message: 'failed to persist epoch chain',
        commitmentDigest: digest
      };
    }
    this._pendingEpochRounds.delete(digest);
    try {
      const doc = Beacon.loadPendingDoc(this.fs);
      delete doc.rounds[digest];
      await Beacon.persistPendingDoc(this.fs, doc);
    } catch (_) { /* ignore */ }
    return {
      status: 'success',
      sealed: true,
      commitmentDigest: digest,
      payload: round.payload,
      federationWitness: round.witness
    };
  }

  /**
   * Persist a threshold-ready round onto the epoch chain. Idempotent if the
   * digest is already sealed. A round that is not directly above the sealed tip
   * stays `ready` and seals once the rounds below it do; a round whose block
   * left the best chain (checked when Bitcoin RPC is attached) is cancelled.
   * @param {string} digest
   * @param {object} round
   * @returns {Promise<object>}
   * @private
   */
  async _finalizeReadyFederationRound (digest, round) {
    if (this._epochAlreadySealed(digest, round)) return this._finishAlreadySealedRound(digest, round);
    if (this._cancelledEpochRounds.has(digest)) {
      return this._cancelledRoundResult(digest, this._cancelledEpochRounds.get(digest));
    }

    let order = this._roundSealable(round);
    if (order.ok && this._canQueryBitcoin()) {
      let onBest;
      try {
        onBest = await this._blockOnBestChain(roundHeight(round), round.payload.blockHash);
      } catch (err) {
        return {
          status: 'error',
          pending: true,
          commitmentDigest: digest,
          message: 'unable to confirm the epoch block is on the best chain: ' + (err && err.message ? err.message : err)
        };
      }
      if (!onBest) {
        this._cancelRoundForReason(round, 'orphaned');
        return this._cancelledRoundResult(digest, 'orphaned');
      }
      // The RPC yielded: re-check against whatever changed meanwhile.
      if (this._cancelledEpochRounds.has(digest)) {
        return this._cancelledRoundResult(digest, this._cancelledEpochRounds.get(digest));
      }
      if (this._epochAlreadySealed(digest, round)) return this._finishAlreadySealedRound(digest, round);
      order = this._roundSealable(round);
    }
    if (!order.ok) {
      if (order.reason === 'stale') {
        this._cancelRoundForReason(round, 'stale');
        return this._cancelledRoundResult(digest, 'stale');
      }
      return {
        status: 'success',
        pending: true,
        ready: true,
        commitmentDigest: digest,
        message: 'threshold met; waiting for the epoch below it to seal',
        signatureCount: Object.keys((round.witness && round.witness.signatures) || {}).length,
        threshold: round.threshold
      };
    }

    const entry = this._appendSealedEpoch(round.payload, round.witness);
    const persisted = await this._persistEpochChain();
    if (!persisted) {
      return {
        status: 'error',
        pending: true,
        message: 'failed to persist epoch chain',
        commitmentDigest: digest,
        payload: round.payload,
        federationWitness: round.witness
      };
    }

    this._pendingEpochRounds.delete(digest);
    try {
      const doc = Beacon.loadPendingDoc(this.fs);
      delete doc.rounds[digest];
      await Beacon.persistPendingDoc(this.fs, doc);
    } catch (_) { /* ignore */ }

    this.emit('epoch', entry.payload);
    await this._drainReadyFederationRounds();
    return {
      status: 'success',
      sealed: true,
      commitmentDigest: digest,
      payload: entry.payload,
      federationWitness: entry.federationWitness
    };
  }

  /**
   * Seal ready rounds that now sit directly above the sealed tip, in clock order.
   * @returns {Promise<void>}
   * @private
   */
  async _drainReadyFederationRounds () {
    if (this._drainingRounds) return;
    this._drainingRounds = true;
    try {
      for (;;) {
        const next = this._pendingRoundsByClock().find((r) =>
          r.status === 'ready' && this._roundSealable(r).ok);
        if (!next || !this._recoveredRoundWitnessOk(next.commitmentDigest, next)) break;
        const result = await this._finalizeReadyFederationRound(next.commitmentDigest, next);
        if (!result || !result.sealed) break;
      }
    } finally {
      this._drainingRounds = false;
    }
  }

  /**
   * @param {string} digest
   * @param {object} round
   * @returns {boolean}
   * @private
   */
  _epochAlreadySealed (digest, round) {
    try {
      const msgs = typeof this._epochChain.toBeaconMessages === 'function'
        ? this._epochChain.toBeaconMessages()
        : [];
      const clock = round && round.payload ? round.payload.clock : null;
      return msgs.some((e) => {
        if (!e || !e.payload) return false;
        // The digest commits to the clock, so only same-clock epochs can match.
        if (clock != null && Number(e.payload.clock) !== Number(clock)) return false;
        try {
          return Beacon.epochCommitmentDigestHex(e.payload) === digest;
        } catch (_) {
          return clock != null && e.payload.clock === clock;
        }
      });
    } catch (_) {
      return false;
    }
  }

  /**
   * Summaries of the epoch rounds still collecting witnesses.
   * @returns {Object[]} `commitmentDigest`, `clock`, `height`, `blockHash`, `signatureCount`,
   * `threshold`, `validators`, `status`, `createdAt` per round
   */
  listPendingFederationEpochRounds () {
    const out = [];
    for (const round of this._pendingEpochRounds.values()) {
      out.push({
        commitmentDigest: round.commitmentDigest,
        clock: round.payload && round.payload.clock,
        height: round.payload && round.payload.height,
        blockHash: round.payload && round.payload.blockHash,
        signatureCount: Object.keys((round.witness && round.witness.signatures) || {}).length,
        threshold: round.threshold,
        validators: round.validators,
        status: round.status,
        createdAt: round.createdAt
      });
    }
    return out;
  }

  /**
   * Adopt a peer {@link FederationSignRequest} into the pending map when the
   * commitment digest matches the epoch body. Validators use this so each node
   * can accumulate BIP340 signatures over the same deterministic payload.
   * Refuses rounds this node cancelled and epochs at or below its sealed tip.
   *
   * @param {object} signRequest
   * @returns {Promise<Beacon.FederationRoundAdoption>}
   */
  async adoptFederationSignRequest (signRequest) {
    if (!signRequest || typeof signRequest !== 'object') {
      return { ok: false, error: 'signRequest required' };
    }
    // Fail closed: never adopt attacker-chosen validators/threshold when local
    // Federation policy is unset (empty request validators sealed immediately).
    if (!this._federationValidators.length) {
      return { ok: false, error: 'no federation validators configured' };
    }
    const epoch = signRequest.epoch;
    if (!epoch || typeof epoch !== 'object') {
      return { ok: false, error: 'epoch required' };
    }
    const digest = String(signRequest.commitmentDigest || '').trim();
    if (!digest) return { ok: false, error: 'commitmentDigest required' };
    const computed = Beacon.epochCommitmentDigestHex(epoch);
    if (computed !== digest) {
      return { ok: false, error: 'commitmentDigest mismatch' };
    }
    const requestedScheme = signRequest.signatureScheme != null
      ? bls.normalizeSignatureScheme(signRequest.signatureScheme)
      : null;
    if (requestedScheme && requestedScheme !== this._federationSignatureScheme) {
      return { ok: false, error: 'federation signature scheme mismatch' };
    }

    const found = this._lookupPendingRound(digest);
    if (found.cancelled) return { ok: false, error: `epoch round cancelled (${found.cancelled})` };
    if (found.round) {
      return { ok: true, round: found.round, created: false };
    }

    const canonical = Beacon.canonicalEpochForFederation(epoch);
    if (this._roundCancelReason(digest, { commitmentDigest: digest, payload: canonical }) === 'stale') {
      return { ok: false, error: 'epoch is not above the sealed tip' };
    }

    const validators = this._federationValidators.slice();
    const threshold = this._federationThreshold;

    const round = Beacon.createRound(epoch, {
      validators,
      threshold,
      signatureScheme: this._federationSignatureScheme
    });
    this._pendingEpochRounds.set(digest, round);
    try {
      const doc = Beacon.loadPendingDoc(this.fs);
      doc.rounds[digest] = round;
      await Beacon.persistPendingDoc(this.fs, doc);
    } catch (err) {
      this.emit('warning', '[BEACON] Failed to persist adopted epoch round:', err && err.message ? err.message : err);
    }
    return { ok: true, round, created: true };
  }

  /**
   * Sign the pending round as this Beacon's identity key (must be a validator).
   * Returns a {@link FederationSignResponse} body ready to gossip.
   *
   * @param {string} commitmentDigest
   * @returns {Promise<Beacon.FederationRoundSignature>}
   */
  async signPendingFederationRoundAsLocalValidator (commitmentDigest) {
    const digest = String(commitmentDigest || '').trim();
    if (!digest) return { ok: false, error: 'commitmentDigest required' };
    if (!this.key || !this.key.private) {
      return { ok: false, error: 'Beacon has no signing key' };
    }
    const pk = this._compressedPubkeyHex();
    if (!pk) return { ok: false, error: 'unable to encode validator pubkey' };
    if (!this._federationValidators.length) {
      return { ok: false, error: 'no federation validators configured' };
    }
    if (!this._isFederationValidator(pk)) {
      return { ok: false, error: 'local key is not a federation validator' };
    }

    const found = this._lookupPendingRound(digest);
    if (found.cancelled) return { ok: false, error: `epoch round cancelled (${found.cancelled})` };
    const round = found.round;
    if (!round) return { ok: false, error: 'unknown pending epoch round' };

    const msg = Beacon.messageBufferForPayload(round.payload);
    const scheme = bls.normalizeSignatureScheme(
      round.signatureScheme || (round.witness && round.witness.scheme) || this._federationSignatureScheme
    );
    if (scheme !== this._federationSignatureScheme) {
      return { ok: false, error: 'federation signature scheme mismatch' };
    }
    let signatureHex;
    try {
      if (scheme === bls.SCHEME_BLS) {
        signatureHex = JSON.stringify(bls.createFederationBlsBundle(msg, this.key));
      } else {
        const sig = this.key.signSchnorr(msg, Beacon.FEDERATION_WITNESS_TAG);
        signatureHex = Buffer.isBuffer(sig) ? sig.toString('hex') : String(sig);
      }
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'sign failed' };
    }
    const response = Beacon.encodeSignResponse(digest, pk, signatureHex);
    const submit = await this.submitFederationEpochSignature(digest, pk, signatureHex);
    return { ok: true, response, submit };
  }

  _verifyEpochWitnessesIfConfigured () {
    if (!this._federationValidators.length) return;
    const result = this._epochChain.verify(
      this._federationValidators,
      this._federationThreshold
    );
    for (const f of result.failures) {
      this.emit('warning', `[BEACON] Federation witness missing or invalid for epoch clock ${f.clock}`);
    }
    if (result.ok) return;

    if (this.settings.federationWitnessFailClosed === false) return;

    const firstBad = result.failures[0];
    const msgs = this._epochChain.toBeaconMessages();
    const idx = msgs.findIndex((e) =>
      e && e.payload && e.payload.clock === firstBad.clock
    );
    if (idx < 0) return;
    this._epochChain.truncateAt(idx);
    this._restoreStateFromTip();
    this.emit('error', new Error(
      `[BEACON] Fail-closed: truncated epoch chain before clock ${firstBad.clock} (${result.failures.length} invalid witness(es))`
    ));
  }

  async _loadEpochChainFromFilesystem () {
    if (!this.fs || typeof this.fs.readFile !== 'function') return;
    try {
      const raw = this.fs.readFile(BEACON_CHAIN_PATH);
      if (!raw) return;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!parsed || !Array.isArray(parsed.messages)) return;
      this._epochChain = Chain.fromBeaconMessages(parsed.messages);
      this._restoreStateFromTip();
      this._verifyEpochWitnessesIfConfigured();
    } catch (err) {
      this.emit('warning', '[BEACON] Failed to load epoch chain from filesystem:', err && err.message ? err.message : err);
    }
  }

  /**
   * Load stored pending rounds, dropping ones already sealed and cancelling
   * ones that can no longer seal.
   * @returns {Promise<void>}
   * @private
   */
  async _loadPendingRoundsFromFilesystem () {
    const doc = Beacon.loadPendingDoc(this.fs);
    let changed = false;
    for (const digest of Object.keys(doc.rounds)) {
      if (this._pendingEpochRounds.has(digest)) continue;
      const round = doc.rounds[digest];
      if (!round || !round.payload || this._cancelledEpochRounds.has(digest) || this._epochAlreadySealed(digest, round)) {
        delete doc.rounds[digest];
        changed = true;
        continue;
      }
      this._pendingEpochRounds.set(digest, round);
    }
    if (changed) {
      try {
        await Beacon.persistPendingDoc(this.fs, doc);
      } catch (err) {
        this.emit('warning', '[BEACON] Failed to persist pending epoch rounds:', err && err.message ? err.message : err);
      }
    }
    this._sweepPendingRounds();
    this._restoreStateFromTip();
  }

  _computeMerkleRoot () {
    return this._epochChain.digest();
  }

  async _persistEpochChain () {
    if (!this.fs || typeof this.fs.publish !== 'function') return true;
    try {
      const messages = this._epochChain.toBeaconMessages();
      const merkle = { root: this._computeMerkleRoot(), leaves: this._epochChain.height };
      await this.fs.publish(BEACON_CHAIN_PATH, JSON.stringify({ messages, merkle }, null, 2));
      return true;
    } catch (err) {
      this.emit('warning', '[BEACON] Failed to persist epoch chain:', err && err.message ? err.message : err);
      return false;
    }
  }

  /**
   * `getblockchaininfo().chain` of the attached bitcoind, cached per service.
   * @returns {Promise<string>}
   * @private
   */
  async _bitcoinChainName () {
    const cached = this._bitcoinChainInfo;
    if (cached && cached.bitcoin === this.bitcoin) return cached.chain;
    const info = await this.bitcoin._makeRPCRequest('getblockchaininfo', []);
    const chain = info && info.chain != null ? String(info.chain) : '';
    this._bitcoinChainInfo = { bitcoin: this.bitcoin, chain };
    return chain;
  }

  /**
   * Regtest only: mine one block and record its epoch through the same queue
   * (and duplicate checks) as followed blocks, so a block seen both here and
   * via `block` events gets one epoch.
   * @returns {Promise<Object|null>} committed payload, pending result, or null when not recorded
   */
  async createEpoch () {
    if (!this.bitcoin) throw new Error('Beacon has no Bitcoin service attached.');

    const chain = await this._bitcoinChainName();
    if (chain !== 'regtest') {
      throw new Error(`[BEACON] createEpoch mines blocks and only runs against regtest (bitcoind chain: ${chain || 'unknown'})`);
    }
    const address = await this.bitcoin.getUnusedAddress();
    const generated = await this.bitcoin._makeRPCRequest('generatetoaddress', [1, address]);
    const blockHash = Array.isArray(generated) ? generated[0] : generated;
    if (!blockHash) throw new Error('[BEACON] generatetoaddress returned no block; epoch not recorded');
    const height = Number(await this.bitcoin._makeRPCRequest('getblockcount', []));
    return this._enqueueBlockWork(() => this._recordEpochFromBlock({ tip: String(blockHash), height }));
  }

  /**
   * Drop sealed epochs above `inclusiveMaxHeight`, cancel pending rounds above
   * it, and restore live state.
   * @param {number} inclusiveMaxHeight
   * @returns {number} sealed epochs removed
   * @private
   */
  _pruneEpochChain (inclusiveMaxHeight) {
    const maxH = Number(inclusiveMaxHeight);
    if (!Number.isFinite(maxH)) return 0;

    const { pruned, removedBeaconClocks } = this._epochChain.pruneByBeaconHeight(maxH);
    this._cancelRoundsFromHeight(maxH + 1, 'reorg');
    this._restoreStateFromTip();
    if (pruned > 0) this.emit('reorg', { pruned, inclusiveMaxHeight, removedBeaconClocks });
    return pruned;
  }

  /**
   * Drop the tip epoch (another block at the same height won), cancel rounds
   * at or above its height, and restore state.
   * @private
   */
  _dropTipEpoch () {
    const popped = this._epochChain.pop();
    const payload = popped && popped.payload ? popped.payload : null;
    const poppedClock = payload && payload.clock != null ? Number(payload.clock) : null;
    if (payload && payload.height != null) this._cancelRoundsFromHeight(Number(payload.height), 'reorg');
    this._restoreStateFromTip();
    this.emit('reorg', {
      pruned: 1,
      sameHeight: true,
      removedBeaconClocks: poppedClock != null && Number.isFinite(poppedClock) ? [poppedClock] : []
    });
  }

  /**
   * Walk back from the sealed tip while its block is off the best chain
   * (at most `maxReorgDepth` epochs), prune to the fork point, then cancel
   * pending rounds whose blocks left the best chain. RPC failures throw before
   * anything is pruned.
   * @returns {Promise<{ pruned: number, cancelled: number }>}
   * @private
   */
  async _reconcileWithBestChain () {
    if (!this._canQueryBitcoin()) return { pruned: 0, cancelled: 0 };
    const sealed = this._epochChain.toBeaconMessages();
    if (!sealed.length && !this._pendingEpochRounds.size) return { pruned: 0, cancelled: 0 };

    const best = Number(await this.bitcoin._makeRPCRequest('getblockcount', []));
    if (!Number.isFinite(best)) throw new Error('[BEACON] getblockcount returned no height');
    const maxDepth = Math.max(1, Number(this.settings.maxReorgDepth) || 100);

    let keep = sealed.length;
    let walked = 0;
    while (keep > 0) {
      const p = sealed[keep - 1].payload || {};
      const h = Number(p.height);
      if (!p.blockHash || !Number.isFinite(h)) break;
      if (await this._blockOnBestChain(h, p.blockHash, best)) break;
      walked += 1;
      if (walked > maxDepth) {
        throw new Error(`[BEACON] reorg deeper than maxReorgDepth (${maxDepth} epochs); epoch chain left as is`);
      }
      keep -= 1;
    }

    let pruned = 0;
    if (keep < sealed.length) {
      const forkHeight = keep > 0 ? Number(sealed[keep - 1].payload.height) : -1;
      pruned = this._pruneEpochChain(forkHeight);
    }

    const tip = this._sealedTipPayload();
    const tipHeight = tip ? Number(tip.height) : -Infinity;
    let orphanFrom = null;
    for (const round of this._pendingRoundsByClock()) {
      const h = roundHeight(round);
      if (!(h > tipHeight)) continue;
      if (!(await this._blockOnBestChain(h, round.payload.blockHash, best))) {
        orphanFrom = h;
        break;
      }
    }
    let cancelled = 0;
    if (orphanFrom != null) {
      cancelled = this._cancelRoundsFromHeight(orphanFrom, 'orphaned').length;
      this._restoreStateFromTip();
    }
    return { pruned, cancelled };
  }

  /**
   * Record the epoch for one L1 block. Serialized with followed blocks and
   * `createEpoch`, so a block delivered twice gets one epoch.
   * @param {Object} [payload]
   * @param {string} [payload.tip] block hash (looked up from `height` when omitted)
   * @param {number} [payload.height] block height (best height when omitted)
   * @returns {Promise<Object|null>} committed payload, pending result, or null when not recorded
   */
  recordEpochFromBlock (payload = {}) {
    if (!this.bitcoin) return Promise.reject(new Error('Beacon has no Bitcoin service attached.'));
    return this._enqueueBlockWork(() => this._recordEpochFromBlock(payload));
  }

  /**
   * @param {Object} payload
   * @returns {Promise<Object|null>}
   * @private
   */
  async _recordEpochFromBlock (payload = {}) {
    if (!this.bitcoin) throw new Error('Beacon has no Bitcoin service attached.');
    const p = payload || {};

    const height = p.height != null
      ? Number(p.height)
      : Number(await this.bitcoin._makeRPCRequest('getblockcount', []));
    if (!Number.isFinite(height)) throw new Error('[BEACON] block height unavailable; epoch not recorded');
    let blockHash = p.tip || null;
    if (!blockHash) blockHash = await this.bitcoin._makeRPCRequest('getblockhash', [height]);
    if (!blockHash) throw new Error('[BEACON] block hash unavailable; epoch not recorded');
    blockHash = String(blockHash);

    this._sweepPendingRounds();
    await this._drainReadyFederationRounds();

    const s = this._state.content;
    if (height <= s.height && blockHash === s.lastBlockHash) {
      return null;
    }

    if (!(await this._blockOnBestChain(height, blockHash))) {
      this.emit('warning', `[BEACON] Block ${blockHash} at height ${height} is not on the best chain; epoch not recorded`);
      return null;
    }

    if (height < s.height) {
      // A late notification for an older best-chain block: nothing reorged.
      if (await this._blockOnBestChain(s.height, s.lastBlockHash)) return null;
      const pruned = this._pruneEpochChain(height);
      // The prune keeps the epoch (or pending round) at `height`: either this
      // block, or the losing branch's block at that height (handled below).
      if (s.height === height && s.lastBlockHash === blockHash) {
        if (pruned) await this._persistEpochChain();
        return null;
      }
    }
    if (height === s.height && blockHash !== s.lastBlockHash) {
      const tip = this._sealedTipPayload();
      if (tip && Number(tip.height) === height) {
        this._dropTipEpoch();
      } else {
        this._cancelRoundsFromHeight(height, 'reorg');
        this._restoreStateFromTip();
      }
    }

    await this._reconcileWithBestChain();

    const balances = await this.bitcoin._makeRPCRequest('getbalances', []).catch(() => null);
    const trusted = (balances && balances.mine && balances.mine.trusted != null) ? Number(balances.mine.trusted) : 0;
    const balanceSats = Math.round(trusted * SATS_PER_BTC);

    s.clock += 1;
    s.lastBlockHash = blockHash;
    s.height = height;
    s.balance = trusted;
    s.balanceSats = balanceSats;

    // Federation-signed epochs are L1 tip + digests only (deterministic across validators).
    const epoch = this._federationValidators.length
      ? {
        clock: s.clock,
        blockHash: s.lastBlockHash,
        height: s.height
      }
      : {
        clock: s.clock,
        blockHash: s.lastBlockHash,
        height: s.height,
        balance: trusted,
        balanceSats,
        timestamp: new Date().toISOString()
      };

    let committedPayload = epoch;
    try {
      committedPayload = await this._commitEpochWithFederation(epoch);
    } catch (err) {
      this.emit('error', err);
    }

    if (!(committedPayload && committedPayload.pending)) {
      this.emit('epoch', committedPayload);
    }
    return committedPayload;
  }

  /**
   * Follow bitcoind `block` events: when asked, when validators are set, or off regtest.
   * @private
   * @returns {boolean}
   */
  _shouldFollowBitcoinBlocks () {
    if (this.settings.followBlocks === true) return true;
    if (this._federationValidators.length > 0) return true;
    return this.settings.regtest === false;
  }

  /**
   * Restore the epoch chain and pending rounds, prune epochs whose blocks left
   * the best chain, then mine on the interval (regtest) and/or follow L1 tips.
   * Idempotent while running.
   * @returns {Promise<Beacon>}
   */
  async start () {
    if (this._state.content.status === 'RUNNING') return this;
    this._state.content.status = 'RUNNING';

    await this._loadEpochChainFromFilesystem();
    await this._loadPendingRoundsFromFilesystem();
    this._warnIfThresholdClamped();

    if (this._canQueryBitcoin()) {
      await this._enqueueBlockWork(async () => {
        try {
          const result = await this._reconcileWithBestChain();
          if (result.pruned) await this._persistEpochChain();
        } catch (err) {
          this.emit('error', err);
        }
      });
    }

    const isRegtest = this.settings.regtest !== false;
    const followBlocks = this._shouldFollowBitcoinBlocks();

    if (isRegtest) {
      if (this.settings.mineOnStart !== false) {
        try {
          await this.createEpoch();
        } catch (err) {
          this.emit('error', err);
        }
      }
      const interval = Number(this.settings.interval);
      if (Number.isFinite(interval) && interval > 0) {
        this.timer = setInterval(() => {
          this.createEpoch().catch((err) => this.emit('error', err));
        }, interval);
      }
    }

    if (followBlocks) {
      // Listen before priming so a block found during the prime RPCs is queued, not lost.
      this._blockHandler = (payload) => {
        this._enqueueBlockFollow(payload);
      };
      if (this.bitcoin && typeof this.bitcoin.on === 'function') {
        this.bitcoin.on('block', this._blockHandler);
      }
      if (!isRegtest) await this._enqueueBlockFollow(null);
    }

    return this;
  }

  /**
   * Run `work` after every queued block job. The returned promise settles with
   * `work`; the queue itself never rejects.
   * @param {function(): Promise<*>} work
   * @returns {Promise<*>}
   * @private
   */
  _enqueueBlockWork (work) {
    const run = (this._blockQueue || Promise.resolve()).then(() => work());
    this._blockQueue = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Serialize block-follow work so an older tip never finishes after a newer one.
   * Errors are emitted, not thrown.
   * @param {Object|null} payload `{ tip, height }` from Bitcoin, or null to prime from the best tip
   * @returns {Promise<Object|null>}
   * @private
   */
  _enqueueBlockFollow (payload) {
    return this._enqueueBlockWork(async () => {
      try {
        return await this._followBlock(payload);
      } catch (err) {
        this.emit('error', err);
        return null;
      }
    });
  }

  /**
   * Record one followed block. Priming (null payload) reads the best tip when it runs;
   * a delivered tip below the recorded height is stale and skipped only while the best
   * chain still reaches the recorded height and holds that tip, so a reorg to a shorter
   * best chain still reaches the prune path. RPC failures propagate (never prune on a
   * failed lookup).
   * @param {Object|null} payload
   * @returns {Promise<Object|null>}
   * @private
   */
  async _followBlock (payload) {
    if (!this.bitcoin) return null;
    if (!payload) {
      const tip = await this.bitcoin._makeRPCRequest('getbestblockhash', []);
      const height = await this.bitcoin._makeRPCRequest('getblockcount', []);
      return this._recordEpochFromBlock({ tip, height });
    }
    const height = payload.height != null ? Number(payload.height) : null;
    if (height != null && payload.tip && height < this._state.content.height) {
      const bestHeight = Number(await this.bitcoin._makeRPCRequest('getblockcount', []));
      if (bestHeight >= this._state.content.height) {
        const atHeight = await this.bitcoin._makeRPCRequest('getblockhash', [height]);
        if (atHeight && String(atHeight) === String(payload.tip)) return null;
      }
    }
    return this._recordEpochFromBlock(payload);
  }

  /**
   * Accepted namespaces. A protocol rule is a namespace whose interfaces include
   * {@link Beacon.PROTOCOL_RULE_INTERFACE}.
   * @returns {{ namespaces: Object }}
   */
  registry () {
    const namespaces = (this._registryState.content && this._registryState.content.namespaces) || {};
    return { namespaces: JSON.parse(JSON.stringify(namespaces)) };
  }

  /**
   * Epoch contracts snapshot of the registry, or null while it is empty.
   * @returns {object|null}
   * @private
   */
  _registryContractsSnapshot () {
    const namespaces = Object.keys(this.registry().namespaces);
    if (!namespaces.length) return null;
    const digest = Chain.sidechain.stateDigest(this._registryState);
    return {
      clock: Number(this._registryState.clock) || 0,
      stateDigest: digest,
      merkleRoot: digest,
      kind: 'FabricRegistry',
      acceptedCount: namespaces.length
    };
  }

  _registryPolicy () {
    return { allowedPathPrefixes: ['/namespaces', '/members', '/epochs'], maxOps: 32 };
  }

  /**
   * @param {object[]} patches
   * @returns {string}
   * @private
   */
  _registrySigningString (patches) {
    return fabricCanonicalJson({
      version: 1,
      kind: 'FabricRegistry',
      patches: jsonSafe(patches)
    });
  }

  /**
   * Accept a public Application namespace into the registry.
   * With no signers the patch applies immediately. With signers it waits for k signatures.
   * @param {object} entry
   * @param {string} entry.id
   * @param {string} entry.digest
   * @param {string[]} [entry.interfaces]
   * @param {number} entry.height
   * @returns {object}
   */
  acceptNamespace (entry) {
    return this._acceptNamespace(entry);
  }

  /**
   * Accept a protocol rule. It is a namespace with interface <code>protocol.rule</code>.
   * @param {object} entry
   * @param {string} entry.id
   * @param {string} entry.digest
   * @param {string[]} [entry.interfaces]
   * @param {number} entry.height
   * @returns {object}
   */
  acceptRule (entry) {
    const listed = Array.isArray(entry && entry.interfaces) ? entry.interfaces.map((item) => String(item)) : [];
    if (!listed.includes(Beacon.PROTOCOL_RULE_INTERFACE)) listed.push(Beacon.PROTOCOL_RULE_INTERFACE);
    return this.acceptNamespace(Object.assign({}, entry, { interfaces: listed }));
  }

  /**
   * @param {object} entry
   * @returns {object}
   * @private
   */
  _acceptNamespace (entry) {
    if (!entry || typeof entry !== 'object') return { ok: false, error: 'entry required' };
    const id = String(entry.id || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return { ok: false, error: 'id required' };
    const digest = String(entry.digest || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(digest)) return { ok: false, error: 'digest required' };
    const height = Number(entry.height);
    if (!Number.isFinite(height)) return { ok: false, error: 'height required' };
    const value = {
      digest: digest,
      height: height,
      interfaces: Array.isArray(entry.interfaces) ? entry.interfaces.map((item) => String(item)) : []
    };
    const namespaces = this._registryState.content.namespaces;
    const patches = [{
      op: namespaces[id] ? 'replace' : 'add',
      path: '/namespaces/' + id,
      value: value
    }];
    return this._proposeRegistry(patches);
  }

  /**
   * @param {object[]} patches
   * @returns {object}
   * @private
   */
  _proposeRegistry (patches) {
    const signing = this._registrySigningString(patches);
    const id = crypto.createHash('sha256').update(Buffer.from(signing, 'utf8')).digest('hex');
    if (!this._federationValidators.length) {
      const applied = this._applyRegistryPatches(patches);
      if (!applied.ok) return applied;
      return { ok: true, applied: true, id, registry: this.registry() };
    }
    this._registryProposals.set(id, {
      id,
      patches,
      signing,
      signatures: {},
      threshold: this._federationThreshold,
      validators: this._federationValidators.slice()
    });
    return { ok: true, applied: false, id, signing };
  }

  /**
   * Sign a pending registry proposal with this Beacon's key.
   * @param {string} id proposal id
   * @returns {object}
   */
  signRegistry (id) {
    const proposal = this._registryProposals.get(String(id || ''));
    if (!proposal) return { ok: false, error: 'unknown registry proposal' };
    if (!this.key || !this.key.private) return { ok: false, error: 'Beacon has no signing key' };
    const pk = this._compressedPubkeyHex();
    if (!pk || !this._isFederationValidator(pk)) {
      return { ok: false, error: 'local key is not a federation validator' };
    }
    let sig;
    try {
      sig = this.key.signSchnorr(Buffer.from(proposal.signing, 'utf8'), Beacon.FEDERATION_WITNESS_TAG);
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'sign failed' };
    }
    const hex = Buffer.isBuffer(sig) ? sig.toString('hex') : Buffer.from(sig).toString('hex');
    return this.submitRegistrySignature(proposal.id, pk, hex);
  }

  /**
   * Add one validator signature to a registry proposal. The patch applies at k.
   * @param {string} id
   * @param {string} pubkey
   * @param {string} signatureHex
   * @returns {object}
   */
  submitRegistrySignature (id, pubkey, signatureHex) {
    const proposal = this._registryProposals.get(String(id || ''));
    if (!proposal) return { ok: false, error: 'unknown registry proposal' };
    const member = Federation.findValidatorEntry(proposal.validators, pubkey);
    if (!member) return { ok: false, error: 'not a federation validator' };
    const msg = Buffer.from(proposal.signing, 'utf8');
    const witness = { version: 1, signatures: {} };
    witness.signatures[member] = String(signatureHex || '');
    const validSig = Beacon.verifyFederationWitnessOnMessage(
      msg,
      witness,
      [member],
      1,
      'schnorr',
      Beacon.FEDERATION_WITNESS_TAG
    );
    if (!validSig) return { ok: false, error: 'invalid signature' };
    proposal.signatures[member] = witness.signatures[member];
    let valid = 0;
    for (const validator of proposal.validators) {
      const sig = proposal.signatures[validator];
      if (!sig) continue;
      const one = { version: 1, signatures: {} };
      one.signatures[validator] = sig;
      if (Beacon.verifyFederationWitnessOnMessage(msg, one, [validator], 1, 'schnorr', Beacon.FEDERATION_WITNESS_TAG)) {
        valid += 1;
      }
    }
    if (valid < proposal.threshold) {
      return {
        ok: true,
        applied: false,
        id: proposal.id,
        signatures: valid,
        threshold: proposal.threshold,
        registry: this.registry()
      };
    }
    const applied = this._applyRegistryPatches(proposal.patches);
    if (!applied.ok) return applied;
    this._registryProposals.delete(proposal.id);
    return { ok: true, applied: true, id: proposal.id, registry: this.registry() };
  }

  /**
   * @param {object[]} patches
   * @returns {object}
   * @private
   */
  _applyRegistryPatches (patches) {
    const applied = Chain.sidechain.applyPatchesToState(this._registryState, patches, this._registryPolicy());
    if (!applied.ok) return applied;
    this._registryState = applied.state;
    return { ok: true };
  }

  /**
   * Stop mining and block following, drain queued blocks, and persist the epoch chain.
   * @returns {Promise<Beacon>}
   */
  async stop () {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this._blockHandler && this.bitcoin && typeof this.bitcoin.removeListener === 'function') {
      this.bitcoin.removeListener('block', this._blockHandler);
      this._blockHandler = null;
    }
    if (this._blockQueue) await this._blockQueue;
    await this._persistEpochChain();
    this._state.content.status = 'STOPPED';
    return this;
  }
}

Beacon.PROTOCOL_RULE_INTERFACE = 'protocol.rule';
Beacon.BEACON_CHAIN_PATH = BEACON_CHAIN_PATH;
Beacon.SATS_PER_BTC = SATS_PER_BTC;

const BEACON_CONTRACT_NAME = 'fabric-beacon';
const BEACON_CONTRACT_VERSION = 1;
const BEACON_CONTRACT_INTERFACES = Object.freeze(['arc.core', 'fabric.beacon']);

/** CONTRACT_MESSAGE body types allowed under the Beacon ARC namespace. */
const BEACON_MESSAGE_TYPES = Object.freeze([
  'GroupChange',
  'ContractCapabilityGrant',
  'ContractWithdrawalRequest',
  'ContractWithdrawalWitness',
  'FederationContractInvite',
  'FederationContractInviteResponse'
]);

/**
 * @param {Iterable<*>} list
 * @returns {string[]} sorted unique compressed pubkeys
 */
function normalizeValidatorPubkeys (list) {
  const { pubkeyCompressed } = require('./key');
  const { sortPubkeysBip67 } = require('./policy');
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    let c = null;
    try {
      // pubkeyCompressed already accepts compressed or validated x-only inputs.
      // Do not invent `02${x}` for invalid points.
      c = pubkeyCompressed(raw);
    } catch (_) {
      continue;
    }
    if (!c) continue;
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.toLowerCase());
  }
  return sortPubkeysBip67(out).map((b) => b.toString('hex'));
}

/**
 * Build a network-agnostic Beacon ARC genesis.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.validators] federation validator pubkeys
 * @param {number} [opts.threshold]
 * @param {string} [opts.publisher] soft-tier key (defaults to first validator)
 * @param {number} [opts.csvBlocks=144] t1-soft CSV delay
 * @param {string} [opts.softMode='publisher'] `publisher` or `reduced`. A mainnet vault refuses
 *   `publisher` for k > 1 unless `allowPublisherSoftTier` is set, so a mainnet Beacon passes `reduced`.
 * @param {boolean} [opts.allowPublisherSoftTier] accept a one-key soft tier on mainnet
 * @param {string} [opts.internalKeyMode] omit from genesis (Actor-id stable). Overlay at Accept.
 * @param {number} [opts.version=1]
 * @returns {object} CONTRACT_PUBLISH body (no `network`, no `bitcoinAnchor`)
 */
function beaconContractDefinition (opts = {}) {
  const Contract = require('./contract');
  const { DEFAULT_CSV_BLOCKS } = require('./policy');
  const spendPolicy = Contract.canonicalSpendPolicy({
    validators: opts.validators || [],
    threshold: opts.threshold,
    publisher: opts.publisher,
    csvBlocks: opts.csvBlocks != null ? opts.csvBlocks : DEFAULT_CSV_BLOCKS,
    softMode: opts.softMode,
    allowPublisherSoftTier: opts.allowPublisherSoftTier === true
    // Do not bake internalKeyMode into genesis — Hub overlays nums|musig2 at Accept.
  });
  // Intentionally omit network from genesis (Actor-id stability across environments).
  delete spendPolicy.network;

  return {
    '@type': 'FabricContract',
    name: BEACON_CONTRACT_NAME,
    version: opts.version != null ? Number(opts.version) : BEACON_CONTRACT_VERSION,
    interfaces: BEACON_CONTRACT_INTERFACES.slice(),
    primitives: {
      messageTypes: BEACON_MESSAGE_TYPES.slice(),
      opcodes: []
    },
    members: {
      signers: spendPolicy.validators.slice(),
      readers: ['*'],
      threshold: spendPolicy.threshold
    },
    spendPolicy,
    sidechainPolicy: {
      allowedPathPrefixes: ['/namespaces', '/members', '/epochs'],
      maxOps: 32
    }
  };
}

/**
 * Content-addressed namespace id for a Beacon (or any) genesis object.
 * @param {object} definition
 * @returns {string}
 */
function beaconContractId (definition) {
  if (!definition || typeof definition !== 'object') {
    throw new Error('beaconContractId: definition object required');
  }
  return (new Actor(definition)).id;
}

/**
 * Operator checklist for promoting Beacon across Bitcoin networks.
 * Genesis stays fixed; stores + spend overlays are environment-local.
 *
 * @returns {string[]}
 */
function beaconRedeploySteps () {
  return [
    'Confirm FABRIC_BITCOIN_NETWORK (or settings.bitcoin.network) for the target environment.',
    'Set FABRIC_BEACON_RESET_NETWORK=1 once when flipping networks with existing beacon/CHAIN data.',
    'Restart Hub so startBeacon binds beacon/NETWORK and auto-registers the fabric-beacon ARC.',
    'Verify federation vault address matches accepted Beacon ARC spendAddress on that network (same internalKeyMode: nums keeps historical NUMS UTXOs; musig2 is a new address).',
    'Clear FABRIC_BEACON_RESET_NETWORK after a successful bind (do not leave reset enabled).',
    'Do not embed spendPolicy.network or tip bitcoinAnchor into CONTRACT_PUBLISH genesis.'
  ];
}

Beacon.BEACON_CONTRACT_NAME = BEACON_CONTRACT_NAME;
Beacon.BEACON_CONTRACT_VERSION = BEACON_CONTRACT_VERSION;
Beacon.BEACON_CONTRACT_INTERFACES = BEACON_CONTRACT_INTERFACES;
Beacon.BEACON_MESSAGE_TYPES = BEACON_MESSAGE_TYPES;
Beacon.normalizeValidatorPubkeys = normalizeValidatorPubkeys;
Beacon.beaconContractDefinition = beaconContractDefinition;
Beacon.beaconContractId = beaconContractId;
Beacon.beaconRedeploySteps = beaconRedeploySteps;

Beacon.BEACON_EPOCH_SIGNING_KIND = 'BeaconEpoch';
Beacon.FEDERATION_WITNESS_TAG = Key.TAGS.FEDERATION_WITNESS;
Beacon.FEDERATION_SIGN_REQUEST = 'FederationSignRequest';
Beacon.FEDERATION_SIGN_RESPONSE = 'FederationSignResponse';
Beacon.PENDING_STORE_PATH = 'beacon/PENDING_EPOCH_ROUNDS';

/**
 * Deterministic epoch fields every federation validator can recompute from
 * local L1 tip + gossiped contract / sidechain digests.
 * Omits node-local wallet balance and wall-clock timestamps so independent
 * observers seal the same commitment.
 * @param {object} epochPayload
 * @returns {object}
 */
Beacon.canonicalEpochForFederation = function canonicalEpochForFederation (epochPayload) {
  const e = epochPayload && typeof epochPayload === 'object' ? epochPayload : {};
  const out = {
    clock: Number(e.clock) || 0,
    blockHash: e.blockHash != null ? String(e.blockHash) : null,
    height: Number(e.height) || 0
  };
  if (e.sidechain && typeof e.sidechain === 'object') {
    out.sidechain = {
      clock: Number(e.sidechain.clock) || 0,
      stateDigest: e.sidechain.stateDigest != null ? String(e.sidechain.stateDigest) : null
    };
  }
  if (e.contracts && typeof e.contracts === 'object') {
    out.contracts = {
      clock: Number(e.contracts.clock) || 0,
      stateDigest: e.contracts.stateDigest != null ? String(e.contracts.stateDigest) : null,
      kind: e.contracts.kind || 'TrackedApplicationContracts'
    };
    if (e.contracts.merkleRoot != null) {
      out.contracts.merkleRoot = String(e.contracts.merkleRoot);
    }
    if (Number.isFinite(e.contracts.acceptedCount)) {
      out.contracts.acceptedCount = Number(e.contracts.acceptedCount);
    }
  }
  return out;
};

/**
 * UTF-8 string that federation members sign for a beacon epoch.
 * @param {object} epochPayload
 * @returns {string}
 */
Beacon.signingStringForBeaconEpoch = function signingStringForBeaconEpoch (epochPayload) {
  const safe = jsonSafe(Beacon.canonicalEpochForFederation(epochPayload));
  return fabricCanonicalJson({
    version: 1,
    kind: Beacon.BEACON_EPOCH_SIGNING_KIND,
    epoch: safe
  });
};

/**
 * SHA-256 hex digest of {@link Beacon.signingStringForBeaconEpoch}.
 * @param {object} epochPayload
 * @returns {string}
 */
Beacon.epochCommitmentDigestHex = function epochCommitmentDigestHex (epochPayload) {
  const s = Beacon.signingStringForBeaconEpoch(epochPayload);
  return crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
};

/**
 * Verify a threshold witness over the same message buffer used when signing.
 * Missing `witness.scheme` is BIP340 Schnorr. `scheme: 'bls'` checks BLS12-381 bundles.
 * @param {Buffer} messageBuffer
 * @param {object} witness
 * @param {string[]} validatorPubkeys
 * @param {number} [threshold=1]
 * @param {string} [scheme] overrides `witness.scheme` when set
 * @param {string} [tag] Schnorr tag the witness signed under
 * @returns {boolean}
 */
Beacon.verifyFederationWitnessOnMessage = function verifyFederationWitnessOnMessage (messageBuffer, witness, validatorPubkeys, threshold = 1, scheme, tag = Beacon.FEDERATION_WITNESS_TAG) {
  const resolved = bls.normalizeSignatureScheme(
    scheme != null ? scheme : (witness && witness.scheme)
  );
  if (resolved === bls.SCHEME_BLS) {
    if (!Buffer.isBuffer(messageBuffer)) return false;
    return bls.verifyFederationBlsWitness(messageBuffer, witness, validatorPubkeys, threshold);
  }
  if (!witness || !witness.signatures || typeof witness.signatures !== 'object') return false;
  if (!Buffer.isBuffer(messageBuffer)) return false;
  const pubkeys = Federation.uniqueValidatorPubkeys(validatorPubkeys);
  const thr = Number(threshold);
  if (!Number.isInteger(thr) || thr < 1) return false;
  let valid = 0;
  for (const pubkey of pubkeys) {
    const sigHex = Federation.witnessSignatureFor(witness.signatures, pubkey);
    if (!sigHex || typeof sigHex !== 'string') continue;
    try {
      const k = new Key({ pubkey: '02' + Federation.validatorId(pubkey) });
      const sig = Buffer.from(sigHex, 'hex');
      if (k.verifySchnorr(messageBuffer, sig, tag)) valid++;
      if (valid >= thr) return true;
    } catch (_) {
      /* ignore */
    }
  }
  return false;
};

Beacon.messageBufferForPayload = function messageBufferForPayload (payload) {
  return Buffer.from(Beacon.signingStringForBeaconEpoch(payload), 'utf8');
};

Beacon.loadPendingDoc = function loadPendingDoc (fs) {
  if (!fs || typeof fs.readFile !== 'function') return { version: 1, rounds: {} };
  try {
    const raw = fs.readFile(Beacon.PENDING_STORE_PATH);
    if (!raw) return { version: 1, rounds: {} };
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object') return { version: 1, rounds: {} };
    const rounds = parsed.rounds && typeof parsed.rounds === 'object' ? parsed.rounds : {};
    return { version: 1, rounds };
  } catch (_) {
    return { version: 1, rounds: {} };
  }
};

/**
 * Persist pending rounds; no-op without a Filesystem.
 * @param {Object} fs Fabric Filesystem
 * @param {Object} doc `{ rounds }` keyed by commitment digest
 * @returns {Promise<void>}
 */
Beacon.persistPendingDoc = async function persistPendingDoc (fs, doc) {
  if (!fs || typeof fs.publish !== 'function') return;
  await fs.publish(Beacon.PENDING_STORE_PATH, JSON.stringify({
    version: 1,
    rounds: doc.rounds || {}
  }, null, 2));
};

/**
 * Whether the round's witness meets its threshold.
 * @param {object} round
 * @returns {boolean}
 */
Beacon.roundMeetsThreshold = function roundMeetsThreshold (round) {
  if (!round || !round.validators || !round.validators.length) return false;
  return Beacon.verifyFederationWitnessOnMessage(
    Beacon.messageBufferForPayload(round.payload),
    round.witness,
    round.validators,
    round.threshold
  );
};

/**
 * Open a pending federation signing round for one epoch.
 * @param {object} epochPayload
 * @param {Object} [policy]
 * @param {Object|null} [initialWitness]
 * @returns {object}
 */
Beacon.createRound = function createRound (epochPayload, policy = {}, initialWitness = null) {
  const pol = policy && typeof policy === 'object' ? policy : {};
  const canonical = Beacon.canonicalEpochForFederation(epochPayload);
  const commitmentDigest = Beacon.epochCommitmentDigestHex(canonical);
  const validators = Federation.normalizeValidators(pol.validators || []);
  const threshold = Federation.resolveThreshold(pol.threshold, validators);
  const signatureScheme = bls.normalizeSignatureScheme(pol.signatureScheme);
  const round = {
    commitmentDigest,
    payload: canonical,
    validators,
    threshold,
    signatureScheme,
    witness: {
      version: 1,
      ...(signatureScheme === bls.SCHEME_BLS ? { scheme: bls.SCHEME_BLS } : {}),
      signatures: Object.assign({}, (initialWitness && initialWitness.signatures) || {})
    },
    status: 'collecting',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  if (Beacon.roundMeetsThreshold(round)) round.status = 'ready';
  return round;
};

/**
 * Add / replace one validator signature; verify before accepting.
 * @param {object} round
 * @param {string} pubkey
 * @param {string|object} signatureHex
 * @returns {{ ok: boolean, round: (object|undefined), error: (string|undefined), sealed: (boolean|undefined) }}
 */
Beacon.addSignature = function addSignature (round, pubkey, signatureHex) {
  if (!round || round.status === 'sealed' || round.status === 'ready') {
    return { ok: false, error: 'round not open' };
  }
  const pk = String(pubkey || '').trim();
  const scheme = bls.normalizeSignatureScheme(
    round.signatureScheme || (round.witness && round.witness.scheme)
  );
  let stored = null;
  if (scheme === bls.SCHEME_BLS) {
    if (signatureHex && typeof signatureHex === 'object') {
      stored = signatureHex;
    } else if (typeof signatureHex === 'string' && signatureHex.trim().startsWith('{')) {
      try {
        stored = JSON.parse(signatureHex);
      } catch (_) {
        stored = null;
      }
    }
    if (!pk || !stored || typeof stored !== 'object') {
      return { ok: false, error: 'pubkey and signature required' };
    }
  } else {
    const sig = String(signatureHex || '').trim();
    if (!pk || !sig) return { ok: false, error: 'pubkey and signature required' };
    stored = sig;
  }
  const member = Federation.findValidatorEntry(round.validators, pk);
  if (!member) {
    return { ok: false, error: 'pubkey not in federation validators' };
  }
  const msg = Beacon.messageBufferForPayload(round.payload);
  const probe = {
    version: 1,
    ...(scheme === bls.SCHEME_BLS ? { scheme: bls.SCHEME_BLS } : {}),
    signatures: { [member]: stored }
  };
  if (!Beacon.verifyFederationWitnessOnMessage(msg, probe, [member], 1)) {
    return {
      ok: false,
      error: scheme === bls.SCHEME_BLS ? 'invalid BLS signature' : 'invalid Schnorr signature'
    };
  }
  if (scheme === bls.SCHEME_BLS) round.witness.scheme = bls.SCHEME_BLS;
  for (const k of Object.keys(round.witness.signatures)) {
    if (k !== member && Federation.validatorId(k) === Federation.validatorId(member)) {
      delete round.witness.signatures[k];
    }
  }
  round.witness.signatures[member] = stored;
  round.updatedAt = new Date().toISOString();
  const sealed = Beacon.roundMeetsThreshold(round);
  if (sealed) round.status = 'ready';
  return { ok: true, round, sealed };
};

Beacon.encodeSignRequest = function encodeSignRequest (round) {
  return {
    type: Beacon.FEDERATION_SIGN_REQUEST,
    version: 1,
    commitmentDigest: round.commitmentDigest,
    epoch: round.payload,
    validators: round.validators.slice(),
    threshold: round.threshold,
    signatureScheme: bls.normalizeSignatureScheme(round.signatureScheme),
    createdAt: round.createdAt
  };
};

Beacon.encodeSignResponse = function encodeSignResponse (commitmentDigest, pubkey, signatureHex) {
  const signature = signatureHex && typeof signatureHex === 'object'
    ? JSON.stringify(signatureHex)
    : String(signatureHex);
  return {
    type: Beacon.FEDERATION_SIGN_RESPONSE,
    version: 1,
    commitmentDigest: String(commitmentDigest),
    pubkey: String(pubkey),
    signature
  };
};

Beacon.parseSignResponse = function parseSignResponse (body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body required' };
  if (body.type && body.type !== Beacon.FEDERATION_SIGN_RESPONSE) {
    return { ok: false, error: 'not a FederationSignResponse' };
  }
  const commitmentDigest = body.commitmentDigest != null ? String(body.commitmentDigest) : '';
  const pubkey = body.pubkey != null ? String(body.pubkey) : '';
  const signature = body.signature != null ? String(body.signature) : '';
  if (!commitmentDigest || !pubkey || !signature) {
    return { ok: false, error: 'commitmentDigest, pubkey, signature required' };
  }
  return { ok: true, commitmentDigest, pubkey, signature };
};

module.exports = Beacon;

const beacon_musig = (function () {
/**
 * MuSig2 aggregate epoch witness — **explicit stub**, not a production seal.
 *
 * Do not treat this module as a finished MuSig2 path. Production Beacon
 * Federation accumulates **independent BIP340 Schnorr signatures** per
 * validator (`Beacon.addSignature`) until `threshold` is met
 * (threshold multi-sig). A future MuSig2 single-sig aggregate would replace
 * `tryAggregateEpochWitness` and flip `supported` — until then both exports
 * advertise incompleteness so agents do not invent callers around a no-op.
 *
 * @fileoverview Stub only — MuSig2 beacon epoch aggregation is NOT enabled.
 * @see types/beacon.js
 * @see docs/SIGNATURE_PROOF_MODEL.md
 */

/**
 * @returns {{ supported: false, mode: string, message: string, incomplete: true }}
 */
function musig2EpochAggregateStatus () {
  return {
    supported: false,
    incomplete: true,
    mode: 'threshold-schnorr-accumulate',
    message: 'MuSig2 epoch aggregate not enabled; use Beacon.addSignature k-of-n BIP340 accumulation'
  };
}

/**
 * Always returns null. Callers must use {@link Beacon.addSignature}.
 * @param {object} [_round]
 * @returns {null}
 */
function tryAggregateEpochWitness (_round) {
  return null;
}
  return {
    musig2EpochAggregateStatus,
    tryAggregateEpochWitness
  };
})();
Beacon.musig2EpochAggregateStatus = beacon_musig.musig2EpochAggregateStatus;
Beacon.tryAggregateEpochWitness = beacon_musig.tryAggregateEpochWitness;

const beaconNetworkGuard = (function () {

/**
 * Bind Beacon / Hub L1-tied stores to a Bitcoin network name.
 *
 * Prevents silently sealing regtest tip hashes (or spending addresses) after
 * FABRIC_BITCOIN_NETWORK flips to signet/mainnet without clearing stores.
 *
 * @module functions/beaconNetworkGuard
 */

const BEACON_NETWORK_PATH = 'beacon/NETWORK';
const BEACON_CHAIN_PATH = 'beacon/CHAIN';
const PENDING_EPOCH_ROUNDS_PATH = 'beacon/PENDING_EPOCH_ROUNDS';
const {
  SIDECHAIN_STATE_PATH,
  SIDECHAIN_SNAPSHOTS_PATH,
  SIDECHAIN_JOURNAL_PATH
} = require('./chain').sidechain;

const KNOWN_NETWORKS = Object.freeze([
  'regtest',
  'signet',
  'testnet',
  'mainnet'
]);

/**
 * Normalize Bitcoin network labels used by Hub / Core.
 * @param {*} name
 * @returns {string|null}
 */
function normalizeBitcoinNetwork (name) {
  const raw = String(name || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'bitcoin') return 'mainnet';
  if (raw === 'testnet3') return 'testnet';
  return raw;
}

function isKnownBitcoinNetwork (name) {
  const n = normalizeBitcoinNetwork(name);
  return !!(n && KNOWN_NETWORKS.includes(n));
}

/**
 * @param {object|null} fs Filesystem-like { readFile }
 * @returns {{ network: string, boundAt: string, schemaVersion: number }|null}
 */
function readNetworkBinding (fs) {
  if (!fs || typeof fs.readFile !== 'function') return null;
  try {
    const raw = fs.readFile(BEACON_NETWORK_PATH);
    if (raw == null) return null;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    const network = normalizeBitcoinNetwork(parsed.network);
    if (!network) return null;
    return {
      network,
      boundAt: parsed.boundAt ? String(parsed.boundAt) : null,
      schemaVersion: Number(parsed.schemaVersion) || 1
    };
  } catch (_) {
    return null;
  }
}

/**
 * @param {object} fs { publish? | writeFile }
 * @param {string} network
 * @returns {object} binding written
 */
async function writeNetworkBinding (fs, network) {
  const net = normalizeBitcoinNetwork(network);
  if (!net) throw new Error('bitcoin network required to bind Beacon stores');
  if (!isKnownBitcoinNetwork(net)) {
    throw new Error(`unknown bitcoin network "${network}" (expected one of ${KNOWN_NETWORKS.join(', ')})`);
  }
  if (!fs) throw new Error('filesystem required');
  const binding = {
    schemaVersion: 1,
    network: net,
    boundAt: new Date().toISOString()
  };
  const payload = JSON.stringify(binding, null, 2);
  if (typeof fs.publish === 'function') {
    await fs.publish(BEACON_NETWORK_PATH, payload);
  } else if (typeof fs.writeFile === 'function') {
    fs.writeFile(BEACON_NETWORK_PATH, payload);
  } else {
    throw new Error('filesystem publish/writeFile required');
  }
  return binding;
}

/**
 * True when path has non-empty content (Beacon/sidechain already used).
 * @param {object|null} fs
 * @param {string} path
 * @returns {boolean}
 */
function _pathHasContent (fs, path) {
  if (!fs || typeof fs.readFile !== 'function') return false;
  try {
    const raw = fs.readFile(path);
    if (raw == null) return false;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (!String(text).trim()) return false;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.messages) && parsed.messages.length === 0) return false;
        if (parsed.content && Object.keys(parsed.content).length === 0 && !(parsed.clock > 0)) {
          // Initialized empty sidechain with clock 0 is unused — do not require reset.
          return false;
        }
      }
    } catch (_) { /* non-json still counts as content */ }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * @param {object|null} fs
 * @returns {boolean}
 */
function hasBeaconOrSidechainData (fs) {
  return _pathHasContent(fs, BEACON_CHAIN_PATH)
    || _pathHasContent(fs, PENDING_EPOCH_ROUNDS_PATH)
    || _pathHasContent(fs, SIDECHAIN_SNAPSHOTS_PATH)
    || _pathHasContent(fs, SIDECHAIN_JOURNAL_PATH)
    || _pathHasContent(fs, SIDECHAIN_STATE_PATH);
}

/**
 * Assert live Bitcoin network matches bound Beacon stores.
 *
 * @param {object|null} fs
 * @param {string} liveNetwork
 * @param {Object} [opts]
 * @param {boolean} [opts.allowReset]
 * @param {boolean} [opts.envAllowReset]
 * @returns {Object}
 */
function assertBeaconNetworkCompatible (fs, liveNetwork, opts = {}) {
  const live = normalizeBitcoinNetwork(liveNetwork);
  if (!live || !isKnownBitcoinNetwork(live)) {
    return {
      ok: false,
      code: 'NETWORK_UNKNOWN',
      message: 'Bitcoin network unavailable or unknown; cannot start Beacon safely',
      stored: null,
      live: live || null
    };
  }

  const binding = readNetworkBinding(fs);
  void opts;

  if (!binding) {
    // First run or pre-guard stores: if data exists without binding, require
    // explicit bind-as-live OR reset (operator must acknowledge network).
    if (hasBeaconOrSidechainData(fs)) {
      return {
        ok: false,
        code: 'NETWORK_UNBOUND',
        message: 'Beacon/sidechain stores exist without beacon/NETWORK binding. '
          + 'Set FABRIC_BEACON_RESET_NETWORK=1 to clear L1-tied stores and rebind, '
          + 'or migrate with an explicit bind after verifying the chain tip.',
        stored: null,
        live,
        needsBind: true,
        canReset: true
      };
    }
    return { ok: true, code: 'NETWORK_FRESH', stored: null, live, needsBind: true };
  }

  if (binding.network === live) {
    return { ok: true, code: 'NETWORK_OK', stored: binding.network, live };
  }

  return {
    ok: false,
    code: 'NETWORK_MISMATCH',
    message: `Beacon stores bound to bitcoin network "${binding.network}" but Hub is on "${live}". `
      + 'Clear L1-tied stores (FABRIC_BEACON_RESET_NETWORK=1) before promoting regtest → signet/mainnet.',
    stored: binding.network,
    live,
    canReset: true
  };
}

/**
 * Clear L1-tied Beacon + Hub sidechain tip artifacts (not application documents).
 * @param {object} fs { publish? | writeFile, unlink? | delete? }
 * @param {Object} [opts]
 * @param {boolean} [opts.includeSidechainState]
 * @returns {{ cleared: string[] }}
 */
async function resetBeaconNetworkStores (fs, opts = {}) {
  if (!fs) throw new Error('filesystem required');
  const paths = [
    BEACON_CHAIN_PATH,
    PENDING_EPOCH_ROUNDS_PATH,
    SIDECHAIN_SNAPSHOTS_PATH,
    SIDECHAIN_JOURNAL_PATH
  ];
  if (opts.includeSidechainState !== false) {
    paths.push(SIDECHAIN_STATE_PATH);
  }

  const cleared = [];
  const emptyJson = '{}';

  async function clearPath (path) {
    if (typeof fs.unlink === 'function') {
      try {
        fs.unlink(path);
        cleared.push(path);
        return;
      } catch (_) { /* fall through */ }
    }
    if (typeof fs.delete === 'function') {
      try {
        fs.delete(path);
        cleared.push(path);
        return;
      } catch (_) { /* fall through */ }
    }
    if (typeof fs.publish === 'function') {
      await fs.publish(path, JSON.stringify(path === BEACON_CHAIN_PATH ? { messages: [], merkle: null } : {}, null, 2));
      cleared.push(path);
      return;
    }
    if (typeof fs.writeFile === 'function') {
      const body = path === BEACON_CHAIN_PATH
        ? JSON.stringify({ messages: [], merkle: null })
        : emptyJson;
      fs.writeFile(path, body);
      cleared.push(path);
    }
  }

  for (const path of paths) {
    await clearPath(path);
  }
  return { cleared };
}

/**
 * Run guard for Hub startBeacon: reset if allowed, else fail closed.
 *
 * @param {object|null} fs
 * @param {string} liveNetwork
 * @param {Object} [opts]
 * @param {boolean} [opts.allowReset]
 * @returns {Promise<Object>}
 */
async function ensureBeaconNetworkBinding (fs, liveNetwork, opts = {}) {
  const allowReset = opts.allowReset === true
    || process.env.FABRIC_BEACON_RESET_NETWORK === '1'
    || process.env.FABRIC_BEACON_RESET_NETWORK === 'true';

  let check = assertBeaconNetworkCompatible(fs, liveNetwork, { allowReset });

  if (check.ok && check.needsBind) {
    const binding = await writeNetworkBinding(fs, liveNetwork);
    return { ok: true, binding, check };
  }

  if (check.ok) {
    return { ok: true, binding: readNetworkBinding(fs), check };
  }

  if ((check.code === 'NETWORK_MISMATCH' || check.code === 'NETWORK_UNBOUND') && allowReset) {
    const reset = await resetBeaconNetworkStores(fs, {
      includeSidechainState: opts.includeSidechainState !== false
    });
    const binding = await writeNetworkBinding(fs, liveNetwork);
    check = assertBeaconNetworkCompatible(fs, liveNetwork, { allowReset: false });
    return { ok: true, binding, check, reset };
  }

  return {
    ok: false,
    check,
    error: check.message || 'Beacon network guard failed'
  };
}

return {
  BEACON_NETWORK_PATH,
  BEACON_CHAIN_PATH,
  PENDING_EPOCH_ROUNDS_PATH,
  normalizeBitcoinNetwork,
  isKnownBitcoinNetwork,
  readNetworkBinding,
  writeNetworkBinding,
  hasBeaconOrSidechainData,
  assertBeaconNetworkCompatible,
  resetBeaconNetworkStores,
  ensureBeaconNetworkBinding
};

})();
Beacon.networkGuard = beaconNetworkGuard;
