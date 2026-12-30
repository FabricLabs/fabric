'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Bitcoin = require('../../services/bitcoin');

describe('@services/bitcoin bitcoind cookie / datadir paths', function () {
  it('bitcoindChainDataDirSegment matches Core layout', function () {
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('mainnet'), '');
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('regtest'), 'regtest');
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('playnet'), 'regtest');
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('testnet'), 'testnet3');
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('testnet4'), 'testnet4');
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('testnet5'), 'testnet5');
    assert.deepStrictEqual(Bitcoin.defaultStoresRelativeDirsForProbe('testnet5'), ['stores/bitcoin-testnet5']);
    assert.strictEqual(Bitcoin.bitcoindChainDataDirSegment('signet'), 'signet');
  });

  it('cookiePathForBitcoind places .cookie in chain dir or datadir root', function () {
    assert.strictEqual(
      Bitcoin.cookiePathForBitcoind('/data', 'mainnet'),
      path.join('/data', '.cookie')
    );
    assert.strictEqual(
      Bitcoin.cookiePathForBitcoind('/data', 'regtest'),
      path.join('/data', 'regtest', '.cookie')
    );
  });

  it('resolveBitcoinDatadirForLocalAccess rejects relative escape from cwd', function () {
    assert.strictEqual(Bitcoin.resolveBitcoinDatadirForLocalAccess('../outside'), null);
  });

  it('resolveBitcoinCookieFileForLocalRead rejects relative escape from cwd', function () {
    assert.strictEqual(Bitcoin.resolveBitcoinCookieFileForLocalRead('../outside/.cookie'), null);
  });

  it('buildLocalCookieProbePaths omits unresolvable env cookie path', function () {
    const list = Bitcoin.buildLocalCookieProbePaths({
      network: 'regtest',
      envCookieFile: '../../outside/.cookie'
    });
    assert.ok(!list.some((p) => String(p).includes('outside')));
  });

  it('resolveBitcoinDatadirForLocalAccess accepts safe relative path', function () {
    const got = Bitcoin.resolveBitcoinDatadirForLocalAccess('stores/bitcoin-regtest');
    assert.strictEqual(got, path.resolve(process.cwd(), 'stores/bitcoin-regtest'));
  });

  it('buildLocalCookieProbePaths includes env path and project layout for regtest', function () {
    const envCookiePath = path.join(os.tmpdir(), 'fabric-test-cookie');
    const list = Bitcoin.buildLocalCookieProbePaths({
      network: 'regtest',
      envCookieFile: envCookiePath,
      settingsDatadir: null
    });
    assert.ok(list.includes(envCookiePath));
    assert.ok(list.some((p) => p.endsWith(path.join('stores', 'bitcoin-regtest', 'regtest', '.cookie'))));
  });

  it('buildLocalCookieProbePaths includes the testnet5 store and Electron mirror', function () {
    const list = Bitcoin.buildLocalCookieProbePaths({ network: 'testnet5', settingsDatadir: null });
    assert.ok(list.some((p) => p.endsWith(path.join('stores', 'bitcoin-testnet5', 'testnet5', '.cookie'))));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const darwin = Bitcoin.buildLocalCookieProbePaths({ network: 'testnet5', settingsDatadir: null });
      assert.ok(darwin.some((p) => p.includes(`${path.sep}Electron${path.sep}`) && p.includes('bitcoin-testnet5')));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('buildLocalCookieProbePaths includes mainnet project cookie', function () {
    const list = Bitcoin.buildLocalCookieProbePaths({
      network: 'mainnet',
      settingsDatadir: null,
      constraints: {}
    });
    assert.ok(list.some((p) => p.endsWith(path.join('stores', 'bitcoin-mainnet', '.cookie'))));
  });

  it('buildRegtestCookiePathList aliases regtest network probe', function () {
    const a = Bitcoin.buildRegtestCookiePathList({ envCookieFile: null, settingsDatadir: null });
    const b = Bitcoin.buildLocalCookieProbePaths({ network: 'regtest', settingsDatadir: null });
    assert.deepStrictEqual(a, b);
  });

  it('cookiePathForChainSubtree joins datadir, chain, .cookie (or root .cookie)', function () {
    assert.strictEqual(
      Bitcoin.cookiePathForChainSubtree('/data', 'regtest'),
      path.join('/data', 'regtest', '.cookie')
    );
    assert.strictEqual(Bitcoin.cookiePathForChainSubtree('/data', ''), path.join('/data', '.cookie'));
  });

  it('cookiePathForChainSubtree rejects unknown chain subdirectory', function () {
    assert.throws(
      () => Bitcoin.cookiePathForChainSubtree('/data', '../../../etc'),
      /unsupported chain subdirectory/
    );
  });

  it('parentDirNameForCookieProbe matches dirname basename for chain layout', function () {
    assert.strictEqual(Bitcoin.parentDirNameForCookieProbe('/foo/bar/regtest/.cookie'), 'regtest');
  });

  it('readFreshRpcCookieCredentials ignores a cookie left by the previous process', async function () {
    const f = path.join(os.tmpdir(), `fabric-cookie-fresh-${process.pid}.cookie`);
    fs.writeFileSync(f, 'olduser:oldpass', 'utf8');
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(f, past, past);
    try {
      const since = Date.now();
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(f, since), null);
      const recent = new Date(since - 1000);
      fs.utimesSync(f, recent, recent);
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(f, since), null);
      const snap = await Bitcoin.snapshotRpcCookie(f);
      fs.utimesSync(f, new Date(), new Date());
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(f, since, snap), null);
      fs.writeFileSync(f, 'newuser:newpass', 'utf8');
      const creds = await Bitcoin.readFreshRpcCookieCredentials(f, since - 5000, snap);
      assert.deepStrictEqual(creds, { username: 'newuser', password: 'newpass' });
    } finally {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  });

  it('tryReadRpcCookieFileCredentials reads user:password from a .cookie file', async function () {
    const f = path.join(os.tmpdir(), `fabric-cookie-test-${process.pid}.cookie`);
    fs.writeFileSync(f, 'rpcuser:rpcpass', 'utf8');
    try {
      const creds = await Bitcoin.tryReadRpcCookieFileCredentials(f);
      assert.deepStrictEqual(creds, { username: 'rpcuser', password: 'rpcpass' });
    } finally {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  });

  it('snapshotRpcCookie and readFreshRpcCookieCredentials refuse a missing, unreadable, or racing cookie', async function () {
    assert.strictEqual(await Bitcoin.snapshotRpcCookie(''), null);
    assert.strictEqual(await Bitcoin.snapshotRpcCookie('a\0b'), null);
    assert.strictEqual(await Bitcoin.snapshotRpcCookie(path.join(os.tmpdir(), `missing-cookie-${process.pid}`)), null);
    const dir = path.join(os.tmpdir(), `fabric-cookie-dir-${process.pid}`);
    fs.mkdirSync(dir);
    const plain = path.join(os.tmpdir(), `fabric-cookie-plain-${process.pid}`);
    try {
      assert.strictEqual(await Bitcoin.snapshotRpcCookie(dir), null);
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(path.join(os.tmpdir(), `missing-cookie-read-${process.pid}`), Date.now()), null);
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(dir, Date.now()), null);
      fs.writeFileSync(plain, 'nocolon');
      assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(plain, Date.now() - 5000), null);
      fs.writeFileSync(plain, 'user:pass', 'utf8');
      const realStat = fs.promises.stat;
      let calls = 0;
      fs.promises.stat = async function () {
        const st = await realStat.apply(fs.promises, arguments);
        calls += 1;
        if (calls === 2) return { mtimeMs: st.mtimeMs + 10, size: st.size + 1 };
        return st;
      };
      try {
        assert.strictEqual(await Bitcoin.readFreshRpcCookieCredentials(plain, Date.now() - 5000), null);
      } finally {
        fs.promises.stat = realStat;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      try { fs.unlinkSync(plain); } catch { /* ignore */ }
    }
  });
});
