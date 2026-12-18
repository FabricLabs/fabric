'use strict';

/**
 * Typed bodies of the V1 swap family. One opcode per body; every body is signed by its
 * `author` through the signature scheme registry. Layouts are exact (see
 * {@link Body}) and are never extended by appending: a changed layout gets a new
 * opcode.
 *
 * Zero values: where a layout has no optional fields, "not applicable" is the zero value
 * (`paymentHash` all zero, `refundLockHeight` 0, empty invoice). {@link validate} states which
 * combinations are legal.
 *
 * @module types/swap/bodies
 */

const {
  SWAP_AD_TYPE,
  SWAP_REQUEST_TYPE,
  SWAP_AGREEMENT_TYPE,
  SWAP_FUNDED_TYPE,
  SWAP_CANCEL_TYPE,
  SWAP_COOP_TYPE,
  SWAP_ADVISORY_TYPE
} = require('../../constants');
const Body = require('../body');

const NETWORKS = Object.freeze(['regtest', 'signet', 'testnet', 'mainnet']);
const ASSETS = Object.freeze(['btc', 'lbtc']);
const SIDES = Object.freeze(['ask', 'bid']);
const CANCEL_REASONS = Object.freeze(['declined', 'expired', 'policy', 'error', 'cancelled']);
const ADVISORY_CODES = Object.freeze(['unreliable', 'badTerms', 'spam', 'fraud']);
const MAX_AD_ENTRIES = 8;
const MAX_INVOICE_BYTES = 2048;
const MAX_PSBT_BYTES = 20000;
const MAX_ADVISORY_TEXT = 256;
const ZERO32 = Buffer.alloc(32);

const adEntry = [
  { name: 'slot', type: 'u8' },
  { name: 'asset', type: 'enum', values: ASSETS },
  { name: 'side', type: 'enum', values: SIDES },
  { name: 'premiumPpm', type: 'i32' },
  { name: 'feeSats', type: 'u64' },
  { name: 'minSats', type: 'u64' },
  { name: 'maxSats', type: 'u64' },
  { name: 'prepaySats', type: 'u64' },
  { name: 'refundLockBlocks', type: 'u32' }
];

const SwapAd = new Body({
  name: 'SwapAd',
  opcode: SWAP_AD_TYPE,
  tag: 'Fabric/Swap/v1/SwapAd',
  author: 'author',
  fields: [
    { name: 'marketId', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'network', type: 'enum', values: NETWORKS },
    { name: 'createdAt', type: 'u64' },
    { name: 'expiresAt', type: 'u64' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'entries', type: 'list', max: MAX_AD_ENTRIES, key: 'slot', of: adEntry },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapRequest = new Body({
  name: 'SwapRequest',
  opcode: SWAP_REQUEST_TYPE,
  tag: 'Fabric/Swap/v1/SwapRequest',
  author: 'author',
  fields: [
    { name: 'marketId', type: 'bytes32' },
    { name: 'adId', type: 'bytes32' },
    { name: 'slot', type: 'u8' },
    { name: 'author', type: 'bytes32' },
    { name: 'htlcKey', type: 'bytes32' },
    { name: 'nodeId', type: 'bytes', max: 33 },
    { name: 'side', type: 'enum', values: SIDES },
    { name: 'premiumPpm', type: 'i32' },
    { name: 'amountSats', type: 'u64' },
    { name: 'channelId', type: 'u64' },
    { name: 'createdAt', type: 'u64' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'paymentHash', type: 'bytes32' },
    { name: 'refundLockHeight', type: 'u32' },
    { name: 'invoice', type: 'string', max: MAX_INVOICE_BYTES },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapAgreement = new Body({
  name: 'SwapAgreement',
  opcode: SWAP_AGREEMENT_TYPE,
  tag: 'Fabric/Swap/v1/SwapAgreement',
  author: 'author',
  fields: [
    { name: 'marketId', type: 'bytes32' },
    { name: 'requestId', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'htlcKey', type: 'bytes32' },
    { name: 'createdAt', type: 'u64' },
    { name: 'paymentHash', type: 'bytes32' },
    { name: 'refundLockHeight', type: 'u32' },
    { name: 'invoice', type: 'string', max: MAX_INVOICE_BYTES },
    { name: 'prepayInvoice', type: 'string', max: MAX_INVOICE_BYTES },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapFunded = new Body({
  name: 'SwapFunded',
  opcode: SWAP_FUNDED_TYPE,
  tag: 'Fabric/Swap/v1/SwapFunded',
  author: 'author',
  fields: [
    { name: 'requestId', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'txid', type: 'bytes32' },
    { name: 'vout', type: 'u32' },
    { name: 'amountSats', type: 'u64' },
    { name: 'scriptPubKey', type: 'bytes', max: 64 },
    { name: 'createdAt', type: 'u64' },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapCancel = new Body({
  name: 'SwapCancel',
  opcode: SWAP_CANCEL_TYPE,
  tag: 'Fabric/Swap/v1/SwapCancel',
  author: 'author',
  fields: [
    { name: 'swapId', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'reason', type: 'enum', values: CANCEL_REASONS },
    { name: 'createdAt', type: 'u64' },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapCoop = new Body({
  name: 'SwapCoop',
  opcode: SWAP_COOP_TYPE,
  tag: 'Fabric/Swap/v1/SwapCoop',
  author: 'author',
  fields: [
    { name: 'requestId', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'refundPsbt', type: 'bytes', max: MAX_PSBT_BYTES },
    { name: 'createdAt', type: 'u64' },
    { name: 'sig', type: 'sig' }
  ]
});

const SwapAdvisory = new Body({
  name: 'SwapAdvisory',
  opcode: SWAP_ADVISORY_TYPE,
  tag: 'Fabric/Swap/v1/SwapAdvisory',
  author: 'author',
  fields: [
    { name: 'marketId', type: 'bytes32' },
    { name: 'subject', type: 'bytes32' },
    { name: 'author', type: 'bytes32' },
    { name: 'code', type: 'enum', values: ADVISORY_CODES },
    { name: 'text', type: 'string', max: MAX_ADVISORY_TEXT },
    { name: 'createdAt', type: 'u64' },
    { name: 'sig', type: 'sig' }
  ]
});

const BODIES = Object.freeze({ SwapAd, SwapRequest, SwapAgreement, SwapFunded, SwapCancel, SwapCoop, SwapAdvisory });
const byOpcode = new Map(Object.values(BODIES).map((body) => [body.opcode, body]));
/** Bodies that may travel as opt-in public gossip. Every other body goes to one peer only. */
const PUBLIC = Object.freeze([SWAP_AD_TYPE, SWAP_ADVISORY_TYPE]);

/**
 * Semantic checks beyond the layout. The L1 giver supplies `paymentHash`, `refundLockHeight`
 * and `invoice`; the other party sends the zero values.
 * @param {string} name Body name.
 * @param {object} fields Decoded fields.
 * @returns {Object} `{ ok, error }`; `error` is set when `ok` is false.
 */
function validate (name, fields) {
  const hasTerms = (f) => !f.paymentHash.equals(ZERO32) || f.refundLockHeight !== 0 || f.invoice !== '';
  const fullTerms = (f) => !f.paymentHash.equals(ZERO32) && f.refundLockHeight > 0 && f.invoice !== '';
  switch (name) {
    case 'SwapAd': {
      if (fields.expiresAt <= fields.createdAt) return { ok: false, error: 'expiresAt must follow createdAt' };
      if (!fields.entries.length) return { ok: false, error: 'an ad needs an entry' };
      for (const e of fields.entries) {
        if (e.maxSats < e.minSats) return { ok: false, error: 'maxSats below minSats' };
        if (e.prepaySats > e.minSats) return { ok: false, error: 'prepaySats above minSats' };
      }
      return { ok: true };
    }
    case 'SwapRequest': {
      if (fields.amountSats <= 0n) return { ok: false, error: 'amountSats must be positive' };
      if (fields.nodeId.length !== 33) return { ok: false, error: 'nodeId must be 33 bytes' };
      // A take on a bid means the taker gives L1 and so supplies the terms; on an ask it does not.
      if (fields.side === 'bid') return fullTerms(fields) ? { ok: true } : { ok: false, error: 'a take on a bid carries terms' };
      return hasTerms(fields) ? { ok: false, error: 'a take on an ask carries no terms' } : { ok: true };
    }
    case 'SwapAgreement':
      if (fields.prepayInvoice !== '' && fields.invoice === '') return { ok: false, error: 'prepay without terms' };
      if (hasTerms(fields) && !fullTerms(fields)) return { ok: false, error: 'incomplete terms' };
      return { ok: true };
    case 'SwapFunded':
      if (fields.amountSats <= 0n) return { ok: false, error: 'amountSats must be positive' };
      if (fields.scriptPubKey.length === 0) return { ok: false, error: 'scriptPubKey required' };
      return { ok: true };
    case 'SwapCoop':
      return fields.refundPsbt.length > 0 ? { ok: true } : { ok: false, error: 'refundPsbt required' };
    default:
      return { ok: true };
  }
}

module.exports = Object.assign({
  NETWORKS,
  ASSETS,
  SIDES,
  CANCEL_REASONS,
  ADVISORY_CODES,
  MAX_AD_ENTRIES,
  BODIES,
  byOpcode,
  PUBLIC,
  validate
}, BODIES);
