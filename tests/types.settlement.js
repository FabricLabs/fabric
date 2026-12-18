'use strict';

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const ecc = require('../types/ecc');
const Settlement = require('../types/settlement');

bitcoin.initEccLib(ecc);

function randomPriv () {
  let priv;
  do { priv = crypto.randomBytes(32); } while (!ecc.isPrivate(priv));
  return priv;
}
const xOnly = (priv) => Buffer.from(ecc.pointFromScalar(priv, true)).subarray(1);

class Chain {
  constructor () { this.height = 100; this.txs = new Map(); this.broadcasts = []; }
  mine (n = 1) { this.height += n; for (const t of this.txs.values()) t.confirmations += n; }
  adapter () {
    return {
      getTipHeight: async () => this.height,
      fundAddress: async (address, sats) => {
        const tx = new bitcoin.Transaction();
        tx.version = 2;
        tx.addInput(crypto.randomBytes(32), 0, 0xffffffff);
        tx.addOutput(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest), BigInt(sats));
        this.txs.set(tx.getId(), { txHex: tx.toHex(), confirmations: 0 });
        return { txid: tx.getId(), txHex: tx.toHex() };
      },
      getTransaction: async (txid) => (this.txs.has(txid) ? Object.assign({}, this.txs.get(txid)) : null),
      broadcast: async (txHex) => {
        const tx = bitcoin.Transaction.fromHex(txHex);
        if (tx.locktime > this.height) throw new Error('non-final transaction');
        this.broadcasts.push(txHex);
        return tx.getId();
      },
      getNewAddress: async () => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ecc.pointFromScalar(randomPriv(), true)), network: bitcoin.networks.regtest }).address
    };
  }
}

class Lightning {
  constructor (nodeId) { this.nodeId = nodeId; this.invoices = new Map(); this.paid = new Set(); }
  adapter (peer) {
    return {
      createInvoice: async ({ amountMsat, preimageHex }) => {
        const hash = crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
        const bolt11 = `lnbcrt${this.invoices.size + 1}x`;
        this.invoices.set(bolt11, { hash, preimage: preimageHex, amountMsat: amountMsat.toString(), payee: this.nodeId });
        return { bolt11 };
      },
      decodeInvoice: async (b) => {
        const inv = (peer || this).invoices.get(b);
        return { payment_hash: inv.hash, amount_msat: inv.amountMsat, created_at: Math.floor(Date.now() / 1000), expiry: 3600, payee: inv.payee };
      },
      pay: async (b) => { const inv = (peer || this).invoices.get(b); (peer || this).paid.add(inv.hash); return { paymentPreimage: inv.preimage }; },
      isInvoicePaid: async (h) => this.paid.has(h)
    };
  }
}

function pair () {
  const chain = new Chain();
  const l1Priv = randomPriv();
  const l2Priv = randomPriv();
  const l1Node = new Lightning('02' + 'aa'.repeat(32));
  const l2Node = new Lightning('02' + 'bb'.repeat(32));
  const q = Settlement.quote({ side: 'ask', premiumPpm: 2000, feeSats: 100n, amountSats: 50000n });
  const base = { network: 'regtest', l1Key: xOnly(l1Priv), l2Key: xOnly(l2Priv), refundLockHeight: chain.height + 144, l1Sats: q.l1Sats, l2Msat: q.l2Msat, phase: 'accepted' };
  const l1 = new Settlement(Object.assign({ role: 'l1Giver' }, base));
  const l2 = new Settlement(Object.assign({ role: 'l2Giver' }, base));
  return {
    chain, l1, l2, l1Priv, l2Priv, q,
    a1: { bitcoin: chain.adapter(), lightning: l1Node.adapter() },
    a2: { bitcoin: chain.adapter(), lightning: l2Node.adapter(l1Node) }
  };
}

async function fundAndShare (ctx) {
  await ctx.l1.createInvoice(ctx.a1);
  ctx.l2.assign('invoice', ctx.l1.property('invoice'));
  ctx.l2.assign('paymentHash', ctx.l1.property('paymentHash'));
  await ctx.l1.fund(ctx.a1);
  ctx.l2.recordFunding({ txid: ctx.l1.property('fundingTxid'), vout: ctx.l1.property('fundingVout') });
  ctx.chain.mine(1);
}

describe('types/settlement', function () {
  it('quotes in bigint with the fee reaching the maker', function () {
    const ask = Settlement.quote({ side: 'ask', premiumPpm: 2000, feeSats: 100n, amountSats: 50000n });
    const bid = Settlement.quote({ side: 'bid', premiumPpm: 2000, feeSats: 100n, amountSats: 50000n });
    assert.strictEqual(ask.l2Msat, 50100000n + 100000n);
    assert.strictEqual(bid.l2Msat, 50100000n - 100000n);
  });

  it('settles: invoice, fund, pay, claim', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
    await ctx.l2.pay(ctx.a2, { nodeId: '02' + 'aa'.repeat(32) });
    assert.strictEqual(ctx.l2.phase, 'l2Paid');
    assert.ok(await ctx.l1.checkPaid(ctx.a1));
    const { txid } = await ctx.l2.claim(ctx.a2, { privateKey: ctx.l2Priv, feeSats: 500 });
    assert.ok(/^[0-9a-f]{64}$/.test(txid));
    assert.strictEqual(ctx.l2.phase, 'l1Claimed');
    assert.strictEqual(ctx.chain.broadcasts.length, 1);
  });

  it('refunds after the lock opens and not before', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    await assert.rejects(() => ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500 }), /lock has not opened/);
    ctx.chain.mine(144);
    await ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500 });
    assert.strictEqual(ctx.l1.phase, 'refunded');
  });

  it('closes cooperatively with signatures only, until the invoice is paid', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    const signed = ctx.l2.coopSign(psbt, ctx.l2Priv);
    const { txid } = await ctx.l1.coopFinish(ctx.a1, signed, ctx.l1Priv);
    assert.ok(txid);
    assert.strictEqual(ctx.l1.phase, 'closed');

    const late = pair();
    await fundAndShare(late);
    const request = await late.l1.coopRequest(late.a1, { feeSats: 500 });
    await late.l2.pay(late.a2);
    assert.throws(() => late.l2.coopSign(request, late.l2Priv), /not allowed in phase l2Paid/);
  });

  it('refuses to pay a wrong invoice amount, an unconfirmed funding or a foreign payee', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    ctx.l2.assign('invoice', ctx.l1.property('invoice'));
    ctx.l2.assign('paymentHash', ctx.l1.property('paymentHash'));
    await ctx.l1.fund(ctx.a1);
    ctx.l2.recordFunding({ txid: ctx.l1.property('fundingTxid'), vout: ctx.l1.property('fundingVout') });
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /not confirmed enough/);
    ctx.chain.mine(1);
    await assert.rejects(() => ctx.l2.pay(ctx.a2, { nodeId: '02' + 'cc'.repeat(32) }), /payee/);
    ctx.l2.assign('l2Msat', ctx.l2.property('l2Msat') + 1n);
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /amount does not match/);
  });

  it('refuses a key that is not this side\'s and a role that cannot act', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.chain.mine(144);
    await assert.rejects(() => ctx.l1.refund(ctx.a1, { privateKey: ctx.l2Priv }), /does not match/);
    await assert.rejects(() => ctx.l2.refund(ctx.a2, { privateKey: ctx.l2Priv }), /only the l1Giver/);
  });

  it('keeps the preimage and every key out of the id, view and stored bytes', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const preimage = ctx.l1.property('preimage');
    assert.ok(!('preimage' in ctx.l1.toObject()));
    assert.ok(!ctx.l1.toBuffer().includes(preimage));
    assert.ok(ctx.l1.toBuffer({ secrets: true }).includes(preimage));
    for (const priv of [ctx.l1Priv, ctx.l2Priv]) assert.ok(!ctx.l1.toBuffer({ secrets: true }).includes(priv));
    const back = Settlement.from(ctx.l1.toBuffer({ secrets: true }), { secrets: true });
    assert.strictEqual(back.id, ctx.l1.id);
    assert.ok(back.property('preimage').equals(preimage));
  });

  it('only follows the transition table', function () {
    const s = new Settlement({ role: 'l1Giver' });
    assert.throws(() => s.advance('l2Paid'), /cannot go from new to l2Paid/);
    s.advance('proposed').advance('aborted');
    assert.throws(() => s.advance('accepted'), /cannot go from aborted/);
  });
});
