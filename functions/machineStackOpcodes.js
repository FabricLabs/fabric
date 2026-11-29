'use strict';

/**
 * Stack opcodes for `fabric run`. Bitcoin script plus the Fabric extensions
 * the `.script` grammar names (`OP_PUSH`, `OP_IF` with an immediate).
 *
 * {@link Machine#compute} calls every step and pushes the return value, so it
 * cannot skip an `OP_ELSE` branch. `executeScript` is the interpreter. The
 * same names are still `Machine#define`d so a run carries the stdlib on its
 * opcode table.
 *
 * @module functions/machineStackOpcodes
 * @see docs/PROGRAM.md
 */

const bitcoin = require('bitcoinjs-lib');

const Key = require('../types/key');

const MAX_STEPS = 256;
const MAX_STACK = 64;
const MAX_VERIFY_DEPTH = 4;
const SCHNORR_TAG = 'Fabric/Message';

const NO_PUSH = Symbol('no-push');

const OPCODE_NAMES = Object.freeze([
  'OP_PUSH',
  'OP_IF',
  'OP_ELSE',
  'OP_ENDIF',
  'OP_TRUE',
  'OP_FALSE',
  'OP_DUP',
  'OP_DROP',
  'OP_EQUAL',
  'OP_EQUALVERIFY',
  'OP_SHA256',
  'OP_HASH160',
  'OP_VERIFY',
  'OP_CHECKSIG',
  'OP_VERIFY_MESSAGE'
]);

const OPCODE_SET = new Set(OPCODE_NAMES);

const TRUE_BYTES = Buffer.from([0x01]);
const FALSE_BYTES = Buffer.alloc(0);

/**
 * Bitcoin CastToBool. Empty and negative zero (trailing 0x80, rest zero) are false.
 * @param {Buffer} value
 * @returns {boolean}
 */
function castToBool (value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) {
      if (i === buf.length - 1 && buf[i] === 0x80) return false;
      return true;
    }
  }
  return false;
}

/**
 * Minimal Bitcoin script number.
 * @param {number} n
 * @returns {Buffer}
 */
function scriptNumber (n) {
  return Buffer.from(bitcoin.script.number.encode(n));
}

/**
 * Bitcoin ASM: an even-length hex token of two or more digits is raw bytes
 * (`80` is negative zero, `616263` is "abc"). A single digit, zero, or a
 * signed decimal is a script number (`1`, `0`, `-1`). Anything else is UTF-8.
 * @param {string} arg
 * @returns {Buffer}
 */
function immediateBytes (arg) {
  const text = String(arg);
  if (/^[0-9a-fA-F]+$/.test(text) && text.length >= 2 && text.length % 2 === 0) {
    return Buffer.from(text, 'hex');
  }
  if (/^-?(0|[1-9]\d*)$/.test(text)) return scriptNumber(Number(text));
  return Buffer.from(text, 'utf8');
}

/**
 * @param {Buffer} left
 * @param {Buffer} right
 * @returns {boolean}
 */
function bytesEqual (left, right) {
  const a = Buffer.isBuffer(left) ? left : immediateBytes(String(left));
  const b = Buffer.isBuffer(right) ? right : immediateBytes(String(right));
  return a.length === b.length && a.equals(b);
}

/**
 * @param {Array<*>} stack
 * @returns {*}
 */
function pop (stack) {
  if (!stack.length) throw new Error('stack empty');
  return stack.pop();
}

/**
 * Lift a compressed or x-only pubkey with {@link Key}. Returns the Key, or null.
 * @param {string} hex
 * @returns {Key|null}
 */
function keyForPubkey (hex) {
  const raw = String(hex || '').trim().toLowerCase().replace(/^0x/, '');
  const candidates = [];
  if (/^0[23][0-9a-f]{64}$/.test(raw)) candidates.push(raw);
  else if (/^[0-9a-f]{64}$/.test(raw)) candidates.push('02' + raw, '03' + raw);
  else return null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      const key = new Key({ public: candidates[i] });
      if (key && key.public) return key;
    } catch (_) { /* try the other parity */ }
  }
  return null;
}

/**
 * @param {Array<string>} args
 * @returns {{ sig: (string|null), pub: (string|null), message: string }}
 */
function partitionChecksigArgs (args) {
  let sig = null;
  let pub = null;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const hex = String(args[i]).trim().toLowerCase().replace(/^0x/, '');
    if (!sig && /^[0-9a-f]{128}$/.test(hex)) sig = hex;
    else if (!pub && (/^[0-9a-f]{64}$/.test(hex) || /^0[23][0-9a-f]{64}$/.test(hex))) pub = hex;
    else rest.push(String(args[i]));
  }
  return { sig, pub, message: rest.join(' ') };
}

/**
 * Bitcoin OP_CHECKSIG: pop pubkey, then signature. An empty signature pushes
 * false and does not abort. A non-empty signature pushes true only when it is
 * a 64-byte Schnorr signature this key accepts; otherwise false (consensus,
 * not NULLFAIL).
 * @param {Array<Buffer>} stack
 * @returns {Buffer}
 */
function checksigStack (stack) {
  if (stack.length < 2) throw new Error('OP_CHECKSIG stack empty');
  const pub = pop(stack);
  const sig = pop(stack);
  if (!sig.length) return FALSE_BYTES;
  const key = keyForPubkey(pub.toString('hex'));
  if (!key || sig.length !== 64) return FALSE_BYTES;
  let verified = false;
  try {
    verified = key.verifySchnorr(Buffer.alloc(0), sig, SCHNORR_TAG) === true;
  } catch (_) {
    verified = false;
  }
  return verified ? TRUE_BYTES : FALSE_BYTES;
}

/**
 * Fabric immediate form: `OP_CHECKSIG <pubkey>` does not pop the stack.
 * @param {Array<string>} args
 * @param {object} input
 * @returns {{ ok: boolean, op: string, pubkeyOk: boolean, signature: string }}
 */
function checksig (args, input) {
  const extra = input && Array.isArray(input.args) ? input.args : [];
  const parts = partitionChecksigArgs((args || []).concat(extra));
  const message = parts.message || (input && input.messageText ? String(input.messageText) : '');
  if (!parts.pub) {
    return { op: 'OP_CHECKSIG', ok: false, pubkeyOk: false, signature: parts.sig ? 'invalid' : 'absent' };
  }
  const key = keyForPubkey(parts.pub);
  if (!key) {
    return { op: 'OP_CHECKSIG', ok: false, pubkeyOk: false, signature: parts.sig ? 'invalid' : 'absent' };
  }
  if (!parts.sig) {
    return { op: 'OP_CHECKSIG', ok: false, pubkeyOk: true, signature: 'absent' };
  }
  let verified = false;
  try {
    verified = key.verifySchnorr(Buffer.from(message, 'utf8'), Buffer.from(parts.sig, 'hex'), SCHNORR_TAG);
  } catch (_) {
    verified = false;
  }
  return {
    op: 'OP_CHECKSIG',
    ok: verified === true,
    pubkeyOk: true,
    signature: verified === true ? 'ok' : 'invalid'
  };
}

/**
 * @param {{ op: string, args: Array<string> }} step
 * @param {Array<*>} stack
 * @param {object} input
 * @returns {*}
 */
function applyOp (step, stack, input) {
  const op = step.op;
  const args = step.args || [];
  switch (op) {
    case 'OP_PUSH': {
      if (!args.length) throw new Error('OP_PUSH requires a value');
      return immediateBytes(args[0]);
    }
    case 'OP_TRUE':
      return TRUE_BYTES;
    case 'OP_FALSE':
      return FALSE_BYTES;
    case 'OP_DUP': {
      if (!stack.length) throw new Error('stack empty');
      return Buffer.from(stack[stack.length - 1]);
    }
    case 'OP_DROP':
      pop(stack);
      return NO_PUSH;
    case 'OP_EQUAL':
      return bytesEqual(pop(stack), pop(stack)) ? TRUE_BYTES : FALSE_BYTES;
    case 'OP_EQUALVERIFY': {
      if (!bytesEqual(pop(stack), pop(stack))) throw new Error('OP_EQUALVERIFY failed');
      return NO_PUSH;
    }
    case 'OP_SHA256':
      return Buffer.from(bitcoin.crypto.sha256(pop(stack)));
    case 'OP_HASH160':
      return Buffer.from(bitcoin.crypto.hash160(pop(stack)));
    case 'OP_VERIFY':
      if (!castToBool(pop(stack))) throw new Error('OP_VERIFY failed');
      return NO_PUSH;
    case 'OP_CHECKSIG': {
      if (!args.length && !(input && input.args && input.args.length)) return checksigStack(stack);
      const report = checksig(args, input || {});
      if (input && typeof input === 'object') input.report = report;
      return report.ok ? TRUE_BYTES : FALSE_BYTES;
    }
    case 'OP_VERIFY_MESSAGE':
      return verifyMessage(input || {});
    default:
      throw new Error('opcode not defined: ' + op);
  }
}

/**
 * Run a FabricScript body carried on a message. Body-hash first.
 * @param {object} input
 * @returns {object}
 */
function verifyMessage (input) {
  const depth = input && input.verifyDepth ? input.verifyDepth : 0;
  if (depth >= MAX_VERIFY_DEPTH) throw new Error('OP_VERIFY_MESSAGE nested too deep');
  const message = input && input.message;
  if (!message) {
    return { op: 'OP_VERIFY_MESSAGE', ok: false, pubkeyOk: false, signature: 'absent' };
  }
  const { verifyBodyHash } = require('./fabricMessageCollection');
  if (!verifyBodyHash(message)) throw new Error('body-hash-mismatch');
  let body = null;
  try {
    body = JSON.parse(message.data || '');
  } catch (_) {
    body = null;
  }
  if (!body || body.type !== 'FabricScript' || !body.object) {
    return { op: 'OP_VERIFY_MESSAGE', ok: false, pubkeyOk: false, signature: 'absent' };
  }
  const steps = Array.isArray(body.object.steps) ? body.object.steps : [];
  const inner = executeScript(steps, {
    verifyDepth: depth + 1,
    messageText: body.object.script || ''
  });
  if (!inner.ok) throw new Error(inner.error || 'script failed');
  if (inner.report && inner.report.op) return inner.report;
  const tip = inner.tip;
  if (tip && typeof tip === 'object' && tip.op) return tip;
  return {
    op: 'OP_VERIFY_MESSAGE',
    ok: true,
    pubkeyOk: false,
    signature: 'absent',
    tip
  };
}

/**
 * Whether every conditional frame is executing.
 * @param {Array<boolean>} frames
 * @returns {boolean}
 */
function executing (frames) {
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i]) return false;
  }
  return true;
}

/**
 * Interpret parsed `.script` steps.
 * `OP_IF` with an argument tests that immediate. With no argument it pops the stack.
 * @param {Array<{ op: string, args: Array<string> }>} steps
 * @param {object} [input]
 * @param {{ maxSteps?: number, maxStack?: number }} [limits]
 * @returns {{ ok: boolean, stack: Array<*>, tip: *, trace: Array<*>, error: (string|undefined) }}
 */
function executeScript (steps, input, limits) {
  const maxSteps = limits && limits.maxSteps > 0 ? Math.min(limits.maxSteps, 4096) : MAX_STEPS;
  const maxStack = limits && limits.maxStack > 0 ? Math.min(limits.maxStack, 256) : MAX_STACK;
  const stack = [];
  const trace = [];
  const frames = [];
  const list = Array.isArray(steps) ? steps : [];
  try {
    let executed = 0;
    for (let i = 0; i < list.length; i++) {
      executed += 1;
      if (executed > maxSteps) throw new Error('program exceeds maxSteps (' + maxSteps + ')');
      const step = list[i];
      const op = step && step.op;
      if (!op || !OPCODE_SET.has(op)) throw new Error('opcode not defined: ' + (op || ''));
      const live = executing(frames);
      if (op === 'OP_IF') {
        let flag = false;
        if (live) {
          if (step.args && step.args.length) flag = castToBool(immediateBytes(step.args[0]));
          else flag = castToBool(pop(stack));
        }
        frames.push(flag);
        continue;
      }
      if (op === 'OP_ELSE') {
        if (!frames.length) throw new Error('OP_ELSE without OP_IF');
        frames[frames.length - 1] = !frames[frames.length - 1];
        continue;
      }
      if (op === 'OP_ENDIF') {
        if (!frames.length) throw new Error('OP_ENDIF without OP_IF');
        frames.pop();
        continue;
      }
      if (!live) continue;
      const value = applyOp(step, stack, input || {});
      if (value !== NO_PUSH) {
        stack.push(value);
        trace.push(value);
      }
      if (stack.length > maxStack) throw new Error('stack overflow');
    }
    if (frames.length) throw new Error('OP_ENDIF missing');
    return {
      ok: true,
      stack,
      tip: stack.length ? stack[stack.length - 1] : null,
      trace,
      report: input && input.report ? input.report : null
    };
  } catch (err) {
    return {
      ok: false,
      stack,
      tip: null,
      trace,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/**
 * Register the stdlib on a Machine. Execution of `.script` control flow uses
 * {@link executeScript}; these definitions keep the names on the opcode table.
 * @param {Machine} machine
 * @returns {Machine}
 */
function defineStackOpcodes (machine) {
  machine.setAllowedOpcodes(OPCODE_NAMES);
  for (let i = 0; i < OPCODE_NAMES.length; i++) {
    const name = OPCODE_NAMES[i];
    machine.define(name, function stackOpcode (opcodeInput) {
      const scratch = [];
      const value = applyOp({ op: name, args: [] }, scratch, opcodeInput || {});
      return value === NO_PUSH ? null : value;
    });
  }
  return machine;
}

module.exports = {
  OPCODE_NAMES,
  MAX_STEPS,
  MAX_STACK,
  executeScript,
  defineStackOpcodes,
  keyForPubkey,
  checksig,
  castToBool,
  immediateBytes,
  scriptNumber
};
