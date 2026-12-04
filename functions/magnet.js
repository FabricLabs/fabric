'use strict';

/**
 * Magnet URIs for public BitTorrent swarms.
 *
 * Parsing and formatting only. Fetching is {@link module:functions/torrentFetch}.
 * A magnet is an ingress pointer: once the bytes are on disk, Fabric sells
 * chunks by their document tree, not by this infohash.
 *
 * @fileoverview Magnet URI parse and format.
 * @module functions/magnet
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * @param {string} value
 * @returns {string|null} lowercase hex
 * @private
 */
function infoHashFromHex (value) {
  const hex = String(value || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hex)) return null;
  return hex;
}

/**
 * BitTorrent base32 (RFC 4648, no padding required) of a 20-byte infohash.
 * @param {string} value
 * @returns {string|null} lowercase hex
 * @private
 */
function infoHashFromBase32 (value) {
  const text = String(value || '').trim().toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{32}$/.test(text)) return null;
  let bits = 0;
  let acc = 0;
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(text.charAt(i));
    if (idx < 0) return null;
    acc = (acc << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  if (out.length !== 20) return null;
  return Buffer.from(out).toString('hex');
}

/**
 * @param {string} infoHash lowercase 40-hex
 * @returns {string} 32-character base32
 */
function infoHashToBase32 (infoHash) {
  const hex = infoHashFromHex(infoHash);
  if (!hex) throw new Error('infohash must be 40 hex characters');
  const bytes = Buffer.from(hex, 'hex');
  let bits = 0;
  let acc = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/**
 * `urn:btih:` from one exact-topic value.
 * @param {string} xt
 * @returns {string|null}
 * @private
 */
function infoHashFromExactTopic (xt) {
  const topic = String(xt || '').trim();
  const match = /^urn:btih:([0-9a-zA-Z]+)$/i.exec(topic);
  if (!match) return null;
  const token = match[1];
  return infoHashFromHex(token) || infoHashFromBase32(token);
}

/**
 * A display name safe to use as a single path segment.
 * @param {string} name
 * @returns {string}
 */
function safeFileName (name) {
  const base = String(name || '').replace(/[\0/\\]/g, '').trim();
  const cleaned = base.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download';
  return cleaned.slice(0, 200);
}

/**
 * @param {string} uri
 * @returns {{
 *   infoHash: string,
 *   displayName: (string|null),
 *   exactLength: (number|null),
 *   trackers: string[],
 *   webSeeds: string[],
 *   raw: string
 * }}
 */
function parseMagnet (uri) {
  const raw = String(uri || '').trim().replace(/&amp;/g, '&');
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw new Error('magnet URI is not a URL');
  }
  if (url.protocol !== 'magnet:') throw new Error('not a magnet URI');
  const topics = url.searchParams.getAll('xt');
  let infoHash = null;
  let sawV2 = false;
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i];
    if (/^urn:btmh:/i.test(topic)) sawV2 = true;
    if (!infoHash) infoHash = infoHashFromExactTopic(topic);
  }
  if (!infoHash) {
    throw new Error(sawV2
      ? 'BitTorrent v2 multihash magnets are not fetched here'
      : 'magnet is missing a urn:btih infohash');
  }
  const display = url.searchParams.get('dn');
  const length = url.searchParams.get('xl');
  let exactLength = null;
  if (length != null && length !== '') {
    const n = Number(length);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('magnet xl is not a byte length');
    exactLength = n;
  }
  return {
    infoHash,
    displayName: display ? safeFileName(display) : null,
    exactLength,
    trackers: url.searchParams.getAll('tr').filter(Boolean),
    webSeeds: url.searchParams.getAll('ws').filter(Boolean),
    raw
  };
}

/**
 * @param {object} parts
 * @param {string} parts.infoHash
 * @param {string} [parts.displayName]
 * @param {number} [parts.exactLength]
 * @param {string[]} [parts.trackers]
 * @param {string[]} [parts.webSeeds]
 * @param {boolean} [parts.base32]
 * @returns {string}
 */
function formatMagnet (parts = {}) {
  const hex = infoHashFromHex(parts.infoHash);
  if (!hex) throw new Error('infohash must be 40 hex characters');
  const topic = parts.base32 === true ? infoHashToBase32(hex) : hex;
  const params = [`xt=urn:btih:${topic}`];
  if (parts.displayName) params.push(`dn=${encodeURIComponent(safeFileName(parts.displayName))}`);
  if (parts.exactLength != null) {
    const n = Number(parts.exactLength);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('exactLength must be a byte length');
    params.push(`xl=${n}`);
  }
  const trackers = Array.isArray(parts.trackers) ? parts.trackers : [];
  for (let i = 0; i < trackers.length; i++) {
    params.push(`tr=${encodeURIComponent(String(trackers[i]))}`);
  }
  const seeds = Array.isArray(parts.webSeeds) ? parts.webSeeds : [];
  for (let i = 0; i < seeds.length; i++) {
    params.push(`ws=${encodeURIComponent(String(seeds[i]))}`);
  }
  return `magnet:?${params.join('&')}`;
}

module.exports = {
  parseMagnet,
  formatMagnet,
  infoHashToBase32,
  safeFileName
};
