'use strict';

/**
 * Field names whose values are secret wherever they appear in a settings tree.
 * @type {RegExp}
 */
const SECRET_FIELD = /^(seed|mnemonic|xprv|tprv|passphrase|password|rpcpassword|rpcauth|private|privatekey|privkey|secret|token|admintoken|clienttoken|wif)$/i;

/** Extended private keys and WIFs that turn up under other names. */
const SECRET_VALUE = /^(?:[xt]prv[1-9A-HJ-NP-Za-km-z]{20,}|[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51})$/;

const REDACTED = '[redacted]';

/**
 * `JSON.stringify` replacer that masks secret fields and values.
 * @param {string} key
 * @param {*} value
 * @returns {*}
 */
function secretReplacer (key, value) {
  if (value == null || value === '') return value;
  if (key && SECRET_FIELD.test(key)) return REDACTED;
  if (typeof value === 'string' && SECRET_VALUE.test(value.trim())) return REDACTED;
  return value;
}

/**
 * JSON text of `value` with seeds, extended private keys, passwords, and
 * tokens replaced by `[redacted]`. For showing settings to an operator.
 * @param {*} value
 * @param {number|string} [space]
 * @returns {string}
 */
function stringifyRedacted (value, space) {
  return JSON.stringify(value, secretReplacer, space);
}

module.exports = {
  REDACTED,
  SECRET_FIELD,
  secretReplacer,
  stringifyRedacted
};
