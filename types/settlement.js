'use strict';

/**
 * @fileoverview <strong>Settlement</strong>: one hashlocked exchange between an L1 giver and an
 * L2 giver. The L1 giver owns the preimage, funds a P2TR escrow ({@link Htlc}, with the
 * cooperative leaf) and is paid by a Lightning invoice. The L2 giver pays the invoice and claims
 * the escrow with the preimage it learns.
 *
 * Phases: `new → proposed → accepted → prepaid? → l1Funded → l2Paid → l1Claimed`, or
 * `refunded`, `closed` (cooperative close) or `aborted`.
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

bitcoin.initEccLib(ecc);

const PHASES = Object.freeze(['new', 'proposed', 'accepted', 'prepaid', 'l1Funded', 'l2Paid', 'l1Claimed', 'refunded', 'closed', 'aborted']);
const ROLES = Object.freeze(['l1Giver', 'l2Giver']);
const NETWORKS = Object.freeze(['regtest', 'signet', 'testnet', 'mainnet']);
const TRANSITIONS = Object.freeze({
  new: ['proposed', 'accepted', 'aborted'],
  proposed: ['accepted', 'aborted'],
  accepted: ['prepaid', 'l1Funded', 'aborted'],
  prepaid: ['l1Funded', 'aborted'],
  l1Funded: ['l2Paid', 'l1Claimed', 'refunded', 'closed'],
  l2Paid: ['l1Claimed'],
  l1Claimed: [],
  refunded: [],
  closed: [],
  aborted: []
});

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

function compressed (xOnly) {
  return Buffer.concat([Buffer.from([2]), xOnly]);
}

class Settlement extends Actor {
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
      preimage: { type: 'bytes32', secret: true }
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
    const preimage = crypto.randomBytes(32);
    const made = await adapters.lightning.createInvoice({
      amountMsat: this.property('l2Msat'),
      label: opts.label || `settlement-${Date.now()}`,
      description: opts.description || 'swap',
      preimageHex: preimage.toString('hex'),
      expirySeconds: opts.expirySeconds
    });
    this.assign('preimage', preimage);
    this.assign('paymentHash', sha256(preimage));
    this.assign('invoice', made.bolt11);
    return this;
  }

  /**
   * L1 giver: fund the escrow.
   * @param {{ bitcoin: Object }} adapters
   * @returns {Promise<Settlement>}
   */
  async fund (adapters) {
    this._need('l1Giver', ['accepted', 'prepaid']);
    const escrow = this.htlc;
    const sent = await adapters.bitcoin.fundAddress(escrow.address, Number(this.property('l1Sats')));
    let txHex = sent.txHex;
    if (!txHex) {
      const looked = await adapters.bitcoin.getTransaction(sent.txid);
      txHex = looked && looked.txHex;
    }
    if (!txHex) fail('funding transaction not found');
    const tx = bitcoin.Transaction.fromHex(txHex);
    const vout = escrow.findVout(tx);
    if (vout < 0 || tx.outs[vout].value < this.property('l1Sats')) fail('funding transaction does not pay the escrow');
    return this.advance('l1Funded', { fundingTxid: Buffer.from(tx.getId(), 'hex'), fundingVout: vout });
  }

  /**
   * L2 giver: record the funding the L1 giver announced (a `SwapFunded` body). {@link Settlement#pay}
   * checks it against the chain before any payment.
   * @param {{ txid: Buffer, vout: number }} funding
   * @returns {Settlement}
   */
  recordFunding (funding) {
    this._need('l2Giver', ['accepted', 'prepaid']);
    return this.advance('l1Funded', { fundingTxid: funding.txid, fundingVout: funding.vout });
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
    const paid = await adapters.lightning.pay(this.property('invoice'));
    const hex = String((paid && (paid.paymentPreimage || paid.payment_preimage)) || '');
    if (!/^[0-9a-f]{64}$/i.test(hex)) fail('payment returned no preimage');
    const preimage = Buffer.from(hex, 'hex');
    if (!sha256(preimage).equals(this.property('paymentHash'))) fail('payment preimage does not match the payment hash');
    return this.advance('l2Paid', { preimage });
  }

  /**
   * L1 giver: note that the invoice was paid.
   * @param {{ lightning: Object }} adapters
   * @returns {Promise<boolean>}
   */
  async checkPaid (adapters) {
    if (this.phase !== 'l1Funded') return this.phase === 'l2Paid' || this.phase === 'l1Claimed';
    const paid = await adapters.lightning.isInvoicePaid(this.property('paymentHash').toString('hex'));
    if (paid) this.advance('l2Paid');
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
    const fundedTx = await this._fundedTxHex(adapters);
    const destinationAddress = opts.destinationAddress || await adapters.bitcoin.getNewAddress();
    const bundle = this.htlc.prepareClaim({ fundedTxHex: fundedTx, preimage: this.property('preimage'), destinationAddress, feeSats: opts.feeSats });
    const { txHex, txid } = Htlc.signClaim(bundle, priv);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('l1Claimed', { spendTxid: Buffer.from(txid, 'hex') });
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
    const bundle = this.htlc.prepareRefund({ fundedTxHex: fundedTx, destinationAddress, feeSats: opts.feeSats });
    const { txHex, txid } = Htlc.signRefund(bundle, priv);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('refunded', { spendTxid: Buffer.from(txid, 'hex') });
    return { txid };
  }

  /**
   * L1 giver: build a cooperative refund PSBT for the L2 giver to sign. Signatures only change
   * hands.
   * @param {{ bitcoin: Object }} adapters
   * @param {Object} [opts]
   * @param {string} [opts.destinationAddress]
   * @param {number} [opts.feeSats]
   * @returns {Promise<Buffer>} Unsigned PSBT bytes (the body of a `SwapCoop`).
   */
  async coopRequest (adapters, opts = {}) {
    this._need('l1Giver', ['l1Funded']);
    const fundedTx = await this._fundedTxHex(adapters);
    const destinationAddress = opts.destinationAddress || await adapters.bitcoin.getNewAddress();
    const bundle = this.htlc.prepareCoop({ fundedTxHex: fundedTx, destinationAddress, feeSats: opts.feeSats });
    return Buffer.from(bundle.psbt.toBuffer());
  }

  /**
   * L2 giver: sign a cooperative refund. Refused once the invoice has been paid.
   * @param {Buffer} psbtBytes
   * @param {Buffer} privateKey
   * @returns {Buffer} PSBT bytes carrying this signature.
   */
  coopSign (psbtBytes, privateKey) {
    this._need('l2Giver', ['l1Funded']);
    return this.htlc.signCoop(psbtBytes, this._keyFor(privateKey, 'privateKey'));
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
    const signed = this.htlc.signCoop(psbtBytes, this._keyFor(privateKey, 'privateKey'));
    const { txHex, txid } = this.htlc.finalizeCoop(signed);
    await adapters.bitcoin.broadcast(txHex);
    this.advance('closed', { spendTxid: Buffer.from(txid, 'hex') });
    return { txid };
  }

  /**
   * Either side: mark the swap aborted before any funds are at risk.
   * @returns {Settlement}
   */
  abort () {
    return this.advance('aborted');
  }

  async _fundedTxHex (adapters) {
    const funding = await adapters.bitcoin.getTransaction(this.property('fundingTxid').toString('hex'));
    if (!funding || !funding.txHex) fail('funding transaction not found');
    return funding.txHex;
  }
}

module.exports = Settlement;
