'use strict';

/**
 * Lightweight Blessed TUI for `fabric setup`.
 *
 * Shows the current environment (paths, identity, XPUB) and offers view,
 * backup, restore, generate, unlock, lock, idle timeout, and encrypt. Does not
 * start a Peer, Bitcoin, or Lightning service — that is the full shell
 * (`types/cli.js`).
 *
 * @fileoverview Blessed setup screen. Wallet library functions are statics on this class.
 */

const { PASSWORD_MIN_LENGTH } = require('../functions/sealedBlob');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const Wallet = require('./wallet');
const Identity = require('./identity');
const bip39 = require('../functions/bip39');
const { tryParsePersistedJson } = require('../functions/wireJson');
const { isPasswordProtectedDocument } = require('../functions/sealedBlob');
const { WALLET_FILE_MODE, writePrivateFile } = require('../functions/fabricHomeEnv');

const SETUP_PATH_MAX_LEN = 4096;
const SETUP_RESTORE_MAX_BYTES = 1024 * 1024;

/**
 * @param {string} [v]
 * @returns {boolean}
 */
function debugEnabled (v) {
  const raw = v != null ? v : process.env.FABRIC_DEBUG;
  return raw === '1' || raw === 'true';
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function isSet (value) {
  return value != null && String(value).trim() !== '';
}

/**
 * Constant-time UTF-8 compare (password confirmation / similar secrets).
 * Length is not leaked by an early return: both sides are padded to the
 * same buffer before `crypto.timingSafeEqual`.
 *
 * @param {*} left
 * @param {*} right
 * @returns {boolean}
 */
function passwordsMatch (left, right) {
  const a = Buffer.from(String(left == null ? '' : left), 'utf8');
  const b = Buffer.from(String(right == null ? '' : right), 'utf8');
  const n = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(n);
  const pb = Buffer.alloc(n);
  a.copy(pa);
  b.copy(pb);
  return crypto.timingSafeEqual(pa, pb) && a.length === b.length;
}

/**
 * Operator-supplied filesystem path (backup / restore / --wallet).
 * Absolute paths are allowed (USB / off-machine backups). Relative paths
 * resolve against `cwd`. Null bytes and oversize strings are rejected.
 *
 * @param {string} filePath
 * @param {Object} [opts]
 * @param {string} [opts.cwd]
 * @returns {string|null}
 */
function resolveSetupPath (filePath, opts = {}) {
  if (filePath == null || typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > SETUP_PATH_MAX_LEN) return null;
  const cwd = opts.cwd || process.cwd();
  let abs;
  if (path.isAbsolute(trimmed)) {
    abs = path.normalize(trimmed);
  } else {
    abs = path.normalize(path.resolve(cwd, trimmed));
  }
  if (!abs || abs.includes('\0') || !path.isAbsolute(abs)) return null;
  return abs;
}

/**
 * @param {string} absolutePath
 * @returns {string}
 */
function readResolvedSetupFile (absolutePath) {
  const p = path.normalize(String(absolutePath || ''));
  if (!p || p.includes('\0') || !path.isAbsolute(p)) {
    throw new Error('invalid setup path');
  }
  // Path already validated by resolveSetupPath.
  // nosemgrep: javascript.lang.security.audit.path-traversal.tainted-path
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error('not a regular file');
  if (st.size > SETUP_RESTORE_MAX_BYTES) throw new Error('backup file is too large');
  // nosemgrep: javascript.lang.security.audit.path-traversal.tainted-path
  return fs.readFileSync(p, { encoding: 'utf8' });
}

/**
 * @param {Wallet} wallet
 * @returns {string}
 */
function serializeWalletFile (wallet) {
  const object = wallet.export();
  const document = Object.assign({
    type: 'FabricWallet',
    format: 'plaintext',
    version: object.version,
    passwordProtected: false
  }, object);
  return JSON.stringify(document, null, '  ') + '\n';
}

/**
 * @param {string} phrase
 * @param {string} [passphrase]
 * @returns {Wallet}
 */
function walletFromPhrase (phrase, passphrase = '') {
  if (phrase == null || typeof phrase !== 'string') {
    throw new Error('Seed phrase must be a string.');
  }
  const normalized = phrase.trim().replace(/\s+/g, ' ');
  if (!bip39.validateMnemonic(normalized)) {
    throw new Error('Seed phrase must be a valid BIP39 mnemonic.');
  }
  return new Wallet({
    key: {
      seed: normalized,
      passphrase: passphrase || ''
    }
  });
}

/**
 * @param {string} xprv
 * @returns {Wallet}
 */
function walletFromXprv (xprv) {
  if (xprv == null || typeof xprv !== 'string' || !xprv.trim()) {
    throw new Error('xprv must be a non-empty string.');
  }
  return new Wallet({
    key: {
      xprv: xprv.trim()
    }
  });
}

/**
 * @param {Environment} environment
 * @param {string} [walletFile]
 * @returns {{ok: boolean}|{ok: boolean, path: string}|{ok: boolean, error: string}}
 */
function applyWalletFileOption (environment, walletFile) {
  if (!isSet(walletFile)) return { ok: true };
  const resolved = resolveSetupPath(walletFile);
  if (!resolved) return { ok: false, error: 'Invalid --wallet path.' };
  environment.settings.path = resolved;
  environment.loadWallet();
  if (environment.wallet) environment.wallet.start();
  return { ok: true, path: resolved };
}

/**
 * @param {Environment} environment
 * @returns {string}
 */
function defaultBackupPath (environment) {
  const store = (environment && environment.settings && environment.settings.store)
    ? environment.settings.store
    : path.join(os.homedir(), '.fabric');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(store, 'backups', `wallet-${stamp}.json`);
}

/**
 * @param {Environment} environment
 * @returns {string}
 */
function identityNetwork (environment) {
  if (environment && environment.settings && environment.settings.network) {
    return String(environment.settings.network);
  }
  if (isSet(process.env.FABRIC_NETWORK)) return String(process.env.FABRIC_NETWORK);
  return 'regtest';
}

/**
 * Public-only view of the local Fabric environment. Never includes seed / xprv.
 *
 * @param {Environment} environment
 * @returns {object}
 */
function snapshotEnvironment (environment) {
  const walletFile = environment.WALLET_FILE;
  const exists = typeof environment.walletExists === 'function'
    ? environment.walletExists()
    : false;
  const loaded = !!(environment.wallet && environment.wallet.key);
  const locked = !!environment.walletLocked;
  const network = identityNetwork(environment);
  const pub = environment.walletPublic || {};
  const lockSnap = environment.lockSession && typeof environment.lockSession.snapshot === 'function'
    ? environment.lockSession.snapshot()
    : null;

  const snapshot = {
    status: loaded ? 'unlocked' : (locked ? 'locked' : (exists ? 'unreadable' : 'missing')),
    home: environment.settings && environment.settings.home,
    store: environment.settings && environment.settings.store,
    walletFile,
    walletExists: exists,
    walletLoaded: loaded,
    walletLocked: locked,
    passwordProtected: false,
    lockTimeoutMinutes: lockSnap ? lockSnap.timeoutMinutes : null,
    lockRemainingMs: lockSnap ? lockSnap.remainingMs : null,
    walletId: (loaded && environment.wallet.id)
      ? String(environment.wallet.id)
      : (pub.id || null),
    network,
    identity: pub.identity || null,
    pubkey: pub.pubkey || null,
    xpub: pub.xpub || null,
    derivation: pub.derivation || null,
    bitcoin: null,
    env: {
      FABRIC_SEED: isSet(process.env.FABRIC_SEED) ? 'set' : 'unset',
      FABRIC_XPRV: isSet(process.env.FABRIC_XPRV) ? 'set' : 'unset',
      FABRIC_XPUB: isSet(process.env.FABRIC_XPUB) ? 'set' : 'unset',
      FABRIC_MNEMONIC: isSet(process.env.FABRIC_MNEMONIC) ? 'set' : 'unset',
      FABRIC_NETWORK: isSet(process.env.FABRIC_NETWORK) ? String(process.env.FABRIC_NETWORK) : 'unset',
      FABRIC_DEBUG: debugEnabled() ? 'on' : 'off'
    }
  };

  if (loaded) {
    try {
      snapshot.xpub = environment.wallet.xpub || (environment.wallet.key && environment.wallet.key.xpub) || null;
      const identity = new Identity(environment.wallet.key);
      identity._state.content.network = network;
      snapshot.identity = identity.toString();
      snapshot.pubkey = identity.pubkey || null;
      snapshot.derivation = identity.derivation || null;
    } catch (exception) {
      snapshot.status = 'partial';
      snapshot.identityError = exception.message || String(exception);
    }
  } else if (locked) {
    snapshot.identityError = null;
  } else if (exists) {
    snapshot.identityError = 'Wallet file exists but could not be loaded.';
  }

  try {
    const doc = typeof environment.readWalletDocument === 'function'
      ? environment.readWalletDocument()
      : null;
    snapshot.passwordProtected = !!(doc && isPasswordProtectedDocument(doc));
  } catch (_) {
    snapshot.passwordProtected = locked;
  }

  const conf = environment.bitcoinConfig;
  if (conf && conf.found) {
    const settings = environment.bitcoinSettings || {};
    snapshot.bitcoin = {
      found: true,
      path: conf.path || null,
      network: settings.network || null,
      host: settings.host || null,
      rpcport: settings.rpcport || null
    };
  } else {
    snapshot.bitcoin = { found: false };
  }

  return snapshot;
}

/**
 * @param {object} snapshot
 * @returns {string}
 */
function formatSnapshot (snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const rows = [
    ['Status', snapshot.status],
    ['Home', snapshot.home],
    ['Store', snapshot.store],
    ['Wallet', snapshot.walletFile],
    ['Wallet id', snapshot.walletId],
    ['Network', snapshot.network],
    ['Identity', snapshot.identity],
    ['Pubkey', snapshot.pubkey],
    ['XPUB', snapshot.xpub],
    ['Derivation', snapshot.derivation],
    ['Protected', snapshot.passwordProtected ? 'yes (AES-256-GCM)' : (snapshot.walletExists ? 'no (plaintext)' : '—')],
    ['Lock', snapshot.walletLocked ? 'locked' : (snapshot.walletLoaded ? 'unlocked' : '—')],
    ['Idle timeout', snapshot.lockTimeoutMinutes === 0
      ? 'off'
      : (snapshot.lockTimeoutMinutes != null ? `${snapshot.lockTimeoutMinutes} min` : '—')]
  ];
  if (snapshot.bitcoin && snapshot.bitcoin.found) {
    rows.push([
      'Bitcoin',
      `${snapshot.bitcoin.path || ''} · ${snapshot.bitcoin.network || ''} · ${snapshot.bitcoin.host || ''}:${snapshot.bitcoin.rpcport || ''}`
    ]);
  } else {
    rows.push(['Bitcoin', 'no bitcoin.conf']);
  }
  const env = snapshot.env || {};
  rows.push([
    'Env',
    `SEED=${env.FABRIC_SEED} XPRV=${env.FABRIC_XPRV} XPUB=${env.FABRIC_XPUB} MNEMONIC=${env.FABRIC_MNEMONIC} NETWORK=${env.FABRIC_NETWORK} DEBUG=${env.FABRIC_DEBUG}`
  ]);
  if (snapshot.identityError) rows.push(['Note', snapshot.identityError]);

  const width = rows.reduce((max, [k]) => Math.max(max, String(k).length), 0);
  return rows.map(([k, v]) => {
    const key = String(k).padEnd(width, ' ');
    const value = v == null || v === '' ? '—' : String(v).trim();
    return `${key}  ${value}`;
  }).join('\n');
}

/**
 * Seed / xprv for an explicit reveal. Callers must not log this by default.
 *
 * @param {Environment} environment
 * @returns {{ok: boolean, seed: *, xprv: *}|{ok: boolean, error: string}}
 */
function revealSecrets (environment) {
  if (environment && environment.walletLocked) {
    return { ok: false, error: 'Wallet is locked. Unlock first.' };
  }
  if (!environment || !environment.wallet || !environment.wallet.key) {
    return { ok: false, error: 'No wallet loaded.' };
  }
  const key = environment.wallet.key;
  return {
    ok: true,
    seed: key.seed || key.mnemonic || null,
    xprv: key.xprv || (key.master && typeof key.master.toBase58 === 'function' ? key.master.toBase58() : null)
  };
}

/**
 * @param {Environment} environment
 * @param {Object} [opts]
 * @param {string} [opts.passphrase] BIP39 passphrase (not the encryption password).
 * @param {string} [opts.password] Encryption password (required unless `encrypt` is false).
 * @param {boolean} [opts.encrypt=true]
 * @param {boolean} [opts.force]
 * @returns {{ok: boolean, seed: string, walletId: *, snapshot: object}|{ok: boolean, error: string}|{ok: boolean, error: string, snapshot: object}}
 */
function generateWallet (environment, opts = {}) {
  const force = !!opts.force;
  const passphrase = opts.passphrase || '';
  const encrypt = opts.encrypt !== false;
  const password = opts.password != null ? String(opts.password) : '';
  if ((environment.wallet || environment.walletExists()) && !force) {
    return {
      ok: false,
      error: 'Wallet already configured; pass force to overwrite.',
      snapshot: snapshotEnvironment(environment)
    };
  }
  if (encrypt && password.length < PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      error: `Encryption password must be at least ${PASSWORD_MIN_LENGTH} characters (use --password).`
    };
  }

  const seed = Wallet.createSeed(passphrase);
  const wallet = walletFromPhrase(seed.phrase, passphrase);
  try {
    environment.setWallet(wallet, true, { password, encrypt });
  } catch (exception) {
    return { ok: false, error: exception.message || String(exception) };
  }
  try {
    fs.chmodSync(environment.WALLET_FILE, WALLET_FILE_MODE);
  } catch (_) { /* best-effort */ }
  wallet.start();
  environment.wallet = wallet;

  return {
    ok: true,
    seed: seed.phrase,
    walletId: wallet.id,
    snapshot: snapshotEnvironment(environment)
  };
}

/**
 * @param {Environment} environment
 * @param {string} [destPath]
 * @returns {{ok: boolean, path: string}|{ok: boolean, error: string}}
 */
function backupWallet (environment, destPath) {
  const dest = destPath
    ? resolveSetupPath(destPath)
    : defaultBackupPath(environment);
  if (!dest) return { ok: false, error: 'Invalid backup path.' };

  try {
    if (environment.walletExists()) {
      const raw = environment.readWallet();
      writePrivateFile(dest, typeof raw === 'string' ? raw : String(raw ?? ''));
      return { ok: true, path: dest };
    }
    if (environment.wallet && environment.wallet.key) {
      writePrivateFile(dest, serializeWalletFile(environment.wallet));
      return { ok: true, path: dest };
    }
    return { ok: false, error: 'No wallet to back up.' };
  } catch (exception) {
    return { ok: false, error: exception.message || String(exception) };
  }
}

/**
 * @param {object} parsed
 * @param {string} [passphrase]
 * @returns {Wallet}
 */
function walletFromBackupObject (parsed, passphrase = '') {
  const object = parsed && parsed.object ? parsed.object : parsed;
  if (!object || typeof object !== 'object') {
    throw new Error('Backup is not a Fabric wallet.');
  }
  if (object.seed) return walletFromPhrase(object.seed, passphrase);
  if (object.xprv) return walletFromXprv(object.xprv);
  throw new Error('Backup is missing seed and xprv.');
}

/**
 * @param {Environment} environment
 * @param {string} sourcePath
 * @param {Object} [opts]
 * @param {boolean} [opts.force]
 * @param {string} [opts.passphrase] BIP39 passphrase for plaintext backups that store a seed.
 * @param {string} [opts.password] Unlock a sealed backup, or encrypt a plaintext restore.
 * @param {boolean} [opts.encrypt=true]
 * @returns {{ok: boolean, walletId: *, snapshot: object}|{ok: boolean, error: string}}
 */
function restoreWalletFromFile (environment, sourcePath, opts = {}) {
  const force = !!opts.force;
  const src = resolveSetupPath(sourcePath);
  if (!src) return { ok: false, error: 'Invalid restore path.' };
  if ((environment.wallet || environment.walletExists()) && !force) {
    return { ok: false, error: 'Wallet already configured; pass force to overwrite.' };
  }

  try {
    const raw = readResolvedSetupFile(src);
    const pr = tryParsePersistedJson(raw);
    if (!pr.ok) return { ok: false, error: pr.error.message || 'Backup is not valid JSON.' };

    if (isPasswordProtectedDocument(pr.value)) {
      writePrivateFile(environment.WALLET_FILE, typeof raw === 'string' ? raw : String(raw));
      environment.loadWallet();
      if (opts.password) {
        try {
          environment.unlockWallet(opts.password);
        } catch (exception) {
          return {
            ok: false,
            locked: true,
            walletId: environment.walletPublic && environment.walletPublic.id,
            snapshot: snapshotEnvironment(environment),
            error: exception.message
          };
        }
      }
      return {
        ok: true,
        locked: !!environment.walletLocked,
        walletId: (environment.wallet && environment.wallet.id) ||
          (environment.walletPublic && environment.walletPublic.id),
        snapshot: snapshotEnvironment(environment)
      };
    }

    const wallet = walletFromBackupObject(pr.value, opts.passphrase || '');
    const encrypt = opts.encrypt !== false;
    const password = opts.password != null ? String(opts.password) : '';
    if (encrypt && password.length < PASSWORD_MIN_LENGTH) {
      return {
        ok: false,
        error: `Encryption password must be at least ${PASSWORD_MIN_LENGTH} characters (use --password).`
      };
    }
    environment.setWallet(wallet, true, {
      password,
      encrypt
    });
    try {
      fs.chmodSync(environment.WALLET_FILE, WALLET_FILE_MODE);
    } catch (_) { /* best-effort */ }
    wallet.start();
    environment.wallet = wallet;
    return {
      ok: true,
      walletId: wallet.id,
      snapshot: snapshotEnvironment(environment)
    };
  } catch (exception) {
    return { ok: false, error: exception.message || String(exception) };
  }
}

/**
 * @param {Environment} environment
 * @param {string} phrase
 * @param {Object} [opts]
 * @param {boolean} [opts.force]
 * @param {string} [opts.passphrase] BIP39 passphrase.
 * @param {string} [opts.password] Encryption password (required unless `encrypt` is false).
 * @param {boolean} [opts.encrypt=true]
 * @returns {{ok: boolean, walletId: *, snapshot: object}|{ok: boolean, error: string}}
 */
function restoreWalletFromSeed (environment, phrase, opts = {}) {
  const force = !!opts.force;
  const encrypt = opts.encrypt !== false;
  const password = opts.password != null ? String(opts.password) : '';
  if ((environment.wallet || environment.walletExists()) && !force) {
    return { ok: false, error: 'Wallet already configured; pass force to overwrite.' };
  }
  if (encrypt && password.length < PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      error: `Encryption password must be at least ${PASSWORD_MIN_LENGTH} characters (use --password).`
    };
  }
  try {
    const wallet = walletFromPhrase(phrase, opts.passphrase || '');
    environment.setWallet(wallet, true, {
      password: opts.password || '',
      encrypt: opts.encrypt !== false
    });
    try {
      fs.chmodSync(environment.WALLET_FILE, WALLET_FILE_MODE);
    } catch (_) { /* best-effort */ }
    wallet.start();
    environment.wallet = wallet;
    return {
      ok: true,
      walletId: wallet.id,
      snapshot: snapshotEnvironment(environment)
    };
  } catch (exception) {
    return { ok: false, error: exception.message || String(exception) };
  }
}

/**
 * Launch the Blessed setup TUI when the operator is at an interactive terminal
 * and has not requested a one-shot flag.
 *
 * @param {Object} [opts] Commander options (command + globals).
 * @param {Object} [io]
 * @param {NodeJS.WriteStream} [io.stdout]
 * @returns {boolean}
 */
function shouldLaunchTui (opts = {}, io = {}) {
  if (opts.json) return false;
  if (opts.force) return false;
  if (opts.restore) return false;
  if (opts.unlock || opts.lock) return false;
  if (opts.timeout !== undefined && opts.timeout !== false) return false;
  if (opts.backup !== undefined && opts.backup !== false) return false;
  if (opts.noTui || opts.tui === false) return false;
  if (process.env.CI === 'true' || process.env.CI === '1') return false;
  if (process.env.FABRIC_SETUP_TUI === '0' || process.env.FABRIC_SETUP_TUI === 'false') return false;
  const stdout = io.stdout || process.stdout;
  return !!(stdout && stdout.isTTY);
}

/**
 * Print the historical toxic-waste banner plus the mnemonic.
 *
 * @param {string} phrase
 * @param {object} [extra]
 * @param {string} [extra.walletId]
 * @param {string} [extra.xpub]
 * @param {string} [extra.walletPath]
 */
function printGeneratedWallet (phrase, extra = {}) {
  console.warn('[FABRIC:CLI]', '---');
  console.warn('[FABRIC:CLI]', '[!!!]', 'WARNING!', 'TOXIC WASTE BELOW', '[!!!]');
  console.warn('[FABRIC:CLI]', '[!!!]', 'The seed phrase is PRIVATE KEY MATERIAL.');
  console.warn('[FABRIC:CLI]', '[!!!]', 'Anyone with it can spend funds and deanonymize history.');
  console.warn('[FABRIC:CLI]', '[!!!]', 'Write it down offline. DO NOT DISTRIBUTE.', '[!!!]');
  console.warn('[FABRIC:CLI]', '---');
  console.warn('[FABRIC:CLI]', `Your seed phrase:\n\n${phrase}\n`);
  if (extra.walletId) console.log('[FABRIC:CLI]', 'Wallet id:', extra.walletId);
  if (extra.xpub) console.log('[FABRIC:CLI]', 'XPUB (public):', extra.xpub);
  if (extra.walletPath) console.log('[FABRIC:CLI]', 'Saved to:', extra.walletPath);
  console.log('[FABRIC:CLI]', 'Next: run `fabric` to open the shell, or `fabric setup` to review this environment.');
}

/**
 * One-shot CLI (no TUI): inspect, backup, restore, or generate.
 *
 * @param {Environment} environment
 * @param {Object} [opts]
 * @returns {Promise<object>}
 */
async function runSetupCli (environment, opts = {}) {
  const applied = applyWalletFileOption(environment, opts.wallet);
  if (!applied.ok) {
    console.error('[FABRIC:CLI]', applied.error);
    process.exitCode = 1;
    return applied;
  }

  if (opts.json) {
    const snapshot = snapshotEnvironment(environment);
    console.log(JSON.stringify(snapshot, null, 2));
    return { ok: true, snapshot };
  }

  if (opts.backup !== undefined && opts.backup !== false) {
    const dest = (typeof opts.backup === 'string' && opts.backup.length)
      ? opts.backup
      : defaultBackupPath(environment);
    const result = backupWallet(environment, dest);
    if (!result.ok) {
      console.error('[FABRIC:CLI]', result.error);
      process.exitCode = 1;
      return result;
    }
    console.log('[FABRIC:CLI]', 'Backup written:', result.path);
    return result;
  }

  if (opts.unlock) {
    const password = opts.password || process.env.FABRIC_PASSWORD || '';
    try {
      environment.unlockWallet(password);
      console.log('[FABRIC:CLI]', 'Wallet unlocked.');
      console.log('[FABRIC:CLI]', formatSnapshot(snapshotEnvironment(environment)));
      return { ok: true, snapshot: snapshotEnvironment(environment) };
    } catch (exception) {
      console.error('[FABRIC:CLI]', exception.message || String(exception));
      process.exitCode = 1;
      return { ok: false, error: exception.message };
    }
  }

  if (opts.lock) {
    environment.lockWallet();
    console.log('[FABRIC:CLI]', 'Wallet locked.');
    return { ok: true, snapshot: snapshotEnvironment(environment) };
  }

  if (opts.timeout !== undefined && opts.timeout !== false) {
    const raw = opts.timeout === true ? '0' : String(opts.timeout).trim();
    if (!/^\d+$/.test(raw)) {
      console.error('[FABRIC:CLI]', 'Idle timeout must be a non-negative integer (minutes).');
      process.exitCode = 1;
      return { ok: false, error: 'Idle timeout must be a non-negative integer (minutes).' };
    }
    environment.setLockTimeoutMinutes(Number(raw));
    console.log('[FABRIC:CLI]', 'Lock timeout:', environment.lockSession.timeoutMinutes, 'min');
    return { ok: true, snapshot: snapshotEnvironment(environment) };
  }

  if (opts.restore) {
    const result = restoreWalletFromFile(environment, opts.restore, {
      force: !!opts.force,
      passphrase: opts.passphrase || '',
      password: opts.password || process.env.FABRIC_PASSWORD || ''
    });
    if (!result.ok) {
      console.error('[FABRIC:CLI]', result.error);
      process.exitCode = 1;
      return result;
    }
    console.log('[FABRIC:CLI]', 'Wallet restored. id:', result.walletId);
    console.log('[FABRIC:CLI]', formatSnapshot(result.snapshot));
    return result;
  }

  if ((environment.wallet || environment.walletExists()) && !opts.force) {
    console.warn('[FABRIC:CLI]', 'Wallet already configured; no data will be written. Use --force to override, or run `fabric setup` in a TTY to manage keys.');
    console.warn('[FABRIC:CLI]', '[WARNING]', '--force DESTROYS ALL DATA: DOUBLE-CHECK YOUR BACKUPS!');
    const snapshot = snapshotEnvironment(environment);
    console.log('[FABRIC:CLI]', '\n' + formatSnapshot(snapshot));
    return { ok: true, skipped: true, snapshot };
  }

  console.log('[FABRIC:CLI]', 'Generating a new seed…');
  const result = generateWallet(environment, {
    passphrase: opts.passphrase || '',
    password: opts.password || process.env.FABRIC_PASSWORD || '',
    force: !!opts.force
  });
  if (!result.ok) {
    console.error('[FABRIC:CLI]', result.error);
    process.exitCode = 1;
    return result;
  }

  printGeneratedWallet(result.seed, {
    walletId: result.walletId,
    xpub: result.snapshot && result.snapshot.xpub,
    walletPath: environment.WALLET_FILE
  });
  return result;
}


const MENU = [
  { id: 'generate', label: 'Generate / regenerate wallet…' },
  { id: 'unlock', label: 'Unlock wallet…' },
  { id: 'lock', label: 'Lock wallet now' },
  { id: 'timeout', label: 'Set idle lock timeout…' },
  { id: 'encrypt', label: 'Encrypt existing plaintext wallet…' },
  { id: 'reveal', label: 'Reveal seed (toxic waste)' },
  { id: 'backup', label: 'Backup wallet…' },
  { id: 'restore-file', label: 'Restore from backup file…' },
  { id: 'restore-seed', label: 'Restore from seed phrase…' },
  { id: 'refresh', label: 'Refresh public config' },
  { id: 'quit', label: 'Quit' }
];

/**
 * @param {Environment} environment
 * @param {Object} [settings]
 * @param {boolean} [settings.render=true]
 * @param {string} [settings.passphrase]
 * @class SetupTui
 */
class SetupTui {
  constructor (environment, settings = {}) {
    this.environment = environment;
    this.settings = Object.assign({
      render: true,
      passphrase: '',
      password: '',
      force: false
    }, settings);
    this.screen = null;
    this.elements = {};
    this._busy = false;
  }

  /**
   * @returns {Promise<object>} Public snapshot after the session ends.
   */
  async start () {
    if (this.settings.walletFile) {
      const applied = applyWalletFileOption(this.environment, this.settings.walletFile);
      if (!applied.ok) {
        throw new Error(applied.error || 'Invalid --wallet path.');
      }
    }
    if (this.settings.password && this.environment.walletLocked) {
      try {
        this.environment.unlockWallet(this.settings.password);
      } catch (_) { /* TUI can prompt */ }
    }
    if (!this.settings.render) {
      return snapshotEnvironment(this.environment);
    }
    const blessed = require('blessed');
    return this._run(blessed);
  }

  /**
   * @param {object} blessed
   * @returns {Promise<object>}
   * @private
   */
  _run (blessed) {
    const self = this;
    return new Promise((resolve, reject) => {
      try {
        self.screen = blessed.screen({
          smartCSR: true,
          title: 'Fabric Setup',
          fullUnicode: true,
          input: self.settings.input,
          output: self.settings.output,
          terminal: self.settings.terminal
        });
      } catch (exception) {
        reject(exception);
        return;
      }

      self.elements.header = blessed.box({
        parent: self.screen,
        top: 0,
        left: 0,
        right: 0,
        height: 3,
        tags: true,
        border: { type: 'line' },
        label: ' Fabric Setup ',
        content: ' Local environment · keys · backup '
      });

      self.elements.config = blessed.box({
        parent: self.screen,
        top: 3,
        left: 0,
        right: 0,
        height: '50%-3',
        tags: true,
        keys: true,
        vi: true,
        mouse: true,
        scrollable: true,
        alwaysScroll: true,
        border: { type: 'line' },
        label: ' Public configuration ',
        scrollbar: { ch: ' ', inverse: true }
      });

      self.elements.menu = blessed.list({
        parent: self.screen,
        top: '50%',
        left: 0,
        right: 0,
        bottom: 3,
        keys: true,
        vi: true,
        mouse: true,
        tags: true,
        border: { type: 'line' },
        label: ' Actions ',
        items: MENU.map((item) => item.label),
        style: {
          selected: { bg: 'white', fg: 'black' },
          item: { fg: 'white' }
        }
      });

      self.elements.status = blessed.box({
        parent: self.screen,
        bottom: 0,
        left: 0,
        right: 0,
        height: 3,
        tags: true,
        border: { type: 'line' },
        content: ' arrows/j/k  enter  q quit'
      });

      const onIdleLock = () => {
        self._setStatus('Wallet locked after idle timeout.');
        self._paint();
      };
      if (self.environment.lockSession && typeof self.environment.lockSession.on === 'function') {
        self.environment.lockSession.on('lock', onIdleLock);
      }

      const finish = () => {
        try {
          if (self.environment.lockSession && typeof self.environment.lockSession.removeListener === 'function') {
            self.environment.lockSession.removeListener('lock', onIdleLock);
          }
        } catch (_) { /* ignore */ }
        try {
          self.screen.destroy();
        } catch (_) { /* already torn down */ }
        resolve(snapshotEnvironment(self.environment));
      };

      self.screen.key(['q', 'C-c'], () => {
        if (self._busy) return;
        finish();
      });

      self.elements.menu.on('select', async (_item, index) => {
        if (self._busy) return;
        const action = MENU[index];
        if (!action) return;
        switch (action.id) {
          case 'quit':
            finish();
            return;
          default:
            break;
        }
        self._busy = true;
        try {
          await self._handle(action.id);
          if (self.environment.lockSession && typeof self.environment.lockSession.touch === 'function') {
            self.environment.lockSession.touch();
          }
        } catch (exception) {
          self._setStatus(exception.message || String(exception), true);
        }
        self._busy = false;
        self._paint();
        self.elements.menu.focus();
        self.screen.render();
      });

      self._paint();
      self.elements.menu.focus();
      self.screen.render();
    });
  }

  /**
   * @private
   */
  _paint () {
    const snapshot = snapshotEnvironment(this.environment);
    const body = formatSnapshot(snapshot);
    if (this.elements.config) this.elements.config.setContent(body);
    if (this.elements.header) {
      const statusLabels = {
        unlocked: '{green-fg}unlocked{/green-fg}',
        locked: '{yellow-fg}locked{/yellow-fg}',
        unreadable: '{red-fg}unreadable{/red-fg}'
      };
      const label = Object.prototype.hasOwnProperty.call(statusLabels, snapshot.status)
        ? statusLabels[snapshot.status]
        : '{yellow-fg}no wallet{/yellow-fg}';
      this.elements.header.setContent(` Local environment · keys · backup   status: ${label}`);
    }
    if (this.screen) this.screen.render();
  }

  /**
   * @param {string} message
   * @param {boolean} [error]
   * @private
   */
  _setStatus (message, error) {
    if (!this.elements.status) return;
    const prefix = error ? '{red-fg}error{/red-fg}  ' : '';
    this.elements.status.setContent(prefix + String(message || ''));
    if (this.screen) this.screen.render();
  }

  /**
   * @param {string} label
   * @param {string} [initial]
   * @returns {Promise<string|null>}
   * @private
   */
  _ask (label, initial = '') {
    const self = this;
    const blessed = require('blessed');
    return new Promise((resolve) => {
      const prompt = blessed.prompt({
        parent: self.screen,
        border: 'line',
        height: 9,
        width: '80%',
        top: 'center',
        left: 'center',
        label: ' Fabric Setup ',
        tags: true,
        keys: true,
        vi: true
      });
      prompt.input(label, initial, (err, value) => {
        try {
          prompt.destroy();
        } catch (_) { /* ignore */ }
        self.screen.render();
        if (err || value == null) return resolve(null);
        resolve(String(value));
      });
      self.screen.render();
    });
  }

  /**
   * Censored password prompt (does not echo).
   * @param {string} label
   * @returns {Promise<string|null>}
   * @private
   */
  _askSecret (label) {
    const self = this;
    const blessed = require('blessed');
    return new Promise((resolve) => {
      const box = blessed.box({
        parent: self.screen,
        border: 'line',
        height: 7,
        width: '80%',
        top: 'center',
        left: 'center',
        label: ' Fabric Setup ',
        tags: true,
        content: String(label || 'Password:')
      });
      const input = blessed.textbox({
        parent: box,
        top: 3,
        left: 2,
        right: 2,
        height: 1,
        censor: true,
        keys: true,
        inputOnFocus: true
      });
      const done = (value) => {
        try {
          box.destroy();
        } catch (_) { /* ignore */ }
        self.screen.render();
        resolve(value);
      };
      input.on('submit', (value) => done(value == null ? '' : String(value)));
      input.on('cancel', () => done(null));
      input.key(['escape'], () => done(null));
      input.focus();
      self.screen.render();
    });
  }

  /**
   * @param {Object} [opts]
   * @param {boolean} [opts.required=true]
   * @param {boolean} [opts.confirm=true]
   * @param {string} [opts.label]
   * @returns {Promise<string|null>}
   * @private
   */
  async _askEncryptionPassword (opts = {}) {
    const required = opts.required !== false;
    const confirm = opts.confirm !== false;
    const password = await this._askSecret(opts.label || 'Encryption password (min 8):');
    if (typeof password !== 'string') return null;
    if (!String(password).trim()) {
      if (required) {
        this._setStatus('Encryption password required.', true);
        return null;
      }
      return '';
    }
    if (String(password).length < PASSWORD_MIN_LENGTH) {
      this._setStatus(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`, true);
      return null;
    }
    if (confirm) {
      const again = await this._askSecret('Confirm encryption password:');
      if (!passwordsMatch(again, password)) {
        this._setStatus('Passwords did not match.', true);
        return null;
      }
    }
    return password;
  }

  /**
   * @param {string} message
   * @returns {Promise<boolean>}
   * @private
   */
  async _confirm (message) {
    const value = await this._ask(`${message}  Type yes to continue.`, 'no');
    if (value == null) return false;
    return /^y(es)?$/i.test(value.trim());
  }

  /**
   * @param {string} title
   * @param {string} body
   * @returns {Promise<void>}
   * @private
   */
  _showModal (title, body) {
    const self = this;
    const blessed = require('blessed');
    return new Promise((resolve) => {
      const box = blessed.box({
        parent: self.screen,
        label: ` ${title} `,
        content: body,
        top: 'center',
        left: 'center',
        width: '90%',
        height: '70%',
        border: { type: 'line' },
        tags: true,
        keys: true,
        vi: true,
        mouse: true,
        scrollable: true,
        alwaysScroll: true,
        style: {
          border: { fg: 'red' }
        }
      });
      const done = () => {
        try {
          box.destroy();
        } catch (_) { /* ignore */ }
        self.elements.menu.focus();
        self.screen.render();
        resolve();
      };
      box.key(['enter', 'escape', 'q', 'space'], done);
      box.focus();
      self.screen.render();
    });
  }

  /**
   * @param {string} id
   * @returns {Promise<void>}
   * @private
   */
  async _handle (id) {
    switch (id) {
      case 'refresh':
        this._setStatus('Refreshed public configuration.');
        return;
      case 'unlock':
        await this._unlock();
        return;
      case 'lock':
        this.environment.lockWallet();
        this._setStatus('Wallet locked.');
        return;
      case 'timeout':
        await this._timeout();
        return;
      case 'encrypt':
        await this._encrypt();
        return;
      case 'reveal':
        await this._reveal();
        return;
      case 'backup':
        await this._backup();
        return;
      case 'restore-file':
        await this._restoreFile();
        return;
      case 'restore-seed':
        await this._restoreSeed();
        return;
      case 'generate':
        await this._generate();
        return;
      default:
        return;
    }
  }

  /**
   * @private
   */
  async _unlock () {
    const password = await this._askEncryptionPassword({
      required: true,
      confirm: false,
      label: 'Encryption password:'
    });
    if (typeof password !== 'string' || !password.trim()) {
      this._setStatus('Unlock cancelled.');
      return;
    }
    try {
      this.environment.unlockWallet(password);
      this.settings.password = password;
      this._setStatus('Wallet unlocked. Idle lock is armed.');
    } catch (exception) {
      this._setStatus(exception.message || String(exception), true);
    }
  }

  /**
   * @private
   */
  async _timeout () {
    const current = this.environment.lockSession
      ? this.environment.lockSession.timeoutMinutes
      : 30;
    const value = await this._ask('Idle lock timeout in minutes (0 disables):', String(current));
    if (value == null) {
      this._setStatus('Timeout unchanged.');
      return;
    }
    this.environment.setLockTimeoutMinutes(value);
    const n = this.environment.lockSession.timeoutMinutes;
    this._setStatus(n === 0 ? 'Idle lock disabled.' : `Idle lock: ${n} minutes.`);
  }

  /**
   * @private
   */
  async _encrypt () {
    if (this.environment.walletLocked) {
      this._setStatus('Unlock the wallet before encrypting.', true);
      return;
    }
    if (!this.environment.wallet) {
      this._setStatus('No wallet loaded.', true);
      return;
    }
    const password = await this._askEncryptionPassword({
      required: true,
      confirm: true,
      label: 'New encryption password (min 8):'
    });
    if (typeof password !== 'string' || !password.trim()) {
      this._setStatus('Encrypt cancelled.');
      return;
    }
    try {
      this.environment.encryptWallet(password);
      this.settings.password = password;
      this._setStatus('Wallet encrypted at rest.');
    } catch (exception) {
      this._setStatus(exception.message || String(exception), true);
    }
  }

  /**
   * @private
   */
  async _reveal () {
    const ok = await this._confirm('Show the seed phrase on screen? Anyone who can see this terminal can steal funds.');
    if (!ok) {
      this._setStatus('Reveal cancelled.');
      return;
    }
    const secrets = revealSecrets(this.environment);
    if (!secrets.ok) {
      this._setStatus(secrets.error, true);
      return;
    }
    const lines = [
      '{red-fg}{bold}TOXIC WASTE{/bold}{/red-fg}',
      'The seed phrase is private key material. Write it down offline.',
      'Do not screenshot, paste into chat, or store in cloud-synced folders.',
      '',
      secrets.seed || '(no mnemonic on this wallet — xprv only)',
      '',
      'Press enter to hide.'
    ];
    await this._showModal('Seed (toxic waste)', lines.join('\n'));
    this._setStatus('Seed hidden. It is not written to disk by this view.');
  }

  /**
   * @private
   */
  async _backup () {
    const suggested = defaultBackupPath(this.environment);
    const dest = await this._ask('Backup file path:', suggested);
    if (dest == null || !String(dest).trim()) {
      this._setStatus('Backup cancelled.');
      return;
    }
    const result = backupWallet(this.environment, dest.trim());
    if (!result.ok) {
      this._setStatus(result.error, true);
      return;
    }
    this._setStatus('Backup written: ' + result.path);
  }

  /**
   * @private
   * @returns {boolean}
   */
  _needsForce () {
    return !!(this.environment.wallet || this.environment.walletExists());
  }

  /**
   * @private
   */
  async _restoreFile () {
    const src = await this._ask('Restore from backup file:', '');
    if (src == null || !String(src).trim()) {
      this._setStatus('Restore cancelled.');
      return;
    }
    if (this._needsForce()) {
      const ok = await this._confirm('Overwrite the current wallet from this backup? This DESTROYS local key material.');
      if (!ok) {
        this._setStatus('Restore cancelled.');
        return;
      }
    }
    const password = await this._askEncryptionPassword({
      required: false,
      confirm: false,
      label: 'Encryption password (unlock sealed backup, or seal a plaintext restore):'
    });
    if (typeof password !== 'string') {
      this._setStatus('Restore cancelled.');
      return;
    }
    const result = restoreWalletFromFile(this.environment, src.trim(), {
      force: true,
      passphrase: this.settings.passphrase || '',
      password: password
    });
    if (!result.ok) {
      this._setStatus(result.error, true);
      return;
    }
    if (password) this.settings.password = password;
    this._setStatus('Wallet restored. id: ' + result.walletId);
  }

  /**
   * @private
   */
  async _restoreSeed () {
    const phrase = await this._ask('BIP39 seed phrase (12–24 words):', '');
    if (phrase == null || !String(phrase).trim()) {
      this._setStatus('Restore cancelled.');
      return;
    }
    if (this._needsForce()) {
      const ok = await this._confirm('Overwrite the current wallet from this seed? This DESTROYS local key material.');
      if (!ok) {
        this._setStatus('Restore cancelled.');
        return;
      }
    }
    const passphrase = await this._ask('BIP39 passphrase (empty for none):', this.settings.passphrase || '');
    const password = await this._askEncryptionPassword({
      required: true,
      confirm: true,
      label: 'Encryption password (min 8, required):'
    });
    if (typeof password !== 'string' || !password.trim()) {
      this._setStatus('Restore cancelled (encryption password required).');
      return;
    }
    const result = restoreWalletFromSeed(this.environment, phrase.trim(), {
      force: true,
      passphrase: passphrase == null ? '' : passphrase,
      password: password
    });
    if (!result.ok) {
      this._setStatus(result.error, true);
      return;
    }
    this.settings.password = password;
    this._setStatus('Wallet restored from seed. id: ' + result.walletId);
  }

  /**
   * @private
   */
  async _generate () {
    const exists = this._needsForce();
    if (exists) {
      const ok = await this._confirm('Regenerate DESTROYS the current wallet. Type yes only after you have a backup.');
      if (!ok) {
        this._setStatus('Generate cancelled.');
        return;
      }
    }
    const passphrase = await this._ask('BIP39 passphrase (empty for none):', this.settings.passphrase || '');
    const password = await this._askEncryptionPassword({
      required: true,
      confirm: true,
      label: 'Encryption password (min 8, required):'
    });
    if (typeof password !== 'string' || !password.trim()) {
      this._setStatus('Generate cancelled (encryption password required).');
      return;
    }
    const result = generateWallet(this.environment, {
      force: true,
      passphrase: passphrase == null ? '' : passphrase,
      password: password
    });
    if (!result.ok) {
      this._setStatus(result.error, true);
      return;
    }
    const lines = [
      '{red-fg}{bold}TOXIC WASTE — write this down offline{/bold}{/red-fg}',
      'Anyone with this seed can spend funds and deanonymize history.',
      '',
      result.seed,
      '',
      'Wallet id: ' + result.walletId,
      'Saved to: ' + this.environment.WALLET_FILE,
      '',
      'Press enter to hide the seed and return to setup.'
    ];
    await this._showModal('New seed (toxic waste)', lines.join('\n'));
    this.settings.password = password;
    this._setStatus('Wallet saved. Next: quit, then run `fabric` to open the shell.');
  }
}


SetupTui.SETUP_PATH_MAX_LEN = SETUP_PATH_MAX_LEN;
SetupTui.SETUP_RESTORE_MAX_BYTES = SETUP_RESTORE_MAX_BYTES;
SetupTui.applyWalletFileOption = applyWalletFileOption;
SetupTui.backupWallet = backupWallet;
SetupTui.debugEnabled = debugEnabled;
SetupTui.defaultBackupPath = defaultBackupPath;
SetupTui.formatSnapshot = formatSnapshot;
SetupTui.generateWallet = generateWallet;
SetupTui.printGeneratedWallet = printGeneratedWallet;
SetupTui.readResolvedSetupFile = readResolvedSetupFile;
SetupTui.revealSecrets = revealSecrets;
SetupTui.resolveSetupPath = resolveSetupPath;
SetupTui.restoreWalletFromFile = restoreWalletFromFile;
SetupTui.restoreWalletFromSeed = restoreWalletFromSeed;
SetupTui.runSetupCli = runSetupCli;
SetupTui.serializeWalletFile = serializeWalletFile;
SetupTui.shouldLaunchTui = shouldLaunchTui;
SetupTui.snapshotEnvironment = snapshotEnvironment;
SetupTui.walletFromBackupObject = walletFromBackupObject;
SetupTui.walletFromPhrase = walletFromPhrase;
SetupTui.walletFromXprv = walletFromXprv;
SetupTui.passwordsMatch = passwordsMatch;

module.exports = SetupTui;
