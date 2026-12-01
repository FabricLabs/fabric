#!/usr/bin/env node
'use strict';

/**
 * Fetch a public magnet or `.torrent`, and optionally publish the files as a
 * Fabric Directory.
 *
 * BitTorrent only moves the bytes onto this machine (aria2c). `--publish`
 * writes a Document Library: a Directory of files and nested directories.
 * Each file is a Fabric document tree of chunks. Peers find and buy those
 * chunks with Bitcoin. The torrent infohash is not a payment hash.
 *
 * Bitcoin chain magnets (`list`, `fetch --bitcoin`) land in the Bitcoin Core
 * datadir: AssumeUTXO snapshots under `utxo-snapshots/`, and the 2014
 * `bootstrap.dat` at the datadir root for `-loadblock`. They are not copied
 * into `blocks/`.
 *
 *   node scripts/fetch-magnet.js list
 *   node scripts/fetch-magnet.js fetch --bitcoin utxo-935000
 *   node scripts/fetch-magnet.js fetch --bitcoin utxo-935000 --publish
 *   node scripts/fetch-magnet.js fetch --magnet 'magnet:?xt=urn:btih:…' --dir ./incoming --publish
 *   node scripts/fetch-magnet.js publish ./incoming --rate 716
 *   node scripts/fetch-magnet.js serve <directory>
 */

require('../types/environment').loadFabricHomeEnv();

const fs = require('fs');
const path = require('path');

function bitcoinChainCatalog () {
  const file = path.join(__dirname, '../.local/functions/bitcoinChainMagnets.js');
  if (!fs.existsSync(file)) {
    throw new Error('Bitcoin chain magnets are a local catalog at .local/functions/bitcoinChainMagnets.js');
  }
  return require(file);
}
const { hashFile } = require('../types/directory');
const Filesystem = require('../types/filesystem');
const { parseMagnet } = require('../functions/magnet');
const { aria2Args, fetchMagnet, findAria2 } = require('../functions/torrentFetch');
const { fabricHomeDir } = require('../types/environment');

function printHelp () {
  console.log(`Usage: node scripts/fetch-magnet.js <command> [options]

  list                         Bitcoin chain magnets
  fetch                        Download a magnet or .torrent
  publish <path>               Index a file or directory already on disk
  serve <directory>            Serve a filesystem whose state message is already staged

fetch:
  --bitcoin <id>               Catalog id (see list). The default id is the local catalog's default
  --magnet <uri>               Any public magnet
  --torrent <file>             A .torrent file
  --datadir <dir>              Bitcoin Core datadir (BITCOIN_DATADIR, else the platform default)
  --dir <dir>                  Download directory for --magnet / --torrent
  --publish                    Write the Fabric Document Library under ~/.fabric/libraries
  --serve                      With --publish, keep a local peer up to sell the chunks
  --rate <sats>                Sats per Fabric chunk (0 = free). Priced chunks must be at least the HTLC minimum
  --dry-run                    Print the magnet, placement, and aria2c command
  --force                      Overwrite an existing file
  --seed-seconds <n>           Seed after download (default 0, then aria2c exits)
  --port <n>                   Fabric listen port when --serve (default FABRIC_PORT or 7777)
  --peers <a,b>                Fabric seeds when --serve

Bitcoin snapshots are loaded with loadtxoutset after headers sync. Core
accepts a snapshot only when that build's assumeutxo hash matches the file.
`);
}

/**
 * @param {string[]} argv
 * @returns {object}
 */
function parseArgv (argv) {
  const out = {
    command: argv[0] || '',
    positionals: [],
    help: false,
    bitcoin: null,
    magnet: null,
    torrent: null,
    datadir: null,
    dir: null,
    publish: false,
    serve: false,
    rate: null,
    dryRun: false,
    force: false,
    seedSeconds: 0,
    port: null,
    peers: null
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--publish') out.publish = true;
    else if (arg === '--serve') out.serve = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--bitcoin') out.bitcoin = String(argv[++i] || '');
    else if (arg === '--magnet') out.magnet = String(argv[++i] || '');
    else if (arg === '--torrent') out.torrent = String(argv[++i] || '');
    else if (arg === '--datadir') out.datadir = String(argv[++i] || '');
    else if (arg === '--dir') out.dir = String(argv[++i] || '');
    else if (arg === '--rate') {
      const value = argv[++i];
      if (value == null || String(value).startsWith('--')) throw new Error('--rate needs a number of sats');
      out.rate = value;
    }
    else if (arg === '--seed-seconds') out.seedSeconds = Number(argv[++i]);
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--peers') {
      out.peers = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      out.positionals.push(arg);
    }
  }
  return out;
}

function formatArgv (args) {
  return args.map((arg) => {
    const text = String(arg);
    if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
    return `'${text.replace(/'/g, `'\\''`)}'`;
  }).join(' ');
}

function printCatalog () {
  const { BITCOIN_CHAIN_MAGNETS, DEFAULT_BITCOIN_CHAIN_ID } = bitcoinChainCatalog();
  console.log('id\tnetwork\theight\tkind\tcore\tinfohash');
  for (let i = 0; i < BITCOIN_CHAIN_MAGNETS.length; i++) {
    const entry = BITCOIN_CHAIN_MAGNETS[i];
    console.log([
      entry.id,
      entry.network,
      entry.height,
      entry.kind,
      entry.coreAssumeUtxo ? 'yes' : 'no',
      entry.infoHash
    ].join('\t'));
  }
  console.log('');
  console.log(`default: ${DEFAULT_BITCOIN_CHAIN_ID}`);
  console.log('Snapshots go in <datadir>/[chain/]utxo-snapshots/. bootstrap-317000 goes in <datadir>/bootstrap.dat.');
  console.log('BitTorrent stops at the file. --publish builds a Fabric Directory; peers buy its chunks with Bitcoin.');
}

/**
 * @param {object} args
 * @returns {{ source: object, directory: string, filename: (string|null), filePath: (string|null), hint: (string|null) }}
 */
function resolveFetch (args) {
  const selected = [args.bitcoin, args.magnet, args.torrent].filter(Boolean);
  if (selected.length > 1) throw new Error('pass one of --bitcoin, --magnet, or --torrent');
  if (args.bitcoin) {
    const { bitcoinDatadir, getBitcoinChainMagnet, placementFor } = bitcoinChainCatalog();
    const entry = getBitcoinChainMagnet(args.bitcoin);
    if (!entry) throw new Error(`unknown Bitcoin chain magnet ${args.bitcoin}`);
    const datadir = args.datadir ? path.resolve(args.datadir) : bitcoinDatadir();
    const placed = placementFor(entry, { datadir });
    return {
      source: { magnet: entry.magnet, exactLength: entry.exactLength || null, entry },
      directory: placed.directory,
      filename: entry.filename,
      filePath: placed.filePath,
      hint: null
    };
  }
  if (args.magnet) {
    const parsed = parseMagnet(args.magnet);
    const directory = path.resolve(args.dir || path.join(fabricHomeDir(), 'torrents', parsed.infoHash));
    const filename = parsed.displayName || parsed.infoHash;
    return {
      source: { magnet: parsed.raw, exactLength: parsed.exactLength },
      directory,
      filename,
      filePath: path.join(directory, filename),
      hint: null
    };
  }
  if (args.torrent) {
    const torrent = path.resolve(args.torrent);
    if (!fs.existsSync(torrent)) throw new Error(`torrent file not found: ${torrent}`);
    const directory = path.resolve(args.dir || path.join(fabricHomeDir(), 'torrents', path.basename(torrent, '.torrent')));
    return {
      source: { torrent },
      directory,
      filename: null,
      filePath: null,
      hint: null
    };
  }
  throw new Error('pass --bitcoin <id>, --magnet <uri>, or --torrent <file>');
}

/**
 * @param {object} entry
 * @param {string} filePath
 * @returns {Promise<void>}
 */
async function verifyCatalogFile (entry, filePath) {
  if (!entry || !filePath) return;
  if (entry.sha256) {
    const got = await hashFile(filePath, 'sha256');
    if (got !== entry.sha256) throw new Error(`sha256 mismatch for ${entry.id}: ${got}`);
  }
  if (entry.sha1) {
    const got = await hashFile(filePath, 'sha1');
    if (got !== entry.sha1) throw new Error(`sha1 mismatch for ${entry.id}: ${got}`);
  }
}

/**
 * Stage a downloaded file or directory on a Filesystem. The state message
 * commits the Directory root; the bytes stay the files themselves.
 * @param {string} target file or directory
 * @param {object} args
 * @param {object} [ingress]
 * @returns {Promise<string>} filesystem root
 */
async function publishPath (target, args, ingress) {
  const stat = fs.statSync(target);
  const root = stat.isDirectory() ? target : path.dirname(target);
  const filesystem = new Filesystem({ path: root, key: resolveKeySettings().key });
  await filesystem.start();
  const library = filesystem.stage(target, {
    rateSats: args.rate == null ? 0 : args.rate,
    directoryName: ingress && ingress.name ? ingress.name : undefined
  });
  console.log('[FABRIC:MAGNET] filesystem', root);
  console.log('[FABRIC:MAGNET] directory', library.directory.merkleRootHex, 'files', Object.keys(library.documents).length);
  if (args.serve) await serveFilesystem(filesystem, args);
  return root;
}

/**
 * @param {object} args
 * @returns {Promise<number>}
 */
async function fetchCommand (args) {
  const plan = resolveFetch(args);
  const binary = findAria2();
  const command = aria2Args({
    binary: binary || 'aria2c',
    source: plan.source.magnet || plan.source.torrent,
    directory: plan.directory,
    filename: plan.filename,
    seedSeconds: args.seedSeconds,
    force: args.force
  });
  console.log('[FABRIC:MAGNET] directory', plan.directory);
  if (plan.filePath) console.log('[FABRIC:MAGNET] file', plan.filePath);
  if (plan.source.entry) {
    console.log('[FABRIC:MAGNET] magnet', plan.source.entry.magnet);
    console.log('[FABRIC:MAGNET] infohash', plan.source.entry.infoHash);
    console.log('[FABRIC:MAGNET] source', plan.source.entry.source);
  }
  console.log('[FABRIC:MAGNET] aria2c', formatArgv(command));
  if (args.dryRun) return 0;
  const result = await fetchMagnet({
    magnet: plan.source.magnet,
    torrent: plan.source.torrent,
    directory: plan.directory,
    filename: plan.filename,
    exactLength: plan.source.exactLength,
    seedSeconds: args.seedSeconds,
    force: args.force
  });
  const landed = result.filePath && fs.existsSync(result.filePath) ? result.filePath : plan.directory;
  if (plan.source.entry && result.filePath && fs.existsSync(result.filePath)) {
    await verifyCatalogFile(plan.source.entry, result.filePath);
    console.log('[FABRIC:MAGNET] import');
    console.log(bitcoinChainCatalog().bitcoinImportHint(plan.source.entry, result.filePath));
  }
  if (args.publish) {
    const ingress = plan.source.entry
      ? { transport: 'bittorrent', infoHash: plan.source.entry.infoHash, name: plan.source.entry.id }
      : { transport: 'bittorrent', name: path.basename(landed) };
    await publishPath(result.filePath && fs.existsSync(result.filePath) ? result.filePath : plan.directory, args, ingress);
  }
  if (result.skipped) console.log('[FABRIC:MAGNET] already on disk');
  return 0;
}

function resolveKeySettings () {
  const { keySettingsFromEnv } = require('../types/key').Material;
  const fromEnv = keySettingsFromEnv(process.env);
  if (fromEnv) return { key: fromEnv, source: 'env' };
  try {
    const wallet = require('../types/key').loadIdentityFromWalletFile();
    if (wallet && wallet.xprv) return { key: { xprv: wallet.xprv }, source: 'wallet.json' };
  } catch (_) { /* no wallet */ }
  return { key: {}, source: 'ephemeral' };
}

/**
 * @param {import('../types/filesystem')} filesystem
 * @param {object} args
 * @returns {Promise<null>}
 */
async function serveFilesystem (filesystem, args) {
  const Peer = require('../types/peer');
  const { gossipRelayPeerSettings } = require('../types/network');
  const { resolveFabricPeerInterface } = require('../functions/fabricListenInterface');
  const library = filesystem.staged();
  if (!library) throw new Error('filesystem has nothing staged');
  const identity = resolveKeySettings();
  const envPort = Number(process.env.FABRIC_PORT);
  const port = Number.isFinite(args.port) && args.port > 0
    ? args.port
    : (Number.isFinite(envPort) && envPort > 0 ? envPort : 7777);
  const iface = resolveFabricPeerInterface({ interface: '0.0.0.0' });
  const settings = gossipRelayPeerSettings({
    port,
    interface: iface,
    peers: args.peers || [],
    key: identity.key,
    peersDb: path.join(fabricHomeDir(), 'library-peers'),
    serveLocalDocumentInventory: true,
    announceDocumentsOnPeerConnect: true,
    answerDocumentBids: true,
    autoFulfillDocumentRequests: false
  });
  const peer = new Peer(settings);
  peer.publishLibrary(library);
  peer.on('warning', (msg) => console.warn('[FABRIC:MAGNET]', msg));
  peer.on('error', (err) => console.error('[FABRIC:MAGNET]', err && err.message ? err.message : err));
  const stop = async (signal) => {
    console.log('[FABRIC:MAGNET] stopping', signal || '');
    try { await peer.stop(); } catch (err) {
      console.error('[FABRIC:MAGNET] stop', err && err.message ? err.message : err);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => { stop('SIGINT'); });
  process.on('SIGTERM', () => { stop('SIGTERM'); });
  await peer.start();
  console.log('[FABRIC:MAGNET] serving', library.directory.merkleRootHex, `on ${iface}:${port}`);
  console.log('[FABRIC:MAGNET] identity', identity.source);
  console.log('[FABRIC:MAGNET] chunks', Object.keys(library.documents).length, 'rate', library.rateSats);
  return new Promise(() => {});
}

async function main (argv) {
  const args = parseArgv(argv);
  if (args.help || !args.command) {
    printHelp();
    return 0;
  }
  if (args.command === 'list') {
    printCatalog();
    return 0;
  }
  if (args.command === 'fetch') return fetchCommand(args);
  if (args.command === 'publish') {
    const target = args.positionals[0];
    if (!target) throw new Error('publish needs a file or directory');
    await publishPath(path.resolve(target), args, null);
    return args.serve ? null : 0;
  }
  if (args.command === 'serve') {
    const directory = args.positionals[0];
    if (!directory) throw new Error('serve needs a filesystem directory');
    const filesystem = new Filesystem({ path: path.resolve(directory), key: resolveKeySettings().key });
    await filesystem.start();
    await serveFilesystem(filesystem, args);
    return null;
  }
  throw new Error(`unknown command ${args.command}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    if (typeof code === 'number') process.exit(code);
  }).catch((err) => {
    console.error('[FABRIC:MAGNET]', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  parseArgv,
  resolveFetch
};
