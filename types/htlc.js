'use strict';

/**
 * @fileoverview P2TR (BIP 341) script-path hash time-locked contract: one
 * output, two leaves, over the NUMS internal key (no key-path spend).
 *
 *   - Claim: `OP_SIZE 32 OP_EQUALVERIFY OP_SHA256 <paymentHash> OP_EQUALVERIFY <claimX> OP_CHECKSIG`
 *     (a 32-byte preimage only, as Lightning requires, so a hash shared with an
 *     invoice can never be claimed on chain with a preimage of another length)
 *     (the preimage plus the claimer's Schnorr signature)
 *   - Refund: `<lock> OP_CHECKLOCKTIMEVERIFY OP_DROP <refundX> OP_CHECKSIG`
 *     (the refunder's signature once the chain reaches `lock`)
 *
 * Leaves come from {@link Policy} (`buildHashlockLeaf`, `buildSpendLeaf`,
 * `composeTaprootTree`), so an HTLC is one composition of the contract tree
 * builders. Inventory sales, document-offer escrow, fidelity
 * bonds, channels, and liquidity swaps all use this one shape.
 *
 * **Payment hash / preimage (binding):** for document sales always go through
 * `functions/documentPaymentHash` (`resolveDocumentContentHashHex`).
 * - **Sealed (priced):** preimage = content key `K`; paymentHash = SHA256(K).
 * - **Legacy unsealed envelope:** preimage = SHA256(**unsigned**
 *   `documentPublishEnvelopeBuffer` bytes) — never a Schnorr-signed gossip
 *   frame; paymentHash = SHA256(preimage) (`purchaseContentHashHex`).
 *
 * Browser-safe: no `fs` / `net` (the Hub bundles it for in-browser claims).
 */

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const ecc = require('./ecc');
const bip341 = require('bitcoinjs-lib/src/payments/bip341');
const psbtutils = require('bitcoinjs-lib/src/psbt/psbtutils');
const {
  TAPROOT_INTERNAL_NUMS,
  networkForFabricName,
  buildHashlockLeaf,
  buildSpendLeaf,
  composeTaprootTree,
  buildControlBlockForLeaf
} = require('./policy');
const { taprootPsbtInputFields, BIP125_SEQUENCE_LOCKTIME_ONLY } = require('./policy');
const { toBuffer } = require('../functions/bytes');
const { encodeBitcoinUri } = require('../functions/bip21');
const {
  HTLC_MINIMUM_SATS,
  HTLC_CLAIM_MEASURED_VBYTES,
  HTLC_P2TR_DUST_SATS,
  HTLC_CLAIM_CONFIRMATIONS,
  HTLC_CLAIM_SAFETY_BLOCKS,
  HTLC_CLAIM_LOCK_MARGIN_BLOCKS
} = require('../constants');

bitcoin.initEccLib(ecc);

/**
 * Smallest output the claim / refund transaction may pay.
 * @private
 */
const DUST_SATS = 546;
/**
 * Fee used when a spend names none.
 * @private
 */
const DEFAULT_FEE_SATS = 1000;
/**
 * BIP65: lock values at or above this are unix times, not heights.
 * @private
 */
const LOCKTIME_THRESHOLD = 500000000;

/** @private */
function sha256 (buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

/**
 * @private
 * @param {*} pubkey33 compressed key (Buffer / Uint8Array / hex)
 * @returns {Buffer|null} 32-byte x-only key
 */
function xOnlyOf (pubkey33) {
  let key;
  try {
    key = toBuffer(pubkey33);
  } catch (_) {
    return null;
  }
  if (key.length !== 33) return null;
  if (key[0] !== 0x02 && key[0] !== 0x03) return null;
  return key.subarray(1, 33);
}

/**
 * The funded HTLC output and the destination amount after the fee.
 * @private
 */
function fundedOutput (opts) {
  const network = networkForFabricName(opts.networkName);
  const tx = bitcoin.Transaction.fromHex(String(opts.fundedTxHex || '').trim());
  let vout;
  if (opts.fundingVout !== undefined && opts.fundingVout !== null) {
    // A recorded outpoint: spend exactly that output, never the first one paying the address.
    vout = Number(opts.fundingVout);
    const want = Buffer.from(bitcoin.address.toOutputScript(String(opts.paymentAddress || '').trim(), network));
    const at = Number.isInteger(vout) && vout >= 0 ? tx.outs[vout] : null;
    if (!at || !Buffer.from(at.script).equals(want) || at.value < (opts.minimumFundingSats || 0)) {
      throw new Error('Funding output at fundingVout does not pay paymentAddress.');
    }
  } else {
    vout = Htlc.findVout(tx, opts.paymentAddress, network, opts.minimumFundingSats);
    if (vout < 0) throw new Error('Funding tx has no output matching paymentAddress.');
  }
  const out = tx.outs[vout];
  const inputSats = Number(out.value);
  if (!Number.isFinite(inputSats) || inputSats <= 0) throw new Error('Invalid HTLC output value.');
  const fee = Htlc.spendFeeSats(opts);
  const destSats = inputSats - fee;
  const dust = Htlc.dustForAddress(opts.destinationAddress);
  if (destSats < dust) throw new Error(`Amount after fee is below dust threshold (${dust} sats); lower fee or fund more sats.`);
  return { network, tx, vout, out, inputSats, fee, destSats };
}

/**
 * Sign input 0 on its tapleaf and finalize with `[sig, ...extra, script, control]`.
 * @private
 */
function signLeafAndExtract (psbt, priv, extra) {
  psbt.signInput(0, Htlc.signerFromPriv32(priv));
  psbt.finalizeInput(0, (_inputIndex, input) => {
    const leaf = (input.tapLeafScript || [])[0];
    if (!leaf || !leaf.script || !leaf.controlBlock) {
      throw new Error('Missing tapLeafScript on PSBT input.');
    }
    const lh = Buffer.from(bip341.tapleafHash({ output: leaf.script, version: leaf.leafVersion }));
    const tss = (input.tapScriptSig || []).find((t) => Buffer.from(t.leafHash).equals(lh));
    if (!tss) throw new Error('Missing tapscript signature.');
    const sig = tss.signature.length >= 64 ? tss.signature.subarray(0, 64) : tss.signature;
    const witness = [sig, ...extra, leaf.script, leaf.controlBlock];
    return { finalScriptWitness: psbtutils.witnessStackToScriptWitness(witness) };
  });
  const extracted = psbt.extractTransaction();
  return { txHex: extracted.toHex(), txid: extracted.getId() };
}

class Htlc {
  /**
   * @param {Object} settings
   * @param {string} [settings.network] Fabric network name (`regtest`, `signet`, `testnet`, `mainnet`)
   * @param {Buffer|string} settings.claimPubkey 33-byte compressed key of the claimer (seller / deliverer)
   * @param {Buffer|string} settings.refundPubkey 33-byte compressed key of the refunder (buyer / initiator)
   * @param {Buffer|string} settings.paymentHash SHA256(preimage), 32 bytes
   * @param {number} [settings.minimumFundingSats] Minimum value of a matching funding output.
   * @param {number} settings.refundLocktime CLTV block height for the refund leaf
   * @param {boolean} [settings.cooperative] Add the 2-of-2 cooperative leaf. Set it before
   * funding: the leaf changes the address, so an escrow funded without it cannot use
   * {@link Htlc#prepareCoop}.
   */
  constructor (settings = {}) {
    const networkName = settings.network;
    if (!xOnlyOf(settings.claimPubkey) || !xOnlyOf(settings.refundPubkey)) {
      throw new Error('Invalid compressed public keys (expect 33-byte 02/03).');
    }
    const paymentHash = toBuffer(settings.paymentHash, 'paymentHash');
    if (paymentHash.length !== 32) throw new Error('paymentHash must be 32 bytes.');
    const lock = Number(settings.refundLocktime);
    if (!Number.isInteger(lock) || lock < 1 || lock >= LOCKTIME_THRESHOLD) {
      throw new Error('refundLocktime must be a valid block height (< 500000000).');
    }

    const claimPubkeyHex = toBuffer(settings.claimPubkey).toString('hex');
    const refundPubkeyHex = toBuffer(settings.refundPubkey).toString('hex');
    const claim = buildHashlockLeaf({ id: 'claim', commitmentHex: paymentHash.toString('hex'), pubkeyHex: claimPubkeyHex, preimageBytes: 32 });
    const refund = buildSpendLeaf({ id: 'refund', keys: [refundPubkeyHex], threshold: 1, after: { type: 'cltv', height: lock } });
    // Optional third leaf: both parties sign to move the funds early (a cooperative close). It
    // takes signatures only, so no private key ever changes hands. It changes the address.
    // Two compressed keys that differ only in parity share one x-only key: one signature would
    // then fill both slots of the 2-of-2 leaf.
    if (settings.cooperative === true && xOnlyOf(settings.claimPubkey).equals(xOnlyOf(settings.refundPubkey))) {
      throw new Error('A cooperative escrow needs two distinct x-only keys.');
    }
    const coop = settings.cooperative === true
      ? buildSpendLeaf({ id: 'coop', keys: [claimPubkeyHex, refundPubkeyHex], threshold: 2 })
      : null;
    const tree = composeTaprootTree({
      network: networkName || 'mainnet',
      leaves: coop ? [claim, refund, coop] : [claim, refund],
      internalPubkeyHex: TAPROOT_INTERNAL_NUMS.toString('hex')
    });

    this.minimumFundingSats = settings.minimumFundingSats ?? 0;
    if (!Number.isSafeInteger(this.minimumFundingSats) || this.minimumFundingSats < 0) throw new Error('Invalid minimumFundingSats.');
    this.networkName = String(networkName || '');
    this.network = networkForFabricName(this.networkName);
    this.claimPubkeyHex = claimPubkeyHex;
    this.refundPubkeyHex = refundPubkeyHex;
    this.paymentHash = Buffer.from(paymentHash);
    this.refundLocktime = lock;
    this.address = tree.address;
    this.output = Buffer.from(tree.output);
    this.claimScript = Buffer.from(claim.script);
    this.refundScript = Buffer.from(refund.script);
    this.cooperative = !!coop;
    this.coopScript = coop ? Buffer.from(coop.script) : null;
    this._coopKeys = coop ? coop.keys.map((k) => Buffer.from(k, 'hex').subarray(1)) : [];
    this.merkleRootHex = tree.merkleRootHex;
    this._leaves = tree.leafScripts;
  }

  /** @returns {string} */
  get paymentHashHex () {
    return this.paymentHash.toString('hex');
  }

  /**
   * BIP-341 control block for one leaf.
   * @param {string} leaf `claim` or `refund`
   * @returns {Buffer}
   */
  controlBlock (leaf) {
    if (leaf !== 'claim' && leaf !== 'refund' && !(leaf === 'coop' && this.cooperative)) {
      throw new Error('Htlc: leaf must be "claim", "refund" or (when cooperative) "coop"');
    }
    const leafScript = leaf === 'claim' ? this.claimScript : (leaf === 'refund' ? this.refundScript : this.coopScript);
    return buildControlBlockForLeaf(this._leaves, leafScript, TAPROOT_INTERNAL_NUMS);
  }

  /**
   * @param {Transaction} tx bitcoinjs-lib transaction
   * @returns {number} the output paying this HTLC, or -1
   */
  findVout (tx) {
    return Htlc.findVout(tx, this.address, this.network, this.minimumFundingSats);
  }

  /**
   * BIP21 URI and display amount for funding this HTLC.
   * @param {Object} [opts]
   * @param {number} [opts.amountSats]
   * @param {string} [opts.label]
   * @returns {{ amountBtc: string, bitcoinUri: string, label: (string|undefined) }}
   */
  fundingHints (opts = {}) {
    return Htlc.fundingHints(Object.assign({}, opts, { paymentAddress: this.address }));
  }

  /**
   * Unsigned claim PSBT (see {@link Htlc.prepareClaimPsbt}).
   * @param {Object} opts `{ fundedTxHex, fundingVout?, preimage, destinationAddress, feeSats }`
   * @returns {Object}
   */
  prepareClaim (opts = {}) {
    return Htlc.prepareClaimPsbt(Object.assign({}, this._spendBase(), opts, { preimage32: opts.preimage, controlBlock: this.controlBlock('claim') }));
  }

  /**
   * Unsigned refund PSBT (see {@link Htlc.prepareRefundPsbt}).
   * @param {Object} opts `{ fundedTxHex, fundingVout?, destinationAddress, feeSats }`
   * @returns {Object}
   */
  prepareRefund (opts = {}) {
    return Htlc.prepareRefundPsbt(Object.assign({}, this._spendBase(), { refundLocktimeHeight: this.refundLocktime, controlBlock: this.controlBlock('refund') }, opts));
  }

  /**
   * Unsigned cooperative spend (needs `cooperative: true`): moves the funded output to
   * `destinationAddress` through the 2-of-2 leaf, with no timelock. The L1 giver builds it for
   * a refund; the claimer signs it (a signature only), and the builder signs and finalizes.
   * @param {Object} opts `{ fundedTxHex, fundingVout?, destinationAddress, feeSats }`
   * @returns {{ psbt: Object, vout: number, inputSats: number, destSats: number, fee: number }}
   */
  prepareCoop (opts = {}) {
    if (!this.cooperative) throw new Error('Htlc: not a cooperative escrow');
    const { network, tx, vout, out, inputSats, fee, destSats } = fundedOutput(Object.assign({}, this._spendBase(), opts, {
      controlBlock: this.controlBlock('coop'),
      // Two signatures in place of a signature and a 32-byte preimage.
      extraWitnessBytes: 32
    }));
    const psbt = new bitcoin.Psbt({ network });
    psbt.addInput({
      hash: tx.getId(),
      index: vout,
      witnessUtxo: { script: out.script, value: BigInt(inputSats) },
      ...taprootPsbtInputFields({
        tapInternalKey: TAPROOT_INTERNAL_NUMS,
        script: this.coopScript,
        controlBlock: this.controlBlock('coop'),
        leafVersion: bip341.LEAF_VERSION_TAPSCRIPT
      })
    });
    psbt.addOutput({ address: String(opts.destinationAddress || '').trim(), value: BigInt(destSats) });
    return { psbt, vout, inputSats, destSats, fee };
  }

  /**
   * Add this party's signature to a cooperative PSBT. Only a signature is added, and the same
   * call refuses a PSBT that does not spend this escrow's cooperative leaf to one output.
   * @param {Buffer|Object} psbtOrBytes PSBT bytes or a Psbt.
   * @param {Buffer|string} priv32 This party's private key.
   * @returns {Buffer} PSBT bytes carrying the new signature.
   */
  signCoop (psbtOrBytes, priv32) {
    const psbt = this._coopPsbt(psbtOrBytes);
    psbt.signInput(0, Htlc.signerFromPriv32(priv32));
    return Buffer.from(psbt.toBuffer());
  }

  /**
   * Finalize a cooperative PSBT that carries both signatures and extract the transaction.
   * @param {Buffer|Object} psbtOrBytes
   * @returns {{ txHex: string, txid: string }}
   */
  finalizeCoop (psbtOrBytes) {
    const psbt = this._coopPsbt(psbtOrBytes);
    const input = psbt.data.inputs[0];
    const leaf = input.tapLeafScript[0];
    const leafHash = Buffer.from(bip341.tapleafHash({ output: leaf.script, version: leaf.leafVersion }));
    const sigs = new Map();
    for (const t of input.tapScriptSig || []) {
      if (!Buffer.from(t.leafHash).equals(leafHash)) continue;
      if (t.signature.length !== 64) throw new Error('Htlc: only 64-byte SIGHASH_DEFAULT signatures are accepted');
      sigs.set(Buffer.from(t.pubkey).toString('hex'), Buffer.from(t.signature));
    }
    const ordered = this._coopKeys.map((k) => sigs.get(k.toString('hex')));
    if (ordered.some((s) => !s)) throw new Error('Htlc: both cooperative signatures are required');
    if (!psbt.validateSignaturesOfInput(0, (pubkey, msghash, signature) => ecc.verifySchnorr(msghash, pubkey, signature))) {
      throw new Error('Htlc: a cooperative signature does not verify');
    }
    // CHECKSIGADD reads the first key's signature from the top of the stack.
    const witness = [...ordered.reverse(), leaf.script, leaf.controlBlock];
    psbt.finalizeInput(0, () => ({ finalScriptWitness: psbtutils.witnessStackToScriptWitness(witness) }));
    const extracted = psbt.extractTransaction();
    return { txHex: extracted.toHex(), txid: extracted.getId() };
  }

  /** @private */
  _coopPsbt (psbtOrBytes) {
    if (!this.cooperative) throw new Error('Htlc: not a cooperative escrow');
    const psbt = Buffer.isBuffer(psbtOrBytes) || psbtOrBytes instanceof Uint8Array
      ? bitcoin.Psbt.fromBuffer(Buffer.from(psbtOrBytes), { network: this.network })
      : psbtOrBytes;
    const inputs = psbt.data.inputs;
    if (inputs.length !== 1 || psbt.txOutputs.length !== 1) throw new Error('Htlc: a cooperative spend has one input and one output');
    const leaves = inputs[0].tapLeafScript || [];
    if (leaves.length !== 1 || !Buffer.from(leaves[0].script).equals(this.coopScript)) throw new Error('Htlc: PSBT does not spend the cooperative leaf');
    if (!Buffer.from(inputs[0].witnessUtxo.script).equals(this.output)) throw new Error('Htlc: PSBT does not spend this escrow');
    return psbt;
  }

  /** @private */
  _spendBase () {
    return {
      networkName: this.networkName,
      minimumFundingSats: this.minimumFundingSats,
      paymentAddress: this.address,
      claimScript: this.claimScript,
      refundScript: this.refundScript
    };
  }

  /** @returns {Object} public description (no secrets) */
  toJSON () {
    return {
      type: 'Htlc',
      network: this.networkName,
      address: this.address,
      claimPubkeyHex: this.claimPubkeyHex,
      refundPubkeyHex: this.refundPubkeyHex,
      paymentHashHex: this.paymentHashHex,
      refundLocktime: this.refundLocktime,
      claimScriptHex: this.claimScript.toString('hex'),
      refundScriptHex: this.refundScript.toString('hex'),
      merkleRootHex: this.merkleRootHex
    };
  }

  /**
   * bitcoinjs-lib Signer for taproot script-path (publicKey + sign + signSchnorr).
   * @param {Buffer|string} priv32
   * @returns {Object}
   */
  static signerFromPriv32 (priv32) {
    const priv = toBuffer(priv32, 'priv32');
    if (priv.length !== 32) throw new Error('Private key must be 32 bytes.');
    const publicKey = ecc.pointFromScalar(priv, true);
    if (!publicKey) throw new Error('Invalid private key (pointFromScalar failed).');
    return {
      publicKey: Buffer.from(publicKey),
      sign (hash) {
        return Buffer.from(ecc.sign(hash, priv));
      },
      signSchnorr (hash) {
        return Buffer.from(ecc.signSchnorr(hash, priv));
      }
    };
  }

  /** @returns {Buffer} a fresh 32-byte preimage */
  static randomPreimage () {
    return crypto.randomBytes(32);
  }

  /**
   * Single SHA-256 (the HTLC hashlock).
   * @param {Buffer} buf
   * @returns {Buffer}
   */
  static sha256 (buf) {
    return sha256(buf);
  }

  /**
   * Normalize compressed (66 hex) or x-only (64 hex) pubkey to lowercase x-only hex.
   * @param {string|Buffer|null|undefined} pk
   * @returns {string|null}
   */
  static toXOnly (pk) {
    if (pk == null) return null;
    if (Buffer.isBuffer(pk)) {
      if (pk.length === 32) return pk.toString('hex');
      if (pk.length === 33 && (pk[0] === 0x02 || pk[0] === 0x03)) {
        return pk.subarray(1).toString('hex');
      }
      return null;
    }
    let s = String(pk).trim().toLowerCase();
    if (s.startsWith('0x')) s = s.slice(2);
    if (/^[0-9a-f]{64}$/.test(s)) return s;
    if (/^[0-9a-f]{66}$/.test(s) && (s.startsWith('02') || s.startsWith('03'))) return s.slice(2);
    return null;
  }

  /**
   * @param {string|Buffer|null|undefined} a
   * @param {string|Buffer|null|undefined} b
   * @returns {boolean} same x-only key
   */
  static pubkeysMatchXOnly (a, b) {
    const xa = Htlc.toXOnly(a);
    const xb = Htlc.toXOnly(b);
    return !!(xa && xb && xa === xb);
  }

  /**
   * Find the vout paying exactly `paymentAddress`.
   * @param {Transaction} tx bitcoinjs-lib transaction
   * @param {string} paymentAddress
   * @param {Object} network bitcoinjs network
   * @returns {number} -1 when absent
   */
  static findVout (tx, paymentAddress, network, minimumFundingSats = 0) {
    const addr = String(paymentAddress || '').trim();
    if (!addr) return -1;
    const want = Buffer.from(bitcoin.address.toOutputScript(addr, network));
    for (let i = 0; i < tx.outs.length; i++) {
      const sc = tx.outs[i].script;
      if (sc && Buffer.from(sc).equals(want) && tx.outs[i].value >= minimumFundingSats) return i;
    }
    return -1;
  }

  /**
   * Control block for one leaf of the two-leaf tree `[claimScript, refundScript]`.
   * @param {Buffer|string} claimScript
   * @param {Buffer|string} refundScript
   * @param {Buffer|string} leafScript
   * @returns {Buffer}
   */
  static controlBlockFor (claimScript, refundScript, leafScript) {
    const claim = toBuffer(claimScript, 'claimScript');
    const refund = toBuffer(refundScript, 'refundScript');
    const leaf = toBuffer(leafScript, 'leafScript');
    try {
      return buildControlBlockForLeaf([{ script: claim }, { script: refund }], leaf, TAPROOT_INTERNAL_NUMS);
    } catch (err) {
      if (/not in tap tree/.test(err.message)) throw new Error('Leaf script not found in HTLC tap tree.');
      throw err;
    }
  }

  /**
   * BIP21 `bitcoin:` URI and display amounts so wallets can pre-fill the funding send.
   * @param {Object} opts
   * @param {string} opts.paymentAddress Bech32m P2TR address
   * @param {number} opts.amountSats
   * @param {string} [opts.label] shortened for the URI
   * @returns {{ amountBtc: string, bitcoinUri: string, label: (string|undefined) }}
   */
  static fundingHints ({ paymentAddress, amountSats, label = '' } = {}) {
    const addr = String(paymentAddress || '').trim();
    const sats = Math.round(Number(amountSats || 0));
    if (!addr || !Number.isFinite(sats) || sats <= 0) {
      return { amountBtc: '', bitcoinUri: '', label: label || undefined };
    }
    const amountBtc = (sats / 100000000).toFixed(8);
    const lab = String(label || '').trim().slice(0, 120);
    const bitcoinUri = encodeBitcoinUri({
      address: addr,
      amount: amountBtc,
      label: lab || undefined
    });
    return { amountBtc, bitcoinUri, ...(lab ? { label: lab } : {}) };
  }

  /**
   * Unsigned PSBT spending the funded HTLC through the claim leaf.
   * @param {Object} opts `{ networkName, fundedTxHex, paymentAddress, claimScript, refundScript, preimage32, destinationAddress, feeSats }`
   * @returns {Object} bundle for {@link Htlc.signClaim}
   */
  static prepareClaimPsbt (opts = {}) {
    if (opts.tipHeight != null) {
      const refusal = Htlc.claimRefusal({
        tipHeight: opts.tipHeight,
        refundLocktime: opts.refundLocktimeHeight,
        confirmations: opts.confirmations
      });
      if (refusal) throw new Error(refusal);
    }
    const { network, tx, vout, out, inputSats, fee, destSats } = fundedOutput(opts);
    const claimBuf = toBuffer(opts.claimScript, 'claimScript');
    const refundBuf = toBuffer(opts.refundScript, 'refundScript');
    const preimage = toBuffer(opts.preimage32, 'preimage32');
    if (preimage.length !== 32) throw new Error('preimage must be 32 bytes.');

    const controlBlock = opts.controlBlock ? toBuffer(opts.controlBlock, 'controlBlock') : Htlc.controlBlockFor(claimBuf, refundBuf, claimBuf);
    const psbt = new bitcoin.Psbt({ network });
    psbt.addInput({
      hash: tx.getId(),
      index: vout,
      witnessUtxo: { script: out.script, value: BigInt(inputSats) },
      ...taprootPsbtInputFields({
        tapInternalKey: TAPROOT_INTERNAL_NUMS,
        script: claimBuf,
        controlBlock,
        leafVersion: bip341.LEAF_VERSION_TAPSCRIPT
      })
    });
    psbt.addOutput({ address: String(opts.destinationAddress || '').trim(), value: BigInt(destSats) });
    return { psbt, preimage32: preimage, claimScript: claimBuf, vout, inputSats, destSats, fee };
  }

  /**
   * Sign a claim bundle with the claimer's key; witness
   * `[schnorr_sig, preimage, script, control_block]`.
   * @param {Object} bundle from {@link Htlc.prepareClaimPsbt}
   * @param {Buffer|string} priv32
   * @returns {{ txHex: string, txid: string }}
   */
  static signClaim (bundle, priv32) {
    if (!bundle || !bundle.psbt) throw new Error('Invalid PSBT bundle.');
    const priv = toBuffer(priv32, 'priv32');
    if (priv.length !== 32) throw new Error('Seller private key must be 32 bytes.');
    return signLeafAndExtract(bundle.psbt, priv, [toBuffer(bundle.preimage32, 'preimage32')]);
  }

  /**
   * Unsigned PSBT spending the funded HTLC through the refund leaf: nLockTime
   * is the lock height and the input sequence enables it.
   * @param {Object} opts `{ networkName, fundedTxHex, paymentAddress, claimScript, refundScript, refundLocktimeHeight, destinationAddress, feeSats }`
   * @returns {Object} bundle for {@link Htlc.signRefund}
   */
  static prepareRefundPsbt (opts = {}) {
    const { network, tx, vout, out, inputSats, fee, destSats } = fundedOutput(opts);
    const claimBuf = toBuffer(opts.claimScript, 'claimScript');
    const refundBuf = toBuffer(opts.refundScript, 'refundScript');
    const lock = Number(opts.refundLocktimeHeight);
    if (!Number.isFinite(lock) || lock < 1) throw new Error('refundLocktimeHeight is required.');

    const controlBlock = opts.controlBlock ? toBuffer(opts.controlBlock, 'controlBlock') : Htlc.controlBlockFor(claimBuf, refundBuf, refundBuf);
    const psbt = new bitcoin.Psbt({ network });
    psbt.setLocktime(lock);
    psbt.addInput({
      hash: tx.getId(),
      index: vout,
      sequence: BIP125_SEQUENCE_LOCKTIME_ONLY,
      witnessUtxo: { script: out.script, value: BigInt(inputSats) },
      ...taprootPsbtInputFields({
        tapInternalKey: TAPROOT_INTERNAL_NUMS,
        script: refundBuf,
        controlBlock,
        leafVersion: bip341.LEAF_VERSION_TAPSCRIPT
      })
    });
    psbt.addOutput({ address: String(opts.destinationAddress || '').trim(), value: BigInt(destSats) });
    return { psbt, claimScript: claimBuf, refundScript: refundBuf, vout, inputSats, destSats, fee, locktime: lock };
  }

  /**
   * Sign a refund bundle with the refunder's key; witness `[schnorr_sig, script, control_block]`.
   * @param {Object} bundle from {@link Htlc.prepareRefundPsbt}
   * @param {Buffer|string} priv32
   * @returns {{ txHex: string, txid: string }}
   */
  static signRefund (bundle, priv32) {
    if (!bundle || !bundle.psbt) throw new Error('Invalid PSBT bundle.');
    const priv = toBuffer(priv32, 'priv32');
    if (priv.length !== 32) throw new Error('Buyer private key must be 32 bytes.');
    return signLeafAndExtract(bundle.psbt, priv, []);
  }

  /**
   * The 32-byte witness item whose SHA256 is `paymentHash`.
   * @param {Array<Buffer|string>|undefined} witness
   * @param {Buffer|string} paymentHash32
   * @returns {Buffer|null}
   */
  static extractPreimageFromWitness (witness, paymentHash32) {
    let want;
    try {
      want = toBuffer(paymentHash32);
    } catch (_) {
      return null;
    }
    if (want.length !== 32) return null;
    for (const item of Array.isArray(witness) ? witness : []) {
      let buf;
      try {
        buf = toBuffer(item);
      } catch (_) {
        continue;
      }
      if (buf.length !== 32) continue;
      if (sha256(buf).equals(want)) return Buffer.from(buf);
    }
    return null;
  }

  /**
   * Scan a claim transaction for the preimage (the content key for sealed sales).
   * @param {(string|Transaction)} txHexOrTx Raw hex, or a bitcoinjs-lib transaction
   * @param {string|Buffer} paymentHashHex
   * @returns {{ ok: boolean, preimage32: (Buffer|undefined), preimageHex: (string|undefined), vin: (number|undefined), error: (string|undefined) }}
   */
  static extractPreimage (txHexOrTx, paymentHashHex) {
    let tx;
    try {
      tx = typeof txHexOrTx === 'string'
        ? bitcoin.Transaction.fromHex(String(txHexOrTx).trim())
        : txHexOrTx;
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'invalid tx' };
    }
    if (!tx || !Array.isArray(tx.ins)) return { ok: false, error: 'invalid transaction' };
    const hashHex = Buffer.isBuffer(paymentHashHex)
      ? paymentHashHex.toString('hex')
      : String(paymentHashHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hashHex)) return { ok: false, error: 'paymentHashHex must be 64 hex chars' };
    for (let vin = 0; vin < tx.ins.length; vin++) {
      const input = tx.ins[vin];
      const preimage = Htlc.extractPreimageFromWitness(input && input.witness, hashHex);
      if (preimage) return { ok: true, preimage32: preimage, preimageHex: preimage.toString('hex'), vin };
    }
    return { ok: false, error: 'preimage not found in claim witnesses' };
  }

  /**
   * @param {number} tipHeight
   * @param {number} refundLocktimeHeight
   * @returns {boolean} the refund leaf is spendable at `tipHeight`
   */
  /**
   * Fee for a claim or refund. An explicit `feeSats` wins. Otherwise
   * `feerate` (sat/vB) times the measured 162 vB claim, plus 8 vB for each
   * level the spent leaf sits below the two-leaf tree (a `controlBlock`
   * longer than 65 bytes: the cooperative escrow's claim is one level
   * deeper). With neither, {@link Htlc.DEFAULT_FEE_SATS}.
   * @param {Object} [opts]
   * @param {number} [opts.feeSats]
   * @param {number} [opts.feerate]
   * @param {Buffer|string} [opts.controlBlock] control block of the leaf spent
   * @param {number} [opts.extraWitnessBytes] witness bytes beyond the claim's (a second signature)
   * @returns {number}
   */
  static spendFeeSats (opts = {}) {
    if (opts.feeSats != null && opts.feeSats !== '') {
      const fee = Math.round(Number(opts.feeSats));
      if (!Number.isFinite(fee) || fee < 1) throw new Error('feeSats must be a positive integer');
      return fee;
    }
    if (opts.feerate != null && opts.feerate !== '') {
      const rate = Number(opts.feerate);
      const base = Htlc.claimFeeSats(rate);
      let cbLen = 0;
      if (opts.controlBlock) {
        cbLen = Buffer.isBuffer(opts.controlBlock)
          ? opts.controlBlock.length
          : String(opts.controlBlock).length / 2;
      }
      const extraWitness = Math.max(0, cbLen - 65) + Math.max(0, Number(opts.extraWitnessBytes) || 0);
      const extraVbytes = Math.ceil(extraWitness / 4);
      return extraVbytes ? Math.ceil(rate * (HTLC_CLAIM_MEASURED_VBYTES + extraVbytes)) : base;
    }
    return DEFAULT_FEE_SATS;
  }

  /**
   * Claim fee at `feerate` sat/vB on the measured claim size.
   * @param {number} feerate
   * @returns {number}
   */
  static claimFeeSats (feerate) {
    const rate = Number(feerate);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('feerate must be positive');
    return Math.ceil(rate * HTLC_CLAIM_MEASURED_VBYTES);
  }

  /**
   * Dust the claim output must leave. A taproot destination is 330 sats;
   * anything else stays at the legacy 546.
   * @param {string} [address]
   * @returns {number}
   */
  static dustForAddress (address) {
    const addr = String(address || '').trim();
    if (!addr) return DUST_SATS;
    try {
      const decoded = bitcoin.address.fromBech32(addr);
      if (decoded.version === 1) return HTLC_P2TR_DUST_SATS;
    } catch (_) { /* legacy or unknown */ }
    return DUST_SATS;
  }

  /**
   * Smallest document HTLC at `feerate`. Never under {@link HTLC_MINIMUM_SATS}.
   * A taproot payout needs `dust + feerate × measured vbytes`.
   * @param {number} feerate sat/vB
   * @param {string} [address] destination; omitted means taproot
   * @returns {number}
   */
  static minimumForFeerate (feerate, address) {
    const dust = address ? Htlc.dustForAddress(address) : HTLC_P2TR_DUST_SATS;
    return Math.max(HTLC_MINIMUM_SATS, dust + Htlc.claimFeeSats(feerate));
  }

  /**
   * Blocks the buyer must leave between the tip and the refund lock:
   * confirmations + claim room + margin.
   * @returns {number}
   */
  static minimumLockBlocks () {
    return HTLC_CLAIM_CONFIRMATIONS + HTLC_CLAIM_SAFETY_BLOCKS + HTLC_CLAIM_LOCK_MARGIN_BLOCKS;
  }

  /**
   * Why a seller claim is refused, or null when it may be built.
   * The funding transaction needs `c` confirmations, and the tip must be at
   * least `d` blocks before the refund lock.
   * @param {Object} opts
   * @param {number} opts.tipHeight
   * @param {number} opts.refundLocktime
   * @param {number} opts.confirmations
   * @returns {string|null}
   */
  static claimRefusal (opts = {}) {
    const tip = Math.floor(Number(opts.tipHeight));
    const lock = Math.floor(Number(opts.refundLocktime));
    const confirmations = Math.floor(Number(opts.confirmations));
    if (!Number.isFinite(tip) || !Number.isFinite(lock)) return 'tip and refund lock are required to claim';
    if (!(confirmations >= HTLC_CLAIM_CONFIRMATIONS)) {
      return `funding needs ${HTLC_CLAIM_CONFIRMATIONS} confirmation before the seller claims`;
    }
    if (lock - tip < HTLC_CLAIM_SAFETY_BLOCKS) {
      return `claim is inside ${HTLC_CLAIM_SAFETY_BLOCKS} blocks of the refund lock`;
    }
    return null;
  }

  static refundMature (tipHeight, refundLocktimeHeight) {
    const tip = Math.round(Number(tipHeight));
    const lock = Math.round(Number(refundLocktimeHeight));
    if (!Number.isFinite(tip) || !Number.isFinite(lock) || lock < 1) return false;
    return tip >= lock;
  }

  /**
   * Rebuild a buyer-bound HTLC and check a seller-advertised address against
   * it. A seller-supplied address is never authoritative without a match.
   * @param {Object} opts constructor settings, plus:
   * @param {string} [opts.paymentAddress] seller-advertised address
   * @returns {Object} `{ ok: true, htlc }` or `{ ok: false, error, expectedAddress, htlc }`
   */
  static validateOffer (opts = {}) {
    let htlc;
    try {
      htlc = new Htlc(opts);
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
    const offered = opts.paymentAddress != null ? String(opts.paymentAddress).trim() : '';
    if (offered && offered !== htlc.address) {
      return {
        ok: false,
        error: 'Seller HTLC paymentAddress does not match buyer-bound P2TR script — refusing to fund',
        expectedAddress: htlc.address,
        htlc
      };
    }
    return { ok: true, htlc };
  }
}

Htlc.DUST_SATS = DUST_SATS;
Htlc.DEFAULT_FEE_SATS = DEFAULT_FEE_SATS;
Htlc.P2TR_DUST_SATS = HTLC_P2TR_DUST_SATS;
Htlc.CLAIM_MEASURED_VBYTES = HTLC_CLAIM_MEASURED_VBYTES;
Htlc.CLAIM_CONFIRMATIONS = HTLC_CLAIM_CONFIRMATIONS;
Htlc.CLAIM_SAFETY_BLOCKS = HTLC_CLAIM_SAFETY_BLOCKS;

module.exports = Htlc;
module.exports.Htlc = Htlc;
