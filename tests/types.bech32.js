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

  it('encodes the largest millisatoshi amount exactly', function () {
    const priv = Buffer.alloc(32, 7);
    const amountMsat = Number.MAX_SAFE_INTEGER;
    const invoice = Bech32.Invoice.encode({ paymentHashHex: 'ab'.repeat(32), amountMsat, timestamp: 1700000000 }, priv);
    assert.ok(invoice.startsWith(`lnbcrt${BigInt(amountMsat) * 10n}p1`));
    assert.strictEqual(Bech32.Invoice.decode(invoice).amountMsat, amountMsat);
  });

  it('refuses to decode an invoice without exactly one payment secret', function () {
    const { secp256k1 } = require('@noble/curves/secp256k1.js');
    const { sha256 } = require('@noble/hashes/sha2.js');
    const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    const polymod = (values) => {
      let chk = 1;
      for (const v of values) {
        const top = chk >>> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ v;
        for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
      }
      return chk >>> 0;
    };
    const expand = (hrp) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
    const field = (type, words) => [type, Math.floor(words.length / 32), words.length % 32].concat(words);
    const wordsToBytes = (words) => {
      let acc = 0; let bits = 0; const out = [];
      for (const w of words) { acc = (acc << 5) | w; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); } acc &= (1 << bits) - 1; }
      if (bits > 0) out.push((acc << (8 - bits)) & 0xff);
      return Buffer.from(out);
    };
    // A hand-built invoice with `secrets` payment secrets (the encoder always writes one).
    const raw = (secrets) => {
      const hrp = 'lnbcrt10n';
      let words = [0, 0, 0, 0, 0, 0, 0];
      words = words.concat(field(1, toWords(Buffer.alloc(32, 0xab))));
      for (let i = 0; i < secrets; i++) words = words.concat(field(16, toWords(Buffer.alloc(32, 0xc0 + i))));
      const digest = sha256(Buffer.concat([Buffer.from(hrp, 'utf8'), wordsToBytes(words)]));
      const rec = Buffer.from(secp256k1.sign(digest, Buffer.alloc(32, 7), { prehash: false, format: 'recovered' }));
      const data = words.concat(toWords(Buffer.concat([rec.subarray(1, 65), rec.subarray(0, 1)])));
      const mod = polymod(expand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
      const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
      return hrp + '1' + data.concat(checksum).map((w) => Bech32.CHARSET[w]).join('');
    };
    assert.strictEqual(Bech32.Invoice.decode(raw(1)).paymentSecretHex, 'c0'.repeat(32));
    assert.throws(() => Bech32.Invoice.decode(raw(0)), /no payment secret/);
    assert.throws(() => Bech32.Invoice.decode(raw(2)), /more than one payment secret/);
  });
});
