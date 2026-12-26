'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { schnorr } = require('@noble/curves/secp256k1.js');

const Body = require('../types/body');
const SignatureScheme = require('../types/signatureScheme');

const FIELDS = [
  { name: 'author', type: 'bytes32' },
  { name: 'amount', type: 'u64' },
  { name: 'delta', type: 'i32' },
  { name: 'kind', type: 'enum', values: ['a', 'b', 'c'] },
  { name: 'memo', type: 'string', max: 8 },
  { name: 'blob', type: 'bytes', max: 4 },
  { name: 'rows', type: 'list', max: 3, key: 'id', of: [{ name: 'id', type: 'u8' }, { name: 'n', type: 'u32' }] },
  { name: 'sig', type: 'sig' }
];

function make () {
  const secret = crypto.randomBytes(32);
  const author = Buffer.from(schnorr.getPublicKey(secret));
  const probe = new Body({ name: 'Probe', opcode: 0x5300, tag: 'Fabric/Test/v1/Probe', author: 'author', fields: FIELDS });
  const fields = probe.sign({
    author, amount: 21n, delta: -7, kind: 'b', memo: 'hi', blob: Buffer.from([1, 2]), rows: [{ id: 1, n: 5 }, { id: 2, n: 6 }]
  }, secret);
  return { probe, fields, secret, author };
}

describe('types/body', function () {
  it('round-trips with one encoding per value and verifies', function () {
    const { probe, fields } = make();
    const bytes = probe.encode(fields);
    const back = probe.decode(bytes);
    assert.strictEqual(back.amount, 21n);
    assert.strictEqual(back.delta, -7);
    assert.strictEqual(back.kind, 'b');
    assert.ok(probe.encode(back).equals(bytes));
    assert.strictEqual(probe.verify(back), true);
  });

  it('rejects trailing bytes, short reads and over-long values', function () {
    const { probe, fields } = make();
    const bytes = probe.encode(fields);
    assert.throws(() => probe.decode(Buffer.concat([bytes, Buffer.from([0])])), RangeError);
    assert.throws(() => probe.decode(bytes.subarray(0, bytes.length - 1)), RangeError);
    assert.throws(() => probe.encode(Object.assign({}, fields, { memo: 'too long for it' })), RangeError);
    assert.throws(() => probe.encode(Object.assign({}, fields, { rows: [1, 2, 3, 4].map((id) => ({ id, n: 0 })) })), RangeError);
  });

  it('rejects unknown enum values, duplicate list keys, bad UTF-8 and unknown schemes', function () {
    const { probe, fields } = make();
    assert.throws(() => probe.encode(Object.assign({}, fields, { kind: 'z' })), RangeError);
    assert.throws(() => probe.encode(Object.assign({}, fields, { rows: [{ id: 1, n: 1 }, { id: 1, n: 2 }] })), RangeError);
    const bytes = Buffer.from(probe.encode(fields));
    // the enum byte sits after author (32), amount (8) and delta (4)
    const bad = Buffer.from(bytes);
    bad[44] = 9;
    assert.throws(() => probe.decode(bad), RangeError);
    const memoAt = 45 + 4;
    const utf = Buffer.from(bytes);
    utf[memoAt] = 0xff;
    assert.throws(() => probe.decode(utf), RangeError);
    const sigAt = bytes.length - 64 - 3;
    const scheme0 = Buffer.from(bytes);
    scheme0[sigAt] = 200;
    assert.throws(() => probe.decode(scheme0), RangeError);
  });

  it('does not coerce: hex strings, floats and extra fields are refused', function () {
    const { probe, fields } = make();
    assert.throws(() => probe.encode(Object.assign({}, fields, { author: 'ab'.repeat(32) })), TypeError);
    assert.throws(() => probe.encode(Object.assign({}, fields, { amount: 1.5 })), TypeError);
    assert.throws(() => probe.encode(Object.assign({}, fields, { extra: 1 })), TypeError);
    const missing = Object.assign({}, fields);
    delete missing.memo;
    assert.throws(() => probe.encode(missing), TypeError);
  });

  it('covers every byte: tampering with any field breaks the signature', function () {
    const { probe, fields } = make();
    for (const change of [{ amount: 22n }, { delta: 7 }, { kind: 'c' }, { memo: 'ho' }, { rows: [{ id: 1, n: 5 }] }]) {
      assert.strictEqual(probe.verify(Object.assign({}, fields, change)), false, Object.keys(change)[0]);
    }
  });

  it('binds the signature to the opcode and tag', function () {
    const { probe, fields, secret } = make();
    const other = new Body({ name: 'Probe', opcode: 0x5301, tag: 'Fabric/Test/v1/Probe', author: 'author', fields: FIELDS });
    assert.strictEqual(other.verify(fields), false);
    const retag = new Body({ name: 'Probe', opcode: 0x5300, tag: 'Fabric/Test/v1/Other', author: 'author', fields: FIELDS });
    assert.strictEqual(retag.verify(fields), false);
    assert.strictEqual(probe.verify(probe.sign(fields, secret)), true);
  });

  it('the body id ignores the signature scheme and bytes', function () {
    const { probe, fields, secret } = make();
    assert.ok(probe.id(fields).equals(probe.id(probe.sign(fields, secret))));
  });

  it('refuses a schema whose sig is not last, or whose list nests', function () {
    assert.throws(() => Body.encode([{ name: 'sig', type: 'sig' }, { name: 'x', type: 'u8' }], {}), TypeError);
    assert.throws(() => new Body({
      name: 'X', opcode: 1, tag: 't', fields: [{ name: 'l', type: 'list', max: 2, of: [{ name: 'm', type: 'list', max: 2, of: [{ name: 'k', type: 'u8' }] }] }]
    }), TypeError);
  });

  it('carries a signature of any registered size', function () {
    const id = 77;
    if (!SignatureScheme.get(id)) {
      SignatureScheme.register({
        id,
        name: 'probe-large',
        signatureBytes: { min: 1, max: 9000 },
        publicKeyBytes: 32,
        sign: (hash) => Buffer.concat([hash, Buffer.alloc(7856 - 32, 7)]),
        verify: (sig, hash) => sig.length === 7856 && sig.subarray(0, 32).equals(hash)
      });
    }
    const { probe, fields, secret } = make();
    const big = probe.sign(fields, secret, id);
    const bytes = probe.encode(big);
    assert.ok(bytes.length > 7856);
    assert.strictEqual(probe.verify(probe.decode(bytes)), true);
  });

  it('swap bodies are Body instances and schemes are SignatureScheme instances', function () {
    const bodies = require('../types/swap/bodies');
    for (const body of Object.values(bodies.BODIES)) assert.ok(body instanceof Body, body.name);
    const bip340 = SignatureScheme.get(SignatureScheme.BIP340);
    assert.ok(bip340 instanceof SignatureScheme);
    assert.strictEqual(bip340.name, 'bip340');
    assert.ok(bip340.fits(64) && !bip340.fits(65));
    assert.throws(() => SignatureScheme.register({ id: SignatureScheme.BIP340, name: 'x', signatureBytes: 1, sign () {}, verify () {} }), /already registered/);
  });

  it('keeps a leading U+FEFF through encode and decode', function () {
    const schema = [{ name: 'text', type: 'string', max: 16 }];
    const text = '\uFEFFhello';
    const bytes = Body.encode(schema, { text });
    const back = Body.decode(schema, bytes);
    assert.strictEqual(back.text, text);
    assert.ok(Body.encode(schema, back).equals(bytes));
  });

  it('treats list keys with the same encoded bytes as duplicates', function () {
    const schema = [{ name: 'rows', type: 'list', max: 4, key: 'id', of: [{ name: 'id', type: 'bytes32' }] }];
    const id = crypto.randomBytes(32);
    assert.throws(() => Body.encode(schema, { rows: [{ id }, { id: new Uint8Array(id) }] }), /duplicate id/);
  });

  it('signs and verifies under the declared signature field name', function () {
    const secret = crypto.randomBytes(32);
    const author = Buffer.from(schnorr.getPublicKey(secret));
    const named = new Body({
      name: 'Named',
      opcode: 0x5301,
      tag: 'Fabric/Test/v1/Named',
      author: 'author',
      fields: [{ name: 'author', type: 'bytes32' }, { name: 'n', type: 'u8' }, { name: 'signature', type: 'sig' }]
    });
    assert.strictEqual(named.signature, 'signature');
    const signed = named.sign({ author, n: 3 }, secret);
    assert.ok(signed.signature && !('sig' in signed));
    assert.strictEqual(named.verify(signed), true);
    assert.ok(named.decode(named.encode(signed)).signature);
    assert.ok(named.unsignedBytes(signed).equals(named.unsignedBytes({ author, n: 3 })));
    assert.strictEqual(named.verify(Object.assign({}, signed, { n: 4 })), false);
  });
});
