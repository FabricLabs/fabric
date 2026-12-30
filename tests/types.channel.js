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

describe('@fabric/core/types/channel (third-pass review: P1–P3)', function () {
  it('P1: refuses a revocation for the current or a future state; the watermark only covers contiguous revocations', function () {
    const { A, B } = opened();
    const stale = A.finalize(); // state 0, A owns everything
    const reply = B.receive(A.transfer({ amountSats: 40000 }));
    const revoke0 = A.receive(reply);
    assert.throws(() => B.receive(A._revokeBody(2)), /not replaced yet/);
    assert.throws(() => B.receive(A._revokeBody(1)), /not replaced yet/);
    assert.strictEqual(B.state.remoteRevokedThrough, -1);
    assert.strictEqual(B.busy, true);
    assert.throws(() => B.receive(A.transfer({ amountSats: 1000 })), /has not revoked state 0/);
    // A gap in revealed secrets does not advance the watermark.
    B.state.revokedSecrets[5] = 'ab'.repeat(32);
    assert.strictEqual(B.receive(revoke0), null);
    assert.strictEqual(B.state.remoteRevokedThrough, 0);
    assert.strictEqual(B.observe(stale.txHex, { destinationAddress: B.localAddress, feeSats: 400 }).kind, 'stale', 'state 0 is punishable');
  });

  it('P3: after a tie-break, nothing in the contested state is final until the alternate is revoked', function () {
    const { A, B } = opened();
    sync(A, B, A.transfer({ amountSats: 20000 }));
    const fromB = B.transfer({ amountSats: 5000 });
    const fromA = A.transfer({ amountSats: 30000 });
    const replyB = B.receive(fromA);
    assert.strictEqual(A.receive(fromB), null, 'the funder wins');
    B.receive(A.receive(replyB));
    assert.strictEqual(B.number, 2);
    assert.strictEqual(B.hasUnrevokedAlternate(), true);
    assert.strictEqual(B.isFinal(2), false, 'A still holds a signed state 2 without its transfer');
    assert.strictEqual(B.isFinal(1), true);
    // B re-proposes its abandoned transfer; once A revokes state 2 it is final.
    sync(B, A, B.repropose());
    assert.strictEqual(B.hasUnrevokedAlternate(), false);
    assert.strictEqual(B.isFinal(2), true);
  });

});

describe('@fabric/core/types/channelBook (host registry)', function () {
  function books (n = 2, extra = {}) {
    const wires = new Map();
    const out = [];
    for (let i = 0; i < n; i++) {
      const p = party();
      const book = new ChannelBook(Object.assign({ localPrivateKey: p.priv, network: 'regtest', confirmations: () => 6, payoutAddress: p.address, publish: (body) => wires.get(book).push(body) }, extra));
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

  it('P2: an inbound channel pays the acceptor at its own payout address, never one the opener names', function () {
    const { out, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { session } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 50000), capacitySats: 50000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: A.p.address });
    pump();
    const sB = B.book.sessionFor('peer-0');
    assert.ok(sB && sB.status === 'open' && session.status === 'open');
    assert.strictEqual(sB.localAddress, B.p.address);
    assert.strictEqual(session.remoteAddress, B.p.address, 'the funder adopts the payout named in the reply');
    A.book.transfer(session.channelId, 30000);
    pump();
    const tx = bitcoin.Transaction.fromHex(session.finalize().txHex);
    const paid = (addr) => tx.outs.filter((o) => { try { return bitcoin.address.fromOutputScript(o.script, NET) === addr; } catch (_) { return false; } }).reduce((n, o) => n + Number(o.value), 0);
    assert.strictEqual(paid(B.p.address), 30000);
    assert.strictEqual(paid(A.p.address), 0);

    // Without a payout address the book refuses inbound opens.
    const C = party();
    const bare = new ChannelBook({ localPrivateKey: C.priv, network: 'regtest', confirmations: () => 6, tipHeight: () => 10 });
    const warnings = [];
    bare.on('warning', (w) => warnings.push(w));
    const fC = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: C.pub, expireAfter: 5000 });
    const sA = new Channel.Session({ funding: fC, fundedTxHex: fundingTx(fC.address, 20000), localPrivateKey: A.p.priv, localSats: 20000 - 500 - ANCHORS, remoteSats: 0, localAddress: A.p.address, remoteAddress: A.p.address, feeSats: 500, tipHeight: () => 10, fundingConfirmed: true });
    assert.strictEqual(bare.ingest(sA.open()), null);
    assert.strictEqual(bare.size, 0);
    assert.match(warnings[0], /payoutAddress/);

    // A reply naming an invalid payout address is refused by the funder.
    const fD = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: C.pub, expireAfter: 5000 });
    const fDB = Channel.buildFunding({ network: 'regtest', localPubkey: C.pub, remotePubkey: A.p.pub, expireAfter: 5000, funder: 'remote' });
    const hex = fundingTx(fD.address, 20000);
    const opener = new Channel.Session({ funding: fD, fundedTxHex: hex, localPrivateKey: A.p.priv, localSats: 20000 - 500 - ANCHORS, remoteSats: 0, localAddress: A.p.address, remoteAddress: '', feeSats: 500, tipHeight: () => 10, fundingConfirmed: true });
    const acceptor = new Channel.Session({ funding: fDB, fundedTxHex: hex, localPrivateKey: C.priv, localSats: 0, remoteSats: 20000 - 500 - ANCHORS, localAddress: C.address, remoteAddress: A.p.address, feeSats: 500, tipHeight: () => 10, fundingConfirmed: true, policy: { minToSelfDelay: 1, minChannelLifetimeBlocks: 1 } });
    const r = acceptor.receive(opener.open());
    const forged = Witness.signArtifact(Object.assign({}, r, { pubkey: undefined, signature: undefined, payoutAddress: 'not-an-address' }), C.priv);
    assert.throws(() => opener.receive(forged), /payoutAddress is not a valid address/);
  });

  it('P3: the book holds transfer announcements while an alternate is unrevoked', function () {
    const { out, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const { session } = A.book.open({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, 100000), capacitySats: 100000, expireAfter: 5000, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address });
    pump();
    A.book.transfer(session.channelId, 20000);
    pump();
    const sB = B.book.sessionFor('peer-0');
    const received = [];
    B.book.on('transferReceived', (ev) => received.push(ev.number));
    // Fake a live alternate on B: the transfer at the next state must wait for it.
    sB.state.remoteAlternates[2] = [{ txid: 'ff'.repeat(32) }];
    A.book.transfer(session.channelId, 1000);
    pump();
    assert.deepStrictEqual(received, [], 'held while A may hold another state 2');
    delete sB.state.remoteAlternates[2];
    B.book._announceTransfers(sB);
    assert.deepStrictEqual(received, [2]);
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

    // A credit extended for an exchange that failed before delivery is released.
    const released = [];
    B.book.on('creditReleased', (e) => released.push(e.ref));
    assert.ok(B.book.extendCredit({ counterparty: 'peer-0', ref: 'unserved', amountSats: 100 }).ok);
    assert.match(B.book.releaseCredit({ counterparty: 'nobody', ref: 'unserved' }).error, /no channel/);
    assert.match(B.book.releaseCredit({ counterparty: 'peer-0' }).error, /ref required/);
    assert.match(B.book.releaseCredit({ counterparty: 'peer-0', ref: 'never' }).error, /no such credit/);
    assert.ok(B.book.releaseCredit({ buyer: 'peer-0', ref: 'unserved' }).ok);
    assert.deepStrictEqual(released, ['unserved']);
    assert.strictEqual(B.book.outstanding('peer-0'), 300);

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
    assert.match(B.book.releaseCredit({ counterparty: 'peer-0', ref: 'blob-1' }).error, /already paid on/);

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
    assert.throws(() => A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: 25000,
      paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    }), /insufficient local balance/);
    assert.strictEqual(A.book.sessionFor(B.p.pub).busy, false);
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
    const session = A.book.sessionFor(B.p.pub);
    assert.strictEqual(session.busy, false);
    const shortThenFull = new bitcoin.Transaction();
    shortThenFull.version = 2;
    shortThenFull.addInput(crypto.randomBytes(32), 0);
    shortThenFull.addOutput(swap.onchain.output, BigInt(amount - 1));
    shortThenFull.addOutput(swap.onchain.output, BigInt(amount));
    assert.throws(() => A.book.confirmSwapIn(swap, shortThenFull.toHex()), /not confirmed/);
    assert.strictEqual(session.busy, false);
    const tx = bitcoin.Transaction.fromHex(fundedHex);
    tx.outs.unshift({ script: swap.onchain.output, value: BigInt(amount - 1) });
    const confirmed = A.book._confirmations;
    A.book._confirmations = () => 0;
    assert.throws(() => A.book.confirmSwapIn(swap, tx.toHex()), /not confirmed/);
    assert.strictEqual(session.busy, false);
    A.book._confirmations = confirmed;
    assert.throws(() => A.book.confirmSwapIn(swap, fundedHex), /not confirmed/);
    A.book.setConfirmations(tx.getId(), 1);
    A.book._persist = () => { throw new Error('disk'); };
    assert.throws(() => A.book.confirmSwapIn(swap, tx.toHex()), /disk/);
    assert.strictEqual(A.book.sessionFor(B.p.pub).busy, true);
    A.book._persist = null;
    A.book.confirmSwapIn(swap, tx.toHex());
    pump();
    const fulfill = caller.fulfillHtlc(caller.state.htlcs[0].id, preimage.toString('hex'));
    B.book.publish(fulfill, caller);
    pump();
    assert.strictEqual(caller.balances.localSats, before + amount);
    const claim = Htlc.signClaim(swap.onchain.prepareClaim({
      fundedTxHex: tx.toHex(),
      preimage,
      destinationAddress: A.p.address,
      feeSats: 500
    }), A.p.priv);
    assert.strictEqual(spendsFunding(claim.txHex, tx.toHex()), true);
    assert.strictEqual(bitcoin.Transaction.fromHex(claim.txHex).ins[0].index, 1);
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
    assert.strictEqual(A.book.sessionFor(B.p.pub).state.pending, null);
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

  it('refuses a swap-in before funding when the fixed fee cannot carry an HTLC', function () {
    const empty = Channel.commitmentFeeSats(1, 0);
    const withOne = Channel.commitmentFeeSats(1, 1);
    const fee = Math.max(Channel.DEFAULTS.minCommitFeeSats, empty);
    assert.ok(fee < withOne);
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
      feeSats: fee,
      localAddress: A.p.address,
      remoteAddress: B.p.address
    });
    pump();
    assert.throws(() => A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: HTLC_MINIMUM_SATS,
      paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')),
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    }), /commitment fee/);
    assert.strictEqual(A.book.sessionFor(B.p.pub).busy, false);
  });

  it('keeps a clock-bound swap-in until persistence succeeds', async function () {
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
    const session = A.book.sessionFor(B.p.pub);
    const clock = session.number + 1;
    const amount = HTLC_MINIMUM_SATS;
    const swap = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')),
      channelExpireAfter: 2000,
      refundLockHeight: 4000,
      contractClock: clock
    });
    const fundedHex = fundOutput(swap.onchain, amount + 2000);
    A.book.setConfirmations(bitcoin.Transaction.fromHex(fundedHex).getId(), 1);
    let fail = true;
    A.book._persist = () => {
      if (fail) return Promise.reject(new Error('disk'));
    };
    await assert.rejects(A.book.confirmSwapIn(swap, fundedHex), /disk/);
    assert.strictEqual(session.number, clock);
    assert.strictEqual(session.busy, true);
    fail = false;
    A.book.confirmSwapIn(swap, fundedHex);
    assert.strictEqual(session.state.htlcs.length, 1);
    pump();
  });

  it('refuses a swap-in before funding when one more HTLC would exceed the fee cap', function () {
    const { out, pump } = books(2, { tipHeight: () => 10, confirmations: true });
    const [A, B] = out;
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter: 5000 });
    const channelHex = fundingTx(funding.address, 20000);
    const channelTxid = bitcoin.Transaction.fromHex(channelHex).getId();
    A.book.setConfirmations(channelTxid, 1);
    B.book.setConfirmations(channelTxid, 1);
    const cap = Channel.commitmentFeeSats(1, 0);
    A.book.open({
      remotePubkey: B.p.pub,
      fundedTxHex: channelHex,
      capacitySats: 20000,
      expireAfter: 5000,
      feerate: 1,
      policy: { maxCommitFeeSats: cap },
      localAddress: A.p.address,
      remoteAddress: B.p.address
    });
    pump();
    assert.ok(Channel.commitmentFeeSats(1, 1) > cap);
    assert.throws(() => A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: HTLC_MINIMUM_SATS,
      paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')),
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    }), /maxCommitFeeSats/);
    assert.strictEqual(A.book.sessionFor(B.p.pub).busy, false);
  });

  it('does not replay a swap-in whose save was rejected', async function () {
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
    const amount = HTLC_MINIMUM_SATS;
    const prepared = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex: hashOf(crypto.randomBytes(32).toString('hex')),
      channelExpireAfter: 2000,
      refundLockHeight: 4000
    });
    const fundedHex = fundOutput(prepared.onchain, amount + 2000);
    A.book.setConfirmations(bitcoin.Transaction.fromHex(fundedHex).getId(), 1);
    let rejectSave;
    A.book._persist = () => new Promise((resolve, reject) => { rejectSave = reject; });
    const saving = A.book.swapIn({
      counterparty: B.p.pub,
      amountSats: amount,
      paymentHashHex: prepared.htlc.paymentHashHex,
      channelExpireAfter: 2000,
      refundLockHeight: 4000,
      fundedTxHex: fundedHex
    });
    assert.strictEqual(typeof saving.then, 'function');
    rejectSave(new Error('disk'));
    await assert.rejects(saving, /disk/);
    const session = A.book.sessionFor(B.p.pub);
    assert.strictEqual(session.busy, false);
    assert.strictEqual(session.state.rolledBack.length, 0);
    assert.strictEqual(session.state.htlcs.length, 0);
    assert.deepStrictEqual(A.book.tick().published, []);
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

// Moved from tests/types.channel.hardening.js.
{

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const Channel = require('../types/channel');
const ChannelBook = require('../types/channelBook');
const Witness = require('../types/witness');
const { signerFromPriv32 } = require('../types/htlc');

const NET = bitcoin.networks.regtest;
const ANCHORS = 2 * Channel.DEFAULTS.anchorSats;
const SAFETY = Channel.DEFAULTS.htlcSafetyBlocks;
const CLAIM_WINDOW = Channel.DEFAULTS.htlcClaimWindowBlocks;

function party () {
  const priv = crypto.randomBytes(32);
  const pub = Buffer.from(signerFromPriv32(priv).publicKey).toString('hex');
  const address = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pub, 'hex'), network: NET }).address;
  return { priv, pub, address };
}

/** Fake (unsigned, segwit-shaped) funding tx paying each of `outputs` to `address`. */
function fundingTx (address, sats, opts = {}) {
  const tx = new bitcoin.Transaction();
  tx.addInput(crypto.randomBytes(32), 0);
  if (opts.scriptSig) tx.ins[0].script = opts.scriptSig;
  for (const value of opts.outputs || [sats]) tx.addOutput(bitcoin.address.toOutputScript(address, NET), BigInt(value));
  return tx.toHex();
}

const rnd = () => crypto.randomBytes(32).toString('hex');
const hashOf = (preimageHex) => crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
const resign = (body, priv) => Witness.signArtifact(Object.assign({}, body, { pubkey: undefined, signature: undefined }), priv);

/**
 * Two sessions on one channel (A funds). Defaults: toSelfDelay 144, channel
 * expiry 5000, shared tip `clock.tip` (100), funding trusted as confirmed.
 */
function pair (opts = {}) {
  const capacity = opts.capacity || 100000;
  const fee = opts.fee != null ? opts.fee : 500;
  const toSelfDelay = opts.toSelfDelay || 144;
  const expireAfter = opts.expireAfter || 5000;
  const a = party();
  const b = party();
  const fundingA = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter, capacitySats: capacity, toSelfDelay });
  const fundingB = Channel.buildFunding({ network: 'regtest', localPubkey: b.pub, remotePubkey: a.pub, expireAfter, capacitySats: opts.capacityB || capacity, toSelfDelay, funder: 'remote' });
  const fundedTxHex = fundingTx(fundingA.address, capacity, { scriptSig: opts.scriptSig });
  const open = capacity - fee - ANCHORS;
  const clock = { tip: opts.tip || 100 };
  const base = { tipHeight: () => clock.tip, fundingConfirmed: true };
  const A = new Channel.Session(Object.assign({ funding: fundingA, fundedTxHex, localPrivateKey: a.priv, localSats: open, remoteSats: 0, localAddress: a.address, remoteAddress: b.address, feeSats: fee }, base, opts.A || {}));
  const B = new Channel.Session(Object.assign({ funding: fundingB, fundedTxHex, localPrivateKey: b.priv, localSats: 0, remoteSats: open, localAddress: b.address, remoteAddress: a.address, feeSats: fee }, base, opts.B || {}));
  return { a, b, A, B, fundedTxHex, open, clock };
}

function sync (from, to, body) {
  const trace = Channel.exchange(from, to, body);
  assert.strictEqual(from.busy, false, 'proposer idle after round');
  assert.strictEqual(to.busy, false, 'counterparty idle after round');
  return trace;
}

function opened (opts) {
  const ctx = pair(opts);
  sync(ctx.A, ctx.B, ctx.A.open());
  assert.strictEqual(ctx.A.status, 'open');
  assert.strictEqual(ctx.B.status, 'open');
  return ctx;
}

/** A pays B `amount` (offer + fulfil) so both sides hold a balance. */
function payB (ctx, amount) {
  const pre = rnd();
  sync(ctx.A, ctx.B, ctx.A.offerHtlc({ amountSats: amount, paymentHashHex: hashOf(pre), expireAfter: ctx.clock.tip + 400 }));
  sync(ctx.B, ctx.A, ctx.B.fulfillHtlc(ctx.B.state.htlcs[0].id, pre));
}

/** ChannelBook hosts with manual message delivery (broadcast to every other book). */
function books (n, extra = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = party();
    const queue = [];
    const book = new ChannelBook(Object.assign({ localPrivateKey: p.priv, network: 'regtest', confirmations: () => 6, payoutAddress: p.address, publish: (body) => queue.push(body) }, extra));
    out.push({ p, book, queue });
  }
  const deliver = (from, opts = {}) => {
    const body = from.queue.shift();
    if (!body || opts.drop) return body;
    for (const other of out) if (other !== from) other.book.ingest(body, { sellerId: `peer-${out.indexOf(from)}` });
    return body;
  };
  const pump = () => {
    let moved = true;
    while (moved) {
      moved = false;
      for (const x of out) while (x.queue.length) { moved = true; deliver(x); }
    }
  };
  return { out, deliver, pump };
}

function bookOpen (A, B, opts = {}) {
  const capacity = opts.capacitySats || 50000;
  const expireAfter = opts.expireAfter || 5000;
  const funding = Channel.buildFunding({ network: 'regtest', localPubkey: A.p.pub, remotePubkey: B.p.pub, expireAfter });
  return A.book.open(Object.assign({ remotePubkey: B.p.pub, fundedTxHex: fundingTx(funding.address, capacity), capacitySats: capacity, expireAfter, feeSats: 500, localAddress: A.p.address, remoteAddress: B.p.address }, opts));
}

describe('@fabric/core/types/channel hardening: HTLC timelocks', function () {
  it('requires expireAfter − tip ≥ toSelfDelay + closeMarginBlocks + htlcSafetyBlocks on offer and on receive', function () {
    let tipB = 150;
    const { A, B, clock } = opened({ B: { tipHeight: () => tipB } });
    assert.strictEqual(Channel.minHtlcExpiryDelta(A), 144 + 144 + SAFETY);
    assert.strictEqual(Channel.minHtlcExpiryDelta(A.funding), 300, 'funding record alone uses the default policy');
    assert.deepStrictEqual(A.htlcExpiryBounds(), { min: clock.tip + 300, max: 5000 - 144 - 144 });
    assert.strictEqual(A.htlcExpiryBounds(null), null);
    // expire = tip + toSelfDelay: the receiver's CSV-delayed claim would mature exactly at expiry.
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 144 }), /expires too soon/);
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 299 }), /expires too soon/);
    // A peer whose view (or code) lets a short HTLC through is refused by the receiver.
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 300 });
    assert.throws(() => B.receive(offer), /receive: HTLC expires too soon/);
    assert.strictEqual(B.number, 0);
    tipB = clock.tip;
    sync(A, B, offer);
  });

  it('a sender withholding its countersignature cannot race a fulfilled HTLC', function () {
    const { A, B, clock } = opened();
    const pre = rnd();
    const E = clock.tip + 300;
    sync(A, B, A.offerHtlc({ amountSats: 2000, paymentHashHex: hashOf(pre), expireAfter: E }));
    const id = B.state.htlcs[0].id;

    // Too close to expiry the receiver keeps the preimage and claims on chain instead.
    clock.tip = E - (144 + SAFETY);
    assert.strictEqual(B.canFulfil(B.state.htlcs[0]), false);
    assert.throws(() => B.fulfillHtlc(id, pre), /expires too soon to settle off-chain/);
    assert.strictEqual(B.preimageFor(hashOf(pre)), pre, 'preimage kept for the on-chain claim');
    const late = B.tick(clock.tip);
    assert.strictEqual(late.bodies.length, 0);
    assert.deepStrictEqual(late.actions.map((x) => x.type), ['forceClose', 'claimHtlc']);
    assert.strictEqual(late.actions[0].reason, 'htlc-claim');
    assert.strictEqual(late.actions[1].preimageHex, pre);

    // With margin it reveals off-chain; the sender withholds its countersignature.
    clock.tip = E - (144 + SAFETY) - 1;
    assert.strictEqual(B.canFulfil(B.state.htlcs[0]), true);
    const fulfil = B.fulfillHtlc(id, pre);
    assert.strictEqual(fulfil.type, 'ChannelHtlcFulfill');
    assert.strictEqual(B.busy, true);
    assert.strictEqual(B.tick(clock.tip).actions.length, 0, 'still waiting on the sender');
    // B can always broadcast the last state A signed (the HTLC still pending)…
    const fin = B.finalize();
    assert.strictEqual(fin.number, 1);
    const out = fin.commitment.outputs.find((o) => o.kind === 'htlc');
    assert.ok(out && out.id === id);
    // …where B's claim waits toSelfDelay and A's timeout waits toSelfDelay + the claim window (plus CLTV).
    const claim = Channel.prepareHtlcClaim(fin.commitment, { htlcId: id, commitmentTxHex: fin.txHex, preimageHex: pre, destinationAddress: B.localAddress, feeSats: 300, network: 'regtest' });
    const timeout = Channel.prepareHtlcTimeout(fin.commitment, { htlcId: id, commitmentTxHex: fin.txHex, destinationAddress: A.localAddress, feeSats: 300, network: 'regtest' });
    assert.strictEqual(claim.delayed, true);
    assert.strictEqual(out._htlc.claimCsv, 144);
    assert.strictEqual(timeout.csv, 144 + CLAIM_WINDOW);
    const claimTx = bitcoin.Psbt.fromBase64(claim.psbtBase64, { network: NET });
    const timeoutTx = bitcoin.Psbt.fromBase64(timeout.psbtBase64, { network: NET });
    assert.strictEqual(claimTx.txInputs[0].sequence, 144);
    assert.strictEqual(timeoutTx.txInputs[0].sequence, 144 + CLAIM_WINDOW);
    assert.strictEqual(timeoutTx.locktime, E);
    assert.ok(timeout.csv - out._htlc.claimCsv >= CLAIM_WINDOW, 'receiver has an exclusive claim window');
    // On A's own commitment B claims immediately; A's timeout is delayed.
    const finA = A.finalize();
    const rowA = finA.commitment.outputs.find((o) => o.kind === 'htlc');
    assert.strictEqual(Channel.prepareHtlcClaim(finA.commitment, { htlcId: rowA.id, commitmentTxHex: finA.txHex, preimageHex: pre, destinationAddress: B.localAddress, feeSats: 300, network: 'regtest' }).delayed, false);
    assert.strictEqual(Channel.prepareHtlcTimeout(finA.commitment, { htlcId: rowA.id, commitmentTxHex: finA.txHex, destinationAddress: A.localAddress, feeSats: 300, network: 'regtest' }).csv, 144);
    // Approaching the deadline the watchdog claims on chain.
    clock.tip = E - (144 + SAFETY);
    const r = B.tick(clock.tip);
    assert.deepStrictEqual(r.actions.map((x) => x.type), ['forceClose', 'claimHtlc']);
  });

  it('enforces a forwarding CLTV delta that covers the downstream claim window', function () {
    const a = party(); const b = party();
    const f = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter: 5000, toSelfDelay: 200 });
    assert.strictEqual(Channel.minForwardCltvDelta(f), 200 + CLAIM_WINDOW + SAFETY);
  });
});

describe('@fabric/core/types/channel hardening: commitment signatures', function () {
  it('accepts only a 64-byte SIGHASH_DEFAULT signature by the remote key on our leaf (65-byte SIGHASH_ALL refused)', function () {
    const { A, B, a, b, clock } = opened();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    // B's commitment #1 exactly as B derives it.
    const probe = Channel.Session.import(JSON.parse(JSON.stringify(B.export())), b.priv, { tipHeight: () => clock.tip });
    probe.receive(offer);
    const target = probe.commitment.psbtBase64;

    const allPsbt = bitcoin.Psbt.fromBase64(target, { network: NET });
    allPsbt.updateInput(0, { sighashType: bitcoin.Transaction.SIGHASH_ALL });
    allPsbt.signInput(0, signerFromPriv32(a.priv), [bitcoin.Transaction.SIGHASH_ALL]);
    const sig65 = Buffer.from(allPsbt.data.inputs[0].tapScriptSig[0].signature).toString('hex');
    assert.strictEqual(sig65.length, 130);
    assert.match(Channel.verifyCommitmentSignature(target, allPsbt.toBase64(), a.pub, 'regtest').reason, /64 bytes/);
    assert.match(Channel.verifyCommitmentSignature(target, sig65, a.pub, 'regtest').reason, /64 bytes/);
    assert.throws(() => Channel.finalizeCommitment(allPsbt.toBase64(), null, 'regtest'), /only 64-byte/);
    assert.throws(() => B.receive(resign(Object.assign({}, offer, { signatureHex: sig65, psbtBase64: undefined }), a.priv)), /64 bytes/);
    assert.throws(() => B.receive(resign(Object.assign({}, offer, { signatureHex: undefined, psbtBase64: allPsbt.toBase64() }), a.priv)), /64 bytes/);

    // Right length, wrong key or wrong transaction.
    const byB = Channel.signCommitment(target, b.priv, 'regtest');
    assert.match(Channel.verifyCommitmentSignature(target, byB, a.pub, 'regtest').reason, /no signature from the counterparty key/);
    assert.match(Channel.verifyCommitmentSignature(B.commitment.psbtBase64, offer.signatureHex, a.pub, 'regtest').reason, /invalid tapscript signature/);
    assert.strictEqual(Channel.verifyCommitmentSignature(target, offer.signatureHex, a.pub, 'regtest').ok, true);

    // Honest round: only the raw 64-byte signature is stored; finalize rebuilds the PSBT locally.
    sync(A, B, offer);
    assert.match(B.state.remoteSig, /^[0-9a-f]{128}$/);
    assert.match(A.state.remoteSig, /^[0-9a-f]{128}$/);
    const tx = bitcoin.Transaction.fromHex(B.finalize().txHex);
    assert.strictEqual(tx.ins[0].witness[0].length, 64);
    assert.strictEqual(tx.ins[0].witness[1].length, 64);
  });
});

describe('@fabric/core/types/channel hardening: last countersigned state', function () {
  it('finalize uses the last countersigned state mid-round and survives export/import', function () {
    const { A, B, clock } = opened();
    const before = A.finalize();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    assert.strictEqual(A.fullySigned, false);
    assert.strictEqual(A.lastSignedCommitment.number, 0);
    const mid = A.finalize();
    assert.strictEqual(mid.number, 0);
    assert.strictEqual(mid.txid, before.txid);

    const A2 = Channel.Session.import(JSON.parse(JSON.stringify(A.export())), A.localPrivateKey, { tipHeight: () => clock.tip });
    assert.strictEqual(A2.lastSignedCommitment.number, 0);
    assert.strictEqual(A2.finalize().txid, before.txid);
    assert.strictEqual(A2.resolvable, true);
    // The counterparty already holds state 1 signed.
    const reply = B.receive(offer);
    assert.strictEqual(B.finalize().number, 1);
    B.receive(A2.receive(reply));
    assert.strictEqual(A2.lastSignedCommitment.number, 1);
    assert.strictEqual(A2.finalize().number, 1);
    assert.strictEqual(A2.busy, false);
  });

  it('converts a legacy snapshot that stored the counterparty PSBT', function () {
    const { A } = opened();
    const snap = JSON.parse(JSON.stringify(A.export()));
    const psbt = Channel.withCommitmentSignature(A.commitment.psbtBase64, snap.state.remoteSig, A.funding.remotePubkey, 'regtest');
    snap.state.remoteSig = psbt;
    delete snap.state.lastSigned;
    const A2 = Channel.Session.import(snap, A.localPrivateKey, { tipHeight: () => 100 });
    assert.match(A2.state.remoteSig, /^[0-9a-f]{128}$/);
    assert.strictEqual(A2.lastSignedCommitment.number, 0);
    assert.strictEqual(A2.finalize().txid, A.finalize().txid);
  });
});

describe('@fabric/core/types/channel hardening: watchdog', function () {
  it('asks for a force close before the channel expiry window', function () {
    const { A } = opened();
    const closeBy = 5000 - 144 - 144;
    assert.strictEqual(A.tick(closeBy - 1).actions.length, 0);
    const r = A.tick(closeBy);
    assert.deepStrictEqual(r.actions, [{ type: 'forceClose', channelId: A.channelId, reason: 'channel-expiry', deadline: 5000, tip: closeBy }]);
  });

  it('still forces a close before expiry while a cooperative close is unconfirmed', function () {
    const { A } = opened();
    A.close();
    assert.strictEqual(A.state.status, 'closing');
    const closeBy = 5000 - 144 - 144;
    assert.strictEqual(A.tick(closeBy - 1).actions.length, 0);
    assert.strictEqual(A.tick(closeBy).actions[0].reason, 'channel-expiry');
  });

  it('reaches closed once resolved, and then asks for nothing', function () {
    const { A } = opened();
    assert.throws(() => A.resolve(), /funding spend not observed/);
    const fin = A.finalize();
    assert.strictEqual(A.observe(fin.txHex).kind, 'local-latest');
    assert.strictEqual(A.resolve({ txid: 'ab'.repeat(32) }), 'closed');
    assert.strictEqual(A.state.status, 'closed');
    assert.deepStrictEqual(A.tick(5000).actions, []);
  });

  it('records the funder refund leaf spending the funding output', function () {
    const { A } = opened();
    const funded = bitcoin.Transaction.fromHex(A.fundedTxHex);
    const vout = A.funding.fundingVout != null
      ? Number(A.funding.fundingVout)
      : funded.outs.findIndex((o) => o.value === A.funding.capacitySats || o.value === BigInt(A.funding.capacitySats || 0));
    const refundLeaf = A.funding.leaves.find((l) => l.id === 'refund');
    const tx = new bitcoin.Transaction();
    tx.addInput(Buffer.from(funded.getId(), 'hex').reverse(), vout >= 0 ? vout : 0);
    tx.setWitness(0, [Buffer.alloc(64, 1), Buffer.from(refundLeaf.tapscriptHex, 'hex'), Buffer.alloc(33, 0xc0)]);
    tx.addOutput(Buffer.from('0014' + '00'.repeat(20), 'hex'), typeof funded.outs[0].value === 'bigint' ? 1000n : 1000);
    // Unconfirmed: classified, but not recorded (it may still be dropped).
    assert.strictEqual(A.observe(tx.toHex()).kind, 'funder-refund');
    assert.strictEqual(A.state.onChain, null);
    assert.strictEqual(A.observe(tx.toHex(), { confirmations: 1 }).kind, 'funder-refund');
    assert.strictEqual(A.state.onChain.kind, 'funder-refund');
    assert.deepStrictEqual(A.tick(5000).actions, [], 'no force close once the funding output is gone');
  });

  function fundingSpend (A, opts = {}) {
    const funded = bitcoin.Transaction.fromHex(A.fundedTxHex);
    const vout = A.funding.fundingVout != null ? Number(A.funding.fundingVout) : 0;
    const tx = new bitcoin.Transaction();
    if (opts.otherFirst) {
      // The same funding transaction's other output, spent first by a key path.
      tx.addInput(Buffer.from(funded.getId(), 'hex').reverse(), vout === 0 ? 1 : 0);
      tx.setWitness(0, [Buffer.alloc(64, 2)]);
    }
    const at = tx.addInput(Buffer.from(funded.getId(), 'hex').reverse(), vout);
    tx.setWitness(at, opts.witness || [Buffer.alloc(64, 1)]);
    tx.addOutput(Buffer.from('0014' + '00'.repeat(20), 'hex'), typeof funded.outs[0].value === 'bigint' ? 1000n : 1000);
    return tx;
  }

  it('ChannelBook#onBlock records a mined funding spend, and not one from the mempool', function () {
    const { A } = opened();
    const book = new ChannelBook({ localPrivateKey: crypto.randomBytes(32), network: 'regtest' });
    book._rows = () => [A];
    const tx = fundingSpend(A);
    book.onBlock({ height: 300, txHexes: [tx.toHex()] });
    assert.strictEqual(A.state.onChain, null, 'no depth given');
    book.onBlock({ height: 300, txHexes: [tx.toHex()], txids: ['ab'.repeat(32)] });
    assert.strictEqual(A.state.onChain, null, 'not in the block');
    book.onBlock({ height: 301, txHexes: [tx.toHex()], txids: [tx.getId()] });
    assert.strictEqual(A.state.onChain.kind, 'unknown');
    const other = opened().A;
    book._rows = () => [other];
    book.onBlock({ height: 301, txHexes: [fundingSpend(other).toHex()], confirmations: 1 });
    assert.strictEqual(other.state.onChain.kind, 'unknown');
  });

  it('keeps the expiry force close when an unknown funding spend leaves the mempool', function () {
    const { A } = opened();
    const closeBy = 5000 - 144 - 144;
    const tx = fundingSpend(A);
    assert.strictEqual(A.observe(tx.toHex()).kind, 'unknown-funding-spend');
    assert.strictEqual(A.state.onChain, null);
    // Evicted: the funding output is still unspent, so the watchdog still acts.
    assert.strictEqual(A.tick(closeBy).actions[0].reason, 'channel-expiry');
    assert.strictEqual(A.observe(tx.toHex(), { confirmations: 2 }).kind, 'unknown-funding-spend');
    assert.strictEqual(A.state.onChain.kind, 'unknown');
    assert.deepStrictEqual(A.tick(closeBy).actions, []);
  });

  it('reads the channel input when another output of the funding transaction is spent first', function () {
    const { A } = opened();
    const refundLeaf = A.funding.leaves.find((l) => l.id === 'refund');
    const tx = fundingSpend(A, {
      otherFirst: true,
      witness: [Buffer.alloc(64, 1), Buffer.from(refundLeaf.tapscriptHex, 'hex'), Buffer.alloc(33, 0xc0)]
    });
    assert.strictEqual(A.observe(tx.toHex(), { confirmations: 1 }).kind, 'funder-refund');
  });

  it('stays resolved when the funding spend is observed again', function () {
    const { A } = opened();
    const fin = A.finalize();
    A.observe(fin.txHex);
    A.resolve({ txid: 'ab'.repeat(32) });
    const record = Object.assign({}, A.state.onChain);
    assert.strictEqual(A.observe(fin.txHex).kind, 'local-latest');
    assert.strictEqual(A.state.status, 'closed');
    assert.deepStrictEqual(A.state.onChain, record);
    assert.deepStrictEqual(A.tick(5000).actions, []);
    assert.throws(() => A.close(), /already resolved/);
  });

  it('never auto-fails an HTLC whose preimage is known; times out on chain when the peer will not settle', function () {
    const { A, B, clock } = opened();
    const pre = rnd();
    const E = clock.tip + 400;
    sync(A, B, A.offerHtlc({ amountSats: 3000, paymentHashHex: hashOf(pre), expireAfter: E }));
    assert.strictEqual(B.learnPreimage(hashOf(pre), pre), true);
    assert.strictEqual(B.learnPreimage(hashOf(rnd()), pre), false);
    clock.tip = E;
    const atB = B.tick(E);
    assert.strictEqual(atB.bodies.length, 0, 'no fail with the preimage in hand');
    assert.deepStrictEqual(atB.actions.map((x) => x.type), ['forceClose', 'claimHtlc']);
    // The sender tries to fail its expired HTLC; the receiver refuses (it will claim instead).
    const atA = A.tick(E);
    assert.strictEqual(atA.timeouts.length, 1);
    assert.strictEqual(atA.bodies[0].type, 'ChannelHtlcFail');
    assert.throws(() => B.receiveSettlement(atA.bodies[0]), /preimage we hold/);
    // A is stuck mid-round; after the safety margin it goes on chain.
    assert.strictEqual(A.tick(E + SAFETY - 1).actions.length, 0);
    const late = A.tick(E + SAFETY);
    assert.deepStrictEqual(late.actions.map((x) => x.type), ['forceClose', 'timeoutHtlc']);
    assert.strictEqual(late.actions[0].reason, 'htlc-timeout');
    assert.strictEqual(late.actions[1].htlcId, A.lastSignedCommitment.htlcs[0].id);
  });

  it('ChannelBook.tick returns actions and emits each new one once', function () {
    let tip = 10;
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const { session } = bookOpen(A, B);
    pump();
    const seen = [];
    A.book.on('channelAction', (x) => seen.push(x));
    assert.deepStrictEqual(A.book.tick().actions, []);
    tip = 5000 - 144 - 144;
    const first = A.book.tick();
    assert.strictEqual(first.actions.length, 1);
    assert.strictEqual(first.actions[0].reason, 'channel-expiry');
    assert.strictEqual(first.actions[0].channelId, session.channelId);
    assert.strictEqual(A.book.tick().actions.length, 1, 'still returned');
    assert.strictEqual(seen.length, 1, 'emitted once');
    const block = A.book.onBlock({ height: tip });
    assert.deepStrictEqual(Object.keys(block).sort(), ['actions', 'observations', 'published']);
    assert.strictEqual(seen.length, 1);
  });
});

describe('@fabric/core/types/channel hardening: inbound ChannelOpen trust', function () {
  it('refuses delays outside [minToSelfDelay, maxToSelfDelay], short-lived channels, unknown tips, malleable funding, and wrong capacity', function () {
    const refuse = (opts, re) => {
      const { A, B } = pair(opts);
      assert.throws(() => B.receive(A.open()), re);
      assert.strictEqual(B.state.lastSigned, null);
    };
    refuse({ toSelfDelay: 6 }, /toSelfDelay 6 outside \[144, 2016\]/);
    refuse({ toSelfDelay: 3000 }, /toSelfDelay 3000 outside/);
    refuse({ expireAfter: 600 }, /channel expires within 1008 blocks/);
    refuse({ B: { tipHeight: () => null } }, /chain tip unknown/);
    // P2PKH-style scriptSig: a third party could malleate the funding txid.
    const p2pkhSig = bitcoin.script.compile([Buffer.alloc(72, 1), Buffer.from(party().pub, 'hex')]);
    refuse({ scriptSig: p2pkhSig }, /not segwit \(txid malleable\)/);
    // B agreed to 100000 sats; the funder funded (and signs balances for) only 90000.
    refuse({ capacity: 90000, capacityB: 100000 }, /capacitySats 100000 is not the funding output value 90000/);
  });

  it('needs a confirmations source; refuses HTLCs and fulfils before the funding confirms', function () {
    let confs = 0;
    const { A, B, clock } = pair({ A: { confirmations: () => 6 }, B: { confirmations: () => confs } });
    sync(A, B, A.open());
    assert.strictEqual(A.status, 'open');
    assert.strictEqual(B.status, 'pending');
    assert.strictEqual(B.state.fundingConfirmed, false);
    const pre = rnd();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(pre), expireAfter: clock.tip + 400 });
    assert.throws(() => B.receive(offer), /channel pending/);
    confs = 1;
    B.tick(clock.tip);
    assert.strictEqual(B.status, 'open');
    sync(A, B, offer);
    // Trust is never implied: without a confirmations source the non-funder is unconfirmed.
    const bare = pair({ B: { fundingConfirmed: undefined } });
    assert.strictEqual(bare.B.state.fundingConfirmed, false);
    assert.strictEqual(bare.A.state.fundingConfirmed, true, 'the funder trusts its own funding');
    // A received HTLC is never revealed off-chain while the funding is unconfirmed.
    B.state.fundingConfirmed = false;
    assert.throws(() => B.fulfillHtlc(B.state.htlcs[0].id, pre), /funding not confirmed/);
    assert.strictEqual(B.preimageFor(hashOf(pre)), pre);
  });

  it('a book without a confirmations source refuses inbound opens', function () {
    const { out } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const lax = new ChannelBook({ localPrivateKey: B.p.priv, network: 'regtest', tipHeight: () => 10 });
    const { body } = bookOpen(A, B);
    assert.throws(() => lax.ingest(body), /needs a confirmations source/);
    assert.strictEqual(lax.size, 0);
  });
});

describe('@fabric/core/types/channel hardening: seller-fulfils preimage lookup', function () {
  it('passes the HTLC to preimageFor(hash, htlc) so the host can refuse an underpaid HTLC', function () {
    let tip = 10;
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const preimages = new Map();
    const calls = [];
    B.book._preimageFor = (hash, htlc) => {
      calls.push({ hash, htlc });
      return htlc && htlc.amountSats >= 2000 ? preimages.get(hash) || null : null;
    };
    const committed = [];
    B.book.on('htlcCommitted', (e) => committed.push(e));
    const { session } = bookOpen(A, B);
    pump();
    const cheap = rnd(); preimages.set(hashOf(cheap), cheap);
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(cheap), expireAfter: tip + 1000 }), session);
    pump();
    assert.strictEqual(committed.length, 1);
    assert.strictEqual(session.state.htlcs.length, 1, 'underpaid HTLC not fulfilled');
    assert.strictEqual(session.preimageFor(hashOf(cheap)), null);
    assert.ok(calls.some((c) => c.htlc && c.htlc.amountSats === 1000 && c.htlc.paymentHashHex === hashOf(cheap)));
    assert.strictEqual(B.book.preimageFor(hashOf(cheap), { amountSats: 1000 }), null, 'host is authoritative for an HTLC');

    const paid = rnd(); preimages.set(hashOf(paid), paid);
    A.book.publish(session.offerHtlc({ amountSats: 2000, paymentHashHex: hashOf(paid), expireAfter: tip + 1000 }), session);
    pump();
    assert.strictEqual(session.preimageFor(hashOf(paid)), paid);
    assert.strictEqual(session.state.htlcs.length, 1);
  });

  it('does not reveal off-chain without margin; hands the preimage to the watchdog instead', function () {
    let tip = 10;
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const pre = rnd();
    let release = false;
    B.book._preimageFor = (hash) => (release ? pre : null);
    const { session } = bookOpen(A, B);
    pump();
    const E = tip + 300;
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex: hashOf(pre), expireAfter: E }), session);
    pump();
    release = true;
    tip = E - 144 - SAFETY;
    const r = B.book.tick();
    pump();
    assert.strictEqual(session.state.htlcs.length, 1, 'no off-chain reveal');
    assert.strictEqual(session.preimageFor(hashOf(pre)), null);
    assert.deepStrictEqual(r.actions.map((x) => x.type), ['forceClose', 'claimHtlc']);
    assert.strictEqual(r.actions[1].preimageHex, pre);
  });
});

describe('@fabric/core/types/channel hardening: concurrent updates + reconnect', function () {
  it('simultaneous proposals converge: the funder wins, the other side rolls back and re-proposes', function () {
    const ctx = opened();
    const { A, B, clock } = ctx;
    payB(ctx, 5000);
    const pA = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    const pB = B.offerHtlc({ amountSats: 1500, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    assert.strictEqual(pA.number, pB.number);
    assert.strictEqual(A.receive(pB), null, 'funder ignores the colliding proposal');
    const reply = B.receive(pA);
    assert.strictEqual(B.state.rolledBack.length, 1);
    const revoke = A.receive(reply);
    assert.strictEqual(B.receive(revoke), null);
    assert.strictEqual(A.receive(pB), null, 'late abandoned proposal is ignored');
    const again = B.repropose();
    assert.ok(again && again.number === pA.number + 1);
    sync(B, A, again);
    assert.strictEqual(A.number, B.number);
    assert.strictEqual(A.state.htlcs.length, 2);
    assert.strictEqual(B.state.htlcs.length, 2);
    assert.deepStrictEqual(A.balances, { localSats: B.balances.remoteSats, remoteSats: B.balances.localSats });
    assert.strictEqual(A.finalize().txid, A.commitment.txid);
  });

  it('a settlement colliding with a funder proposal is replayed after the round', function () {
    const ctx = opened();
    const { A, B, clock } = ctx;
    const pre = rnd();
    sync(A, B, A.offerHtlc({ amountSats: 2000, paymentHashHex: hashOf(pre), expireAfter: clock.tip + 400 }));
    const fulfil = B.fulfillHtlc(B.state.htlcs[0].id, pre);
    const pA = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    assert.strictEqual(A.receiveSettlement(fulfil), null);
    assert.strictEqual(A.preimageFor(hashOf(pre)), pre, 'funder learns the preimage from the losing proposal');
    sync(A, B, pA);
    assert.strictEqual(B.state.settled.length, 0, 'rolled-back settlement is not recorded');
    sync(B, A, B.repropose());
    assert.strictEqual(B.balances.localSats, 2000);
    assert.strictEqual(A.state.htlcs.length, 1);
  });

  it('books converge on simultaneous proposals without host intervention', function () {
    let tip = 10;
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const pre = rnd();
    B.book._preimageFor = (h) => (h === hashOf(pre) ? pre : null);
    const { session } = bookOpen(A, B);
    pump();
    A.book.publish(session.offerHtlc({ amountSats: 5000, paymentHashHex: hashOf(pre), expireAfter: tip + 1000 }), session);
    pump();
    const sB = B.book.get(session.channelId);
    assert.strictEqual(sB.balances.localSats, 5000);
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: tip + 1000 }), session);
    B.book.publish(sB.offerHtlc({ amountSats: 1500, paymentHashHex: rnd(), expireAfter: tip + 1000 }), sB);
    pump();
    assert.strictEqual(session.busy, false);
    assert.strictEqual(sB.busy, false);
    assert.strictEqual(session.number, sB.number);
    assert.strictEqual(session.state.htlcs.length, 2);
    assert.strictEqual(sB.state.htlcs.length, 2);
  });

  it('reestablish recovers a dropped reply, a dropped revoke, and duplicate deliveries', function () {
    const { A, B, clock } = opened();
    // Dropped reply.
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    B.receive(offer);
    const answer = B.ingest(A.reestablish());
    assert.ok(Array.isArray(answer));
    assert.ok(answer.some((x) => x.type === 'ChannelCommitment' && x.number === 1 && x.revoke));
    let revoke = null;
    for (const body of answer) { const r = A.ingest(body); if (r) revoke = r; }
    assert.strictEqual(revoke.type, 'ChannelRevoke');
    assert.strictEqual(B.receive(revoke), null);
    assert.strictEqual(A.busy || B.busy, false);
    // Duplicates are harmless.
    assert.strictEqual(B.receive(offer), null);
    assert.strictEqual(B.receive(revoke), null);
    assert.strictEqual(A.number, 1);
    // Dropped revoke.
    const offer2 = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    A.receive(B.receive(offer2));
    assert.strictEqual(B.busy, true);
    const resent = A.handleReestablish(B.reestablish());
    assert.deepStrictEqual(resent.map((x) => [x.type, x.number]), [['ChannelRevoke', 1]]);
    for (const body of resent) B.ingest(body);
    assert.strictEqual(B.busy, false);
    assert.strictEqual(B.number, 2);
  });

  it('book.reestablish resends a ChannelOpen the peer never answered', function () {
    const { out, deliver, pump } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const { session } = bookOpen(A, B);
    deliver(A, { drop: true });
    assert.strictEqual(B.book.size, 0);
    const sent = A.book.reestablish();
    assert.strictEqual(sent[0].type, 'ChannelOpen');
    pump();
    assert.strictEqual(session.status, 'open');
    assert.strictEqual(B.book.get(session.channelId).status, 'open');
    // Once open, reestablish is a ChannelReestablish answered with nothing new.
    assert.strictEqual(A.book.reestablish()[0].type, 'ChannelReestablish');
    pump();
    assert.strictEqual(session.busy, false);
  });
});

describe('@fabric/core/types/channel hardening: fees', function () {
  it('only the funder changes the fee, within its reserve', function () {
    const ctx = opened();
    const { A, B, b, clock } = ctx;
    payB(ctx, 5000);
    assert.throws(() => B.updateFee(700), /only the funder/);
    assert.throws(() => B.updateFeerate(2), /only the funder/);
    // A non-funder proposal that changes the fee is refused.
    const offer = B.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    const forged = resign(Object.assign({}, offer, { feeSats: offer.feeSats + 100, localSats: offer.localSats - 100 }), b.priv);
    assert.throws(() => A.receive(forged), /only the funder may change the commitment fee/);
    sync(B, A, offer);

    // Funder spends almost everything; a fee bump can't eat into the reserve.
    const big = opened({ capacity: 20000 });
    payB(big, 17000);
    const left = big.A.balances.localSats;
    assert.ok(left < 3000);
    assert.throws(() => big.A.updateFee(500 + left), /channelReserveSats|cannot cover/);
  });

  it('feerate mode: fee = feerate × vsize including HTLC outputs, paid by the funder', function () {
    const fee0 = Channel.commitmentFeeSats(2, 0);
    assert.strictEqual(fee0, 2 * Channel.estimateCommitmentVsize(0));
    assert.ok(Channel.estimateCommitmentVsize(1) > Channel.estimateCommitmentVsize(0));
    const { A, B, a, open, clock } = opened({ fee: fee0, A: { feerate: 2 } });
    assert.strictEqual(B.feerate, 2);
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    const fee1 = Channel.commitmentFeeSats(2, 1);
    assert.strictEqual(offer.feeSats, fee1);
    assert.strictEqual(A.balances.localSats, open - 1000 - (fee1 - fee0));
    const forged = resign(Object.assign({}, offer, { feeSats: fee0, localSats: offer.localSats + (fee1 - fee0) }), a.priv);
    assert.throws(() => B.receive(forged), /does not follow 2 sat\/vB/);
    sync(A, B, offer);
    assert.strictEqual(B.feeSats, fee1);
    assert.throws(() => A.updateFeerate(0), /feerate must be/);
    sync(A, B, A.updateFeerate(3));
    assert.strictEqual(B.feeSats, Channel.commitmentFeeSats(3, 1));
  });

  it('fixed fee: refuses HTLCs that would push the fee below the minimum feerate', function () {
    const { A, B, clock } = opened({ fee: 500 });
    for (let i = 0; i < 4; i++) sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 }));
    assert.ok(Channel.commitmentFeeSats(1, 5) > 500);
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 }), /below 1 sat\/vB/);
    assert.throws(() => A.updateFee(Channel.commitmentFeeSats(1, 4) - 1), /below 1 sat\/vB|within/);
    sync(A, B, A.updateFee(600));
    sync(A, B, A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 }));
    assert.strictEqual(B.state.htlcs.length, 5);
  });
});

describe('@fabric/core/types/channel hardening: channel ids', function () {
  it('binds the id to the funding outpoint; refuses ambiguous outputs and overwrites', function () {
    const a = party(); const b = party();
    const f = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter: 5000, capacitySats: 20000 });
    const make = (fundedTxHex, funding = f) => new Channel.Session({ funding, fundedTxHex, localPrivateKey: a.priv, localSats: 20000 - 500 - ANCHORS, remoteSats: 0, localAddress: a.address, remoteAddress: b.address, tipHeight: () => 100 });
    const s1 = make(fundingTx(f.address, 20000));
    const s2 = make(fundingTx(f.address, 20000));
    assert.notStrictEqual(s1.channelId, s2.channelId, 'two fundings of one address');
    assert.strictEqual(s1.funding.fundingVout, 0);
    assert.match(s1.funding.fundingTxid, /^[0-9a-f]{64}$/);
    const twice = fundingTx(f.address, 0, { outputs: [20000, 20000] });
    assert.throws(() => make(twice), /more than once/);
    const txid = bitcoin.Transaction.fromHex(twice).getId();
    const v1 = make(twice, Channel.buildFunding(Object.assign({}, f, { funder: 'local', fundingTxid: txid, fundingVout: 1 })));
    const v0 = make(twice, Channel.buildFunding(Object.assign({}, f, { funder: 'local', fundingTxid: txid, fundingVout: 0 })));
    assert.notStrictEqual(v0.channelId, v1.channelId);
    const other = fundingTx(f.address, 0, { outputs: [] });
    const tx = bitcoin.Transaction.fromHex(other);
    tx.addOutput(bitcoin.address.toOutputScript(a.address, NET), 1000n);
    tx.addOutput(bitcoin.address.toOutputScript(f.address, NET), 20000n);
    assert.throws(() => make(tx.toHex(), Channel.buildFunding(Object.assign({}, f, { funder: 'local', fundingTxid: tx.getId(), fundingVout: 0 }))), /does not pay the channel address/);

    const book = new ChannelBook({ localPrivateKey: a.priv, network: 'regtest' });
    book.add(s1);
    book.add(s1);
    assert.throws(() => book.add(Channel.Session.import(s1.export(), a.priv)), /already registered/);
    assert.strictEqual(book.get(s1.channelId), s1);
  });

  it('is a Book whose sessions are rows, refusing new channels when full instead of evicting', function () {
    const Book = require('../types/book');
    const { out } = books(3, { maxEntries: 1, tipHeight: () => 10 });
    const [A, B, C] = out;
    assert.ok(A.book instanceof Book);
    assert.ok(A.book instanceof require('../types/actor'));
    assert.deepStrictEqual(A.book.state, { type: 'ChannelBook' });
    const { session } = bookOpen(A, B);
    assert.strictEqual(A.book.size, 1);
    assert.ok(A.book.has(session.channelId));
    assert.strictEqual(A.book.get(session.channelId), session);
    assert.strictEqual(A.book.get('ff'.repeat(32)), null);
    assert.throws(() => bookOpen(A, C), /ChannelBook: full \(1 channels\)/);
    assert.strictEqual(A.book.get(session.channelId), session, 'the open channel is kept');
    assert.strictEqual(new ChannelBook({ localPrivateKey: A.p.priv, network: 'regtest' }).capacity, Infinity);
  });

  it('times the chain tip with the book clock', function () {
    let now = 1000;
    const book = new ChannelBook({ localPrivateKey: crypto.randomBytes(32), network: 'regtest', staleTipMs: 500, now: () => now });
    book.setTip(42);
    assert.strictEqual(book.tipHeight(), 42);
    now += 501;
    assert.strictEqual(book.tipHeight(), null);
    assert.strictEqual(book.settings.localPrivateKey, undefined, 'the key stays off the Book settings');
  });

  it('ignores a ChannelOpen whose declared id is not the derived one', function () {
    const { out } = books(2, { tipHeight: () => 10 });
    const [A, B] = out;
    const { body } = bookOpen(A, B);
    const forged = resign(Object.assign({}, body, { channelId: 'ff'.repeat(32) }), A.p.priv);
    assert.strictEqual(B.book.ingest(forged), null);
    assert.strictEqual(B.book.size, 0);
  });
});

describe('@fabric/core/types/channel hardening: forwarding', function () {
  it('forwards only irrevocably committed HTLCs with a safe CLTV delta and retries upstream settlement', function () {
    const tip = 10;
    const { out, deliver, pump } = books(3, { tipHeight: () => tip, forwardPolicy: { feeSats: 10, cltvDelta: 10 } });
    const [A, B, C] = out;
    const ab = bookOpen(A, B);
    const bc = bookOpen(B, C);
    pump();
    const pre = rnd();
    const upExpire = tip + 1000;
    A.book.publish(ab.session.offerHtlc({ amountSats: 1010, paymentHashHex: hashOf(pre), expireAfter: upExpire }), ab.session);
    deliver(A);
    const upstream = B.book.get(ab.session.channelId);
    assert.strictEqual(upstream.busy, true);
    assert.throws(() => B.book.forward(upstream, upstream.state.htlcs[0].id, bc.session), /not irrevocably committed/);
    pump();
    B.book.forward(upstream, upstream.state.htlcs[0].id, bc.session);
    pump();
    const atC = C.book.get(bc.session.channelId);
    assert.strictEqual(atC.state.htlcs[0].expireAfter.height, upExpire - Channel.minForwardCltvDelta(bc.session), 'policy delta raised to the safe minimum');

    // Upstream busy when the downstream preimage arrives: settlement is queued, then retried.
    A.book.publish(ab.session.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: upExpire }), ab.session);
    deliver(A);
    assert.strictEqual(upstream.busy, true);
    C.book.publish(atC.fulfillHtlc(atC.state.htlcs[0].id, pre), atC);
    deliver(C);
    assert.strictEqual(B.book.pendingPropagation.length, 1);
    assert.strictEqual(B.book.export().pendingPropagation.length, 1, 'persisted');
    pump();
    assert.strictEqual(B.book.pendingPropagation.length, 0);
    assert.strictEqual(ab.session.preimageFor(hashOf(pre)), pre);
    assert.strictEqual(upstream.balances.localSats, 1010);
  });
});

describe('@fabric/core/types/channel hardening: persistence', function () {
  it('persists before publishing; a failing persist cancels the publish', async function () {
    const log = [];
    const a = party(); const b = party();
    const book = new ChannelBook({ localPrivateKey: a.priv, network: 'regtest', tipHeight: () => 10, persist: (s, body) => log.push(['persist', body.type]), publish: (body) => log.push(['publish', body.type]) });
    const funding = Channel.buildFunding({ network: 'regtest', localPubkey: a.pub, remotePubkey: b.pub, expireAfter: 5000 });
    book.open({ remotePubkey: b.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: a.address, remoteAddress: b.address });
    assert.deepStrictEqual(log, [['persist', 'ChannelOpen'], ['publish', 'ChannelOpen']]);

    const sent = [];
    let resolve;
    const slow = new ChannelBook({ localPrivateKey: a.priv, network: 'regtest', tipHeight: () => 10, persist: () => new Promise((r) => { resolve = r; }), publish: (body) => sent.push(body) });
    slow.open({ remotePubkey: b.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: a.address, remoteAddress: b.address });
    assert.strictEqual(sent.length, 0, 'waits for persist');
    resolve();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(sent.length, 1);

    const none = [];
    const failing = new ChannelBook({ localPrivateKey: a.priv, network: 'regtest', tipHeight: () => 10, persist: () => { throw new Error('disk full'); }, publish: (body) => none.push(body) });
    assert.throws(() => failing.open({ remotePubkey: b.pub, fundedTxHex: fundingTx(funding.address, 20000), capacitySats: 20000, expireAfter: 5000, feeSats: 500, localAddress: a.address, remoteAddress: b.address }), /disk full/);
    assert.strictEqual(none.length, 0);
  });

  it('keys revocations by state number: replays are idempotent, a conflicting secret is refused', function () {
    const { A, B, b, clock } = opened();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    const reply = B.receive(offer);
    A.receive(reply);
    assert.deepStrictEqual(Object.keys(A.state.revokedSecrets), ['0']);
    const revoke0 = reply.revoke;
    assert.strictEqual(A.receive(revoke0), null);
    const conflicting = resign(Object.assign({}, revoke0, { perCommitmentSecret: rnd() }), b.priv);
    assert.throws(() => A.receive(conflicting), /conflicting secret for state 0/);
  });

  it('requires a chain tip to offer or accept HTLCs', function () {
    const { A, clock } = opened({ A: { tipHeight: undefined } });
    assert.throws(() => A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 }), /chain tip unknown or stale/);
    const other = opened();
    const offer = other.A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: other.clock.tip + 400 });
    other.clock.tip = null;
    assert.throws(() => other.B.receive(offer), /receive: chain tip unknown or stale/);
  });
});

describe('@fabric/core/types/channel hardening: justice, settlements, and HTLC rows', function () {
  it('builds one justice tx per output and skips outputs already spent', function () {
    const { A, B, clock } = opened();
    const pre = rnd();
    sync(A, B, A.offerHtlc({ amountSats: 5000, paymentHashHex: hashOf(pre), expireAfter: clock.tip + 400 }));
    const stale = A.finalize();
    const htlcVout = stale.commitment.outputs.find((o) => o.kind === 'htlc').vout;
    sync(B, A, B.fulfillHtlc(B.state.htlcs[0].id, pre));
    const all = B.observe(stale.txHex, { destinationAddress: B.localAddress, feeSats: 400, perOutput: true });
    assert.strictEqual(all.justice.inputs.length, 2);
    assert.deepStrictEqual(all.justiceSpends.map((x) => x.kind).sort(), ['htlc', 'toLocal']);
    for (const spend of all.justiceSpends) assert.strictEqual(bitcoin.Transaction.fromHex(spend.txHex).ins.length, 1);
    const rest = B.observe(stale.txHex, { destinationAddress: B.localAddress, feeSats: 400, perOutput: true, excludeVouts: [htlcVout] });
    assert.deepStrictEqual(rest.justice.inputs.map((x) => x.kind), ['toLocal']);
    assert.deepStrictEqual(rest.justiceSpends.map((x) => x.kind), ['toLocal']);
  });

  it('checks the outer channel id of a settlement', function () {
    const { A, B, b, clock } = opened();
    const pre = rnd();
    sync(A, B, A.offerHtlc({ amountSats: 2000, paymentHashHex: hashOf(pre), expireAfter: clock.tip + 400 }));
    const fulfil = B.fulfillHtlc(B.state.htlcs[0].id, pre);
    assert.throws(() => A.receiveSettlement(resign(Object.assign({}, fulfil, { channelId: 'ab'.repeat(32) }), b.priv)), /channel id mismatch/);
    sync(B, A, fulfil);
  });

  it('validates counterparty HTLC rows', function () {
    const { A, B, a, clock } = opened();
    const offer = A.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: clock.tip + 400 });
    const row = offer.htlcs[0];
    const bad = (patch) => resign(Object.assign({}, offer, { htlcs: [Object.assign({}, row, patch)] }), a.priv);
    assert.throws(() => B.receive(bad({ id: 'bad id!' })), /invalid HTLC id/);
    assert.throws(() => B.receive(bad({ amountSats: '1000' })), /amountSats must be a positive integer/);
    assert.throws(() => B.receive(bad({ paymentHashHex: 'zz' })), /paymentHashHex/);
    assert.throws(() => B.receive(bad({ direction: 'sideways' })), /direction invalid/);
    assert.throws(() => B.receive(bad({ expireAfter: null })), /expireAfter height required/);
    assert.throws(() => B.receive(resign(Object.assign({}, offer, { htlcs: [row, row] }), a.priv)), /duplicate HTLC id/);
    assert.throws(() => B.receive(resign(Object.assign({}, offer, { htlcs: 'nope' }), a.priv)), /htlcs must be an array/);
    sync(A, B, offer);
  });

  it('reports the settled HTLC direction and keeps the announced set across export/import', function () {
    let tip = 10;
    const { out, pump } = books(2, { tipHeight: () => tip });
    const [A, B] = out;
    const settledAtB = [];
    const committedAtB = [];
    B.book.on('htlcSettled', (e) => settledAtB.push(e));
    B.book.on('htlcCommitted', (e) => committedAtB.push(e));
    const { session } = bookOpen(A, B);
    pump();
    const E = tip + 400;
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: E }), session);
    pump();
    assert.strictEqual(committedAtB.length, 1);
    const snap = JSON.parse(JSON.stringify(B.book.export()));
    assert.strictEqual(snap.announced.length, 1);

    // Restored book does not re-announce the old HTLC.
    const restored = new ChannelBook({ localPrivateKey: B.p.priv, network: 'regtest', confirmations: () => 6, tipHeight: () => tip, publish: (body) => B.queue.push(body) }).import(snap);
    const reannounced = [];
    restored.on('htlcCommitted', (e) => reannounced.push(e));
    restored.on('htlcSettled', (e) => settledAtB.push(e));
    B.book = restored;
    A.book.publish(session.offerHtlc({ amountSats: 1000, paymentHashHex: rnd(), expireAfter: E }), session);
    pump();
    assert.strictEqual(reannounced.length, 1);
    assert.notStrictEqual(reannounced[0].htlcId, committedAtB[0].htlcId);

    // The sender fails its expired HTLCs; the receiver's event says `received`.
    tip = E;
    A.book.tick();
    pump();
    A.book.tick();
    pump();
    assert.strictEqual(session.state.htlcs.length, 0);
    assert.ok(settledAtB.length >= 1);
    for (const e of settledAtB) {
      assert.strictEqual(e.direction, 'received');
      assert.strictEqual(e.outcome, 'failed');
    }
  });
});
}

// Moved from tests/functions.contractClock.js.
{

const assert = require('assert');
const Actor = require('../types/actor');

describe('contract clock', function () {
  it('matches a Machine step to the channel state number', function () {
    assert.doesNotThrow(() => Actor.assertContractClock({ machineClock: 1, channelNumber: 1 }));
    assert.throws(
      () => Actor.assertContractClock({ machineClock: 1, channelNumber: 0 }),
      /does not match channel state 0/
    );
  });

  it('treats a Bitcoin restriction as a block height', function () {
    assert.strictEqual(Actor.assertBitcoinHeightLock(4000), 4000);
    assert.throws(() => Actor.assertBitcoinHeightLock(0), /block height/);
    assert.throws(() => Actor.assertBitcoinHeightLock(500000000), /block height/);
  });
});
}
