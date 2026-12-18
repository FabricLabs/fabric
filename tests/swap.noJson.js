'use strict';

/**
 * The V1 swap pipeline carries no JSON: typed bodies, typed signing bytes, typed ids. This test
 * scans the V1 files for JSON calls. JSON stays at the Hub HTTP edge, the CLN RPC adapter and
 * debug strings only.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const V1_FILES = [
  'types/body.js',
  'types/signatureScheme.js',
  'types/layout.js',
  'types/swap/bodies.js',
  'types/settlement.js'
];

describe('V1 swap pipeline: no JSON', function () {
  for (const file of V1_FILES) {
    it(`${file} has no JSON calls and no canonical JSON`, function () {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/JSON\.(parse|stringify)/.test(source), 'JSON.parse / JSON.stringify');
      assert.ok(!/stableStringify|fabricCanonicalJson|jsonSafe/.test(source), 'canonical JSON');
    });
  }

  it('no swap body layout uses a hex or base64 string field', function () {
    const bodies = require('../types/swap/bodies');
    for (const body of Object.values(bodies.BODIES)) {
      for (const f of body.schema) {
        assert.ok(/^(u8|u16|u32|i32|u64|bytes32|bytes|string|enum|list|sig)$/.test(f.type), `${body.name}.${f.name}`);
        if (f.type === 'string') assert.ok(/invoice|text/i.test(f.name), `${body.name}.${f.name} may not be a string`);
      }
    }
  });
});
