'use strict';

const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const { secp256k1, schnorr } = require('@noble/curves/secp256k1.js');

const Stack = require('./stack');

const OPS = bitcoin.opcodes;

/**
 * Bitcoin mainnet consensus limits (`script/script.h`). The `script` and
 * `tapscript` paths use these. Fabric's own step and stack caps do not.
 */
const MAINNET = Object.freeze({
  maxScriptSize: 10000,
  maxElementSize: 520,
  maxOpsPerScript: 201,
  maxStackSize: 1000,
  maxPubkeysPerMultisig: 20
});
const MAX_ELEMENT = MAINNET.maxElementSize;
const MAX_STACK = MAINNET.maxStackSize;
const MAX_SCRIPT_OPS = MAINNET.maxOpsPerScript;
const MAX_SCRIPT_SIZE = MAINNET.maxScriptSize;

const known = {
  'OP_0': '0x5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9',
  'OP_1': '0x6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b'
};

const DISABLED = new Set([
  OPS.OP_CAT,
  OPS.OP_SUBSTR,
  OPS.OP_LEFT,
  OPS.OP_RIGHT,
  OPS.OP_INVERT,
  OPS.OP_AND,
  OPS.OP_OR,
  OPS.OP_XOR,
  OPS.OP_2MUL,
  OPS.OP_2DIV,
  OPS.OP_MUL,
  OPS.OP_DIV,
  OPS.OP_MOD,
  OPS.OP_LSHIFT,
  OPS.OP_RSHIFT
]);

/**
 * Compose a {@link Script} for inclusion within a {@link Contract}.
 * Static {@link Script.execute} and {@link Script.debug} are the on-chain
 * Bitcoin Script and Tapscript interpreters a Contract subclass calls.
 */
class Script extends Stack {
  /**
   * @param {Mixed} config Configuration options for the script.
   * @return {Script}
   */
  constructor (config) {
    super(config);
    this.stack = new Stack();
    this['@data'] = this.stack['@data'];
    return this;
  }

  compile () {
    return this.stack.map((x) => known[x] || x);
  }

  render () {
    return this.stack.join(' ');
  }

  /**
   * Compile ASM, an opcode list, hex, or raw bytes to Bitcoin script bytes.
   * @param {Buffer|Uint8Array|string|Array} source
   * @returns {Buffer}
   */
  static compileBytes (source) {
    return scriptBytes(source);
  }

  /**
   * Run a script to completion.
   * Witness items are bottom-first. The returned stack is bottom-first; the last item is the top.
   * @param {Buffer|Uint8Array|string|Array} source
   * @param {Object} [opts]
   * @param {string} [opts.kind] <code>script</code> or <code>tapscript</code>
   * @param {Array} [opts.witness]
   * @param {boolean} [opts.cleanStack] P2SH and witness-v0 success rule
   * @param {Object} [opts.context] sighash, sighashType, txLocktime, sequence, txSequence, txVersion
   * @param {number} [opts.steps] stop after this many opcodes
   * @param {Object} [opts.state] resume a {@link Script.debug} trace
   * @returns {Object}
   */
  static execute (source, opts) {
    return runScript(source, opts || {});
  }

  /**
   * Bitcoin mainnet consensus limits for the script path.
   * @type {{maxScriptSize: number, maxElementSize: number, maxOpsPerScript: number, maxStackSize: number, maxPubkeysPerMultisig: number}}
   */
  static get mainnet () {
    return MAINNET;
  }

  /**
   * Run a single opcode and return the same result shape as {@link Script.execute}.
   * @param {Buffer|Uint8Array|string|Array} source
   * @param {Object} [opts]
   * @returns {Object}
   */
  static debug (source, opts) {
    const options = Object.assign({}, opts || {}, { steps: 1 });
    return runScript(source, options);
  }
}

module.exports = Script;

/**
 * @param {Buffer|Uint8Array|string|Array} source
 * @returns {Buffer}
 */
function scriptBytes (source) {
  if (Buffer.isBuffer(source)) return Buffer.from(source);
  if (source instanceof Uint8Array) return Buffer.from(source);
  if (typeof source === 'string') {
    const text = source.trim();
    if (/^(?:[0-9a-fA-F]{2})+$/.test(text)) return Buffer.from(text, 'hex');
    return Buffer.from(bitcoin.script.fromASM(text));
  }
  if (Array.isArray(source)) return Buffer.from(bitcoin.script.compile(source));
  throw new Error('script source required');
}

/**
 * @param {number} op
 * @returns {boolean}
 */
function isOpSuccess (op) {
  if (op === 80 || op === 98) return true;
  if (op >= 126 && op <= 129) return true;
  if (op >= 131 && op <= 134) return true;
  if (op === 137 || op === 138) return true;
  if (op === 141 || op === 142) return true;
  if (op >= 149 && op <= 153) return true;
  if (op >= 187 && op <= 254) return true;
  return false;
}

/**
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
 * @param {number} n
 * @returns {Buffer}
 */
function encodeNum (n) {
  return Buffer.from(bitcoin.script.number.encode(n));
}

/**
 * @param {Buffer} buf
 * @returns {number}
 */
function decodeNum (buf) {
  return bitcoin.script.number.decode(buf, 4, true);
}

/**
 * @param {Buffer} script
 * @returns {Array<{op: number, data: (Buffer|null)}>}
 */
function parseBytes (script) {
  const ops = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++];
    if (op >= 1 && op <= 75) {
      if (i + op > script.length) throw new Error('truncated push');
      ops.push({ op: op, data: Buffer.from(script.subarray(i, i + op)) });
      i += op;
      continue;
    }
    if (op === OPS.OP_PUSHDATA1 || op === OPS.OP_PUSHDATA2 || op === OPS.OP_PUSHDATA4) {
      const lenBytes = op === OPS.OP_PUSHDATA1 ? 1 : (op === OPS.OP_PUSHDATA2 ? 2 : 4);
      if (i + lenBytes > script.length) throw new Error('truncated push');
      let len = 0;
      if (lenBytes === 1) len = script[i];
      else if (lenBytes === 2) len = script.readUInt16LE(i);
      else len = script.readUInt32LE(i);
      i += lenBytes;
      if (i + len > script.length) throw new Error('truncated push');
      ops.push({ op: op, data: Buffer.from(script.subarray(i, i + len)) });
      i += len;
      continue;
    }
    ops.push({ op: op, data: null });
  }
  return ops;
}

/**
 * BIP342 minimal push. A one-byte 1..16 is OP_1..OP_16, 0x81 is OP_1NEGATE,
 * and a push uses the shortest opcode that can carry it.
 * @param {number} op
 * @param {Buffer} data
 * @returns {boolean}
 */
function minimalPush (op, data) {
  const len = data.length;
  if (len === 0) return false;
  if (len === 1 && data[0] >= 1 && data[0] <= 16) return false;
  if (len === 1 && data[0] === 0x81) return false;
  if (len <= 75) return op === len;
  if (len <= 255) return op === OPS.OP_PUSHDATA1;
  if (len <= 65535) return op === OPS.OP_PUSHDATA2;
  return true;
}

/**
 * Bitcoin rejects a witness or resumed stack item over 520 bytes before any opcode runs.
 * @param {Array<Buffer>} items
 */
function assertElementSizes (items) {
  for (let i = 0; i < items.length; i++) {
    if (items[i].length > MAX_ELEMENT) throw new Error('push exceeds 520 bytes');
  }
}

function witnessStack (witness) {
  const list = Array.isArray(witness) ? witness : [];
  return list.map((item) => {
    if (Buffer.isBuffer(item)) return Buffer.from(item);
    if (typeof item === 'string') {
      if (/^(?:[0-9a-fA-F]{2})*$/.test(item)) return Buffer.from(item, 'hex');
      return Buffer.from(item, 'utf8');
    }
    throw new Error('witness item must be bytes or hex');
  });
}

/**
 * @param {Array<Buffer>} stack
 * @returns {Array<string>}
 */
function hexStack (stack) {
  return stack.map((item) => item.toString('hex'));
}

/**
 * @param {Array<string>} list
 * @returns {Array<Buffer>}
 */
function bufStack (list) {
  return (list || []).map((item) => Buffer.from(String(item), 'hex'));
}

/**
 * @param {number} op
 * @returns {string}
 */
function opName (op) {
  if (op === OPS.OP_CHECKLOCKTIMEVERIFY) return 'OP_CHECKLOCKTIMEVERIFY';
  if (op === OPS.OP_CHECKSEQUENCEVERIFY) return 'OP_CHECKSEQUENCEVERIFY';
  if (op === OPS.OP_CHECKSIGADD) return 'OP_CHECKSIGADD';
  const name = OPS[op];
  return typeof name === 'string' ? name : ('OP_' + op.toString(16));
}

/**
 * @param {Buffer|Uint8Array|string|Array} source
 * @param {Object} opts
 * @returns {Object}
 */
function runScript (source, opts) {
  const kind = opts.kind === 'tapscript' ? 'tapscript' : 'script';
  let script;
  try {
    script = scriptBytes(source);
  } catch (err) {
    return failResult(null, err.message || 'script source rejected', kind);
  }
  if (script.length > MAX_SCRIPT_SIZE) {
    return failResult(script, 'script exceeds ' + MAX_SCRIPT_SIZE + ' bytes', kind);
  }
  let ops;
  try {
    ops = parseBytes(script);
  } catch (err) {
    return failResult(script, err.message || 'script parse failed', kind);
  }
  const state = opts.state && typeof opts.state === 'object' ? opts.state : {};
  let stack;
  let alt;
  try {
    stack = state.stack ? bufStack(state.stack) : witnessStack(opts.witness);
    alt = state.altstack ? bufStack(state.altstack) : [];
    assertElementSizes(stack);
    assertElementSizes(alt);
    if (stack.length + alt.length > MAX_STACK) throw new Error('stack overflow');
  } catch (err) {
    return failResult(script, err.message || 'push exceeds 520 bytes', kind);
  }
  const frames = Array.isArray(state.frames) ? state.frames.slice() : [];
  let pc = state.pc != null ? Number(state.pc) : 0;
  let counted = state.counted != null ? Number(state.counted) : 0;
  const limit = opts.steps != null ? Number(opts.steps) : ops.length;
  let ran = 0;
  const trace = [];
  const cleanStack = kind === 'tapscript' || opts.cleanStack === true;

  function snapshot (name) {
    return {
      pc: pc,
      op: name || null,
      stack: hexStack(stack),
      altstack: hexStack(alt)
    };
  }

  function executing () {
    for (let i = 0; i < frames.length; i++) {
      if (!frames[i]) return false;
    }
    return true;
  }

  function push (buf) {
    const item = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (item.length > MAX_ELEMENT) throw new Error('push exceeds 520 bytes');
    stack.push(item);
    if (stack.length + alt.length > MAX_STACK) throw new Error('stack overflow');
  }

  function pop () {
    if (!stack.length) throw new Error('stack underflow');
    return stack.pop();
  }

  function popNum () {
    return decodeNum(pop());
  }

  try {
    while (pc < ops.length && ran < limit) {
      const step = ops[pc];
      const op = step.op;
      const name = opName(op);
      const live = executing();
      if (stack.length + alt.length > MAX_STACK) throw new Error('stack overflow');
      ran += 1;
      pc += 1;

      if ((op > 0 && op <= 75) || op === OPS.OP_PUSHDATA1 || op === OPS.OP_PUSHDATA2 || op === OPS.OP_PUSHDATA4) {
        // Bitcoin checks element size before fExec, so an untaken branch still
        // rejects a 521-byte push. Tapscript minimal-push is consensus too.
        const data = step.data ? Buffer.from(step.data) : Buffer.alloc(0);
        if (data.length > MAX_ELEMENT) throw new Error('push exceeds 520 bytes');
        if (kind === 'tapscript' && !minimalPush(op, data)) throw new Error('non-minimal push');
        if (live) push(data);
        trace.push(snapshot(name));
        continue;
      }

      if (kind === 'script' || kind === 'tapscript') {
        counted += 1;
        if (counted > MAX_SCRIPT_OPS) throw new Error('opcode limit');
      }

      if (kind === 'tapscript' && isOpSuccess(op)) {
        trace.push(snapshot(name));
        return finish(script, kind, {
          ok: true,
          completed: true,
          accepts: true,
          clean: true,
          stack: hexStack(stack),
          altstack: hexStack(alt),
          pc: pc,
          op: name,
          error: null,
          trace: trace,
          successOpcode: true
        });
      }

      if (DISABLED.has(op)) throw new Error('disabled opcode ' + name);

      if (op === OPS.OP_IF || op === OPS.OP_NOTIF) {
        let flag = false;
        if (live) {
          const value = pop();
          if (kind === 'tapscript') {
            const minimal = value.length === 0 || (value.length === 1 && value[0] === 1);
            if (!minimal) throw new Error('MINIMALIF');
          }
          flag = castToBool(value);
        }
        if (op === OPS.OP_NOTIF) flag = !flag;
        frames.push(live ? flag : false);
        trace.push(snapshot(name));
        continue;
      }
      if (op === OPS.OP_ELSE) {
        if (!frames.length) throw new Error('OP_ELSE without OP_IF');
        frames[frames.length - 1] = !frames[frames.length - 1];
        trace.push(snapshot(name));
        continue;
      }
      if (op === OPS.OP_ENDIF) {
        if (!frames.length) throw new Error('OP_ENDIF without OP_IF');
        frames.pop();
        trace.push(snapshot(name));
        continue;
      }
      // OP_VERIF and OP_VERNOTIF sit in the OP_IF..OP_ENDIF range. Bitcoin
      // rejects them in both branches; they are not tapscript OP_SUCCESS.
      if (op === OPS.OP_VERIF || op === OPS.OP_VERNOTIF) {
        throw new Error('bad opcode ' + name);
      }
      if (!live) {
        trace.push(snapshot(name));
        continue;
      }

      applyOpcode(op, name, push, pop, popNum, stack, alt, opts.context || {}, kind);
      trace.push(snapshot(name));
    }
    if (ran >= limit && pc < ops.length) {
      return finish(script, kind, {
        ok: true,
        completed: false,
        accepts: false,
        clean: false,
        stack: hexStack(stack),
        altstack: hexStack(alt),
        pc: pc,
        op: trace.length ? trace[trace.length - 1].op : null,
        error: null,
        trace: trace,
        frames: frames.slice(),
        counted: counted
      });
    }
    if (frames.length) throw new Error('OP_ENDIF missing');
    const top = stack.length ? stack[stack.length - 1] : null;
    const topTrue = top != null && castToBool(top);
    const clean = stack.length === 1 && topTrue;
    const accepts = cleanStack ? clean : (stack.length >= 1 && topTrue);
    return finish(script, kind, {
      ok: accepts,
      completed: true,
      accepts: accepts,
      clean: clean,
      stack: hexStack(stack),
      altstack: hexStack(alt),
      pc: pc,
      op: trace.length ? trace[trace.length - 1].op : null,
      error: accepts ? null : 'script rejected',
      trace: trace,
      frames: [],
      counted: counted
    });
  } catch (err) {
    return finish(script, kind, {
      ok: false,
      completed: false,
      accepts: false,
      clean: false,
      stack: hexStack(stack),
      altstack: hexStack(alt),
      pc: pc,
      op: trace.length ? trace[trace.length - 1].op : null,
      error: err && err.message ? err.message : 'script failed',
      trace: trace,
      frames: frames.slice(),
      counted: counted
    });
  }
}

/**
 * @param {Buffer} script
 * @param {string} message
 * @param {string} kind
 * @returns {Object}
 */
function failResult (script, message, kind) {
  return finish(script, kind, {
    ok: false,
    completed: false,
    accepts: false,
    clean: false,
    stack: [],
    altstack: [],
    pc: 0,
    op: null,
    error: message,
    trace: []
  });
}

/**
 * @param {Buffer|null} script
 * @param {string} kind
 * @param {Object} result
 * @returns {Object}
 */
function finish (script, kind, result) {
  result.kind = kind;
  result.scriptHex = script ? script.toString('hex') : null;
  return result;
}

/**
 * @param {number} op
 * @param {string} name
 * @param {function(Buffer)} push
 * @param {function(): Buffer} pop
 * @param {function(): number} popNum
 * @param {Array<Buffer>} stack
 * @param {Array<Buffer>} alt
 * @param {Object} ctx
 * @param {string} kind
 */
function applyOpcode (op, name, push, pop, popNum, stack, alt, ctx, kind) {
  if (op === OPS.OP_0) return push(Buffer.alloc(0));
  if (op === OPS.OP_1NEGATE) return push(Buffer.from([0x81]));
  if (op >= OPS.OP_1 && op <= OPS.OP_16) return push(encodeNum(op - OPS.OP_1 + 1));
  if (op === OPS.OP_NOP) return;
  if (op === OPS.OP_NOP1 || (op >= OPS.OP_NOP4 && op <= OPS.OP_NOP10)) return;
  if (op === OPS.OP_VERIFY) {
    if (!castToBool(pop())) throw new Error('OP_VERIFY failed');
    return;
  }
  if (op === OPS.OP_RETURN) throw new Error('OP_RETURN');
  if (op === OPS.OP_TOALTSTACK) {
    alt.push(pop());
    if (stack.length + alt.length > MAX_STACK) throw new Error('stack overflow');
    return;
  }
  if (op === OPS.OP_FROMALTSTACK) {
    if (!alt.length) throw new Error('altstack underflow');
    push(alt.pop());
    return;
  }
  if (op === OPS.OP_DROP) return pop();
  if (op === OPS.OP_2DROP) { pop(); pop(); return; }
  if (op === OPS.OP_DUP) return push(Buffer.from(requireTop(stack)));
  if (op === OPS.OP_2DUP) {
    if (stack.length < 2) throw new Error('stack underflow');
    const a = stack[stack.length - 2];
    const b = stack[stack.length - 1];
    push(Buffer.from(a));
    push(Buffer.from(b));
    return;
  }
  if (op === OPS.OP_3DUP) {
    if (stack.length < 3) throw new Error('stack underflow');
    const a = stack[stack.length - 3];
    const b = stack[stack.length - 2];
    const c = stack[stack.length - 1];
    push(Buffer.from(a));
    push(Buffer.from(b));
    push(Buffer.from(c));
    return;
  }
  if (op === OPS.OP_IFDUP) {
    const top = requireTop(stack);
    if (castToBool(top)) push(Buffer.from(top));
    return;
  }
  if (op === OPS.OP_DEPTH) return push(encodeNum(stack.length));
  if (op === OPS.OP_NIP) {
    const top = pop();
    pop();
    push(top);
    return;
  }
  if (op === OPS.OP_OVER) {
    if (stack.length < 2) throw new Error('stack underflow');
    push(Buffer.from(stack[stack.length - 2]));
    return;
  }
  if (op === OPS.OP_2OVER) {
    if (stack.length < 4) throw new Error('stack underflow');
    const a = stack[stack.length - 4];
    const b = stack[stack.length - 3];
    push(Buffer.from(a));
    push(Buffer.from(b));
    return;
  }
  if (op === OPS.OP_PICK || op === OPS.OP_ROLL) {
    const n = popNum();
    if (n < 0 || n >= stack.length) throw new Error('stack underflow');
    const index = stack.length - 1 - n;
    const item = stack[index];
    if (op === OPS.OP_ROLL) stack.splice(index, 1);
    push(Buffer.from(item));
    return;
  }
  if (op === OPS.OP_ROT) {
    if (stack.length < 3) throw new Error('stack underflow');
    const c = pop();
    const b = pop();
    const a = pop();
    push(b); push(c); push(a);
    return;
  }
  if (op === OPS.OP_SWAP) {
    const b = pop();
    const a = pop();
    push(b); push(a);
    return;
  }
  if (op === OPS.OP_TUCK) {
    const b = pop();
    const a = pop();
    push(b); push(a); push(Buffer.from(b));
    return;
  }
  if (op === OPS.OP_SIZE) return push(encodeNum(requireTop(stack).length));
  if (op === OPS.OP_EQUAL || op === OPS.OP_EQUALVERIFY) {
    const a = pop();
    const b = pop();
    const eq = a.equals(b);
    if (op === OPS.OP_EQUALVERIFY) {
      if (!eq) throw new Error('OP_EQUALVERIFY failed');
      return;
    }
    return push(eq ? encodeNum(1) : Buffer.alloc(0));
  }
  if (op === OPS.OP_1ADD) return push(encodeNum(popNum() + 1));
  if (op === OPS.OP_1SUB) return push(encodeNum(popNum() - 1));
  if (op === OPS.OP_NEGATE) return push(encodeNum(-popNum()));
  if (op === OPS.OP_ABS) return push(encodeNum(Math.abs(popNum())));
  if (op === OPS.OP_NOT) return push(encodeNum(popNum() === 0 ? 1 : 0));
  if (op === OPS.OP_0NOTEQUAL) return push(encodeNum(popNum() === 0 ? 0 : 1));
  if (op === OPS.OP_ADD) { const b = popNum(); const a = popNum(); return push(encodeNum(a + b)); }
  if (op === OPS.OP_SUB) { const b = popNum(); const a = popNum(); return push(encodeNum(a - b)); }
  if (op === OPS.OP_BOOLAND) { const b = popNum(); const a = popNum(); return push(encodeNum(a !== 0 && b !== 0 ? 1 : 0)); }
  if (op === OPS.OP_BOOLOR) { const b = popNum(); const a = popNum(); return push(encodeNum(a !== 0 || b !== 0 ? 1 : 0)); }
  if (op === OPS.OP_NUMEQUAL || op === OPS.OP_NUMEQUALVERIFY) {
    const b = popNum();
    const a = popNum();
    const eq = a === b;
    if (op === OPS.OP_NUMEQUALVERIFY) {
      if (!eq) throw new Error('OP_NUMEQUALVERIFY failed');
      return;
    }
    return push(encodeNum(eq ? 1 : 0));
  }
  if (op === OPS.OP_NUMNOTEQUAL) { const b = popNum(); const a = popNum(); return push(encodeNum(a !== b ? 1 : 0)); }
  if (op === OPS.OP_LESSTHAN) { const b = popNum(); const a = popNum(); return push(encodeNum(a < b ? 1 : 0)); }
  if (op === OPS.OP_GREATERTHAN) { const b = popNum(); const a = popNum(); return push(encodeNum(a > b ? 1 : 0)); }
  if (op === OPS.OP_LESSTHANOREQUAL) { const b = popNum(); const a = popNum(); return push(encodeNum(a <= b ? 1 : 0)); }
  if (op === OPS.OP_GREATERTHANOREQUAL) { const b = popNum(); const a = popNum(); return push(encodeNum(a >= b ? 1 : 0)); }
  if (op === OPS.OP_MIN) { const b = popNum(); const a = popNum(); return push(encodeNum(Math.min(a, b))); }
  if (op === OPS.OP_MAX) { const b = popNum(); const a = popNum(); return push(encodeNum(Math.max(a, b))); }
  if (op === OPS.OP_WITHIN) {
    const max = popNum();
    const min = popNum();
    const x = popNum();
    return push(encodeNum(x >= min && x < max ? 1 : 0));
  }
  if (op === OPS.OP_RIPEMD160) return push(crypto.createHash('ripemd160').update(pop()).digest());
  if (op === OPS.OP_SHA1) return push(crypto.createHash('sha1').update(pop()).digest());
  if (op === OPS.OP_SHA256) return push(crypto.createHash('sha256').update(pop()).digest());
  if (op === OPS.OP_HASH160) return push(Buffer.from(bitcoin.crypto.hash160(pop())));
  if (op === OPS.OP_HASH256) return push(Buffer.from(bitcoin.crypto.hash256(pop())));
  if (op === OPS.OP_CHECKSIG || op === OPS.OP_CHECKSIGVERIFY) {
    const pub = pop();
    const sig = pop();
    const ok = checkSig(sig, pub, ctx, kind);
    if (op === OPS.OP_CHECKSIGVERIFY) {
      if (!ok) throw new Error('OP_CHECKSIGVERIFY failed');
      return;
    }
    return push(ok ? encodeNum(1) : Buffer.alloc(0));
  }
  if (op === OPS.OP_CHECKSIGADD) {
    if (kind !== 'tapscript') throw new Error('opcode not defined: OP_CHECKSIGADD');
    const pub = pop();
    const sig = pop();
    const n = popNum();
    const ok = checkSig(sig, pub, ctx, kind);
    return push(encodeNum(n + (ok ? 1 : 0)));
  }
  if (op === OPS.OP_CHECKMULTISIG || op === OPS.OP_CHECKMULTISIGVERIFY) {
    if (kind === 'tapscript') throw new Error('OP_CHECKMULTISIG disabled in tapscript');
    const ok = checkMulti(pop, popNum, ctx);
    if (op === OPS.OP_CHECKMULTISIGVERIFY) {
      if (!ok) throw new Error('OP_CHECKMULTISIGVERIFY failed');
      return;
    }
    return push(ok ? encodeNum(1) : Buffer.alloc(0));
  }
  if (op === OPS.OP_CHECKLOCKTIMEVERIFY) return checkLock(peekNum(stack), ctx, 'locktime');
  if (op === OPS.OP_CHECKSEQUENCEVERIFY) return checkLock(peekNum(stack), ctx, 'sequence');
  if (op === OPS.OP_CODESEPARATOR) return;
  throw new Error('opcode not defined: ' + name);
}

/**
 * @param {Array<Buffer>} stack
 * @returns {Buffer}
 */
function requireTop (stack) {
  if (!stack.length) throw new Error('stack underflow');
  return stack[stack.length - 1];
}

/**
 * CLTV and CSV read the top item and leave it in place, as Bitcoin does.
 * Locktimes may be 5-byte script numbers.
 * @param {Array<Buffer>} stack
 * @returns {number}
 */
function peekNum (stack) {
  return bitcoin.script.number.decode(requireTop(stack), 5, true);
}

/**
 * BIP143 / BIP342 base sighash: ALL, NONE, or SINGLE. ANYONECANPAY is the high bit.
 * SIGHASH_DEFAULT is the 64-byte tapscript form, not a trailing zero byte.
 * @param {number} byte
 * @returns {boolean}
 */
function sighashTypeDefined (byte) {
  const base = byte & 0x1f;
  return base === 1 || base === 2 || base === 3;
}

/**
 * The type byte on a signature. A 64-byte tapscript signature is SIGHASH_DEFAULT.
 * @param {Buffer} sig
 * @param {string} kind
 * @returns {number}
 */
function declaredSighashType (sig, kind) {
  if (kind === 'tapscript' && sig.length === 64) return 0x00;
  return sig[sig.length - 1];
}

/**
 * The type the supplied 32-byte hash was computed for. One hash covers one type.
 * @param {Object} ctx
 * @param {string} kind
 * @param {Buffer} sig
 * @returns {number}
 */
function hashSighashType (ctx, kind, sig) {
  if (ctx && ctx.sighashType != null) return Number(ctx.sighashType) & 0xff;
  if (kind === 'tapscript' && sig.length === 64) return 0x00;
  return 0x01;
}

/**
 * @param {Buffer} sig
 * @param {Buffer} pub
 * @param {Object} ctx
 * @param {string} kind
 * @returns {boolean}
 */
function checkSig (sig, pub, ctx, kind) {
  if (!sig.length) return false;
  // No transaction yet: the signature does not verify, and the script continues.
  // A supplied sighash follows Bitcoin, including NULLFAIL.
  if (!ctx || (ctx.sighash == null && ctx.sighashHex == null)) return false;
  const hash = contextHash(ctx);
  if (kind === 'tapscript') {
    if (pub.length !== 32) throw new Error('unknown tapscript key');
    let body = sig;
    if (sig.length === 65) {
      if (!sighashTypeDefined(sig[64])) throw new Error('NULLFAIL');
      body = sig.subarray(0, 64);
    } else if (sig.length !== 64) throw new Error('bad tapscript signature');
    if (declaredSighashType(sig, 'tapscript') !== hashSighashType(ctx, 'tapscript', sig)) {
      throw new Error('NULLFAIL');
    }
    let ok = false;
    try {
      ok = schnorr.verify(body, hash, pub) === true;
    } catch (err) {
      ok = false;
    }
    if (!ok) throw new Error('NULLFAIL');
    return true;
  }
  if (pub.length !== 33 && pub.length !== 65) throw new Error('bad pubkey');
  if (sig.length < 9) throw new Error('NULLFAIL');
  if (!sighashTypeDefined(sig[sig.length - 1])) throw new Error('NULLFAIL');
  if (declaredSighashType(sig, 'script') !== hashSighashType(ctx, 'script', sig)) {
    throw new Error('NULLFAIL');
  }
  const der = sig.subarray(0, sig.length - 1);
  let ok = false;
  try {
    ok = secp256k1.verify(der, hash, pub, { format: 'der', lowS: true }) === true;
  } catch (err) {
    ok = false;
  }
  if (!ok) throw new Error('NULLFAIL');
  return true;
}

/**
 * @param {function(): Buffer} pop
 * @param {function(): number} popNum
 * @param {Object} ctx
 * @returns {boolean}
 */
function checkMulti (pop, popNum, ctx) {
  const nKeys = popNum();
  if (nKeys < 0 || nKeys > MAINNET.maxPubkeysPerMultisig) throw new Error('bad multisig key count');
  const keys = [];
  for (let i = 0; i < nKeys; i++) keys.push(pop());
  const nSigs = popNum();
  if (nSigs < 0 || nSigs > nKeys) throw new Error('bad multisig sig count');
  const sigs = [];
  for (let i = 0; i < nSigs; i++) sigs.push(pop());
  const dummy = pop();
  if (dummy.length !== 0) throw new Error('NULLDUMMY');
  let key = 0;
  let sig = 0;
  let any = false;
  while (sig < sigs.length) {
    if (sigs[sig].length) any = true;
    if (key === keys.length) break;
    let matched = false;
    try {
      matched = checkSig(sigs[sig], keys[key], ctx, 'script');
    } catch (err) {
      if (err && err.message === 'NULLFAIL') matched = false;
      else throw err;
    }
    if (matched) sig += 1;
    key += 1;
  }
  const ok = sig === sigs.length;
  if (!ok && any) throw new Error('NULLFAIL');
  return ok;
}

/**
 * @param {Object} ctx
 * @returns {Buffer}
 */
function contextHash (ctx) {
  const raw = ctx && (ctx.sighash || ctx.sighashHex);
  if (raw == null) throw new Error('sighash required');
  const hash = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'hex');
  if (hash.length !== 32) throw new Error('sighash required');
  return hash;
}

/**
 * @param {number} value
 * @param {Object} ctx
 * @param {string} mode
 */
function checkLock (value, ctx, mode) {
  if (value < 0) throw new Error('negative locktime');
  if (mode === 'locktime') {
    if (ctx.txLocktime == null || ctx.sequence == null) throw new Error('locktime context required');
    if (Number(ctx.sequence) === 0xffffffff) throw new Error('OP_CHECKLOCKTIMEVERIFY failed');
    const tx = Number(ctx.txLocktime);
    const threshold = 500000000;
    if ((value < threshold) !== (tx < threshold)) throw new Error('OP_CHECKLOCKTIMEVERIFY failed');
    if (tx < value) throw new Error('OP_CHECKLOCKTIMEVERIFY failed');
    return;
  }
  if (ctx.txSequence == null) throw new Error('sequence context required');
  // BIP112: a version-1 transaction has no relative locktime.
  if (ctx.txVersion == null || Number(ctx.txVersion) < 2) {
    throw new Error('OP_CHECKSEQUENCEVERIFY failed');
  }
  const tx = Number(ctx.txSequence) >>> 0;
  const lock = Number(value) >>> 0;
  // BIP112: the disable flag means the input is not relatively locked.
  if (tx & 0x80000000) throw new Error('OP_CHECKSEQUENCEVERIFY failed');
  if ((tx & 0x00400000) !== (lock & 0x00400000)) throw new Error('OP_CHECKSEQUENCEVERIFY failed');
  if ((tx & 0x0000ffff) < (lock & 0x0000ffff)) throw new Error('OP_CHECKSEQUENCEVERIFY failed');
}
