'use strict';

const assert = require('assert');
const playnet = require('../settings/playnet');

const Store = require('../types/store');

describe('@fabric/core/types/store (encrypted)', function () {
  describe('Store.openEncrypted', function () {
    it('is available from @fabric/core', function () {
      assert.strictEqual(typeof Store.openEncrypted, 'function');
    });

    it('refuses to open without key material', function () {
      const saved = process.env.FABRIC_SEED;
      delete process.env.FABRIC_SEED;
      try {
        assert.throws(() => Store.openEncrypted(), /key .*is required/);
      } finally {
        if (saved !== undefined) process.env.FABRIC_SEED = saved;
      }
    });

    it('can instantiate smoothly', async function () {
      const store = Store.openEncrypted({ ephemeral: true });
      assert.ok(store);
    });

    it('can open and close smoothly', async function () {
      const store = Store.openEncrypted({ ephemeral: true });
      await store.open();
      await store.close();
      assert.ok(store);
    });

    it('provides the appropriate codec', async function () {
      const store = Store.openEncrypted(playnet);
      await store.open();
      await store.close();
      assert.ok(store);
      assert.ok(store.codec);
      assert.strictEqual(store.codec.key.pubkey, '0223cffd5e94da3c8915c6b868f06d15183c1aeffad8ddf58fcb35a428e3158e71');
    });

    it('can call _setEncrypted', async function () {
      const store = Store.openEncrypted(playnet);
      await store.open();

      await store._setEncrypted('/sample', {
        content: 'Hello, world!'
      });

      await store.close();
      assert.ok(store);
    });

    it('can reopen after _setEncrypted write', async function () {
      const beforeStore = Store.openEncrypted(playnet);
      const afterStore = Store.openEncrypted(playnet);

      await beforeStore.open();
      await beforeStore._setEncrypted('/sample', {
        content: 'Hello, world!',
        other: Buffer.alloc(32)
      });
      await beforeStore.close();

      await afterStore.open();
      const reread = await afterStore._getEncrypted('/sample');
      await afterStore.close();

      assert.ok(afterStore);
      assert.ok(afterStore.codec);
      // A second instance from the same key material reads what the first wrote.
      assert.strictEqual(JSON.parse(reread).content, 'Hello, world!');
    });

    it('can clear encrypted values by writing null', async function () {
      const store = Store.openEncrypted(playnet);
      await store.open();
      await store._setEncrypted('/sample', {
        content: 'Hello, world!',
        other: Buffer.alloc(32)
      });
      await store._setEncrypted('/sample', null);
      await store.close();
      assert.ok(store);
    });
  });
});

describe('@fabric/core/types/store (key change)', function () {
  const Key = require('../types/key');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  it('reads a value written under the legacy key and rewrites it under the current key', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-legacy-store-'));
    const master = { seed: 'aa'.repeat(32) };
    const child = new Key({ seed: 'bb'.repeat(32) });
    try {
      const before = Store.openEncrypted({ path: dir, key: master });
      await before.open();
      await before._setEncrypted('/secret', 'kept');
      await before.close();

      const after = Store.openEncrypted({ path: dir, key: child, legacyKey: master });
      await after.open();
      assert.strictEqual(String(await after._getEncrypted('/secret')), 'kept');
      await after.close();

      // Rewritten: the current key alone now opens it.
      const current = Store.openEncrypted({ path: dir, key: child });
      await current.open();
      assert.strictEqual(String(await current._getEncrypted('/secret')), 'kept');
      await current.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a legacy re-encryption never overwrites a write that landed after the read', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-legacy-store-'));
    const master = { seed: 'aa'.repeat(32) };
    const child = new Key({ seed: 'bb'.repeat(32) });
    try {
      const before = Store.openEncrypted({ path: dir, key: master });
      await before.open();
      await before._setEncrypted('/secret', 'kept');
      await before.close();

      const after = Store.openEncrypted({ path: dir, key: child, legacyKey: master });
      await after.open();
      // Hold the secrets lane so the read sees the legacy value while a newer
      // write waits, queued ahead of the read's migration.
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      after._enqueueWrite('/secrets/hold', () => gate);
      // Release the write only once the read has captured the legacy value
      // (it then asks to migrate it); the migration itself waits on the gate.
      let captured;
      const legacyRead = new Promise((resolve) => { captured = resolve; });
      const migrate = after._migrateLegacySecret.bind(after);
      after._migrateLegacySecret = (...args) => { captured(); return migrate(...args); };
      const read = after._getEncrypted('/secret');
      const write = after._setEncrypted('/secret', 'newer');
      await legacyRead;
      release();
      assert.strictEqual(String(await read), 'kept', 'the read returns what it read');
      await write;
      assert.strictEqual(String(await after._getEncrypted('/secret')), 'newer', 'the newer write stands');
      await after.close();

      const current = Store.openEncrypted({ path: dir, key: child });
      await current.open();
      assert.strictEqual(String(await current._getEncrypted('/secret')), 'newer');
      await current.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null when neither key opens a value', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-legacy-store-'));
    try {
      const before = Store.openEncrypted({ path: dir, key: { seed: 'cc'.repeat(32) } });
      await before.open();
      await before._setEncrypted('/secret', 'other');
      await before.close();
      const after = Store.openEncrypted({ path: dir, key: { seed: 'dd'.repeat(32) }, legacyKey: { seed: 'ee'.repeat(32) } });
      await after.open();
      assert.strictEqual(await after._getEncrypted('/secret'), null);
      await after.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('FabricShell._openStore keeps the configured key readable after moving to the node key', function () {
    const { FabricShell } = require('../types/service');
    const saved = process.env.FABRIC_SEED;
    delete process.env.FABRIC_SEED;
    try {
      const master = { seed: 'aa'.repeat(32) };
      const node = { key: new Key({ seed: 'bb'.repeat(32) }) };
      const store = FabricShell._openStore({ key: master, persistent: false }, node);
      assert.strictEqual(store.codec.key.pubkey, node.key.pubkey);
      assert.ok(store.settings.legacyCodec, 'legacy codec from settings.key');
      assert.notStrictEqual(store.settings.legacyCodec.key.pubkey, node.key.pubkey);
    } finally {
      if (saved !== undefined) process.env.FABRIC_SEED = saved;
    }
  });
});
