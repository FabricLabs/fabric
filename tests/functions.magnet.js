'use strict';

const assert = require('assert');
const path = require('path');

const {
  formatMagnet,
  infoHashToBase32,
  parseMagnet
} = require('../functions/magnet');
const { aria2Args } = require('../functions/torrentFetch');
const {
  BITCOIN_CHAIN_MAGNETS,
  DEFAULT_BITCOIN_CHAIN_ID,
  bitcoinDatadir,
  bitcoinImportHint,
  chainDataDirSegment,
  getBitcoinChainMagnet,
  placementFor
} = require('../functions/bitcoinChainMagnets');
const Bitcoin = require('../services/bitcoin');

describe('functions/magnet', function () {
  it('parses a btih magnet and ignores html-escaped ampersands', function () {
    const parsed = parseMagnet('magnet:?xt=urn:btih:559BD78170502971E15E97D7572E4C824F033492&amp;dn=utxo-880000.dat&amp;xl=12&amp;tr=udp%3A%2F%2Ftracker.bitcoin.sprovoost.nl%3A6969');
    assert.strictEqual(parsed.infoHash, '559bd78170502971e15e97d7572e4c824f033492');
    assert.strictEqual(parsed.displayName, 'utxo-880000.dat');
    assert.strictEqual(parsed.exactLength, 12);
    assert.deepStrictEqual(parsed.trackers, ['udp://tracker.bitcoin.sprovoost.nl:6969']);
  });

  it('round-trips base32 infohashes', function () {
    const hex = '559bd78170502971e15e97d7572e4c824f033492';
    const magnet = formatMagnet({ infoHash: hex, displayName: 'block', base32: true });
    assert.ok(magnet.includes(`urn:btih:${infoHashToBase32(hex)}`));
    assert.strictEqual(parseMagnet(magnet).infoHash, hex);
  });

  it('rejects a v2 multihash magnet', function () {
    assert.throws(
      () => parseMagnet('magnet:?xt=urn:btmh:1220aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      /v2/
    );
  });
});

describe('Bitcoin chain magnets', function () {
  it('keeps the Core 880000 infohash and the current default snapshot', function () {
    const current = getBitcoinChainMagnet(DEFAULT_BITCOIN_CHAIN_ID);
    assert.strictEqual(current.infoHash, '3492d082655d173d3459f7a5e454f3dd4ed0101b');
    assert.strictEqual(current.kind, 'assumeutxo');
    const core = getBitcoinChainMagnet('utxo-880000');
    assert.strictEqual(core.infoHash, '559bd78170502971e15e97d7572e4c824f033492');
    assert.strictEqual(core.sha256, '43b3b1ad6e1005ffc0ff49514d0ffcc3e3ce671cc8d02da7fa7bac5405f89de4');
    assert.strictEqual(getBitcoinChainMagnet('bootstrap-317000').kind, 'bootstrap');
    for (const entry of BITCOIN_CHAIN_MAGNETS) {
      assert.strictEqual(parseMagnet(entry.magnet).infoHash, entry.infoHash);
    }
  });

  it('places snapshots beside the chain and bootstrap.dat at the datadir root', function () {
    const datadir = path.join('/tmp', 'fabric-bitcoin-datadir');
    const snapshot = placementFor(getBitcoinChainMagnet('utxo-935000'), { datadir });
    assert.strictEqual(snapshot.filePath, path.join(datadir, 'utxo-snapshots', 'utxo-935000.dat'));
    assert.ok(!snapshot.filePath.includes(`${path.sep}blocks${path.sep}`));
    const signet = placementFor(getBitcoinChainMagnet('utxo-signet-290000'), { datadir });
    assert.strictEqual(signet.filePath, path.join(datadir, 'signet', 'utxo-snapshots', 'utxo-signet-290000.dat'));
    const bootstrap = placementFor(getBitcoinChainMagnet('bootstrap-317000'), { datadir });
    assert.strictEqual(bootstrap.filePath, path.join(datadir, 'bootstrap.dat'));
    assert.ok(bitcoinImportHint(getBitcoinChainMagnet('bootstrap-317000'), bootstrap.filePath).includes('-loadblock='));
    assert.ok(bitcoinImportHint(getBitcoinChainMagnet('utxo-935000'), snapshot.filePath).includes('loadtxoutset'));
    assert.ok(bitcoinImportHint(getBitcoinChainMagnet('utxo-signet-290000'), signet.filePath).includes('-signet'));
    const spaced = path.join('/tmp', 'My Bitcoin');
    const quoted = placementFor(getBitcoinChainMagnet('utxo-935000'), { datadir: spaced });
    assert.ok(bitcoinImportHint(getBitcoinChainMagnet('utxo-935000'), quoted.filePath).includes(`'${quoted.filePath}'`));
  });

  it('uses the platform Bitcoin datadir and the same chain folders as Bitcoin Core', function () {
    const home = path.join('/tmp', 'fabric-home');
    assert.strictEqual(
      bitcoinDatadir({ home, platform: 'darwin', env: {} }),
      path.join(home, 'Library', 'Application Support', 'Bitcoin')
    );
    assert.strictEqual(
      bitcoinDatadir({ home, platform: 'linux', env: { BITCOIN_DATADIR: '/var/lib/bitcoin' } }),
      '/var/lib/bitcoin'
    );
    for (const network of ['mainnet', 'testnet', 'testnet4', 'signet', 'regtest']) {
      assert.strictEqual(chainDataDirSegment(network), Bitcoin.bitcoindChainDataDirSegment(network));
    }
  });

  it('builds an aria2c command without starting a download', function () {
    const entry = getBitcoinChainMagnet('utxo-840000');
    const args = aria2Args({
      binary: 'aria2c',
      source: entry.magnet,
      directory: '/tmp/utxo',
      filename: entry.filename,
      seedSeconds: 0
    });
    assert.strictEqual(args[0], 'aria2c');
    assert.ok(args.includes('--seed-time=0'));
    assert.ok(args.includes(`--out=${entry.filename}`));
    assert.strictEqual(args[args.length - 1], entry.magnet);
  });
});
