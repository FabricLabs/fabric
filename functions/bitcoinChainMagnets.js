'use strict';

/**
 * Public magnets for Bitcoin chain data, and where those files belong on disk.
 *
 * AssumeUTXO snapshots (`utxo-<height>.dat`) are loaded with `loadtxoutset`.
 * They are not `blocks/` files. The 2014 `bootstrap.dat` is imported with
 * `-loadblock`. Bitcoin Core checks an AssumeUTXO hash against the hashes
 * compiled into that build; a newer third-party snapshot is listed here and
 * still rejected by `loadtxoutset` until Core ships that hash.
 *
 * @fileoverview Bitcoin chain magnet catalog and datadir placement.
 * @module functions/bitcoinChainMagnets
 */

const os = require('os');
const path = require('path');

const { parseMagnet } = require('./magnet');

/** Newest mainnet snapshot whose height is recorded in Bitcoin Core chainparams. */
const DEFAULT_BITCOIN_CHAIN_ID = 'utxo-935000';

/**
 * Chain data directory under a Bitcoin Core datadir.
 * Same mapping as `Bitcoin.bitcoindChainDataDirSegment`.
 * @param {string} network
 * @returns {string} empty for mainnet
 */
function chainDataDirSegment (network) {
  const n = String(network || 'mainnet').toLowerCase();
  if (n === 'regtest' || n === 'playnet') return 'regtest';
  if (n === 'testnet' || n === 'testnet3') return 'testnet3';
  if (n === 'testnet4') return 'testnet4';
  if (n === 'testnet5') return 'testnet5';
  if (n === 'signet') return 'signet';
  return '';
}

/**
 * @param {object} partial
 * @returns {object}
 * @private
 */
function freezeEntry (partial) {
  const parsed = parseMagnet(partial.magnet);
  return Object.freeze(Object.assign({}, partial, {
    infoHash: parsed.infoHash,
    displayName: parsed.displayName
  }));
}

/**
 * Magnets checked against the public pages that publish them.
 * `coreAssumeUtxo` means the snapshot index cites a `chainparams.cpp`
 * assumeutxo entry for that height. The file hash is still Core's to accept.
 */
const BITCOIN_CHAIN_MAGNETS = [
  freezeEntry({
    id: 'utxo-935000',
    network: 'mainnet',
    height: 935000,
    kind: 'assumeutxo',
    filename: 'utxo-935000.dat',
    coreSince: 'v31.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:3492d082655d173d3459f7a5e454f3dd4ed0101b&dn=utxo-935000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d3737769caac16570f3456fb437106a562fc8eef/src/kernel/chainparams.cpp#L185-L190'
  }),
  freezeEntry({
    id: 'utxo-910000',
    network: 'mainnet',
    height: 910000,
    kind: 'assumeutxo',
    filename: 'utxo-910000.dat',
    coreSince: 'v30.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:7019437a2b1530624b100c0795cfc5f90b8322ca&dn=utxo-910000.dat&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d0f6d9953a15d7c7111d46dcb76ab2bb18e5dee3/src/kernel/chainparams.cpp#L184-L189'
  }),
  freezeEntry({
    id: 'utxo-880000',
    network: 'mainnet',
    height: 880000,
    kind: 'assumeutxo',
    filename: 'utxo-880000.dat',
    coreSince: 'v29.0',
    coreAssumeUtxo: true,
    sha256: '43b3b1ad6e1005ffc0ff49514d0ffcc3e3ce671cc8d02da7fa7bac5405f89de4',
    magnet: 'magnet:?xt=urn:btih:559bd78170502971e15e97d7572e4c824f033492&dn=utxo-880000.dat&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://github.com/bitcoin/bitcoin/pull/31969',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d360a6ef565f7f387c01075c36f567d5bb362ebf/src/kernel/chainparams.cpp#L195-L200'
  }),
  freezeEntry({
    id: 'utxo-840000',
    network: 'mainnet',
    height: 840000,
    kind: 'assumeutxo',
    filename: 'utxo-840000.dat',
    coreSince: 'v28.0',
    coreAssumeUtxo: true,
    exactLength: 9772098907,
    magnet: 'magnet:?xt=urn:btih:596c26cc709e213fdfec997183ff67067241440c&dn=utxo-840000.dat&xl=9772098907&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/e44d72b6480acb356f0a4793a76a5e2bc4e4118d/src/kernel/chainparams.cpp#L187-L192'
  }),
  freezeEntry({
    id: 'utxo-testnet4-120000',
    network: 'testnet4',
    height: 120000,
    kind: 'assumeutxo',
    filename: 'utxo-testnet4-120000.dat',
    coreSince: 'v31.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:25733a7e451ca435f2901921b805c167f560424d&dn=utxo-testnet4-120000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d3737769caac16570f3456fb437106a562fc8eef/src/kernel/chainparams.cpp#L407-L412'
  }),
  freezeEntry({
    id: 'utxo-testnet4-90000',
    network: 'testnet4',
    height: 90000,
    kind: 'assumeutxo',
    filename: 'utxo-testnet4-90000.dat',
    coreSince: 'v30.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:7bc8da992eccff153c342512e15269c45e8ee6c6&dn=utxo-testnet4-90000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d0f6d9953a15d7c7111d46dcb76ab2bb18e5dee3/src/kernel/chainparams.cpp#L382-L387'
  }),
  freezeEntry({
    id: 'utxo-testnet-4840000',
    network: 'testnet',
    height: 4840000,
    kind: 'assumeutxo',
    filename: 'utxo-testnet-4840000.dat',
    coreSince: 'v31.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:dfe62321ec8e9538a47e4f019d34a88510eaa751&dn=utxo-testnet-4840000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d3737769caac16570f3456fb437106a562fc8eef/src/kernel/chainparams.cpp#L294-L299'
  }),
  freezeEntry({
    id: 'utxo-testnet-2500000',
    network: 'testnet',
    height: 2500000,
    kind: 'assumeutxo',
    filename: 'utxo-testnet-2500000.dat',
    coreSince: 'v26.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:4063ff1580db4923e6dbc3ac6cab3baf4cf19bc4&dn=utxo-testnet-2500000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/44d8b13c81e5276eb610c99f227a4d090cc532f6/src/kernel/chainparams.cpp#L270-L275'
  }),
  freezeEntry({
    id: 'utxo-signet-290000',
    network: 'signet',
    height: 290000,
    kind: 'assumeutxo',
    filename: 'utxo-signet-290000.dat',
    coreSince: 'v31.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:304c3ee0ac2ce34ba64173b50d1950976544e8a3&dn=utxo-signet-290000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/d3737769caac16570f3456fb437106a562fc8eef/src/kernel/chainparams.cpp#L528-L533'
  }),
  freezeEntry({
    id: 'utxo-signet-160000',
    network: 'signet',
    height: 160000,
    kind: 'assumeutxo',
    filename: 'utxo-signet-160000.dat',
    coreSince: 'v26.0',
    coreAssumeUtxo: true,
    magnet: 'magnet:?xt=urn:btih:ae77ab03cbf8e2cb5971c1971b9bf6ee91d9a72b&dn=utxo-signet-160000.dat&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce',
    source: 'https://bitcoin-snapshots.jaonoctus.dev/',
    chainparams: 'https://github.com/bitcoin/bitcoin/blob/44d8b13c81e5276eb610c99f227a4d090cc532f6/src/kernel/chainparams.cpp#L379-L384'
  }),
  freezeEntry({
    id: 'utxo-965000',
    network: 'mainnet',
    height: 965000,
    kind: 'assumeutxo',
    filename: 'utxo-965000.dat',
    coreAssumeUtxo: false,
    exactLength: 9468312119,
    magnet: 'magnet:?xt=urn:btih:fa9e6c5e8e2c1eceb6867cb4b8923f8891e6d69b&dn=utxo-965000.dat&xl=9468312119&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://utxo.download/magnet.links'
  }),
  freezeEntry({
    id: 'utxo-signet-320000',
    network: 'signet',
    height: 320000,
    kind: 'assumeutxo',
    filename: 'utxo-signet-320000.dat',
    coreAssumeUtxo: false,
    exactLength: 3273449689,
    magnet: 'magnet:?xt=urn:btih:27e140a6d93aee27e6d15c4623cae4c275f315db&dn=utxo-signet-320000.dat&xl=3273449689&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://utxo.download/magnet.links'
  }),
  freezeEntry({
    id: 'utxo-testnet4-150000',
    network: 'testnet4',
    height: 150000,
    kind: 'assumeutxo',
    filename: 'utxo-testnet4-150000.dat',
    coreAssumeUtxo: false,
    exactLength: 869730622,
    magnet: 'magnet:?xt=urn:btih:9c772a052840afb227a722715cfb547f0b1606af&dn=utxo-testnet4-150000.dat&xl=869730622&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969',
    source: 'https://utxo.download/magnet.links'
  }),
  freezeEntry({
    id: 'bootstrap-317000',
    network: 'mainnet',
    height: 317000,
    kind: 'bootstrap',
    filename: 'bootstrap.dat',
    coreAssumeUtxo: false,
    exactLength: 22566124235,
    sha1: '2e6e5dd20cd9c21960ba94f7265f42c4b6443758',
    magnet: 'magnet:?xt=urn:btih:36719ba2cecf9f3bd7c5abfb7a88e939611b536c&dn=bootstrap.dat&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Ftracker.publicbt.com%3A80&tr=udp%3A%2F%2Fcoppersurfer.tk%3A6969%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337&tr=http%3A%2F%2Fbttracker.crunchbanglinux.org%3A6969%2Fannounce',
    source: 'https://bitcointalk.org/index.php?topic=145386'
  })
].map((entry) => Object.freeze(entry));

const BY_ID = new Map(BITCOIN_CHAIN_MAGNETS.map((entry) => [entry.id, entry]));

/**
 * @param {string} id
 * @returns {object|null}
 */
function getBitcoinChainMagnet (id) {
  return BY_ID.get(String(id || '').trim()) || null;
}

/**
 * @returns {object}
 */
function defaultBitcoinChainMagnet () {
  return BY_ID.get(DEFAULT_BITCOIN_CHAIN_ID);
}

/**
 * Bitcoin Core datadir for this machine.
 * `BITCOIN_DATADIR` wins, then the platform default (`~/Library/Application Support/Bitcoin` on macOS, `~/.bitcoin` elsewhere).
 * @param {object} [opts]
 * @param {string} [opts.home]
 * @param {string} [opts.platform]
 * @param {object} [opts.env]
 * @returns {string}
 */
function bitcoinDatadir (opts = {}) {
  const env = opts.env || process.env;
  if (env.BITCOIN_DATADIR && String(env.BITCOIN_DATADIR).trim()) {
    return path.resolve(String(env.BITCOIN_DATADIR).trim());
  }
  const home = opts.home || env.HOME || os.homedir();
  const platform = opts.platform || process.platform;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Bitcoin');
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Bitcoin');
  return path.join(home, '.bitcoin');
}

/**
 * Where a catalog entry is stored. Snapshots go in `utxo-snapshots/` under
 * the chain directory. `bootstrap.dat` goes at the datadir root. Neither
 * path is inside `blocks/`.
 * @param {object} entry
 * @param {object} [opts]
 * @param {string} [opts.datadir]
 * @returns {{ directory: string, filePath: string }}
 */
function placementFor (entry, opts = {}) {
  if (!entry || !entry.filename) throw new Error('catalog entry is missing a filename');
  const datadir = opts.datadir || bitcoinDatadir(opts);
  if (entry.kind === 'bootstrap') {
    return {
      directory: datadir,
      filePath: path.join(datadir, entry.filename)
    };
  }
  const segment = chainDataDirSegment(entry.network);
  const directory = segment
    ? path.join(datadir, segment, 'utxo-snapshots')
    : path.join(datadir, 'utxo-snapshots');
  return {
    directory,
    filePath: path.join(directory, entry.filename)
  };
}

/**
 * @param {object} entry
 * @returns {string} `bitcoin-cli` network flag, or empty for mainnet
 * @private
 */
function networkFlag (entry) {
  const network = entry && entry.network;
  if (network === 'signet') return '-signet';
  if (network === 'testnet' || network === 'testnet3') return '-testnet';
  if (network === 'testnet4') return '-testnet4';
  if (network === 'regtest') return '-regtest';
  return '';
}

function shellPath (filePath) {
  const text = String(filePath);
  if (/^[A-Za-z0-9_./:+@=-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Operator commands after the file is on disk. Core still validates the bytes.
 * @param {object} entry
 * @param {string} filePath
 * @returns {string}
 */
function bitcoinImportHint (entry, filePath) {
  const flag = networkFlag(entry);
  const quoted = shellPath(filePath);
  const cli = flag ? `bitcoin-cli ${flag}` : 'bitcoin-cli';
  if (entry && entry.kind === 'bootstrap') {
    const load = flag ? `bitcoind ${flag}` : 'bitcoind';
    return `${load} -loadblock=${quoted}`;
  }
  return [
    `${cli} setnetworkactive false`,
    `${cli} -rpcclienttimeout=0 loadtxoutset ${quoted}`,
    `${cli} setnetworkactive true`
  ].join('\n');
}

module.exports = {
  DEFAULT_BITCOIN_CHAIN_ID,
  BITCOIN_CHAIN_MAGNETS,
  chainDataDirSegment,
  getBitcoinChainMagnet,
  defaultBitcoinChainMagnet,
  bitcoinDatadir,
  placementFor,
  bitcoinImportHint
};
