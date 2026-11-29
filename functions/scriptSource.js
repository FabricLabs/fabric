'use strict';

/**
 * `.script` text. Indentation, newlines, and spaces are the same program.
 * The hashed form is one line, single spaces, pushes written as `OP_PUSH`.
 *
 * @module functions/scriptSource
 * @see docs/PROGRAM.md
 */

/**
 * Opcodes that take the next token when it is not itself an opcode.
 * `OP_PUSH` always takes the next token.
 * @type {Set<string>}
 */
const OPTIONAL_IMMEDIATE = new Set([
  'OP_IF',
  'OP_NOTIF',
  'OP_CHECKSIG',
  'OP_CHECKSIGVERIFY'
]);

/**
 * Strip one pair of angle brackets around a single token.
 * @param {string} token
 * @returns {string}
 */
function stripBrackets (token) {
  const text = String(token);
  if (text.length >= 2 && text.charAt(0) === '<' && text.charAt(text.length - 1) === '>') {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function tokensOf (text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const tokens = [];
  for (let i = 0; i < lines.length; i++) {
    const cut = lines[i].split('#')[0];
    const parts = cut.trim().split(/\s+/).filter(Boolean);
    for (let j = 0; j < parts.length; j++) {
      const token = stripBrackets(parts[j]);
      if (token) tokens.push(token);
    }
  }
  return tokens;
}

/**
 * @param {{ op: string, args: Array<string> }} step
 * @returns {string}
 */
function instructionOf (step) {
  const args = step.args || [];
  return args.length ? step.op + ' ' + args.join(' ') : step.op;
}

/**
 * Standard inline form. This is what a program hashes.
 * @param {Array<{ op: string, args: Array<string> }>} steps
 * @returns {string}
 */
function inlineScript (steps) {
  return (steps || []).map(instructionOf).join(' ');
}

/**
 * Parse one `.script` document. Newlines, indentation, and an inline line
 * are the same program. A bare value is `OP_PUSH`. A missing `OP_ENDIF`
 * is a parse error.
 * @param {string} text
 * @returns {{ ok: true, script: string, inline: string, steps: Array<{ op: string, args: Array<string> }>, instructions: string[] }|{ ok: false, error: string }}
 */
function parseScript (text) {
  const tokens = tokensOf(text);
  const steps = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (!raw.toUpperCase().startsWith('OP_')) {
      steps.push({ op: 'OP_PUSH', args: [raw] });
      continue;
    }
    const op = raw.toUpperCase();
    const args = [];
    const next = tokens[i + 1];
    const nextIsOpcode = next != null && next.toUpperCase().startsWith('OP_');
    if (op === 'OP_PUSH') {
      if (next == null || nextIsOpcode) return { ok: false, error: 'OP_PUSH requires a value' };
      args.push(next);
      i += 1;
    } else if (OPTIONAL_IMMEDIATE.has(op) && next != null && !nextIsOpcode) {
      args.push(next);
      i += 1;
    }
    if (op === 'OP_IF' || op === 'OP_NOTIF') {
      depth += 1;
    } else if (op === 'OP_ELSE') {
      if (depth === 0) return { ok: false, error: 'OP_ELSE without OP_IF' };
    } else if (op === 'OP_ENDIF') {
      if (depth === 0) return { ok: false, error: 'OP_ENDIF without OP_IF' };
      depth -= 1;
    }
    steps.push({ op, args });
  }
  if (depth !== 0) return { ok: false, error: 'OP_ENDIF missing' };
  const instructions = steps.map(instructionOf);
  const inline = instructions.join(' ');
  return { ok: true, script: inline, inline, steps, instructions };
}

/**
 * Canonical fabric-opcodes fields for hashing. Layout is discarded.
 * @param {string|Array<string>|null} source
 * @param {Array<string>} [steps]
 * @returns {{ ok: true, source: string, steps: string[], bytecode: string[] }|{ ok: false, error: string }}
 */
function canonicalOpcodeProgram (source, steps) {
  let text = '';
  if (typeof source === 'string' && source.trim()) text = source;
  else if (Array.isArray(source) && source.length) text = source.map(String).join('\n');
  else if (Array.isArray(steps)) text = steps.map(String).join('\n');
  const parsed = parseScript(text);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    source: parsed.inline,
    steps: parsed.instructions.slice(),
    bytecode: parsed.instructions.slice()
  };
}

module.exports = {
  OPTIONAL_IMMEDIATE,
  tokensOf,
  instructionOf,
  inlineScript,
  parseScript,
  canonicalOpcodeProgram
};
