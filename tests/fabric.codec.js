'use strict';

const assert = require('assert');
const playnet = require('../settings/playnet');

const Codec = require('../types/codec');
const Hash256 = require('../types/hash256');

describe('@fabric/core/types/codec', function () {
  describe('Codec', function () {
    it('is available from @fabric/core', function () {
      assert.strictEqual(Codec instanceof Function, true);
    });

    it('refuses to start without a key', function () {
      assert.throws(() => new Codec(), /key .*is required/);
      assert.throws(() => new Codec({ key: { seed: null } }), /key .*is required/);
    });

    it('takes a throwaway key only when asked (ephemeral)', function () {
      const codec = new Codec({ ephemeral: true });
      assert.strictEqual(codec.decode(codec.encode('x')), 'x');
    });

    it('uses a Key instance as given', function () {
      const Key = require('../types/key');
      const key = new Key({ xprv: playnet.key.xprv });
      const codec = new Codec({ key });
      assert.strictEqual(codec.key, key);
    });

    it('writes authenticated ciphertext that fails closed when altered', function () {
      const codec = new Codec({ key: { xprv: playnet.key.xprv } });
      const blob = codec.encode('Hello, world!');
      assert.ok(blob.startsWith('fgcm1:'));
      const parts = blob.split(':');
      const ct = Buffer.from(parts[3], 'hex');
      ct[0] ^= 1;
      parts[3] = ct.toString('hex');
      assert.strictEqual(codec.decode(parts.join(':')), null);
    });

    it('has the correct pubkey', async function () {
      const codec = new Codec(playnet);
      assert.ok(codec);
      assert.strictEqual(codec.key.pubkey, '0223cffd5e94da3c8915c6b868f06d15183c1aeffad8ddf58fcb35a428e3158e71');
    });

    it('can encode data', async function () {
      const codec = new Codec({
        ...playnet,
        key: {
          xprv: playnet.key.xprv,
          mode: 'aes-256-cbc',
          curve: 'secp256k1'
        }
      });
      const blob = codec.encode('Hello, world!');
      assert.ok(blob);
      assert.strictEqual(typeof blob, 'string');
    });

    it('can decode data', async function () {
      const encoder = new Codec({
        ...playnet,
        key: {
          xprv: playnet.key.xprv,
          mode: 'aes-256-cbc',
          curve: 'secp256k1'
        }
      });

      const decoder = new Codec({
        ...playnet,
        key: {
          xprv: playnet.key.xprv,
          mode: 'aes-256-cbc',
          curve: 'secp256k1'
        }
      });

      const blob = encoder.encode('Hello, world!');
      const data = decoder.decode(blob);

      assert.ok(data);
      assert.strictEqual(data, 'Hello, world!');
    });
  });
});
