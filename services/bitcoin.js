'use strict';

const {
  BITCOIN_GENESIS,
  BITCOIN_GENESIS_HASH,
  FABRIC_USER_AGENT
} = require('../constants');

// Dependencies
const crypto = require('crypto');
const children = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// External Dependencies
const jayson = require('jayson/lib/client');
const monitor = require('fast-json-patch');
const { mkdirp } = require('mkdirp');
const fetch = require('cross-fetch');

// crypto support libraries
// Use noble-curves-backed ECC shim instead of tiny-secp256k1
const ecc = require('../types/ecc');
const bip65 = require('bip65');
const bip68 = require('bip68');
const bitcoin = require('bitcoinjs-lib');
const { sortInputs, sortOutputs } = require('../functions/bip69');

// Initialize bitcoinjs-lib with the ECC library
bitcoin.initEccLib(ecc);

// Services
const ZMQ = require('../services/zmq');
const Watchtower = require('../services/watchtower');

// Types
const Actor = require('../types/actor');
const Message = require('../types/message');

/**
 * bitcoind ZMQ topic → `_handleZMQMessage` case.
 * @private
 */
const ZMQ_TOPIC_CASES = Object.freeze({
  rawblock: 'BitcoinBlock',
  hashblock: 'BitcoinBlockHash',
  rawtx: 'BitcoinTransaction',
  hashtx: 'BitcoinTransactionHash'
});
/**
 * Max txids kept for `rawtx` / `hashtx` pair dedupe.
 * @private
 */
const ZMQ_TXID_MEMORY = 4096;
/**
 * Default window in which a `rawtx` / `hashtx` pair counts as one admission.
 * @private
 */
const ZMQ_TX_DEDUPE_MS = 30 * 1000;
/**
 * Per-transaction topics, paused during initial block download.
 * @private
 */
const ZMQ_TX_TOPICS = Object.freeze(['rawtx', 'hashtx']);
/**
 * Default interval between initial-block-download checks while it lasts.
 * @private
 */
const ZMQ_IBD_POLL_MS = 30 * 1000;
/**
 * Default wait for a `rawtx` before a lone `hashtx` is fetched over RPC.
 * @private
 */
const ZMQ_HASHTX_GRACE_MS = 250;
/**
 * Default minimum interval between wallet balance reads driven by `rawtx`.
 * @private
 */
const BALANCE_REFRESH_MS = 2000;
/**
 * Default cap on concurrent RPC connections to bitcoind.
 * @private
 */
const RPC_MAX_SOCKETS = 16;
const Collection = require('../types/collection');
const Entity = require('../types/entity');
const Key = require('../types/key');
const Service = require('../types/service');
const Wallet = require('../types/wallet');

// Special Types (internal to Bitcoin)
const BitcoinBlock = require('../types/bitcoin/block');
const BitcoinTransaction = require('../types/bitcoin/transaction');

function redactSensitiveCommandArg (arg) {
  return String(arg).replace(
    /((?:--?rpcpassword|--?rpcuser|--?rpcauth|--bitcoin-rpcpassword|--bitcoin-rpcuser)=).*/i,
    '$1[REDACTED]'
  );
}

const SATS_PER_BTC = 10 ** 8;
// Internal: max |sats - round(sats)| allowed for BTC -> sats conversion
// (reject fractional satoshis while tolerating float noise).
const SAT_ADJ_EPS = 1 / (10 ** 6);

/**
 * PSBT output values are integer satoshis. Reject float BTC leftovers.
 * @param {bigint|number|string} value
 * @returns {bigint}
 * @private
 */
function toIntegerSats (value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('Output value must be a non-negative integer satoshi count');
    return value;
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error('Output value must be a non-negative integer satoshi count');
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new Error('Output value must be a non-negative integer satoshi count');
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || !Number.isSafeInteger(n) || n < 0) {
    throw new Error('Output value must be a non-negative integer satoshi count');
  }
  return BigInt(n);
}

// Internal: reject absurd cookie path lengths before filesystem reads.
const BITCOIN_COOKIE_PATH_MAX_LEN = 4096;

// Internal allowlist: Bitcoin Core chain directory names under -datadir.
const BITCOIND_CHAIN_FOLDER_NAMES = new Set(['regtest', 'testnet3', 'testnet4', 'testnet5', 'signet']);

/**
 * Classify bitcoind stderr. Core writes fatal bind/lock failures as `Error: …`.
 * @private
 * @param {string} line
 * @returns {boolean}
 */
function shouldTreatBitcoinStderrAsError (line) {
  const text = String(line || '').trim().toLowerCase();
  if (!text) return false;
  return (
    text.startsWith('error:') ||
    text.includes(' error: ') ||
    text.includes('fatal') ||
    text.includes('exception')
  );
}

/**
 * Buffer bitcoind stderr and emit complete lines.
 * @private
 * @param {Bitcoin} service
 * @param {Buffer|string} chunk
 * @returns {void}
 */
function appendBitcoinStderrChunk (service, chunk) {
  if (!service._bitcoindStderrBuf) service._bitcoindStderrBuf = '';
  service._bitcoindStderrBuf += chunk.toString('utf8');
  const parts = service._bitcoindStderrBuf.split(/\r?\n/);
  service._bitcoindStderrBuf = parts.pop() || '';
  for (const raw of parts) {
    const line = raw.trim();
    if (!line) continue;
    if (shouldTreatBitcoinStderrAsError(line)) {
      service._emitErrorSafe(`[FABRIC:BITCOIN] ${line}`);
      continue;
    }
    if (service.settings.debug) service.emit('debug', `[FABRIC:BITCOIN] ${line}`);
  }
}

/**
 * Flush a trailing bitcoind stderr fragment (no final newline).
 * @private
 * @param {Bitcoin} service
 * @returns {void}
 */
function flushBitcoinStderrBuffer (service) {
  if (!service._bitcoindStderrBuf) return;
  const line = service._bitcoindStderrBuf.trim();
  service._bitcoindStderrBuf = '';
  if (!line) return;
  if (shouldTreatBitcoinStderrAsError(line)) {
    service._emitErrorSafe(`[FABRIC:BITCOIN] ${line}`);
    return;
  }
  if (service.settings.debug) service.emit('debug', `[FABRIC:BITCOIN] ${line}`);
}

// Internal helper: append fixed path components under baseAbs and reject traversal.
function cookiePathUnderDatadirBase (baseAbs, parts) {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const root = path.resolve(baseAbs);
  let cur = root;
  for (const part of parts) {
    // `part` is allowlisted (chain dir name or `.cookie`); traversal is checked via `relative` below.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    cur = path.resolve(cur, part);
  }
  const rel = path.relative(root, cur);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    return null;
  }
  return cur;
}

/**
 * Constraints hint for cookie / store probe paths (e.g. pruned mainnet).
 * @typedef {Object} BitcoinCookieProbeConstraints
 * @property {Object} [storage]
 * @property {number} [storage.size]
 */

/**
 * Options for {@link Bitcoin.buildLocalCookieProbePaths}.
 * @typedef {Object} BitcoinLocalCookieProbeOpts
 * @property {string} [network]
 * @property {string} [envCookieFile]
 * @property {string} [settingsDatadir]
 * @property {BitcoinCookieProbeConstraints} [constraints]
 */

/**
 * Options for {@link Bitcoin.buildRegtestCookiePathList}.
 * @typedef {Object} BitcoinRegtestCookieOpts
 * @property {string} [envCookieFile]
 * @property {string} [settingsDatadir]
 */

/**
 * Manages interaction with the Bitcoin network.
 * @augments Service
 */
class Bitcoin extends Service {
  /**
   * Bitcoin Core chain data subdirectory under {@code -datadir} (empty string for mainnet cookie at datadir root).
   * Matches Core layout: `regtest/`, `testnet3/`, `signet/`, `testnet4/`, `testnet5/`, or root for mainnet.
   * @param {string} network Fabric network name (mainnet, testnet, regtest, signet, testnet4, testnet5, playnet, …).
   * @returns {string}
   */
  static bitcoindChainDataDirSegment (network) {
    const n = String(network || 'mainnet').toLowerCase();
    if (n === 'regtest' || n === 'playnet') return 'regtest';
    if (n === 'testnet') return 'testnet3';
    if (n === 'testnet4') return 'testnet4';
    if (n === 'testnet5') return 'testnet5';
    if (n === 'signet') return 'signet';
    return '';
  }

  /**
   * Resolve a configured bitcoind datadir for local cookie discovery. Relative paths are cwd-anchored
   * and must not escape the project root; absolute paths are normalized as-is.
   * @param {string} datadir
   * @returns {string|null}
   */
  static resolveBitcoinDatadirForLocalAccess (datadir) {
    if (datadir == null || typeof datadir !== 'string') return null;
    const trimmed = datadir.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > BITCOIN_COOKIE_PATH_MAX_LEN) return null;
    let abs;
    if (path.isAbsolute(trimmed)) {
      abs = path.normalize(trimmed);
    } else {
      // Relative: containment enforced by `path.relative` check below (cannot escape cwd).
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      abs = path.resolve(process.cwd(), trimmed);
    }
    if (!path.isAbsolute(trimmed)) {
      const root = path.resolve(process.cwd());
      const rel = path.relative(root, abs);
      if (rel === '' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        return null;
      }
    }
    return abs;
  }

  /**
   * Resolve {@code FABRIC_BITCOIN_COOKIE_FILE}-style paths: normalize, bound length, and keep relative paths
   * inside the process cwd (absolute paths allowed for explicit operator overrides).
   * @param {string} filePath
   * @returns {string|null}
   */
  static resolveBitcoinCookieFileForLocalRead (filePath) {
    if (filePath == null || typeof filePath !== 'string') return null;
    const trimmed = filePath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > BITCOIN_COOKIE_PATH_MAX_LEN) return null;
    let abs;
    if (path.isAbsolute(trimmed)) {
      abs = path.normalize(trimmed);
    } else {
      // Relative: containment enforced by `path.relative` check below (cannot escape cwd).
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      abs = path.resolve(process.cwd(), trimmed);
    }
    if (!path.isAbsolute(trimmed)) {
      const root = path.resolve(process.cwd());
      const rel = path.relative(root, abs);
      if (rel === '' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        return null;
      }
    }
    return abs;
  }

  /**
   * Read Bitcoin Core {@code .cookie} (user:password) using async I/O. Path must already be resolved/normalized.
   * @param {string} cookiePath
   * @returns {Promise<{ username: string, password: string }|null>}
   */
  static async tryReadRpcCookieFileCredentials (cookiePath) {
    if (typeof cookiePath !== 'string' || !cookiePath.trim()) return null;
    const p = path.normalize(cookiePath.trim());
    if (p.includes('\0') || p.length > BITCOIN_COOKIE_PATH_MAX_LEN) return null;
    try {
      const raw = (await fs.promises.readFile(p, 'utf8')).trim();
      const colon = raw.indexOf(':');
      if (colon === -1) return null;
      return { username: raw.slice(0, colon), password: raw.slice(colon + 1) };
    } catch {
      return null;
    }
  }

  /**
   * Identity of a cookie file before bitcoind is spawned. `null` when the file
   * is absent. A later read is fresh only when the bytes differ from this.
   * @param {string} cookiePath
   * @returns {Promise<{ mtimeMs: number, size: number, hash: string }|null>}
   */
  static async snapshotRpcCookie (cookiePath) {
    const rawPath = typeof cookiePath === 'string' ? cookiePath : '';
    if (!rawPath.trim() || rawPath.includes('\0') || rawPath.length > BITCOIN_COOKIE_PATH_MAX_LEN) return null;
    const p = path.normalize(rawPath.trim());
    let stat;
    try {
      stat = await fs.promises.stat(p);
    } catch {
      return null;
    }
    let raw;
    try {
      raw = await fs.promises.readFile(p);
    } catch {
      return null;
    }
    return {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: crypto.createHash('sha256').update(raw).digest('hex')
    };
  }

  /**
   * Cookie credentials only after the file has been replaced.
   * `previous` is a {@link Bitcoin.snapshotRpcCookie} taken before spawn:
   * the same bytes are the previous process, even when a coarse timestamp
   * still looks recent. With no snapshot, a timestamp older than one second
   * before `sinceMs` is refused (one-second filesystem clocks). A read that
   * races the rewrite returns null so the caller polls again.
   * @param {string} cookiePath
   * @param {number} sinceMs
   * @param {{ mtimeMs: number, size: number, hash: string }|null} [previous]
   * @returns {Promise<{ username: string, password: string }|null>}
   */
  static async readFreshRpcCookieCredentials (cookiePath, sinceMs, previous) {
    const rawPath = typeof cookiePath === 'string' ? cookiePath : '';
    if (!rawPath.trim() || rawPath.includes('\0') || rawPath.length > BITCOIN_COOKIE_PATH_MAX_LEN) return null;
    const p = path.normalize(rawPath.trim());
    const since = Number(sinceMs);
    if (!Number.isFinite(since)) return Bitcoin.tryReadRpcCookieFileCredentials(p);
    let before;
    try {
      before = await fs.promises.stat(p);
    } catch {
      return null;
    }
    let raw;
    try {
      raw = await fs.promises.readFile(p);
    } catch {
      return null;
    }
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    if (previous && previous.hash === hash) return null;
    if (previous == null && before.mtimeMs + 999 < since) return null;
    const text = raw.toString('utf8').trim();
    const split = text.indexOf(':');
    if (split === -1) return null;
    let after;
    try {
      after = await fs.promises.stat(p);
    } catch {
      return null;
    }
    if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) return null;
    return { username: text.slice(0, split), password: text.slice(split + 1) };
  }

  /**
   * `.cookie` path under a resolved bitcoind datadir root for the given Fabric network.
   * @param {string} datadirRoot Absolute or project-relative resolved datadir (Core {@code -datadir} value).
   * @param {string} network
   * @returns {string}
   */
  static cookiePathForBitcoind (datadirRoot, network) {
    const seg = Bitcoin.bitcoindChainDataDirSegment(network);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const base = path.resolve(datadirRoot);
    if (!seg) {
      const p = cookiePathUnderDatadirBase(base, ['.cookie']);
      if (!p) throw new Error('[FABRIC:BITCOIN] invalid datadir for cookie path');
      return p;
    }
    if (!BITCOIND_CHAIN_FOLDER_NAMES.has(seg)) {
      throw new Error(`[FABRIC:BITCOIN] internal: unexpected chain dir ${seg}`);
    }
    const p = cookiePathUnderDatadirBase(base, [seg, '.cookie']);
    if (!p) throw new Error('[FABRIC:BITCOIN] invalid datadir for cookie path');
    return p;
  }

  /**
   * Cookie file under explicit chain subdirectory (empty string = mainnet-style datadir/.cookie only).
   * Prefer {@link #cookiePathForBitcoind} when you have a Fabric network name.
   * @param {string} datadirRoot
   * @param {string} chainSubdir e.g. `regtest`, `signet`, or `''`
   * @returns {string}
   */
  static cookiePathForChainSubtree (datadirRoot, chainSubdir) {
    const s = chainSubdir == null ? '' : String(chainSubdir);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const base = path.resolve(datadirRoot);
    if (!s) {
      const p = cookiePathUnderDatadirBase(base, ['.cookie']);
      if (!p) throw new Error('[FABRIC:BITCOIN] invalid datadir for cookie path');
      return p;
    }
    if (!BITCOIND_CHAIN_FOLDER_NAMES.has(s)) {
      throw new Error(`[FABRIC:BITCOIN] unsupported chain subdirectory: ${s}`);
    }
    const p = cookiePathUnderDatadirBase(base, [s, '.cookie']);
    if (!p) throw new Error('[FABRIC:BITCOIN] invalid datadir for cookie path');
    return p;
  }

  /**
   * Typical `stores/…` paths under the project for the network (for cookie discovery before node spawn).
   * @param {string} network
   * @param {BitcoinCookieProbeConstraints} [constraints]
   * @returns {string[]}
   */
  static defaultStoresRelativeDirsForProbe (network, constraints) {
    const n = String(network || 'mainnet').toLowerCase();
    switch (n) {
      case 'regtest':
        return ['stores/bitcoin-regtest'];
      case 'playnet':
        return ['stores/bitcoin-playnet'];
      case 'testnet':
        return ['stores/bitcoin-testnet'];
      case 'testnet4':
        return ['stores/bitcoin-testnet4'];
      case 'testnet5':
        return ['stores/bitcoin-testnet5'];
      case 'signet':
        return ['stores/bitcoin-signet'];
      case 'mainnet':
      default: {
        const dirs = ['stores/bitcoin-mainnet'];
        if (constraints && constraints.storage && constraints.storage.size) {
          dirs.push('stores/bitcoin-mainnet-pruned');
        }
        return dirs;
      }
    }
  }

  /**
   * Ordered local cookie paths to probe for RPC (env override, project stores, Electron mirror, ~/.bitcoin, optional settings datadir).
   * @param {BitcoinLocalCookieProbeOpts} opts
   * @returns {string[]}
   */
  static buildLocalCookieProbePaths (opts = {}) {
    const { network, envCookieFile, settingsDatadir, constraints } = opts;
    const net = String(network || 'mainnet').toLowerCase();
    const list = [];
    if (envCookieFile) {
      const resolvedEnv = Bitcoin.resolveBitcoinCookieFileForLocalRead(String(envCookieFile));
      if (resolvedEnv) list.push(resolvedEnv);
    }
    const cwd = process.cwd();
    const mainPruned = Boolean(constraints && constraints.storage && constraints.storage.size);
    const pushProjectStore = (storeReldir) => {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      list.push(Bitcoin.cookiePathForBitcoind(path.resolve(cwd, storeReldir), net));
    };
    switch (net) {
      case 'regtest':
        pushProjectStore('stores/bitcoin-regtest');
        break;
      case 'playnet':
        pushProjectStore('stores/bitcoin-playnet');
        break;
      case 'testnet':
        pushProjectStore('stores/bitcoin-testnet');
        break;
      case 'testnet4':
        pushProjectStore('stores/bitcoin-testnet4');
        break;
      case 'testnet5':
        pushProjectStore('stores/bitcoin-testnet5');
        break;
      case 'signet':
        pushProjectStore('stores/bitcoin-signet');
        break;
      default:
        pushProjectStore('stores/bitcoin-mainnet');
        if (mainPruned) pushProjectStore('stores/bitcoin-mainnet-pruned');
    }
    if (process.platform === 'darwin') {
      const hd = os.homedir();
      const pushElectronStore = (folderName) => {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
        const electronRoot = path.join(hd, 'Library/Application Support/Electron/stores', folderName);
        list.push(Bitcoin.cookiePathForBitcoind(electronRoot, net));
      };
      switch (net) {
        case 'regtest':
          pushElectronStore('bitcoin-regtest');
          break;
        case 'playnet':
          pushElectronStore('bitcoin-playnet');
          break;
        case 'testnet':
          pushElectronStore('bitcoin-testnet');
          break;
        case 'testnet4':
          pushElectronStore('bitcoin-testnet4');
          break;
        case 'testnet5':
          pushElectronStore('bitcoin-testnet5');
          break;
        case 'signet':
          pushElectronStore('bitcoin-signet');
          break;
        default:
          pushElectronStore('bitcoin-mainnet');
          if (mainPruned) pushElectronStore('bitcoin-mainnet-pruned');
      }
    }
    {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      const homeData = path.join(os.homedir(), '.bitcoin');
      list.push(Bitcoin.cookiePathForBitcoind(homeData, net));
    }
    if (settingsDatadir && typeof settingsDatadir === 'string' && settingsDatadir.trim()) {
      const resolved = Bitcoin.resolveBitcoinDatadirForLocalAccess(settingsDatadir);
      if (resolved) list.push(Bitcoin.cookiePathForBitcoind(resolved, net));
    }
    return list;
  }

  /**
   * Parent directory name of `.cookie` (for probe logging).
   * @param {string} cookiePath
   * @returns {string}
   */
  static parentDirNameForCookieProbe (cookiePath) {
    if (typeof cookiePath !== 'string' || !cookiePath) return 'unknown';
    const parts = cookiePath.split(/[/\\]/).filter(Boolean);
    if (parts.length < 2) return parts[0] || 'unknown';
    return parts[parts.length - 2];
  }

  /**
   * @deprecated Use {@link #buildLocalCookieProbePaths} with `network: 'regtest'`.
   * @param {BitcoinRegtestCookieOpts} opts
   * @returns {string[]}
   */
  static buildRegtestCookiePathList (opts = {}) {
    return Bitcoin.buildLocalCookieProbePaths({ ...opts, network: 'regtest' });
  }

  /**
   * Creates an instance of the Bitcoin service.
   * @param {Object} [settings] Map of configuration options for the Bitcoin service.
   * @param {String} [settings.network] One of `regtest`, `testnet`, or `mainnet`.
   * @param {Array} [settings.nodes] List of address:port pairs to trust.
   * @param {Array} [settings.seeds] Bitcoin peers to request chain from (address:port).
   * @param {Boolean} [settings.fullnode] Run a full node.
   */
  constructor (settings = {}) {
    super(settings);

    // Local Settings
    this.settings = Object.assign({
      name: '@services/bitcoin',
      mode: 'fabric',
      genesis: BITCOIN_GENESIS,
      network: 'mainnet',
      path: './stores/bitcoin',
      mining: false,
      listen: true,
      fullnode: false,
      managed: false,
      constraints: {
        storage: {
          size: 550 // size in MB
        }
      },
      spv: {
        port: 18332
      },
      // Optional HTTP origin for block/tx/address REST fallback (e.g. a Hub). Null = RPC only.
      explorerBaseUrl: null,
      zmq: {
        host: 'localhost',
        port: 29500
      },
      key: {
        mnemonic: null,
        seed: null,
        xprv: null,
        xpub: null,
        passphrase: null
      },
      state: {
        actors: {},
        blocks: {}, // Map of blocks by block hash
        height: 0,
        tip: BITCOIN_GENESIS_HASH,
        transactions: {}, // Map of transactions by txid
        addresses: {}, // Map of addresses to their transactions
        walletIndex: 0, // Current address index
        supply: 0
      },
      nodes: ['127.0.0.1'],
      seeds: ['127.0.0.1'],
      servers: [],
      targets: [],
      peers: [],
      // After RPC is ready, call `addnode <host:port> add` for each entry (outbound P2P only).
      // Used for LAN "playnet" regtest sync. Ignored on mainnet unless p2pAddNodesAllowMainnet is true.
      p2pAddNodes: [],
      // When true, p2pAddNodes is applied even on mainnet (private deployments only).
      p2pAddNodesAllowMainnet: false,
      host: '127.0.0.1',
      port: 8333, // P2P port
      rpcport: 8332, // RPC port
      interval: 60000, // 10 * 60 * 1000, // every 10 minutes, write a checkpoint
      verbosity: 2
    }, settings);

    const netNorm = this._normalizeChainName(this.settings.network || 'mainnet');
    if (this.settings.port === 8333 && netNorm !== 'mainnet') {
      this.settings.port = this._getDefaultP2PPort(netNorm);
    }
    if (this.settings.rpcport === 8332 && netNorm !== 'mainnet') {
      this.settings.rpcport = this._getDefaultRPCPort(netNorm);
    }

    // Initialize network configurations
    this._networkConfigs = {
      mainnet: bitcoin.networks.bitcoin,
      testnet: bitcoin.networks.testnet,
      regtest: bitcoin.networks.regtest,
      signet: bitcoin.networks.testnet, // Signet uses testnet address format
      testnet4: bitcoin.networks.testnet,
      testnet5: bitcoin.networks.testnet
    };

    if (this.settings.debug && this.settings.verbosity >= 4) this.emit('debug', '[DEBUG] Instance of Bitcoin service created');

    this._rootKey = new Key({
      ...this.settings.key
    });

    // Bcoin for JS full node
    // bcoin.set(this.settings.network);
    // this.network = bcoin.Network.get(this.settings.network);

    // Internal Services
    this.observer = null;
    // this.provider = new Consensus({ provider: 'bcoin' });
    this.wallet = new Wallet({ ...this.settings, key: { xprv: this._rootKey.xprv } });
    // this.chain = new Chain(this.settings);

    // ## Collections
    // ### Addresses
    this.addresses = [];

    // ### Blocks
    this.blocks = new Collection({
      name: 'Block',
      type: BitcoinBlock,
      methods: {
        create: this._prepareBlock.bind(this)
      },
      listeners: {
        create: this._handleCommittedBlock.bind(this)
      }
    });

    // ### Transactions
    this.transactions = new Collection({
      name: 'Transaction',
      type: BitcoinTransaction,
      methods: {
        create: this._prepareTransaction.bind(this)
      },
      listeners: {
        create: this._handleCommittedTransaction.bind(this)
      }
    });

    // Runs fullnode from bcoin (disabled for now)
    /* if (this.settings.fullnode) {
      this.fullnode = new FullNode({
        network: this.settings.network
      });
    } */

    // Local Bitcoin Node
    this.peer = null; /* bcoin.Peer.fromOptions({
      agent: this.UAString,
      network: this.settings.network,
      hasWitness: () => {
        return false;
      }
    }); */

    // Attach to the network
    this.spv = null; /* new bcoin.SPVNode({
      agent: this.UAString + ' (SPV)',
      network: this.settings.network,
      port: this.settings.spv.port,
      http: false,
      listen: false,
      // httpPort: 48449, // TODO: disable HTTP entirely!
      memory: true,
      logLevel: (this.settings.verbosity >= 4) ? 'spam' : 'error',
      maxOutbound: 1,
      workers: true
    }); */

    this.zmq = new ZMQ({ ...this.settings.zmq, key: { xprv: this._rootKey.xprv } });
    // Every node that runs Bitcoin watches its own filings and those of
    // clients the host admits. `settings.watchtower === false` turns it off.
    this.watchtower = this.settings.watchtower === false
      ? null
      : new Watchtower({
        localPrivateKey: this._rootKey && this._rootKey.private,
        admit: typeof this.settings.watchtowerAdmit === 'function' ? this.settings.watchtowerAdmit : null
      });

    // Define Bitcoin P2P Messages
    this.define('VersionPacket', { type: 0 });
    this.define('VerAckPacket', { type: 1 });
    this.define('PingPacket', { type: 2 });
    this.define('PongPacket', { type: 3 });
    this.define('SendHeadersPacket', { type: 12 });
    this.define('BlockPacket', { type: 13 });
    this.define('FeeFilterPacket', { type: 21 });
    this.define('SendCmpctPacket', { type: 22 });

    this._state = {
      status: 'PAUSED',
      balances: { // safe up to 2^53-1 (all satoshis can be represented in 52 bits!)
        mine: {
          trusted: 0,
          untrusted_pending: 0,
          immature: 0,
          used: 0
        },
        watchonly: {
          trusted: 0,
          untrusted_pending: 0,
          immature: 0
        }
      },
      content: this.settings.state,
      chain: [],
      blocks: {},
      headers: [],
      genesis: this.settings.genesis,
      tip: this.settings.genesis
    };

    // Store handler references for cleanup
    this._errorHandlers = {
      uncaughtException: null,
      unhandledRejection: null,
      SIGINT: null,
      SIGTERM: null,
      exit: null
    };

    // Chainable
    return this;
  }

  get balance () {
    return this._state.balances.mine.trusted;
  }

  get best () {
    return this._state.content.tip;
  }

  /**
   * User Agent string for the Bitcoin P2P network.
   */
  get UAString () {
    return FABRIC_USER_AGENT;
  }

  /**
   * Chain tip (block hash of the chain with the most Proof of Work)
   */
  get tip () {
    return (this.chain && this.chain.tip) ? this.chain.tip.toString('hex') : null;
  }

  /**
   * Chain height (`=== length - 1`)
   */
  get height () {
    return this._state.content.height;
  }

  get headers () {
    return this._state.headers;
  }

  set headers (value) {
    this._state.headers = value;
  }

  get lib () {
    return bitcoin;
  }

  get network () {
    return this.settings.network;
  }

  get networks () {
    return this._networkConfigs;
  }

  get walletName () {
    const preimage = crypto.createHash('sha256').update(this._rootKey.xpub).digest('hex');
    const hash = crypto.createHash('sha256').update(preimage).digest('hex');
    return this.settings.walletName || hash;
  }

  set best (best) {
    if (best === this.best) return this.best;
    if (best !== this.best) {
      this._state.content.tip = best;
      this.emit('tip', best);
    }
  }

  set height (value) {
    this._state.content.height = parseInt(value);
    this.commit();
  }

  get supply () {
    return this._state.content.supply;
  }

  createRPCAuth (settings = {}) {
    if (!settings.username) throw new Error('Username is required.');
    const username = settings.username;
    const password = settings.password || crypto.randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const salt = crypto.randomBytes(16).toString('hex');
    const salted = crypto.createHmac('sha256', salt, { encoding: 'utf8' }).update(password, 'utf8').digest('hex');
    return {
      content: `${username}:${salt}$${salted}`,
      password: password,
      username: username
    };
  }

  _getDefaultRPCPort (network = 'mainnet') {
    switch (network) {
      case 'regtest':
      case 'playnet':
        return 18443;
      case 'testnet':
        return 18332;
      case 'testnet4':
        return 48332;
      case 'testnet5':
        return 18352;
      case 'signet':
        return 38332;
      default:
        return 8332;
    }
  }

  _getDefaultP2PPort (network = 'mainnet') {
    switch (network) {
      case 'regtest':
      case 'playnet':
        return 18444;
      case 'testnet':
        return 18333;
      case 'testnet4':
        return 48333;
      case 'testnet5':
        return 18353;
      case 'signet':
        return 38333;
      default:
        return 8333;
    }
  }

  _normalizeChainName (chain) {
    switch (chain) {
      case 'main':
      case 'mainnet':
        return 'mainnet';
      case 'test':
      case 'testnet':
        return 'testnet';
      case 'signet':
        return 'signet';
      case 'regtest':
        return 'regtest';
      case 'testnet4':
        return 'testnet4';
      case 'testnet5':
        return 'testnet5';
      default:
        return chain;
    }
  }

  _rpcHostHasSingleNumericPortSuffix (host) {
    const s = String(host).trim();
    if (s.startsWith('[')) return false;
    const first = s.indexOf(':');
    const last = s.lastIndexOf(':');
    if (first === -1 || first !== last) return false;
    return /^\d+$/.test(s.slice(last + 1));
  }

  _normalizeRPCHost (value) {
    if (!value) return '127.0.0.1';
    const host = String(value).trim();
    if (!host) return '127.0.0.1';

    if (host.startsWith('[')) {
      const close = host.indexOf(']');
      if (close !== -1) return host.slice(0, close + 1);
      return host;
    }

    if (this._rpcHostHasSingleNumericPortSuffix(host)) {
      return host.slice(0, host.lastIndexOf(':'));
    }

    return host;
  }

  async _buildRPCProbeCandidates () {
    const candidates = [];
    const seen = new Set();
    const cookiePathsTried = new Set();

    const pushCandidate = (candidate) => {
      if (!candidate || !candidate.host || !candidate.rpcport) return;
      const normalized = {
        ...candidate,
        host: this._normalizeRPCHost(candidate.host),
        rpcport: Number(candidate.rpcport)
      };
      if (!Number.isFinite(normalized.rpcport)) return;
      const key = [
        normalized.host,
        normalized.rpcport,
        normalized.network || '',
        normalized.username || '',
        normalized.password || ''
      ].join('|');
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(normalized);
    };

    // Cookie-auth probes when no explicit RPC user/pass (mainnet, testnet*, signet, regtest, playnet, …).
    if (!this.settings.username && !this.settings.password) {
      const net = this.settings.network || 'mainnet';
      const rpcport = Number(this.settings.rpcport) || this._getDefaultRPCPort(net);
      const host = this._normalizeRPCHost(this.settings.host || '127.0.0.1');
      const cookiePaths = Bitcoin.buildLocalCookieProbePaths({
        network: net,
        envCookieFile: process.env.FABRIC_BITCOIN_COOKIE_FILE,
        settingsDatadir: this.settings.datadir,
        constraints: this.settings.constraints
      });
      for (const cookiePath of cookiePaths) {
        if (!cookiePath || cookiePathsTried.has(cookiePath)) continue;
        cookiePathsTried.add(cookiePath);
        const creds = await Bitcoin.tryReadRpcCookieFileCredentials(cookiePath);
        if (!creds) continue;
        pushCandidate({
          source: `cookie:${Bitcoin.parentDirNameForCookieProbe(cookiePath)}`,
          host,
          rpcport,
          network: net,
          username: creds.username,
          password: creds.password,
          secure: false
        });
      }
    }

    if (Array.isArray(this.settings.rpcProbeCandidates)) {
      for (const candidate of this.settings.rpcProbeCandidates) {
        pushCandidate(candidate);
      }
    }

    if (this.settings.host && this.settings.rpcport) {
      pushCandidate({
        source: 'settings',
        host: this.settings.host,
        rpcport: Number(this.settings.rpcport),
        network: this.settings.network,
        username: this.settings.username,
        password: this.settings.password,
        secure: this.settings.secure === true
      });
    }

    const allNetworks = ['mainnet', 'testnet', 'signet', 'regtest', 'testnet4', 'testnet5'];
    const preferred = [];
    if (this.settings.network) preferred.push(this.settings.network);

    for (const network of allNetworks) {
      if (!preferred.includes(network)) preferred.push(network);
    }

    for (const network of preferred) {
      const rpcport = this._getDefaultRPCPort(network);

      if (this.settings.username && this.settings.password) {
        pushCandidate({
          source: 'settings.credentials',
          host: this.settings.host || '127.0.0.1',
          rpcport,
          network,
          username: this.settings.username,
          password: this.settings.password,
          secure: this.settings.secure === true
        });
      }

      pushCandidate({
        source: `localhost:${network}`,
        host: this.settings.host || '127.0.0.1',
        rpcport,
        network,
        username: this.settings.username,
        password: this.settings.password,
        secure: this.settings.secure === true
      });
    }

    return candidates;
  }

  /**
   * Keep-alive agent shared by every RPC client of this service. Its socket
   * cap (`settings.rpcMaxSockets`, default 16) queues bursts here instead of
   * opening a connection per call, which overflows bitcoind's work queue and
   * leaves the host's ephemeral ports in TIME_WAIT.
   * @private
   * @param {boolean} [secure] HTTPS rather than HTTP.
   * @returns {http.Agent}
   */
  _rpcAgent (secure = false) {
    const key = secure ? '_rpcHttpsAgent' : '_rpcHttpAgent';
    if (!this[key]) {
      const max = Number(this.settings.rpcMaxSockets);
      const lib = secure ? require('https') : require('http');
      this[key] = new lib.Agent({
        keepAlive: true,
        maxSockets: Number.isFinite(max) && max > 0 ? max : RPC_MAX_SOCKETS
      });
    }
    return this[key];
  }

  _createRPCClientForCandidate (candidate) {
    const config = {
      host: candidate.host,
      port: Number(candidate.rpcport),
      timeout: 2500,
      agent: this._rpcAgent(candidate.secure === true)
    };

    if (candidate.username && candidate.password) {
      const auth = `${candidate.username}:${candidate.password}`;
      config.headers = { Authorization: `Basic ${Buffer.from(auth, 'utf8').toString('base64')}` };
    }

    return (candidate.secure === true) ? jayson.https(config) : jayson.http(config);
  }

  /**
   * Point a client built before `stop()` at the live agent: a destroyed one
   * would leave it with no capped pool to share.
   * @private
   * @param {Object} client jayson client.
   */
  _refreshRPCAgent (client) {
    const options = client && client.options;
    if (!options || !options.agent || !this._rpcRetiredAgents || !this._rpcRetiredAgents.has(options.agent)) return;
    options.agent = this._rpcAgent(options.agent instanceof require('https').Agent);
  }

  _requestWithRPCClient (client, method, params = []) {
    this._refreshRPCAgent(client);
    return new Promise((resolve, reject) => {
      client.request(method, params, (err, response) => {
        if (err) return reject(err);
        if (!response) return reject(new Error(`No response from RPC call ${method}`));
        if (response.error) return reject(response.error);
        return resolve(response.result);
      });
    });
  }

  async _detectExistingBitcoind () {
    const candidates = await this._buildRPCProbeCandidates();

    for (const candidate of candidates) {
      try {
        const client = this._createRPCClientForCandidate(candidate);
        const [chainInfo] = await Promise.all([
          this._requestWithRPCClient(client, 'getblockchaininfo', []),
          this._requestWithRPCClient(client, 'getnetworkinfo', [])
        ]);

        const detectedNetwork = this._normalizeChainName(chainInfo.chain || candidate.network);
        const targetNetwork = this._normalizeChainName(this.settings.network || 'mainnet');

        // Never reuse a daemon from a different chain.
        if (detectedNetwork && targetNetwork && detectedNetwork !== targetNetwork) {
          if (this.settings.debug) {
            this.emit(
              'debug',
              `[FABRIC:BITCOIN] Ignoring external ${detectedNetwork} daemon while target network is ${targetNetwork}`
            );
          }
          continue;
        }
        if (this.settings.debug) {
          this.emit(
            'debug',
            `[FABRIC:BITCOIN] Reusing existing bitcoind (${candidate.source}) at ${candidate.host}:${candidate.rpcport} on ${detectedNetwork}`
          );
        }

        this.settings.host = candidate.host;
        this.settings.rpcport = Number(candidate.rpcport);
        this.settings.network = detectedNetwork || this.settings.network;
        this.settings.port = this._getDefaultP2PPort(this.settings.network);
        this.settings.secure = candidate.secure === true;

        if (candidate.username && candidate.password) {
          this.settings.username = candidate.username;
          this.settings.password = candidate.password;
          this.settings.authority = `http${this.settings.secure ? 's' : ''}://${candidate.host}:${candidate.rpcport}`;
        }

        this.rpc = client;
        this._usingExternalNode = true;
        return true;
      } catch (error) {
        if (this.settings.debug) {
          this.emit(
            'debug',
            `[FABRIC:BITCOIN] RPC probe failed for ${candidate.host}:${candidate.rpcport} (${candidate.source}): ${error.message || error}`
          );
        }
      }
    }

    return false;
  }

  validateAddress (address) {
    try {
      // Get the correct network configuration
      const network = this._networkConfigs[this._normalizeChainName(this.settings.network)];
      if (!network) {
        throw new Error(`Invalid network: ${this.settings.network}`);
      }

      try {
        bitcoin.address.toOutputScript(address, network);
        return true;
      } catch {
        return false;
      }

      // Try to convert the address to an output script
      bitcoin.address.toOutputScript(address, network);
      return true;
    } catch (e) {
      if (this.settings.debug) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Address validation failed: ${e.message}`);
      }
      return false;
    }
  }

  async tick () {
    const self = this;

    if (this.settings.mode === 'rpc' && this._rpcReady === false) {
      // Degraded mode: no reachable RPC endpoint, skip sync work.
      return this;
    }

    Promise.all([
      this._syncBestBlock(),
      this._checkAllTargetBalances()
    ]).catch((exception) => {
      self.emit('error', `Unable to synchronize: ${exception}`);
    }).then(() => {
      // One heartbeat message. The service beat carries a digest, or one
      // unsealed transition, and does not commit.
      self.beat();
    });

    return this;
  }

  /**
   * Broadcast a transaction to the Bitcoin network.
   * @unstable
   * @param {TX} tx Bitcoin transaction
   */
  async broadcast (msg) {
    if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] Broadcasting message: ${JSON.stringify(msg)}`);
    const verify = await msg.verify();
    if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] Verified TX: ${JSON.stringify(verify)}`);

    await this.spv.sendTX(msg);
    // await this.spv.broadcast(msg);
    await this.spv.relay(msg);
    if (this.settings.debug) this.emit('debug', '[SERVICES:BITCOIN] Broadcast complete');
  }

  async processSpendMessage (message) {
    return this._processSpendMessage(message);
  }

  async _processRawBlock (raw) {
    const block = bcoin.Block.fromRaw(raw);
    if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] rawBlock: ${JSON.stringify(block)}`);
  }

  /**
   * Process a spend message.
   * @param {SpendMessage} message Generic-level message for spending.
   * @param {String} message.amount Amount (in BTC) to spend.
   * @param {String} message.destination Destination for funds.
   * @returns {BitcoinTransactionID} Hex-encoded representation of the transaction ID.
   */
  async _processSpendMessage (message) {
    if (!message) throw new Error('Message is required.');
    if (!message.amount) throw new Error('Message must provide an amount.');
    if (!message.destination) throw new Error('Message must provide a destination.');

    if (typeof message.amount === 'number' && Number.isFinite(message.amount)) {
      const sats = message.amount * SATS_PER_BTC;
      const rounded = Math.round(sats);
      if (!Number.isFinite(sats) || Math.abs(sats - rounded) > SAT_ADJ_EPS) {
        throw new Error('Message amount must be a multiple of 1 satoshi (at most 8 decimal places in BTC).');
      }
      message.amount = (rounded / SATS_PER_BTC).toFixed(8);
    } else if (typeof message.amount === 'string' || message.amount instanceof String) {
      const parsed = Number(message.amount instanceof String ? message.amount.valueOf() : message.amount);
      if (!Number.isFinite(parsed)) throw new Error('Message amount must be numeric.');
      const sats = parsed * SATS_PER_BTC;
      const rounded = Math.round(sats);
      if (!Number.isFinite(sats) || Math.abs(sats - rounded) > SAT_ADJ_EPS) {
        throw new Error('Message amount must be a multiple of 1 satoshi (at most 8 decimal places in BTC).');
      }
      message.amount = (rounded / SATS_PER_BTC).toFixed(8);
    }

    const actor = new Actor(message);
    // Bitcoin Core 0.21+ does not load a default wallet; ensure our wallet is loaded and use wallet RPC
    await this._loadWallet(this.walletName);
    const txid = await this._makeWalletRequest('sendtoaddress', [
      message.destination,
      message.amount,
      message.comment || `_processSendMessage ${actor.id} ${message.created}`,
      message.recipient || 'Unknown Recipient',
      false,
      false,
      1,
      'conservative',
      true
    ], this.walletName);

    if (txid && typeof txid === 'object' && txid.error) {
      this.emit('error', `Could not create transaction: ${txid.error}`);
      return false;
    }

    return txid;
  }

  async _heartbeat () {
    await this._syncBestBlock();
  }

  async _prepareBlock (obj) {
    if (!obj.transactions) throw new Error('Block must have "transactions" property.');
    if (!(obj.transactions instanceof Array)) throw new Error('Block must provide transactions as an Array.');

    for (const tx of obj.transactions) {
      await this.transactions.create(tx);
    }

    let entity = new Entity(obj);
    return Object.assign({}, obj, {
      id: entity.id
    });
  }

  /**
   * Prepares a {@link Transaction} for storage.
   * @param {Transaction} obj Transaction to prepare.
   */
  async _prepareTransaction (obj) {
    let entity = new Entity(obj);
    return Object.assign({}, obj, {
      id: entity.id
    });
  }

  /**
   * Receive a committed block.
   * @param {Block} block Block to handle.
   */
  async _handleCommittedBlock (block) {
    // console.log('[FABRIC:BITCOIN]', 'Handling Committed Block:', block);
    for (let i = 0; i < block.transactions.length; i++) {
      let txid = block.transactions[i];
      await this.transactions.create({
        hash: txid.toString('hex')
      });
    }

    this.emit('block', block);

    // await this.commit();
  }

  async _handleCommittedTransaction (transaction) {
    // console.log('[SERVICE:BITCOIN]', 'Handling Committed Transaction:', transaction);
    // this.emit('message', `Transaction committed: ${JSON.stringify(transaction)}`);
    this.emit('transaction', transaction);
  }

  async _registerBlock (obj) {
    let result = null;
    let prior = null;

    // TODO: ensure all appropriate fields, valid block
    let path = `/blocks/${obj.hash}`;
    let hash = require('crypto').createHash('sha256').update(obj.data).digest('hex');

    // TODO: verify local hash (see below)
    if (this.settings.debug) this.emit('debug', `WARNING [!!!]: double check that: ${obj.headers.hash('hex')} === ${hash}`);

    try {
      // TODO: verify block hash!!!
      prior = await this._GET(path);
    } catch (E) {
      this.emit('warning', `[SERVICES:BITCOIN] No previous block (registering as new): ${E.message || E}`);
    }

    if (prior) {
      this.emit('debug', `[SERVICES:BITCOIN] block seen before: ${prior.id || prior.hash || 'unknown'}`);
      return prior;
    }

    let block = Object.assign({
      id: obj.hash,
      type: 'Block',
      // TODO: enable sharing of local hashes
      // sharing: transform,
      transactions: obj.transactions || []
    }, obj);

    try {
      await this._PUT(path, block);
      result = await this._GET(path);
    } catch (E) {
      this.emit('error', `[SERVICES:BITCOIN] Cannot register block: ${E.message || E}`);
      return null;
    }

    for (let i = 0; i < obj.transactions.length; i++) {
      let tx = obj.transactions[i];
      this.emit('debug', `[AUDIT] tx found in block: ${tx.txid || tx.hash || 'unknown'}`);
      let transaction = await this._registerTransaction({
        id: tx.txid + '',
        hash: tx.hash + '',
        confirmations: 1
      });
      this.emit('debug', `[SERVICES:BITCOIN] registered transaction ${transaction.hash || transaction.id || 'unknown'}`);
      // await this._PUT(`/transactions/${tx.hash}`, tx);
    }

    this.emit(path, result);
    this.emit(`message`, {
      '@type': 'BlockRegistration',
      '@data': result,
      actor: `services/btc`,
      target: `/blocks`,
      object: result,
      origin: {
        type: 'Link',
        name: 'btc',
        link: `/services/btc`
      }
    });

    return result;
  }

  async _registerAddress (addr) {
    this.emit('address', addr);
  }

  async _registerTransaction (obj) {
    await this._PUT(`/transactions/${obj.hash}`, obj);
    let tx = await this._GET(`/transactions/${obj.hash}`);
    this.emit('debug', `[SERVICES:BITCOIN] registered tx ${tx.hash || tx.id || 'unknown'}`);

    // Track transactions for each address
    if (obj.inputs) {
      for (let input of obj.inputs) {
        if (input.address && this.settings.state.addresses[input.address]) {
          this.settings.state.addresses[input.address].transactions.push(obj.hash);
        }
      }
    }

    if (obj.outputs) {
      for (let output of obj.outputs) {
        if (output.address && this.settings.state.addresses[output.address]) {
          this.settings.state.addresses[output.address].transactions.push(obj.hash);
        }
      }
    }

    return tx;
  }

  async _handlePeerError (err) {
    this.emit('error', `[SERVICES:BITCOIN] Peer generated error: ${err.message || err}`);
  }

  /**
   * Process a message from a peer in the Bitcoin network.
   * @param {PeerPacket} msg Message from peer.
   */
  async _handlePeerPacket (msg) {
    if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] Peer sent packet: ${JSON.stringify(msg)}`);

    switch (msg.cmd) {
      default:
        this.emit('warning', `[SERVICES:BITCOIN] unhandled peer packet: ${msg.cmd}`);
        break;
      case 'block':
        let blk = msg.block.toBlock();
        let sample = blk.toJSON();
        let headers = msg.block.toHeaders();
        let txids = sample.txs.map(x => x.hash);
        let block = await this._registerBlock({
          headers: headers,
          transactions: txids,
          root: blk.createMerkleRoot('hex'),
          hash: sample.hash,
          data: msg.block.toBlock()._raw,
        });

        if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] registered block: ${block.hash || block.id || 'unknown'}`);
        break;
      case 'inv':
        this.peer.getData(msg.items);
        break;
      case 'tx':
        let transaction = await this._registerTransaction({
          id: msg.tx.txid() + '',
          hash: msg.tx.hash('hex') + '',
          confirmations: 0
        });
        if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] regtest tx: ${JSON.stringify(transaction)}`);
        break;
    }

    if (this.settings.debug) this.emit('debug', `[SERVICES:BITCOIN] State: ${JSON.stringify(this.state)}`);
  }

  async _handleBlockMessage (msg) {
    let template = {
      hash: msg.hash('hex'),
      parent: msg.prevBlock.toString('hex'),
      transactions: msg.txs.map((tx) => {
        return tx;
      }),
      block: msg,
      raw: msg.toRaw().toString('hex')
    };

    await this.blocks.create(template);
  }

  async _handleConnectMessage (entry, block) {
    try {
      const count = await this.wallet.database.addBlock(entry, block.txs);
      this.emit('log', `Added block to wallet database, transactions added: ${count}`);
    } catch (exception) {
      this.emit('error', `Could not add block to WalletDB: ${exception}`);
    }
  }

  /**
   * Hand a {@link Block} message as supplied by an {@link SPV} client.
   * @param {BlockMessage} msg A {@link Message} as passed by the {@link SPV} source.
   */
  async _handleBlockFromSPV (msg) {
    if (this.settings.verbosity >= 5) this.emit('debug', `[AUDIT] SPV received block ${msg.hash('hex')}`);
    let block = await this.blocks.create({
      hash: msg.hash('hex'),
      parent: msg.prevBlock.toString('hex'),
      transactions: msg.hashes,
      block: msg
    });

    // Update state with new block
    this._state.content.blocks[block.hash] = block;

    // if (this.settings.verbosity >= 5) this.emit('debug', `created block: ${block.hash}`);
    if (this.settings.verbosity >= 5) this.emit('debug', `[SERVICES:BITCOIN] block count: ${Object.keys(this.blocks.list()).length}`);

    let message = {
      '@type': 'BitcoinBlock',
      '@data': block
    };

    // Finalize any uncommitted changes
    // await this.commit();

    this.emit('block', message);
    this.emit('message', { '@type': 'ServiceMessage', '@data': message });
  }

  /**
   * Verify and interpret a {@link BitcoinTransaction}, as received from an
   * {@link SPVSource}.
   * @param {BitcoinTransaction} tx Incoming transaction from the SPV source.
   */
  async _handleTransactionFromSPV (tx) {
    if (this.settings.verbosity >= 5) this.emit('debug', `[AUDIT] SPV received tx ${tx.hash('hex')}`);
    let msg = {
      '@type': 'BitcoinTransaction',
      '@data': {
        hash: tx.hash('hex'),
        inputs: tx.inputs,
        outputs: tx.outputs,
        tx: tx
      }
    };

    // Update state with new transaction
    this._state.content.transactions[tx.hash('hex')] = msg['@data'];

    this.emit('transaction', msg);
    this.emit('message', { '@type': 'ServiceMessage', '@data': msg });

    return 1;
  }

  _keyNetworkNameForWif () {
    const n = this._normalizeChainName(this.settings.network || 'mainnet');
    // Playnet runs against regtest-style bitcoind (WIF/bech32 prefixes match regtest, not mainnet).
    if (n === 'playnet') return 'regtest';
    if (n === 'signet' || n === 'testnet4' || n === 'testnet5') return 'testnet';
    if (n === 'mainnet' || n === 'testnet' || n === 'regtest') return n;
    return 'mainnet';
  }

  async _dumpKeyPair (address) {
    const wif = await this._makeRPCRequest('dumpprivkey', [address]);
    const k = Key.fromWIF(wif, { network: this._keyNetworkNameForWif() });
    const priv = k.private;
    const pubHex = k.public.encodeCompressed('hex');
    return {
      privateKey: Buffer.isBuffer(priv) ? priv : Buffer.from(priv, 'hex'),
      publicKey: Buffer.from(pubHex, 'hex')
    };
  }

  async _dumpPrivateKey (address) {
    const wif = await this._makeRPCRequest('dumpprivkey', [address]);
    const k = Key.fromWIF(wif, { network: this._keyNetworkNameForWif() });
    const priv = k.private;
    return Buffer.isBuffer(priv) ? priv : Buffer.from(priv, 'hex');
  }

  async _loadPrivateKey (key) {
    return this._makeRPCRequest('importprivkey', [key]);
  }

  async _loadWallet (name) {
    if (!name) name = this.walletName;
    try {
      const info = await this._makeRPCRequest('getnetworkinfo');
      const version = parseInt(info.version);
      const useDescriptors = version >= 240000; // Descriptors became stable in v24.0

      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Loading wallet: ${name}, version: ${version}, descriptors: ${useDescriptors}`);

      const walletParams = [
        name,
        false, // disable_private_keys
        false, // TODO: enable blank, import _rootKey
        null,  // passphrase
        true,  // avoid_reuse
        useDescriptors // descriptors - only enable for newer versions
      ];

      // First try to load an existing wallet
      try {
        await this._makeRPCRequest('loadwallet', [name]);
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Successfully loaded existing wallet: ${name}`);
        return { name };
      } catch (loadError) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Load error for wallet ${name}: ${loadError.message}`);

        // If wallet doesn't exist (-18) or path doesn't exist, we need to create it
        if (loadError.code === -18 || loadError.message.includes('does not exist')) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet path does not exist, creating new wallet: ${name}`);

          try {
            await this._makeRPCRequest('createwallet', walletParams);
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Successfully created wallet: ${name}`);
            return { name };
          } catch (createError) {
            if (createError.code === -4 || (createError.message && createError.message.includes('Database already exists'))) {
              if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet DB already exists, loading: ${name}`);
              await this._makeRPCRequest('loadwallet', [name]);
              return { name };
            }
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Create error for wallet ${name}: ${createError.message}`);
            throw createError;
          }
        }

        // If wallet is already loaded (-35), that's fine
        if (loadError.code === -35) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet ${name} already loaded`);
          return { name };
        }

        // For any other error where the wallet might be in a bad state, try unloading and recreating
        try {
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Attempting to unload and recreate wallet: ${name}`);
          try {
            await this._makeRPCRequest('unloadwallet', [name]);
          } catch (unloadError) {
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Unload failed (wallet may not be loaded): ${unloadError.message}`);
          }

          await this._makeRPCRequest('createwallet', walletParams);
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Successfully recreated wallet: ${name}`);
          return { name };
        } catch (recreateError) {
          if (recreateError.code === -4 || (recreateError.message && recreateError.message.includes('Database already exists'))) {
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet DB already exists, loading: ${name}`);
            await this._makeRPCRequest('loadwallet', [name]);
            return { name };
          }
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Recreate error for wallet ${name}: ${recreateError.message}`);
          throw recreateError;
        }
      }
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet loading sequence error: ${error.message || error}`);
      throw error;
    }
  }

  async _unloadWallet (name) {
    if (!name) name = this.walletName;
    try {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Attempting to unload wallet: ${name}`);
      await this._makeRPCRequest('unloadwallet', [name]);
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Successfully unloaded wallet: ${name}`);
      return { name };
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet unloading sequence: ${error.message}`);
    }
  }

  /**
   * Attach event handlers for a supplied list of addresses.
   * @param {Shard} shard List of addresses to monitor.
   */
  async _subscribeToShard (shard) {
    for (let i = 0; i < shard.length; i++) {
      let slice = shard[i];
      // TODO: fix @types/wallet to use named types for Addresses...
      // i.e., this next line should be unnecessary!
      let address = bcoin.Address.fromString(slice.string, this.settings.network);
      if (this.settings.verbosity >= 4) this.emit('debug', `[DEBUG] [@0x${slice.string}] === ${slice.string}`);
      this.spv.pool.watchAddress(address);
    }
  }

  /**
   * Initiate outbound connections to configured SPV nodes.
   */
  async _connectSPV () {
    await this.spv.open();
    await this.spv.connect();

    // subscribe to shard...
    await this._subscribeToShard(this.wallet.shard);

    // bind listeners...
    this.spv.on('tx', this._handleTransactionFromSPV.bind(this));
    this.spv.on('block', this._handleBlockFromSPV.bind(this));

    // get peer from known address
    let addr = new NetAddress({
      host: '127.0.0.1',
      // port: this.fullnode.pool.options.port
      port: this.provider.port
    });

    // connect this.spv with fullNode
    let peer = this.spv.pool.createOutbound(addr);
    if (this.settings.verbosity >= 4) this.emit('debug', `[SERVICES:BITCOIN] Peer connection created: ${peer.host || 'unknown'}`);
    this.spv.pool.peers.add(peer);

    // start the SPV node's blockchain sync
    await this.spv.startSync();
  }

  async _connectToSeedNodes () {
    for (let i = 0; i < this.settings.seeds.length; i++) {
      this.connect(this.settings.seeds[i]);
    }
  }

  async _connectToEdgeNodes () {
    let bitcoin = this;

    for (const _id in this.settings.nodes) {
      let peer = bcoin.Peer.fromOptions({
        network: this.settings.network,
        agent: this.UAString,
        hasWitness: () => {
          return false;
        }
      });

      this.peer.on('error', this._handlePeerError.bind(this));
      this.peer.on('packet', this._handlePeerPacket.bind(this));
      this.peer.on('open', () => {
        // triggers block event
        // pre-seeds genesis block for the rest of us.
        bitcoin.peer.getBlock([bitcoin.network.genesis.hash]);
      });

      await peer.open();
      await peer.connect();

      /* try {
        let walletClient = new bclient.WalletClient({
          network: this.settings.network,
          port: node.port
        });
        let balance = await walletClient.execute('getbalance');
        if (this.settings.verbosity >= 4) this.emit('debug', `[SERVICES:BITCOIN] wallet balance: ${JSON.stringify(balance)}`);
      } catch (E) {
        this.emit('error', `[SERVICES:BITCOIN] Could not connect to trusted node: ${E.message || E}`);
      } */
    }
  }

  async _handleZMQMessage (msg) {
    let topic, content;

    // Handle both raw ZMQ messages ([topic, bytes]) and Message objects (`services/zmq`).
    if (Array.isArray(msg)) {
      topic = ZMQ_TOPIC_CASES[String(msg[0])] || String(msg[0]);
      const bytes = msg[1];
      content = { content: bytes instanceof Uint8Array ? Buffer.from(bytes).toString('hex') : String(bytes || '') };
    } else if (msg && typeof msg === 'object') {
      // `msg.type` is the wire name (BITCOIN_BLOCK_HASH); the cases use the
      // friendly name. The body is a field layout holding `{ content }`.
      topic = msg.friendlyType || msg.type;
      const parsed = typeof msg.toBuffer === 'function' ? Message.tryParseLegacyBody(msg) : null;
      content = parsed && parsed.ok ? parsed.value : msg.data;
    } else {
      this.emit('error', `[BITCOIN] Invalid message format: ${JSON.stringify(msg)}`);
      return;
    }
    const hexContent = content && typeof content === 'object' && typeof content.content === 'string'
      ? content.content
      : null;

    if (this.settings.debug) this.emit('debug', '[ZMQ] Received message on topic:', topic, 'Message length:', hexContent ? hexContent.length / 2 : 0);

    try {
      switch (topic) {
        case 'BitcoinBlock': {
          // `hashblock` drives `block` (tip, height, transactions). The raw block
          // arrives for the same tip, so it gets its own event instead of a second `block`.
          if (hexContent && hexContent.length >= 160) {
            const header = Buffer.from(hexContent.slice(0, 160), 'hex');
            const hash = Buffer.from(bitcoin.crypto.hash256(header)).reverse().toString('hex');
            this.emit('rawBlock', { raw: hexContent, hash, source: 'BitcoinBlock' });
          }
          break;
        }
        case 'BitcoinTransactionHash': {
          const txid = hexContent;
          // `rawtx` for this admission may already have been handled.
          if (!txid || this._zmqTxRecent(txid)) break;
          if (this.settings.walletWatchMempool !== false) {
            // bitcoind sends `rawtx` for the same admission; give it a moment
            // to arrive before paying an RPC for what it already carries.
            if (this._zmqReceives('rawtx')) this._deferHashTx(txid);
            else await this._fetchHashTx(txid);
          }
          break;
        }
        case 'BitcoinBlockHash': {
          const blockHashHex = hexContent;
          if (!blockHashHex) break;
          let height = null;
          let supplyAmount = null;
          try {
            const supply = await this._makeRPCRequest('gettxoutsetinfo', []);
            height = supply.height;
            supplyAmount = supply.total_amount;
            this._state.content.height = supply.height;
            this._state.content.tip = blockHashHex;
            this._state.content.supply = supply.total_amount;
            this.commit();
          } catch (e) {
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] tip supply: ${e.message || e}`);
          }

          let verboseBlock = null;
          try {
            verboseBlock = await this._makeRPCRequest('getblock', [blockHashHex, 2]);
            if (verboseBlock && verboseBlock.height != null) height = verboseBlock.height;
          } catch (e) {
            if (this.settings.debug) {
              this.emit('debug', `[FABRIC:BITCOIN] getblock(${blockHashHex},2): ${e.message || e}`);
            }
          }

          const payload = {
            tip: blockHashHex,
            hash: blockHashHex,
            height,
            supply: supplyAmount,
            tx: (verboseBlock && verboseBlock.tx) || [],
            source: 'BitcoinBlockHash'
          };
          const watchHexes = payload.tx.map((tx) => tx && tx.hex).filter(Boolean);
          if (watchHexes.length) this.broadcastWatchtower(watchHexes).catch(() => {});
          this.emit('block', payload);
          if (this.wallet && typeof this.wallet.ingestBitcoinBlock === 'function') {
            try {
              this.wallet.ingestBitcoinBlock(payload);
            } catch (e) {
              this.emit('warning', `[FABRIC:BITCOIN] wallet block ingest: ${e.message || e}`);
            }
          }
          break;
        }
        case 'BitcoinTransaction': {
          try {
            const rawHex = hexContent;
            let txid = null;
            try {
              txid = require('bitcoinjs-lib').Transaction.fromHex(rawHex).getId();
            } catch (_) { /* not a transaction: handled as unparsed below */ }
            // `hashtx` for this admission may already have been handled.
            if (rawHex && !(txid && this._zmqTxRecent(txid))) {
              if (txid) this._zmqTxMark(txid);
              this.broadcastWatchtower([rawHex]).catch(() => {});
              const event = { hex: rawHex, source: 'BitcoinTransaction' };
              if (txid) event.txid = txid;
              this.emit('transaction', event);
              if (this.wallet && typeof this.wallet.ingestBitcoinTransaction === 'function') {
                this.wallet.ingestBitcoinTransaction(rawHex, { source: 'BitcoinTransaction' });
              }
            }
            await this._refreshBalancesSoon();
          } catch (e) {
            if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] ZMQ BitcoinTransaction handler: ${e.message || e}`);
          }
          break;
        }
        default:
          if (this.settings.verbosity >= 5) this.emit('debug', `[AUDIT] Unknown ZMQ topic: ${topic}`);
      }
    } catch (exception) {
      this.emit('warning', `[FABRIC:BITCOIN] Could not process ZMQ ${topic}: ${exception && exception.message ? exception.message : exception}`);
    }
  }

  /**
   * Whether a txid was delivered by ZMQ within the pair window. bitcoind
   * publishes `rawtx` and `hashtx` for every mempool admission; the window
   * (`settings.zmqTxDedupeMs`, default 30 s) collapses that pair without
   * suppressing a later admission of the same transaction (evicted, then
   * re-accepted), which notifies again.
   * @private
   * @param {string} txid
   * @returns {boolean}
   */
  _zmqTxRecent (txid) {
    const at = this._zmqTxids ? this._zmqTxids.get(String(txid).toLowerCase()) : undefined;
    return at !== undefined && (Date.now() - at) < this._zmqTxDedupeMs();
  }

  /**
   * Record that a txid's admission was delivered (see {@link Bitcoin#_zmqTxRecent}).
   * Entries older than the window are dropped; the map is also size-bounded.
   * @private
   * @param {string} txid
   */
  _zmqTxMark (txid) {
    if (!this._zmqTxids) this._zmqTxids = new Map();
    const now = Date.now();
    const key = String(txid).toLowerCase();
    this._zmqTxids.delete(key);
    this._zmqTxids.set(key, now);
    const windowMs = this._zmqTxDedupeMs();
    // Maps iterate in insertion order, so the oldest entries come first.
    for (const [k, at] of this._zmqTxids) {
      if (this._zmqTxids.size <= ZMQ_TXID_MEMORY && now - at < windowMs) break;
      this._zmqTxids.delete(k);
    }
  }

  /** @private */
  _zmqTxDedupeMs () {
    const ms = Number(this.settings.zmqTxDedupeMs);
    return Number.isFinite(ms) && ms >= 0 ? ms : ZMQ_TX_DEDUPE_MS;
  }

  /**
   * A non-negative number setting, else the default.
   * @private
   */
  _msSetting (name, fallback) {
    const ms = Number(this.settings[name]);
    return Number.isFinite(ms) && ms >= 0 ? ms : fallback;
  }

  /**
   * Whether the ZMQ subscriber is receiving a topic right now.
   * @private
   * @param {string} name bitcoind topic (`rawtx`, …).
   */
  _zmqReceives (name) {
    const zmq = this.zmq;
    if (!zmq || !zmq.settings || !Array.isArray(zmq.settings.subscriptions)) return false;
    return zmq.settings.subscriptions.includes(name) && !(Array.isArray(zmq.paused) && zmq.paused.includes(name));
  }

  /**
   * Fetch a mempool transaction announced by `hashtx` and deliver it, unless
   * `rawtx` delivered it first.
   * @private
   * @param {string} txid
   */
  async _fetchHashTx (txid, source = 'BitcoinTransactionHash') {
    try {
      const verbose = await this._makeRPCRequest('getrawtransaction', [txid, true]);
      // Mark only once this path delivered: a failed fetch leaves `rawtx` to do it.
      // Re-check after the await in case `rawtx` won the race, or the service stopped.
      if (verbose && !this._zmqIbdStopped && !this._zmqTxRecent(txid)) {
        this._zmqTxMark(txid);
        if (verbose.hex) this.broadcastWatchtower([verbose.hex]).catch(() => {});
        this.emit('transaction', Object.assign({}, verbose, { source }));
        if (this.wallet && typeof this.wallet.ingestBitcoinTransaction === 'function') {
          this.wallet.ingestBitcoinTransaction(verbose, { source });
        }
      }
    } catch (e) {
      if (this.settings.debug) {
        this.emit('debug', `[FABRIC:BITCOIN] mempool tx fetch ${txid}: ${e.message || e}`);
      }
    }
  }

  /**
   * Hold a `hashtx` for `settings.zmqHashTxGraceMs` (default 250 ms); only
   * txids its `rawtx` didn't deliver by then are fetched.
   * @private
   * @param {string} txid
   */
  _deferHashTx (txid) {
    this._queueHashTx(txid, Date.now() + this._msSetting('zmqHashTxGraceMs', ZMQ_HASHTX_GRACE_MS));
  }

  /**
   * Queue a txid for one fetch at `due` (ms). Queued and in-flight txids
   * together never exceed `ZMQ_TXID_MEMORY`; one drainer fetches them in order.
   * @private
   * @param {string} txid
   * @param {number} due
   * @returns {boolean} Whether it was queued.
   */
  _queueHashTx (txid, due) {
    if (this._zmqIbdStopped) return false;
    if (!this._zmqHashTxPending) this._zmqHashTxPending = new Map();
    const id = String(txid).toLowerCase();
    if (this._zmqHashTxPending.has(id) || this._zmqHashTxInFlight === id) return false;
    const inFlight = this._zmqHashTxInFlight ? 1 : 0;
    if (this._zmqHashTxPending.size + inFlight >= ZMQ_TXID_MEMORY) return false;
    this._zmqHashTxPending.set(id, due);
    this._drainHashTx();
    return true;
  }

  /**
   * The single drainer of the hashtx queue: waits for each txid's grace, skips
   * those `rawtx` delivered, and fetches the rest one at a time. It stops
   * while the service is stopped or the transaction topics are paused.
   * @private
   */
  _drainHashTx () {
    if (this._zmqHashTxDraining) return;
    this._zmqHashTxDraining = true;
    const run = async () => {
      try {
        while (this._zmqHashTxPending && this._zmqHashTxPending.size && !this._zmqIbdStopped && !this._zmqTxPaused()) {
          const [id, due] = this._zmqHashTxPending.entries().next().value;
          const wait = due - Date.now();
          if (wait > 0) {
            await new Promise((resolve) => {
              this._zmqHashTxWake = resolve;
              this._zmqHashTxTimer = setTimeout(resolve, wait);
              if (typeof this._zmqHashTxTimer.unref === 'function') this._zmqHashTxTimer.unref();
            });
            this._zmqHashTxTimer = null;
            this._zmqHashTxWake = null;
            continue;
          }
          this._zmqHashTxPending.delete(id);
          if (this._zmqTxRecent(id)) continue;
          this._zmqHashTxInFlight = id;
          try {
            await this._fetchHashTx(id);
          } finally {
            this._zmqHashTxInFlight = null;
          }
        }
      } finally {
        this._zmqHashTxDraining = false;
      }
    };
    run().catch(() => {});
  }

  /**
   * Drop every queued hashtx fetch and wake the drainer so it exits.
   * @private
   */
  _clearHashTxQueue () {
    if (this._zmqHashTxPending) this._zmqHashTxPending.clear();
    if (this._zmqHashTxTimer) clearTimeout(this._zmqHashTxTimer);
    this._zmqHashTxTimer = null;
    const wake = this._zmqHashTxWake;
    this._zmqHashTxWake = null;
    if (wake) wake();
  }

  /**
   * Whether the per-transaction topics are paused (initial block download).
   * @private
   * @returns {boolean}
   */
  _zmqTxPaused () {
    const paused = this.zmq && Array.isArray(this.zmq.paused) ? this.zmq.paused : [];
    return ZMQ_TX_TOPICS.some((name) => paused.includes(name));
  }

  /**
   * After initial block download, queue every mempool transaction ZMQ has not
   * delivered: they were admitted while the topics were paused. They go to
   * the same bounded queue as `hashtx`, so the wallet and the watchtower see them.
   * @private
   * @returns {Promise<number>} How many were queued.
   */
  async _reconcileMempool () {
    if (this.settings.walletWatchMempool === false) return 0;
    const generation = this._zmqIbdGeneration;
    let txids = null;
    try {
      txids = await this._makeRPCRequest('getrawmempool', [false], { retries: 0 });
    } catch (_) {
      return 0;
    }
    if (this._zmqIbdStopped || generation !== this._zmqIbdGeneration || !Array.isArray(txids)) return 0;
    let queued = 0;
    let dropped = 0;
    const now = Date.now();
    for (const txid of txids) {
      if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid) || this._zmqTxRecent(txid)) continue;
      if (this._queueHashTx(txid, now)) queued++;
      else dropped++;
    }
    if (queued || dropped) {
      this.emit('log', `[FABRIC:BITCOIN] Mempool reconciled after initial block download: ${queued} transactions queued${dropped ? `, ${dropped} over the queue limit` : ''}`);
    }
    return queued;
  }

  /**
   * Read wallet balances after a transaction, at most once per
   * `settings.balanceRefreshMs` (default 2 s): the first read runs at once,
   * later ones inside the window share one trailing read.
   * @private
   * @returns {Promise<void>}
   */
  _refreshBalancesSoon () {
    if (this._balanceRefresh) {
      // A read already under way may predate this transaction: read once more after it.
      if (this._balanceRefreshRunning) this._balanceRefreshAgain = true;
      return this._balanceRefresh;
    }
    const windowMs = this._msSetting('balanceRefreshMs', BALANCE_REFRESH_MS);
    const wait = Math.max(0, windowMs - (Date.now() - (this._balanceRefreshAt || 0)));
    this._balanceRefresh = new Promise((resolve) => {
      this._balanceRefreshResolve = resolve;
      const run = async () => {
        this._balanceRefreshTimer = null;
        this._balanceRefreshRunning = true;
        this._balanceRefreshAt = Date.now();
        const balance = await this._makeRPCRequest('getbalances', []).catch(() => null);
        // The same shape `_syncBalances` stores: the whole `getbalances` result.
        if (balance && typeof balance === 'object' && balance.mine && !this._zmqIbdStopped) {
          this._state.balances = balance;
          this.commit();
        }
        this._balanceRefreshRunning = false;
        this._balanceRefresh = null;
        this._balanceRefreshResolve = null;
        resolve();
        if (this._balanceRefreshAgain && !this._zmqIbdStopped) {
          this._balanceRefreshAgain = false;
          this._refreshBalancesSoon().catch(() => {});
        }
      };
      if (wait === 0) {
        run();
        return;
      }
      this._balanceRefreshTimer = setTimeout(run, wait);
      if (typeof this._balanceRefreshTimer.unref === 'function') this._balanceRefreshTimer.unref();
    });
    return this._balanceRefresh;
  }

  /**
   * bitcoind publishes `rawtx` / `hashtx` for every transaction of every block
   * it connects: thousands a second during initial block download, none of
   * them mempool news. While the node is in IBD those topics are paused (the
   * publisher stops sending them) and queued hashtx fetches are dropped. IBD
   * is checked every `settings.zmqIbdPollMs` (default 30 s) for as long as
   * the service runs, so a node that falls back into IBD (restart, reindex)
   * pauses them again. Once it is over they resume, the mempool is
   * reconciled, and balances are read once. Unknown (RPC unreachable) leaves
   * them as they are. A check that answers after `stop()` changes nothing.
   * @private
   */
  async _gateZMQTransactions () {
    if (!this.zmq || typeof this.zmq.pause !== 'function' || this._zmqIbdStopped) return;
    const generation = this._zmqIbdGeneration;
    let ibd = null;
    try {
      const info = await this._makeRPCRequest('getblockchaininfo', [], { retries: 0 });
      if (info && typeof info.initialblockdownload === 'boolean') ibd = info.initialblockdownload;
    } catch (_) { /* unknown */ }
    if (this._zmqIbdStopped || generation !== this._zmqIbdGeneration) return;
    if (ibd === true) {
      if (this.zmq.pause(ZMQ_TX_TOPICS).length) {
        this.emit('log', '[FABRIC:BITCOIN] Initial block download: transaction notifications paused until the node catches up');
      }
      this._clearHashTxQueue();
    } else if (ibd === false && this.zmq.resume(ZMQ_TX_TOPICS).length) {
      this.emit('log', '[FABRIC:BITCOIN] Initial block download complete: transaction notifications resumed');
      this._reconcileMempool().catch(() => {});
      this._refreshBalancesSoon().catch(() => {});
    }
    if (this._zmqIbdTimer) clearTimeout(this._zmqIbdTimer);
    this._zmqIbdTimer = setTimeout(() => {
      this._zmqIbdTimer = null;
      if (generation === this._zmqIbdGeneration) this._gateZMQTransactions().catch(() => {});
    }, this._msSetting('zmqIbdPollMs', ZMQ_IBD_POLL_MS));
    if (typeof this._zmqIbdTimer.unref === 'function') this._zmqIbdTimer.unref();
  }

  async _startZMQ () {
    if (this.settings.verbosity >= 5) this.emit('debug', '[AUDIT] Starting ZMQ service...');
    this.zmq.on('log', (msg) => {
      if (this.settings.debug) this.emit('debug', `[ZMQ] ${msg}`);
    });

    this.zmq.on('message', this._handleZMQMessage.bind(this));

    this.zmq.on('error', (err) => {
      this.emit('error', `[ZMQ] Error: ${err.message || err}`);
    });

    this.zmq.on('connect', () => {
      this.emit('debug', '[ZMQ] Connected to Bitcoin node');
    });

    this.zmq.on('disconnect', () => {
      this.emit('debug', '[ZMQ] Disconnected from Bitcoin node');
    });

    // Check IBD before subscribing: topics paused now are never subscribed,
    // so a node still downloading blocks sends no per-transaction flood.
    this._zmqIbdStopped = false;
    this._zmqIbdGeneration = (this._zmqIbdGeneration || 0) + 1;
    await this._gateZMQTransactions();
    await this.zmq.start();
    if (this.settings.debug) this.emit('debug', '[AUDIT] ZMQ Started.');
  }

  async generateBlock (address) {
    if (!address) address = await this.getUnusedAddress();

    switch (this.settings.mode) {
      case 'rpc':
        const result = await this._makeRPCRequest('generatetoaddress', [1, address]);
        return result[0];
      case 'fabric':
        // In fabric mode, we just increment the height and return a mock block hash
        this.settings.state.height++;
        const mockHash = crypto.createHash('sha256').update(`${this.settings.state.height}`).digest('hex');
        this.settings.state.tip = mockHash;
        return mockHash;
      default:
        throw new Error('Invalid mode for block generation');
    }
  }

  async generateBlocks (count = 1, address = this.wallet.receive) {
    const blocks = [];

    // Generate the specified number of blocks
    for (let i = 0; i < count; i++) {
      const block = await this.generateBlock(address);
      blocks.push(block);
    }

    return blocks;
  }

  async getChainHeight () {
    const info = await this._makeRPCRequest('getblockchaininfo');
    return info.blocks;
  }

  async getBalances () {
    const balances = await this._makeRPCRequest('getbalances');
    return balances.mine;
  }

  async getUnusedAddress () {
    if (this.rpc) {
      try {
        await this._loadWallet(this.walletName);
        // Taproot: the cheapest input to spend later. Segwit only where the
        // wallet can't make one (Core before 22, or a non-descriptor wallet).
        let address = null;
        try {
          address = await this._makeWalletRequest('getnewaddress', ['', 'bech32m'], this.walletName);
        } catch (taprootError) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] No Taproot address (${taprootError.message || taprootError}); using segwit`);
          address = await this._makeWalletRequest('getnewaddress', ['', 'bech32'], this.walletName);
        }

        if (!address) throw new Error('No address returned from getnewaddress');
        return address;
      } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Error getting unused address: ${error.message || error}`);
        throw error;
      }
    }

    // Without bitcoind: BIP-86 Taproot (`m/86'/{coin}'/0'/0/i`) from a Key
    // instance (settings.key may be plain config), else a new key.
    let keySource = (this.settings.key && typeof this.settings.key.deriveAddress === 'function')
      ? this.settings.key
      : this._rootKey;
    if (!keySource && !this.settings.key) {
      keySource = new Key({ network: this.settings.network });
      this.settings.key = keySource;
    }
    if (!keySource) throw new Error('No key to derive a receive address from (settings.key is not a Key)');
    const index = this.settings.state.walletIndex;
    const { address } = Wallet.deriveTaprootAddress(keySource, { index, network: this.settings.network });
    this.settings.state.walletIndex++;
    this.settings.state.addresses[address] = { index, transactions: [] };
    return address;
  }

  async append (raw) {
    const block = bcoin.Block.fromRaw(raw, 'hex');
    if (this.settings.debug) this.emit('debug', `Parsed block: ${JSON.stringify(block)}`);
    const added = await this.fullnode.chain.add(block);
    if (!added) this.emit('warning', 'Block not added to chain.');
    return added;
  }

  /**
   * Connect to a Fabric {@link Peer}.
   * @param {String} addr Address to connect to.
   */
  async connect (addr) {
    try {
      this.peer.connect(addr);
    } catch (E) {
      this.emit('error', `[SERVICES:BITCOIN] Could not connect to peer: ${E.message || E}`);
    }
  }

  async _listAddresses () {
    return this._makeRPCRequest('listreceivedbyaddress', [1, true]);
  }

  /**
   * Make a single RPC request to the Bitcoin node.
   * Retries on "Work queue depth exceeded" (bitcoind temporary backpressure).
   * @param {String} method The RPC method to call.
   * @param {Array} params The parameters to pass to the RPC method.
   * @param {Object} [opts] Options. retries: max retries for work-queue errors (default 5).
   * @returns {Promise} A promise that resolves to the RPC response.
   */
  async _makeRPCRequest (method, params = [], opts = {}) {
    const maxRetries = opts.retries != null ? opts.retries : 5;
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await this._makeRPCRequestOnce(method, params);
        return result;
      } catch (err) {
        lastError = err;
        const msg = err && (err.message || err);
        const isWorkQueue = typeof msg === 'string' && msg.includes('Work queue depth exceeded');
        if (!isWorkQueue || attempt === maxRetries) {
          throw err;
        }
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Work queue depth exceeded, retrying ${method} in 100ms (attempt ${attempt + 1}/${maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    throw lastError;
  }

  /**
   * Base URL for Bitcoin REST paths (`/services/bitcoin/...`) when using explorer fallback.
   * @returns {String|null} Origin + `/services/bitcoin`, or null if fallback disabled.
   * @private
   */
  _explorerRestBase () {
    const raw = this.settings.explorerBaseUrl;
    if (raw == null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    return trimmed.replace(/\/+$/, '') + '/services/bitcoin';
  }

  /**
   * Blockchain explorer: fetch block info by hash or height.
   * Uses RPC when available; optional HTTP API when `explorerBaseUrl` is set.
   * @param {String|Number} hashOrHeight Block hash (hex) or block height.
   * @returns {Promise<Object>} Block info { hash, height, time, txcount, size, ... }.
   */
  async getBlockInfo (hashOrHeight) {
    if (this._rpcReady && this.rpc) {
      try {
        const hash = typeof hashOrHeight === 'number'
          ? await this._makeRPCRequest('getblockhash', [hashOrHeight])
          : hashOrHeight;
        const block = await this._makeRPCRequest('getblock', [hash, 1]);
        return {
          hash: block.hash,
          height: block.height,
          time: block.time,
          txcount: block.tx ? block.tx.length : 0,
          size: block.size,
          strippedsize: block.strippedsize,
          weight: block.weight,
          mediantime: block.mediantime,
          difficulty: block.difficulty,
          chainwork: block.chainwork,
          previousblockhash: block.previousblockhash,
          nextblockhash: block.nextblockhash
        };
      } catch (e) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] RPC getBlockInfo failed: ${e.message}`);
      }
    }
    const base = this._explorerRestBase();
    if (!base) {
      throw new Error('Bitcoin getBlockInfo: RPC unavailable and no explorerBaseUrl configured (set bitcoin.explorerBaseUrl or FABRIC_EXPLORER_URL for HTTP fallback).');
    }
    const url = typeof hashOrHeight === 'number'
      ? `${base}/blocks/height/${hashOrHeight}`
      : `${base}/blocks/${hashOrHeight}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Block not found: ${hashOrHeight}`);
    const block = await res.json();
    return {
      hash: block.hash,
      height: block.height,
      time: block.time,
      txcount: block.tx ? block.tx.length : 0,
      size: block.size,
      strippedsize: block.strippedsize,
      weight: block.weight,
      mediantime: block.mediantime,
      difficulty: block.difficulty,
      previousblockhash: block.previousblockhash,
      nextblockhash: block.nextblockhash
    };
  }

  /**
   * Blockchain explorer: fetch transaction info by txid.
   * Uses RPC when available; optional HTTP API when `explorerBaseUrl` is set.
   * @param {String} txid Transaction ID (hex).
   * @returns {Promise<Object>} Transaction info.
   */
  async getTransactionInfo (txid) {
    if (this._rpcReady && this.rpc) {
      try {
        const tx = await this._makeRPCRequest('getrawtransaction', [txid, true]);
        return {
          txid: tx.txid,
          hash: tx.hash,
          version: tx.version,
          size: tx.size,
          vsize: tx.vsize,
          weight: tx.weight,
          locktime: tx.locktime,
          vin: tx.vin,
          vout: tx.vout,
          blockhash: tx.blockhash,
          confirmations: tx.confirmations,
          time: tx.time,
          blocktime: tx.blocktime
        };
      } catch (e) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] RPC getTransactionInfo failed: ${e.message}`);
      }
    }
    const base = this._explorerRestBase();
    if (!base) {
      throw new Error('Bitcoin getTransactionInfo: RPC unavailable and no explorerBaseUrl configured (set bitcoin.explorerBaseUrl or FABRIC_EXPLORER_URL for HTTP fallback).');
    }
    const res = await fetch(`${base}/transactions/${txid}`);
    if (!res.ok) throw new Error(`Transaction not found: ${txid}`);
    return res.json();
  }

  /**
   * Blockchain explorer: fetch address info (balance, tx count, recent txs).
   * Requires `explorerBaseUrl` (Core has no generic address index over RPC alone).
   * @param {String} address Bitcoin address.
   * @returns {Promise<Object>} Address info { address, chain_stats, mempool_stats, recent_txs }.
   */
  async getAddressInfo (address) {
    const base = this._explorerRestBase();
    if (!base) {
      throw new Error('Bitcoin getAddressInfo requires explorerBaseUrl (set bitcoin.explorerBaseUrl or FABRIC_EXPLORER_URL).');
    }
    const res = await fetch(`${base}/addresses/${encodeURIComponent(address)}`);
    if (!res.ok) throw new Error(`Address not found: ${address}`);
    const data = await res.json();
    return {
      address: data.address,
      chain_stats: data.chain_stats || {},
      mempool_stats: data.mempool_stats || {},
      recent_txs: data.recent_txs || []
    };
  }

  /**
   * Single attempt at an RPC request (no retries).
   * @private
   */
  _makeRPCRequestOnce (method, params = []) {
    return new Promise((resolve, reject) => {
      if (!this.rpc) return reject(new Error('RPC manager does not exist'));
      this._refreshRPCAgent(this.rpc);
      this.rpc.request(method, params, (err, response) => {
        if (err) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] RPC error for ${method}(${params.join(', ')}): ${err.message || err}`);
          return reject(err);
        }

        if (!response) {
          return reject(new Error(`No response from RPC call ${method}`));
        }

        if (response.error) {
          const re = response.error;
          const msg = typeof re === 'object' && re !== null && re.message
            ? (re.code != null ? `[${re.code}] ${re.message}` : re.message)
            : JSON.stringify(re);
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] RPC response error for ${method}: ${msg}`);
          const err = re instanceof Error ? re : new Error(msg);
          if (typeof re === 'object' && re !== null && re.code != null) err.code = re.code;
          return reject(err);
        }

        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] RPC response for ${method}`);
        return resolve(response.result);
      });
    });
  }

  async _makeWalletRequest (method, params = [], wallet) {
    if (!wallet) throw new Error('Wallet name is required for wallet-specific requests');

    return new Promise((resolve, reject) => {
      if (!this.rpc) return reject(new Error('RPC manager does not exist'));

      // Reuse existing RPC config but change the URL to target the specific wallet
      const host = this.settings.host;
      const port = this.settings.rpcport;
      const auth = `${this.settings.username}:${this.settings.password}`;

      const config = {
        host: host,
        port: port,
        timeout: 300000, // 5 minute timeout for heavy operations
        headers: { Authorization: `Basic ${Buffer.from(auth, 'utf8').toString('base64')}` },
        path: `/wallet/${wallet}`,
        agent: this._rpcAgent(!!this.settings.secure)
      };

      let walletRpc;
      if (this.settings.secure) {
        walletRpc = jayson.https(config);
      } else {
        walletRpc = jayson.http(config);
      }

      walletRpc.request(method, params, (err, response) => {
        if (err) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet RPC error for ${method}(${params.join(', ')}) on wallet ${wallet}: ${err.message || err}`);
          return reject(err);
        }

        if (!response) {
          return reject(new Error(`No response from wallet RPC call ${method} on wallet ${wallet}`));
        }

        if (response.error) {
          const re = response.error;
          const msg = typeof re === 'object' && re !== null && re.message
            ? (re.code != null ? `[${re.code}] ${re.message}` : re.message)
            : JSON.stringify(re);
          if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet RPC response error for ${method} on wallet ${wallet}: ${msg}`);
          const err = re instanceof Error ? re : new Error(msg);
          if (typeof re === 'object' && re !== null && re.code != null) err.code = re.code;
          return reject(err);
        }

        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Wallet RPC response for ${method} on wallet ${wallet}`);
        return resolve(response.result);
      });
    });
  }

  async _checkAllTargetBalances () {
    for (let i = 0; i < this.settings.targets.length; i++) {
      await this._getBalanceForAddress(this.settings.targets[i]);
    }
  }

  async _getBalanceForAddress (address) {
    return this._makeRPCRequest('getreceivedbyaddress', [address]);
  }

  async _listChainBlocks () {
    return Object.keys(this._state.blocks);
  }

  async _requestBestBlockHash () {
    try {
      const hash = await this._makeRPCRequest('getbestblockhash', []);
      this.best = hash;
      await this.commit();
      return this.best;
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Error requesting best block hash: ${error.message}`);
      throw error;
    }
  }

  async _requestBlockHeader (hash) {
    return this._makeRPCRequest('getblockheader', [hash]);
  }

  async _requestRawBlockHeader (hash) {
    return this._makeRPCRequest('getblockheader', [hash, false]);
  }

  async _requestBlock (hash) {
    return this._makeRPCRequest('getblock', [hash]);
  }

  async _getMempool (_hash) {
    return this._makeRPCRequest('getrawmempool');
  }

  async _requestRawTransaction (hash) {
    return this._makeRPCRequest('getrawtransaction', [hash]);
  }

  async _syncRawBlock (hash) {
    const self = this;
    const raw = await this._requestRawBlock(hash);

    if (!self._state.blocks[hash]) {
      self._state.blocks[hash] = raw;
      const actor = new Actor({ raw });
      self.emit('block', actor);
    }

    return this;
  }

  async _requestRawBlock (hash) {
    return this._makeRPCRequest('getblock', [hash, 0]);
  }

  /**
   * Retrieve the equivalent to `getblockhash` from Bitcoin Core.
   * @param {Number} height Height of block to retrieve.
   * @returns {Object} The block hash.
   */
  async _requestBlockAtHeight (height) {
    return this._makeRPCRequest('getblockhash', [height]);
  }

  async _syncHeaderAtHeight (height) {
    const hash = await this._requestBlockAtHeight(height);
    return this._makeRPCRequest('getblockheader', [hash]);
  }

  async _getHeaderAtHeight (height) {
    const hash = await this._requestBlockAtHeight(height);
    return this._makeRPCRequest('getblockheader', [hash]);
  }

  async _requestChainHeight () {
    return this._makeRPCRequest('getblockcount', []);
  }

  async _syncChainHeight () {
    this.height = await this._makeRPCRequest('getblockcount', []);
    // this.emit('debug', `Got height:`, this.height);
    return this.height;
  }

  async _listUnspent () {
    try {
      // Ensure a wallet is loaded
      await this._loadWallet(this.walletName);
      return this._makeRPCRequest('listunspent', []);
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Error listing unspent outputs: ${error.message}`);
      // Return empty array on error
      return [];
    }
  }

  async _encodeSequenceForNBlocks (time) {
    return bip68.encode({ blocks: time });
  }

  async _encodeSequenceTargetBlock (height) {
    const locktime = bip65.encode({ blocks: height });
    return bitcoin.script.number.encode(locktime).toString('hex');
  }

  async _signRawTransactionWithWallet (rawTX, prevouts = []) {
    return this._makeRPCRequest('signrawtransaction', [rawTX, JSON.stringify(prevouts)]);
  }

  /**
   * Creates an unsigned Bitcoin transaction.
   * @param {Object} options Options for the transaction.
   * @returns {ContractProposal} Instance of the proposal.
   */
  async _createContractProposal (options = {}) {
    const mtx = new MTX();
    const keys = [];
    const rate = await this._estimateFeeRate();
    const utxos = await this._listUnspent();
    const coins = await this._getCoinsFromInputs(utxos);
    const meta = await this._getUTXOSetMeta(utxos);

    // TODO: report FundingError: Not enough funds
    await mtx.fund(coins, {
      rate: rate,
      changeAddress: options.change
    });

    return {
      change: options.change,
      inputs: utxos,
      keys: keys,
      meta: meta,
      mtx: mtx,
      // raw: raw,
      // tx: tx
    };
  }

  async _createSwapScript (options) {
    const sequence = await this._encodeSequenceTargetBlock(options.constraints.blocktime);
    const asm = `
      OP_IF OP_SHA256 ` + options.hash + ` OP_EQUALVERIFY
        ` + options.counterparty.toString('hex') + `
      OP_ELSE
        ` + sequence + `
        OP_CHECKSEQUENCEVERIFY
        OP_DROP
        ` + options.initiator.toString('hex') + `
      OP_ENDIF
      OP_CHECKSIG
    `;

    const clean = asm.trim().replace(/\s+/g, ' ');
    return bitcoin.script.fromASM(clean);
  }

  _createPayment (options) {
    return bitcoin.payments.p2wpkh({
      pubkey: options.pubkey,
      network: this.networks[this.settings.network]
    });
  }

  async _estimateFeeRate (withinBlocks = 1) {
    const estimate = await this._makeRPCRequest('estimatesmartfee', [withinBlocks]);
    return estimate.feerate;
  }

  async _getInputData (options = {}) {
    const unspent = options.input;
    const isSegwit = true;
    const redeemType = 'p2wpkh';
    const raw = await this._requestRawTransaction(unspent.txid);
    const tx = bitcoin.Transaction.fromHex(raw);

    // for non segwit inputs, you must pass the full transaction buffer
    const nonWitnessUtxo = Buffer.from(raw, 'hex');
    // for segwit inputs, you only need the output script and value as an object.
    const witnessUtxo = await this._getWitnessUTXO(tx.outs[unspent.vout]);
    const mixin = isSegwit ? { witnessUtxo } : { nonWitnessUtxo };
    const mixin2 = {};

    switch (redeemType) {
      case 'p2sh':
        mixin2.redeemScript = payment.redeem.output;
        break;
      case 'p2wsh':
        mixin2.witnessScript = payment.redeem.output;
        break;
      case 'p2sh-p2wsh':
        mixin2.witnessScript = payment.redeem.redeem.output;
        mixin2.redeemScript = payment.redeem.output;
        break;
    }

    return {
      hash: unspent.txId,
      index: unspent.vout,
      ...mixin,
      ...mixin2,
    };
  }

  /**
   * Create a Partially-Signed Bitcoin Transaction (PSBT).
   * Vin/vout are BIP-69 sorted before they are added (unsigned construction only).
   * @param {Object} options Parameters for the PSBT.
   * @returns {PSBT} Instance of the PSBT.
   */
  async _buildPSBT (options = {}) {
    if (!options.inputs) options.inputs = [];
    if (!options.outputs) options.outputs = [];

    // Get the correct network configuration
    const network = this.networks[this.settings.network];
    if (!network) {
      throw new Error(`Invalid network: ${this.settings.network}`);
    }

    // Calculate total input amount (reserved for fee / change logic)
    let _inputAmount = 0;
    for (const input of options.inputs) {
      const utxo = await this._makeRPCRequest('gettxout', [input.txid, input.vout]);
      if (utxo) {
        _inputAmount += utxo.value * SATS_PER_BTC; // Convert BTC to satoshis
      }
    }

    // Calculate total output amount (reserved for fee / change logic)
    let _outputAmount = 0;
    for (const output of options.outputs) {
      _outputAmount += output.value;
    }

    // TODO: add change output

    const sortedInputs = sortInputs(options.inputs.map((input) => Object.assign({}, input)));
    const preparedOutputs = [];
    for (let i = 0; i < options.outputs.length; i++) {
      const output = options.outputs[i];
      let sats;
      try {
        sats = toIntegerSats(output.value);
      } catch (e) {
        throw new Error(`Invalid output value for ${output.address}: ${e.message}`);
      }
      try {
        const script = bitcoin.address.toOutputScript(output.address, network);
        preparedOutputs.push({
          address: output.address,
          script,
          value: sats
        });
      } catch (e) {
        if (this.settings.debug) {
          this.emit('debug', `[FABRIC:BITCOIN] Failed to add output: ${e.message}`);
        }
        throw new Error(`Invalid address ${output.address}: ${e.message}`);
      }
    }
    const sortedOutputs = sortOutputs(preparedOutputs);

    const psbt = new bitcoin.Psbt({ network });

    for (let i = 0; i < sortedInputs.length; i++) {
      const input = sortedInputs[i];
      psbt.addInput({
        hash: input.txid,
        index: input.vout,
        sequence: -1 >>> 0
      });
    }

    for (let i = 0; i < sortedOutputs.length; i++) {
      const output = sortedOutputs[i];
      psbt.addOutput({
        script: output.script,
        value: output.value
      });
    }

    return psbt;
  }

  async _signAllInputs (psbt, keypair) {
    psbt.signAllInputs(keypair);
    return psbt;
  }

  async _finalizePSBT (psbt) {
    return psbt.finalizeAllInputs();
  }

  async _psbtToRawTX (psbt) {
    return psbt.extractTransaction().toHex();
  }

  async _createTX (options = {}) {
    const psbt = await this._buildPSBT(options);

    return psbt;
  }

  async _buildTX () {
    return new bitcoin.TransactionBuilder();
  }

  async _spendRawTX (raw) {
    return this._makeRPCRequest('sendrawtransaction', [ raw ]);
  }

  /**
   * Broadcast justice transactions for any revoked commitment in `txHexes`.
   * A filing is dropped only once every one of its transactions is accepted
   * or already settled. A prefix that does not decrypt is ignored.
   * @param {string[]} txHexes raw transactions (block or mempool)
   * @returns {Promise<string[]>} justice transactions submitted
   */
  async broadcastWatchtower (txHexes) {
    const tower = this.watchtower;
    if (!tower || !txHexes || !txHexes.length) return [];
    const hits = tower.match(txHexes);
    const sent = [];
    for (const hit of hits) {
      let keep = false;
      for (const txHex of hit.transactions) {
        try {
          await this._spendRawTX(txHex);
          sent.push(txHex);
        } catch (e) {
          if (Watchtower.broadcastSettled(e)) {
            sent.push(txHex);
          } else {
            keep = true;
            const msg = e && e.message ? e.message : String(e);
            this.emit('warning', `[FABRIC:BITCOIN] watchtower broadcast: ${msg}`);
          }
        }
      }
      if (!keep) tower.drop(hit.client, hit.hint);
    }
    return sent;
  }

  async _syncBestBlock () {
    return this._syncBestBlockHash();
  }

  async _syncBestBlockHash () {
    try {
      const best = await this._requestBestBlockHash();
      this.best = best;
      await this.commit();
      return this.best;
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Error syncing best block hash: ${error.message}`);
      throw error;
    }
  }

  async _syncHeaders () {
    const height = await this._requestChainHeight();
    for (let i = 0; i <= height; i++) {
      const hash = await this._requestBlockAtHeight(i);
      await this._syncHeadersForBlock(hash);
    }
    await this.commit();
    return this;
  }

  async _syncBalances () {
    try {
      await this._loadWallet(this.walletName);
      const balances = await this._makeRPCRequest('getbalances');
      this._state.balances = balances;
      this.commit();
      return balances;
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Error syncing balances: ${error.message}`);
      return this._state.balances;
    }
  }

  async _syncChainInfoOverRPC () {
    // Try to get the reported Genesis Block (Chain ID)
    try {
      this.genesis = await this._requestBlockAtHeight(0);
    } catch (exception) {
      this.emit('error', `Could not retrive genesis block: ${JSON.stringify(exception)}`);
    }

    // Get the best block hash (and height)
    const best = await this._syncBestBlockHash();
    const height = await this._syncChainHeight();

    this.best = best;
    this.height = height;

    this.commit();

    return this;
  }

  async _syncRawHeadersForBlock (hash) {
    const header = await this._requestRawBlockHeader(hash);
    if (header.error) return this.emit('error', header.error);
    const raw =  Buffer.from(header, 'hex');
    this.headers.push(raw);
    if (this.settings.debug) this.emit('debug', `raw headers[${hash}] = ${JSON.stringify(header)}`);
    return this;
  }

  async _syncHeadersForBlock (hash) {
    const header = await this._requestBlockHeader(hash);
    this.headers[hash] = header;
    if (this.settings.debug) this.emit('debug', `headers[${hash}] = ${JSON.stringify(header)}`);
    this.commit();
    return this;
  }

  async _syncChainHeadersOverRPC () {
    const start = Date.now();

    let last = 0;
    let rate = 0;
    let before = 0;

    for (let i = 0; i <= this.height; i++) {
      if (this.settings.debug) this.emit('debug', `Getting block headers: ${i} of ${this.height}`);

      const now = Date.now();
      const progress = now - start;
      const hash = await this._requestBlockAtHeight(i);
      await this._syncRawHeadersForBlock(hash);

      const epoch = Math.floor((progress / 1000) % 1000);
      // this.emit('debug', `timing: epochs[${epoch}] ${now} ${progress} ${i} ${epoch} ${rate}/sec`);

      if (epoch > last) {
        rate = `${i - before}`;
        before = i;
        last = epoch;

        if (this.settings.debug) this.emit('debug', `timing: epochs[${epoch}] ${now} ${i} processed @ ${rate}/sec (${progress/1000}s elapsed)`);
      }
    }

    return this;
  }

  async _syncRawChainOverRPC () {
    // TODO: async (i.e., Promise.all) chainsync
    for (let i = 0; i <= this.height; i++) {
      this.emit('log', `Getting block: ${i}`);
      const hash = await this._requestBlockAtHeight(i);
      this._state.chain[i] = hash;
      this.emit('log', `blocks[${i}] = ${hash}`);
      await this._syncRawBlock(hash); // state updates happen here
    }
  }

  async _syncChainOverRPC () {
    await this._syncChainInfoOverRPC();

    this.emit('log', `Beginning chain sync for height ${this.height} with best block: ${this.best}`);

    await this._syncBestBlock();
    await this._syncSupply();
    await this._syncBalances();
    // await this._syncChainHeadersOverRPC(this.best);
    // await this._syncRawChainOverRPC();

    this.state.status = 'READY';
    this.emit('sync', {
      best: this.best,
      height: this.height
    });

    this.commit();

    return this;
  }

  async _syncSupply () {
    const supply = await this._makeRPCRequest('gettxoutsetinfo');
    this._state.content.supply = supply.total_amount;
    this.commit();
    return this;
  }

  async _syncWithRPC () {
    try {
      await this._syncChainOverRPC();
      await this.commit();
    } catch (error) {
      // Route sync failures into Fabric's error channel instead of stderr to avoid TUI corruption
      this.emit('error', `[FABRIC:BITCOIN] Sync failed: ${error.message || error}`);
      throw error;
    }
    return this;
  }

  async _isBitcoindOnline () {
    try {
      // Try to get blockchain info - this will fail if bitcoind is not ready
      await this._makeRPCRequest('getblockchaininfo', []);
      return true;
    } catch (error) {
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Bitcoind not yet ready: ${error.message}`);
      return false;
    }
  }

  async _waitForBitcoind (maxAttempts = 32, initialDelay = 2000) {
    if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Waiting for bitcoind to be ready...');
    let attempts = 0;
    let delay = initialDelay;

    while (attempts < maxAttempts) {
      try {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Attempt ${attempts + 1}/${maxAttempts} to connect to bitcoind on port ${this.settings.rpcport}...`);

        // Check multiple RPC endpoints to ensure full readiness
        const checks = [
          this._makeRPCRequest('getblockchaininfo'),
          this._makeRPCRequest('getnetworkinfo')
        ];

        // Wait for all checks to complete
        const [chainInfo] = await Promise.all(checks);

        const detectedNetwork = this._normalizeChainName(chainInfo && chainInfo.chain);
        const targetNetwork = this._normalizeChainName(this.settings.network || 'mainnet');
        if (detectedNetwork && targetNetwork && detectedNetwork !== targetNetwork) {
          this.emit(
            'warning',
            `[FABRIC:BITCOIN] RPC endpoint chain mismatch: detected=${detectedNetwork} expected=${targetNetwork}`
          );
          return false;
        }

        if (this.settings.debug) {
          this.emit('debug', '[FABRIC:BITCOIN] Successfully connected to bitcoind');
        }

        return true;
      } catch (error) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Connection attempt ${attempts + 1} failed: ${error.message}`);
        attempts++;

        // If we've exceeded max attempts, stop waiting but do not throw
        if (attempts >= maxAttempts) {
          this.emit('warning', `[FABRIC:BITCOIN] Failed to connect to bitcoind after ${maxAttempts} attempts: ${error.message}`);
          return false;
        }

        // Wait before next attempt with exponential backoff
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Waiting ${delay}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 1.5, 10000); // Exponential backoff with max 10s delay
        continue; // Continue to next attempt
      }
    }

    // Should never reach here due to maxAttempts check in catch block
    return false;
  }

  _defaultBitcoinP2pPort (network) {
    const n = String(network || '').toLowerCase();
    if (n === 'regtest' || n === 'playnet') return 18444;
    if (n === 'testnet') return 18333;
    if (n === 'testnet4') return 48333;
    if (n === 'testnet5') return 18353;
    if (n === 'signet') return 38333;
    return 8333;
  }

  /**
   * Normalize `host` or `host:port` for Bitcoin Core `addnode`.
   * IPv6 must use brackets: `[::1]:18444`. If port is omitted, the default P2P port for {@link settings.network} is appended.
   * @param {string} peer
   * @returns {string|null}
   */
  _normalizeP2pPeerAddress (peer) {
    const raw = String(peer || '').trim();
    if (!raw) return null;
    if (raw.startsWith('[')) {
      const close = raw.indexOf(']');
      if (close === -1) return null;
      if (raw[close + 1] === ':' && /^\d+$/.test(raw.slice(close + 2))) return raw;
      return `${raw.slice(0, close + 1)}:${this._defaultBitcoinP2pPort(this.settings.network)}`;
    }
    if (!raw.includes(':')) {
      return `${raw}:${this._defaultBitcoinP2pPort(this.settings.network)}`;
    }
    const lastColon = raw.lastIndexOf(':');
    const hostPart = raw.slice(0, lastColon);
    const portPart = raw.slice(lastColon + 1);
    if (/^\d+$/.test(portPart) && (hostPart.includes(':') === false || hostPart.startsWith('['))) {
      return raw;
    }
    return raw;
  }

  _shouldApplyP2pAddNodes () {
    if (this.settings.p2pAddNodesAllowMainnet) return true;
    const n = String(this.settings.network || '').toLowerCase();
    return n === 'regtest' || n === 'signet' || n === 'testnet' || n === 'testnet4' || n === 'testnet5' || n === 'playnet';
  }

  /**
   * Connect to Bitcoin P2P peers via RPC (`addnode`). Best-effort per peer; failures emit `warning`.
   * @param {string[]} peers
   * @param {string} [command='add'] add | onetry | remove
   * @returns {Promise<string[]>} Peers successfully passed to `addnode`
   */
  async applyP2pAddNodes (peers, command = 'add') {
    const list = Array.isArray(peers) ? peers : [];
    const cmd = ['add', 'onetry', 'remove'].includes(String(command)) ? String(command) : 'add';
    const done = [];
    for (const p of list) {
      const addr = this._normalizeP2pPeerAddress(p);
      if (!addr) continue;
      try {
        await this._makeRPCRequest('addnode', [addr, cmd]);
        done.push(addr);
        this.emit('log', `[FABRIC:BITCOIN] addnode ${cmd} ${addr}`);
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        if (cmd === 'add' && (/-23\b/.test(msg) || /already added/i.test(msg))) {
          done.push(addr);
          if (this.settings && this.settings.debug) {
            this.emit('log', `[FABRIC:BITCOIN] addnode ${addr} already present`);
          }
          continue;
        }
        this.emit('warning', `[FABRIC:BITCOIN] addnode failed ${addr}: ${msg}`);
      }
    }
    return done;
  }

  /**
   * Emit `error` only when a listener is present. Node's EventEmitter throws
   * `ERR_UNHANDLED_ERROR` otherwise, which mocha reports as a second `done()`.
   * @param {*} msg
   * @returns {void}
   */
  _emitErrorSafe (msg) {
    if (this.listenerCount('error') > 0) this.emit('error', msg);
    else this.emit('warning', msg);
  }

  async createLocalNode () {
    if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Creating local node...');
    let datadir = './stores/bitcoin';
    const zmqPort = this.settings.zmq && this.settings.zmq.port ? this.settings.zmq.port : 29500;

    // TODO: use RPC auth
    const params = [
      `-port=${this.settings.port}`,
      '-rpcbind=127.0.0.1',
      '-rpcallowip=127.0.0.1',
      `-rpcport=${this.settings.rpcport}`,
      `-rpcworkqueue=128`, // Default is 16
      `-rpcthreads=8`, // Default is 4
      '-server',
      `-zmqpubrawblock=tcp://127.0.0.1:${zmqPort}`,
      `-zmqpubrawtx=tcp://127.0.0.1:${zmqPort}`,
      `-zmqpubhashtx=tcp://127.0.0.1:${zmqPort}`,
      `-zmqpubhashblock=tcp://127.0.0.1:${zmqPort}`,
      // Add reindex parameter to handle witness data
      // '-reindex',
      // Add memory management parameters
      // '-dbcache=512',
      // '-maxmempool=100',
      // '-maxconnections=10',
      // Reduce memory usage for validation
      // '-par=1'
    ];

    const useCookieAuth = !(this.settings.username && this.settings.password);
    if (this.settings.username && this.settings.password) {
      params.push(`-rpcuser=${this.settings.username}`);
      params.push(`-rpcpassword=${this.settings.password}`);
    }
    // When no credentials are set, we do not pass -rpcuser/-rpcpassword so bitcoind
    // uses cookie auth; we then read the cookie file and use it for the RPC client.

    // Configure network
    switch (this.settings.network) {
      default:
      case 'mainnet':
        datadir = (this.settings.constraints.storage.size) ? './stores/bitcoin-mainnet-pruned' : './stores/bitcoin-mainnet';
        break;
      case 'testnet':
        datadir = './stores/bitcoin-testnet';
        params.push('-testnet');
        break;
      case 'testnet4':
        datadir = './stores/bitcoin-testnet4';
        params.push('-testnet4');
        break;
      case 'testnet5':
        datadir = './stores/bitcoin-testnet5';
        params.push('-testnet5');
        break;
      case 'signet':
        datadir = './stores/bitcoin-signet';
        params.push('-signet');
        break;
      // No fee estimates without real traffic; fall back to the 1 sat/vB relay floor.
      case 'regtest':
        datadir = './stores/bitcoin-regtest';
        params.push('-regtest');
        params.push('-fallbackfee=0.00001');
        break;
      case 'playnet':
        datadir = './stores/bitcoin-playnet';
        params.push('-regtest');
        params.push('-fallbackfee=0.00001');
        break;
    }

    if (this.settings.listen === 0 || this.settings.listen === false) {
      params.push('-listen=0');
    }

    if (this.settings.datadir) {
      datadir = this.settings.datadir;
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Using custom datadir: ${datadir}`);
    }

    if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Using datadir: ${datadir}`);
    this.settings.datadir = datadir; // for downstream users accessing the settings property, e.g. for lightning nodes

    // If storage constraints are set, prune the blockchain
    const chain = this._normalizeChainName(this.settings.network || 'mainnet');
    if (chain !== 'regtest' && chain !== 'playnet' && this.settings.constraints.storage.size) {
      params.push(`-prune=${this.settings.constraints.storage.size}`);
    } else {
      params.push(`-txindex`);
    }

    // Set data directory
    params.push(`-datadir=${datadir}`);

    if (this.settings.debug) {
      const safeParams = params.map(redactSensitiveCommandArg);
      this.emit('debug', `[FABRIC:BITCOIN] Bitcoind parameters: ${safeParams.join(' ')}`);
    }

    // Start bitcoind
    if (this.settings.managed) {
      // Ensure storage directory exists
      await mkdirp(datadir);
      if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Storage directory created: ${datadir}`);

      // Allow caller to add extra args (e.g. -dnsseed=0 to avoid DNS in sandboxed environments)
      if (this.settings.bitcoinExtraParams && Array.isArray(this.settings.bitcoinExtraParams)) {
        params.push(...this.settings.bitcoinExtraParams);
      }

      // Spawn process. The cookie on disk now belongs to the previous process.
      if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Spawning bitcoind process...');
      let priorCookie = null;
      if (useCookieAuth) {
        try {
          const root = Bitcoin.resolveBitcoinDatadirForLocalAccess(datadir);
          if (root) priorCookie = await Bitcoin.snapshotRpcCookie(Bitcoin.cookiePathForBitcoind(root, this.settings.network));
        } catch (_) { priorCookie = null; }
      }
      const spawnedAt = Date.now();
      const child = children.spawn('bitcoind', params);

      // Store the child process reference
      this._nodeProcess = child;

      // Handle process events
      child.stdout.on('data', (data) => {
        const line = data.toString('utf8').trim();
        if (!line) return;
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] ${line}`);
      });

      this._bitcoindStderrBuf = '';
      child.stderr.on('data', (data) => {
        appendBitcoinStderrChunk(this, data);
      });
      child.stderr.on('end', () => {
        flushBitcoinStderrBuffer(this);
      });
      child.stderr.on('close', () => {
        flushBitcoinStderrBuffer(this);
      });

      child.on('close', (code) => {
        if (this.settings.debug) this.emit('debug', `[FABRIC:BITCOIN] Bitcoin Core exited with code ${code}`);
        this.emit('log', `[FABRIC:BITCOIN] Bitcoin Core exited with code ${code}`);
        this._nodeProcess = null;
      });

      child.on('error', (err) => {
        this._emitErrorSafe(`[FABRIC:BITCOIN] Bitcoin Core process error: ${err.message || err}`);
      });

      // Fail fast if the process exits/errors immediately after spawn.
      const earlyFailure = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.off('error', onError);
          child.off('exit', onExit);
          resolve(null);
        }, 1000);

        const onError = (err) => {
          clearTimeout(timer);
          child.off('error', onError);
          child.off('exit', onExit);
          resolve(new Error(`Bitcoin Core failed to spawn: ${err.message || err}`));
        };

        const onExit = (code, signal) => {
          clearTimeout(timer);
          child.off('error', onError);
          child.off('exit', onExit);
          resolve(new Error(`Bitcoin Core exited early with code ${code}${signal ? ` (signal ${signal})` : ''}`));
        };

        child.on('error', onError);
        child.once('exit', onExit);
      });

      if (earlyFailure) {
        this._nodeProcess = null;
        throw earlyFailure;
      }

      // Add cleanup handlers
      const cleanup = async () => {
        if (this._nodeProcess) {
          try {
            if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Cleaning up Bitcoin node...');
            this._nodeProcess.kill();
            await new Promise(resolve => {
              this._nodeProcess.on('close', () => resolve());
            });
          } catch (e) {
            this._emitErrorSafe(`[FABRIC:BITCOIN] Error during cleanup: ${e.message || e}`);
          }
        }
      };

      // Store and attach handlers with proper error attribution
      this._errorHandlers.SIGINT = cleanup;
      this._errorHandlers.SIGTERM = cleanup;
      this._errorHandlers.exit = cleanup;
      this._errorHandlers.uncaughtException = async (err) => {
        // Only handle errors from this service's child process
        if (err.source === 'bitcoin' || (this._nodeProcess && err.pid === this._nodeProcess.pid)) {
          // Avoid console.trace to keep TUI clean; surface via error channel instead.
          this._emitErrorSafe(`[FABRIC:BITCOIN] Uncaught exception from Bitcoin service: ${err.message || err}`);
          // await cleanup();
        }
      };
      this._errorHandlers.unhandledRejection = async (reason, _promise) => {
        // Only handle rejections from this service's operations
        if (reason.source === 'bitcoin' || (this._nodeProcess && reason.pid === this._nodeProcess.pid)) {
          this._emitErrorSafe('[FABRIC:BITCOIN] Unhandled rejection from Bitcoin service');
          // await cleanup();
        }
      };

      // Attach the handlers
      process.on('SIGINT', this._errorHandlers.SIGINT);
      process.on('SIGTERM', this._errorHandlers.SIGTERM);
      process.on('exit', this._errorHandlers.exit);
      process.on('uncaughtException', this._errorHandlers.uncaughtException);
      process.on('unhandledRejection', this._errorHandlers.unhandledRejection);

      // When using cookie auth, wait for bitcoind to create the cookie file then read credentials
      if (useCookieAuth) {
        const datadirRoot = Bitcoin.resolveBitcoinDatadirForLocalAccess(datadir);
        if (!datadirRoot) {
          throw new Error(`[FABRIC:BITCOIN] Invalid or unsafe datadir for cookie auth: ${datadir}`);
        }
        const cookiePath = Bitcoin.cookiePathForBitcoind(datadirRoot, this.settings.network);
        const cookieTimeoutMs = 60000;
        const cookiePollMs = 100;
        const cookieDeadline = Date.now() + cookieTimeoutMs;
        while (Date.now() < cookieDeadline) {
          const creds = await Bitcoin.readFreshRpcCookieCredentials(cookiePath, spawnedAt, priorCookie);
          if (creds) {
            this.settings.username = creds.username;
            this.settings.password = creds.password;
            this.settings.authority = `http://127.0.0.1:${this.settings.rpcport}`;
            if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Read RPC credentials from cookie file');
            break;
          }
          await new Promise(r => setTimeout(r, cookiePollMs));
        }
        if (!this.settings.username || !this.settings.password) {
          throw new Error(`[FABRIC:BITCOIN] Cookie file did not appear at ${cookiePath} within ${cookieTimeoutMs}ms`);
        }
      }

      // Initialize RPC client
      const config = {
        host: '127.0.0.1',
        port: this.settings.rpcport,
        timeout: 300000, // 5 minute timeout for heavy operations
        agent: this._rpcAgent()
      };

      const auth = `${this.settings.username}:${this.settings.password}`;
      config.headers = { Authorization: `Basic ${Buffer.from(auth, 'utf8').toString('base64')}` };

      this.rpc = jayson.http(config);

      // Wait for bitcoind to be fully online
      await this._waitForBitcoind();

      return child;
    } else {
      // Unmanaged: configure authority and credentials for connecting to external node
      const host = this.settings.host || '127.0.0.1';
      const rpcport = this.settings.rpcport || 18443;
      this.settings.authority = `http://${host}:${rpcport}`;
      if (!this.settings.username || !this.settings.password) {
        const datadirRootUnmanaged = Bitcoin.resolveBitcoinDatadirForLocalAccess(datadir);
        const cookiePathUnmanaged = datadirRootUnmanaged
          ? Bitcoin.cookiePathForBitcoind(datadirRootUnmanaged, this.settings.network)
          : null;
        if (cookiePathUnmanaged) {
          const credsUnmanaged = await Bitcoin.tryReadRpcCookieFileCredentials(cookiePathUnmanaged);
          if (credsUnmanaged) {
            this.settings.username = credsUnmanaged.username;
            this.settings.password = credsUnmanaged.password;
            if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Read RPC credentials from cookie file (unmanaged)');
          }
        }
        if (!this.settings.username || !this.settings.password) {
          this.settings.username = `fabric_${crypto.randomBytes(8).toString('hex')}`;
          this.settings.password = crypto.randomBytes(32).toString('hex');
          if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Generated placeholder RPC credentials (unmanaged, no cookie)');
        }
      }
      return null;
    }
  }

  /**
   * Start the Bitcoin service, including the initiation of outbound requests.
   */
  async start () {
    this.emit('debug', `[SERVICES:BITCOIN] Starting for network "${this.settings.network}"...`);
    this.status = 'STARTING';

    const shouldProbeExternalNode = !(
      this.settings.enforceIsolatedRegtest &&
      this.settings.managed &&
      this.settings.network === 'regtest'
    );
    const existingBitcoindFound = shouldProbeExternalNode ? await this._detectExistingBitcoind() : false;
    if (existingBitcoindFound && this.settings.managed) {
      this.emit('log', '[FABRIC:BITCOIN] Existing bitcoind detected; not starting another managed instance');
      this.settings.managed = false;
    }

    // Create and wait for local node only if managed mode is enabled
    if (this.settings.managed) {
      const node = await this.createLocalNode();
      if (!node) {
        throw new Error('Failed to create local Bitcoin node');
      }
    }

    // Bitcoin events
    if (this.peer) {
      this.peer.on('error', this._handlePeerError.bind(this));
      this.peer.on('packet', this._handlePeerPacket.bind(this));
      this.peer.on('open', () => {
        this.peer.getBlock([this.network.genesis.hash]);
      });
    }

    if (this.store) await this.store.open();

    // Set up wallet event handlers
    this.wallet.on('message', (msg) => {
      this.emit('log', `wallet msg: ${msg}`);
    });

    this.wallet.on('log', (msg) => {
      this.emit('log', `wallet log: ${msg}`);
    });

    this.wallet.on('warning', (msg) => {
      this.emit('warning', `wallet warning: ${msg}`);
    });

    this.wallet.on('error', (msg) => {
      this.emit('error', `wallet error: ${msg}`);
    });

    if (this.wallet.database) {
      this.wallet.database.on('tx', (tx) => {
        this.emit('debug', `wallet tx!!!!!! ${JSON.stringify(tx, null, '  ')}`);
      });
    }

    this.observer = monitor.observe(this._state.content);

    // Handle RPC mode
    if (this.settings.mode === 'rpc') {
      // If deprecated setting `authority` is provided, compose settings (host, port, secure).
      // Only take username/password from the URL when the URL actually contains them (e.g. http://user:pass@host);
      // otherwise leave existing credentials (e.g. from cookie auth in createLocalNode) intact.
      if (this.settings.authority) {
        const url = new URL(this.settings.authority);
        if (url.username || url.password) {
          this.settings.username = url.username;
          this.settings.password = url.password;
        }
        this.settings.host = url.hostname;
        this.settings.port = url.port;
        this.settings.secure = (url.protocol === 'https:') ? true : false;
      }

      const protocol = (this.settings.secure === true) ? 'https' : 'http';
      const host = this.settings.host || '127.0.0.1';
      const port = this.settings.rpcport || this._getDefaultRPCPort(this.settings.network);
      const config = {
        host: host,
        port: port,
        // Keep RPC timeout modest so CLI stays responsive even if bitcoind is slow/offline
        timeout: 15000,
        agent: this._rpcAgent(protocol === 'https')
      };

      if (this.settings.username && this.settings.password) {
        const auth = `${this.settings.username}:${this.settings.password}`;
        config.headers = { Authorization: `Basic ${Buffer.from(auth, 'utf8').toString('base64')}` };
      }

      if (protocol === 'https') {
        this.rpc = jayson.https(config);
      } else {
        this.rpc = jayson.http(config);
      }

      // Brief delay so bitcoind's HTTP server is ready to accept authenticated RPC after "Done loading"
      if (this._nodeProcess && this.settings.username && this.settings.password) {
        await new Promise(r => setTimeout(r, 600));
      }

      // Wait for bitcoind to be fully online; if it isn't, continue in degraded mode
      this._rpcReady = await this._waitForBitcoind();
      if (!this._rpcReady) {
        this.emit('warning', '[FABRIC:BITCOIN] bitcoind not reachable; running in degraded mode');
      } else if (this._shouldApplyP2pAddNodes() && Array.isArray(this.settings.p2pAddNodes) && this.settings.p2pAddNodes.length) {
        try {
          await this.applyP2pAddNodes(this.settings.p2pAddNodes);
        } catch (e) {
          this.emit('warning', `[FABRIC:BITCOIN] p2pAddNodes: ${e.message || e}`);
        }
      }
    }

    // Start services
    // await this.wallet.start();

    // Start ZMQ if enabled
    if (this.settings.zmq) await this._startZMQ();

    // Handle RPC mode operations
    if (this.settings.mode === 'rpc') {
      if (this._rpcReady !== false) {
        this._heart = setInterval(this.tick.bind(this), this.settings.interval);
        await this._syncWithRPC();
      } else {
        this.emit('warning', '[FABRIC:BITCOIN] Skipping RPC sync/heartbeat until bitcoind is reachable');
      }
    }

    // TODO: re-enable these
    // await this._connectToSeedNodes();
    // await this._connectToEdgeNodes();

    // TODO: re-enable SPV
    // await this._connectSPV();

    // this.peer.tryOpen();
    // END TODO

    this.emit('ready', {
      id: this.id,
      tip: this.tip
    });

    this.emit('log', '[SERVICES:BITCOIN] Service started!');

    return this;
  }

  /**
   * Stop the Bitcoin service.
   */
  async stop () {
    if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Stopping Bitcoin service...');

    // Remove all event listeners
    this.removeAllListeners();

    // Stop the heartbeat interval if it exists
    if (this._heart) {
      clearInterval(this._heart);
      delete this._heart;
    }

    // Stop the wallet
    if (this.wallet) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Stopping wallet...');
      await this.wallet.stop();
    }

    this._zmqIbdStopped = true;
    this._zmqIbdGeneration = (this._zmqIbdGeneration || 0) + 1;
    this._clearHashTxQueue();
    for (const timer of ['_zmqIbdTimer', '_balanceRefreshTimer']) {
      if (this[timer]) clearTimeout(this[timer]);
      this[timer] = null;
    }
    // A trailing refresh that will never run still settles for its callers.
    const settle = this._balanceRefreshResolve;
    this._balanceRefreshResolve = null;
    this._balanceRefresh = null;
    this._balanceRefreshAgain = false;
    if (settle) settle();

    // Stop the ZMQ service
    if (this.zmq) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Stopping ZMQ...');
      await this.zmq.stop();
    }
    // A destroyed agent opens no sockets; `_rpcAgent` builds a fresh one on the next start.
    for (const key of ['_rpcHttpAgent', '_rpcHttpsAgent']) {
      if (this[key]) {
        this[key].destroy();
        if (!this._rpcRetiredAgents) this._rpcRetiredAgents = new WeakSet();
        this._rpcRetiredAgents.add(this[key]);
      }
      this[key] = null;
    }

    // Kill the Bitcoin node process if it exists
    if (this._nodeProcess) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Stopping Bitcoin node process...');
      try {
        // First try SIGTERM for graceful shutdown
        this._nodeProcess.kill('SIGTERM');

        // Wait up to 10 seconds for graceful shutdown
        const terminated = await Promise.race([
          new Promise(resolve => this._nodeProcess.once('exit', () => resolve(true))),
          new Promise(resolve => setTimeout(() => resolve(false), 10000))
        ]);

        // If graceful shutdown failed, force kill
        if (!terminated && this._nodeProcess) {
          if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Graceful shutdown failed, using SIGKILL...');
          this._nodeProcess.kill('SIGKILL');
          await new Promise(resolve => this._nodeProcess.once('exit', resolve));
        }
      } catch (error) {
        this.emit('error', `[FABRIC:BITCOIN] Error stopping process: ${error.message || error}`);
      }
      this._nodeProcess = null;
    }

    if (this.settings.debug) this.emit('debug', '[FABRIC:BITCOIN] Service stopped');
    return this;
  }

  // Add cleanup method
  async cleanup () {
    this.emit('debug', '[FABRIC:BITCOIN] Cleaning up...');
    await this.stop();

    // Remove process event listeners if they exist
    if (this._errorHandlers) {
      Object.entries(this._errorHandlers).forEach(([event, handler]) => {
        if (handler) {
          process.removeListener(event, handler);
          this._errorHandlers[event] = null;
        }
      });
    }

    this.emit('debug', '[FABRIC:BITCOIN] Cleanup complete');
  }

}

module.exports = Bitcoin;
