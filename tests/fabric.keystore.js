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
