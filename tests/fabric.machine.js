'use strict';

const assert = require('assert');
const playnet = require('../settings/playnet');
const OPCODES = require('../assets/opcodes');
const Machine = require('../types/machine');

describe('@fabric/core/types/machine', function () {
  describe('Machine', function () {
    it('is available from @fabric/core', function () {
      assert.equal(Machine instanceof Function, true);
    });

    it('allocates memory lazily, sized independently of the wire cap', function () {
      const { MACHINE_MAX_MEMORY, MAX_MEMORY_ALLOC, MACHINE_MEMORY_PAGE_SIZE, MAX_MESSAGE_SIZE } = require('../constants');
      assert.strictEqual(MACHINE_MAX_MEMORY, MAX_MEMORY_ALLOC * MACHINE_MEMORY_PAGE_SIZE);
      assert.ok(MACHINE_MAX_MEMORY < MAX_MEMORY_ALLOC * MAX_MESSAGE_SIZE);
      const machine = new Machine(false);
      assert.strictEqual(machine._memory, null, 'no buffer before first use');
      assert.strictEqual(Object.keys(machine).includes('_memory'), false);
      assert.strictEqual(machine.memory.length, MACHINE_MAX_MEMORY);
      assert.strictEqual(machine.memory, machine.memory, 'same buffer on later access');
      const replacement = Buffer.alloc(8);
      machine.memory = replacement;
      assert.strictEqual(machine.memory, replacement);
    });

    it('provides entropy on first sip', function () {
      const machine = new Machine(false);
      const sip = machine.sip();
      assert.ok(typeof sip === 'string');
      assert.ok(sip.length > 0);
    });

    it('provides entropy on first slurp', function () {
      const machine = new Machine(false);
      const slurp = machine.slurp();
      assert.ok(slurp);
      assert.ok(typeof slurp === 'string');
      assert.ok(slurp.length > 0);
    });

    it('provides the predicted entropy on first sip with seed', function () {
      const machine = new Machine({ key: { seed: playnet.key.seed } });
      const sip = machine.sip();
      assert.strictEqual(sip.length, 32);
      // Constructor consumes one 128-bit sip into `entropy`; this is the second sip from
      // Key’s deterministic bit stream (`fabric/key/bitgen/v1` + pubkeyhash-derived seed).
      assert.strictEqual(sip, '88b27944aebe8fad98c5ba8bcdf8189d');
    });

    it('provides the predicted entropy on first slurp with seed', function () {
      const machine = new Machine({ key: { seed: playnet.key.seed } });
      const slurp = machine.slurp();
      assert.ok(slurp);
      assert.strictEqual(slurp.length, 64);
      assert.strictEqual(slurp, '88b27944aebe8fad98c5ba8bcdf8189dadd9e35f2156c1c1024be43573b57ba5');
    });

    it('can compute a value', async function prove () {
      // TODO: use Fabric itself
      const machine = new Machine(false);
      // TODO: use Fabric instead of Machine
      machine.define('OP_TRUE', OPCODES.OP_TRUE);
      // fabric.push('OP_TRUE');
      machine.script.push('OP_TRUE');
      await machine.start();
      await machine.compute();
      await machine.stop();
      assert.ok(machine.stack.length >= 1);
    });

    it('can correctly sum two values', async function prove () {
      const machine = new Machine(false);
      machine.define('PUSH_2', function () { return 2; });
      machine.define('PUSH_3', function () { return 3; });
      machine.define('SUM_TWO', function () {
        const b = machine.stack.pop();
        const a = machine.stack.pop();
        return a + b;
      });
      machine.script.push('PUSH_2', 'PUSH_3', 'SUM_TWO');
      await machine.start();
      await machine.compute();
      await machine.stop();
      assert.strictEqual(machine.stack[machine.stack.length - 1], 5);
    });

    it('can correctly sum three values', async function prove () {
      const machine = new Machine(false);
      machine.define('PUSH_1', function () { return 1; });
      machine.define('PUSH_2', function () { return 2; });
      machine.define('PUSH_3', function () { return 3; });
      machine.define('SUM_THREE', function () {
        const c = machine.stack.pop();
        const b = machine.stack.pop();
        const a = machine.stack.pop();
        return a + b + c;
      });
      machine.script.push('PUSH_1', 'PUSH_2', 'PUSH_3', 'SUM_THREE');
      await machine.start();
      await machine.compute();
      await machine.stop();
      assert.strictEqual(machine.stack[machine.stack.length - 1], 6);
    });

    it('compileOpcodeContract accepts newline-delimited opcode bodies', function () {
      const machine = new Machine(false);
      const lines = machine.compileOpcodeContract('OP_DUP\nOP_HASH160\nP2P_CHAIN_SYNC_REQUEST');
      assert.deepStrictEqual(lines, ['OP_DUP', 'OP_HASH160', 'P2P_CHAIN_SYNC_REQUEST']);
    });

    it('compileOpcodeContract rejects unknown opcode symbols', function () {
      const machine = new Machine(false);
      assert.throws(() => machine.compileOpcodeContract('OP_TRUE\nOP_NOT_REAL'), /Unknown opcodes/);
    });

    it('does not run inherited or extra script properties', async function () {
      const machine = new Machine({ maxSteps: 1, maxStack: 2 });
      machine.define('OP_TRUE', function () { return true; });
      const script = ['OP_TRUE'];
      script.extra = 'OP_TRUE';
      machine.settings.script = script;
      await machine.compute();
      assert.strictEqual(machine.stack.length, 1);
      machine.settings.script = ['toString'];
      await assert.rejects(machine.compute(), /opcode not defined/);
      const inherited = [];
      Object.setPrototypeOf(inherited, { 0: 'OP_TRUE' });
      inherited.length = 1;
      machine.stack = [];
      machine.settings.script = inherited;
      await machine.compute();
      assert.strictEqual(machine.stack.length, 0);
    });

    it('stops the governor when compute rejects and nobody is listening', async function () {
      const machine = new Machine({ maxStack: 1, frequency: 0.02 });
      machine.define('PUSH', function () { return 1; });
      machine.settings.script = ['PUSH', 'PUSH'];
      await machine.start();
      const deadline = Date.now() + 500;
      while (machine.status !== 'STOPPED' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.strictEqual(machine.status, 'STOPPED');
    });

    it('stops the governor when compute rejects', async function () {
      const machine = new Machine({ maxStack: 1, frequency: 0.05 });
      machine.define('PUSH', function () { return 1; });
      machine.settings.script = ['PUSH', 'PUSH'];
      const failed = new Promise((resolve) => machine.once('error', resolve));
      await machine.start();
      const err = await failed;
      assert.match(String(err && err.message), /stack overflow/);
      assert.strictEqual(machine.status, 'STOPPED');
    });
  });
});

const normalizeOpcodeAllowList = Machine.normalizeOpcodeAllowList;
const opcodesFromGenesis = Machine.opcodesFromGenesis;
const assertStepsAllowed = Machine.assertStepsAllowed;

describe('opcodeAllowList', function () {
  it('normalizes and dedupes', function () {
    assert.deepStrictEqual(
      normalizeOpcodeAllowList([' OP_TRUE ', 'OP_TRUE', '', 'OP_ADD']),
      ['OP_TRUE', 'OP_ADD']
    );
  });

  it('opcodesFromGenesis prefers primitives.opcodes', function () {
    assert.deepStrictEqual(
      opcodesFromGenesis({
        primitives: { opcodes: ['OP_A'] },
        opcodes: ['OP_B']
      }),
      ['OP_A']
    );
    assert.deepStrictEqual(opcodesFromGenesis({ opcodes: ['OP_B'] }), ['OP_B']);
    assert.deepStrictEqual(opcodesFromGenesis({}), []);
  });

  it('assertStepsAllowed fails closed', function () {
    assert.strictEqual(assertStepsAllowed(['OP_TRUE'], ['OP_TRUE']).ok, true);
    const bad = assertStepsAllowed(['OP_TRUE'], ['OP_TRUE', 'OP_EVIL']);
    assert.strictEqual(bad.ok, false);
    assert.deepStrictEqual(bad.unknown, ['OP_EVIL']);
  });
});

const Program = require('../types/program');
const {
  runExecutionProgram,
  executionProgramFromHub
} = require('../types/machine').runner;

describe('executionProgramRunner / Machine fabric-execution', function () {
  it('runs Push/Dup/Pop/ADD on Machine stack', function () {
    const r = runExecutionProgram({
      version: 1,
      steps: [
        { op: 'Push', value: 2 },
        { op: 'PUSH', value: 3 },
        { op: 'ADD' },
        { op: 'Dup' }
      ]
    });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.stack[0], 5);
    assert.strictEqual(r.stack[1], 5);
    assert.ok(r.programHash);
    assert.ok(r.runCommitmentHex);
    assert.ok(r.program);
    const Transaction = require('../types/transaction');
    assert.strictEqual(r.runCommitmentHex, Transaction.fromRun(r).txid);
  });

  it('run commitment binds every stack item by type and value (Q2)', function () {
    const Transaction = require('../types/transaction');
    const txid = (stack) => Transaction.fromRun({ ok: true, accepts: true, programHash: 'aa'.repeat(32), stack, tip: stack[stack.length - 1] }).txid;
    const tip = 'done';
    assert.notStrictEqual(txid([{ pay: 'alice' }, tip]), txid([{ pay: 'mallory' }, tip]), 'objects differ');
    assert.notStrictEqual(txid([1, tip]), txid(['1', tip]), 'number vs string');
    assert.notStrictEqual(txid([[1, 2], tip]), txid(['1,2', tip]), 'array vs joined text');
    assert.notStrictEqual(txid([Buffer.from('ff', 'hex'), tip]), txid(['ff', tip]), 'bytes vs hex text');
    assert.strictEqual(txid([{ b: 1, a: 2 }, tip]), txid([{ a: 2, b: 1 }, tip]), 'canonical key order');
  });

  it('a Bitcoin Script run commits exactly as the earlier encoder did', function () {
    const Transaction = require('../types/transaction');
    // The encoder before typed stack items: String(item), bytes as hex, tip as-is.
    const before = (ran) => new Transaction({
      type: 'Run',
      programHash: ran.programHash,
      vm: {
        ok: ran.ok === true,
        accepts: ran.accepts === true,
        stack: ran.stack.map((i) => (Buffer.isBuffer(i) ? i.toString('hex') : String(i))),
        altstack: [],
        error: null,
        tip: ran.tip
      }
    }).txid;
    const runs = [
      { ok: true, accepts: true, programHash: 'aa'.repeat(32), scriptHex: '5151', stack: ['02', '0a'], tip: '0a' },
      { ok: true, accepts: true, programHash: 'aa'.repeat(32), scriptHex: '51', stack: [Buffer.from('ab', 'hex'), 'odd'], tip: { height: 1 } }
    ];
    for (const ran of runs) assert.strictEqual(Transaction.fromRun(ran).txid, before(ran));
  });

  it('content-addresses via Program.programHash', function () {
    const program = { version: 1, steps: [{ op: 'Push', value: 1 }] };
    const a = executionProgramFromHub(program).programHash;
    const b = executionProgramFromHub(program).programHash;
    assert.strictEqual(a, b);
    assert.strictEqual(runExecutionProgram(program).programHash, a);
  });

  it('Machine.runProgram delegates fabric-execution', async function () {
    const machine = new Machine({ deterministic: true });
    const out = await machine.runProgram({
      language: 'fabric-execution',
      source: {
        version: 1,
        steps: [{ op: 'Push', value: { hi: true } }]
      }
    });
    assert.strictEqual(out.ok, true, out.error);
    assert.deepStrictEqual(out.tip, { hi: true });
    assert.ok(out.runCommitmentHex);
  });

  it('rejects Ping FabricOpcode when resolver marks it', function () {
    const r = runExecutionProgram({
      steps: [{ op: 'FabricOpcode', fabricType: 'Ping' }]
    }, {
      resolveFabricEntry () {
        throw new Error('Ping is a transport keepalive, not an Execution program opcode');
      }
    });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /Ping/);
  });

  it('enforces Machine / genesis opcode allow-list on FabricOpcode steps', function () {
    const program = {
      version: 1,
      steps: [{ op: 'FabricOpcode', fabricType: 'ChatMessage' }]
    };
    const denied = runExecutionProgram(program, {
      allowedOpcodes: ['P2P_CHAT_MESSAGE'],
      resolveFabricEntry () {
        return { name: 'ChatMessage', opcodeDec: 0x67 };
      }
    });
    assert.strictEqual(denied.ok, false);
    assert.match(denied.error, /allow-list/i);

    const allowed = runExecutionProgram(program, {
      allowedOpcodes: ['ChatMessage'],
      resolveFabricEntry () {
        return { name: 'ChatMessage', opcodeDec: 0x67 };
      }
    });
    assert.strictEqual(allowed.ok, true, allowed.error);

    const fromGenesis = runExecutionProgram(program, {
      genesis: { primitives: { opcodes: ['OtherOnly'] } },
      resolveFabricEntry () {
        return { name: 'ChatMessage', opcodeDec: 0x67 };
      }
    });
    assert.strictEqual(fromGenesis.ok, false);
    assert.match(fromGenesis.error, /allow-list/i);
  });

  it('Program.compile fabric-execution requires steps', function () {
    const bad = Program.from({ language: 'fabric-execution', source: {} }).compile();
    assert.strictEqual(bad.ok, false);
  });

  it('applies Machine step limits and compiles isolated opcode source', async function () {
    const limited = new Machine({ maxSteps: 1 });
    const tooLong = await limited.runProgram({
      language: 'fabric-execution',
      source: { version: 1, steps: [{ op: 'Push', value: 1 }, { op: 'Push', value: 2 }] }
    });
    assert.strictEqual(tooLong.ok, false);
    assert.match(tooLong.error, /maxSteps/);
    const isolated = await new Machine().runProgram({
      language: 'fabric-opcodes',
      source: 'OP_UNDEFINED'
    }, null, { isolate: true });
    assert.strictEqual(isolated.ok, false);
    assert.match(String(isolated.error || ''), /opcode not defined|OP_UNDEFINED/);
  });
});
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const Key = require('../types/key');
const Contract = require('../types/contract');
const {
  observePayment,
  applyPaymentObservation
} = require('../types/contract');
const {
  buildExecutionRunOutput,
  computeExecutionRunCommitmentHex,
  computeFabricProgramRunFromExecution
} = require('../types/program');

describe('executionRunBridge / FabricProgramRun forward digest', function () {
  it('keeps legacy ExecutionRun digest stable', function () {
    const result = {
      ok: true,
      stepsExecuted: 2,
      trace: [{ pc: 0, op: 'Push' }],
      stack: [1]
    };
    const a = computeExecutionRunCommitmentHex('cid-1', result);
    const b = computeExecutionRunCommitmentHex('cid-1', result);
    assert.strictEqual(a, b);
    assert.strictEqual(a.length, 64);
  });

  it('buildExecutionRunOutput prefers FabricProgramRun when programHash set', function () {
    const programHash = crypto.createHash('sha256').update('prog').digest('hex');
    const result = { ok: true, stepsExecuted: 1, trace: [], stack: ['x'] };
    const out = buildExecutionRunOutput({
      contractId: 'cid-forward',
      programHash,
      result
    });
    assert.strictEqual(out.programHash, programHash);
    assert.ok(out.executionRunCommitmentHex);
    assert.ok(out.fabricProgramRunCommitmentHex);
    assert.notStrictEqual(out.executionRunCommitmentHex, out.fabricProgramRunCommitmentHex);
    assert.strictEqual(out.runCommitmentHex, out.fabricProgramRunCommitmentHex);
    assert.strictEqual(out.fabricProgramRun.kind, 'FabricProgramRun');
    assert.strictEqual(out.fabricProgramRun.runCommitmentHex, out.fabricProgramRunCommitmentHex);
    assert.strictEqual(
      computeFabricProgramRunFromExecution({ programHash, contractId: 'cid-forward', result }),
      out.fabricProgramRunCommitmentHex
    );
  });

  it('falls back to ExecutionRun digest without programHash', function () {
    const result = { ok: false, error: 'boom', trace: [], stack: [] };
    const out = buildExecutionRunOutput({ contractId: 'cid-legacy', result });
    assert.strictEqual(out.programHash, null);
    assert.strictEqual(out.runCommitmentHex, out.executionRunCommitmentHex);
    assert.strictEqual(out.fabricProgramRun, null);
  });
});

describe('Contract.observePayment / L1 payment', function () {
  const keys = [];
  before(function () {
    for (let i = 0; i < 3; i++) keys.push(new Key());
  });

  function fundTx (outputScript, valueSats) {
    const fund = new bitcoin.Transaction();
    fund.version = 2;
    fund.addInput(Buffer.alloc(32), 0);
    fund.addOutput(outputScript, BigInt(valueSats));
    return fund;
  }

  it('observes successful payment to contract address', function () {
    const contract = new Contract({
      network: 'regtest',
      validators: [keys[0].pubkey, keys[1].pubkey],
      threshold: 1,
      publisher: keys[0].pubkey
    });
    const address = contract.toAddress('regtest');
    const built = contract.toTaprootContract({ network: 'regtest' });
    const tx = fundTx(built.output, 50000);
    const obs = observePayment({
      tx: tx.toHex(),
      address,
      network: 'regtest',
      amountSats: 40000
    });
    assert.strictEqual(obs.ok, true);
    assert.strictEqual(obs.code, 'PAID');
    assert.strictEqual(obs.matchedSats, 50000);
    assert.ok(obs.txid);
  });

  it('fails when tx does not pay contract address', function () {
    const other = bitcoin.payments.p2wpkh({
      pubkey: Buffer.from(keys[2].pubkey, 'hex'),
      network: bitcoin.networks.regtest
    });
    const tx = fundTx(other.output, 10000);
    const contract = new Contract({
      network: 'regtest',
      validators: [keys[0].pubkey],
      threshold: 1,
      publisher: keys[0].pubkey
    });
    const obs = observePayment({
      tx: tx.toHex(),
      address: contract.toAddress('regtest'),
      network: 'regtest'
    });
    assert.strictEqual(obs.ok, false);
    assert.strictEqual(obs.code, 'NO_MATCH');
  });

  it('fails UNDERPAID when matched sats below amountSats', function () {
    const contract = new Contract({
      network: 'regtest',
      validators: [keys[0].pubkey],
      threshold: 1,
      publisher: keys[0].pubkey
    });
    const built = contract.toTaprootContract({ network: 'regtest' });
    const tx = fundTx(built.output, 1000);
    const obs = observePayment({
      tx,
      address: contract.toAddress('regtest'),
      network: 'regtest',
      amountSats: 5000
    });
    assert.strictEqual(obs.ok, false);
    assert.strictEqual(obs.code, 'UNDERPAID');
    assert.strictEqual(obs.matchedSats, 1000);
  });

  it('fails on missing / invalid tx', function () {
    assert.strictEqual(observePayment({ address: 'bcrt1qxx' }).code, 'MISSING_TX');
    assert.strictEqual(
      observePayment({ tx: 'zz', address: 'bcrt1qxx' }).code,
      'INVALID_TX'
    );
  });

  it('Contract#_handleBitcoinTransaction applies balances on success', function () {
    const contract = new Contract({
      network: 'regtest',
      validators: [keys[0].pubkey],
      threshold: 1,
      publisher: keys[0].pubkey,
      state: { balances: {}, payments: [] }
    });
    const built = contract.toTaprootContract({ network: 'regtest' });
    const tx = fundTx(built.output, 25000);
    const obs = contract._handleBitcoinTransaction(tx.toHex(), {
      network: 'regtest',
      amountSats: 10000
    });
    assert.strictEqual(obs.ok, true);
    assert.strictEqual(obs.applied, true);
    const addr = contract.toAddress('regtest');
    assert.strictEqual(contract._state.content.balances[addr].sats, 25000);
    assert.strictEqual(contract._state.content.payments.length, 1);
  });

  it('Contract#_handleBitcoinTransaction does not apply on failure', function () {
    const contract = new Contract({
      network: 'regtest',
      validators: [keys[0].pubkey],
      threshold: 1,
      publisher: keys[0].pubkey,
      state: { balances: {}, payments: [] }
    });
    const other = bitcoin.payments.p2wpkh({
      pubkey: Buffer.from(keys[1].pubkey, 'hex'),
      network: bitcoin.networks.regtest
    });
    const tx = fundTx(other.output, 9000);
    const obs = contract._handleBitcoinTransaction(tx.toHex(), { network: 'regtest' });
    assert.strictEqual(obs.ok, false);
    assert.strictEqual(obs.code, 'NO_MATCH');
    assert.deepStrictEqual(contract._state.content.payments || [], []);
  });

  it('applyPaymentObservation rejects failed observations', function () {
    assert.throws(
      () => applyPaymentObservation({}, { ok: false, code: 'NO_MATCH' }),
      /successful/
    );
  });
});

describe('program execution limits', function () {
  const { runExecutionProgram } = require('../types/machine').runner;

  it('keeps the receiver stack for an in-process run', async function () {
    const machine = new Machine();
    const out = await machine.runProgram({
      language: 'fabric-execution',
      source: { version: 1, steps: [{ op: 'Push', value: 7 }] }
    }, null, { inProcess: true });
    assert.strictEqual(out.ok, true, out.error);
    assert.strictEqual(machine.stack[machine.stack.length - 1], 7);
  });

  it('rejects a non-finite Push and a missing opcode resolution', function () {
    const nan = runExecutionProgram({
      version: 1,
      steps: [{ op: 'Push', value: NaN }]
    });
    assert.strictEqual(nan.ok, false);
    assert.match(nan.error, /non-finite/);
    const missing = runExecutionProgram({
      version: 1,
      steps: [{ op: 'FabricOpcode', name: 'Missing' }]
    }, { resolveFabricEntry () { return null; } });
    assert.strictEqual(missing.ok, false);
    assert.match(missing.error, /unresolved/);
  });

  it('treats a negative step cap as the default', function () {
    const out = runExecutionProgram({
      version: 1,
      steps: [{ op: 'Push', value: 1 }, { op: 'Push', value: 2 }]
    }, { inProcess: true, maxSteps: -1 });
    assert.strictEqual(out.ok, true, out.error);
  });

  it('applies a per-call step cap to a local opcode run', async function () {
    const machine = new Machine();
    machine.define('OP_TRUE', () => true);
    const out = await machine.runProgram({
      language: 'fabric-opcodes',
      source: ['OP_TRUE', 'OP_TRUE']
    }, null, { maxSteps: 1 });
    assert.strictEqual(out.ok, false);
    assert.match(out.error, /maxSteps/);
  });

  it('keeps constructor state and the small opcode helpers', function () {
    const machine = new Machine({ state: { contest: 'open' }, interval: 2, precision: 2 });
    assert.strictEqual(machine.state.contest, 'open');
    assert.strictEqual(machine.state.clock, 0);
    assert.strictEqual(machine.frequency, '0.50');
    assert.strictEqual(machine.validateCycle(0), false);
    assert.throws(() => Machine.fromObjectString(), /Must provide input/);
    const buffers = Machine.fromObjectString(JSON.stringify({
      0: [1, 2],
      1: { type: 'Buffer', data: [3] }
    }));
    assert.strictEqual(buffers.length, 2);
    machine.defineOpcode('OP_NOTE', () => 'noted');
    machine.defineBitcoinOpcode('OP_BIT', () => 1);
    machine.defineFabricOpcode('OP_FAB', () => 2);
    assert.strictEqual(typeof machine.known.OP_NOTE, 'function');
    machine.applyOperation({ op: 'add', path: '/mark', value: 1 });
    const committed = machine.commit();
    assert.ok(Array.isArray(committed));
    assert.strictEqual(machine.parseManifest(null).ok, false);
  });
});

// Moved from tests/fabric.vm.js.
{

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
    const flipped = Buffer.from(key.sig);
    flipped[flipped.length - 1] = 0x02;
    const otherType = Script.execute('OP_CHECKSIG', {
      kind: 'script',
      witness: [flipped.toString('hex'), pubHex],
      context: ctx
    });
    assert.strictEqual(otherType.ok, false);
    assert.match(otherType.error, /NULLFAIL/);
    const named = Script.execute('OP_CHECKSIG', {
      kind: 'script',
      witness: [flipped.toString('hex'), pubHex],
      context: Object.assign({ sighashType: 0x02 }, ctx)
    });
    assert.strictEqual(named.accepts, true, named.error);
  });

  it('counts and rejects disabled opcodes in an untaken branch', function () {
    const deadCat = Script.execute('OP_0 OP_IF OP_CAT OP_ENDIF OP_1', { kind: 'script' });
    assert.strictEqual(deadCat.ok, false);
    assert.match(deadCat.error, /disabled opcode/);
    const deadSuccess = Script.execute('OP_0 OP_IF OP_VER OP_ENDIF OP_0', { kind: 'tapscript' });
    assert.strictEqual(deadSuccess.accepts, true, deadSuccess.error);
    const unlocked = Script.execute('OP_1 OP_CHECKSEQUENCEVERIFY OP_1', {
      kind: 'script',
      context: { txVersion: 2, txSequence: 0xffffffff }
    });
    assert.strictEqual(unlocked.ok, false);
    assert.match(unlocked.error, /CHECKSEQUENCEVERIFY/);
    const version1 = Script.execute('OP_1 OP_CHECKSEQUENCEVERIFY OP_DROP', {
      kind: 'script',
      context: { txVersion: 1, txSequence: 1 }
    });
    assert.strictEqual(version1.ok, false);
    assert.match(version1.error, /CHECKSEQUENCEVERIFY/);
    const version2 = Script.execute('OP_1 OP_CHECKSEQUENCEVERIFY', {
      kind: 'script',
      context: { txVersion: 2, txSequence: 1 }
    });
    assert.strictEqual(version2.accepts, true, version2.error);
    assert.deepStrictEqual(version2.stack, ['01']);
    const verif = Script.execute('OP_0 OP_IF OP_VERIF OP_ENDIF OP_1', { kind: 'script' });
    assert.strictEqual(verif.ok, false);
    assert.match(verif.error, /bad opcode/);
    const vernotif = Script.execute('OP_0 OP_IF OP_VERNOTIF OP_ENDIF OP_1', { kind: 'tapscript' });
    assert.strictEqual(vernotif.ok, false);
    assert.match(vernotif.error, /bad opcode/);
    const oversized = Buffer.alloc(521, 0x11);
    const deadPush = Buffer.concat([
      Buffer.from([0x00, 0x63, 0x4d, 0x09, 0x02]),
      oversized,
      Buffer.from([0x68, 0x51])
    ]);
    const tooBig = Script.execute(deadPush, { kind: 'script' });
    assert.strictEqual(tooBig.ok, false);
    assert.match(tooBig.error, /520/);
    const tooBigTap = Script.execute(deadPush, { kind: 'tapscript' });
    assert.strictEqual(tooBigTap.ok, false);
    assert.match(tooBigTap.error, /520/);
    const nonMinimal = Script.execute(Buffer.from([0x4c, 0x01, 0x01]), { kind: 'tapscript' });
    assert.strictEqual(nonMinimal.ok, false);
    assert.match(nonMinimal.error, /non-minimal push/);
    const legacyNonMinimal = Script.execute(Buffer.from([0x4c, 0x01, 0x01]), { kind: 'script' });
    assert.strictEqual(legacyNonMinimal.accepts, true, legacyNonMinimal.error);
    const fat = Buffer.alloc(521, 0xab).toString('hex');
    const dropped = Script.execute('OP_DROP OP_1', { kind: 'script', witness: [fat] });
    assert.strictEqual(dropped.ok, false);
    assert.match(dropped.error, /520/);
    const droppedTap = Script.execute('OP_DROP OP_1', { kind: 'tapscript', witness: [fat] });
    assert.strictEqual(droppedTap.ok, false);
    assert.match(droppedTap.error, /520/);
    const resumed = Script.execute('OP_1', { kind: 'script', state: { stack: [fat], altstack: [] } });
    assert.strictEqual(resumed.ok, false);
    assert.match(resumed.error, /520/);
    const many = [];
    for (let i = 0; i < 1001; i++) many.push('01');
    const tall = Script.execute('OP_NOP', { kind: 'script', witness: many });
    assert.strictEqual(tall.ok, false);
    assert.match(tall.error, /stack overflow/);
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
    // Script stacks are bytes: the commitment is the same for hex and Buffer items.
    const Transaction = require('../types/transaction');
    const asBytes = Object.assign({}, honest.run, { stack: [Buffer.from('02', 'hex')], tip: Buffer.from('02', 'hex') });
    assert.strictEqual(Transaction.fromRun(asBytes).txid, honest.runCommitmentHex);
    assert.strictEqual(honest.runCommitmentHex, honest.run.transaction.txid);
    const partial = Contract.proposeBlock({
      parent: parent,
      producer: producer.xOnly,
      steps: 0
    });
    assert.strictEqual(partial.ok, false);
    const claimedRun = crypto.createHash('sha256').update(JSON.stringify(['03'])).digest('hex');
    const forgedPatches = honest.patches.map((patch) => {
      if (patch.path === '/stack') return { op: patch.op, path: patch.path, value: ['03'] };
      if (patch.path === '/runCommitmentHex') return { op: patch.op, path: patch.path, value: claimedRun };
      return patch;
    });
    const forged = { patches: forgedPatches };
    const verdict = Contract.verifyBlock({ parent: parent, block: forged });
    assert.strictEqual(verdict.ok, false);
    // Q1: the producer signed the forged block; only that key can be convicted.
    const claim = Contract.signBlock({ parent, block: forged, programHash: honest.run.programHash }, producer.priv);
    const unsigned = Contract.rejectBlock({ parent, block: forged, producer: publisher.xOnly, programHash: honest.run.programHash, claimedRunCommitmentHex: claimedRun, claim });
    assert.strictEqual(unsigned.ok, false, 'a claim by one key cannot convict another');
    const bare = Contract.rejectBlock({ parent, block: forged, producer: producer.xOnly, programHash: honest.run.programHash, claimedRunCommitmentHex: claimedRun });
    assert.strictEqual(bare.ok, false, 'an unsigned block convicts no one');
    assert.match(bare.reason, /not signed/);
    const otherHash = Contract.rejectBlock({ parent, block: forged, producer: producer.xOnly, programHash: 'bb'.repeat(32), claimedRunCommitmentHex: claimedRun, claim });
    assert.strictEqual(otherHash.ok, false, 'programHash is bound by the signature');
    const falseStack = { patches: honest.patches.map((patch) => patch.path === '/stack' ? { op: patch.op, path: patch.path, value: ['03'] } : patch) };
    const otherClaim = Contract.rejectBlock({
      parent,
      block: falseStack,
      producer: producer.xOnly,
      programHash: honest.run.programHash,
      claimedRunCommitmentHex: claimedRun,
      claim: Contract.signBlock({ parent, block: falseStack, programHash: honest.run.programHash }, producer.priv)
    });
    assert.strictEqual(otherClaim.ok, false, 'the claimed commitment must be the one on the block');
    assert.match(otherClaim.reason, /own run commitment/);
    // The signed programHash must be the replayed program's, not any label.
    const label = 'cc'.repeat(32);
    const labelled = Contract.rejectBlock({ parent, block: forged, producer: producer.xOnly, programHash: label, claimedRunCommitmentHex: claimedRun, claim: Contract.signBlock({ parent, block: forged, programHash: label }, producer.priv) });
    assert.strictEqual(labelled.ok, false);
    assert.match(labelled.reason, /parent program/);
    // A false stack signed with the honest commitment is still a wrong run.
    const sameCommit = Contract.rejectBlock({ parent, block: falseStack, producer: producer.xOnly, programHash: honest.run.programHash, claim: Contract.signBlock({ parent, block: falseStack, programHash: honest.run.programHash }, producer.priv) });
    assert.strictEqual(sameCommit.ok, true, sameCommit.reason);
    assert.strictEqual(sameCommit.evidence, 'wrong-run');
    const deposit = Bond.buildDeposit({
      network: 'regtest',
      providerPubkey: producer.pub,
      publisherPubkey: publisher.pub,
      withdrawAfter: 2000,
      amountSats: 30000,
      merkleRootHex: honest.run.programHash,
      answerHashHex: claimedRun
    });
    const funded = fundingFor(deposit.address);
    const fundedTxid = bitcoin.Transaction.fromHex(funded).getId();
    const fraud = Contract.rejectBlock({
      parent: parent,
      block: forged,
      claim,
      producer: producer.xOnly,
      programHash: honest.run.programHash,
      claimedRunCommitmentHex: claimedRun,
      depositAddress: deposit.address,
      deposit: { txid: fundedTxid, vout: 0 }
    });
    assert.strictEqual(fraud.ok, true, fraud.reason);
    assert.strictEqual(fraud.evidence, 'wrong-run');
    const proof = new Witness.FraudProof({
      kind: 'wrong-run',
      artifacts: {
        contractBlock: { parent: parent, block: forged, producer: producer.xOnly, claim },
        programHash: honest.run.programHash,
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
    const guarded = await Machine.run({
      language: 'fabric-opcodes',
      source: 'OP_0 OP_CONTRACT'
    }, { contract: echo });
    assert.strictEqual(guarded.ok, false);
    assert.strictEqual(echo.saw, true);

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
}

// Moved from tests/machine.payload.test.js.
{

const assert = require('assert');
const Machine = require('../types/machine');

function run (payload, host) {
  return Machine.runPayload(payload, host);
}

describe('Machine.runPayload isolate interpreter', function () {
  it('runs every execution step and reports the failures', function () {
    const ok = run({
      steps: [
        { op: ' push ', value: 2 },
        { op: 'PUSH', value: 3 },
        { op: 'add' },
        { op: 'dup' },
        { op: 'POP' },
        { op: 'Push', value: null },
        { op: 'Push', value: true },
        { op: 'Push', value: 'x' },
        { op: 'Push', value: [] },
        { op: 'Push', value: {} },
        { op: 'Push', value: Object.create(null) }
      ]
    });
    assert.strictEqual(ok.ok, true, ok.error);
    assert.ok(ok.stack.includes(5));
    assert.strictEqual(ok.stack.includes(null), true);
    assert.strictEqual(ok.tip && typeof ok.tip, 'object');

    const seeded = run({
      steps: [{ op: 'Pop' }],
      options: { seedValue: 9, maxSteps: 0, maxStack: 0, maxTrace: 0, maxDepth: 0 }
    });
    assert.strictEqual(seeded.ok, true, seeded.error);
    assert.strictEqual(seeded.tip, null);

    const empty = run({ program: { steps: [] } });
    assert.strictEqual(empty.ok, true);
    assert.strictEqual(empty.tip, null);

    assert.match(run(null).error, /program\.steps must be an array/);
    assert.match(run({ steps: 'no' }).error, /program\.steps must be an array/);
    assert.match(run({
      steps: [{ op: 'Push', value: 1 }, { op: 'Push', value: 2 }],
      options: { maxSteps: 1 }
    }).error, /maxSteps/);
    assert.match(run({ steps: [null] }).error, /invalid step/);
    assert.match(run({ steps: [{ op: 'Push' }] }).error, /Push requires value/);
    assert.match(run({ steps: [{ op: 'Push', value: undefined }] }).error, /unsupported value type/);
    assert.match(run({ steps: [{ op: 'Push', value: Symbol('s') }] }).error, /unsupported value type/);
    assert.match(run({ steps: [{ op: 'Push', value: function () {} }] }).error, /unsupported value type/);
    assert.match(run({ steps: [{ op: 'Push', value: 1n }] }).error, /unsupported value type/);
    assert.match(run({ steps: [{ op: 'Push', value: Infinity }] }).error, /non-finite/);
    assert.match(run({ steps: [{ op: 'Push', value: new Date() }] }).error, /non-plain/);
    assert.match(run({
      steps: [{ op: 'Push', value: { a: { b: 1 } } }],
      options: { maxDepth: 1 }
    }).error, /max nesting depth/);
    assert.match(run({ steps: [{ op: 'Push', value: [Infinity] }] }).error, /non-finite/);
    assert.match(run({ steps: [{ op: 'Pop' }] }).error, /stack underflow/);
    assert.match(run({ steps: [{ op: 'Dup' }] }).error, /stack underflow/);
    assert.match(run({ steps: [{ op: 'ADD' }] }).error, /stack underflow/);
    assert.match(run({
      steps: [
        { op: 'Push', value: 'a' },
        { op: 'Push', value: 1 },
        { op: 'ADD' }
      ]
    }).error, /ADD requires two finite numbers/);
    assert.match(run({ steps: [{ op: 'Nope' }] }).error, /unknown op/);
    assert.match(run({
      steps: [{ op: 'Push', value: 1 }, { op: 'Push', value: 2 }],
      options: { maxStack: 1 }
    }).error, /stack overflow/);

    const truncated = run({
      steps: [
        { op: 'Push', value: 1 },
        { op: 'Push', value: 2 },
        { op: 'Push', value: 3 }
      ],
      options: { maxTrace: 1 }
    });
    assert.strictEqual(truncated.ok, true, truncated.error);
    assert.ok(truncated.trace.some((row) => row.truncated));
  });

  it('resolves FabricOpcode and DelegationSignRequest', function () {
    const plain = run({
      steps: [{ op: 'FabricOpcode', fabricType: '  Chat  ', fabricOpcode: 12 }]
    });
    assert.strictEqual(plain.ok, true, plain.error);
    assert.strictEqual(plain.tip.name, 'Chat');
    assert.strictEqual(plain.tip.opcodeDec, 12);

    const unknown = run({ steps: [{ op: 'fabricopcode', fabricType: '   ', fabricOpcode: 'nope' }] });
    assert.strictEqual(unknown.ok, true, unknown.error);
    assert.strictEqual(unknown.tip.name, 'Unknown');
    assert.strictEqual(unknown.tip.opcodeDec, null);

    const resolved = run({
      steps: [{
        op: 'FabricOpcode',
        resolved: { name: 'Chat', opcodeDec: 4, stability: 'stable', encoding: 'raw', notes: 'n' }
      }],
      options: { useResolvedEntries: true, allowedOpcodes: ['Chat'] }
    });
    assert.strictEqual(resolved.ok, true, resolved.error);
    assert.strictEqual(resolved.tip.stability, 'stable');

    const hosted = run({
      steps: [{ op: 'FabricOpcode', fabricType: 'Chat' }]
    }, {
      resolveFabricEntry () {
        return { name: 'Chat', opcodeDec: 8, stability: null, encoding: null, notes: null };
      }
    });
    assert.strictEqual(hosted.tip.opcodeDec, 8);

    assert.match(run({
      steps: [{ op: 'FabricOpcode', resolved: { name: 'Ping' } }],
      options: { useResolvedEntries: true }
    }).error, /keepalive/);
    assert.match(run({
      steps: [{ op: 'FabricOpcode', resolved: { name: 'Pong' } }],
      options: { useResolvedEntries: true }
    }).error, /keepalive/);
    assert.match(run({
      steps: [{ op: 'FabricOpcode', fabricType: 'Chat' }],
      options: { allowedOpcodes: ['Other'] }
    }).error, /allow-list/);
    assert.match(run({
      steps: [{ op: 'FabricOpcode' }]
    }, { resolveFabricEntry () { return null; } }).error, /unresolved/);
    assert.match(run({ steps: [{ op: 'FabricOpcode', resolved: 'nope' }] }, {
      resolveFabricEntry () { return 'nope'; }
    }).error, /unresolved/);

    const signed = run({
      steps: [{ op: 'delegationsignrequest', envelope: { purpose: 'sign', n: 1 } }]
    });
    assert.strictEqual(signed.ok, true, signed.error);
    assert.strictEqual(signed.tip.kind, 'DelegationSignRequest');
    assert.match(run({ steps: [{ op: 'DelegationSignRequest' }] }).error, /requires envelope/);
    assert.match(run({
      steps: [{ op: 'DelegationSignRequest', envelope: new Date() }]
    }).error, /non-plain/);
  });

  it('runs opcode scripts only when they are empty or refused', function () {
    const empty = run({ kind: 'fabric-opcodes', steps: [], seedValue: 1 });
    assert.strictEqual(empty.ok, true, empty.error);
    assert.strictEqual(empty.tip, 1);

    assert.match(run({ kind: 'fabric-opcodes', steps: ['A', 'B'], maxSteps: 1 }).error, /maxSteps/);
    assert.match(run({
      kind: 'fabric-opcodes',
      steps: ['OP_TRUE'],
      allowedOpcodes: ['NOPE']
    }).error, /allow-list/);
    assert.match(run({
      kind: 'fabric-opcodes',
      steps: ['OP_TRUE'],
      allowedOpcodes: ['OP_TRUE']
    }).error, /not defined \(fail closed/);
    assert.match(run({ kind: 'fabric-opcodes', steps: ['OP_TRUE'] }).error, /opcode not defined: OP_TRUE/);
    const bare = run({ kind: 'fabric-opcodes' });
    assert.strictEqual(bare.ok, true, bare.error);
    assert.strictEqual(bare.tip, null);
  });

  it('answers isolate messages and attaches a port', function () {
    const posted = [];
    Machine._isolateReplyTo({
      port: { postMessage (msg) { posted.push(['port', msg.tip]); } }
    }, { tip: 1 });
    Machine._isolateReplyTo({
      reply (msg) { posted.push(['reply', msg.tip]); }
    }, { tip: 2 });
    Machine._isolateReplyTo(null, { tip: 3 });
    assert.deepStrictEqual(posted, [['port', 1], ['reply', 2]]);

    const direct = [];
    Machine._isolateOnMessage({ steps: [{ op: 'Push', value: 4 }] }, (result) => {
      direct.push(result.tip);
    });
    const replied = [];
    Machine._isolateOnMessage({
      payload: { steps: [] },
      reply (result) { replied.push(result.ok); }
    });
    const thrown = [];
    const bad = {};
    Object.defineProperty(bad, 'steps', { get () { throw new Error('boom'); } });
    Machine._isolateOnMessage(bad, (result) => thrown.push(result.error));
    assert.deepStrictEqual(direct, [4]);
    assert.deepStrictEqual(replied, [true]);
    assert.match(thrown[0], /boom/);

    const scopeMessages = [];
    const previous = global.self;
    global.self = {
      postMessage (msg) { scopeMessages.push(msg.tip); }
    };
    try {
      Machine._isolateAttachPort();
      assert.strictEqual(typeof global.self.onmessage, 'function');
      global.self.onmessage({ data: { steps: [{ op: 'Push', value: 6 }] } });
    } finally {
      if (previous === undefined) delete global.self;
      else global.self = previous;
    }
    assert.deepStrictEqual(scopeMessages, [6]);

    const resolved = require.resolve('worker_threads');
    const cached = require.cache[resolved];
    const parentPosts = [];
    const listeners = [];
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports: {
        parentPort: {
          on (event, fn) { listeners.push({ event, fn }); },
          postMessage (msg) { parentPosts.push(msg); }
        }
      }
    };
    try {
      Machine._isolateAttachPort();
      assert.strictEqual(listeners[0].event, 'message');
      listeners[0].fn({ payload: { steps: [{ op: 'Push', value: 7 }] } });
      listeners[0].fn({
        port: { postMessage (msg) { parentPosts.push(['via-port', msg.tip]); } },
        payload: { steps: [{ op: 'Push', value: 8 }] }
      });
      require.cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        get exports () { throw new Error('worker_threads unavailable'); }
      };
      Machine._isolateAttachPort();
    } finally {
      if (cached) require.cache[resolved] = cached;
      else delete require.cache[resolved];
    }
    assert.strictEqual(parentPosts[0].tip, 7);
    assert.deepStrictEqual(parentPosts[1], ['via-port', 8]);
    assert.strictEqual(parentPosts.length, 2);
  });

  it('rejects non-finite numbers before an isolate payload is built', function () {
    const program = { steps: [{ op: 'Push', value: 1 }] };
    const finite = Machine._prepareExecutionIsolate({
      steps: [{ op: 'Push', value: 1 }],
      bag: { n: 2, arr: [3, { z: 4 }] }
    }, { seedValue: 1, maxSteps: 4, allowedOpcodes: ['OP_TRUE'] });
    assert.strictEqual(finite.failure, null);
    assert.strictEqual(finite.payload.options.seedValue, 1);

    const nan = Machine._prepareExecutionIsolate(Object.assign({}, program, { note: NaN }));
    assert.match(nan.failure.error, /non-finite/);
    const seeded = Machine._prepareExecutionIsolate(program, { seedValue: Infinity });
    assert.match(seeded.failure.error, /non-finite/);
    const nested = Machine._prepareExecutionIsolate(Object.assign({}, program, { bag: { arr: [NaN] } }));
    assert.match(nested.failure.error, /non-finite/);
  });
});
}
