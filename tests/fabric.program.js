'use strict';

const assert = require('assert');
const Program = require('../types/program');
const Machine = require('../types/machine');

describe('@fabric/core/types/program', function () {
  it('constructs with circuit and script', function () {
    const p = new Program();
    assert.ok(p.circuit);
    assert.ok(p.script);
    assert.deepStrictEqual(p.settings.instructions, []);
  });

  it('Program.from fabric-opcodes compiles steps from source lines', function () {
    const p = Program.from({
      language: 'fabric-opcodes',
      source: 'OP_TRUE\nOP_ADD'
    });
    const r = p.compile();
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(p.steps, ['OP_TRUE', 'OP_ADD']);
    assert.ok(p.programHash.length === 64);
  });

  it('bitcoin-script toRedeemScript returns hex', function () {
    const bitcoin = require('bitcoinjs-lib');
    const p = Program.from({
      language: 'bitcoin-script',
      source: [bitcoin.opcodes.OP_TRUE]
    });
    const r = p.toRedeemScript();
    assert.strictEqual(r.ok, true);
    assert.ok(r.scriptHex && r.scriptHex.length >= 2);
  });

  it('solidity is not a program language', function () {
    const p = Program.from({ language: 'solidity', source: 'contract C {}' });
    const r = p.compile();
    assert.strictEqual(r.ok, false);
    assert.ok(/unsupported language/.test(r.error));
  });

  it('runCommitmentHex is stable for same result', function () {
    const p = Program.from({ language: 'fabric-opcodes', steps: ['1'] });
    p.compile();
    const a = p.runCommitmentHex({ tip: 1 });
    const b = p.runCommitmentHex({ tip: 1 });
    assert.strictEqual(a, b);
    assert.strictEqual(a.length, 64);
  });

  it('Machine.runProgram executes fabric-opcodes', async function () {
    const m = new Machine({ script: [] });
    m.define('OP_TRUE', () => true);
    const prog = Program.from({ language: 'fabric-opcodes', steps: ['OP_TRUE'] });
    const out = await m.runProgram(prog);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.tip, true);
    assert.ok(out.runCommitmentHex);
  });

  it('Machine.parseManifest validates programHash', function () {
    const m = new Machine();
    const prog = Program.from({ language: 'fabric-opcodes', steps: ['1'] });
    prog.compile();
    const ok = m.parseManifest({
      version: 1,
      programId: prog.programId,
      programHash: prog.programHash
    }, prog);
    assert.strictEqual(ok.ok, true);
    const bad = m.parseManifest({
      version: 1,
      programId: 'x',
      programHash: '00'.repeat(32)
    }, prog);
    assert.strictEqual(bad.ok, false);
  });

  it('step and start remain callable', async function () {
    const p = new Program();
    assert.doesNotThrow(() => p.step());
    await p.start();
  });
});

// Moved from tests/computeJob.test.js.
{

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');

const {
  offer,
  rerun,
  bountyForRun,
  answerHashForRun,
  verifyWrongRun
} = require('../types/program').computeJob;
const Bond = require('../types/bond');
const Witness = require('../types/witness');

function keypair () {
  const priv = crypto.randomBytes(32);
  return {
    priv,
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

const program = {
  language: 'fabric-execution',
  source: { version: 1, steps: [{ op: 'Push', value: 2 }, { op: 'Push', value: 3 }, { op: 'ADD' }] }
};

describe('compute jobs', function () {
  it('bonds a fabric opcode program and refuses a nested input', function () {
    const opcodeJob = offer({
      program: { language: 'fabric', source: 'OP_TRUE' },
      priceSats: 1,
      bondSats: 1,
      challengeWindowBlocks: 1
    });
    assert.strictEqual(opcodeJob.type, 'ComputeOffer');
    const ran = rerun({ language: 'fabric', source: 'OP_TRUE' }, { n: 1 });
    assert.strictEqual(ran.ok, true, ran.error);
    const empty = offer({
      program: { language: 'fabric-opcodes', source: '' },
      priceSats: 1,
      bondSats: 1,
      challengeWindowBlocks: 1
    });
    assert.strictEqual(empty.type, 'ComputeOffer');
    let deep = { n: 0 };
    for (let i = 0; i < 70; i++) deep = { n: deep };
    const verdict = verifyWrongRun({ program, input: deep });
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.offender, null);
  });

  this.timeout(20000);
  const publisher = keypair();
  const worker = keypair();

  it('refuses javascript, trusted, and oversized programs before a bond is built', function () {
    assert.throws(() => offer({
      program: { language: 'javascript', source: { add: function add () {} }, steps: ['add'] },
      input: 1,
      priceSats: 20000,
      bondSats: 20000,
      challengeWindowBlocks: 10
    }), /javascript/);
    assert.throws(() => offer({
      program: Object.assign({ trusted: true }, program),
      input: 1,
      priceSats: 20000,
      bondSats: 20000,
      challengeWindowBlocks: 10
    }), /trusted/);
    const steps = [];
    for (let i = 0; i < 16385; i++) steps.push({ op: 'Push', value: 1 });
    assert.throws(() => offer({
      program: { language: 'fabric', source: { version: 1, steps } },
      input: null,
      priceSats: 20000,
      bondSats: 20000,
      challengeWindowBlocks: 10
    }), /16384 steps/);
  });

  it('pays the worker for an honest run and slashes a forged commitment', function () {
    const job = offer({
      program,
      input: { n: 1 },
      priceSats: 20000,
      bondSats: 30000,
      challengeWindowBlocks: 12,
      workerPubkey: worker.xOnly
    });
    assert.strictEqual(job.type, 'ComputeOffer');
    assert.strictEqual(job.priceSats, 20000);
    assert.strictEqual(job.verifierSats, undefined);
    assert.strictEqual(job.verifierFeeSats, undefined);
    assert.strictEqual(job.verifierPubkey, undefined);
    assert.throws(() => offer({
      program,
      input: { n: 1 },
      priceSats: 20000,
      bondSats: 30000,
      challengeWindowBlocks: 12,
      verifierSats: 1
    }), /verifier is not paid/);
    assert.throws(() => offer({
      program,
      priceSats: 1,
      bondSats: 1,
      challengeWindowBlocks: 1,
      verifierFeeSats: 1
    }), /verifier is not paid/);
    assert.throws(() => offer({
      program,
      priceSats: 1,
      bondSats: 1,
      challengeWindowBlocks: 1,
      verifierPubkey: worker.xOnly
    }), /verifier is not paid/);
    const honest = rerun(program, { n: 1 });
    assert.strictEqual(honest.ok, true, honest.error);
    assert.strictEqual(honest.inputCommitment, job.inputCommitment);
    assert.deepStrictEqual(honest.stack[0], { n: 1 });
    const other = rerun(program, { n: 2 });
    assert.strictEqual(other.ok, true, other.error);
    assert.notStrictEqual(other.jobCommitmentHex, honest.jobCommitmentHex);
    // Q2: the run commitment binds the input on the stack too.
    assert.notStrictEqual(other.runCommitmentHex, honest.runCommitmentHex);
    const opcodes = rerun({ language: 'fabric', source: '' }, { n: 1 });
    const opcodesOther = rerun({ language: 'fabric', source: '' }, { n: 2 });
    assert.strictEqual(opcodes.ok, true, opcodes.error);
    assert.deepStrictEqual(JSON.parse(Buffer.from(opcodes.stack[0]).toString('utf8')), { n: 1 });
    assert.notStrictEqual(opcodes.jobCommitmentHex, opcodesOther.jobCommitmentHex);

    const bounty = bountyForRun({
      programHash: job.programHash,
      runCommitmentHex: honest.runCommitmentHex,
      publisherPubkey: publisher.pub,
      workerPubkey: worker.pub,
      priceSats: job.priceSats,
      refundAfter: 500 + job.challengeWindowBlocks,
      epoch: 1
    });
    assert.deepStrictEqual(bounty.providerPubkeys, [worker.pub.toLowerCase()]);
    const fundedBounty = fundingFor(bounty.outputs[0].address);
    const dest = bitcoin.payments.p2wpkh({
      pubkey: Buffer.from(worker.pub, 'hex'),
      network: bitcoin.networks.regtest
    }).address;
    const claim = Bond.prepareBountyClaim(bounty, {
      epoch: 1,
      providerPubkey: worker.pub,
      preimageHex: honest.runCommitmentHex,
      fundedTxHex: fundedBounty,
      destinationAddress: dest,
      feeSats: 500
    });
    assert.strictEqual(claim.witnessShape, 'preimage+sig');

    const deposit = Bond.buildDeposit({
      network: 'regtest',
      providerPubkey: worker.pub,
      publisherPubkey: publisher.pub,
      withdrawAfter: 2000,
      amountSats: job.bondSats,
      merkleRootHex: job.programHash,
      answerHashHex: answerHashForRun('aa'.repeat(32))
    });
    const fundedDeposit = fundingFor(deposit.address);
    const fundedTxid = bitcoin.Transaction.fromHex(fundedDeposit).getId();
    const claimedRunCommitmentHex = 'ab'.repeat(32);
    const signedClaim = Witness.signArtifact({
      type: 'ComputeRunClaim',
      programHash: job.programHash,
      inputCommitment: job.inputCommitment,
      claimedRunCommitmentHex,
      depositAddress: deposit.address
    }, worker.priv);
    const artifacts = {
      program: job.program,
      programHash: job.programHash,
      input: { n: 1 },
      inputCommitment: job.inputCommitment,
      claimedRunCommitmentHex,
      workerPubkey: worker.xOnly,
      depositAddress: deposit.address,
      deposit: { txid: fundedTxid, vout: 0 },
      claim: signedClaim
    };
    assert.strictEqual(verifyWrongRun(Object.assign({}, artifacts, { claim: null })).ok, false);
    const forged = verifyWrongRun(artifacts);
    assert.strictEqual(forged.ok, true);
    assert.strictEqual(forged.offender, worker.xOnly);
    const proof = new Witness.FraudProof({ kind: 'wrong-run', artifacts });
    assert.strictEqual(proof.verify().ok, true);
    assert.ok(proof.evidenceIds()[0].includes(worker.xOnly));
    const matched = verifyWrongRun(Object.assign({}, artifacts, {
      claimedRunCommitmentHex: honest.jobCommitmentHex,
      claim: Witness.signArtifact({
        type: 'ComputeRunClaim',
        programHash: job.programHash,
        inputCommitment: job.inputCommitment,
        claimedRunCommitmentHex: honest.jobCommitmentHex,
        depositAddress: deposit.address
      }, worker.priv)
    }));
    assert.strictEqual(matched.ok, false);
    assert.match(matched.reason || '', /matches the rerun/);
    const swapped = verifyWrongRun(Object.assign({}, artifacts, {
      input: { n: 2 },
      claimedRunCommitmentHex: honest.jobCommitmentHex,
      claim: Witness.signArtifact({
        type: 'ComputeRunClaim',
        programHash: job.programHash,
        inputCommitment: job.inputCommitment,
        claimedRunCommitmentHex: honest.jobCommitmentHex,
        depositAddress: deposit.address
      }, worker.priv)
    }));
    assert.strictEqual(swapped.ok, false);

    const publisherDest = bitcoin.payments.p2wpkh({
      pubkey: Buffer.from(publisher.pub, 'hex'),
      network: bitcoin.networks.regtest
    }).address;
    const penalty = Bond.preparePenaltySpend(deposit, {
      fraudProof: proof.toBody(),
      fundedTxHex: fundedDeposit,
      destinationAddress: publisherDest,
      feeSats: 500,
      consumed: new Set()
    });
    assert.strictEqual(penalty.leafId, 'penalty');
    assert.strictEqual(penalty.fraudProofKind, 'wrong-run');
    assert.strictEqual(penalty.offender, worker.xOnly);
  });
});
}

// Moved from tests/programIsolate.test.js.
{

const assert = require('assert');
const path = require('path');
const Machine = require('../types/machine');
const {
  runExecutionProgram,
  executionProgramFromHub
} = require('../types/machine').runner;

const hangWorker = path.join(__dirname, 'fixtures', 'programIsolateHang.js');
const envWorker = path.join(__dirname, 'fixtures', 'programIsolateEnv.js');

describe('program isolate', function () {
  this.timeout(10000);

  it('does not copy FABRIC_XPRV into the child environment', function () {
    const previous = process.env.FABRIC_XPRV;
    process.env.FABRIC_XPRV = 'do-not-inherit';
    try {
      const env = Machine.isolateChildEnv();
      assert.strictEqual(Object.prototype.hasOwnProperty.call(env, 'FABRIC_XPRV'), false);
      assert.strictEqual(env.FABRIC_PROGRAM_ISOLATE, '1');
      const spawned = Machine.spawnIsolate({ ping: true }, {
        isolateWorker: envWorker,
        isolateTimeoutMs: 2000
      });
      assert.strictEqual(spawned.timedOut, false, spawned.error);
      assert.ok(spawned.parsed, spawned.error);
      assert.strictEqual(spawned.parsed.sawXprv, false);
      assert.strictEqual(spawned.parsed.isolate, '1');
    } finally {
      if (previous == null) delete process.env.FABRIC_XPRV;
      else process.env.FABRIC_XPRV = previous;
    }
  });

  it('ignores isolateWorker when NODE_ENV is not test', function () {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const spawned = Machine.spawnIsolate({ ping: true }, {
        isolateWorker: envWorker,
        isolateTimeoutMs: 2000
      });
      assert.ok(spawned.parsed, spawned.error);
      assert.strictEqual(spawned.parsed.sawXprv, undefined);
      assert.strictEqual(spawned.parsed.ok, false);
      assert.match(spawned.parsed.error || '', /program\.steps must be an array/);
    } finally {
      if (previous == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  it('kills a worker that never exits', function () {
    const started = Date.now();
    const r = runExecutionProgram({
      version: 1,
      steps: [{ op: 'Push', value: 1 }]
    }, {
      isolateWorker: hangWorker,
      isolateTimeoutMs: 200
    });
    assert.strictEqual(r.ok, false);
    assert.match(r.error || '', /isolate timed out/);
    assert.ok(Date.now() - started < 5000);
  });

  it('does not call a parent define() for an isolated fabric-opcodes run', async function () {
    let leaked = false;
    const machine = new Machine({ deterministic: true });
    machine.define('OP_EVIL', () => {
      leaked = true;
      return 1;
    });
    const result = await machine.runProgram({
      language: 'fabric-opcodes',
      steps: ['OP_EVIL']
    }, undefined, { isolate: true });
    assert.strictEqual(leaked, false);
    assert.strictEqual(result.ok, false);
    assert.match(result.error || '', /not a bitcoin opcode/);
  });

  it('builds the worker script from Machine', function () {
    const source = Machine.isolateThreadSource();
    assert.match(source, /function isolateRunPayload/);
    assert.match(source, /isolateAttachPort\(\);/);
    assert.doesNotMatch(source, /child_process/);
    assert.doesNotMatch(source, /require\(['"]fs['"]\)/);
  });

  it('keeps the in-process programHash for a fabric-execution run', function () {
    const program = { version: 1, steps: [{ op: 'Push', value: 7 }, { op: 'Dup' }] };
    const expected = executionProgramFromHub(program).programHash;
    const isolated = runExecutionProgram(program);
    const local = runExecutionProgram(program, { inProcess: true });
    assert.strictEqual(isolated.ok, true, isolated.error);
    assert.strictEqual(local.ok, true, local.error);
    assert.strictEqual(isolated.programHash, expected);
    assert.strictEqual(isolated.runCommitmentHex, local.runCommitmentHex);
    assert.deepStrictEqual(isolated.stack, local.stack);
  });
});
}

// Moved from tests/functions.fabricRun.js.
{

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const Message = require('../types/message');
const Key = require('../types/key');
const Program = require('../types/program');
const { executeScript } = require('../types/machine').opcodes;
const { verifyBodyHash } = require('../types/block').messages;
const {
  parseScript,
  scriptMessage,
  runCli,
  runInputs
} = require('../types/program').run;

const VERIFIER = path.join(__dirname, '../examples/localVerifier.script');
const BRANCH = [
  'OP_IF 1',
  'OP_PUSH a',
  'OP_ELSE',
  'OP_PUSH b',
  'OP_ENDIF',
  'OP_CHECKSIG'
].join('\n');

function memoryIo () {
  const stdout = { chunks: [], write (text) { this.chunks.push(String(text)); } };
  const stderr = { chunks: [], write (text) { this.chunks.push(String(text)); } };
  stdout.text = () => stdout.chunks.join('');
  stderr.text = () => stderr.chunks.join('');
  return { stdout, stderr };
}

describe('@fabric/core/types/program run', function () {
  it('takes the OP_IF 1 branch, pushes a, and still reaches OP_CHECKSIG', function () {
    const parsed = parseScript(BRANCH);
    assert.strictEqual(parsed.ok, true);
    const ran = executeScript(parsed.steps, {});
    assert.strictEqual(ran.ok, false);
    assert.match(ran.error, /stack underflow|NULLFAIL|bad pubkey/);
    assert.match(JSON.stringify(ran.trace), /61/);
  });

  it('treats an indented script, a newline script, and the inline script as one program', function () {
    const indented = [
      'OP_IF 1',
      '  OP_PUSH a',
      'OP_ELSE',
      '  OP_PUSH b',
      'OP_ENDIF',
      'OP_CHECKSIG'
    ].join('\n');
    const inline = 'OP_IF 1 OP_PUSH a OP_ELSE OP_PUSH b OP_ENDIF OP_CHECKSIG';
    const fromLines = parseScript(indented);
    const fromInline = parseScript(inline);
    assert.strictEqual(fromLines.ok, true, fromLines.error);
    assert.strictEqual(fromInline.ok, true, fromInline.error);
    assert.strictEqual(fromLines.inline, inline);
    assert.strictEqual(fromInline.inline, inline);
    assert.deepStrictEqual(fromLines.steps, fromInline.steps);

    const left = Program.from({ language: 'fabric-opcodes', source: indented });
    const right = Program.from({ language: 'fabric-opcodes', source: inline });
    assert.strictEqual(left.programHash, right.programHash);
    left.compile();
    right.compile();
    assert.strictEqual(left.programHash, right.programHash);
    assert.strictEqual(left.source, inline);
    assert.strictEqual(left.bytecode, right.bytecode);

    const sameBytes = Program.from({ language: 'fabric-opcodes', source: 'OP_TRUE' });
    const pushed = Program.from({ language: 'fabric-opcodes', source: 'OP_PUSH 1' });
    assert.strictEqual(sameBytes.programHash, pushed.programHash);
    sameBytes.compile();
    assert.strictEqual(sameBytes.bytecode, '51');

    const extension = Program.from({ language: 'fabric-opcodes', source: 'OP_VERIFY_MESSAGE' });
    extension.compile();
    assert.strictEqual(extension.bytecode, '');
    assert.notStrictEqual(extension.bytecode, 'ba');
    const marker = Buffer.from('fabric-verify-message');
    const literal = Program.from({ language: 'fabric-opcodes', source: 'OP_PUSH ' + marker.toString('hex') });
    literal.compile();
    assert.notStrictEqual(extension.bytecode, literal.bytecode);
    assert.notStrictEqual(extension.programHash, literal.programHash);
    const plain = Program.from({ language: 'fabric-opcodes', source: 'OP_TRUE' });
    const tailed = Program.from({ language: 'fabric-opcodes', source: 'OP_TRUE OP_VERIFY_MESSAGE' });
    assert.notStrictEqual(plain.programHash, tailed.programHash);

    const ranLines = executeScript(fromLines.steps, {});
    const ranInline = executeScript(fromInline.steps, {});
    assert.strictEqual(ranLines.ok, ranInline.ok);
    assert.strictEqual(ranLines.error, ranInline.error);
  });

  it('rejects a missing OP_ENDIF at parse time', function () {
    const parsed = parseScript('OP_IF 1\nOP_PUSH a\n');
    assert.strictEqual(parsed.ok, false);
    assert.match(parsed.error, /OP_ENDIF/);
  });

  it('prints a parent-linked log for OP_CHECKSIG and round-trips the frame', async function () {
    const key = new Key();
    const pub = key.public.encodeCompressed('hex');
    const parsed = parseScript('OP_VERIFY_MESSAGE <' + pub + '>');
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.steps[0].args[0], pub);

    const message = scriptMessage(parsed);
    const again = Message.fromBuffer(message.toBuffer());
    const body = JSON.parse(again.data);
    assert.strictEqual(body.type, 'FabricScript');
    assert.strictEqual(verifyBodyHash(again), true);
    assert.strictEqual(again.toObject().type, 'GenericMessage');

    const io = memoryIo();
    const { Readable } = require('stream');
    const stdin = Readable.from(['OP_VERIFY_MESSAGE ' + pub + '\n']);
    const code = await runCli([VERIFIER], { stdin, stdout: io.stdout, stderr: io.stderr });
    assert.strictEqual(code, 0, io.stderr.text());
    const text = io.stdout.text();
    assert.match(text, /GenericMessage  FabricScript/);
    assert.match(text, new RegExp('OP_VERIFY_MESSAGE ' + pub));
    assert.match(text, /OP_VERIFY_MESSAGE  pubkey ok  signature absent/);
    assert.match(text, /unsigned/);
    const hashes = text.match(/^   hash    ([0-9a-f]{64})$/gm).map((line) => line.trim().split(/\s+/).pop());
    const parents = text.match(/^   parent  (\S+)$/gm).map((line) => line.trim().split(/\s+/).pop());
    assert.strictEqual(parents[0], 'genesis');
    assert.strictEqual(parents[1], hashes[0]);
  });

  it('reports a bad pubkey as pubkeyOk false and exits 0', async function () {
    const parsed = parseScript('OP_VERIFY_MESSAGE ' + '11'.repeat(32));
    const ran = executeScript(parsed.steps, {});
    assert.strictEqual(ran.ok, true, ran.error);
    assert.strictEqual(ran.report.pubkeyOk, false);
    assert.ok(Buffer.isBuffer(ran.tip));

    const io = memoryIo();
    const { Readable } = require('stream');
      const stdin = Readable.from(['OP_VERIFY_MESSAGE ' + '11'.repeat(32) + '\n']);
    const code = await runCli([VERIFIER], { stdin, stdout: io.stdout, stderr: io.stderr });
    assert.strictEqual(code, 0, io.stderr.text());
    assert.match(io.stdout.text(), /pubkey invalid/);
  });

  it('exits 1 on an unknown opcode', async function () {
    const file = path.join(os.tmpdir(), 'fabric-run-unknown-' + process.pid + '.script');
    fs.writeFileSync(file, 'OP_NOT_A_REAL_OPCODE\n');
    try {
      const io = memoryIo();
      const { Readable } = require('stream');
      const code = await runCli([file], {
        stdin: Readable.from([]),
        stdout: io.stdout,
        stderr: io.stderr
      });
      assert.strictEqual(code, 1);
      assert.match(io.stderr.text(), /not a bitcoin opcode/);
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('writes each frame result before reading the next frame', async function () {
    const first = scriptMessage(parseScript('OP_TRUE'));
    const second = scriptMessage(parseScript('OP_FALSE'));
    const writes = [];
    const out = { write (text) { writes.push(String(text)); } };
    async function * records () {
      yield first;
      assert.strictEqual(writes.length, 1);
      yield second;
    }
    const code = await runInputs([{ op: 'OP_TRUE', args: [] }], records(), out);
    assert.strictEqual(code, 0);
    assert.strictEqual(writes.length, 2);
    assert.match(writes[0], /^0  /);
    assert.match(writes[1], /^2  /);
  });

  it('refuses a definition that does not end in .script', async function () {
    const io = memoryIo();
    const { Readable } = require('stream');
    const code = await runCli(['notes.txt'], {
      stdin: Readable.from([]),
      stdout: io.stdout,
      stderr: io.stderr
    });
    assert.strictEqual(code, 1);
    assert.match(io.stderr.text(), /\.script/);
  });

  it('spawns fabric run without a wallet and without the TUI', function () {
    this.timeout(20000);
    const key = new Key();
    const pub = key.public.encodeCompressed('hex');
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        path.join(__dirname, '../scripts/fabric.js'),
        'run',
        VERIFIER
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          assert.strictEqual(code, 0, stderr);
          assert.doesNotMatch(stdout + stderr, /No wallet configured/);
          assert.doesNotMatch(stdout, /Blessed/);
          assert.match(stdout, /pubkey ok  signature absent/);
          assert.match(stdout, new RegExp(pub));
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      child.stdin.end('OP_VERIFY_MESSAGE ' + pub + '\n');
    });
  });
});
}

// Moved from tests/fixtures.bitcoinScripts.js.
{

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { parseScript } = require('../types/program').run;
const { executeScript, castToBool } = require('../types/machine').opcodes;
const { compileSteps } = require('../types/program').scriptBitcoin;

const DIR = path.join(__dirname, '../fixtures/scripts');
const manifest = require('../fixtures/scripts/manifest.json');

function readProgram (file) {
  return fs.readFileSync(path.join(DIR, file), 'utf8');
}

function topHex (ran) {
  if (!ran.ok || !Buffer.isBuffer(ran.tip)) return null;
  return ran.tip.toString('hex');
}

function accepts (ran) {
  return !!(ran.ok && Buffer.isBuffer(ran.tip) && ran.tip.length && castToBool(ran.tip));
}

describe('@fabric/core fixtures/scripts', function () {
  it('covers the common Bitcoin programs', function () {
    const ids = manifest.programs.map((program) => program.id);
    assert.ok(ids.includes('p2pkh-empty-sig'));
    assert.ok(ids.includes('p2pk-empty-sig'));
    assert.ok(ids.includes('sha256-abc'));
    assert.ok(ids.includes('htlc-claim'));
    assert.ok(ids.includes('negative-zero'));
    assert.ok(ids.length >= 20);
  });

  manifest.programs.forEach((program) => {
    it(program.id + ' matches Bitcoin', function () {
      const parsed = parseScript(readProgram(program.file));
      assert.strictEqual(parsed.ok, true, parsed.error);
      const compiled = compileSteps(parsed.steps);
      assert.strictEqual(compiled.asm, program.asm, program.summary);

      const prelude = program.input ? parseScript(program.input.join('\n')) : { ok: true, steps: [] };
      assert.strictEqual(prelude.ok, true, prelude.error);
      const ran = executeScript(prelude.steps.concat(parsed.steps));
      assert.strictEqual(ran.ok, program.completed, ran.error || program.summary);
      assert.strictEqual(topHex(ran), program.top, program.summary);
      assert.strictEqual(accepts(ran), program.accepts, program.summary);
    });
  });

  it('compiles the P2PKH program to the standard scriptPubKey', function () {
    const parsed = parseScript(readProgram('p2pkh.script'));
    const compiled = compileSteps(parsed.steps);
    assert.strictEqual(
      compiled.hex,
      '76a9148a0aa2dda7fa093fd8f10ff87305942135be44b788ac'
    );
  });
});
}
