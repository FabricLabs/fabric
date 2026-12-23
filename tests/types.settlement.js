'use strict';

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const ecc = require('../types/ecc');
const Settlement = require('../types/settlement');
const Store = require('../types/store');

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
  constructor (nodeId) { this.nodeId = nodeId; this.invoices = new Map(); this.paid = new Set(); this.pays = new Map(); }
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
      pay: async (b) => {
        const inv = (peer || this).invoices.get(b);
        (peer || this).paid.add(inv.hash);
        this.pays.set(inv.hash, { status: 'complete', preimage: inv.preimage });
        return { paymentPreimage: inv.preimage };
      },
      isInvoicePaid: async (h) => this.paid.has(h),
      paymentStatus: async (h) => this.pays.get(h) || { status: 'none', preimage: null }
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
  await ctx.l2.recordFunding({ txid: ctx.l1.property('fundingTxid'), vout: ctx.l1.property('fundingVout') });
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
    const signed = await ctx.l2.coopSign(psbt, ctx.l2Priv);
    const { txid } = await ctx.l1.coopFinish(ctx.a1, signed, ctx.l1Priv);
    assert.ok(txid);
    assert.strictEqual(ctx.l1.phase, 'closed');

    const late = pair();
    await fundAndShare(late);
    const request = await late.l1.coopRequest(late.a1, { feeSats: 500 });
    await late.l2.pay(late.a2);
    await assert.rejects(() => late.l2.coopSign(request, late.l2Priv), /not allowed in phase l2Paid/);
  });

  it('refuses to pay a wrong invoice amount, an unconfirmed funding or a foreign payee', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    ctx.l2.assign('invoice', ctx.l1.property('invoice'));
    ctx.l2.assign('paymentHash', ctx.l1.property('paymentHash'));
    await ctx.l1.fund(ctx.a1);
    await ctx.l2.recordFunding({ txid: ctx.l1.property('fundingTxid'), vout: ctx.l1.property('fundingVout') });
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

  it('enters coopSigned before releasing a cooperative signature, and never pays after', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    await ctx.l2.coopSign(psbt, ctx.l2Priv);
    assert.strictEqual(ctx.l2.phase, 'coopSigned');
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /not allowed in phase coopSigned/);
    const again = await ctx.l2.coopSign(psbt, ctx.l2Priv);
    assert.ok(Buffer.isBuffer(again), 'the same close can be signed again');
    // A retry returns the request already made, whatever the new options.
    const retry = await ctx.l1.coopRequest(ctx.a1, { feeSats: 600 });
    assert.ok(retry.equals(psbt));
    const funding = await ctx.a1.bitcoin.getTransaction(ctx.l1.property('fundingTxid').toString('hex'));
    const other = ctx.l1.htlc.prepareCoop({
      fundedTxHex: funding.txHex,
      fundingVout: ctx.l1.property('fundingVout'),
      destinationAddress: await ctx.a1.bitcoin.getNewAddress(),
      feeSats: 600
    }).psbt.toBuffer();
    await assert.rejects(() => ctx.l2.coopSign(other, ctx.l2Priv), /a different cooperative close was already signed/);
  });

  it('refuses a cooperative signature while a payment is under way', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const pay = ctx.a2.lightning.pay;
    ctx.a2.lightning.pay = async (b) => { await gate; return pay(b); };
    const paying = ctx.l2.pay(ctx.a2);
    while (ctx.l2.phase !== 'l2Paying') await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(() => ctx.l2.coopSign(psbt, ctx.l2Priv), /not allowed in phase l2Paying/);
    release();
    await paying;
    assert.strictEqual(ctx.l2.phase, 'l2Paid');
  });

  it('refuses a cooperative PSBT that spends another outpoint', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const other = await ctx.a1.bitcoin.fundAddress(ctx.l1.htlc.address, Number(ctx.l1.property('l1Sats')));
    const dest = await ctx.a1.bitcoin.getNewAddress();
    const foreign = Buffer.from(ctx.l1.htlc.prepareCoop({ fundedTxHex: other.txHex, destinationAddress: dest, feeSats: 500 }).psbt.toBuffer());
    await assert.rejects(() => ctx.l2.coopSign(foreign, ctx.l2Priv), /does not spend the recorded funding outpoint/);
    assert.strictEqual(ctx.l2.phase, 'l1Funded');
    await assert.rejects(() => ctx.l1.coopFinish(ctx.a1, foreign, ctx.l1Priv), /does not spend the recorded funding outpoint/);
  });

  it('claims the recorded output when the funding pays the escrow twice', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    ctx.l2.assign('invoice', ctx.l1.property('invoice'));
    ctx.l2.assign('paymentHash', ctx.l1.property('paymentHash'));
    const script = bitcoin.address.toOutputScript(ctx.l1.htlc.address, bitcoin.networks.regtest);
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.addInput(crypto.randomBytes(32), 0, 0xffffffff);
    tx.addOutput(script, 1000n);
    tx.addOutput(script, ctx.l1.property('l1Sats'));
    ctx.chain.txs.set(tx.getId(), { txHex: tx.toHex(), confirmations: 0 });
    ctx.a1.bitcoin.fundAddress = async () => ({ txid: tx.getId(), txHex: tx.toHex() });
    await ctx.l1.fund(ctx.a1);
    assert.strictEqual(ctx.l1.property('fundingVout'), 1);
    await ctx.l2.recordFunding({ txid: ctx.l1.property('fundingTxid'), vout: 1 });
    ctx.chain.mine(1);
    await ctx.l2.pay(ctx.a2);
    await ctx.l2.claim(ctx.a2, { privateKey: ctx.l2Priv, feeSats: 500 });
    const spend = bitcoin.Transaction.fromHex(ctx.chain.broadcasts[0]);
    assert.strictEqual(spend.ins[0].index, 1);
  });

  it('keeps the funding receipt when the lookup fails, resumes it, and refuses to abort', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    let sends = 0;
    const fundAddress = ctx.a1.bitcoin.fundAddress;
    ctx.a1.bitcoin.fundAddress = async (address, sats) => { sends++; const sent = await fundAddress(address, sats); return { txid: sent.txid, txHex: null }; };
    const getTransaction = ctx.a1.bitcoin.getTransaction;
    ctx.a1.bitcoin.getTransaction = async () => null;
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /resume the lookup/);
    assert.strictEqual(ctx.l1.phase, 'accepted');
    assert.ok(!ctx.l1.property('fundingTxid').equals(Buffer.alloc(32)));
    assert.throws(() => ctx.l1.abort(), /funding was sent/);
    ctx.a1.bitcoin.getTransaction = getTransaction;
    await ctx.l1.fund(ctx.a1);
    assert.strictEqual(sends, 1);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
  });

  it('refuses a second funding call while one is under way', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    const first = ctx.l1.fund(ctx.a1);
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /already under way/);
    assert.throws(() => ctx.l1.abort(), /funding was sent/);
    await first;
  });

  it('hands the invoice amount to the adapter as a safe number, not a bigint', async function () {
    const ctx = pair();
    let seen;
    ctx.a1.lightning.createInvoice = async (request) => { seen = request.amountMsat; return { bolt11: 'lnbcrt1x' }; };
    await ctx.l1.createInvoice(ctx.a1);
    assert.strictEqual(typeof seen, 'number');
    assert.strictEqual(BigInt(seen), ctx.q.l2Msat);
    assert.doesNotThrow(() => JSON.stringify({ amount_msat: seen }));
  });

  it('only follows the transition table', function () {
    const s = new Settlement({ role: 'l1Giver' });
    assert.throws(() => s.advance('l2Paid'), /cannot go from new to l2Paid/);
    s.advance('proposed').advance('aborted');
    assert.throws(() => s.advance('accepted'), /cannot go from aborted/);
  });
});

/** Build and broadcast a spend of the funded escrow through one leaf, then confirm it. */
async function spendThrough (ctx, leaf) {
  if (leaf === 'claim') {
    await ctx.l2.pay(ctx.a2);
    return ctx.l2.claim(ctx.a2, { privateKey: ctx.l2Priv, feeSats: 500 });
  }
  if (leaf === 'refund') {
    ctx.chain.mine(144);
    return ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500 });
  }
  const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
  return ctx.l1.coopFinish(ctx.a1, await ctx.l2.coopSign(psbt, ctx.l2Priv), ctx.l1Priv);
}

function confirmBroadcasts (ctx) {
  for (const hex of ctx.chain.broadcasts) {
    const tx = bitcoin.Transaction.fromHex(hex);
    ctx.chain.txs.set(tx.getId(), { txHex: hex, confirmations: 1 });
  }
}

describe('types/settlement persistence', function () {
  it('records each step on its local contract and in the Store, and loads back', async function () {
    const ctx = pair();
    const store = new Store({ persistent: false });
    ctx.l1.store = store;
    await fundAndShare(ctx);
    const id = ctx.l1.contractId;
    assert.ok(/^[0-9a-f]{64}$/.test(id));
    assert.strictEqual(ctx.l1.contractId, ctx.l2.contractId);
    const events = ctx.l1.contract._state.content.events.map((e) => e.type);
    assert.deepStrictEqual(events, ['fundingAttempt', 'fundingSent', 'funded']);
    assert.strictEqual(ctx.l1.contract._state.content.settlement.phase, 'l1Funded');

    const record = await store.get(Settlement.storePath(id));
    assert.strictEqual(record.type, 'Settlement');
    assert.strictEqual(record.sealed, false);
    assert.ok(!record.bytes.includes(ctx.l1.property('preimage').toString('hex')), 'no preimage without at-rest encryption');

    const back = await Settlement.load(store, id);
    assert.strictEqual(back.phase, 'l1Funded');
    assert.strictEqual(back.id, ctx.l1.id);
    assert.ok(back.property('fundingTxid').equals(ctx.l1.property('fundingTxid')));
    assert.deepStrictEqual(back.contract._state.content.events.map((e) => e.type), events);
    assert.strictEqual(await Settlement.load(store, 'ab'.repeat(32)), null);
  });

  it('survives a reopen of a Level-backed Store', async function () {
    const fs = require('fs');
    const path = `./stores/test-settlement-${process.pid}-${Date.now()}`;
    try {
      const ctx = pair();
      let store = new Store({ path, persistent: true, strict: true });
      await store.start();
      ctx.l2.store = store;
      await fundAndShare(ctx);
      const id = ctx.l2.contractId;
      await store.stop();
      store = new Store({ path, persistent: true, strict: true });
      await store.start();
      const back = await Settlement.load(store, id);
      assert.strictEqual(back.phase, 'l1Funded');
      assert.strictEqual(back.property('role'), 'l2Giver');
      await store.stop();
    } finally {
      fs.rmSync(path, { recursive: true, force: true });
    }
  });

  it('keeps the preimage only in a Store that encrypts at rest, and recovers it from the node otherwise', async function () {
    const ctx = pair();
    const sealedStore = new Store({ persistent: false });
    sealedStore.codec = { encode: (v) => v, decode: (v) => v };
    ctx.l2.store = sealedStore;
    await fundAndShare(ctx);
    await ctx.l2.pay(ctx.a2);
    const sealed = await Settlement.load(sealedStore, ctx.l2.contractId);
    assert.ok(sealed.property('preimage').equals(ctx.l2.property('preimage')));

    const plainStore = new Store({ persistent: false });
    ctx.l2.store = plainStore;
    await ctx.l2._save('copy');
    const plain = await Settlement.load(plainStore, ctx.l2.contractId);
    assert.ok(plain.property('preimage').equals(Buffer.alloc(32)));
    await plain.claim(ctx.a2, { privateKey: ctx.l2Priv, feeSats: 500 });
    assert.strictEqual(plain.phase, 'l1Claimed');
    assert.ok(plain.property('preimage').equals(ctx.l2.property('preimage')));
  });

  it('saves l2Paying before paying, and resumes from the node after a restart', async function () {
    const ctx = pair();
    const store = new Store({ persistent: false });
    ctx.l2.store = store;
    await fundAndShare(ctx);
    let phaseSeenByNode = null;
    const pay = ctx.a2.lightning.pay;
    ctx.a2.lightning.pay = async (b) => {
      phaseSeenByNode = (await store.get(Settlement.storePath(ctx.l2.contractId))).contract.settlement.phase;
      await pay(b);
      throw new Error('connection reset');
    };
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /connection reset/);
    assert.strictEqual(phaseSeenByNode, 'l2Paying');
    assert.strictEqual(ctx.l2.phase, 'l2Paying');

    const restarted = await Settlement.load(store, ctx.l2.contractId);
    assert.strictEqual(restarted.phase, 'l2Paying');
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    await assert.rejects(() => restarted.coopSign(psbt, ctx.l2Priv), /not allowed in phase l2Paying/);
    assert.strictEqual(await restarted.resumePayment(ctx.a2), 'l2Paid');
    assert.ok(restarted.property('preimage').equals(ctx.l1.property('preimage')));
  });

  it('resumes a failed or never-started payment back to l1Funded, and leaves a pending one', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.l2.advance('l2Paying');
    ctx.a2.lightning.paymentStatus = async () => ({ status: 'pending' });
    assert.strictEqual(await ctx.l2.resumePayment(ctx.a2), 'l2Paying');
    ctx.a2.lightning.paymentStatus = async () => ({ status: 'failed' });
    assert.strictEqual(await ctx.l2.resumePayment(ctx.a2), 'l1Funded');
    ctx.l2.advance('l2Paying');
    ctx.a2.lightning.paymentStatus = async () => ({ status: 'none' });
    assert.strictEqual(await ctx.l2.resumePayment(ctx.a2), 'l1Funded');
    ctx.l2.advance('l2Paying');
    ctx.a2.lightning.paymentStatus = async () => ({ status: 'complete', preimage: 'ab'.repeat(32) });
    await assert.rejects(() => ctx.l2.resumePayment(ctx.a2), /does not match the payment hash/);
  });

  it('withholds the cooperative signature when coopSigned cannot be saved', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.l2.store = { set: async () => { throw new Error('disk full'); }, get: async () => null };
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    await assert.rejects(() => ctx.l2.coopSign(psbt, ctx.l2Priv), /could not save coopSigned.*disk full/);
    assert.strictEqual(ctx.l2.phase, 'coopSigned', 'still never pays');
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /not allowed in phase coopSigned/);
  });

  it('does not pay when l2Paying cannot be saved', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.l2.store = { set: async () => { throw new Error('disk full'); }, get: async () => null };
    let paid = false;
    ctx.a2.lightning.pay = async () => { paid = true; };
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /could not save paymentStarted/);
    assert.strictEqual(paid, false);
  });

  it('keeps going and reports an error event when a save fails after a broadcast', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.chain.mine(144);
    ctx.l1.store = { set: async () => { throw new Error('disk full'); }, get: async () => null };
    const errors = [];
    ctx.l1.on('error', (message) => errors.push(message));
    await ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500 });
    assert.strictEqual(ctx.l1.phase, 'refunded');
    assert.match(errors[0], /could not save refunded/);
  });
});

describe('types/settlement observeSpend', function () {
  it('lets the L1 giver record the L2 giver\'s confirmed claim', async function () {
    const ctx = pair();
    const store = new Store({ persistent: false });
    ctx.l1.store = store;
    await fundAndShare(ctx);
    const { txid } = await spendThrough(ctx, 'claim');
    await assert.rejects(() => ctx.l1.observeSpend(ctx.a1, txid), /not found|not confirmed/);
    confirmBroadcasts(ctx);
    assert.strictEqual(await ctx.l1.observeSpend(ctx.a1, txid), true);
    assert.strictEqual(ctx.l1.phase, 'l1Claimed');
    assert.strictEqual(ctx.l1.property('spendTxid').toString('hex'), txid);
    assert.strictEqual(await ctx.l1.observeSpend(ctx.a1, txid), false, 'already recorded');
    const record = await store.get(Settlement.storePath(ctx.l1.contractId));
    const last = record.contract.events[record.contract.events.length - 1];
    assert.deepStrictEqual([last.type, last.leaf, last.txid], ['spendObserved', 'claim', txid]);
  });

  it('lets the L2 giver record a cooperative close and a refund', async function () {
    const coop = pair();
    await fundAndShare(coop);
    const closed = await spendThrough(coop, 'coop');
    confirmBroadcasts(coop);
    assert.strictEqual(coop.l2.phase, 'coopSigned');
    await coop.l2.observeSpend(coop.a2, closed.txid);
    assert.strictEqual(coop.l2.phase, 'closed');

    const refund = pair();
    await fundAndShare(refund);
    await refund.l2.pay(refund.a2);
    const refunded = await spendThrough(refund, 'refund');
    confirmBroadcasts(refund);
    await refund.l2.observeSpend(refund.a2, refunded.txid);
    assert.strictEqual(refund.l2.phase, 'refunded');
  });

  it('reconciles an actor whose own broadcast was not recorded', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const store = new Store({ persistent: false });
    ctx.l2.store = store;
    await ctx.l2.pay(ctx.a2);
    const stale = await Settlement.load(store, ctx.l2.contractId);
    const { txid } = await ctx.l2.claim(ctx.a2, { privateKey: ctx.l2Priv, feeSats: 500 });
    confirmBroadcasts(ctx);
    assert.strictEqual(stale.phase, 'l2Paid');
    await stale.observeSpend(ctx.a2, txid);
    assert.strictEqual(stale.phase, 'l1Claimed');
  });

  it('refuses a spend of another outpoint and a terminal settlement', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const other = pair();
    await fundAndShare(other);
    const { txid } = await spendThrough(other, 'refund');
    ctx.chain.txs.set(txid, { txHex: other.chain.broadcasts[0], confirmations: 1 });
    await assert.rejects(() => ctx.l1.observeSpend(ctx.a1, txid), /does not spend the recorded funding outpoint/);
    ctx.chain.mine(144);
    await ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500 });
    await assert.rejects(() => ctx.l1.observeSpend(ctx.a1, txid), /not allowed in phase refunded/);
  });
});

describe('types/settlement review round 3', function () {
  it('refuses to finish a cooperative close whose destination the counterparty rewrote', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    const attacker = await ctx.a2.bitcoin.getNewAddress();
    const funded = (await ctx.a1.bitcoin.getTransaction(ctx.l1.property('fundingTxid').toString('hex'))).txHex;
    const rewritten = Buffer.from(ctx.l1.htlc.prepareCoop({ fundedTxHex: funded, fundingVout: ctx.l1.property('fundingVout'), destinationAddress: attacker, feeSats: 500 }).psbt.toBuffer());
    const signed = await ctx.l2.coopSign(rewritten, ctx.l2Priv);
    await assert.rejects(() => ctx.l1.coopFinish(ctx.a1, signed, ctx.l1Priv), /not the requested cooperative close/);
    assert.strictEqual(ctx.chain.broadcasts.length, 0);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
  });

  it('refuses to finish a cooperative close that was never requested', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    const signed = await ctx.l2.coopSign(psbt, ctx.l2Priv);
    ctx.l1.assign('coopTxid', Buffer.alloc(32));
    await assert.rejects(() => ctx.l1.coopFinish(ctx.a1, signed, ctx.l1Priv), /no cooperative close was requested/);
  });

  it('will not guard an irreversible step with a non-strict persistent Store', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.l2.store = new Store({ persistent: true, strict: false });
    assert.strictEqual(Settlement.isDurableStore(ctx.l2.store), false);
    let paid = false;
    ctx.a2.lightning.pay = async () => { paid = true; };
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /Store must be strict and open/);
    assert.strictEqual(paid, false);
  });

  it('does not pay when the Level write under a strict Store fails, and reopens at l1Funded', async function () {
    const fs = require('fs');
    const path = `./stores/test-settlement-durable-${process.pid}-${Date.now()}`;
    try {
      const ctx = pair();
      let store = new Store({ path, persistent: true, strict: true });
      await store.start();
      ctx.l2.store = store;
      await fundAndShare(ctx);
      const put = store.db.put.bind(store.db);
      store.db.put = async () => { throw new Error('I/O error'); };
      let paid = false;
      ctx.a2.lightning.pay = async () => { paid = true; };
      await assert.rejects(() => ctx.l2.pay(ctx.a2), /could not save paymentStarted.*I\/O error/);
      assert.strictEqual(paid, false);
      store.db.put = put;
      const id = ctx.l2.contractId;
      await store.stop();
      store = new Store({ path, persistent: true, strict: true });
      await store.start();
      assert.strictEqual((await Settlement.load(store, id)).phase, 'l1Funded');
      await store.stop();
    } finally {
      fs.rmSync(path, { recursive: true, force: true });
    }
  });

  it('keeps the invoice and escrow fixed once funding has started', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    const fundAddress = ctx.a1.bitcoin.fundAddress;
    ctx.a1.bitcoin.fundAddress = async (address, sats) => { const sent = await fundAddress(address, sats); return { txid: sent.txid, txHex: null }; };
    const getTransaction = ctx.a1.bitcoin.getTransaction;
    ctx.a1.bitcoin.getTransaction = async () => null;
    const funding = ctx.l1.fund(ctx.a1);
    await assert.rejects(() => ctx.l1.createInvoice(ctx.a1), /funding has started/);
    await assert.rejects(() => funding, /resume the lookup/);
    await assert.rejects(() => ctx.l1.createInvoice(ctx.a1), /funding has started/);
    ctx.a1.bitcoin.getTransaction = getTransaction;
    await ctx.l1.fund(ctx.a1);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
  });

  it('does not let an invoice request in flight replace the terms after funding starts', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    let release;
    const create = ctx.a1.lightning.createInvoice;
    ctx.a1.lightning.createInvoice = async (request) => { await new Promise((resolve) => { release = resolve; }); return create(request); };
    const second = ctx.l1.createInvoice(ctx.a1);
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /invoice request is under way/);
    ctx.l1.assign('fundingTxid', Buffer.alloc(32, 9));
    release();
    await assert.rejects(() => second, /funding has started/);
  });

  it('refuses to resume a payment while the live call can still send it', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    // Gate the required paymentStarted write; signal once it has begun.
    let release;
    let started;
    const saving = new Promise((resolve) => { started = resolve; });
    const records = new Map();
    ctx.l2.store = {
      get: async (k) => records.get(k),
      set: async (k, v) => {
        const events = v.contract.events;
        if (events[events.length - 1].type === 'paymentStarted' && !release) {
          await new Promise((resolve) => { release = resolve; started(); });
        }
        records.set(k, v);
      }
    };
    let payCalls = 0;
    const pay = ctx.a2.lightning.pay;
    ctx.a2.lightning.pay = async (b) => { payCalls++; return pay(b); };
    const paying = ctx.l2.pay(ctx.a2);
    try {
      await saving;
      await assert.rejects(() => ctx.l2.resumePayment(ctx.a2), /payment call is still under way/);
      assert.strictEqual(payCalls, 0);
    } finally {
      if (release) release();
    }
    await paying;
    assert.strictEqual(payCalls, 1);
    assert.strictEqual(ctx.l2.phase, 'l2Paid');
  });

  it('runs one payment recovery at a time and drops a stale answer', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.a2.lightning.pay = async () => { throw new Error('node timeout'); };
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /node timeout/);
    assert.strictEqual(ctx.l2.phase, 'l2Paying');
    let answer;
    ctx.a2.lightning.paymentStatus = () => new Promise((resolve) => { answer = resolve; });
    const first = ctx.l2.resumePayment(ctx.a2);
    await assert.rejects(() => ctx.l2.resumePayment(ctx.a2), /recovery is already under way/);
    // A newer attempt (as after a restart that retried) makes the pending answer stale.
    ctx.l2._paymentAttempt += 1;
    answer({ status: 'failed', preimage: null });
    assert.strictEqual(await first, 'l2Paying');
    assert.strictEqual(ctx.l2.phase, 'l2Paying');
  });

  it('checks the claim margin again after the paymentStarted save', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const records = new Map();
    ctx.l2.store = {
      get: async (k) => records.get(k),
      set: async (k, v) => {
        const events = v.contract.events;
        // Blocks arrive while the save is under way.
        if (events[events.length - 1].type === 'paymentStarted') ctx.chain.height = ctx.l2.property('refundLockHeight') - 3;
        records.set(k, v);
      }
    };
    let payCalls = 0;
    ctx.a2.lightning.pay = async () => { payCalls++; return {}; };
    await assert.rejects(() => ctx.l2.pay(ctx.a2), /refund lock too close/);
    assert.strictEqual(payCalls, 0);
    assert.strictEqual(ctx.l2.phase, 'l1Funded');
  });

  it('never sends a funding again while an earlier send has an unknown outcome', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    const fundAddress = ctx.a1.bitcoin.fundAddress;
    let sends = 0;
    let lost;
    ctx.a1.bitcoin.fundAddress = async (address, sats) => {
      sends++;
      lost = await fundAddress(address, sats);
      throw new Error('sendtoaddress timed out');
    };
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /timed out/);
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /unknown outcome/);
    await assert.rejects(() => ctx.l1.createInvoice(ctx.a1), /funding has started/);
    assert.throws(() => ctx.l1.abort(), /outcome is unknown/);
    assert.strictEqual(sends, 1);
    // The wallet shows the send: fund resumes from it and sends nothing.
    ctx.a1.bitcoin.findFunding = async () => ({ txid: lost.txid });
    await ctx.l1.fund(ctx.a1);
    assert.strictEqual(sends, 1);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
    assert.strictEqual(ctx.l1.property('fundingTxid').toString('hex'), lost.txid);
  });

  it('sends again only when the earlier send is shown not to have happened', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    const fundAddress = ctx.a1.bitcoin.fundAddress;
    ctx.a1.bitcoin.fundAddress = async () => { throw new Error('connection refused'); };
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /connection refused/);
    ctx.a1.bitcoin.fundAddress = fundAddress;
    await ctx.l1.fund(ctx.a1, { notSent: true });
    assert.strictEqual(ctx.l1.phase, 'l1Funded');

    const other = pair();
    await other.l1.createInvoice(other.a1);
    const realFund = other.a1.bitcoin.fundAddress;
    other.a1.bitcoin.fundAddress = async () => { throw Object.assign(new Error('insufficient funds'), { notSent: true }); };
    await assert.rejects(() => other.l1.fund(other.a1), /insufficient funds/);
    other.a1.bitcoin.fundAddress = realFund;
    await other.l1.fund(other.a1);
    assert.strictEqual(other.l1.phase, 'l1Funded');
  });

  it('keeps an unknown funding outcome across a restart', async function () {
    const ctx = pair();
    const store = new Store({ persistent: false });
    ctx.l1.store = store;
    await ctx.l1.createInvoice(ctx.a1);
    ctx.a1.bitcoin.fundAddress = async () => { throw new Error('timed out'); };
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /timed out/);
    const restarted = await Settlement.load(store, ctx.l1.contractId);
    await assert.rejects(() => restarted.fund(ctx.a1), /unknown outcome/);
    // The wallet has no send to the escrow: one new send.
    ctx.a1.bitcoin.findFunding = async () => null;
    ctx.a1.bitcoin.fundAddress = ctx.chain.adapter().fundAddress;
    await restarted.fund(ctx.a1);
    assert.strictEqual(restarted.phase, 'l1Funded');
  });

  it('saves the cooperative request before releasing it, and returns it unchanged on retry', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const records = new Map();
    let failWrites = true;
    ctx.l1.store = {
      get: async (k) => records.get(k),
      set: async (k, v) => { if (failWrites) throw new Error('disk full'); records.set(k, v); }
    };
    await assert.rejects(() => ctx.l1.coopRequest(ctx.a1, { feeSats: 500 }), /disk full/);
    assert.ok(ctx.l1.property('coopTxid').equals(Buffer.alloc(32)), 'a failed save leaves no request');
    failWrites = false;
    const psbt = await ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    const again = await ctx.l1.coopRequest(ctx.a1, { feeSats: 900 });
    assert.ok(again.equals(psbt));
    const signed = await ctx.l2.coopSign(psbt, ctx.l2Priv);
    // After a restart the saved request still matches the L2 giver's response.
    const restarted = await Settlement.load(ctx.l1.store, ctx.l1.contractId);
    assert.ok((await restarted.coopRequest(ctx.a1)).equals(psbt));
    await restarted.coopFinish(ctx.a1, signed, ctx.l1Priv);
    assert.strictEqual(restarted.phase, 'closed');
  });

  it('reports a closed Store as not durable and takes a custom store at its word', async function () {
    assert.strictEqual(Settlement.isDurableStore({ get () {}, set () {}, settings: {} }), true);
    assert.strictEqual(Settlement.isDurableStore({ get () {}, set () {} }), true);
    assert.strictEqual(Settlement.isDurableStore(new Store({ persistent: false })), true);
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'settlement-store-'));
    const store = new Store({ path: dir, strict: true });
    await store.open();
    assert.strictEqual(Settlement.isDurableStore(store), true);
    await store.close();
    assert.strictEqual(Settlement.isDurableStore(store), false);
    assert.strictEqual(Settlement.isDurableStore(new Store({ path: dir })), false, 'non-strict');
  });

  it('returns false for an overlapping observation of the same spend', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const { txid } = await spendThrough(ctx, 'claim');
    confirmBroadcasts(ctx);
    const results = await Promise.all([ctx.l1.observeSpend(ctx.a1, txid), ctx.l1.observeSpend(ctx.a1, txid)]);
    assert.deepStrictEqual(results.sort(), [false, true]);
    assert.strictEqual(ctx.l1.phase, 'l1Claimed');
  });

  it('reads the leaf past a BIP 341 annex', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const { txid } = await spendThrough(ctx, 'refund');
    const tx = bitcoin.Transaction.fromHex(ctx.chain.broadcasts[0]);
    tx.ins[0].witness.push(Buffer.from([0x50, 1, 2]));
    assert.strictEqual(tx.getId(), txid);
    ctx.chain.txs.set(txid, { txHex: tx.toHex(), confirmations: 1 });
    await ctx.l2.observeSpend(ctx.a2, txid);
    assert.strictEqual(ctx.l2.phase, 'refunded');
  });
});

describe('types/settlement durability of funding, abort and cooperative requests', function () {
  it('does not send funding when the attempt cannot be saved', async function () {
    const ctx = pair();
    await ctx.l1.createInvoice(ctx.a1);
    let up = false;
    const good = new Store({ persistent: false });
    ctx.l1.store = { get: (k) => good.get(k), set: async (k, v) => { if (!up) throw new Error('disk full'); return good.set(k, v); } };
    let sends = 0;
    const fundAddress = ctx.a1.bitcoin.fundAddress;
    ctx.a1.bitcoin.fundAddress = async (address, sats) => { sends++; return fundAddress(address, sats); };
    await assert.rejects(() => ctx.l1.fund(ctx.a1), /could not save fundingAttempt.*disk full/);
    assert.strictEqual(sends, 0);
    up = true;
    await ctx.l1.fund(ctx.a1); // no findFunding and no notSent needed: nothing was sent
    assert.strictEqual(sends, 1);
    assert.strictEqual(ctx.l1.phase, 'l1Funded');
  });

  it('keeps an abort across a restart', async function () {
    const ctx = pair();
    const store = new Store({ persistent: false });
    await ctx.l1.createInvoice(ctx.a1);
    ctx.l1.store = store;
    await ctx.l1.abort();
    const back = await Settlement.load(store, ctx.l1.contractId);
    assert.strictEqual(back.phase, 'aborted');
    await assert.rejects(() => back.fund(ctx.a1), /not allowed in phase aborted/);
    await new Settlement({ role: 'l1Giver' }).abort(); // no terms yet: nothing to save under
  });

  it('gives overlapping cooperative requests the same PSBT', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    const [a, b] = await Promise.all([ctx.l1.coopRequest(ctx.a1, { feeSats: 500 }), ctx.l1.coopRequest(ctx.a1, { feeSats: 900 })]);
    assert.ok(a.equals(b));
    await ctx.l1.coopFinish(ctx.a1, await ctx.l2.coopSign(a, ctx.l2Priv), ctx.l1Priv);
    assert.strictEqual(ctx.l1.phase, 'closed');
  });

  it('does not hand out a cooperative request once a refund went out', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    ctx.chain.mine(144);
    const getNewAddress = ctx.a1.bitcoin.getNewAddress;
    let release;
    let asked;
    const waiting = new Promise((resolve) => { asked = resolve; });
    ctx.a1.bitcoin.getNewAddress = async () => { asked(); await new Promise((resolve) => { release = resolve; }); return getNewAddress(); };
    const request = ctx.l1.coopRequest(ctx.a1, { feeSats: 500 });
    const refused = assert.rejects(() => request, /not allowed in phase refunded/);
    await waiting;
    await ctx.l1.refund(ctx.a1, { privateKey: ctx.l1Priv, feeSats: 500, destinationAddress: await getNewAddress() });
    release();
    await refused;
  });

  it('answers overlapping checkPaid calls alike', async function () {
    const ctx = pair();
    await fundAndShare(ctx);
    await ctx.l2.pay(ctx.a2);
    assert.deepStrictEqual(await Promise.all([ctx.l1.checkPaid(ctx.a1), ctx.l1.checkPaid(ctx.a1)]), [true, true]);
    assert.strictEqual(ctx.l1.phase, 'l2Paid');
  });
});
