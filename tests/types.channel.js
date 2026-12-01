'use strict';

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const Channel = require('../types/channel');
const ChannelBook = require('../types/channelBook');
const Witness = require('../types/witness');
const Htlc = require('../types/htlc');
const { signerFromPriv32 } = require('../types/htlc');
const { HTLC_MINIMUM_SATS } = require('../constants');
const Bitcoin = require('../services/bitcoin');
const { finalizeSpendPsbt } = require('../types/policy');
const { aggregateXonly } = require('../functions/musig2');
const { isolatedManagedRegtestSettings } = require('./helpers/bitcoinRegtest');

const NET = bitcoin.networks.regtest;
const ANCHORS = 2 * Channel.DEFAULTS.anchorSats;

function party () {
  const priv = crypto.randomBytes(32);
  const pub = Buffer.from(signerFromPriv32(priv).publicKey).toString('hex');
  const address = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pub, 'hex'), network: NET }).address;
  return { priv, pub, address };
}

/** Fake funding tx paying `sats` to `address` (regtest). */
function fundingTx (address, sats) {
  const tx = new bitcoin.Transaction();
  tx.addInput(crypto.randomBytes(32), 0);
  tx.addOutput(bitcoin.address.toOutputScript(address, NET), BigInt(sats));
  return tx.toHex();
}

function hashOf (preimageHex) {
  return crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
}

function pair (capacity = 100000, fee = 500, extra = {}) {
  const a = party();
  const b = party();
  const toSelfDelay = extra.toSelfDelay || 6;
  const fundingA = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter: 5000, capacitySats: capacity, toSelfDelay });
  const fundingB = Channel.buildFunding({ network: 'regtest', localPubkey: b.pub, remotePubkey: a.pub, expireAfter: 5000, capacitySats: capacity, funder: 'remote', toSelfDelay });
  assert.strictEqual(fundingA.address, fundingB.address);
  assert.strictEqual(fundingA.channelId, fundingB.channelId);
  assert.strictEqual(fundingA.internalKeyMode, 'musig2');
  assert.strictEqual(fundingA.internalPubkeyHex, aggregateXonly([a.pub, b.pub]).toString('hex'));
  const fundedTxHex = fundingTx(fundingA.address, capacity);
  const open = capacity - fee - ANCHORS;
  // Short test delays: the non-funder must opt in below the 144-block floor.
  const base = { tipHeight: () => 100, fundingConfirmed: true };
  const optsA = Object.assign({}, base, extra.A || {});
  const optsB = Object.assign({}, base, extra.B || {}, { policy: Object.assign({ minToSelfDelay: 1 }, (extra.B && extra.B.policy) || {}) });
  const A = new Channel.Session(Object.assign({ funding: fundingA, fundedTxHex, localPrivateKey: a.priv, localSats: open, remoteSats: 0, localAddress: a.address, remoteAddress: b.address, feeSats: fee }, optsA));
  const B = new Channel.Session(Object.assign({ funding: fundingB, fundedTxHex, localPrivateKey: b.priv, localSats: 0, remoteSats: open, localAddress: b.address, remoteAddress: a.address, feeSats: fee }, optsB));
  return { a, b, A, B, fundedTxHex, open };
}

/** Full round: proposal → reply (+inline revoke) → ChannelRevoke. */
function sync (from, to, body) {
  const trace = Channel.exchange(from, to, body);
  assert.strictEqual(from.fullySigned, true);
  assert.strictEqual(to.fullySigned, true);
  assert.strictEqual(from.busy, false, 'proposer idle after round');
  assert.strictEqual(to.busy, false, 'counterparty idle after round');
  return trace;
}

function opened (capacity, fee, extra) {
  const ctx = pair(capacity, fee, extra);
  const trace = sync(ctx.A, ctx.B, ctx.A.open());
  assert.deepStrictEqual(trace.map((t) => t.type), ['ChannelOpen', 'ChannelCommitment', 'ChannelCommitment']);
  assert.strictEqual(ctx.A.status, 'open');
  assert.strictEqual(ctx.B.status, 'open');
  return ctx;
}

describe('@fabric/core/types/channel (revocation keys)', function () {
  it('derives BOLT3 revocation keys: pubkey from points, privkey once the secret is revealed', function () {
    const base = party();
    const seed = crypto.randomBytes(32);
    const secret = Channel.commitmentSecret(seed, 7);
    const point = Channel.commitmentPoint(secret);
    const revPub = Channel.revocationPubkey(base.pub, point);
    const revPriv = Channel.revocationPrivkey(base.priv, secret);
    assert.strictEqual(Buffer.from(signerFromPriv32(revPriv).publicKey).toString('hex'), revPub);
    assert.notStrictEqual(Channel.commitmentSecret(seed, 8), secret);
  });

  it('refuses mainnet funding', function () {
    const a = party(); const b = party();
    assert.throws(() => Channel.buildFunding({ network: 'mainnet', localPubkey: a.pub, remotePubkey: b.pub, expireAfter: 10 }), /mainnet refused/);
  });
});

describe('@fabric/core/types/channel (Phase 4 sessions)', function () {
  it('opens in three messages; each party holds its own commitment with delayed toLocal + anchors', function () {
    const { A, B, open } = opened();
    assert.notStrictEqual(A.commitment.txid, B.commitment.txid, 'asymmetric commitments');
    const fin = A.finalize();
    const tx = bitcoin.Transaction.fromHex(fin.txHex);
    assert.strictEqual(tx.ins[0].witness.length, 4, '2 sigs + script + control');
    const kinds = A.commitment.outputs.map((o) => o.kind);
    assert.deepStrictEqual(kinds, ['toLocal', 'anchor', 'anchor'], 'B has 0 so no toRemote');
    assert.strictEqual(A.commitment.outputs[0].amountSats, open);
    assert.strictEqual(B.commitment.outputs.map((o) => o.kind).join(), 'toRemote,anchor,anchor');
    assert.ok(B.finalize().txid === B.commitment.txid);
  });

  it('settles chunks off-chain: HTLC per blob, fulfilled by preimage, balances move, states revoked', function () {
    const { A, B, open } = opened(100000, 500);
    const preimage = crypto.randomBytes(32).toString('hex');
    const paymentHashHex = hashOf(preimage);
    const blobHashHex = crypto.randomBytes(32).toString('hex');

    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex, blobHashHex, expireAfter: 4000 });
    assert.strictEqual(offer.type, 'ChannelCommitment');
    assert.strictEqual(offer.number, 1);
    assert.strictEqual(A.balances.localSats, open - 1000);
    assert.throws(() => A.offerHtlc({ amountSats: 1, paymentHashHex: hashOf('aa'.repeat(32)), expireAfter: 4000 }), /busy/);
    const trace = sync(A, B, offer);
    assert.deepStrictEqual(trace.map((t) => t.type), ['ChannelCommitment', 'ChannelCommitment', 'ChannelRevoke']);
    assert.ok(trace[1].revoke && trace[1].revoke.number === 0, 'reply revokes state 0 inline');
    assert.strictEqual(Object.keys(A.state.revoked).length, 1);
    assert.strictEqual(Object.keys(B.state.revoked).length, 1);
    assert.strictEqual(B.state.htlcs[0].direction, 'received');
    const htlcOut = A.commitment.outputs.find((o) => o.kind === 'htlc');
    assert.ok(htlcOut && htlcOut.amountSats === 1000 && htlcOut.blobHashHex === blobHashHex);
    assert.deepStrictEqual(htlcOut._htlc._leaves.map((l) => l.id), ['claim', 'timeout', 'revocation']);

    // If A broadcasts its commitment, B claims the HTLC immediately with the preimage;
    // A's timeout leaf is CSV-delayed on A's own commitment.
    const broadcast = A.finalize();
    const claim = Channel.prepareHtlcClaim(A.commitment, { htlcId: htlcOut.id, commitmentTxHex: broadcast.txHex, preimageHex: preimage, destinationAddress: B.localAddress, feeSats: 300, network: 'regtest' });
    assert.strictEqual(claim.delayed, false);
    const bClaim = Channel.prepareHtlcClaim(B.commitment, { htlcId: B.commitment.outputs.find((o) => o.kind === 'htlc').id, commitmentTxHex: B.finalize().txHex, preimageHex: preimage, destinationAddress: B.localAddress, feeSats: 300, network: 'regtest' });
    assert.strictEqual(bClaim.delayed, true, 'receiver waits on its own commitment');
    assert.throws(() => Channel.prepareHtlcClaim(A.commitment, { htlcId: htlcOut.id, commitmentTxHex: broadcast.txHex, preimageHex: '00'.repeat(32), destinationAddress: B.localAddress }), /preimage/);
    const timeout = Channel.prepareHtlcTimeout(A.commitment, { htlcId: htlcOut.id, commitmentTxHex: broadcast.txHex, destinationAddress: A.localAddress, feeSats: 300, network: 'regtest' });
    assert.strictEqual(timeout.delayed, true);

    // Off-chain: B reveals, A applies; both revoke the HTLC state.
    const fulfill = B.fulfillHtlc(htlcOut.id, preimage);
    assert.strictEqual(fulfill.type, 'ChannelHtlcFulfill');
    assert.strictEqual(B.balances.localSats, 1000);
    sync(B, A, fulfill);
    assert.strictEqual(A.balances.remoteSats, 1000);
    assert.strictEqual(A.preimageFor(paymentHashHex), preimage);
    assert.strictEqual(A.state.settled[0].outcome, 'fulfilled');
    assert.strictEqual(Object.keys(A.state.revoked).length, 2);

    // The sender may also settle its own offered HTLC with a preimage it learned elsewhere — pays B.
    const pre3 = crypto.randomBytes(32).toString('hex');
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(pre3), expireAfter: 4000 }));
    sync(A, B, A.fulfillHtlc(A.state.htlcs[0].id, pre3));
    assert.strictEqual(B.balances.localSats, 2000);
    assert.strictEqual(B.state.htlcs.length, 0);

    // Every HTLC needs a mainnet-claimable output: nothing below dust + claim fee is offered.
    assert.throws(() => A.offerHtlc({ amountSats: HTLC_MINIMUM_SATS - 1, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 }), /htlcMinimumSats 716/);
    assert.strictEqual(A.busy, false);

    // Failure returns funds to the sender.
    const fail1 = A.offerHtlc({ amountSats: 2000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 });
    sync(A, B, fail1);
    sync(B, A, B.failHtlc(B.state.htlcs[0].id, 'no-such-chunk'));
    assert.strictEqual(A.balances.localSats, open - 2000);
    assert.strictEqual(B.balances.remoteSats, open - 2000);

    // Cooperative close carries both signatures after exchange.
    const close = A.close();
    assert.strictEqual(close.type, 'ChannelClose');
    const closeTrace = sync(A, B, close);
    assert.strictEqual(closeTrace[1].type, 'ChannelClose');
    assert.strictEqual(B.status, 'closing');
    assert.strictEqual(A.status, 'closing');
    const closed = A.finalize();
    assert.strictEqual(bitcoin.Transaction.fromHex(closed.txHex).outs.length, 4, 'toLocal + toRemote + 2 anchors');

    // Persistence round trip keeps balances, preimages, and revoked states.
    const snap = B.export();
    assert.strictEqual(JSON.stringify(snap).includes('"_leaves"'), false);
    const B2 = Channel.Session.import(snap, B.localPrivateKey);
    assert.strictEqual(B2.balances.localSats, 2000);
    assert.strictEqual(B2.preimageFor(paymentHashHex), preimage);
    assert.strictEqual(B2.commitment.txid, B.commitment.txid);
    assert.strictEqual(Object.keys(B2.state.revoked).length, Object.keys(B.state.revoked).length);
    assert.strictEqual(B.resolvable, true);
    assert.strictEqual(B2.resolvable, true, 'restored session rebuilds the current state exit');
  });

  it('rejects tampered, self-serving, and out-of-order counterparty states', function () {
    const { A, B } = opened();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 });
    const forged = Object.assign({}, offer, { localSats: offer.localSats + 1 });
    assert.throws(() => B.receive(forged), /bad counterparty signature/);
    const resign = (b) => Witness.signArtifact(Object.assign({}, b, { pubkey: undefined, signature: undefined }), A.localPrivateKey);
    assert.throws(() => B.receive(resign(forged)), /balances do not follow/);
    // Proposer tries to move the counterparty's funds.
    const theft = resign(Object.assign({}, offer, { htlcs: [], localSats: offer.localSats + 1001, remoteSats: offer.remoteSats }));
    assert.throws(() => B.receive(theft), /balances do not follow/);
    // Proposer adds an HTLC "from" the counterparty.
    const onBehalf = resign(Object.assign({}, offer, { htlcs: [Object.assign({}, offer.htlcs[0], { direction: 'received' })] }));
    assert.throws(() => B.receive(onBehalf), /on our behalf/);
    // Signature on a different transaction than the derived state.
    const other = resign(Object.assign({}, offer, { commitmentTxid: '11'.repeat(32) }));
    assert.throws(() => B.receive(other), /does not match the derived state/);
    // Skipping a state number.
    assert.throws(() => B.receive(resign(Object.assign({}, offer, { number: 3 }))), /expected state 1/);
    // The honest round still completes afterwards.
    sync(A, B, offer);
  });

  it('refuses to advance while the previous state is unrevoked (no revocation withholding)', function () {
    const { A, B } = opened();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 });
    const reply = B.receive(offer);
    assert.strictEqual(B.busy, true, 'B waits for A revoke');
    assert.throws(() => B.failHtlc(B.state.htlcs[0].id), /busy/);
    const revoke = A.receive(reply);
    assert.strictEqual(revoke.type, 'ChannelRevoke');
    assert.strictEqual(A.busy, false);
    // B cannot be pushed to state 2 before it sees A's revoke of state 0.
    const next = A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 });
    assert.throws(() => B.receive(next), /has not revoked state 0/);
    // A wrong secret is rejected; the right one unblocks.
    const bogus = Witness.signArtifact(Object.assign({}, revoke, { pubkey: undefined, signature: undefined, perCommitmentSecret: '22'.repeat(32) }), A.localPrivateKey);
    assert.throws(() => B.receive(bogus), /does not match the per-commitment point/);
    assert.strictEqual(B.receive(revoke), null);
    assert.strictEqual(B.busy, false);
    sync(A, B, Witness.signArtifact(Object.assign({}, next, { pubkey: undefined, signature: undefined }), A.localPrivateKey));
  });

  it('punishes a stale broadcast: justice tx sweeps toLocal + HTLC outputs, fraud proof verifies', function () {
    const { A, B } = opened(100000, 500);
    const preimage = crypto.randomBytes(32).toString('hex');
    sync(A, B, A.offerHtlc({ amountSats: 5000, paymentHashHex: hashOf(preimage), expireAfter: 4000 }));
    // State 1 (HTLC pending) is A's favourite: it still "owns" the 5000 sats. Capture it now.
    const staleA = A.finalize();
    sync(B, A, B.fulfillHtlc(B.state.htlcs[0].id, preimage));
    assert.strictEqual(A.number, 2);
    // A broadcasts the revoked state 1. Without broadcast evidence the proof
    // is a bare claim; with a block (header + txids) it carries an SPV branch.
    const bare = B.observe(staleA.txHex, { destinationAddress: B.localAddress, feeSats: 400 });
    assert.strictEqual(Witness.FraudProof.fromBody(bare.fraudProof).verify().ok, false, 'no broadcast evidence');
    assert.strictEqual(Witness.FraudProof.fromBody(bare.fraudProof).verify({ txConfirmed: (id) => id === staleA.txid }).ok, true, 'verifier chain view suffices');
    const { merkleRootFromTxids, headerMeetsTarget, parseHeader } = require('../types/block');
    const txids = [crypto.randomBytes(32).toString('hex'), staleA.txid, crypto.randomBytes(32).toString('hex')];
    const header = Buffer.alloc(80);
    header.writeInt32LE(2, 0);
    Buffer.from(merkleRootFromTxids(txids), 'hex').reverse().copy(header, 36);
    header.writeUInt32LE(0x207fffff, 72); // regtest difficulty
    while (!headerMeetsTarget(header.toString('hex'))) header.writeUInt32LE(header.readUInt32LE(76) + 1, 76);
    const blockHash = parseHeader(header.toString('hex')).blockHash;
    const chainView = { headerKnown: (hash) => hash === blockHash, confirmations: () => 6, txCount: () => txids.length };
    const seen = B.observe(staleA.txHex, { destinationAddress: B.localAddress, feeSats: 400, inclusion: { blockHeaderHex: header.toString('hex'), txids } });
    assert.strictEqual(seen.kind, 'stale');
    assert.strictEqual(seen.number, 1);
    assert.ok(seen.inclusion && seen.inclusion.branch.length === 2);
    const justice = bitcoin.Transaction.fromHex(seen.justice.txHex);
    assert.strictEqual(justice.ins.length, 2, 'toLocal + HTLC swept');
    assert.strictEqual(seen.justice.sweptSats, 100000 - 500 - ANCHORS, 'everything but anchors');
    assert.strictEqual(Number(justice.outs[0].value), seen.justice.sweptSats - 400);
    for (const input of justice.ins) assert.strictEqual(input.witness.length, 3, 'sig + revocation script + control');
    const proof = Witness.FraudProof.fromBody(seen.fraudProof);
    assert.strictEqual(proof.verify().ok, false, 'a header alone is not evidence: the verifier must know the block');
    assert.strictEqual(proof.verify({ headerKnown: () => false }).ok, false, 'block outside the verifier chain');
    const verdict = proof.verify(chainView);
    assert.strictEqual(verdict.ok, true, verdict.reason);
    assert.strictEqual(verdict.evidence, 'inclusion');
    assert.strictEqual(verdict.blockHash, blockHash);
    assert.strictEqual(verdict.offender, seen.fraudProof.artifacts.revoke.pubkey);
    // A branch for another block header does not verify.
    const wrongHeader = Buffer.from(header); wrongHeader[40] ^= 1;
    const forged = new Witness.FraudProof(Object.assign({}, seen.fraudProof, { artifacts: Object.assign({}, seen.fraudProof.artifacts, { inclusion: Object.assign({}, seen.inclusion, { blockHeaderHex: wrongHeader.toString('hex') }) }) }));
    assert.strictEqual(forged.verify({ headerKnown: () => true }).ok, false);
    // Blank header carrying the stale txid as its Merkle root (index 0, empty branch): no PoW.
    const blank = Buffer.alloc(80);
    Buffer.from(staleA.txid, 'hex').reverse().copy(blank, 36);
    const blankProof = new Witness.FraudProof(Object.assign({}, seen.fraudProof, { artifacts: Object.assign({}, seen.fraudProof.artifacts, { inclusion: { type: 'BitcoinTxInclusion', blockHeaderHex: blank.toString('hex'), txid: staleA.txid, index: 0, branch: [] } }) }));
    const blankVerdict = blankProof.verify({ headerKnown: () => true });
    assert.strictEqual(blankVerdict.ok, false);
    assert.match(blankVerdict.reason, /proof-of-work/);
    assert.strictEqual(seen.fraudProof.artifacts.revoke.pubkey, A.funding.localPubkey.slice(2));
    // Any third party can check it; a different tx is not the revoked commitment.
    const bogus = new Witness.FraudProof(Object.assign({}, seen.fraudProof, { artifacts: Object.assign({}, seen.fraudProof.artifacts, { staleTxHex: A.finalize().txHex }) }));
    assert.strictEqual(bogus.verify().ok, false);
    // The latest commitment is recognised, not punished.
    assert.strictEqual(B.observe(A.finalize().txHex).kind, 'remote-latest');
    // Preimages are harvested from on-chain claims.
    const claimTx = new bitcoin.Transaction();
    claimTx.addInput(crypto.randomBytes(32), 0);
    claimTx.ins[0].witness = [Buffer.alloc(64), Buffer.from(preimage, 'hex'), Buffer.alloc(10)];
    claimTx.addOutput(bitcoin.address.toOutputScript(A.localAddress, NET), 1000n);
    const C = opened();
    const pre2 = crypto.randomBytes(32).toString('hex');
    sync(C.A, C.B, C.A.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(pre2), expireAfter: 4000 }));
    claimTx.ins[0].witness[1] = Buffer.from(pre2, 'hex');
    assert.strictEqual(C.A.observe(claimTx.toHex()).kind, 'htlc-spend');
    assert.strictEqual(C.A.preimageFor(hashOf(pre2)), pre2);
  });

  it('enforces negotiated limits: reserve, in-flight, HTLC count, duplicate hashes, fee bounds', function () {
    const { A, B, open } = opened(100000, 500, { A: { policy: { maxAcceptedHtlcs: 2, maxHtlcValueInFlightSats: 3000 } }, B: { policy: { channelReserveSats: 2000, maxCommitFeeSats: 800 } } });
    assert.strictEqual(A.policy.maxAcceptedHtlcs, 2);
    assert.strictEqual(A.policy.channelReserveSats, 2000, 'stricter reserve wins');
    assert.deepStrictEqual(A.policy, B.policy);
    const hash = crypto.randomBytes(32).toString('hex');
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: hash, expireAfter: 4000 }));
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: hash, expireAfter: 4000 }), /duplicate paymentHash/);
    assert.throws(() => A.offerHtlc({ amountSats: 2500, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 }), /maxHtlcValueInFlightSats/);
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4900 }), /past channel expiry window/);
    assert.throws(() => A.offerHtlc({ amountSats: open - 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 }), /maxHtlcValueInFlightSats|reserve/);
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 }));
    assert.throws(() => A.offerHtlc({ amountSats: 800, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 }), /maxAcceptedHtlcs/);
    assert.throws(() => A.updateFee(5000), /within/);
    const feeBump = A.updateFee(700);
    sync(A, B, feeBump);
    assert.strictEqual(A.feeSats, 700);
    assert.strictEqual(B.balances.remoteSats, open - 2000 - 200, 'funder pays the fee delta');
  });

  it('gates on chain time: pending funding, expiry window, auto-fail of expired HTLCs, stale tip', function () {
    let tip = 100;
    let confs = 0;
    const deps = { tipHeight: () => tip, confirmations: () => confs };
    const { A, B } = pair(100000, 500, { A: deps, B: deps });
    sync(A, B, A.open());
    assert.strictEqual(A.status, 'pending');
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 400 }), /pending/);
    confs = 1;
    A.tick(tip); B.tick(tip);
    assert.strictEqual(A.status, 'open');
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 103 }), /expires too soon/);
    const h = crypto.randomBytes(32).toString('hex');
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: h, expireAfter: 300 }));
    assert.throws(() => A.failHtlc(A.state.htlcs[0].id), /not yet expired/);
    tip = 310;
    const r = B.tick(tip);
    assert.strictEqual(r.bodies.length, 1, 'receiver auto-fails the expired HTLC');
    assert.strictEqual(r.bodies[0].type, 'ChannelHtlcFail');
    sync(B, A, r.bodies[0]);
    assert.strictEqual(A.balances.localSats, 100000 - 500 - ANCHORS);
    // Unknown / stale tip refuses new HTLCs.
    tip = null;
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 400 }), /tip unknown or stale/);
  });

  it('plans a multi-hop atomic HTLC and settles it backward by preimage', function () {
    const preimage = crypto.randomBytes(32).toString('hex');
    const paymentHashHex = hashOf(preimage);
    const route = Channel.planRoute({ paymentHashHex, amountSats: 1000, finalExpireHeight: 3000, hops: [{ feeSats: 10, cltvDelta: 40 }, { feeSats: 0, cltvDelta: 40 }] });
    assert.deepStrictEqual(route.hops.map((h) => h.amountSats), [1010, 1000]);
    assert.deepStrictEqual(route.hops.map((h) => h.expireAfter.height), [3040, 3000]);
    assert.strictEqual(Channel.checkForward(route.hops[0], route.hops[1], { feeSats: 10, cltvDelta: 40 }).ok, true);
    assert.strictEqual(Channel.checkForward(route.hops[0], route.hops[1], { feeSats: 11, cltvDelta: 40 }).reason, 'fee-short');

    const ab = opened(); const bc = opened();
    sync(ab.A, ab.B, ab.A.offerHtlc({ id: 'hop0', amountSats: route.hops[0].amountSats, paymentHashHex, expireAfter: route.hops[0].expireAfter }));
    assert.strictEqual(Channel.checkForward(ab.B.state.htlcs[0], route.hops[1], { feeSats: 10, cltvDelta: 40 }).ok, true);
    sync(bc.A, bc.B, bc.A.offerHtlc({ id: 'hop1', amountSats: route.hops[1].amountSats, paymentHashHex, expireAfter: route.hops[1].expireAfter }));
    sync(bc.B, bc.A, bc.B.fulfillHtlc('hop1', preimage));
    const learned = bc.A.preimageFor(paymentHashHex);
    assert.strictEqual(learned, preimage);
    sync(ab.B, ab.A, ab.B.fulfillHtlc('hop0', learned));
    assert.strictEqual(bc.B.balances.localSats, 1000);
    assert.strictEqual(ab.B.balances.localSats, 1010);
    assert.strictEqual(ab.A.balances.localSats, 100000 - 500 - ANCHORS - 1010);
  });
});

describe('@fabric/core/types/channelBook (host registry)', function () {
  function books (n = 2, extra = {}) {
    const wires = new Map();
    const out = [];
    for (let i = 0; i < n; i++) {
      const p = party();
      const book = new ChannelBook(Object.assign({ localPrivateKey: p.priv, network: 'regtest', confirmations: () => 6, publish: (body) => wires.get(book).push(body) }, extra));
      wires.set(book, []);
      out.push({ p, book });
    }
    const pump = () => {
      let moved = true;
      while (moved) {
        moved = false;
        for (const { book } of out) {
          const q = wires.get(book);
          while (q.length) {
            const body = q.shift();
            moved = true;
            for (const other of out) if (other.book !== book) other.book.ingest(body, { sellerId: `peer-${out.indexOf(out.find((x) => x.book === book))}` });
          }
        }
      }
    };
    return { out, pump };
  }

  it('opens, routes inbound bodies to the right session, and persists', function () {
    const { out, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { session } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address, aliases: ['peer-b'] });
    assert.strictEqual(A.book.sessionFor('peer-b'), session);
    assert.strictEqual(A.book.sessionFor('nobody', B.p.pub), session);
    pump();
    const sB = B.book.sessionFor('peer-0');
    assert.ok(sB && sB.fullySigned && session.fullySigned);
    assert.strictEqual(sB.status, 'open');
    assert.strictEqual(sB.balances.remoteSats, 20000 - 500 - ANCHORS);
    // Stranger opens are ignored.
    const c = party();
    assert.strictEqual(B.book.ingest({ type: 'ChannelOpen', channelId: 'x', funding: { remotePubkey: c.pub } }), null);
    // A pays over the book; the round completes through publish/ingest.
    session.offerHtlc({ amountSats: 1000, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 4000 });
    A.book.publish(null); // no-op
    assert.strictEqual(session.busy, true);
    // The proposal was returned, not published automatically — hosts publish what offerHtlc returns.
    assert.strictEqual(session.number, 1);
    // Snapshot round trip.
    const bookA2 = new ChannelBook({ localPrivateKey: A.p.priv, network: 'regtest' }).import(JSON.parse(JSON.stringify(A.book.export())));
    assert.strictEqual(bookA2.list()[0].channelId, session.channelId);
    assert.strictEqual(bookA2.sessionFor('peer-b').number, 1);
  });

  it('forwards an HTLC across two channels and propagates fulfil / fail upstream', function () {
    const { out, pump } = books(3, { tipHeight: () => 10, forwardPolicy: { feeSats: 10, cltvDelta: 200 } });
    const [A, B, C] = out;
    const fAB = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const fBC = Channel.buildFunding({ network: 'regtest', localPubkey: B.p.pub, remotePubkey: C.p.pub, expireAfter: 5000 });
    const ab = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(fAB.address, 50000), capacitySats: 50000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address });
    const bc = B.book.open({ remotePubkey: C.p.pub, fundedTxHex: fundingTx(fBC.address, 50000), capacitySats: 50000, expireAfter: 5000, feeSats: 500, localAddress: B.p.address, remoteAddress: C.p.address });
    pump();
    const preimage = crypto.randomBytes(32).toString('hex');
    const paymentHashHex = hashOf(preimage);
    const route = Channel.planRoute({ paymentHashHex, amountSats: 1000, finalExpireHeight: 3000, hops: [{ feeSats: 10, cltvDelta: 200 }, { feeSats: 0, cltvDelta: 200 }] });
    A.book.publish(ab.session.offerHtlc({ amountSats: route.hops[0].amountSats, paymentHashHex, expireAfter: route.hops[0].expireAfter }), ab.session);
    pump();
    const upstream = B.book.get(ab.session.channelId);
    assert.strictEqual(upstream.state.htlcs.length, 1);
    // B refuses to forward below its fee / delta policy.
    assert.throws(() => B.book.forward(upstream, upstream.state.htlcs[0].id, bc.session, { feeSats: 2000 }), /fee-short|insufficient/);
    B.book.forward(upstream, upstream.state.htlcs[0].id, bc.session);
    pump();
    const atC = C.book.get(bc.session.channelId);
    assert.strictEqual(atC.state.htlcs[0].amountSats, 1000);
    assert.strictEqual(atC.state.htlcs[0].expireAfter.height, 3000);
    C.book.publish(atC.fulfillHtlc(atC.state.htlcs[0].id, preimage), atC);
    pump();
    assert.strictEqual(bc.session.preimageFor(paymentHashHex), preimage);
    assert.strictEqual(upstream.balances.localSats, 1010, 'B earned 10 sats forwarding');
    assert.strictEqual(atC.balances.localSats, 1000);
    assert.strictEqual(A.book.get(ab.session.channelId).balances.remoteSats, 1010);
    assert.strictEqual(B.book.forwards.size, 0);

    // Downstream failure refunds upstream.
    A.book.publish(ab.session.offerHtlc({ amountSats: 1000 + 10, paymentHashHex: crypto.randomBytes(32).toString('hex'), expireAfter: 3200 }), ab.session);
    pump();
    B.book.forward(upstream, upstream.state.htlcs[0].id, bc.session);
    pump();
    C.book.publish(atC.failHtlc(atC.state.htlcs[0].id, 'no-such-chunk'), atC);
    pump();
    assert.strictEqual(ab.session.balances.localSats, 50000 - 500 - ANCHORS - 1010);
    assert.strictEqual(upstream.state.htlcs.length, 0);
    assert.strictEqual(upstream.state.settled.pop().outcome, 'failed');
  });

  it('seller-fulfils: the book fulfils a committed HTLC from preimageFor and the payer learns the preimage', function () {
    const preimage = crypto.randomBytes(32).toString('hex');
    const paymentHashHex = hashOf(preimage);
    const { out, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    // Only the seller (B) knows the preimage.
    B.book._preimageFor = (h) => (h === paymentHashHex ? preimage : null);
    const events = { committed: [], fulfilled: [], settled: [] };
    B.book.on('htlcCommitted', (e) => events.committed.push(e));
    A.book.on('htlcFulfilled', (e) => events.fulfilled.push(e));
    A.book.on('htlcSettled', (e) => events.settled.push(e));
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { session } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address });
    pump();
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex, blobHashHex: 'ab'.repeat(32), expireAfter: 4000 }), session);
    pump();
    assert.strictEqual(events.committed.length, 1);
    assert.strictEqual(events.committed[0].paymentHashHex, paymentHashHex);
    assert.strictEqual(events.fulfilled.length, 1, 'payer learned the preimage from ChannelHtlcFulfill');
    assert.strictEqual(events.fulfilled[0].preimageHex, preimage);
    assert.strictEqual(events.settled[0].outcome, 'fulfilled');
    assert.strictEqual(session.preimageFor(paymentHashHex), preimage);
    assert.strictEqual(session.balances.remoteSats, 1000);
    assert.strictEqual(session.state.htlcs.length, 0);
    assert.strictEqual(session.resolvable, true, 'latest state carries a counterparty-signed exit');
    assert.strictEqual(session.resolutions.stateIds.length, session.number + 1);
  });

  it('pay-after-verify: credit within the limit, settled by a final transfer naming it', function () {
    const { out, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    B.book.creditLimitSats = 1000;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { session } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address });
    pump();
    const received = [];
    const settled = [];
    B.book.on('transferReceived', (e) => received.push(e));
    B.book.on('creditSettled', (e) => settled.push(e));

    assert.match(B.book.extendCredit({ counterparty: 'nobody', ref: 'r0', amountSats: 100 }).error, /no open channel/);
    const first = B.book.extendCredit({ counterparty: 'peer-0', ref: 'blob-1', amountSats: 300 });
    assert.ok(first.ok, first.error);
    assert.strictEqual(B.book.outstanding('peer-0'), 300);
    assert.match(B.book.extendCredit({ counterparty: 'peer-0', ref: 'blob-1', amountSats: 1 }).error, /already used/);
    assert.match(B.book.extendCredit({ counterparty: 'peer-0', ref: 'blob-2', amountSats: 701 }).error, /credit limit 1000/);

    // Below the HTLC minimum: a balance transfer has no on-chain claim to fund.
    const body = A.book.transfer('x', 300, 'blob-1', B.p.pub);
    assert.deepStrictEqual(body.transfer, { amountSats: 300, ref: 'blob-1' });
    assert.strictEqual(received.length, 0, 'not final before the round completes');
    pump();
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].amountSats, 300);
    assert.strictEqual(settled.length, 1);
    assert.strictEqual(B.book.outstanding('peer-0'), 0);
    assert.strictEqual(B.book.get(session.channelId).balances.localSats, 300);
    assert.throws(() => A.book.transfer('x', 300, 'blob-1', B.p.pub), /already paid/);

    // Credits survive a restart; a transfer is never announced twice.
    B.book.extendCredit({ counterparty: 'peer-0', ref: 'blob-3', amountSats: 200 });
    const B2 = new ChannelBook({ localPrivateKey: B.p.priv, network: 'regtest', tipHeight: () => 10 }).import(JSON.parse(JSON.stringify(B.book.export())));
    assert.strictEqual(B2.outstanding(session.channelId), 200);
    const again = [];
    B2.on('transferReceived', (e) => again.push(e));
    B2.tick();
    assert.strictEqual(again.length, 0);
  });

  it('does not register a session for a ChannelOpen that fails validation', function () {
    const { out } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { body } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address });
    const forged = Object.assign({}, body, { signature: '00'.repeat(64) });
    assert.throws(() => B.book.ingest(forged, { sellerId: 'peer-a' }));
    assert.strictEqual(B.book.size, 0);
    assert.strictEqual(B.book.sessionFor('peer-a'), null);
  });

  function openPair (tip = 10) {
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const opened = A.book.open({
      remotePubkey: B.p.pub,
      fundedTxHex: fundingTx(funding.address, 20000),
      capacitySats: 20000,
      expireAfter: 5000,
      feeSats: 500,
      localAddress: A.p.address,
      remoteAddress: B.p.address
    });
    pump();
    return { A, B, pump, session: opened.session };
  }

  function fundOutput (htlc, sats) {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.addInput(crypto.randomBytes(32), 0);
    tx.addOutput(htlc.output, BigInt(sats));
    return tx.toHex();
  }

  function spendsFunding (txHex, fundedHex) {
    const spent = bitcoin.Transaction.fromHex(txHex);
    const funded = bitcoin.Transaction.fromHex(fundedHex);
    return Buffer.from(spent.ins[0].hash).reverse().toString('hex') === funded.getId();
  }

  it('refuses a second channel with the same peer', function () {
    const { A, B, session } = openPair();
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 6000, capacitySats: 30000 });
    assert.throws(() => A.book.open({
      remotePubkey: B.p.pub,
      fundedTxHex: fundingTx(funding.address, 30000),
      capacitySats: 30000,
      expireAfter: 6000,
      feeSats: 500,
      localAddress: A.p.address,
      remoteAddress: B.p.address
    }), /use sessionFor/);
    assert.strictEqual(A.book.sessionFor(B.p.pub), session);
    assert.strictEqual(A.book.size, 1);
  });

  it('ignores a second inbound open from the same peer', function () {
    const { A, B, session } = openPair();
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 6000, capacitySats: 30000 });
    const stray = new Channel.Session({
      funding,
      fundedTxHex: fundingTx(funding.address, 30000),
      localPrivateKey: A.p.priv,
      localSats: 30000 - 500 - ANCHORS,
      remoteSats: 0,
      localAddress: A.p.address,
      remoteAddress: B.p.address,
      feeSats: 500,
      tipHeight: () => 10,
      fundingConfirmed: true,
      confirmations: () => 6
    });
    const opening = stray.open();
    assert.notStrictEqual(opening.channelId, session.channelId);
    assert.strictEqual(B.book.ingest(opening), null);
    assert.strictEqual(B.book.size, 1);
    assert.strictEqual(B.book.sessionFor(A.p.pub).channelId, session.channelId);
  });

  it('opens one channel each with two different peers', function () {
    const { out, pump } = books(3, { tipHeight: () => 10 });
    const [A, B, C] = out;
    for (const peer of [B, C]) {
      const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: peer.p.pub, expireAfter: 5000 });
      A.book.open({
        remotePubkey: peer.p.pub,
        fundedTxHex: fundingTx(funding.address, 20000),
        capacitySats: 20000,
        expireAfter: 5000,
        feeSats: 500,
        localAddress: A.p.address,
        remoteAddress: peer.p.address
      });
    }
    pump();
    assert.strictEqual(A.book.size, 2);
    assert.notStrictEqual(A.book.sessionFor(B.p.pub).channelId, A.book.sessionFor(C.p.pub).channelId);
    assert.strictEqual(B.book.sessionFor(A.p.pub).status, 'open');
    assert.strictEqual(C.book.sessionFor(A.p.pub).status, 'open');
  });

  it('swaps on-chain coins into the caller channel balance', function () {
    const { out, pump } = books(2, { tipHeight: () => 10, confirmations: true });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const channelHex = fundingTx(funding.address, 20000);
    const channelTxid = bitcoin.Transaction.fromHex(channelHex).getId();
    A.book.setConfirmations(channelTxid, 1);
    B.book.setConfirmations(channelTxid, 1);
    A.book.open({
      remotePubkey: B.p.pub,
      fundedTxHex: channelHex,
      capacitySats: 20000,
      expireAfter: 5000,
      feeSats: 500,
      localAddress: A.p.address,
      remoteAddress: B.p.address
    });
    pump();
    const preimage = crypto.randomBytes(32);
    const paymentHashHex = hashOf(preimage.toString('hex'));
    const amount = HTLC_MINIMUM_SATS;
    assert.throws(() => new ChannelBook({ localPrivateKey: A.p.priv, network: 'regtest' }).swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    }), /use open/);
    const caller = B.book.sessionFor(A.p.pub);
    const before = caller.balances.localSats;
    const swap = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    });
    assert.strictEqual(swap.htlc.amountSats, amount);
    assert.strictEqual(swap.htlc.paymentHashHex, paymentHashHex);
    assert.strictEqual(swap.htlc.refundLockHeight, 4000);
    assert.strictEqual(caller.state.htlcs.length, 0);
    const local = A.book.sessionFor(B.p.pub);
    const remote = B.book.sessionFor(A.p.pub);
    const held = local.handleReestablish(remote.reestablish());
    assert.ok(!held.some((body) => body.type === 'ChannelCommitment'));
    const fundedHex = fundOutput(swap.onchain, amount + 2000);
    const bare = new ChannelBook({ localPrivateKey: A.p.priv, network: 'regtest' });
    assert.throws(() => bare.confirmSwapIn(swap, fundedHex), /confirmations source/);
    assert.throws(() => A.book.confirmSwapIn(swap, fundOutput(swap.onchain, amount - 1)), /less than/);
    const shortThenFull = new bitcoin.Transaction();
    shortThenFull.version = 2;
    shortThenFull.addInput(crypto.randomBytes(32), 0);
    shortThenFull.addOutput(swap.onchain.output, BigInt(amount - 1));
    shortThenFull.addOutput(swap.onchain.output, BigInt(amount));
    assert.throws(() => A.book.confirmSwapIn(swap, shortThenFull.toHex()), /not confirmed/);
    assert.throws(() => A.book.confirmSwapIn(swap, fundedHex), /not confirmed/);
    A.book.setConfirmations(bitcoin.Transaction.fromHex(fundedHex).getId(), 1);
    A.book.confirmSwapIn(swap, fundedHex);
    pump();
    const fulfill = caller.fulfillHtlc(caller.state.htlcs[0].id, preimage.toString('hex'));
    B.book.publish(fulfill, caller);
    pump();
    assert.strictEqual(caller.balances.localSats, before + amount);
    const claim = Htlc.signClaim(swap.onchain.prepareClaim({
      fundedTxHex: fundedHex,
      preimage,
      destinationAddress: A.p.address,
      feeSats: 500
    }), A.p.priv);
    assert.strictEqual(spendsFunding(claim.txHex, fundedHex), true);
  });

  it('rolls back an inline swap-in when funding is not confirmed', function () {
    const { out, pump } = books(2, { tipHeight: () => 10, confirmations: true });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const channelHex = fundingTx(funding.address, 20000);
    const channelTxid = bitcoin.Transaction.fromHex(channelHex).getId();
    A.book.setConfirmations(channelTxid, 1);
    B.book.setConfirmations(channelTxid, 1);
    A.book.open({
      remotePubkey: B.p.pub,
      fundedTxHex: channelHex,
      capacitySats: 20000,
      expireAfter: 5000,
      feeSats: 500,
      localAddress: A.p.address,
      remoteAddress: B.p.address
    });
    pump();
    const paymentHashHex = hashOf(crypto.randomBytes(32).toString('hex'));
    const amount = HTLC_MINIMUM_SATS;
    const probe = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    });
    A.book.sessionFor(B.p.pub)._rollback();
    const unconfirmed = fundOutput(probe.onchain, amount);
    assert.throws(() => A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000,
      fundedTxHex: unconfirmed
    }), /not confirmed/);
    const local = A.book.sessionFor(B.p.pub);
    assert.strictEqual(local.state.pending, null);
    assert.strictEqual(local.state.htlcs.length, 0);
    assert.strictEqual(B.book.sessionFor(A.p.pub).state.htlcs.length, 0);
  });

  it('swaps channel balance out to an on-chain output', function () {
    const { A, B, pump } = openPair();
    const amount = HTLC_MINIMUM_SATS;
    const caller = A.book.sessionFor(B.p.pub);
    const before = caller.balances.localSats;
    const swap = A.book.swapOut({
      counterparty: B.p.pub,
      amountSats: amount,
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    });
    assert.strictEqual(swap.htlc.paymentHashHex, hashOf(swap.preimageHex));
    assert.ok(!JSON.stringify(swap.body).includes(swap.preimageHex));
    pump();
    const fundedHex = fundOutput(swap.onchain, amount + 2000);
    const claim = Htlc.signClaim(swap.onchain.prepareClaim({
      fundedTxHex: fundedHex,
      preimage: swap.preimageHex,
      destinationAddress: A.p.address,
      feeSats: 500
    }), A.p.priv);
    assert.strictEqual(spendsFunding(claim.txHex, fundedHex), true);
    const peer = B.book.sessionFor(A.p.pub);
    const fulfill = peer.fulfillHtlc(peer.state.htlcs[0].id, swap.preimageHex);
    B.book.publish(fulfill, peer);
    pump();
    assert.strictEqual(caller.balances.localSats, before - amount);
  });

  it('refunds an unclaimed submarine HTLC to its funder after the height lock', function () {
    const { A, B } = openPair();
    const preimage = crypto.randomBytes(32);
    const swap = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: HTLC_MINIMUM_SATS,
      paymentHashHex: hashOf(preimage.toString('hex')),
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    });
    const fundedHex = fundOutput(swap.onchain, HTLC_MINIMUM_SATS + 2000);
    const refund = Htlc.signRefund(swap.onchain.prepareRefund({
      fundedTxHex: fundedHex,
      destinationAddress: B.p.address,
      feeSats: 500
    }), B.p.priv);
    const tx = bitcoin.Transaction.fromHex(refund.txHex);
    assert.strictEqual(tx.locktime, 4000);
    assert.strictEqual(spendsFunding(refund.txHex, fundedHex), true);
    assert.ok(!refund.txHex.includes(preimage.toString('hex')));
  });

  it('a swap state must equal the contract clock', function () {
    const { A, B } = openPair();
    const amount = HTLC_MINIMUM_SATS;
    assert.throws(() => A.book.swapOut({
      counterparty: B.p.pub,
      amountSats: amount,
      channelExpireAfter: 2000,
      refundLockHeight: 4000,
      contractClock: 9
    }), /does not match channel state/);
    const swap = A.book.swapOut({
      counterparty: B.p.pub,
      amountSats: amount,
      channelExpireAfter: 2000,
      refundLockHeight: 4000,
      contractClock: 1
    });
    assert.strictEqual(swap.body.number, 1);
  });
});

describe('@fabric/core/types/channel (unknown tip + output indices)', function () {
  it('refuses sender-side fails when the chain tip is unknown', function () {
    let tip = 10;
    const { A, B } = opened(100000, 500, { A: { tipHeight: () => tip }, B: { tipHeight: () => tip } });
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')), expireAfter: 4000 }));
    tip = null;
    assert.throws(() => A.failHtlc(A.state.htlcs[0].id), /chain tip unknown/);
    tip = 4001;
    const fail = A.failHtlc(A.state.htlcs[0].id, 'expired');
    tip = null;
    assert.throws(() => B.receiveSettlement(fail), /chain tip is unknown/);
  });

  it('gives every HTLC its own mainnet-claimable output (no trimming, no sub-minimum HTLCs)', function () {
    const low = { policy: { htlcMinimumSats: 1 } };
    const { A, B } = opened(100000, 500, { A: Object.assign({ tipHeight: () => 10 }, low), B: Object.assign({ tipHeight: () => 10 }, low) });
    assert.strictEqual(A.policy.htlcMinimumSats, HTLC_MINIMUM_SATS, 'peers cannot negotiate below the minimum');

    // A peer that signs a commitment carrying a sub-minimum HTLC is refused.
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')), expireAfter: 4000 });
    const tiny = Object.assign({}, offer.htlcs[0], { amountSats: 100 });
    const forged = Witness.signArtifact(Object.assign({}, offer, { pubkey: undefined, signature: undefined, htlcs: [tiny], localSats: offer.localSats + 900 }), A.localPrivateKey);
    assert.throws(() => B.receive(forged), /HTLC below|claimable output/);
    assert.throws(() => Channel.planRoute({ paymentHashHex: tiny.paymentHashHex, amountSats: HTLC_MINIMUM_SATS - 1, finalExpireHeight: 3000, hops: [{ feeSats: 0, cltvDelta: 40 }] }), /HTLC minimum/);
    sync(A, B, offer);

    sync(A, B, A.offerHtlc({ amountSats: HTLC_MINIMUM_SATS, paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')), expireAfter: 4000 }));
    const c = A.commitment;
    const tx = bitcoin.Transaction.fromHex(bitcoin.Psbt.fromBase64(c.psbtBase64).__CACHE.__TX.toHex());
    const htlcs = c.outputs.filter((o) => o.kind === 'htlc');
    assert.strictEqual(htlcs.length, 2);
    for (const row of c.outputs) {
      assert.ok(Number.isInteger(row.vout), `${row.kind} has an output`);
      const script = bitcoin.address.toOutputScript(row.address, NET);
      assert.ok(Buffer.from(tx.outs[row.vout].script).equals(script), `${row.kind} vout ${row.vout} points at its own script`);
    }
    assert.strictEqual(c.outputs.length, tx.outs.length);

    // The smallest HTLC still claims to a non-dust output at 1 sat/vB.
    const smallest = htlcs.find((o) => o.amountSats === HTLC_MINIMUM_SATS);
    const fin = A.finalize();
    assert.throws(() => Channel.prepareHtlcTimeout(c, { htlcId: smallest.id, commitmentTxHex: fin.txHex, destinationAddress: A.localAddress, feeSats: HTLC_MINIMUM_SATS - 545, network: 'regtest' }), /dust|546/);
    const timeout = Channel.prepareHtlcTimeout(c, { htlcId: smallest.id, commitmentTxHex: fin.txHex, destinationAddress: A.localAddress, feeSats: HTLC_MINIMUM_SATS - 546, network: 'regtest' });
    assert.ok(timeout.psbtBase64);
  });
});

describe('@fabric/core/types/channel (balance transfers)', function () {
  it('moves value with no HTLC, below the HTLC minimum, and records it on both sides', function () {
    const { A, B, open } = opened(100000, 500);
    const body = A.transfer({ amountSats: 500, ref: 'chunk-0' });
    assert.strictEqual(body.type, 'ChannelCommitment');
    assert.deepStrictEqual(body.htlcs, []);
    sync(A, B, body);
    assert.strictEqual(A.balances.localSats, open - 500);
    assert.strictEqual(B.balances.localSats, 500);
    assert.deepStrictEqual(A.transfers.map((t) => [t.direction, t.amountSats, t.ref]), [['sent', 500, 'chunk-0']]);
    assert.deepStrictEqual(B.transfers.map((t) => [t.direction, t.amountSats, t.ref, t.number]), [['received', 500, 'chunk-0', 1]]);
    // A's exit for the new state no longer holds the transferred sats.
    assert.strictEqual(A.commitment.outputs.find((o) => o.kind === 'toLocal').amountSats, open - 500);
  });

  it('refuses bad amounts, a balance under the reserve, a repeated ref, and a busy channel', function () {
    const { A, B, open } = opened(100000, 500);
    const reserve = A.state.policy.channelReserveSats;
    assert.throws(() => A.transfer({ amountSats: 0 }), /positive integer/);
    assert.throws(() => A.transfer({ amountSats: 1.5 }), /positive integer/);
    assert.throws(() => A.transfer({ amountSats: open - reserve + 1 }), /channelReserveSats/);
    const body = A.transfer({ amountSats: 10, ref: 'r' });
    assert.throws(() => A.transfer({ amountSats: 10 }), /busy/);
    sync(A, B, body);
    assert.throws(() => A.transfer({ amountSats: 10, ref: 'r' }), /already paid/);
    // B has no balance above its reserve to send.
    assert.throws(() => B.transfer({ amountSats: 5 }), /channelReserveSats/);
  });

  it('a counterparty cannot move value without declaring a transfer, or declare one that does not match', function () {
    const { A, B } = opened(100000, 500);
    const body = A.transfer({ amountSats: 100, ref: 'x' });
    const undeclared = Object.assign({}, body);
    delete undeclared.transfer;
    assert.throws(() => B.receive(Witness.signArtifact(undeclared, A.localPrivateKey)), /balances do not follow/);
    const inflated = Object.assign({}, body, { transfer: { amountSats: 50, ref: 'x' } });
    assert.throws(() => B.receive(Witness.signArtifact(inflated, A.localPrivateKey)), /balances do not follow/);
    assert.throws(() => B.receive(Object.assign({}, body, { transfer: { amountSats: 100, ref: 'y' } })), /bad counterparty signature/);
    assert.strictEqual(B.transfers.length, 0);
  });

  it('a rolled-back transfer is forgotten and replayed by repropose', function () {
    const { A, B } = opened(100000, 500);
    sync(A, B, A.transfer({ amountSats: 5000 }));
    B.transfer({ amountSats: 1000, ref: 'back' });
    assert.strictEqual(B.transfers.filter((t) => t.direction === 'sent').length, 1);
    B._rollback();
    assert.strictEqual(B.transfers.filter((t) => t.direction === 'sent').length, 0);
    const replay = B.repropose();
    assert.deepStrictEqual(replay.transfer, { amountSats: 1000, ref: 'back' });
    sync(B, A, replay);
    assert.strictEqual(A.transfers.filter((t) => t.direction === 'received').length, 1);
  });
});

const TO_SELF_DELAY = 6;

describe('@fabric/core/types/channel (regtest spends)', function () {
  if (!process.env.FABRIC_E2E_REGTEST) {
    console.log('[SKIP] Set FABRIC_E2E_REGTEST=1 to run channel regtest spends');
    return;
  }
  this.timeout(240000);

  let node;
  let miner;
  let tip = 0;
  const rpc = (method, params = []) => node._makeRPCRequest(method, params);
  const mine = async (n) => { await rpc('generatetoaddress', [n, miner]); tip = await rpc('getblockcount'); };
  const accept = async (txHex) => (await rpc('testmempoolaccept', [[txHex]]))[0];

  before(async function () {
    node = new Bitcoin(await isolatedManagedRegtestSettings());
    node.on('error', (msg) => console.warn(String(msg)));
    await node.start();
    await node.getUnusedAddress();
    // Segwit coins only: a legacy funding input makes the funding txid malleable (refused).
    miner = await rpc('getnewaddress', ['', 'bech32']);
    await mine(101);
  });

  after(async function () {
    if (node) await node.stop();
  });

  it('commitment, HTLC claim, HTLC timeout, and justice spends are valid on chain only after their timelocks', async function () {
    const a = party();
    const b = party();
    const capacity = 100000;
    const expireAfter = tip + 2000;
    const fundingA = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter, capacitySats: capacity, toSelfDelay: TO_SELF_DELAY });
    const fundingB = Channel.buildFunding({ network: 'regtest', localPubkey: b.pub, remotePubkey: a.pub, expireAfter, capacitySats: capacity, toSelfDelay: TO_SELF_DELAY, funder: 'remote' });
    const fundingTxid = await rpc('sendtoaddress', [fundingA.address, capacity / 1e8]);
    const fundedTxHex = await rpc('getrawtransaction', [fundingTxid]);
    await mine(1);

    const open = capacity - 500 - 2 * Channel.DEFAULTS.anchorSats;
    const base = { fundedTxHex, feeSats: 500, tipHeight: () => tip, fundingConfirmed: true };
    const A = new Channel.Session(Object.assign({ funding: fundingA, localPrivateKey: a.priv, localSats: open, remoteSats: 0, localAddress: a.address, remoteAddress: b.address }, base));
    const B = new Channel.Session(Object.assign({ funding: fundingB, localPrivateKey: b.priv, localSats: 0, remoteSats: open, localAddress: b.address, remoteAddress: a.address, policy: { minToSelfDelay: 1 } }, base));
    Channel.exchange(A, B, A.open());
    assert.strictEqual(B.status, 'open');

    const hashOf = (pre) => crypto.createHash('sha256').update(Buffer.from(pre, 'hex')).digest('hex');
    const expire = tip + Channel.minHtlcExpiryDelta(B) + 4;
    // A first payment gives B a toLocal output, so the stale state has two revocable outputs.
    const first = crypto.randomBytes(32).toString('hex');
    Channel.exchange(A, B, A.offerHtlc({ amountSats: 10000, paymentHashHex: hashOf(first), expireAfter: expire }));
    Channel.exchange(B, A, B.fulfillHtlc(B.state.htlcs[0].id, first));
    assert.strictEqual(B.balances.localSats, 10000);

    const preimage = crypto.randomBytes(32).toString('hex');
    const paymentHashHex = hashOf(preimage);
    Channel.exchange(A, B, A.offerHtlc({ amountSats: 20000, paymentHashHex, expireAfter: expire }));
    const stale = B.finalize();
    const row = stale.commitment.outputs.find((o) => o.kind === 'htlc');

    // B settles off-chain and revokes the HTLC state; its latest commitment relays.
    Channel.exchange(B, A, B.fulfillHtlc(row.id, preimage));
    const latest = B.finalize();
    assert.ok(latest.number > stale.number);
    const latestCheck = await accept(latest.txHex);
    assert.ok(latestCheck.allowed, JSON.stringify(latestCheck));

    // B cheats: the revoked HTLC state confirms.
    await rpc('sendrawtransaction', [stale.txHex]);
    await mine(1);

    const observed = A.observe(stale.txHex, { destinationAddress: a.address, perOutput: true, feeSats: 400 });
    assert.strictEqual(observed.kind, 'stale');
    const justice = await accept(observed.justice.txHex);
    assert.ok(justice.allowed, `justice: ${JSON.stringify(justice)}`);
    assert.deepStrictEqual(observed.justiceSpends.map((s) => s.kind).sort(), ['htlc', 'toLocal']);
    for (const spend of observed.justiceSpends) {
      const r = await accept(spend.txHex);
      assert.ok(r.allowed, `justice ${spend.kind}: ${JSON.stringify(r)}`);
    }

    // On B's own commitment the claim waits toSelfDelay (A's justice window).
    const claimTx = () => {
      const prepared = Channel.prepareHtlcClaim(stale.commitment, { htlcId: row.id, commitmentTxHex: stale.txHex, preimageHex: preimage, destinationAddress: b.address, feeSats: 300, network: 'regtest' });
      const psbt = bitcoin.Psbt.fromBase64(prepared.psbtBase64, { network: NET });
      psbt.signInput(0, signerFromPriv32(b.priv));
      return Channel.finalizeHtlcClaim(psbt.toBase64(), preimage).txHex;
    };
    const early = await accept(claimTx());
    assert.strictEqual(early.allowed, false);
    assert.match(early['reject-reason'], /non-BIP68-final/);
    await mine(TO_SELF_DELAY - 1);
    const claim = await accept(claimTx());
    assert.ok(claim.allowed, `claim: ${JSON.stringify(claim)}`);

    // A's timeout needs the CLTV expiry and toSelfDelay + the claim window.
    const timeoutTx = () => {
      const prepared = Channel.prepareHtlcTimeout(stale.commitment, { htlcId: row.id, commitmentTxHex: stale.txHex, destinationAddress: a.address, feeSats: 300, network: 'regtest' });
      assert.strictEqual(prepared.csv, TO_SELF_DELAY + Channel.DEFAULTS.htlcClaimWindowBlocks);
      const psbt = bitcoin.Psbt.fromBase64(prepared.psbtBase64, { network: NET });
      psbt.signInput(0, signerFromPriv32(a.priv));
      return finalizeSpendPsbt({ psbt }).txHex;
    };
    const beforeExpiry = await accept(timeoutTx());
    assert.strictEqual(beforeExpiry.allowed, false);
    assert.match(beforeExpiry['reject-reason'], /non-final|non-BIP68-final/);
    await mine(expire - tip);
    const timeout = await accept(timeoutTx());
    assert.ok(timeout.allowed, `timeout: ${JSON.stringify(timeout)}`);
  });

  it('a commitment carrying maxAcceptedHtlcs (30) HTLCs relays at its feerate on both sides', async function () {
    const a = party();
    const b = party();
    const capacity = 200000;
    const feerate = 2;
    const expireAfter = tip + 2000;
    const fundingA = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter, capacitySats: capacity, toSelfDelay: TO_SELF_DELAY });
    const fundingB = Channel.buildFunding({ network: 'regtest', localPubkey: b.pub, remotePubkey: a.pub, expireAfter, capacitySats: capacity, toSelfDelay: TO_SELF_DELAY, funder: 'remote' });
    const fundingTxid = await rpc('sendtoaddress', [fundingA.address, capacity / 1e8]);
    const fundedTxHex = await rpc('getrawtransaction', [fundingTxid]);
    await mine(1);

    const openFee = Math.max(Channel.DEFAULTS.minCommitFeeSats, Channel.commitmentFeeSats(feerate, 0));
    const open = capacity - openFee - 2 * Channel.DEFAULTS.anchorSats;
    const base = { fundedTxHex, feerate, tipHeight: () => tip, fundingConfirmed: true };
    const A = new Channel.Session(Object.assign({ funding: fundingA, localPrivateKey: a.priv, localSats: open, remoteSats: 0, localAddress: a.address, remoteAddress: b.address }, base));
    const B = new Channel.Session(Object.assign({ funding: fundingB, localPrivateKey: b.priv, localSats: 0, remoteSats: open, localAddress: b.address, remoteAddress: a.address, policy: { minToSelfDelay: 1 } }, base));
    Channel.exchange(A, B, A.open());
    assert.strictEqual(B.status, 'open');

    const expire = tip + Channel.minHtlcExpiryDelta(B) + 4;
    for (let i = 0; i < Channel.DEFAULTS.maxAcceptedHtlcs; i++) {
      const hash = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
      Channel.exchange(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: hash, expireAfter: expire }));
    }
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: 'ab'.repeat(32), expireAfter: expire }), /maxAcceptedHtlcs/);
    assert.strictEqual(A.feeSats, Channel.commitmentFeeSats(feerate, Channel.DEFAULTS.maxAcceptedHtlcs));

    for (const side of [A, B]) {
      const commitment = side.finalize();
      assert.strictEqual(commitment.commitment.outputs.filter((o) => o.kind === 'htlc').length, Channel.DEFAULTS.maxAcceptedHtlcs);
      const r = await accept(commitment.txHex);
      assert.ok(r.allowed, JSON.stringify(r));
      assert.ok(r.fees.base * 1e8 / r.vsize >= feerate - 0.01, `paid ${r.fees.base * 1e8} sats for ${r.vsize} vB`);
    }
  });
});

describe('@fabric/core/types/bond (regtest spends)', function () {
  if (!process.env.FABRIC_E2E_REGTEST) {
    console.log('[SKIP] Set FABRIC_E2E_REGTEST=1 to run bond regtest spends');
    return;
  }
  this.timeout(240000);

  const Bond = require('../types/bond');
  const { FraudProof } = require('../types/witness');

  let node;
  let miner;
  let tip = 0;
  const rpc = (method, params = []) => node._makeRPCRequest(method, params);
  const mine = async (n) => { await rpc('generatetoaddress', [n, miner]); tip = await rpc('getblockcount'); };
  const accept = async (txHex) => (await rpc('testmempoolaccept', [[txHex]]))[0];
  const signAll = (psbtBase64, privs) => {
    const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network: NET });
    for (const p of privs) psbt.signInput(0, signerFromPriv32(p));
    return psbt.toBase64();
  };

  before(async function () {
    node = new Bitcoin(await isolatedManagedRegtestSettings());
    node.on('error', (msg) => console.warn(String(msg)));
    await node.start();
    await node.getUnusedAddress();
    miner = await rpc('getnewaddress', ['', 'bech32']);
    await mine(101);
  });

  after(async function () {
    if (node) await node.stop();
  });

  it('deposit penalty, answer, check-in, and withdraw spends are valid on chain only after their timelocks', async function () {
    const provider = party();
    const publisher = party();
    const possessionHex = crypto.randomBytes(32).toString('hex');
    const nextPossessionHex = crypto.randomBytes(32).toString('hex');
    const withdrawAfter = tip + 12;
    const deposit = (round, possession) => Bond.buildDeposit({
      network: 'regtest',
      providerPubkey: provider.pub,
      publisherPubkey: publisher.pub,
      withdrawAfter,
      amountSats: 30000,
      round,
      answerHashHex: FraudProof.answerHashFor(possession),
      penaltyAddress: publisher.address
    });
    const d0 = deposit(0, possessionHex);
    const d1 = deposit(1, nextPossessionHex);
    const txid = await rpc('sendtoaddress', [d0.address, 30000 / 1e8]);
    const fundedTxHex = await rpc('getrawtransaction', [txid]);

    // Check-in needs one confirmation (CSV 1); both parties sign.
    const checkIn = Bond.prepareDepositCheckIn(d0, { fundedTxHex, feeSats: 500, nextDeposit: d1 });
    const checkInTx = Bond.finalizeSpend(signAll(checkIn.psbtBase64, [provider.priv, publisher.priv])).txHex;
    await mine(1);
    const checkInOk = await accept(checkInTx);
    assert.ok(checkInOk.allowed, `check-in: ${JSON.stringify(checkInOk)}`);

    // The provider answers the round alone, with no timelock.
    const answer = Bond.prepareDepositAnswer(d0, { fundedTxHex, destinationAddress: provider.address, feeSats: 500, possessionHex });
    const answerTx = Bond.finalizeClaim(signAll(answer.psbtBase64, [provider.priv]), possessionHex).txHex;
    const answerOk = await accept(answerTx);
    assert.ok(answerOk.allowed, `answer: ${JSON.stringify(answerOk)}`);
    assert.strictEqual(Bond.classifySpend(d0, answerTx, { txid, vout: bitcoin.Transaction.fromHex(answerTx).ins[0].index }).leafId, 'answer');

    // The pre-signed penalty is final only at its deadline.
    const deadlineHeight = tip + 4;
    const penalty = Bond.prepareDepositPenalty(d0, { fundedTxHex, deadlineHeight, destinationAddress: publisher.address, feeSats: 500 });
    const preSig = Bond.signPenaltyAsProvider(d0, penalty, provider.priv);
    const penaltyTx = Bond.finalizePreSignedPenalty(d0, preSig, publisher.priv).txHex;
    const early = await accept(penaltyTx);
    assert.strictEqual(early.allowed, false);
    assert.match(early['reject-reason'], /non-final/);
    await mine(deadlineHeight - tip);
    const penaltyOk = await accept(penaltyTx);
    assert.ok(penaltyOk.allowed, `penalty: ${JSON.stringify(penaltyOk)}`);

    // The provider's unilateral withdraw waits for withdrawAfter.
    const withdraw = Bond.prepareDepositWithdraw(d0, { fundedTxHex, destinationAddress: provider.address, feeSats: 500 });
    const withdrawTx = Bond.finalizeSpend(signAll(withdraw.psbtBase64, [provider.priv])).txHex;
    const tooSoon = await accept(withdrawTx);
    assert.strictEqual(tooSoon.allowed, false);
    assert.match(tooSoon['reject-reason'], /non-final/);
    await mine(withdrawAfter - tip);
    const withdrawOk = await accept(withdrawTx);
    assert.ok(withdrawOk.allowed, `withdraw: ${JSON.stringify(withdrawOk)}`);
  });
});
