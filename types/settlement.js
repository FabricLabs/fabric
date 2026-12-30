'use strict';

/**
 * @fileoverview <strong>Settlement</strong>: one hashlocked exchange between an L1 giver and an
 * L2 giver. The L1 giver owns the preimage, funds a P2TR escrow ({@link Htlc}, with the
 * cooperative leaf) and is paid by a Lightning invoice. The L2 giver pays the invoice and claims
 * the escrow with the preimage it learns.
 *
 * Phases: `new → proposed → accepted → prepaid? → l1Funded → (l2Paying →) l2Paid → l1Claimed`,
 * or `refunded`, `closed` (cooperative close) or `aborted`. The L2 giver enters `l2Paying` before
 * it hands the invoice to its Lightning node, and `coopSigned` when it signs a cooperative refund:
 * from `coopSigned` it can never pay the invoice, and from `l2Paying` it never signs a refund.
 *
 * Persistence: every on-chain or Lightning step updates the settlement's local {@link Contract}
 * (its state holds the settlement view and an event list, and it commits) and writes one record
 * to a Fabric {@link Store} under `/contracts/<contractId>`. {@link Settlement.load} reads it
 * back. A step that is about to do something that cannot be undone (pay the invoice, release a
 * cooperative signature) saves first and stops if the save fails. A step that already did it
 * (a send or broadcast) keeps going and reports the failed save as an error event. The record
 * carries the preimage only when the Store encrypts values at rest (it has a `codec`); without
 * one, the L2 giver recovers the preimage from its Lightning node when it claims.
 *
 * {@link Settlement#observeSpend} records a confirmed spend of the escrow that this actor did not
 * broadcast, or whose local update was lost: the counterparty's claim, refund or cooperative
 * close, read from the tapscript leaf the spend used.
 *
 * Every spend (claim, refund, cooperative) is bound to the recorded funding outpoint
 * (`fundingTxid`, `fundingVout`), and a cooperative PSBT that spends any other outpoint is refused.
 *
 * A Settlement is a typed {@link Actor}: its state is the properties declared below, encoded as
 * typed bytes (see {@link Layout}). Private keys are never properties. Keys are
 * passed to {@link Settlement#claim}, {@link Settlement#refund} and the cooperative methods for
 * that call only; the type stores the derivation index of its own key. The preimage is a secret
 * property: it stays out of ids, views and logs and is written only by a sealed store.
 *
 * Chain and Lightning access go through adapters `{ bitcoin, lightning }` (see
 * {@link Swap.bitcoinAdapter} and {@link Swap.lightningAdapter}), so the machine runs without
 * daemons in tests.
 */

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const Actor = require('./actor');
const Htlc = require('./htlc');
const ecc = require('./ecc');
const Swap = require('./swap');
const Contract = require('./contract');
const Hash256 = require('./hash256');

bitcoin.initEccLib(ecc);

// Appended values only: an enum is encoded as its index.
const PHASES = Object.freeze(['new', 'proposed', 'accepted', 'prepaid', 'l1Funded', 'l2Paid', 'l1Claimed', 'refunded', 'closed', 'aborted', 'coopSigned', 'l2Paying']);
const ROLES = Object.freeze(['l1Giver', 'l2Giver']);
const NETWORKS = Object.freeze(['regtest', 'signet', 'testnet', 'mainnet']);
const TRANSITIONS = Object.freeze({
  new: ['proposed', 'accepted', 'aborted'],
  proposed: ['accepted', 'aborted'],
  accepted: ['prepaid', 'l1Funded', 'aborted'],
  prepaid: ['l1Funded', 'aborted'],
  l1Funded: ['l2Paying', 'l2Paid', 'l1Claimed', 'refunded', 'closed', 'coopSigned'],
  // Back to l1Funded only when the Lightning node reports the payment failed or never started.
  l2Paying: ['l2Paid', 'l1Funded', 'l1Claimed', 'refunded'],
  // A confirmed refund can still follow a payment when the claim missed the refund lock.
  l2Paid: ['l1Claimed', 'refunded'],
  l1Claimed: [],
  refunded: [],
  closed: [],
  aborted: [],
  coopSigned: ['closed', 'refunded']
});
// Phases from which a confirmed spend of the escrow can still be recorded.
const OBSERVABLE = Object.freeze(['l1Funded', 'l2Paying', 'l2Paid', 'coopSigned']);
const CONTRACT_TAG = 'Fabric/Settlement/v1/Contract';

const ZERO32 = Buffer.alloc(32);

function fail (message) {
  throw new Error(`settlement: ${message}`);
}

function sha256 (buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function xOnlyOf (priv32) {
  return Buffer.from(ecc.pointFromScalar(priv32, true)).subarray(1);
}

/**
 * A u64 property as a JavaScript number, refused past `Number.MAX_SAFE_INTEGER` (adapters and
 * JSON-RPC cannot carry a bigint).
 * @private
 */
function safeNumber (value, label) {
  if (typeof value === 'bigint' && value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${label} is too large`);
  return Number(value);
}

/**
 * Txid of a PSBT's unsigned transaction. A segwit txid leaves out the witness, so this is the
 * id the finished transaction will have.
 * @private
 */
function unsignedTxid (psbt) {
  return bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()).getId();
}

function compressed (xOnly) {
  return Buffer.concat([Buffer.from([2]), xOnly]);
}

class Settlement extends Actor {
  /**
   * @param {Object} [settings] Declared property values, plus:
   * @param {Store} [settings.store] Fabric Store the settlement and its contract persist to.
   * @param {Contract} [settings.contract] Local contract to update (one is made when absent).
   */
  constructor (settings = {}) {
    super(settings);
    Object.defineProperty(this, 'store', { value: (settings && settings.store) || null, writable: true, enumerable: false });
    Object.defineProperty(this, 'contract', { value: (settings && settings.contract) || null, writable: true, enumerable: false });
  }

  static get properties () {
    return {
      phase: { type: 'enum', values: PHASES, default: 'new' },
      role: { type: 'enum', values: ROLES },
      network: { type: 'enum', values: NETWORKS, default: 'regtest' },
      l1Key: { type: 'bytes32' },
      l2Key: { type: 'bytes32' },
      keyIndex: { type: 'u32' },
      paymentHash: { type: 'bytes32' },
      refundLockHeight: { type: 'u32' },
      l1Sats: { type: 'u64' },
      l2Msat: { type: 'u64' },
      invoice: { type: 'string', max: 2048 },
      prepayInvoice: { type: 'string', max: 2048 },
      fundingTxid: { type: 'bytes32' },
      fundingVout: { type: 'u32' },
      spendTxid: { type: 'bytes32' },
      createdAt: { type: 'u64' },
      preimage: { type: 'bytes32', secret: true },
      // Unsigned txid of the one cooperative close this actor asked for (L1) or signed (L2).
      // A taproot txid leaves out the witness, so it is also the broadcast txid, and it fixes
      // the input, the destination and the amount.
      coopTxid: { type: 'bytes32' }
    };
  }

  static get PHASES () { return PHASES; }
  static get TRANSITIONS () { return TRANSITIONS; }

  /**
   * {@link Swap.quote} in the typed values a Settlement holds: the amounts for filling
   * `amountSats` of L1, with the maker's fee reaching the maker.
   * @param {Object} opts
   * @param {string} opts.side `ask` or `bid`.
   * @param {number} opts.premiumPpm
   * @param {bigint} [opts.feeSats]
   * @param {bigint} opts.amountSats
   * @returns {Object} `{ l1Sats, l2Msat }` as bigint.
   */
  static quote (opts = {}) {
    const q = Swap.quote(Object.assign({}, opts, {
      amountSats: Number(opts.amountSats),
      feeSats: Number(opts.feeSats || 0)
    }));
    return { l1Sats: BigInt(q.l1Sats), l2Msat: BigInt(q.l2Msat) };
  }

  /** @returns {string} */
  get phase () { return this.property('phase'); }

  /**
   * Stable id of this settlement's contract: a tagged hash of the escrow output script, so it is
   * fixed by the keys, payment hash and refund lock, and does not change with the phase.
   * @returns {string} 64 hex characters.
   */
  get contractId () {
    return Hash256.tagged(CONTRACT_TAG, this.htlc.output).toString('hex');
  }

  /**
   * Store key of a settlement's record.
   * @param {string} contractId
   * @returns {string}
   */
  static storePath (contractId) {
    const id = String(contractId || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(id)) fail('contractId must be 64 hex characters');
    return `/contracts/${id}`;
  }

  /**
   * Read a settlement saved by its steps, with its local contract.
   * @param {Store} store
   * @param {string} contractId
   * @returns {Promise<(Settlement|null)>} `null` when nothing is stored under that id.
   */
  static async load (store, contractId) {
    const record = await store.get(Settlement.storePath(contractId));
    if (!record || record.type !== 'Settlement' || typeof record.bytes !== 'string') return null;
    const settlement = this.from(Buffer.from(record.bytes, 'hex'), { secrets: record.sealed === true });
    if (settlement.contractId !== String(contractId).toLowerCase()) fail('stored settlement does not match its contract id');
    settlement.store = store;
    settlement.contract = new Contract({
      name: 'Settlement',
      network: settlement.property('network'),
      contractId: settlement.contractId,
      state: record.contract && typeof record.contract === 'object' ? record.contract : {}
    });
    return settlement;
  }

  /**
   * Whether a Store can acknowledge a save that guards an irreversible step: a Fabric
   * {@link Store} that is open and `strict` (a failed write rejects), or one that is not
   * persistent at all (nothing on disk to lose). A closed Store is not durable. Any other
   * `{ get, set }` store, with or without a `settings` object, is taken at its word: its `set`
   * must reject when a write fails. A Fabric Store is told apart by a `db` handle or a
   * `strict` / `persistent` setting.
   * @param {Object} store
   * @returns {boolean}
   */
  static isDurableStore (store) {
    if (!store) return false;
    const settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
    const fabricStore = 'db' in store || 'strict' in settings || 'persistent' in settings;
    if (!fabricStore) return true;
    if (settings.persistent === false) return true;
    if (settings.strict !== true || !store.db) return false;
    const status = store.db.status || store.db._status;
    return status === 'open' || status === 'opening';
  }

  /**
   * The local contract, made on first use.
   * @private
   */
  _contract () {
    if (!this.contract) {
      this.contract = new Contract({
        name: 'Settlement',
        network: this.property('network'),
        contractId: this.contractId,
        state: { type: 'Settlement', contractId: this.contractId, events: [] }
      });
    }
    return this.contract;
  }

  /**
   * Record one step on the local contract and persist both to the Store.
   * @private
   * @param {string} type Event name (`fundingSent`, `funded`, `paymentStarted`, …).
   * @param {Object} [details] JSON-safe event fields (txids as hex).
   * @param {Object} [opts]
   * @param {boolean} [opts.required] Throw when the save fails (before an irreversible step).
   * @returns {Promise<Settlement>}
   */
  async _save (type, details = {}, opts = {}) {
    const contract = this._contract();
    const content = contract._state.content;
    content.type = 'Settlement';
    content.contractId = this.contractId;
    content.settlement = this.toObject();
    if (!Array.isArray(content.events)) content.events = [];
    const event = Object.assign({ type, phase: this.phase, at: Date.now() }, details);
    content.events.push(event);
    contract.commit();
    if (!this.store) return this;
    const sealed = !!this.store.codec;
    // A non-strict Store resolves a failed disk write as if it had succeeded; only a strict,
    // open Store (or one with no disk at all) can vouch for a save that guards an irreversible step.
    if (opts.required && !Settlement.isDurableStore(this.store)) {
      this._dropEvent(event);
      fail(`could not save ${type} for ${this.contractId}: the Store must be strict and open (or not persistent)`);
    }
    try {
      await this.store.set(Settlement.storePath(this.contractId), {
        type: 'Settlement',
        contractId: this.contractId,
        role: this.property('role'),
        sealed,
        bytes: this.toBuffer({ secrets: sealed }).toString('hex'),
        contract: structuredClone(content)
      });
    } catch (error) {
      const message = `settlement: could not save ${type} for ${this.contractId}: ${error && error.message ? error.message : error}`;
      if (opts.required) {
        this._dropEvent(event);
        throw new Error(message);
      }
      this.emit(this.listenerCount('error') ? 'error' : 'warning', message);
    }
    return this;
  }

  /**
   * Take back an event whose required save failed: the step it announces does not happen.
   * @private
   * @param {Object} event
   */
  _dropEvent (event) {
    const content = this.contract._state.content;
    content.events = content.events.filter((e) => e !== event);
    this.contract.commit();
  }

  /** @returns {Htlc} The cooperative escrow for the current keys, hash and lock. */
  get htlc () {
    if (this.property('paymentHash').equals(ZERO32)) fail('the payment hash is not set');
    if (this.property('refundLockHeight') < 1) fail('the refund lock is not set');
    return new Htlc({
      network: this.property('network'),
      claimPubkey: compressed(this.property('l2Key')),
      refundPubkey: compressed(this.property('l1Key')),
      paymentHash: this.property('paymentHash'),
      refundLocktime: this.property('refundLockHeight'),
      minimumFundingSats: safeNumber(this.property('l1Sats'), 'l1Sats'),
      cooperative: true
    });
  }

  /**
   * Move to a phase the table allows, optionally setting properties in the same step.
   * @param {string} to
   * @param {Object} [patch]
   * @returns {Settlement}
   */
  advance (to, patch = {}) {
    const from = this.phase;
    if (!(TRANSITIONS[from] || []).includes(to)) fail(`cannot go from ${from} to ${to}`);
    for (const [name, value] of Object.entries(patch)) this.assign(name, value);
    return this.assign('phase', to);
  }

  /** @private */
  _refuseOnceFunding () {
    if (this._funding || this._fundingUnresolved() || !this.property('fundingTxid').equals(ZERO32)) {
      fail('funding has started; the escrow terms are fixed');
    }
  }

  /**
   * Whether a funding send was started and its outcome is not known: no txid came back, and the
   * adapter did not say the send failed before it happened. Read from this process, or after a
   * restart from the saved contract events.
   * @private
   * @returns {boolean}
   */
  _fundingUnresolved () {
    if (!this.property('fundingTxid').equals(ZERO32)) return false;
    if (this._fundingAttempt) return true;
    const events = (this.contract && this.contract._state.content && this.contract._state.content.events) || [];
    for (let i = events.length - 1; i >= 0; i--) {
      const type = events[i] && events[i].type;
      if (type === 'fundingAttempt') return true;
      if (type === 'fundingNotSent' || type === 'fundingSent' || type === 'funded') return false;
    }
    return false;
  }

  _need (role, phases) {
    if (this.property('role') !== role) fail(`only the ${role} can do this`);
    if (!phases.includes(this.phase)) fail(`not allowed in phase ${this.phase}`);
  }

  _keyFor (priv32, label) {
    const priv = Buffer.isBuffer(priv32) ? priv32 : Buffer.from(String(priv32 || ''), 'hex');
    if (priv.length !== 32) fail(`${label} must be a 32-byte private key`);
    const mine = this.property('role') === 'l1Giver' ? this.property('l1Key') : this.property('l2Key');
    if (!xOnlyOf(priv).equals(mine)) fail(`${label} does not match this settlement's key`);
    return priv;
  }

  /**
   * L1 giver: make the invoice and keep the preimage.
   * @param {{ lightning: Object }} adapters
   * @param {Object} [opts]
   * @param {string} [opts.label]
   * @param {string} [opts.description]
   * @param {number} [opts.expirySeconds]
   * @returns {Promise<Settlement>}
   */
  async createInvoice (adapters, opts = {}) {
    this._need('l1Giver', ['new', 'proposed', 'accepted']);
    // The payment hash fixes the escrow address: it cannot change once funding has started.
    this._refuseOnceFunding();
    if (this._invoicing) fail('an invoice request is already under way');
    this._invoicing = true;
    let made;
    const preimage = crypto.randomBytes(32);
    try {
      made = await adapters.lightning.createInvoice({
        amountMsat: safeNumber(this.property('l2Msat'), 'l2Msat'),
        label: opts.label || `settlement-${Date.now()}`,
        description: opts.description || 'swap',
        preimageHex: preimage.toString('hex'),
        expirySeconds: opts.expirySeconds
      });
    } finally {
      this._invoicing = false;
    }
    this._need('l1Giver', ['new', 'proposed', 'accepted']);
    this._refuseOnceFunding();
    this.assign('preimage', preimage);
    this.assign('paymentHash', sha256(preimage));
    this.assign('invoice', made.bolt11);
    return this;
  }

  /**
   * L1 giver: fund the escrow. With a Store, the attempt is saved before the send, and a failed
   * save refuses the send.
   *
   * A send whose outcome is unknown (the adapter threw without `error.notSent`, or the process
   * stopped before a txid came back) is never repeated blindly. The next call asks
   * `bitcoin.findFunding(address, amountSats)` (resolves `{ txid, txHex? }` for a wallet send to
   * the escrow, or `null` when the wallet has none) and resumes from a send it finds. With no
   * `findFunding`, pass `opts.notSent: true` once the wallet shows the first send never happened.
   * @param {{ bitcoin: Object }} adapters
   * @param {Object} [opts]
   * @param {boolean} [opts.notSent] the operator checked: the earlier send did not happen
   * @returns {Promise<Settlement>}
   */
  async fund (adapters, opts = {}) {
    this._need('l1Giver', ['accepted', 'prepaid']);
    // Reserved before the first await: a second call or an abort cannot overlap a send.
    if (this._funding) fail('funding is already under way');
    if (this._invoicing) fail('an invoice request is under way');
    this._funding = true;
    try {
      const escrow = this.htlc;
      const sats = safeNumber(this.property('l1Sats'), 'l1Sats');
      let txid = this.property('fundingTxid');
      let txHex = null;
      if (txid.equals(ZERO32) && this._fundingUnresolved()) {
        const finder = adapters.bitcoin && typeof adapters.bitcoin.findFunding === 'function'
          ? adapters.bitcoin.findFunding.bind(adapters.bitcoin)
          : null;
        const found = finder ? await finder(escrow.address, sats) : undefined;
        const foundTxid = String((found && found.txid) || '');
        if (/^[0-9a-f]{64}$/i.test(foundTxid)) {
          txid = Buffer.from(foundTxid, 'hex');
          this.assign('fundingTxid', txid);
          this._fundingAttempt = false;
          await this._save('fundingSent', { txid: foundTxid.toLowerCase(), recovered: true });
          txHex = (found && found.txHex) || null;
        } else if (found === null || opts.notSent === true) {
          this._fundingAttempt = false;
          await this._save('fundingNotSent', { checkedBy: found === null ? 'findFunding' : 'operator' });
        } else {
          fail('an earlier funding send has an unknown outcome; check the wallet and pass { notSent: true } only if it never happened');
        }
      }
      if (txid.equals(ZERO32)) {
        // Marked before the send: a lost answer must not lead to a second send.
        this._fundingAttempt = true;
        try {
          await this._save('fundingAttempt', { address: escrow.address, sats }, { required: true });
        } catch (error) {
          // Nothing was sent: without this record a restart could send twice.
          this._fundingAttempt = false;
          throw error;
        }
        let sent;
        try {
          sent = await adapters.bitcoin.fundAddress(escrow.address, sats);
        } catch (error) {
          if (error && error.notSent === true) {
            this._fundingAttempt = false;
            await this._save('fundingNotSent', { checkedBy: 'adapter' });
          }
          throw error;
        }
        const sentTxid = String((sent && sent.txid) || '');
        if (!/^[0-9a-f]{64}$/i.test(sentTxid)) fail('funding returned no transaction id');
        txid = Buffer.from(sentTxid, 'hex');
        // Keep the receipt before any lookup: a retry resumes here and never sends again.
        this.assign('fundingTxid', txid);
        this._fundingAttempt = false;
        await this._save('fundingSent', { txid: sentTxid.toLowerCase() });
        txHex = sent.txHex || null;
      }
      if (!txHex) {
        const looked = await adapters.bitcoin.getTransaction(txid.toString('hex'));
        txHex = looked && looked.txHex;
      }
      if (!txHex) fail('funding transaction not found; call fund again to resume the lookup');
      const tx = bitcoin.Transaction.fromHex(txHex);
      if (tx.getId() !== txid.toString('hex')) fail('funding transaction does not match its id');
      const vout = escrow.findVout(tx);
      if (vout < 0 || tx.outs[vout].value < this.property('l1Sats')) fail('funding transaction does not pay the escrow');
      this.advance('l1Funded', { fundingVout: vout });
      return await this._save('funded', { txid: txid.toString('hex'), vout });
    } finally {
      this._funding = false;
    }
  }

  /**
   * L2 giver: record the funding the L1 giver announced (a `SwapFunded` body). {@link Settlement#pay}
   * checks it against the chain before any payment.
   * @param {{ txid: Buffer, vout: number }} funding
   * @returns {Promise<Settlement>}
   */
  async recordFunding (funding) {
    this._need('l2Giver', ['accepted', 'prepaid']);
    // The escrow terms must be known before the funding is recorded against them.
    if (!this.htlc) fail('the escrow is not known');
    this.advance('l1Funded', { fundingTxid: funding.txid, fundingVout: funding.vout });
    return this._save('fundingRecorded', { txid: Buffer.from(funding.txid).toString('hex'), vout: funding.vout });
  }

  /**
   * L2 giver: check the funded escrow and the invoice, pay, and keep the preimage that comes back.
   * @param {{ bitcoin: Object, lightning: Object }} adapters
   * @param {Object} [opts]
   * @param {string} [opts.nodeId] Expected payee node id (hex).
   * @param {number} [opts.minConfirmations]
   * @param {number} [opts.minClaimBlocks]
   * @param {number} [opts.secondsPerBlock]
   * @param {number} [opts.marginSeconds]
   * @param {number} [opts.nowSeconds]
   * @returns {Promise<Settlement>}
   */
  async pay (adapters, opts = {}) {
    this._need('l2Giver', ['l1Funded']);
    const escrow = this.htlc;
    const funding = await adapters.bitcoin.getTransaction(this.property('fundingTxid').toString('hex'));
    if (!funding || !funding.txHex) fail('funding transaction not found');
    const minConfirmations = opts.minConfirmations != null ? opts.minConfirmations : Swap.DEFAULT_MIN_CONFIRMATIONS;
    if ((funding.confirmations || 0) < minConfirmations) fail('funding transaction is not confirmed enough');
    const tx = bitcoin.Transaction.fromHex(funding.txHex);
    const out = tx.outs[this.property('fundingVout')];
    if (!out || !Buffer.from(out.script).equals(escrow.output) || out.value < this.property('l1Sats')) {
      fail('funding output does not match the escrow');
    }
    const tip = await adapters.bitcoin.getTipHeight();
    const decoded = await adapters.lightning.decodeInvoice(this.property('invoice'));
    const check = Swap.validateInvoice({
      decoded,
      paymentHash: this.property('paymentHash'),
      expectedMsat: this.property('l2Msat'),
      payee: opts.nodeId,
      refundLockHeight: this.property('refundLockHeight'),
      tipHeight: tip,
      nowSeconds: opts.nowSeconds,
      secondsPerBlock: opts.secondsPerBlock,
      marginSeconds: opts.marginSeconds,
      minClaimBlocks: opts.minClaimBlocks
    });
    if (!check.ok) fail(check.reason);
    // Checked again after the awaits above. `l2Paying` is entered synchronously, so a
    // cooperative refund cannot be signed from here on, and it is saved before the node pays:
    // after a restart, {@link Settlement#resumePayment} asks the node how the payment ended.
    this._need('l2Giver', ['l1Funded']);
    this.advance('l2Paying');
    // Held from before the save until the node answers: recovery must not reopen l1Funded while
    // this call can still send the payment. Each attempt has its own number, so a recovery
    // result for an earlier attempt is never applied to this one.
    this._paymentLive = true;
    this._paymentAttempt = (this._paymentAttempt || 0) + 1;
    let paid;
    try {
      await this._save('paymentStarted', {}, { required: true });
      if (this.phase !== 'l2Paying') fail(`the payment attempt was taken over (phase ${this.phase})`);
      // A block may have come during the save: check the claim margin again before paying.
      const minClaimBlocks = opts.minClaimBlocks != null ? Number(opts.minClaimBlocks) : Swap.DEFAULT_MIN_CLAIM_BLOCKS;
      const tipNow = Number(await adapters.bitcoin.getTipHeight());
      if (!Number.isFinite(tipNow) || this.property('refundLockHeight') - tipNow < minClaimBlocks) {
        if (this.phase === 'l2Paying') {
          this.advance('l1Funded');
          await this._save('paymentFailed', { status: 'none', reason: 'claim margin' });
        }
        fail('refund lock too close to claim safely');
      }
      if (this.phase !== 'l2Paying') fail(`the payment attempt was taken over (phase ${this.phase})`);
      try {
        paid = await adapters.lightning.pay(this.property('invoice'));
      } catch (error) {
        await this._save('paymentUncertain', { error: String(error && error.message ? error.message : error) });
        throw error;
      }
    } finally {
      this._paymentLive = false;
    }
    const hex = String((paid && (paid.paymentPreimage || paid.payment_preimage)) || '');
    if (!/^[0-9a-f]{64}$/i.test(hex)) fail('payment returned no preimage');
    const preimage = Buffer.from(hex, 'hex');
    if (!sha256(preimage).equals(this.property('paymentHash'))) fail('payment preimage does not match the payment hash');
    this.advance('l2Paid', { preimage });
    return this._save('paid');
  }

  /**
   * L2 giver: settle a payment left in `l2Paying` (after a restart or an error from the node) by
   * asking the Lightning node how it ended: complete moves to `l2Paid` with the preimage, failed
   * or never started moves back to `l1Funded`, and pending stays.
   * @param {{ lightning: Object }} adapters `lightning.paymentStatus(paymentHashHex)` resolves
   * `{ status: 'complete'|'pending'|'failed'|'none', preimage }`.
   * @returns {Promise<string>} The phase afterwards.
   */
  async resumePayment (adapters) {
    this._need('l2Giver', ['l2Paying']);
    if (this._paymentLive) fail('a payment call is still under way');
    // One recovery at a time, bound to the attempt it asked about.
    if (this._resuming) fail('a payment recovery is already under way');
    this._resuming = true;
    const attempt = this._paymentAttempt || 0;
    let result;
    try {
      result = await adapters.lightning.paymentStatus(this.property('paymentHash').toString('hex'));
    } finally {
      this._resuming = false;
    }
    // A newer attempt started (or this one moved on) while the node answered: the answer is stale.
    if (this._paymentLive || (this._paymentAttempt || 0) !== attempt || this.phase !== 'l2Paying') return this.phase;
    const status = result && result.status;
    if (status === 'complete') {
      const preimage = this._checkedPreimage(result.preimage);
      this.advance('l2Paid', { preimage });
      await this._save('paid', { resumed: true });
    } else if (status === 'failed' || status === 'none') {
      this.advance('l1Funded');
      await this._save('paymentFailed', { status });
    } else if (status !== 'pending') {
      fail('the Lightning node gave no payment status');
    }
    return this.phase;
  }

  /** @private */
  _checkedPreimage (value) {
    const hex = String(value || '');
    if (!/^[0-9a-f]{64}$/i.test(hex)) fail('the Lightning node returned no preimage');
    const preimage = Buffer.from(hex, 'hex');
    if (!sha256(preimage).equals(this.property('paymentHash'))) fail('payment preimage does not match the payment hash');
    return preimage;
  }

  /**
   * L1 giver: note that the invoice was paid.
   * @param {{ lightning: Object }} adapters
   * @returns {Promise<boolean>}
   */
  async checkPaid (adapters) {
    if (this.phase !== 'l1Funded') return this.phase === 'l2Paid' || this.phase === 'l1Claimed';
    const paid = await adapters.lightning.isInvoicePaid(this.property('paymentHash').toString('hex'));
    // Another call may have moved the phase while the node answered.
    if (paid && this.phase === 'l1Funded') {
      this.advance('l2Paid');
      await this._save('invoicePaid');
    }
    return paid;
  }

  /**
   * L2 giver: claim the escrow with the preimage and the claim key.
   * @param {{ bitcoin: Object }} adapters
   * @param {Object} opts
   * @param {Buffer} opts.privateKey
   * @param {string} [opts.destinationAddress]
   * @param {number} [opts.feeSats]
   * @returns {Promise<{ txid: string }>}
   */
  async claim (adapters, opts = {}) {
    this._need('l2Giver', ['l2Paid']);
    const priv = this._keyFor(opts.privateKey, 'privateKey');
    if (this.property('preimage').equals(ZERO32)) {
      // Loaded from a Store without at-rest encryption: the node that paid still has it.
      const result = await adapters.lightning.paymentStatus(this.property('paymentHash').toString('hex'));
      if (!result || result.status !== 'complete') fail('the preimage is not known and the node has no completed payment');
      this.assign('preimage', this._checkedPreimage(result.preimage));
    }
    const fundedTx = await this._fundedTxHex(adapters);
    const destinationAddress = opts.destinationAddress || await adapters.bitcoin.getNewAddress();
    const bundle = this.htlc.prepareClaim({ fundedTxHex: fundedTx, fundingVout: this.property('fundingVout'), preimage: this.property('preimage'), destinationAddress, feeSats: opts.feeSats });
    const { txHex, txid } = Htlc.signClaim(bundle, priv);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('l1Claimed', { spendTxid: Buffer.from(txid, 'hex') });
    await this._save('claimed', { txid });
    return { txid };
  }

  /**
   * L1 giver: take the funds back once the refund lock height is reached.
   * @param {{ bitcoin: Object }} adapters
   * @param {Object} opts
   * @param {Buffer} opts.privateKey
   * @param {string} [opts.destinationAddress]
   * @param {number} [opts.feeSats]
   * @returns {Promise<{ txid: string }>}
   */
  async refund (adapters, opts = {}) {
    this._need('l1Giver', ['l1Funded']);
    const priv = this._keyFor(opts.privateKey, 'privateKey');
    const tip = await adapters.bitcoin.getTipHeight();
    if (tip < this.property('refundLockHeight')) fail('the refund lock has not opened');
    const fundedTx = await this._fundedTxHex(adapters);
    const destinationAddress = opts.destinationAddress || await adapters.bitcoin.getNewAddress();
    const bundle = this.htlc.prepareRefund({ fundedTxHex: fundedTx, fundingVout: this.property('fundingVout'), destinationAddress, feeSats: opts.feeSats });
    const { txHex, txid } = Htlc.signRefund(bundle, priv);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('refunded', { spendTxid: Buffer.from(txid, 'hex') });
    await this._save('refunded', { txid });
    return { txid };
  }

  /**
   * L1 giver: build a cooperative refund PSBT for the L2 giver to sign. Signatures only change
   * hands.
   * @param {{ bitcoin: Object }} adapters
   * @param {Object} [opts]
   * @param {string} [opts.destinationAddress]
   * @param {number} [opts.feeSats]
   * @returns {Promise<Buffer>} Unsigned PSBT bytes, for the `refundPsbt` field of a `SwapCoop`
   * body (which also carries `requestId`, `author`, `createdAt` and `sig`).
   */
  async coopRequest (adapters, opts = {}) {
    this._need('l1Giver', ['l1Funded']);
    // Overlapping calls share one request: two would differ in address, and only one can finish.
    if (!this._coopRequesting) {
      this._coopRequesting = this._makeCoopRequest(adapters, opts).finally(() => { this._coopRequesting = null; });
    }
    return Buffer.from(await this._coopRequesting);
  }

  /** @private */
  async _makeCoopRequest (adapters, opts) {
    // Once a request may have reached the L2 giver it is the only close either side will finish:
    // a retry returns the same PSBT (the L2 giver signs one close only).
    const requested = this.property('coopTxid');
    if (!requested.equals(ZERO32)) {
      const kept = this._keptCoopRequest();
      if (kept) return kept;
    }
    const fundedTx = await this._fundedTxHex(adapters);
    const destinationAddress = opts.destinationAddress || await adapters.bitcoin.getNewAddress();
    const bundle = this.htlc.prepareCoop({ fundedTxHex: fundedTx, fundingVout: this.property('fundingVout'), destinationAddress, feeSats: opts.feeSats });
    const txid = unsignedTxid(bundle.psbt);
    // Checked again after the awaits above: a refund may have gone out meanwhile.
    this._need('l1Giver', ['l1Funded']);
    if (!requested.equals(ZERO32) && requested.toString('hex') !== txid) {
      fail('a cooperative close was already requested and its PSBT is not kept; rebuild it with the same destination and fee, or wait for the refund lock');
    }
    const bytes = Buffer.from(bundle.psbt.toBuffer());
    // The close this side will finish: coopFinish refuses any other destination or amount.
    // Saved (with the PSBT) before it is returned: after a restart the response still matches.
    const content = this._contract()._state.content;
    const previous = content.coopRequest;
    this.assign('coopTxid', Buffer.from(txid, 'hex'));
    content.coopRequest = { txid, psbtHex: bytes.toString('hex') };
    try {
      await this._save('coopRequested', { txid }, { required: true });
    } catch (error) {
      this.assign('coopTxid', requested);
      if (previous) content.coopRequest = previous;
      else delete content.coopRequest;
      throw error;
    }
    return bytes;
  }

  /**
   * The cooperative request already made, as saved with its txid.
   * @private
   * @returns {(Buffer|null)}
   */
  _keptCoopRequest () {
    const content = this.contract && this.contract._state.content;
    const kept = content && content.coopRequest;
    if (!kept || typeof kept.psbtHex !== 'string') return null;
    if (kept.txid !== this.property('coopTxid').toString('hex')) return null;
    return Buffer.from(kept.psbtHex, 'hex');
  }

  /**
   * L2 giver: sign a cooperative refund. Refused once a payment has started (`l2Paying`). The
   * settlement enters `coopSigned` and saves it before the signature is returned, so this side
   * can never pay afterwards, even after a restart: the signature cannot be taken back. When the
   * save fails, the signature is not returned; the same close can be signed again from
   * `coopSigned` (also to recover a lost response), and no other close can.
   * @param {Buffer} psbtBytes
   * @param {Buffer} privateKey
   * @returns {Promise<Buffer>} PSBT bytes carrying this signature.
   */
  async coopSign (psbtBytes, privateKey) {
    this._need('l2Giver', ['l1Funded', 'coopSigned']);
    const priv = this._keyFor(privateKey, 'privateKey');
    const txid = this._checkCoopOutpoint(psbtBytes);
    if (this.phase === 'coopSigned' && this.property('coopTxid').toString('hex') !== txid) {
      fail('a different cooperative close was already signed');
    }
    const signed = this.htlc.signCoop(psbtBytes, priv);
    if (this.phase === 'l1Funded') this.advance('coopSigned', { coopTxid: Buffer.from(txid, 'hex') });
    await this._save('coopSigned', { txid }, { required: true });
    return signed;
  }

  /**
   * L1 giver: add the second signature, finalize and broadcast.
   * @param {{ bitcoin: Object }} adapters
   * @param {Buffer} psbtBytes PSBT carrying the L2 giver's signature.
   * @param {Buffer} privateKey
   * @returns {Promise<{ txid: string }>}
   */
  async coopFinish (adapters, psbtBytes, privateKey) {
    this._need('l1Giver', ['l1Funded']);
    const priv = this._keyFor(privateKey, 'privateKey');
    const unsigned = this._checkCoopOutpoint(psbtBytes);
    // The counterparty signs and returns the PSBT: refuse any destination or amount but ours.
    const requested = this.property('coopTxid');
    if (requested.equals(ZERO32)) fail('no cooperative close was requested');
    if (unsigned !== requested.toString('hex')) fail('the returned PSBT is not the requested cooperative close');
    const signed = this.htlc.signCoop(psbtBytes, priv);
    const { txHex, txid } = this.htlc.finalizeCoop(signed);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('closed', { spendTxid: Buffer.from(txid, 'hex') });
    await this._save('closed', { txid });
    return { txid };
  }

  /**
   * Either side: record a confirmed spend of the escrow that this actor did not broadcast, or
   * whose local update was lost. The spend must use the recorded funding outpoint; the leaf it
   * used decides the phase: the claim leaf gives `l1Claimed` (and the preimage it reveals), the
   * refund leaf `refunded`, the cooperative leaf `closed`. Nothing is broadcast.
   * @param {{ bitcoin: Object }} adapters
   * @param {string} txid Spend transaction id (hex).
   * @param {Object} [opts]
   * @param {number} [opts.minConfirmations=1]
   * @returns {Promise<boolean>} `true` when the phase moved, `false` when this spend was already recorded.
   */
  async observeSpend (adapters, txid, opts = {}) {
    const want = String(txid || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) fail('txid must be 64 hex characters');
    const terminal = !OBSERVABLE.includes(this.phase);
    if (terminal && this.property('spendTxid').toString('hex') === want) return false;
    if (terminal) fail(`not allowed in phase ${this.phase}`);
    const found = await adapters.bitcoin.getTransaction(want);
    if (!found || !found.txHex) fail('spend transaction not found');
    const minConfirmations = opts.minConfirmations != null ? opts.minConfirmations : 1;
    if ((found.confirmations || 0) < minConfirmations) fail('spend transaction is not confirmed enough');
    const tx = bitcoin.Transaction.fromHex(found.txHex);
    if (tx.getId() !== want) fail('spend transaction does not match its id');
    const fundingTxid = this.property('fundingTxid');
    const input = tx.ins.find((i) => Buffer.from(i.hash).reverse().equals(fundingTxid) && i.index === this.property('fundingVout'));
    if (!input) fail('transaction does not spend the recorded funding outpoint');
    // BIP 341: with two or more elements, a last one starting 0x50 is the annex, not the control block.
    const raw = input.witness || [];
    const last = raw.length >= 2 ? raw[raw.length - 1] : null;
    const witness = last && last.length > 0 && last[0] === 0x50 ? raw.slice(0, -1) : raw;
    const script = witness.length >= 2 ? Buffer.from(witness[witness.length - 2]) : Buffer.alloc(0);
    const escrow = this.htlc;
    const patch = { spendTxid: Buffer.from(want, 'hex') };
    let to;
    let leaf;
    if (script.equals(escrow.claimScript)) {
      to = 'l1Claimed';
      leaf = 'claim';
      const revealed = Htlc.extractPreimageFromWitness(witness, this.property('paymentHash'));
      if (revealed) patch.preimage = Buffer.from(revealed);
    } else if (script.equals(escrow.refundScript)) {
      to = 'refunded';
      leaf = 'refund';
    } else if (escrow.coopScript && script.equals(escrow.coopScript)) {
      to = 'closed';
      leaf = 'coop';
    } else {
      fail('spend does not use a leaf of this escrow');
    }
    // Another call may have recorded a spend while the lookup awaited: same spend is no change.
    if (!OBSERVABLE.includes(this.phase)) {
      if (this.property('spendTxid').toString('hex') === want) return false;
      fail(`not allowed in phase ${this.phase}`);
    }
    // A pending payment the claim proves complete still goes through l2Paid on the L2 side.
    if (to === 'l1Claimed' && this.phase === 'l2Paying') this.advance('l2Paid', patch.preimage ? { preimage: patch.preimage } : {});
    this.advance(to, patch);
    await this._save('spendObserved', { txid: want, leaf });
    return true;
  }

  /**
   * Either side: mark the swap aborted before any funds are at risk. The phase changes at once
   * (a refusal throws, it does not reject); the promise settles when the Store has the record,
   * so an aborted swap is not funded after a restart.
   * @returns {Promise<Settlement>}
   */
  abort () {
    if (this._funding || this._fundingUnresolved() || !this.property('fundingTxid').equals(ZERO32)) {
      fail('funding was sent (or its outcome is unknown); the escrow can only be refunded');
    }
    this.advance('aborted');
    // Before the terms are known there is no escrow, so no contract id to save under.
    if (this.property('paymentHash').equals(ZERO32) || this.property('refundLockHeight') < 1) return Promise.resolve(this);
    return this._save('aborted');
  }

  /** @private */
  async _fundedTxHex (adapters) {
    const txid = this.property('fundingTxid').toString('hex');
    const funding = await adapters.bitcoin.getTransaction(txid);
    if (!funding || !funding.txHex) fail('funding transaction not found');
    if (bitcoin.Transaction.fromHex(funding.txHex).getId() !== txid) fail('funding transaction does not match its id');
    return funding.txHex;
  }

  /**
   * Refuse a cooperative PSBT whose input is not the recorded funding outpoint.
   * @private
   * @returns {string} The PSBT's unsigned txid (hex).
   */
  _checkCoopOutpoint (psbtBytes) {
    let psbt;
    try {
      psbt = bitcoin.Psbt.fromBuffer(Buffer.from(psbtBytes));
    } catch (_) {
      fail('unreadable cooperative PSBT');
    }
    const input = psbt.txInputs[0];
    const txid = Buffer.from(input ? input.hash : []).reverse();
    if (!input || !txid.equals(this.property('fundingTxid')) || input.index !== this.property('fundingVout')) {
      fail('cooperative PSBT does not spend the recorded funding outpoint');
    }
    return unsignedTxid(psbt);
  }
}

module.exports = Settlement;
