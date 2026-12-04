'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const Message = require('../types/message');
const Key = require('../types/key');
const Program = require('../types/program');
const { executeScript } = require('../functions/machineStackOpcodes');
const { verifyBodyHash } = require('../functions/fabricMessageCollection');
const {
  parseScript,
  scriptMessage,
  runCli,
  runInputs
} = require('../functions/fabricRun');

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

describe('@fabric/core/functions/fabricRun', function () {
  it('takes the OP_IF 1 branch, pushes a, and still reaches OP_CHECKSIG', function () {
    const parsed = parseScript(BRANCH);
    assert.strictEqual(parsed.ok, true);
    const ran = executeScript(parsed.steps, {});
    assert.strictEqual(ran.ok, false);
    assert.match(ran.error, /OP_CHECKSIG/);
    assert.strictEqual(ran.trace.length, 1);
    assert.ok(Buffer.isBuffer(ran.trace[0]));
    assert.strictEqual(ran.trace[0].toString('utf8'), 'a');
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
    const marker = Buffer.from('fabric-verify-message');
    const push = Buffer.concat([Buffer.from([marker.length]), marker]).toString('hex');
    assert.strictEqual(extension.bytecode, push);
    const literal = Program.from({ language: 'fabric-opcodes', source: 'OP_PUSH ' + marker.toString('hex') });
    literal.compile();
    assert.strictEqual(extension.bytecode, literal.bytecode);
    assert.notStrictEqual(extension.programHash, literal.programHash);
    assert.notStrictEqual(extension.bytecode, 'ba');

    const ranLines = executeScript(fromLines.steps, {});
    const ranInline = executeScript(fromInline.steps, {});
    assert.strictEqual(ranLines.ok, ranInline.ok);
    assert.strictEqual(ranLines.error, ranInline.error);
  });

  it('uses the verified script tip after a signature result is discarded', function () {
    const pub = new Key().public.encodeCompressed('hex');
    for (const [suffix, ok] of [['', false], [' OP_DROP OP_TRUE', true]]) {
      const message = scriptMessage(parseScript('OP_CHECKSIG ' + pub + suffix));
      const ran = executeScript(parseScript('OP_VERIFY_MESSAGE').steps, { message });
      assert.strictEqual(ran.tip.ok, ok);
      assert.strictEqual(ran.tip.signature, 'absent');
    }
  });

  it('rejects a missing OP_ENDIF at parse time', function () {
    const parsed = parseScript('OP_IF 1\nOP_PUSH a\n');
    assert.strictEqual(parsed.ok, false);
    assert.match(parsed.error, /OP_ENDIF/);
  });

  it('prints a parent-linked log for OP_CHECKSIG and round-trips the frame', async function () {
    const key = new Key();
    const pub = key.public.encodeCompressed('hex');
    const parsed = parseScript('OP_CHECKSIG <' + pub + '>');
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
    const stdin = Readable.from(['OP_CHECKSIG ' + pub + '\n']);
    const code = await runCli([VERIFIER], { stdin, stdout: io.stdout, stderr: io.stderr });
    assert.strictEqual(code, 0, io.stderr.text());
    const text = io.stdout.text();
    assert.match(text, /GenericMessage  FabricScript/);
    assert.match(text, new RegExp('OP_CHECKSIG ' + pub));
    assert.match(text, /OP_CHECKSIG  pubkey ok  signature absent/);
    assert.match(text, /unsigned/);
    const hashes = text.match(/^   hash    ([0-9a-f]{64})$/gm).map((line) => line.trim().split(/\s+/).pop());
    const parents = text.match(/^   parent  (\S+)$/gm).map((line) => line.trim().split(/\s+/).pop());
    assert.strictEqual(parents[0], 'genesis');
    assert.strictEqual(parents[1], hashes[0]);
  });

  it('reports a bad pubkey as pubkeyOk false and exits 0', async function () {
    const parsed = parseScript('OP_CHECKSIG ' + '11'.repeat(32));
    const ran = executeScript(parsed.steps, {});
    assert.strictEqual(ran.ok, true, ran.error);
    assert.strictEqual(ran.report.pubkeyOk, false);
    assert.ok(Buffer.isBuffer(ran.tip));

    const io = memoryIo();
    const { Readable } = require('stream');
    const stdin = Readable.from(['OP_CHECKSIG ' + '11'.repeat(32) + '\n']);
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
      child.stdin.end('OP_CHECKSIG ' + pub + '\n');
    });
  });
});
