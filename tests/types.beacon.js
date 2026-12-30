'use strict';

const assert = require('assert');
const crypto = require('crypto');
const Beacon = require('../types/beacon');
const Key = require('../types/key');
const beaconFederationSigning = require('../types/beacon');
const sidechainState = require('../types/chain').sidechain;
const SIGNING_TAGS = require('../types/key').TAGS;

function stubBitcoin (opts = {}) {
  let height = opts.height != null ? opts.height : 0;
  let tip = opts.tip || ('ab'.repeat(32));
  const hashes = { [height]: tip };
  const calls = [];
  return {
    calls,
    async getUnusedAddress () {
      return 'bcrt1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
    },
    async _makeRPCRequest (method, params = []) {
      calls.push(method);
      if (method === 'getblockchaininfo') return { chain: opts.chain || 'regtest' };
      if (method === 'generatetoaddress') {
        if (opts.emptyGenerate) return [];
        height += 1;
        tip = Buffer.alloc(32, height % 255).toString('hex');
        hashes[height] = tip;
        return [tip];
      }
      if (method === 'getblockcount') return height;
      if (method === 'getblockhash') {
        if (hashes[params[0]] == null) throw new Error('Block height out of range');
        return hashes[params[0]];
      }
      if (method === 'getbalances') {
        return { mine: { trusted: height * 50 } };
      }
      if (method === 'getbestblockhash') return tip;
      throw new Error(`unexpected rpc ${method}`);
    }
  };
}

function blockHash (branch, height) {
  return crypto.createHash('sha256').update(`${branch}:${height}`).digest('hex');
}

/** Best chain is `hashes` (index = height); edit it to reorg. */
function chainBitcoin (hashes) {
  return {
    async _makeRPCRequest (method, params = []) {
      if (method === 'getblockcount') return hashes.length - 1;
      if (method === 'getblockhash') {
        if (hashes[params[0]] == null) throw new Error('Block height out of range');
        return hashes[params[0]];
      }
      if (method === 'getbestblockhash') return hashes[hashes.length - 1];
      if (method === 'getbalances') return { mine: { trusted: 0 } };
      if (method === 'getblockchaininfo') return { chain: 'regtest' };
      throw new Error(`unexpected rpc ${method}`);
    }
  };
}

function federatedBeacon (hashes, settings = {}) {
  const k1 = new Key({ private: '71'.repeat(32) });
  const k2 = new Key({ private: '72'.repeat(32) });
  const beacon = new Beacon(Object.assign({
    regtest: false,
    mineOnStart: false,
    interval: 0,
    federationValidators: [k1.pubkey, k2.pubkey],
    federationThreshold: 2
  }, settings));
  beacon.attach({ bitcoin: chainBitcoin(hashes), fs: memoryFs(), key: k1 });
  return { beacon, k2 };
}

function cosign (beacon, pending, key) {
  const msg = beaconFederationSigning.messageBufferForPayload(pending.payload);
  return beacon.submitFederationEpochSignature(
    pending.commitmentDigest, key.pubkey, key.signSchnorr(msg, SIGNING_TAGS.FEDERATION_WITNESS).toString('hex')
  );
}

function sealedEpochs (beacon) {
  return beacon._epochChain.entries.map((b) => [b.payload.clock, b.payload.height, b.payload.blockHash]);
}

function memoryFs () {
  const store = Object.create(null);
  return {
    readFile (path) {
      return store[path] != null ? store[path] : null;
    },
    async publish (path, value) {
      store[path] = typeof value === 'string' ? value : JSON.stringify(value);
      return true;
    },
    _store: store
  };
}

describe('@fabric/core/types/beacon', function () {
  it('defaults the federation threshold to a strict majority of its validators', function () {
    const validators = ['11', '22', '33'].map((b) => new Key({ private: b.repeat(32) }).pubkey);
    const beacon = new Beacon({ federationValidators: validators });
    assert.strictEqual(beacon._federationThreshold, 2);
    const later = new Beacon();
    later.attach({ federationValidators: validators.slice(0, 2) });
    assert.strictEqual(later._federationThreshold, 2);
    later.attach({ federationThreshold: 1 });
    assert.strictEqual(later._federationThreshold, 1);
  });

  it('createEpoch seals sidechain digest into BEACON_EPOCH', async function () {
    const key = new Key({ network: 'regtest' });
    const fs = memoryFs();
    let state = sidechainState.createInitialState();
    const applied = sidechainState.applyPatchesToState(state, [
      { op: 'add', path: '/registry', value: { documents: { 'sim/a': { rateSats: 1 } } } }
    ]);
    assert.ok(applied.ok);
    state = applied.state;
    await sidechainState.persistState(fs, state);

    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0
    });
    beacon.attach({
      bitcoin: stubBitcoin(),
      fs,
      key,
      getSidechainSnapshotForEpoch () {
        const st = sidechainState.loadState(fs);
        return { clock: st.clock, stateDigest: sidechainState.stateDigest(st) };
      }
    });

    const payload = await beacon.createEpoch();
    assert.ok(payload && payload.sidechain);
    assert.strictEqual(payload.sidechain.stateDigest, sidechainState.stateDigest(state));
    assert.strictEqual(payload.sidechain.clock, state.clock);
    assert.ok(payload.height >= 1);
    assert.strictEqual(beacon.getEpochChainSummary().length, 1);
  });

  it('persists beacon/CHAIN via filesystem publish', async function () {
    const key = new Key({ network: 'regtest' });
    const fs = memoryFs();
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin: stubBitcoin(), fs, key });
    await beacon.createEpoch();
    const raw = fs.readFile(Beacon.BEACON_CHAIN_PATH);
    assert.ok(raw);
    const parsed = JSON.parse(raw);
    assert.ok(Array.isArray(parsed.messages) && parsed.messages.length === 1);
  });

  it('finalizes an already-ready federation round instead of rejecting round not open', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const k1 = new Key({ private: '3333333333333333333333333333333333333333333333333333333333333333' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    const payload = { clock: 3, height: 3, blockHash: 'cc'.repeat(32) };
    const round = beaconFederationSigning.createRound(payload, {
      validators: [k1.pubkey],
      threshold: 1
    });
    const msg = beaconFederationSigning.messageBufferForPayload(payload);
    const added = beaconFederationSigning.addSignature(
      round, k1.pubkey, k1.signSchnorr(msg, SIGNING_TAGS.FEDERATION_WITNESS).toString('hex')
    );
    assert.strictEqual(added.sealed, true);
    const digest = round.commitmentDigest;
    beacon._pendingEpochRounds.set(digest, round);
    const result = await beacon.submitFederationEpochSignature(digest, k1.pubkey, '00');
    assert.strictEqual(result.status, 'success');
    assert.strictEqual(result.sealed, true);
    assert.strictEqual(beacon._epochChain.tip.payload.clock, 3);
    assert.strictEqual(beacon._pendingEpochRounds.has(digest), false);
  });

  it('rejects a recovered ready round whose witness fails the threshold', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.fs = memoryFs();
    const payload = { clock: 5, height: 5, blockHash: 'ee'.repeat(32) };
    const digest = beaconFederationSigning.epochCommitmentDigestHex(payload);
    beacon._pendingEpochRounds.set(digest, {
      commitmentDigest: digest,
      payload,
      validators: ['aa'.repeat(32)],
      threshold: 1,
      witness: { version: 1, signatures: { ['aa'.repeat(32)]: '00' } },
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const result = await beacon.submitFederationEpochSignature(digest, 'aa'.repeat(32), '00');
    assert.strictEqual(result.status, 'error');
    assert.match(String(result.message), /threshold/i);
    assert.strictEqual(beacon._epochChain.height, 0);
  });

  it('rejects a recovered ready round that emptied validators against configured federation keys', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const k1 = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    const payload = { clock: 7, height: 7, blockHash: '11'.repeat(32) };
    const digest = beaconFederationSigning.epochCommitmentDigestHex(payload);
    beacon._pendingEpochRounds.set(digest, {
      commitmentDigest: digest,
      payload,
      validators: [],
      threshold: 1,
      witness: { version: 1, signatures: {} },
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const result = await beacon.submitFederationEpochSignature(digest, k1.pubkey, '00');
    assert.strictEqual(result.status, 'error');
    assert.match(String(result.message), /threshold/i);
    assert.strictEqual(beacon._epochChain.height, 0);
  });

  it('retains a ready round when epoch-chain persist fails', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const k1 = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    const fs = memoryFs();
    fs.publish = async function () { throw new Error('disk full'); };
    beacon.fs = fs;
    const payload = { clock: 6, height: 6, blockHash: 'ff'.repeat(32) };
    const round = beaconFederationSigning.createRound(payload, {
      validators: [k1.pubkey],
      threshold: 1
    });
    const msg = beaconFederationSigning.messageBufferForPayload(payload);
    beaconFederationSigning.addSignature(round, k1.pubkey, k1.signSchnorr(msg, SIGNING_TAGS.FEDERATION_WITNESS).toString('hex'));
    beacon._pendingEpochRounds.set(round.commitmentDigest, round);
    const result = await beacon.submitFederationEpochSignature(
      round.commitmentDigest, k1.pubkey, '00'
    );
    assert.strictEqual(result.status, 'error');
    assert.match(String(result.message), /persist/i);
    assert.strictEqual(result.pending, true);
    assert.ok(beacon._pendingEpochRounds.has(round.commitmentDigest));
  });

  it('does not double-append when the ready round is already on the epoch chain', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const Chain = require('../types/chain');
    const k1 = new Key({ private: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    const payload = { clock: 4, height: 4, blockHash: 'dd'.repeat(32) };
    const digest = beaconFederationSigning.epochCommitmentDigestHex(payload);
    const msg = beaconFederationSigning.messageBufferForPayload(payload);
    const sig = k1.signSchnorr(msg, SIGNING_TAGS.FEDERATION_WITNESS).toString('hex');
    const round = {
      commitmentDigest: digest,
      payload,
      validators: [k1.pubkey],
      threshold: 1,
      witness: { version: 1, signatures: { [k1.pubkey]: sig } },
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    beacon._epochChain = Chain.fromBeaconMessages([
      { type: 'BEACON_EPOCH', payload, federationWitness: round.witness }
    ]);
    beacon._pendingEpochRounds.set(digest, round);
    const result = await beacon.submitFederationEpochSignature(digest, k1.pubkey, '00');
    assert.strictEqual(result.status, 'success');
    assert.strictEqual(result.sealed, true);
    assert.strictEqual(beacon._epochChain.height, 1);
    assert.strictEqual(beacon._pendingEpochRounds.has(digest), false);
  });

  it('retains an already-sealed round when epoch-chain persist fails', async function () {
    const beaconFederationSigning = require('../types/beacon');
    const Chain = require('../types/chain');
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    const fs = memoryFs();
    fs.publish = async function () { throw new Error('disk full'); };
    beacon.fs = fs;
    const payload = { clock: 7, height: 7, blockHash: 'aa'.repeat(32) };
    const digest = beaconFederationSigning.epochCommitmentDigestHex(payload);
    const round = {
      commitmentDigest: digest,
      payload,
      validators: ['aa'],
      threshold: 1,
      witness: { version: 1, signatures: { aa: '00' } },
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    beacon._epochChain = Chain.fromBeaconMessages([
      { type: 'BEACON_EPOCH', payload, federationWitness: round.witness }
    ]);
    beacon._pendingEpochRounds.set(digest, round);
    const result = await beacon.submitFederationEpochSignature(digest, 'aa', '00');
    assert.strictEqual(result.status, 'error');
    assert.match(String(result.message), /persist/i);
    assert.strictEqual(result.pending, true);
    assert.ok(beacon._pendingEpochRounds.has(digest));
  });

  it('follows L1 blocks when federation validators are configured (regtest)', function () {
    const k1 = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    assert.strictEqual(beacon._shouldFollowBitcoinBlocks(), true);
  });

  it('two validators accumulate Schnorr sigs over the same contracts merkle tip', async function () {
    const bfs = require('../types/beacon');
    const k1 = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const k2 = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const contractsSnap = {
      clock: 1,
      stateDigest: 'ab'.repeat(32),
      merkleRoot: 'ab'.repeat(32),
      kind: 'TrackedApplicationContracts',
      acceptedCount: 1
    };
    const b1 = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2
    });
    const b2 = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2
    });
    b1.attach({
      fs: memoryFs(),
      key: k1,
      getContractsSnapshotForEpoch: () => contractsSnap
    });
    b2.attach({
      fs: memoryFs(),
      key: k2,
      getContractsSnapshotForEpoch: () => contractsSnap
    });

    const epochBase = { clock: 9, blockHash: 'cd'.repeat(32), height: 90 };
    const pending = await b1._commitEpochWithFederation(epochBase);
    assert.strictEqual(pending.pending, true);
    assert.ok(pending.signRequest);
    assert.ok(pending.payload.contracts);
    assert.strictEqual(pending.payload.contracts.merkleRoot, contractsSnap.merkleRoot);

    const adopted = await b2.adoptFederationSignRequest(pending.signRequest);
    assert.strictEqual(adopted.ok, true);
    const signed2 = await b2.signPendingFederationRoundAsLocalValidator(pending.commitmentDigest);
    assert.strictEqual(signed2.ok, true);
    assert.ok(signed2.response);

    const sealed = await b1.submitFederationEpochSignature(
      pending.commitmentDigest,
      signed2.response.pubkey,
      signed2.response.signature
    );
    assert.strictEqual(sealed.status, 'success');
    assert.strictEqual(sealed.sealed, true);
    assert.strictEqual(sealed.payload.contracts.merkleRoot, contractsSnap.merkleRoot);
    assert.strictEqual(
      Object.keys(sealed.federationWitness.signatures).length >= 2,
      true
    );
  });

  it('an epoch id is the digest of the payload the chain stores', async function () {
    const Hash256 = require('../types/hash256');
    const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
    const fs = memoryFs();
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.attach({
      bitcoin: stubBitcoin({ height: 2, tip: '11'.repeat(32) }),
      fs,
      key: new Key(),
      // A snapshot with an unset field: canonical JSON would hash it as null, the stored JSON drops it.
      getContractsSnapshotForEpoch: () => ({ clock: 0, stateDigest: '22'.repeat(32), acceptedCount: undefined })
    });
    assert.ok(await beacon.createEpoch());
    if (!fs.readFile(Beacon.BEACON_CHAIN_PATH)) await beacon._persistEpochChain();
    const { messages } = JSON.parse(fs.readFile(Beacon.BEACON_CHAIN_PATH));
    const entry = messages[messages.length - 1];
    assert.ok(!('acceptedCount' in entry.payload.contracts), 'the stored payload drops the unset field');
    assert.strictEqual(entry.id, Hash256.doubleDigest(fabricCanonicalJson(entry.payload)));
  });

  it('federated createEpoch omits balance/timestamp from the sealed payload', async function () {
    const k1 = new Key({ private: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.attach({
      bitcoin: stubBitcoin({ height: 2, tip: '11'.repeat(32) }),
      fs: memoryFs(),
      key: k1,
      getContractsSnapshotForEpoch: () => ({
        clock: 0,
        stateDigest: '22'.repeat(32),
        merkleRoot: '22'.repeat(32)
      })
    });
    const payload = await beacon.createEpoch();
    assert.ok(payload);
    assert.strictEqual(payload.balance, undefined);
    assert.strictEqual(payload.timestamp, undefined);
    assert.ok(payload.contracts);
    assert.strictEqual(payload.contracts.merkleRoot, '22'.repeat(32));
    assert.strictEqual(beacon.listPendingFederationEpochRounds().length, 0);
  });

  it('adoptFederationSignRequest rejects digest mismatch and missing fields', async function () {
    const k1 = new Key({ private: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    const bare = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    bare.fs = memoryFs();
    assert.strictEqual((await bare.adoptFederationSignRequest(null)).ok, false);
    assert.strictEqual((await bare.adoptFederationSignRequest({})).ok, false);
    const noValidators = await bare.adoptFederationSignRequest({
      epoch: { clock: 1, height: 1, blockHash: 'aa'.repeat(32) },
      commitmentDigest: '00'.repeat(32)
    });
    assert.strictEqual(noValidators.ok, false);
    assert.match(String(noValidators.error), /no federation validators/i);

    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    assert.strictEqual((await beacon.adoptFederationSignRequest({
      epoch: { clock: 1 },
      commitmentDigest: ''
    })).ok, false);
    const bad = await beacon.adoptFederationSignRequest({
      epoch: { clock: 1, height: 1, blockHash: 'aa'.repeat(32) },
      commitmentDigest: '00'.repeat(32)
    });
    assert.strictEqual(bad.ok, false);
    assert.match(String(bad.error), /mismatch/i);
  });

  it('adoptFederationSignRequest ignores request-supplied validators', async function () {
    const k1 = new Key({ private: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' });
    const outsider = new Key({ private: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    const bfs = require('../types/beacon');
    const epoch = { clock: 21, height: 21, blockHash: 'ab'.repeat(32) };
    const digest = bfs.epochCommitmentDigestHex(epoch);
    const adopted = await beacon.adoptFederationSignRequest({
      type: 'FederationSignRequest',
      commitmentDigest: digest,
      epoch,
      validators: [outsider.pubkey],
      threshold: 1
    });
    assert.strictEqual(adopted.ok, true);
    assert.deepStrictEqual(adopted.round.validators, [k1.pubkey]);
  });

  it('signPendingFederationRoundAsLocalValidator rejects non-validators and unknown rounds', async function () {
    const k1 = new Key({ private: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    const outsider = new Key({ private: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.fs = memoryFs();
    beacon.attach({ key: outsider, fs: beacon.fs });
    assert.strictEqual((await beacon.signPendingFederationRoundAsLocalValidator('')).ok, false);
    assert.strictEqual(
      (await beacon.signPendingFederationRoundAsLocalValidator('deadbeef')).ok,
      false
    );
    const bfs = require('../types/beacon');
    const payload = { clock: 8, height: 8, blockHash: '99'.repeat(32) };
    const round = bfs.createRound(payload, { validators: [k1.pubkey], threshold: 1 });
    beacon._pendingEpochRounds.set(round.commitmentDigest, round);
    const denied = await beacon.signPendingFederationRoundAsLocalValidator(round.commitmentDigest);
    assert.strictEqual(denied.ok, false);
    assert.match(String(denied.error), /not a federation validator/i);
  });

  it('signPendingFederationRoundAsLocalValidator rejects a stored scheme that disagrees', async function () {
    const k1 = new Key({ private: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.attach({ key: k1, fs: memoryFs() });
    const bfs = require('../types/beacon');
    const payload = { clock: 9, height: 9, blockHash: '88'.repeat(32) };
    const round = bfs.createRound(payload, {
      validators: [k1.pubkey],
      threshold: 1,
      signatureScheme: 'bls'
    });
    beacon._pendingEpochRounds.set(round.commitmentDigest, round);
    const denied = await beacon.signPendingFederationRoundAsLocalValidator(round.commitmentDigest);
    assert.strictEqual(denied.ok, false);
    assert.match(String(denied.error), /signature scheme mismatch/i);
  });

  it('listPendingFederationEpochRounds reports collecting rounds', async function () {
    const k1 = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const k2 = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2
    });
    beacon.attach({
      fs: memoryFs(),
      key: k1,
      getContractsSnapshotForEpoch: () => ({
        clock: 0,
        stateDigest: '33'.repeat(32),
        merkleRoot: '33'.repeat(32)
      })
    });
    const pending = await beacon._commitEpochWithFederation({
      clock: 11,
      blockHash: '44'.repeat(32),
      height: 11
    });
    assert.strictEqual(pending.pending, true);
    const listed = beacon.listPendingFederationEpochRounds();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].commitmentDigest, pending.commitmentDigest);
    assert.strictEqual(listed[0].status, 'collecting');
    assert.ok(listed[0].signatureCount >= 1);
    assert.strictEqual(listed[0].threshold, 2);

    const half = await beacon.submitFederationEpochSignature(
      pending.commitmentDigest,
      'not-a-validator',
      '00'
    );
    assert.strictEqual(half.status, 'error');
  });

  it('submitFederationEpochSignature returns unknown pending epoch round', async function () {
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.fs = memoryFs();
    const result = await beacon.submitFederationEpochSignature('nope', 'aa', 'bb');
    assert.strictEqual(result.status, 'error');
    assert.match(String(result.message), /unknown/i);
  });

  it('recovers a collecting round from filesystem pending store', async function () {
    const bfs = require('../types/beacon');
    const k1 = new Key({ private: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' });
    const fs = memoryFs();
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.attach({ fs, key: k1 });
    const payload = { clock: 12, height: 12, blockHash: '55'.repeat(32) };
    const round = bfs.createRound(payload, { validators: [k1.pubkey], threshold: 1 });
    await bfs.persistPendingDoc(fs, { version: 1, rounds: { [round.commitmentDigest]: round } });
    assert.strictEqual(beacon._pendingEpochRounds.size, 0);
    const signed = await beacon.signPendingFederationRoundAsLocalValidator(round.commitmentDigest);
    assert.strictEqual(signed.ok, true);
    assert.strictEqual(signed.submit.status, 'success');
    assert.strictEqual(signed.submit.sealed, true);
  });

  it('adoptFederationSignRequest is idempotent and attach honors followBlocks', async function () {
    const k1 = new Key({ private: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' });
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.attach({
      fs: memoryFs(),
      key: k1,
      followBlocks: true,
      federationWitnessFailClosed: false
    });
    assert.strictEqual(beacon.settings.followBlocks, true);
    assert.strictEqual(beacon.settings.federationWitnessFailClosed, false);
    assert.strictEqual(beacon._shouldFollowBitcoinBlocks(), true);

    const noValidators = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    assert.strictEqual(noValidators._shouldFollowBitcoinBlocks(), false);
    noValidators.attach({ followBlocks: true });
    assert.strictEqual(noValidators._shouldFollowBitcoinBlocks(), true);

    const bfs = require('../types/beacon');
    const epoch = { clock: 13, height: 13, blockHash: '66'.repeat(32) };
    const digest = bfs.epochCommitmentDigestHex(epoch);
    const first = await beacon.adoptFederationSignRequest({
      type: 'FederationSignRequest',
      commitmentDigest: digest,
      epoch,
      validators: [k1.pubkey],
      threshold: 1
    });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.created, true);
    const second = await beacon.adoptFederationSignRequest({
      commitmentDigest: digest,
      epoch
    });
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.created, false);

    const bare = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    bare.fs = memoryFs();
    assert.strictEqual(
      (await bare.signPendingFederationRoundAsLocalValidator(digest)).ok,
      false
    );
  });

  it('start() with federation validators registers a bitcoind block follower on regtest', async function () {
    const { EventEmitter } = require('events');
    const k1 = new Key({ private: '1212121212121212121212121212121212121212121212121212121212121212' });
    const bitcoin = stubBitcoin({ height: 1, tip: '77'.repeat(32) });
    Object.setPrototypeOf(bitcoin, EventEmitter.prototype);
    EventEmitter.call(bitcoin);
    const beacon = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey],
      federationThreshold: 1
    });
    beacon.attach({ bitcoin, fs: memoryFs(), key: k1 });
    await beacon.start();
    assert.strictEqual(typeof beacon._blockHandler, 'function');
    assert.strictEqual(bitcoin.listenerCount('block'), 1);
    await beacon.stop();
    assert.strictEqual(beacon._blockHandler, null);
    assert.strictEqual(bitcoin.listenerCount('block'), 0);
  });

  it('start() queues a block found while priming and skips a stale older tip', async function () {
    const { EventEmitter } = require('events');
    const chain = ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32)];
    let best = 2;
    let primed = null;
    let primeAnswered = false;
    let releasePrime;
    const primeGate = new Promise((resolve) => { releasePrime = resolve; });
    const bitcoin = new EventEmitter();
    bitcoin._makeRPCRequest = async (method, params) => {
      if (method === 'getbestblockhash') {
        primed = best;
        return chain[primed - 1];
      }
      if (method === 'getblockcount') {
        if (primeAnswered) return best;
        await primeGate;
        primeAnswered = true;
        return primed;
      }
      if (method === 'getblockhash') return chain[params[0] - 1];
      if (method === 'getbalances') return { mine: { trusted: 0 } };
      throw new Error(`unexpected rpc ${method}`);
    };
    const beacon = new Beacon({ regtest: false, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin, fs: memoryFs(), key: new Key({ network: 'regtest' }) });
    const reorgs = [];
    beacon.on('reorg', (r) => reorgs.push(r));

    const started = beacon.start();
    while (bitcoin.listenerCount('block') === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    best = 3;
    bitcoin.emit('block', { tip: chain[2], height: 3 });
    releasePrime();
    await started;
    await beacon._blockQueue;
    assert.strictEqual(beacon._state.content.height, 3);
    assert.strictEqual(beacon._state.content.lastBlockHash, chain[2]);
    assert.strictEqual(beacon._state.content.clock, 2);

    bitcoin.emit('block', { tip: chain[0], height: 1 });
    await beacon._blockQueue;
    assert.strictEqual(beacon._state.content.height, 3);
    assert.strictEqual(beacon._state.content.lastBlockHash, chain[2]);
    assert.strictEqual(reorgs.length, 0);
    await beacon.stop();
  });

  it('prunes on a reorg to a shorter best chain and never on a failed lookup', async function () {
    const { EventEmitter } = require('events');
    const chain = ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32)];
    let best = 1;
    let failHash = false;
    const bitcoin = new EventEmitter();
    bitcoin._makeRPCRequest = async (method, params) => {
      if (method === 'getbestblockhash') return chain[best - 1];
      if (method === 'getblockcount') return best;
      if (method === 'getblockhash') {
        if (failHash) throw new Error('rpc down');
        return chain[params[0] - 1];
      }
      if (method === 'getbalances') return { mine: { trusted: 0 } };
      throw new Error(`unexpected rpc ${method}`);
    };
    const beacon = new Beacon({ regtest: false, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin, fs: memoryFs(), key: new Key({ network: 'regtest' }) });
    const reorgs = [];
    const errors = [];
    beacon.on('reorg', (r) => reorgs.push(r));
    beacon.on('error', (e) => errors.push(e));
    const epochs = () => beacon._epochChain.entries.map((b) => [b.payload.height, b.payload.blockHash]);
    await beacon.start();
    await beacon._blockQueue;
    for (const h of [2, 3]) {
      best = h;
      bitcoin.emit('block', { tip: chain[h - 1], height: h });
      await beacon._blockQueue;
    }
    assert.deepStrictEqual(epochs(), [[1, chain[0]], [2, chain[1]], [3, chain[2]]]);

    // A late notification for an older block still on the best chain prunes
    // nothing, including through the public entry point (no follower guard).
    bitcoin.emit('block', { tip: chain[1], height: 2 });
    await beacon._blockQueue;
    assert.strictEqual(await beacon.recordEpochFromBlock({ tip: chain[1], height: 2 }), null);
    assert.deepStrictEqual(epochs(), [[1, chain[0]], [2, chain[1]], [3, chain[2]]]);
    assert.strictEqual(reorgs.length, 0);

    failHash = true;
    bitcoin.emit('block', { tip: chain[0], height: 1 });
    await beacon._blockQueue;
    assert.strictEqual(beacon._state.content.height, 3);
    assert.strictEqual(reorgs.length, 0);
    assert.strictEqual(errors.length, 1);

    // Shorter best chain with another block at height 2: the losing height-2
    // epoch is replaced, never kept next to the new one.
    failHash = false;
    best = 2;
    const stale = chain[1];
    chain[1] = '0b'.repeat(32);
    bitcoin.emit('block', { tip: chain[1], height: 2 });
    await beacon._blockQueue;
    assert.deepStrictEqual(epochs(), [[1, chain[0]], [2, chain[1]]]);
    assert.notStrictEqual(chain[1], stale);
    assert.strictEqual(beacon._state.content.height, 2);
    assert.strictEqual(beacon._state.content.lastBlockHash, chain[1]);

    // Shorter best chain whose tip is the epoch already kept: prune only.
    best = 1;
    const before = reorgs.length;
    bitcoin.emit('block', { tip: chain[0], height: 1 });
    await beacon._blockQueue;
    assert.deepStrictEqual(epochs(), [[1, chain[0]]]);
    assert.strictEqual(reorgs.length, before + 1);
    assert.strictEqual(beacon._state.content.lastBlockHash, chain[0]);
    await beacon.stop();
  });

  it('seals a 2-of-2 BLS federation witness', async function () {
    this.timeout(30000);
    const k1 = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const k2 = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const contractsSnap = {
      clock: 1,
      stateDigest: 'ab'.repeat(32),
      merkleRoot: 'ab'.repeat(32),
      kind: 'TrackedApplicationContracts',
      acceptedCount: 1
    };
    const b1 = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2,
      federationSignatureScheme: 'bls'
    });
    const b2 = new Beacon({
      regtest: true,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2,
      federationSignatureScheme: 'bls'
    });
    b1.attach({
      fs: memoryFs(),
      key: k1,
      getContractsSnapshotForEpoch: () => contractsSnap
    });
    b2.attach({
      fs: memoryFs(),
      key: k2,
      getContractsSnapshotForEpoch: () => contractsSnap
    });

    const epochBase = { clock: 4, blockHash: 'ee'.repeat(32), height: 40 };
    const pending = await b1._commitEpochWithFederation(epochBase);
    assert.strictEqual(pending.pending, true);
    assert.strictEqual(pending.signRequest.signatureScheme, 'bls');

    const adopted = await b2.adoptFederationSignRequest(pending.signRequest);
    assert.strictEqual(adopted.ok, true);
    const signed2 = await b2.signPendingFederationRoundAsLocalValidator(pending.commitmentDigest);
    assert.strictEqual(signed2.ok, true);

    const sealed = await b1.submitFederationEpochSignature(
      pending.commitmentDigest,
      signed2.response.pubkey,
      signed2.response.signature
    );
    assert.strictEqual(sealed.status, 'success');
    assert.strictEqual(sealed.sealed, true);
    assert.strictEqual(sealed.federationWitness.scheme, 'bls');
    const blsMod = require('../types/witness').BLS;
    const msg = Buffer.from(
      require('../types/beacon').signingStringForBeaconEpoch(sealed.payload),
      'utf8'
    );
    assert.strictEqual(
      blsMod.verifyFederationBlsWitness(msg, sealed.federationWitness, [k1.pubkey, k2.pubkey], 2),
      true
    );
  });

  it('clamps an oversized threshold, resets on null, and normalizes x-only validators', async function () {
    const keys = ['31', '32', '33'].map((b) => new Key({ private: b.repeat(32) }));
    const xOnly = keys.map((k) => k.pubkey.slice(2));
    const beacon = new Beacon({
      federationValidators: xOnly.concat([keys[0].pubkey.toUpperCase(), 'zz', null])
    });
    const policy = beacon.getFederationPolicy();
    assert.strictEqual(policy.validators.length, 3);
    for (const [i, pk] of policy.validators.entries()) {
      assert.match(pk, /^0[23][0-9a-f]{64}$/);
      assert.strictEqual(pk.slice(2), xOnly[i]);
    }
    assert.strictEqual(policy.threshold, 2);

    const warnings = [];
    beacon.on('warning', (w) => warnings.push(String(w)));
    beacon.attach({ federationThreshold: 5 });
    assert.strictEqual(beacon._federationThreshold, 3);
    assert.ok(warnings.some((w) => /exceeds the 3 distinct/.test(w)));
    beacon.attach({ federationThreshold: null });
    assert.strictEqual(beacon._federationThreshold, 2);

    const solo = new Beacon({ federationValidators: [xOnly[2]], federationThreshold: 1 });
    solo.attach({ key: keys[2], fs: memoryFs() });
    const payload = await solo._commitEpochWithFederation({ clock: 1, height: 1, blockHash: 'ab'.repeat(32) });
    assert.strictEqual(payload.pending, undefined);
    assert.strictEqual(solo._epochChain.verify(solo._federationValidators, 1).ok, true);
  });

  it('keeps the sealed epoch when a competing block replaces a pending round at the same height', async function () {
    const hashes = [blockHash('a', 0), blockHash('a', 1)];
    const { beacon, k2 } = federatedBeacon(hashes);
    const p1 = await beacon.recordEpochFromBlock({ tip: hashes[1], height: 1 });
    assert.strictEqual(p1.pending, true);
    assert.strictEqual((await cosign(beacon, p1, k2)).sealed, true);

    hashes.push(blockHash('a', 2));
    const p2 = await beacon.recordEpochFromBlock({ tip: hashes[2], height: 2 });
    assert.strictEqual(p2.payload.clock, 2);

    const cancelled = [];
    const reorgs = [];
    beacon.on('federation:round-cancelled', (e) => cancelled.push(e));
    beacon.on('reorg', (e) => reorgs.push(e));
    hashes[2] = blockHash('b', 2);
    const p2b = await beacon.recordEpochFromBlock({ tip: hashes[2], height: 2 });
    assert.deepStrictEqual(sealedEpochs(beacon), [[1, 1, hashes[1]]]);
    assert.strictEqual(reorgs.length, 0);
    assert.deepStrictEqual(cancelled.map((e) => [e.commitmentDigest, e.height, e.reason]), [
      [p2.commitmentDigest, 2, 'reorg']
    ]);
    assert.strictEqual(p2b.pending, true);
    assert.strictEqual(p2b.payload.clock, 2);
    assert.strictEqual(p2b.payload.blockHash, hashes[2]);

    const late = await cosign(beacon, p2, k2);
    assert.strictEqual(late.status, 'error');
    assert.strictEqual(late.cancelled, true);
    assert.strictEqual((await cosign(beacon, p2b, k2)).sealed, true);
    assert.deepStrictEqual(sealedEpochs(beacon).map((e) => e[0]), [1, 2]);
  });

  it('holds a round that reaches threshold out of order until the round below it seals', async function () {
    const hashes = [blockHash('a', 0), blockHash('a', 1)];
    const { beacon, k2 } = federatedBeacon(hashes);
    const p1 = await beacon.recordEpochFromBlock({ tip: hashes[1], height: 1 });
    await cosign(beacon, p1, k2);
    hashes.push(blockHash('a', 2));
    const p2 = await beacon.recordEpochFromBlock({ tip: hashes[2], height: 2 });
    hashes.push(blockHash('a', 3));
    const p3 = await beacon.recordEpochFromBlock({ tip: hashes[3], height: 3 });
    assert.deepStrictEqual([p2.payload.clock, p3.payload.clock], [2, 3]);

    const epochs = [];
    beacon.on('epoch', (e) => epochs.push(e.clock));
    const early = await cosign(beacon, p3, k2);
    assert.strictEqual(early.status, 'success');
    assert.strictEqual(early.pending, true);
    assert.strictEqual(early.ready, true);
    assert.strictEqual(beacon._epochChain.height, 1);

    const sealed = await cosign(beacon, p2, k2);
    assert.strictEqual(sealed.sealed, true);
    assert.deepStrictEqual(sealedEpochs(beacon).map((e) => e[0]), [1, 2, 3]);
    assert.deepStrictEqual(epochs, [2, 3]);
    assert.strictEqual(beacon.listPendingFederationEpochRounds().length, 0);
  });

  it('cancels a pending round orphaned by a reorg and refuses its late signature', async function () {
    const hashes = [blockHash('a', 0), blockHash('a', 1)];
    const { beacon, k2 } = federatedBeacon(hashes);
    const p1 = await beacon.recordEpochFromBlock({ tip: hashes[1], height: 1 });
    await cosign(beacon, p1, k2);
    hashes.push(blockHash('a', 2));
    const p2 = await beacon.recordEpochFromBlock({ tip: hashes[2], height: 2 });

    const cancelled = [];
    beacon.on('federation:round-cancelled', (e) => cancelled.push(e));
    hashes[2] = blockHash('b', 2);
    hashes.push(blockHash('b', 3));
    const p3 = await beacon.recordEpochFromBlock({ tip: hashes[3], height: 3 });
    assert.deepStrictEqual(cancelled.map((e) => [e.commitmentDigest, e.reason]), [[p2.commitmentDigest, 'orphaned']]);
    assert.strictEqual(p3.payload.clock, 2);
    assert.strictEqual(p3.payload.height, 3);

    const late = await cosign(beacon, p2, k2);
    assert.strictEqual(late.status, 'error');
    assert.strictEqual(late.cancelled, true);
    assert.strictEqual(late.reason, 'orphaned');
    assert.strictEqual(beacon._epochChain.height, 1);
    const adopted = await beacon.adoptFederationSignRequest(beaconFederationSigning.encodeSignRequest({
      commitmentDigest: p2.commitmentDigest,
      payload: p2.payload,
      validators: beacon._federationValidators,
      threshold: 2,
      signatureScheme: 'schnorr'
    }));
    assert.strictEqual(adopted.ok, false);
    assert.match(String(adopted.error), /cancelled/);

    assert.strictEqual((await cosign(beacon, p3, k2)).sealed, true);
    assert.deepStrictEqual(sealedEpochs(beacon), [[1, 1, hashes[1]], [2, 3, hashes[3]]]);
  });

  it('cancels expired rounds and refuses epochs at or below the sealed tip', async function () {
    const hashes = [blockHash('a', 0), blockHash('a', 1)];
    const { beacon, k2 } = federatedBeacon(hashes, { federationRoundTtlMs: 1000 });
    const p1 = await beacon.recordEpochFromBlock({ tip: hashes[1], height: 1 });
    beacon._pendingEpochRounds.get(p1.commitmentDigest).createdAt = new Date(Date.now() - 5000).toISOString();
    const late = await cosign(beacon, p1, k2);
    assert.strictEqual(late.cancelled, true);
    assert.strictEqual(late.reason, 'expired');
    assert.strictEqual(beacon._state.content.clock, 0);

    const p1b = await beacon.recordEpochFromBlock({ tip: hashes[1], height: 1 });
    assert.strictEqual(p1b.payload.clock, 1);
    await cosign(beacon, p1b, k2);
    const below = { clock: 1, height: 1, blockHash: blockHash('b', 1) };
    const adopted = await beacon.adoptFederationSignRequest({
      commitmentDigest: beaconFederationSigning.epochCommitmentDigestHex(below),
      epoch: below
    });
    assert.strictEqual(adopted.ok, false);
    assert.match(String(adopted.error), /not above the sealed tip/);
  });

  it('prunes a deep reorg back to the fork point, bounded by maxReorgDepth, and on start()', async function () {
    const key = new Key({ network: 'regtest' });
    const hashes = [0, 1, 2, 3, 4].map((h) => blockHash('a', h));
    const fs = memoryFs();
    const beacon = new Beacon({ regtest: false, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin: chainBitcoin(hashes), fs, key });
    for (let h = 1; h <= 4; h++) await beacon.recordEpochFromBlock({ tip: hashes[h], height: h });
    assert.strictEqual(beacon._epochChain.height, 4);
    const snapshot = fs.readFile(Beacon.BEACON_CHAIN_PATH);

    for (let h = 2; h <= 5; h++) hashes[h] = blockHash('b', h);
    const shallow = new Beacon({ regtest: false, mineOnStart: false, interval: 0, maxReorgDepth: 2 });
    shallow.attach({ bitcoin: chainBitcoin(hashes), fs: memoryFs(), key });
    shallow._epochChain = require('../types/chain').fromBeaconMessages(JSON.parse(snapshot).messages);
    shallow._restoreStateFromTip();
    await assert.rejects(shallow.recordEpochFromBlock({ tip: hashes[5], height: 5 }), /maxReorgDepth/);
    assert.strictEqual(shallow._epochChain.height, 4);

    const reorgs = [];
    beacon.on('reorg', (e) => reorgs.push(e));
    const next = await beacon.recordEpochFromBlock({ tip: hashes[5], height: 5 });
    assert.deepStrictEqual(sealedEpochs(beacon), [[1, 1, hashes[1]], [2, 5, hashes[5]]]);
    assert.strictEqual(next.clock, 2);
    assert.strictEqual(reorgs.length, 1);
    assert.strictEqual(reorgs[0].pruned, 3);

    const restartFs = memoryFs();
    await restartFs.publish(Beacon.BEACON_CHAIN_PATH, snapshot);
    const restarted = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    restarted.attach({ bitcoin: chainBitcoin(hashes), fs: restartFs, key });
    await restarted.start();
    assert.deepStrictEqual(sealedEpochs(restarted).map((e) => e[1]), [1]);
    assert.strictEqual(JSON.parse(restartFs.readFile(Beacon.BEACON_CHAIN_PATH)).messages.length, 1);
    await restarted.stop();
  });

  it('createEpoch refuses non-regtest bitcoind and a generate that returns no block', async function () {
    const key = new Key({ network: 'regtest' });
    const main = stubBitcoin({ chain: 'main' });
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin: main, fs: memoryFs(), key });
    await assert.rejects(beacon.createEpoch(), /only runs against regtest/);
    assert.strictEqual(main.calls.includes('generatetoaddress'), false);
    await assert.rejects(beacon.createEpoch(), /only runs against regtest/);
    assert.strictEqual(main.calls.filter((m) => m === 'getblockchaininfo').length, 1);

    const empty = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    empty.attach({ bitcoin: stubBitcoin({ emptyGenerate: true }), fs: memoryFs(), key });
    await assert.rejects(empty.createEpoch(), /no block/);
    assert.strictEqual(empty._epochChain.height, 0);
    assert.strictEqual(empty._state.content.clock, 0);
  });

  it('records one epoch when createEpoch and a followed block report the same tip', async function () {
    const bitcoin = stubBitcoin();
    const beacon = new Beacon({ regtest: true, mineOnStart: false, interval: 0 });
    beacon.attach({ bitcoin, fs: memoryFs(), key: new Key({ network: 'regtest' }) });
    const rpc = bitcoin._makeRPCRequest;
    let followed = null;
    bitcoin._makeRPCRequest = async (method, params) => {
      const out = await rpc(method, params);
      if (method === 'generatetoaddress') {
        const height = await rpc('getblockcount', []);
        followed = beacon.recordEpochFromBlock({ tip: out[0], height });
      }
      return out;
    };
    const created = await beacon.createEpoch();
    const fromBlock = await followed;
    assert.strictEqual(beacon._epochChain.height, 1);
    assert.strictEqual([created, fromBlock].filter(Boolean).length, 1);
    assert.strictEqual(await beacon.recordEpochFromBlock({ tip: beacon.state.lastBlockHash, height: 1 }), null);
  });
});

const {
  BEACON_CONTRACT_NAME,
  BEACON_MESSAGE_TYPES,
  beaconContractDefinition,
  beaconContractId,
  beaconRedeploySteps,
  normalizeValidatorPubkeys
} = require('../types/beacon');
const { normalizeGenesis, resolveSpend } = require('../types/contract');
const { buildFederationVaultFromPolicy, DEFAULT_CSV_BLOCKS } = require('../types/policy');

describe('beaconContractDefinition', function () {
  it('builds network-agnostic ARC genesis with stable Actor id', function () {
    const a = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const b = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const def1 = beaconContractDefinition({
      validators: [b.pubkey, a.pubkey],
      threshold: 1,
      publisher: a.pubkey
    });
    const def2 = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 1,
      publisher: a.pubkey
    });
    assert.strictEqual(def1.name, BEACON_CONTRACT_NAME);
    assert.ok(!Object.prototype.hasOwnProperty.call(def1.spendPolicy, 'network'));
    assert.ok(!Object.prototype.hasOwnProperty.call(def1, 'bitcoinAnchor'));
    assert.deepStrictEqual(def1.primitives.messageTypes, BEACON_MESSAGE_TYPES.slice());
    assert.strictEqual(beaconContractId(def1), beaconContractId(def2));
    assert.strictEqual(def1.spendPolicy.csvBlocks, DEFAULT_CSV_BLOCKS);
  });

  it('normalizeValidatorPubkeys sorts and dedupes', function () {
    const a = new Key({ private: '3333333333333333333333333333333333333333333333333333333333333333' });
    const list = normalizeValidatorPubkeys([a.pubkey, a.pubkey, String(a.pubkey).toUpperCase()]);
    assert.strictEqual(list.length, 1);
  });

  it('normalizeValidatorPubkeys drops invalid x-only points', function () {
    const a = new Key({ private: '6666666666666666666666666666666666666666666666666666666666666666' });
    const invalidXOnly = '00'.repeat(32); // not a lift-able curve x
    const list = normalizeValidatorPubkeys([invalidXOnly, a.pubkey, 'not-a-key']);
    assert.deepStrictEqual(list, [String(a.pubkey).toLowerCase()]);
  });

  it('spendAddress matches federation vault on each network overlay', function () {
    const a = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const b = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const def = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      csvBlocks: 144
    });
    const arc = normalizeGenesis(def);
    const tip = {
      content: { members: arc.members.signers.map((p) => String(p).replace(/^0[23]/i, '')) },
      stateDigest: 'aa'.repeat(32),
      bitcoinBlockHash: 'bb'.repeat(32)
    };
    for (const network of ['regtest', 'signet']) {
      const spend = resolveSpend({ genesis: arc, tip, overrides: { network } });
      const vault = buildFederationVaultFromPolicy({
        validatorPubkeysHex: arc.spendPolicy.validators,
        threshold: 2,
        networkName: network,
        publisher: a.pubkey,
        csvBlocks: 144
      });
      assert.strictEqual(spend.address, vault.address, network);
    }
    // Mainnet refuses the default (publisher-only) soft tier for a 2-of-2 vault.
    assert.throws(
      () => resolveSpend({ genesis: arc, tip, overrides: { network: 'mainnet' } }),
      /mainnet refuses a publisher-only soft tier/
    );
    const reducedArc = normalizeGenesis(beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      csvBlocks: 144,
      softMode: 'reduced'
    }));
    const mainnetSpend = resolveSpend({ genesis: reducedArc, tip, overrides: { network: 'mainnet' } });
    const mainnetVault = buildFederationVaultFromPolicy({
      validatorPubkeysHex: reducedArc.spendPolicy.validators,
      threshold: 2,
      networkName: 'mainnet',
      publisher: a.pubkey,
      csvBlocks: 144,
      softMode: 'reduced'
    });
    assert.strictEqual(mainnetSpend.address, mainnetVault.address, 'mainnet');
    assert.strictEqual(mainnetSpend.softMode, 'reduced');
    assert.strictEqual(mainnetSpend.softTier.threshold, 2, 'mainnet soft tier keeps the full threshold');
  });

  it('exposes redeploy steps', function () {
    const steps = beaconRedeploySteps();
    assert.ok(Array.isArray(steps));
    assert.ok(steps.length >= 4);
    assert.ok(steps.some((s) => /FABRIC_BEACON_RESET_NETWORK/.test(s)));
  });
});

const {
  BEACON_NETWORK_PATH,
  BEACON_CHAIN_PATH,
  normalizeBitcoinNetwork,
  readNetworkBinding,
  writeNetworkBinding,
  assertBeaconNetworkCompatible,
  resetBeaconNetworkStores,
  ensureBeaconNetworkBinding,
  hasBeaconOrSidechainData
} = require('../types/beacon').networkGuard;
const { SIDECHAIN_STATE_PATH } = require('../types/chain').sidechain;

function memoryFsBeaconGuard (seed = {}) {
  const data = Object.assign(Object.create(null), seed);
  return {
    _data: data,
    readFile (p) {
      return Object.prototype.hasOwnProperty.call(data, p) ? data[p] : null;
    },
    writeFile (p, v) {
      data[p] = typeof v === 'string' ? v : JSON.stringify(v);
    },
    async publish (p, v) {
      data[p] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  };
}

describe('beaconNetworkGuard', function () {
  it('normalizes bitcoin / testnet3 labels', function () {
    assert.strictEqual(normalizeBitcoinNetwork('Bitcoin'), 'mainnet');
    assert.strictEqual(normalizeBitcoinNetwork('testnet3'), 'testnet');
    assert.strictEqual(normalizeBitcoinNetwork('signet'), 'signet');
  });

  it('allows fresh stores and binds network', async function () {
    const fs = memoryFsBeaconGuard();
    const ensured = await ensureBeaconNetworkBinding(fs, 'regtest');
    assert.strictEqual(ensured.ok, true);
    assert.strictEqual(ensured.binding.network, 'regtest');
    assert.ok(readNetworkBinding(fs));
    assert.strictEqual(readNetworkBinding(fs).network, 'regtest');
  });

  it('rejects mismatch without reset', async function () {
    const fs = memoryFsBeaconGuard();
    await writeNetworkBinding(fs, 'regtest');
    fs.writeFile(BEACON_CHAIN_PATH, JSON.stringify({ messages: [{ id: '1' }] }));
    const check = assertBeaconNetworkCompatible(fs, 'signet');
    assert.strictEqual(check.ok, false);
    assert.strictEqual(check.code, 'NETWORK_MISMATCH');
    const blocked = await ensureBeaconNetworkBinding(fs, 'signet');
    assert.strictEqual(blocked.ok, false);
  });

  it('resets and rebinds when FABRIC_BEACON_RESET_NETWORK=1', async function () {
    const fs = memoryFsBeaconGuard();
    await writeNetworkBinding(fs, 'regtest');
    fs.writeFile(BEACON_CHAIN_PATH, JSON.stringify({ messages: [{ id: 'old' }] }));
    const prev = process.env.FABRIC_BEACON_RESET_NETWORK;
    process.env.FABRIC_BEACON_RESET_NETWORK = '1';
    try {
      const ensured = await ensureBeaconNetworkBinding(fs, 'signet');
      assert.strictEqual(ensured.ok, true);
      assert.strictEqual(ensured.binding.network, 'signet');
      assert.ok(ensured.reset);
      assert.ok(ensured.reset.cleared.includes(BEACON_CHAIN_PATH));
      const chain = JSON.parse(fs.readFile(BEACON_CHAIN_PATH));
      assert.deepStrictEqual(chain.messages, []);
    } finally {
      if (prev == null) delete process.env.FABRIC_BEACON_RESET_NETWORK;
      else process.env.FABRIC_BEACON_RESET_NETWORK = prev;
    }
  });

  it('flags unbound legacy stores with data', function () {
    const fs = memoryFsBeaconGuard();
    fs.writeFile(BEACON_CHAIN_PATH, JSON.stringify({ messages: [{ id: 'legacy' }] }));
    assert.strictEqual(hasBeaconOrSidechainData(fs), true);
    const check = assertBeaconNetworkCompatible(fs, 'mainnet');
    assert.strictEqual(check.ok, false);
    assert.strictEqual(check.code, 'NETWORK_UNBOUND');
  });

  it('does not treat empty sidechain content (clock 0) as used data', function () {
    const fs = memoryFsBeaconGuard();
    fs.writeFile(SIDECHAIN_STATE_PATH, JSON.stringify({ content: {}, clock: 0 }));
    assert.strictEqual(hasBeaconOrSidechainData(fs), false);
  });

  it('resetBeaconNetworkStores clears listed paths', async function () {
    const fs = memoryFsBeaconGuard();
    fs.writeFile(BEACON_CHAIN_PATH, JSON.stringify({ messages: [1] }));
    fs.writeFile(BEACON_NETWORK_PATH, '{"network":"regtest"}');
    const { cleared } = await resetBeaconNetworkStores(fs);
    assert.ok(cleared.length >= 1);
  });
});

describe('Fabric Registry', function () {
  it('applies a namespace locally when no signers are configured', function () {
    const beacon = new Beacon({ regtest: false, mineOnStart: false, interval: 0, federationValidators: [] });
    const result = beacon.acceptNamespace({
      id: 'bitcoin',
      digest: 'ab'.repeat(32),
      interfaces: ['chain'],
      height: 0
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.applied, true);
    assert.strictEqual(beacon.registry().namespaces.bitcoin.digest, 'ab'.repeat(32));
    assert.deepStrictEqual(beacon.registry().namespaces.bitcoin.interfaces, ['chain']);
    const rule = beacon.acceptRule({ id: 'subsidy', digest: 'cd'.repeat(32), height: 0 });
    assert.strictEqual(rule.applied, true);
    assert.strictEqual(beacon.registry().namespaces.subsidy.digest, 'cd'.repeat(32));
    assert.ok(beacon.registry().namespaces.subsidy.interfaces.includes(Beacon.PROTOCOL_RULE_INTERFACE));
    assert.strictEqual(beacon.registry().namespaces.bitcoin.interfaces.includes(Beacon.PROTOCOL_RULE_INTERFACE), false);
  });

  it('keeps a namespace out until both signers agree', function () {
    const Chain = require('../types/chain');
    const k1 = new Key({ private: '71'.repeat(32) });
    const k2 = new Key({ private: '72'.repeat(32) });
    const beacon = new Beacon({
      regtest: false,
      mineOnStart: false,
      interval: 0,
      federationValidators: [k1.pubkey, k2.pubkey],
      federationThreshold: 2
    });
    beacon.key = k1;
    const empty = Chain.sidechain.stateDigest(beacon._registryState);
    const proposed = beacon.acceptNamespace({
      id: 'bitcoin',
      digest: 'cd'.repeat(32),
      interfaces: ['chain'],
      height: 0
    });
    assert.strictEqual(proposed.applied, false);
    assert.strictEqual(beacon.registry().namespaces.bitcoin, undefined);
    const one = beacon.signRegistry(proposed.id);
    assert.strictEqual(one.ok, true);
    assert.strictEqual(one.applied, false);
    assert.strictEqual(beacon.registry().namespaces.bitcoin, undefined);
    const proposal = beacon._registryProposals.get(proposed.id);
    const sig2 = k2.signSchnorr(Buffer.from(proposal.signing, 'utf8'), Beacon.FEDERATION_WITNESS_TAG);
    const two = beacon.submitRegistrySignature(proposed.id, k2.pubkey, Buffer.from(sig2).toString('hex'));
    assert.strictEqual(two.applied, true);
    assert.strictEqual(beacon.registry().namespaces.bitcoin.digest, 'cd'.repeat(32));
    const epoch = beacon._mergeSidechainIntoEpoch({ clock: 1, height: 1, blockHash: 'aa'.repeat(32) });
    assert.strictEqual(epoch.contracts.kind, 'FabricRegistry');
    assert.notStrictEqual(epoch.contracts.stateDigest, empty);
  });
});
