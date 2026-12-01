'use strict';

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
