'use strict';

const assert = require('assert');
const { toWords, encode } = require('../types/bech32').Codec;
const Bech32 = require('../types/bech32');

describe('@fabric/core/types/bech32', function () {
  it('static decode returns prefix and bytes for a generic bech32 payload', function () {
    const payload = Buffer.from([0x01, 0x02, 0x03]);
    const str = encode('zz', toWords(payload), 'bech32');
    const d = Bech32.decode(str);
    assert.strictEqual(d.prefix, 'zz');
    assert.ok(Buffer.isBuffer(d.content));
    assert.deepStrictEqual(Buffer.from(d.content), payload);
  });

  it('toString matches functions/bech32 encode(..., bech32m) for the same payload', function () {
    const payload = Buffer.alloc(32, 2);
    const b = new Bech32({ hrp: 'bc', content: payload });
    assert.strictEqual(b.toString(), encode('bc', toWords(payload), 'bech32m'));
    assert.strictEqual(
      b.toString(),
      'bc1qgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqq2st3m'
    );
  });

  it('words accepts hex string content', function () {
    const hex = 'aabbcc';
    const b = new Bech32({ hrp: 'ab', content: hex });
    assert.deepStrictEqual(b.words, toWords(Buffer.from(hex, 'hex')));
  });

  it('encodes a BOLT11 invoice with one payment secret and bounded fields', function () {
    const Bech32 = require('../types/bech32');
    const priv = Buffer.alloc(32, 7);
    const base = { paymentHashHex: 'ab'.repeat(32), amountMsat: 1000, timestamp: 1700000000 };
    const secret = 'cd'.repeat(32);
    const decoded = Bech32.Invoice.decode(Bech32.Invoice.encode(Object.assign({ paymentSecretHex: secret }, base), priv));
    assert.strictEqual(decoded.paymentSecretHex, secret);
    assert.strictEqual(decoded.paymentHashHex, base.paymentHashHex);
    assert.match(Bech32.Invoice.decode(Bech32.Invoice.encode(base, priv)).paymentSecretHex, /^[0-9a-f]{64}$/);
    assert.throws(() => Bech32.Invoice.encode(Object.assign({}, base, { timestamp: Infinity }), priv), /timestamp/);
    assert.throws(() => Bech32.Invoice.encode(Object.assign({}, base, { expiry: '1e999' }), priv), /expiry/);
    assert.throws(() => Bech32.Invoice.encode(Object.assign({}, base, { description: 'x'.repeat(640) }), priv), /too long/);
    assert.ok(Bech32.Invoice.encode(Object.assign({}, base, { description: 'x'.repeat(639) }), priv));
  });
});
