'use strict';

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');

const Script = require('../types/script');
const Simplicity = require('../types/simplicity');
const Contract = require('../types/contract');
const Policy = require('../types/policy');
const Bond = require('../types/bond');
const Witness = require('../types/witness');

function ecdsa () {
  const priv = Buffer.alloc(32, 7);
  const pub = Buffer.from(secp256k1.getPublicKey(priv, true));
  const sighash = crypto.createHash('sha256').update('fabric-vm-sighash').digest();
  const compact = secp256k1.sign(sighash, priv);
  const der = Buffer.from(secp256k1.Signature.fromBytes(compact).toBytes('der'));
  const sig = Buffer.concat([der, Buffer.from([0x01])]);
  return { pub: pub, sig: sig, sighash: sighash };
}

function schnorrKey () {
  const priv = Buffer.alloc(32, 9);
  const pub = Buffer.from(schnorr.getPublicKey(priv));
  const sighash = crypto.createHash('sha256').update('fabric-vm-tap-sighash').digest();
  const sig = Buffer.from(schnorr.sign(sighash, priv));
  return { pub: pub, sig: sig, sighash: sighash };
}

function keypair () {
  const priv = crypto.randomBytes(32);
  return {
    priv: priv,
    pub: Buffer.from(secp256k1.getPublicKey(priv, true)).toString('hex'),
    xOnly: Buffer.from(schnorr.getPublicKey(priv)).toString('hex')
  };
}

function fundingFor (address, sats = 50000n) {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.addInput(crypto.randomBytes(32), 0);
  tx.addOutput(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest), sats);
  return tx.toHex();
}

describe('Fabric VM', function () {
  it('runs script under Bitcoin mainnet limits', function () {
    const limits = Script.mainnet;
    assert.strictEqual(limits.maxScriptSize, 10000);
    assert.strictEqual(limits.maxStackSize, 1000);
    assert.strictEqual(limits.maxOpsPerScript, 201);
    assert.strictEqual(limits.maxElementSize, 520);
    const oversized = Buffer.alloc(limits.maxScriptSize + 1, 0x51);
    const rejected = Script.execute(oversized, { kind: 'script' });
    assert.strictEqual(rejected.ok, false);
    assert.match(rejected.error, /10000 bytes/);
    const within = Buffer.alloc(limits.maxScriptSize, 0x51);
    const counted = Script.execute(within, { kind: 'script' });
    assert.strictEqual(counted.ok, false);
    assert.match(counted.error, /opcode limit/);
  });

  it('matches bitcoinjs bytes and Bitcoin Script stack rules', function () {
    const asm = 'OP_DUP OP_HASH160 00 OP_EQUAL';
    const ours = Script.compileBytes(asm);
    const theirs = Buffer.from(bitcoin.script.fromASM(asm));
    assert.strictEqual(ours.toString('hex'), theirs.toString('hex'));
    const cat = Script.execute('OP_CAT', { kind: 'script' });
    assert.strictEqual(cat.ok, false);
    assert.match(cat.error, /disabled opcode/);
    const extra = Script.execute('OP_1 OP_1', { kind: 'script' });
    assert.strictEqual(extra.accepts, true);
    assert.strictEqual(extra.clean, false);
    const clean = Script.execute('OP_1 OP_1', { kind: 'script', cleanStack: true });
    assert.strictEqual(clean.accepts, false);
    const one = Script.debug('OP_1 OP_1', { kind: 'script' });
    assert.strictEqual(one.completed, false);
    assert.strictEqual(one.pc, 1);
    assert.deepStrictEqual(one.stack, ['01']);
    const added = Script.execute('OP_1 OP_1 OP_ADD', { kind: 'script' });
    assert.strictEqual(added.accepts, true);
    assert.deepStrictEqual(added.stack, ['02']);
  });

  it('checks an ECDSA signature and consumes the CHECKMULTISIG dummy', function () {
    const key = ecdsa();
    const ctx = { sighash: key.sighash };
    const sigHex = key.sig.toString('hex');
    const pubHex = key.pub.toString('hex');
    const checked = Script.execute('OP_CHECKSIG', {
      kind: 'script',
      witness: [sigHex, pubHex],
      context: ctx
    });
    assert.strictEqual(checked.accepts, true, checked.error);
    const multi = Script.execute('OP_1 ' + pubHex + ' OP_1 OP_CHECKMULTISIG', {
      kind: 'script',
      witness: ['', sigHex],
      context: ctx
    });
    assert.strictEqual(multi.accepts, true, multi.error);
    const bare = Script.execute(Buffer.from([0xba]), { kind: 'script' });
    assert.strictEqual(bare.ok, false);
  });

  it('runs tapscript with Schnorr, CHECKSIGADD, OP_SUCCESS, and a clean stack', function () {
    const key = schnorrKey();
    const pub = key.pub.toString('hex');
    const sig = key.sig.toString('hex');
    const ctx = { sighash: key.sighash };
    const checked = Script.execute('OP_CHECKSIG', {
      kind: 'tapscript',
      witness: [sig, pub],
      context: ctx
    });
    assert.strictEqual(checked.accepts, true, checked.error);
    assert.strictEqual(checked.clean, true);
    const added = Script.execute('OP_0 ' + sig + ' ' + pub + ' OP_CHECKSIGADD', {
      kind: 'tapscript',
      context: ctx
    });
    assert.strictEqual(added.accepts, true, added.error);
    assert.deepStrictEqual(added.stack, ['01']);
    const success = Script.execute('OP_VER OP_RETURN', { kind: 'tapscript' });
    assert.strictEqual(success.accepts, true, success.error);
    const legacyVer = Script.execute('OP_VER', { kind: 'script' });
    assert.strictEqual(legacyVer.ok, false);
    const minimal = Script.execute('OP_2 OP_IF OP_1 OP_ELSE OP_0 OP_ENDIF', { kind: 'tapscript' });
    assert.strictEqual(minimal.ok, false);
    assert.match(minimal.error, /MINIMALIF/);
    const multi = Script.execute('OP_0 OP_0 OP_CHECKMULTISIG', { kind: 'tapscript' });
    assert.strictEqual(multi.ok, false);
    assert.match(multi.error, /disabled in tapscript/);
    const dirty = Script.execute('OP_1 OP_1', { kind: 'tapscript' });
    assert.strictEqual(dirty.accepts, false);
    const leaf = Policy.buildScriptLeaf({ script: Script.compileBytes('OP_1') });
    assert.strictEqual(leaf.kind, 'script');
    assert.ok(leaf.script.length > 0);
  });

  it('accepts a Simplicity term only when the Bit Machine matches the denotation', function () {
    const bit = { '+': ['1', '1'] };
    const unit = { op: 'unit', type: '1' };
    const iden = { op: 'iden', type: '1' };
    const bad = Simplicity.check({
      op: 'comp',
      s: { op: 'unit', type: '1' },
      t: { op: 'iden', type: bit }
    });
    assert.strictEqual(bad.ok, false);
    const jet = Simplicity.check({ op: 'jet' });
    assert.strictEqual(jet.ok, false);
    assert.match(jet.error, /jet/);
    const program = {
      op: 'comp',
      s: { op: 'pair', s: { op: 'iden', type: bit }, t: { op: 'unit', type: bit } },
      t: {
        op: 'case',
        s: { op: 'injr', left: '1', term: { op: 'unit', type: { '*': ['1', '1'] } } },
        t: { op: 'injl', right: '1', term: { op: 'unit', type: { '*': ['1', '1'] } } }
      }
    };
    const left = Simplicity.run(program, { tag: 'L', value: null });
    assert.strictEqual(left.ok, true, left.error);
    assert.strictEqual(left.value.tag, 'R');
    const right = Simplicity.run(program, { tag: 'R', value: null });
    assert.strictEqual(right.ok, true, right.error);
    assert.strictEqual(right.value.tag, 'L');
    assert.notStrictEqual(left.commitment, right.commitment);
  });

  it('lets a Contract subclass call the on-chain interpreter', async function () {
    class MyContract extends Contract {
      programKind () { return 'tapscript'; }
      programSource () { return 'OP_1'; }
    }
    const contract = new MyContract({});
    const stepped = contract.step();
    assert.strictEqual(stepped.completed, true);
    assert.strictEqual(stepped.accepts, true);
    const again = contract.interpret();
    assert.strictEqual(again.clean, true);
    const compiled = Contract.compileProgram({ kind: 'tapscript', source: 'OP_1' });
    assert.strictEqual(compiled.leaf.script.toString('hex'), Script.compileBytes('OP_1').toString('hex'));
    assert.deepStrictEqual(Contract.layers, { l1: 'bitcoin', l2: 'channel', l3: 'contract' });
    const channel = contract.openChannel();
    assert.ok(channel.machine);
    assert.strictEqual(channel.settings.contractId, contract.id || null);
    const watched = await channel.watch();
    assert.strictEqual(watched.ok, true);
    const failed = await channel.watch(null, {
      program: { language: 'bitcoin-script', source: 'OP_0' }
    });
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(failed.enforcement.published, false);
    assert.ok(contract._state.content.violations.length >= 1);
    const Circuit = require('../types/circuit');
    const passed = channel.garble({ language: 'script', source: 'OP_1' });
    assert.ok(passed instanceof Circuit);
    const custom = new Circuit({ garbled: true });
    const garbled = channel.garble({ source: 'OP_1' }, {
      garble: function garble () { return custom; }
    });
    assert.strictEqual(garbled, custom);
  });

  it('rejects a forged contract stack and slashes the bond', function () {
    this.timeout(20000);
    const producer = keypair();
    const publisher = keypair();
    const parent = {
      version: 1,
      clock: 0,
      content: {
        kind: 'script',
        scriptHex: Script.compileBytes('OP_1 OP_1 OP_ADD').toString('hex'),
        stack: [],
        altstack: [],
        pc: 0,
        transactions: []
      }
    };
    const honest = Contract.proposeBlock({
      parent: parent,
      producer: producer.xOnly,
      transactions: [{ id: 't1' }]
    });
    assert.strictEqual(honest.ok, true, honest.error);
    assert.strictEqual(honest.message.type, 'SIDECHAIN_STATE_PATCH');
    assert.deepStrictEqual(honest.stack, ['02']);
    assert.strictEqual(honest.runCommitmentHex, honest.run.transaction.txid);
    const forgedPatches = honest.patches.map((patch) => {
      if (patch.path === '/stack') return { op: patch.op, path: patch.path, value: ['03'] };
      return patch;
    });
    const forged = { patches: forgedPatches };
    const verdict = Contract.verifyBlock({ parent: parent, block: forged });
    assert.strictEqual(verdict.ok, false);
    const claimedRun = crypto.createHash('sha256').update(JSON.stringify(['03'])).digest('hex');
    const deposit = Bond.buildDeposit({
      network: 'regtest',
      providerPubkey: producer.pub,
      publisherPubkey: publisher.pub,
      withdrawAfter: 2000,
      amountSats: 30000,
      merkleRootHex: honest.runCommitmentHex,
      answerHashHex: claimedRun
    });
    const funded = fundingFor(deposit.address);
    const fundedTxid = bitcoin.Transaction.fromHex(funded).getId();
    const fraud = Contract.rejectBlock({
      parent: parent,
      block: forged,
      producer: producer.xOnly,
      programHash: honest.runCommitmentHex,
      claimedRunCommitmentHex: claimedRun,
      depositAddress: deposit.address,
      deposit: { txid: fundedTxid, vout: 0 }
    });
    assert.strictEqual(fraud.ok, true, fraud.reason);
    assert.strictEqual(fraud.evidence, 'wrong-run');
    const proof = new Witness.FraudProof({
      kind: 'wrong-run',
      artifacts: {
        contractBlock: { parent: parent, block: forged, producer: producer.xOnly },
        programHash: honest.runCommitmentHex,
        workerPubkey: producer.xOnly,
        claimedRunCommitmentHex: claimedRun,
        depositAddress: deposit.address,
        deposit: { txid: fundedTxid, vout: 0 }
      }
    });
    assert.strictEqual(proof.verify().ok, true, proof.verify().reason);
    const penalty = Bond.preparePenaltySpend(deposit, {
      fraudProof: proof.toBody(),
      fundedTxHex: funded,
      destinationAddress: bitcoin.payments.p2wpkh({
        pubkey: Buffer.from(publisher.pub, 'hex'),
        network: bitcoin.networks.regtest
      }).address,
      feeSats: 500,
      consumed: new Set()
    });
    assert.strictEqual(penalty.fraudProofKind, 'wrong-run');
    const fed = new (require('../types/federation'))({
      consensus: { validators: [producer.xOnly, publisher.xOnly] }
    });
    assert.strictEqual(fed.nextExecutor(), null);
    const RoundRobin = require('../types/roundRobin');
    assert.strictEqual(fed.nextExecutor(new RoundRobin()), producer.xOnly);
    assert.throws(() => fed.proposeChange({ summary: 'early' }), /not started/);
    fed.start();
    const edge = fed.openChannel();
    assert.ok(edge.machine);
    assert.strictEqual(fed.mpcSurface().channels.length, 1);
    const proposal = fed.proposeChange({ summary: 'house rules', proposedBy: producer.xOnly });
    assert.strictEqual(proposal.status, 'open');
    assert.strictEqual(proposal.message.type, 'CONTRACT_MESSAGE');
    const Message = require('../types/message');
    const proposalBody = Message.tryParseLegacyBody(proposal.message);
    assert.strictEqual(proposalBody.ok, true);
    assert.strictEqual(proposalBody.value.type, 'ContractModificationProposal');
    const posted = fed.broadcastTransaction({ changes: { note: 'inside the rules' } });
    const postedBody = Message.tryParseLegacyBody(posted.message);
    assert.strictEqual(postedBody.ok, true);
    assert.strictEqual(postedBody.value.type, 'ContractTransaction');
    assert.strictEqual(fed._state.content.note, 'inside the rules');
    assert.throws(() => fed.broadcastTransaction({ changes: { validators: [] } }), /proposal/);
    assert.strictEqual(fed.castVote(proposal.id, 'yes', producer.xOnly).status, 'open');
    assert.strictEqual(fed.castVote(proposal.id, 'yes', publisher.xOnly).status, 'adopted');
  });

  it('binds a tapscript run onto a leaf', async function () {
    const Machine = require('../types/machine');
    const ran = await Machine.run({
      language: 'tapscript',
      source: 'OP_1'
    });
    assert.strictEqual(ran.ok, true, ran.error);
    const leaf = Machine.toScriptLeaf(ran);
    assert.ok(leaf.script);
    const tip = Machine.bindRun({ content: {}, clock: 1 }, ran);
    assert.strictEqual(tip.content.program.programHash, ran.programHash);
    assert.strictEqual(tip.content.program.runCommitmentHex, ran.runCommitmentHex);
    assert.strictEqual(ran.signature, null);
    assert.strictEqual(ran.runCommitmentHex, ran.transaction.txid);
    const parsed = bitcoin.Transaction.fromHex(ran.transaction.toBitcoin().toHex());
    assert.strictEqual(parsed.getId(), ran.runCommitmentHex);
  });

  it('signs a run commitment and calls the contract from one opcode', async function () {
    const Machine = require('../types/machine');
    const Key = require('../types/key');
    const key = new Key({ private: '11'.repeat(32) });
    const signed = await Machine.run({ language: 'tapscript', source: 'OP_1' }, { key: key });
    assert.strictEqual(signed.ok, true, signed.error);
    assert.strictEqual(signed.signature, signed.transaction.signature);
    assert.strictEqual(signed.transaction.verify(key), true);
    assert.strictEqual(signed.runCommitmentHex, signed.transaction.txid);

    class Echo extends Contract {
      interpret () {
        this.saw = true;
        return { ok: true, stack: ['01'] };
      }
    }
    const echo = new Echo();
    const called = await Machine.run({
      language: 'fabric-opcodes',
      source: 'OP_1 OP_CONTRACT'
    }, { contract: echo, key: key });
    assert.strictEqual(called.ok, true, called.error);
    assert.strictEqual(echo.saw, true);
    assert.strictEqual(called.contractCall.method, 'interpret');
    echo.commit();
    assert.strictEqual(echo.transaction.txid, called.runCommitmentHex);

    const second = await Machine.run({
      language: 'fabric-opcodes',
      source: 'OP_CONTRACT interpret OP_VERIFY_MESSAGE'
    }, { contract: echo });
    assert.strictEqual(second.ok, false);
    assert.match(second.error, /one Fabric opcode/);

    const bytes = await Machine.run({ language: 'bitcoin-script', source: 'OP_CONTRACT' });
    assert.strictEqual(bytes.ok, false);
    assert.throws(() => require('../types/program').scriptBitcoin.compileSteps([
      { op: 'OP_CONTRACT', args: [] }
    ]), /not a script byte/);
  });

  it('stores fabric and script as the language names', function () {
    const Program = require('../types/program');
    const opcodes = Program.from({ language: 'fabric-opcodes', source: 'OP_TRUE' });
    const execution = Program.from({ language: 'fabric-execution', source: { steps: [] } });
    const script = Program.from({ language: 'bitcoin-script', source: 'OP_1' });
    const named = Program.from({ language: 'fabric', source: 'OP_TRUE' });
    assert.strictEqual(opcodes.language, 'fabric');
    assert.strictEqual(opcodes.fabricForm, 'opcodes');
    assert.strictEqual(execution.language, 'fabric');
    assert.strictEqual(execution.fabricForm, 'execution');
    assert.strictEqual(script.language, 'script');
    assert.strictEqual(named.language, 'fabric');
    assert.strictEqual(named.fabricForm, 'opcodes');
    const Circuit = require('../types/circuit');
    const circuit = new Circuit();
    circuit.fromGates([{ op: 'ID', inputs: [0], outputs: [1] }]);
    const garbled = circuit.garble(circuit);
    assert.ok(garbled instanceof Circuit);
    assert.notStrictEqual(garbled, circuit);
    assert.strictEqual(garbled.garbled, true);
  });
});
