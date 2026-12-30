'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { schnorr } = require('@noble/curves/secp256k1.js');

const Message = require('../types/message');
const bodies = require('../types/swap/bodies');

const secret = crypto.randomBytes(32);
const author = Buffer.from(schnorr.getPublicKey(secret));
const ZERO32 = Buffer.alloc(32);

function ad () {
  return bodies.SwapAd.sign({
    marketId: Buffer.alloc(32, 1),
    author,
    network: 'regtest',
    createdAt: 1n,
    expiresAt: 100n,
    nonce: crypto.randomBytes(32),
    entries: [
      { slot: 0, asset: 'btc', side: 'ask', premiumPpm: -500, feeSats: 0n, minSats: 100000n, maxSats: 1000000n, prepaySats: 0n, refundLockBlocks: 144 },
      { slot: 1, asset: 'btc', side: 'bid', premiumPpm: 900, feeSats: 10n, minSats: 100000n, maxSats: 500000n, prepaySats: 1000n, refundLockBlocks: 144 }
    ]
  }, secret);
}

function request (side, terms) {
  return bodies.SwapRequest.sign({
    marketId: Buffer.alloc(32, 1),
    adId: bodies.SwapAd.id(ad()),
    slot: 0,
    author,
    htlcKey: crypto.randomBytes(32),
    nodeId: Buffer.concat([Buffer.from([2]), crypto.randomBytes(32)]),
    side,
    premiumPpm: 0,
    amountSats: 200000n,
    channelId: 0n,
    createdAt: 2n,
    nonce: crypto.randomBytes(32),
    paymentHash: terms ? crypto.randomBytes(32) : ZERO32,
    refundLockHeight: terms ? 900 : 0,
    invoice: terms ? 'lnbcrt1' : ''
  }, secret);
}

describe('types/swap/bodies', function () {
  it('registers one opcode per body and frames them through Message', function () {
    for (const [name, body] of Object.entries(bodies.BODIES)) {
      assert.ok(Message.getBodySchema(body.opcode), name);
      assert.strictEqual(Message.canonicalTypeName(body.opcode).startsWith('SWAP_'), true, name);
    }
    const msg = Message.fromFields('SwapAd', ad());
    assert.strictEqual(msg.type, 'SWAP_AD');
    const back = Message.fromBuffer(msg.toBuffer());
    const fields = back.toFields();
    assert.ok(fields);
    assert.strictEqual(bodies.SwapAd.verify(fields), true);
    assert.deepStrictEqual(bodies.validate('SwapAd', fields), { ok: true });
  });

  it('a frame with trailing bytes does not decode', function () {
    const msg = Message.fromFields('SwapAd', ad());
    const bad = new Message({ type: 'SWAP_AD', data: Buffer.concat([msg.bodyBuffer, Buffer.from([0])]) });
    assert.strictEqual(Message.fromBuffer(bad.toBuffer()).toFields(), null);
  });

  it('keeps the node id out of the public ad', function () {
    const names = bodies.SwapAd.schema.map((f) => f.name);
    assert.ok(!names.includes('nodeId'));
    assert.ok(bodies.SwapRequest.schema.some((f) => f.name === 'nodeId'));
  });

  it('checks term placement by side', function () {
    assert.deepStrictEqual(bodies.validate('SwapRequest', request('bid', true)), { ok: true });
    assert.strictEqual(bodies.validate('SwapRequest', request('bid', false)).ok, false);
    assert.deepStrictEqual(bodies.validate('SwapRequest', request('ask', false)), { ok: true });
    assert.strictEqual(bodies.validate('SwapRequest', request('ask', true)).ok, false);
  });

  it('refuses an empty ad, an expired ad and a duplicate slot', function () {
    const base = ad();
    assert.strictEqual(bodies.validate('SwapAd', Object.assign({}, base, { entries: [] })).ok, false);
    assert.strictEqual(bodies.validate('SwapAd', Object.assign({}, base, { expiresAt: 1n })).ok, false);
    assert.throws(() => bodies.SwapAd.encode(Object.assign({}, base, { entries: [base.entries[0], base.entries[0]] })), RangeError);
  });

  it('carries every other body through its own opcode', function () {
    const key = crypto.randomBytes(32);
    const cases = [
      ['SwapAgreement', { marketId: key, requestId: key, author, htlcKey: key, createdAt: 3n, paymentHash: ZERO32, refundLockHeight: 0, invoice: '', prepayInvoice: '' }],
      ['SwapFunded', { requestId: key, author, txid: key, vout: 0, amountSats: 5n, scriptPubKey: Buffer.alloc(34, 1), createdAt: 4n }],
      ['SwapCancel', { swapId: key, author, reason: 'declined', createdAt: 5n }],
      ['SwapCoop', { requestId: key, author, refundPsbt: Buffer.from('70736274ff', 'hex'), createdAt: 6n }],
      ['SwapAdvisory', { marketId: key, subject: key, author, code: 'badTerms', text: 'terms moved', createdAt: 7n }]
    ];
    for (const [name, fields] of cases) {
      const body = bodies[name];
      const msg = Message.fromFields(name, body.sign(fields, secret));
      assert.strictEqual(msg.raw.type.readUInt32BE(0), body.opcode, name);
      const decoded = Message.fromBuffer(msg.toBuffer()).toFields();
      assert.strictEqual(body.verify(decoded), true, name);
    }
  });

  it('has no field that can hold a private key or a JSON document', function () {
    for (const body of Object.values(bodies.BODIES)) {
      for (const f of body.schema) {
        assert.ok(!/priv|secret|json/i.test(f.name), `${body.name}.${f.name}`);
      }
    }
  });
});
