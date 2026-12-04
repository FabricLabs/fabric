'use strict';

/**
 * Download a public magnet or `.torrent` onto the local disk.
 *
 * BitTorrent is the ingress transport. aria2c does the swarm work; this
 * module does not speak the BitTorrent wire protocol and does not publish
 * anything to Fabric. Callers place the files, then build a Directory market
 * tree if they want peers to buy Fabric chunks with Bitcoin.
 *
 * @fileoverview Magnet and torrent file download via aria2c.
 * @module functions/torrentFetch
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { parseMagnet, safeFileName } = require('./magnet');

/**
 * @param {string} name
 * @returns {string|null}
 */
function resolveBinary (name) {
  const pathEnv = process.env.PATH || '';
  const parts = pathEnv.split(path.delimiter);
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const candidate = path.join(parts[i], name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) { /* next */ }
  }
  return null;
}

/**
 * @returns {string|null} absolute path to aria2c
 */
function findAria2 () {
  return resolveBinary(process.platform === 'win32' ? 'aria2c.exe' : 'aria2c');
}

/**
 * argv for one single-file (or metadata-named) aria2c run. No shell.
 * @param {object} opts
 * @param {string} opts.binary
 * @param {string} opts.source magnet URI or `.torrent` path
 * @param {string} opts.directory download directory (must already exist)
 * @param {string} [opts.filename] `--out` for a single-file swarm
 * @param {number} [opts.seedSeconds=0] seed after the download, then exit
 * @param {boolean} [opts.force=false] overwrite an existing file
 * @returns {string[]}
 */
function aria2Args (opts = {}) {
  if (!opts.binary) throw new Error('aria2c binary is required');
  if (!opts.source) throw new Error('magnet or torrent source is required');
  if (!opts.directory) throw new Error('download directory is required');
  const seed = opts.seedSeconds == null ? 0 : Number(opts.seedSeconds);
  if (!Number.isFinite(seed) || seed < 0) throw new Error('seedSeconds must be >= 0');
  const args = [
    opts.binary,
    `--dir=${opts.directory}`,
    `--seed-time=${seed === 0 ? 0 : Math.max(1, Math.ceil(seed / 60))}`,
    '--bt-stop-timeout=600',
    '--summary-interval=10',
    '--console-log-level=notice',
    '--bt-save-metadata=true',
    `--allow-overwrite=${opts.force ? 'true' : 'false'}`,
    `--auto-file-renaming=${opts.force ? 'false' : 'true'}`
  ];
  if (opts.filename) args.push(`--out=${safeFileName(opts.filename)}`);
  args.push(String(opts.source));
  return args;
}

/**
 * @param {string[]} args aria2 argv including the binary
 * @returns {Promise<{ code: number }>}
 */
function runAria2 (args) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code: 0 });
      else reject(new Error(`aria2c exited ${code}`));
    });
  });
}

/**
 * Fetch one magnet or torrent file into `directory`.
 * @param {object} opts
 * @param {string} [opts.magnet]
 * @param {string} [opts.torrent] path to a `.torrent` file
 * @param {string} opts.directory
 * @param {string} [opts.filename]
 * @param {number} [opts.seedSeconds]
 * @param {boolean} [opts.force]
 * @param {number} [opts.exactLength] when the file is already this size, skip
 * @param {string} [opts.binary] override aria2c
 * @returns {Promise<{ directory: string, filePath: (string|null), skipped: boolean, args: string[] }>}
 */
async function fetchMagnet (opts = {}) {
  if (opts.magnet && opts.torrent) throw new Error('pass a magnet or a torrent file, not both');
  let source = opts.torrent ? path.resolve(String(opts.torrent)) : null;
  let filename = opts.filename || null;
  let exactLength = opts.exactLength == null ? null : Number(opts.exactLength);
  if (opts.magnet) {
    const parsed = parseMagnet(opts.magnet);
    source = parsed.raw;
    if (!filename && parsed.displayName) filename = parsed.displayName;
    if (exactLength == null && parsed.exactLength != null) exactLength = parsed.exactLength;
  }
  if (!source) throw new Error('magnet or torrent file is required');
  if (opts.torrent && !fs.existsSync(source)) throw new Error(`torrent file not found: ${source}`);
  const directory = path.resolve(String(opts.directory || ''));
  if (!directory) throw new Error('download directory is required');
  fs.mkdirSync(directory, { recursive: true });
  const filePath = filename ? path.join(directory, safeFileName(filename)) : null;
  if (filePath && !opts.force && exactLength != null && fs.existsSync(filePath)) {
    const size = fs.statSync(filePath).size;
    if (size === exactLength) {
      return { directory, filePath, skipped: true, args: [] };
    }
  }
  const binary = opts.binary || findAria2();
  if (!binary) {
    throw new Error('aria2c is not on PATH. Install it (`brew install aria2` or `apt install aria2`) to fetch magnets. Fabric does not embed a BitTorrent client.');
  }
  const args = aria2Args({
    binary,
    source,
    directory,
    filename,
    seedSeconds: opts.seedSeconds,
    force: opts.force
  });
  await runAria2(args);
  return { directory, filePath, skipped: false, args };
}

module.exports = {
  resolveBinary,
  findAria2,
  aria2Args,
  fetchMagnet
};
