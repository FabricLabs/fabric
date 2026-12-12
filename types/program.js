'use strict';

/**
 * @fileoverview Multi-language Program — executable artifact for {@link Machine}, with optional
 * L1 Bitcoin redeem scaffolding for `bitcoin-script`.
 *
 * Languages: `fabric` | `javascript` | `script` | `tapscript` |
 * `simplicity` are the runnable forms. `asm` stays a compile stub.
 * `fabric-opcodes` and `fabric-execution` are `fabric`. `bitcoin-script` is `script`.
 * Solidity is not a Fabric language.
 *
 * @see docs/PROGRAM.md
 */

const crypto = require('crypto');
const Circuit = require('./circuit');
const Script = require('./script');
const Hash256 = require('./hash256');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const { jsonSafe } = fabricCanonicalJson;
const programScriptSource = (function () {

/**
 * `.script` text. Indentation, newlines, and spaces are the same program.
 * The hashed form is one line, single spaces, pushes written as `OP_PUSH`.
 *
 *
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
  'OP_VERIFY_MESSAGE',
  'OP_CONTRACT'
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

return {
  OPTIONAL_IMMEDIATE,
  tokensOf,
  instructionOf,
  inlineScript,
  parseScript,
  canonicalOpcodeProgram
};

})();
const { canonicalOpcodeProgram, parseScript } = programScriptSource;
const programScriptBitcoin = (function () {

/**
 * Compile a parsed `.script` into Bitcoin script bytecode.
 * `OP_PUSH` is the human-readable data push. `OP_TRUE` / `OP_FALSE` are the
 * Bitcoin opcodes. Other names must be real Bitcoin opcodes.
 *
 *
 */

const bitcoin = require('bitcoinjs-lib');
const {
  OP_IF,
  OP_NOTIF,
  OP_ELSE,
  OP_ENDIF,
  OP_VERIFY,
  OP_DROP,
  OP_TRUE,
  OP_FALSE,
  OP_CHECKSIG,
  OP_CHECKSIGVERIFY,
  OP_DUP,
  OP_EQUAL,
  OP_EQUALVERIFY,
  OP_SHA256,
  OP_HASH160,
  OP_VERIFY_MESSAGE,
  OP_CONTRACT
} = require('../constants');

/**
 * Script opcode bytes. Shared names are Bitcoin's. Fabric extensions follow.
 * @type {Object<string, number>}
 */
const SCRIPT_OPCODES = Object.freeze({
  OP_IF: parseInt(OP_IF, 16),
  OP_NOTIF: parseInt(OP_NOTIF, 16),
  OP_ELSE: parseInt(OP_ELSE, 16),
  OP_ENDIF: parseInt(OP_ENDIF, 16),
  OP_VERIFY: parseInt(OP_VERIFY, 16),
  OP_DROP: parseInt(OP_DROP, 16),
  OP_TRUE: parseInt(OP_TRUE, 16),
  OP_FALSE: parseInt(OP_FALSE, 16),
  OP_CHECKSIG: parseInt(OP_CHECKSIG, 16),
  OP_CHECKSIGVERIFY: parseInt(OP_CHECKSIGVERIFY, 16),
  OP_DUP: parseInt(OP_DUP, 16),
  OP_EQUAL: parseInt(OP_EQUAL, 16),
  OP_EQUALVERIFY: parseInt(OP_EQUALVERIFY, 16),
  OP_SHA256: parseInt(OP_SHA256, 16),
  OP_HASH160: parseInt(OP_HASH160, 16),
  OP_VERIFY_MESSAGE: null,
  OP_CONTRACT: null
});

/**
 * Fabric opcodes have no Bitcoin byte. A script may end with one of them.
 * @type {Set<string>}
 */
const FABRIC_OPS = new Set(['OP_VERIFY_MESSAGE', 'OP_CONTRACT']);

/**
 * @param {Array<{ op: string, args: Array<string> }>} steps
 * @returns {{ ok: true, bitcoin: Array<object>, tail: (object|null) }|{ ok: false, error: string }}
 */
function splitFabricTail (steps) {
  const bitcoinSteps = [];
  let tail = null;
  const list = Array.isArray(steps) ? steps : [];
  for (let i = 0; i < list.length; i++) {
    const step = list[i];
    if (step && FABRIC_OPS.has(step.op)) {
      if (tail || i !== list.length - 1) {
        return { ok: false, error: 'a script has one Fabric opcode' };
      }
      tail = step;
      continue;
    }
    if (tail) return { ok: false, error: 'a script has one Fabric opcode' };
    bitcoinSteps.push(step);
  }
  return { ok: true, bitcoin: bitcoinSteps, tail: tail };
}

/**
 * @param {string} name
 * @returns {number}
 */
function scriptOpcode (name) {
  if (Object.prototype.hasOwnProperty.call(SCRIPT_OPCODES, name)) {
    const code = SCRIPT_OPCODES[name];
    if (bitcoin.opcodes[name] != null && bitcoin.opcodes[name] !== code) {
      throw new Error('script opcode ' + name + ' does not match Bitcoin');
    }
    return code;
  }
  const code = bitcoin.opcodes[name];
  if (code == null) throw new Error('not a bitcoin opcode: ' + name);
  return code;
}

/**
 * @param {Array<{ op: string, args: Array<string> }>} steps
 * @returns {{ hex: string, asm: string }}
 */
function compileSteps (steps) {
  const { immediateBytes } = require('./machine').opcodes;
  const chunks = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.op === 'OP_VERIFY_MESSAGE' || step.op === 'OP_CONTRACT') {
      throw new Error('Fabric opcode is not a script byte: ' + step.op);
    }
    if (step.op === 'OP_PUSH') {
      if (!step.args || !step.args.length) throw new Error('OP_PUSH requires a value');
      chunks.push(immediateBytes(step.args[0]));
      continue;
    }
    if ((step.op === 'OP_IF' || step.op === 'OP_NOTIF') && step.args && step.args.length) {
      chunks.push(immediateBytes(step.args[0]));
    }
    chunks.push(scriptOpcode(step.op));
  }
  const bytecode = bitcoin.script.compile(chunks);
  return {
    hex: Buffer.from(bytecode).toString('hex'),
    asm: bitcoin.script.toASM(bytecode)
  };
}

return {
  SCRIPT_OPCODES,
  scriptOpcode,
  compileSteps,
  splitFabricTail
};

})();
const { compileSteps } = programScriptBitcoin;

const EXECUTION_RUN_KIND = 'ExecutionRun';
const FABRIC_PROGRAM_RUN_KIND = 'FabricProgramRun';

/**
 * @param {object} [result]
 * @returns {{ ok: boolean, stepsExecuted: number|null, error: string|null, trace: any[], stack: any[] }}
 */
function normalizeExecutionResult (result) {
  const r = result && typeof result === 'object' ? result : {};
  return {
    ok: !!r.ok,
    stepsExecuted: r.stepsExecuted != null ? Number(r.stepsExecuted) : null,
    error: r.ok ? null : (r.error != null ? String(r.error) : null),
    trace: Array.isArray(r.trace) ? r.trace : [],
    stack: Array.isArray(r.stack) ? r.stack : []
  };
}

/**
 * Legacy Hub digest: SHA-256 over canonical ExecutionRun body (contractId-scoped).
 * @param {string} contractId
 * @param {object} result
 * @returns {string} 64-char lowercase hex
 */
function computeExecutionRunCommitmentHex (contractId, result) {
  const id = String(contractId || '').trim();
  if (!id) throw new Error('contractId required');
  const r = normalizeExecutionResult(result);
  const body = {
    version: 1,
    kind: EXECUTION_RUN_KIND,
    contractId: id,
    ok: r.ok,
    stepsExecuted: r.stepsExecuted,
    error: r.error,
    trace: r.trace,
    stack: r.stack
  };
  return crypto.createHash('sha256')
    .update(Buffer.from(fabricCanonicalJson(body), 'utf8'))
    .digest('hex');
}

/**
 * Nested ExecutionRun under FabricProgramRun (compat when no Program instance).
 * @param {object} opts
 * @returns {string}
 */
function computeFabricProgramRunFromExecution (opts = {}) {
  const programHash = String(opts.programHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(programHash)) {
    throw new Error('programHash required (64-hex)');
  }
  const contractId = String(opts.contractId || '').trim();
  if (!contractId) throw new Error('contractId required');
  const r = normalizeExecutionResult(opts.result);
  const body = {
    version: 1,
    kind: FABRIC_PROGRAM_RUN_KIND,
    programHash,
    result: jsonSafe({
      kind: EXECUTION_RUN_KIND,
      contractId,
      ok: r.ok,
      stepsExecuted: r.stepsExecuted,
      error: r.error,
      trace: r.trace,
      stack: r.stack
    })
  };
  return crypto.createHash('sha256')
    .update(Buffer.from(fabricCanonicalJson(body), 'utf8'))
    .digest('hex');
}

/**
 * Build forward-compatible RunExecutionContract digest fields.
 *
 * @param {object} opts
 * @param {string} opts.contractId
 * @param {string} [opts.programHash]
 * @param {object} opts.result
 * @param {object} [opts.program] Program instance with runCommitmentHex()
 * @returns {object}
 */
function buildExecutionRunOutput (opts = {}) {
  const contractId = String(opts.contractId || '').trim();
  if (!contractId) throw new Error('contractId required');
  const r = normalizeExecutionResult(opts.result);
  const executionRunCommitmentHex = computeExecutionRunCommitmentHex(contractId, r);

  let programHashRaw = opts.programHash != null
    ? String(opts.programHash).trim().toLowerCase()
    : '';
  if (!programHashRaw && opts.program && opts.program.programHash) {
    programHashRaw = String(opts.program.programHash).trim().toLowerCase();
  }
  const programHash = /^[0-9a-f]{64}$/.test(programHashRaw) ? programHashRaw : null;

  let fabricProgramRunCommitmentHex = null;
  let fabricProgramRun = null;
  if (programHash) {
    const named = opts.result && opts.result.runCommitmentHex;
    if (named && /^[0-9a-f]{64}$/i.test(String(named))) {
      // Machine already named the run by its transaction id.
      fabricProgramRunCommitmentHex = String(named).trim().toLowerCase();
    } else if (opts.program && typeof opts.program.runCommitmentHex === 'function' && r.ok) {
      const tip = opts.result && opts.result.tip != null
        ? opts.result.tip
        : (r.stack.length ? r.stack[r.stack.length - 1] : null);
      fabricProgramRunCommitmentHex = String(opts.program.runCommitmentHex({
        tip,
        stack: r.trace.length ? r.trace : r.stack
      })).toLowerCase();
    } else {
      fabricProgramRunCommitmentHex = computeFabricProgramRunFromExecution({
        programHash,
        contractId,
        result: r
      });
    }
    fabricProgramRun = {
      kind: FABRIC_PROGRAM_RUN_KIND,
      programHash,
      runCommitmentHex: fabricProgramRunCommitmentHex
    };
  }

  return {
    programHash,
    runCommitmentHex: fabricProgramRunCommitmentHex || executionRunCommitmentHex,
    executionRunCommitmentHex,
    fabricProgramRunCommitmentHex,
    fabricProgramRun
  };
}


const LANGUAGES = Object.freeze([
  'fabric',
  'javascript',
  'script',
  'tapscript',
  'simplicity',
  'asm'
]);

const LANGUAGE_ALIASES = Object.freeze({
  'fabric-opcodes': 'fabric',
  'fabric-execution': 'fabric',
  'bitcoin-script': 'script'
});

/**
 * @param {string} name
 * @returns {string}
 */
function canonicalLanguage (name) {
  const raw = String(name || 'fabric').trim().toLowerCase();
  return LANGUAGE_ALIASES[raw] || raw;
}

/**
 * `fabric` is one language. A structured step list is the execution form.
 * A script string or opcode names are the opcode form.
 * @param {Object} [settings]
 * @returns {string} `opcodes` or `execution`
 */
function fabricFormOf (settings) {
  const bag = settings || {};
  const raw = String(bag.language || '').trim().toLowerCase();
  if (raw === 'fabric-execution') return 'execution';
  if (raw === 'fabric-opcodes') return 'opcodes';
  const source = bag.source;
  if (source && typeof source === 'object' && !Buffer.isBuffer(source) && !Array.isArray(source)) {
    return 'execution';
  }
  const steps = Array.isArray(bag.steps) ? bag.steps : [];
  if (steps.length && steps[0] && typeof steps[0] === 'object') return 'execution';
  return 'opcodes';
}

class Program extends Circuit {
  /**
   * @param {object} [settings]
   * @param {string} [settings.language]
   * @param {string|object} [settings.source]
   * @param {*} [settings.bytecode]
   * @param {string[]} [settings.steps]
   * @param {string} [settings.programId]
   */
  constructor (settings = {}) {
    super(settings);

    const incoming = Object.assign({
      language: 'fabric',
      source: null,
      bytecode: null,
      steps: [],
      instructions: [],
      programId: null
    }, settings);
    const form = fabricFormOf(incoming);
    incoming.language = canonicalLanguage(incoming.language);
    incoming.fabricForm = incoming.language === 'fabric' ? form : null;
    this.settings = incoming;

    this.circuit = new Circuit();
    this.script = new Script();
    this.state = {};

    if (Array.isArray(this.settings.instructions) && this.settings.instructions.length &&
        !(this.settings.steps && this.settings.steps.length)) {
      this.settings.steps = this.settings.instructions.slice();
    }

    return this;
  }

  /**
   * @param {Object} [opts]
   * @param {string} [opts.language]
   * @param {*} [opts.source]
   * @param {*} [opts.bytecode]
   * @param {Array.<string>} [opts.steps]
   * @param {string} [opts.programId]
   * @returns {Program}
   */
  static from (opts = {}) {
    return new Program(opts);
  }

  /**
   * Program run sealed on a contract tip (`content.program`, `content.meta.program`, or `tip.program`).
   * @param {object} [tip]
   * @returns {({programHash: (string|null), runCommitmentHex: (string|null), programId: (string|null), clock: (number|null)}|null)}
   */
  static runFromTip (tip = {}) {
    const content = tip && tip.content && typeof tip.content === 'object' ? tip.content : {};
    const bag = content.program
      || (content.meta && content.meta.program)
      || tip.program
      || null;
    if (!bag || typeof bag !== 'object') return null;
    const programHash = bag.programHash ? String(bag.programHash).trim().toLowerCase() : null;
    const runCommitmentHex = bag.runCommitmentHex
      ? String(bag.runCommitmentHex).trim().toLowerCase()
      : (bag.runCommitment ? String(bag.runCommitment).trim().toLowerCase() : null);
    if (!programHash && !runCommitmentHex) return null;
    return {
      programHash: programHash && /^[0-9a-f]{64}$/.test(programHash) ? programHash : null,
      runCommitmentHex: runCommitmentHex && /^[0-9a-f]{64}$/.test(runCommitmentHex)
        ? runCommitmentHex
        : null,
      programId: bag.programId != null ? String(bag.programId) : null,
      clock: bag.clock != null ? Number(bag.clock) : (tip.clock != null ? Number(tip.clock) : null)
    };
  }

  /**
   * True when a contract genesis declares a Program / opcode surface that withdrawals must bind.
   * @param {object} [genesis] raw or {@link Contract.normalizeGenesis} output
   * @returns {boolean}
   */
  static requiresBinding (genesis = {}) {
    const g = genesis && typeof genesis === 'object' ? genesis : {};
    const spend = g.spendPolicy && typeof g.spendPolicy === 'object' ? g.spendPolicy : {};
    if (spend.requireProgramRun === true || g.requireProgramRun === true) return true;
    const interfaces = Array.isArray(g.interfaces) ? g.interfaces.map(String) : [];
    if (interfaces.some((i) => /^(arc\.)?program$|^fabric\.program$/i.test(i))) return true;
    const opcodes = (g.primitives && Array.isArray(g.primitives.opcodes))
      ? g.primitives.opcodes
      : (Array.isArray(g.opcodes) ? g.opcodes : []);
    return opcodes.length > 0;
  }

  /**
   * Fold a Machine/Program run onto tip content without touching P2TR keys.
   * Returns a shallow-cloned tip; the caller persists / digests it.
   * @param {object} tip contract tip
   * @param {Object} run
   * @param {string} run.programHash
   * @param {string} run.runCommitmentHex
   * @param {string} [run.programId]
   * @param {number} [run.clock]
   * @returns {object} tip with `content.program`
   */
  static bindRun (tip = {}, run = {}) {
    const programHash = String(run.programHash || '').trim().toLowerCase();
    const runCommitmentHex = String(run.runCommitmentHex || run.runCommitment || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(programHash)) {
      throw new Error('Program.bindRun: programHash required (64-hex)');
    }
    if (!/^[0-9a-f]{64}$/.test(runCommitmentHex)) {
      throw new Error('Program.bindRun: runCommitmentHex required (64-hex)');
    }
    const prev = tip && typeof tip === 'object' ? tip : {};
    const content = Object.assign({}, prev.content && typeof prev.content === 'object' ? prev.content : {});
    content.program = {
      kind: FABRIC_PROGRAM_RUN_KIND,
      programHash,
      runCommitmentHex,
      programId: run.programId != null ? String(run.programId) : null,
      clock: run.clock != null ? Number(run.clock) : (prev.clock != null ? Number(prev.clock) : null),
      boundAt: run.boundAt || new Date().toISOString()
    };
    return Object.assign({}, prev, { content });
  }

  /**
   * Check a withdrawal's (or any object's) program digests against tip / genesis policy.
   * @param {Object} opts
   * @param {Object} [opts.object] withdrawal body
   * @param {Object} [opts.tip]
   * @param {Object} [opts.genesis]
   * @returns {{ok: boolean, error: (string|undefined)}}
   */
  static validateBinding (opts = {}) {
    const object = opts.object && typeof opts.object === 'object' ? opts.object : {};
    const tip = opts.tip && typeof opts.tip === 'object' ? opts.tip : {};
    const genesis = opts.genesis && typeof opts.genesis === 'object' ? opts.genesis : {};
    const tipProgram = Program.runFromTip(tip);
    const required = Program.requiresBinding(genesis);

    const reqHash = object.programHash
      ? String(object.programHash).trim().toLowerCase()
      : null;
    const reqRun = object.runCommitmentHex
      ? String(object.runCommitmentHex).trim().toLowerCase()
      : (object.runCommitment ? String(object.runCommitment).trim().toLowerCase() : null);

    if (required) {
      if (!tipProgram || !tipProgram.programHash || !tipProgram.runCommitmentHex) {
        return {
          ok: false,
          error: 'tip.content.program (programHash + runCommitmentHex) required for program-bound contract'
        };
      }
      if (!reqHash || !reqRun) {
        return {
          ok: false,
          error: 'withdrawal programHash + runCommitmentHex required when tip seals a Program run'
        };
      }
    }

    // If either side carries program digests, they must agree.
    if (reqHash || reqRun || tipProgram) {
      if (!tipProgram || !tipProgram.programHash || !tipProgram.runCommitmentHex) {
        if (reqHash || reqRun) {
          return { ok: false, error: 'withdrawal carries program digests but tip has no sealed Program run' };
        }
        return { ok: true };
      }
      if (!reqHash || !reqRun) {
        if (required || tipProgram.programHash) {
          return {
            ok: false,
            error: 'withdrawal must include programHash + runCommitmentHex matching tip.content.program'
          };
        }
        return { ok: true };
      }
      if (!/^[0-9a-f]{64}$/.test(reqHash) || !/^[0-9a-f]{64}$/.test(reqRun)) {
        return { ok: false, error: 'programHash and runCommitmentHex must be 64-hex' };
      }
      if (reqHash !== tipProgram.programHash) {
        return { ok: false, error: 'programHash does not match tip.content.program' };
      }
      if (reqRun !== tipProgram.runCommitmentHex) {
        return { ok: false, error: 'runCommitmentHex does not match tip.content.program (stale or forged run)' };
      }
    }

    return { ok: true };
  }

  /**
   * Check a `Machine.runProgram` result against `program.runCommitmentHex`.
   * @param {Object} opts
   * @param {Program} opts.program needs `programHash` + `runCommitmentHex`
   * @param {Object} opts.run `{ tip, trace, runCommitmentHex }` (`stack` in place of `trace` also works)
   * @returns {{ok: boolean, error: (string|undefined), programHash: (string|undefined), runCommitmentHex: (string|undefined), kind: (string|undefined)}}
   */
  static verifyMachineRun (opts = {}) {
    const program = opts.program;
    const run = opts.run && typeof opts.run === 'object' ? opts.run : {};
    if (!program || typeof program.runCommitmentHex !== 'function') {
      return { ok: false, error: 'program with runCommitmentHex required' };
    }
    const programHash = String(program.programHash || program.hash && program.hash() || '')
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(programHash)) {
      return { ok: false, error: 'program.programHash unavailable' };
    }
    // The name of a run is the txid Transaction.fromRun assigns. Recompute it
    // from the same fields Machine committed, including a pre-seeded stack.
    const Transaction = require('./transaction');
    const expected = String(Transaction.fromRun(run).txid).toLowerCase();
    const got = run.runCommitmentHex != null
      ? String(run.runCommitmentHex).trim().toLowerCase()
      : null;
    if (!got || got !== expected) {
      return {
        ok: false,
        error: 'Machine runCommitmentHex does not match the run transaction id'
      };
    }
    return {
      ok: true,
      programHash,
      runCommitmentHex: expected,
      kind: FABRIC_PROGRAM_RUN_KIND
    };
  }

  /**
   * Stable id for a program run (tests / logging; not a wire type).
   * @param {string} programHash
   * @param {string} runCommitmentHex
   * @returns {string}
   */
  static runId (programHash, runCommitmentHex) {
    return crypto.createHash('sha256')
      .update(String(programHash || '').toLowerCase() + ':' + String(runCommitmentHex || '').toLowerCase())
      .digest('hex');
  }

  get language () {
    return canonicalLanguage(this.settings.language || 'fabric');
  }

  /**
   * Which `fabric` program this is. Null for every other language.
   * @returns {string|null}
   */
  get fabricForm () {
    if (this.language !== 'fabric') return null;
    return this.settings.fabricForm || fabricFormOf(this.settings);
  }

  get source () {
    return this.settings.source;
  }

  get bytecode () {
    return this.settings.bytecode;
  }

  get steps () {
    return Array.isArray(this.settings.steps) ? this.settings.steps : [];
  }

  get programId () {
    if (this.settings.programId) return String(this.settings.programId);
    return this.programHash.slice(0, 32);
  }

  get programHash () {
    return this.hash();
  }

  /**
   * Content-address of language + source/bytecode/steps.
   * @returns {string} 64-char hex
   */
  hash () {
    if (this.language === 'fabric' && this.fabricForm !== 'execution') {
      const reduced = canonicalOpcodeProgram(this.settings.source, this.steps.slice());
      if (reduced.ok && reduced.steps.length) {
        const parsed = parseScript(reduced.source);
        if (parsed.ok && parsed.steps.length) {
          const split = programScriptBitcoin.splitFabricTail(parsed.steps);
          if (split.ok) {
            // A Fabric opcode is not a script byte. Hashing only the Bitcoin
            // prefix would make `OP_TRUE` and `OP_TRUE OP_VERIFY_MESSAGE` one program.
            if (split.tail) {
              return Hash256.compute('Fabric/OpcodeProgram/v1\0' + parsed.inline);
            }
            const compiled = split.bitcoin.length ? compileSteps(split.bitcoin) : { hex: '' };
            return Hash256.compute(Buffer.from(compiled.hex, 'hex'));
          }
        }
      }
    }
    const body = fabricCanonicalJson({
      language: this.language,
      source: this.settings.source != null ? jsonSafe(this.settings.source) : null,
      bytecode: this.settings.bytecode != null ? jsonSafe(this.settings.bytecode) : null,
      steps: this.steps
    });
    return Hash256.compute(Buffer.from(body, 'utf8'));
  }

  toJSON () {
    return {
      language: this.language,
      source: this.settings.source,
      bytecode: this.settings.bytecode,
      steps: this.steps.slice(),
      programId: this.programId,
      programHash: this.programHash
    };
  }

  /**
   * Normalize language-specific form into `steps` / `bytecode`.
   * @returns {{ok: boolean, error: (string|undefined), program: (Program|undefined)}}
   */
  compile () {
    const lang = this.language;
    if (!LANGUAGES.includes(lang)) {
      return { ok: false, error: `unsupported language: ${lang}` };
    }

    if (lang === 'fabric' && this.fabricForm === 'execution') {
      let src = this.settings.source;
      if ((!src || typeof src !== 'object') && Array.isArray(this.settings.steps) &&
          this.settings.steps.length && typeof this.settings.steps[0] === 'object') {
        src = { version: 1, steps: this.settings.steps };
      }
      if (!src || typeof src !== 'object' || Array.isArray(src)) {
        return { ok: false, error: 'fabric requires source object with steps[]' };
      }
      if (!Array.isArray(src.steps)) {
        return { ok: false, error: 'fabric source.steps must be an array' };
      }
      const safe = jsonSafe(src);
      this.settings.source = safe;
      this.settings.bytecode = safe;
      this.settings.steps = [];
      this.settings.instructions = [];
      this.settings.fabricForm = 'execution';
      return { ok: true, program: this };
    }

    if (lang === 'fabric') {
      const reduced = canonicalOpcodeProgram(this.settings.source, this.steps.slice());
      if (!reduced.ok) return { ok: false, error: reduced.error };
      const parsed = parseScript(reduced.source);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const split = programScriptBitcoin.splitFabricTail(parsed.steps);
      if (!split.ok) return { ok: false, error: split.error };
      let hex = '';
      try {
        hex = split.bitcoin.length ? compileSteps(split.bitcoin).hex : '';
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'script compile failed' };
      }
      this.settings.source = reduced.source;
      this.settings.steps = reduced.steps;
      this.settings.bytecode = hex;
      this.settings.instructions = reduced.steps.slice();
      return { ok: true, program: this };
    }

    if (lang === 'javascript') {
      let steps = this.steps.slice();
      if (!steps.length && typeof this.settings.source === 'string') {
        steps = this.settings.source.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      } else if (!steps.length && this.settings.source && typeof this.settings.source === 'object') {
        steps = Object.keys(this.settings.source);
      }
      this.settings.steps = steps;
      this.settings.bytecode = steps.slice();
      return { ok: true, program: this };
    }

    if (lang === 'script' || lang === 'tapscript') {
      try {
        const bitcoin = require('bitcoinjs-lib');
        let compiled = null;
        if (Buffer.isBuffer(this.settings.bytecode)) {
          compiled = this.settings.bytecode;
        } else if (typeof this.settings.bytecode === 'string' && /^[0-9a-fA-F]+$/.test(this.settings.bytecode)) {
          compiled = Buffer.from(this.settings.bytecode, 'hex');
        } else if (Array.isArray(this.settings.source)) {
          compiled = bitcoin.script.compile(this.settings.source);
        } else if (typeof this.settings.source === 'string') {
          const parts = this.settings.source.trim().split(/\s+/).filter(Boolean);
          const chunks = parts.map((p) => {
            if (p.startsWith('OP_') && bitcoin.opcodes[p] != null) return bitcoin.opcodes[p];
            if (/^[0-9a-fA-F]+$/.test(p) && p.length % 2 === 0) return Buffer.from(p, 'hex');
            throw new Error(`unrecognized script token: ${p}`);
          });
          compiled = bitcoin.script.compile(chunks);
        } else {
          return { ok: false, error: 'script requires source asm string, opcode array, or bytecode hex' };
        }
        this.settings.bytecode = compiled;
        let asm = '';
        try {
          asm = bitcoin.script.toASM(compiled);
        } catch (_) {
          asm = '';
        }
        this.settings.steps = asm ? asm.split(' ') : [];
        this.settings.kind = lang === 'tapscript' ? 'tapscript' : 'script';
        this.settings.language = lang;
        return { ok: true, program: this };
      } catch (err) {
        return {
          ok: false,
          error: err && err.message ? err.message : 'script compile failed'
        };
      }
    }

    if (lang === 'simplicity') {
      const Simplicity = require('./simplicity');
      const checked = Simplicity.check(this.settings.source);
      if (!checked.ok) return { ok: false, error: checked.error };
      this.settings.bytecode = checked.canonical;
      this.settings.steps = [];
      return { ok: true, program: this };
    }

    if (lang === 'asm') {
      return {
        ok: false,
        error: 'asm compile not implemented — use Compiler frontend when available'
      };
    }

    return { ok: false, error: `unsupported language: ${lang}` };
  }

  /**
   * L1 redeem script scaffold (bitcoin-script only).
   * @returns {{ok: boolean, error: (string|undefined), scriptHex: (string|undefined), asm: (string|undefined)}}
   */
  toRedeemScript () {
    if (this.language !== 'script' && this.language !== 'tapscript') {
      return { ok: false, error: 'toRedeemScript requires language script or tapscript' };
    }
    const compiled = this.compile();
    if (!compiled.ok) return { ok: false, error: compiled.error };
    const buf = Buffer.isBuffer(this.settings.bytecode)
      ? this.settings.bytecode
      : Buffer.from(String(this.settings.bytecode || ''), 'hex');
    let asm = null;
    try {
      const bitcoin = require('bitcoinjs-lib');
      asm = bitcoin.script.toASM(buf);
    } catch (_) {
      asm = null;
    }
    return {
      ok: true,
      scriptHex: buf.toString('hex'),
      asm
    };
  }

  /**
   * Stable digest binding program identity to a compute result (L1 / OP_RETURN / witness).
   * @param {*} result
   * @returns {string} 64-char hex
   */
  runCommitmentHex (result) {
    const body = fabricCanonicalJson({
      version: 1,
      kind: 'FabricProgramRun',
      programHash: this.programHash,
      result: jsonSafe(result == null ? null : result)
    });
    return crypto.createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
  }

  step () {
    return this;
  }

  async start () {
    return this;
  }
}

Program.LANGUAGES = LANGUAGES;
Program.canonicalLanguage = canonicalLanguage;
Program.fabricFormOf = fabricFormOf;
Program.EXECUTION_RUN_KIND = EXECUTION_RUN_KIND;
Program.FABRIC_PROGRAM_RUN_KIND = FABRIC_PROGRAM_RUN_KIND;
Program.normalizeExecutionResult = normalizeExecutionResult;
Program.computeExecutionRunCommitmentHex = computeExecutionRunCommitmentHex;
Program.computeFabricProgramRunFromExecution = computeFabricProgramRunFromExecution;
Program.buildExecutionRunOutput = buildExecutionRunOutput;

/**
 * Setup-phase manifest schema (v1).
 * @param {object} raw
 * @returns {Object} `ok`, `manifest` when accepted, and `error` when refused
 */
function parseProgramManifestV1 (raw) {
  const sidechainState = require('./chain').sidechain;
  const { normalizeSignatureScheme } = require('./witness').BLS;
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'manifest must be an object' };
  const version = Number(raw.version);
  if (version !== 1) return { ok: false, error: 'unsupported manifest version' };
  const programId = typeof raw.programId === 'string' ? raw.programId.trim() : '';
  const programHash = typeof raw.programHash === 'string' ? raw.programHash.trim() : '';
  if (!programId || !programHash) return { ok: false, error: 'programId and programHash are required' };
  const allowedMessageTypes = Array.isArray(raw.allowedMessageTypes)
    ? raw.allowedMessageTypes.filter((t) => typeof t === 'string')
    : [];
  const federation = raw.federation && typeof raw.federation === 'object'
    ? {
        validators: Array.isArray(raw.federation.validators)
          ? raw.federation.validators.filter((v) => typeof v === 'string')
          : [],
        threshold: Math.max(1, Number(raw.federation.threshold) || 1),
        signatureScheme: normalizeSignatureScheme(raw.federation.signatureScheme)
      }
    : null;
  let sidechainPolicy = null;
  if (raw.sidechainPolicy && typeof raw.sidechainPolicy === 'object') {
    try {
      sidechainPolicy = sidechainState.parseStatechainPathPolicy(raw.sidechainPolicy);
    } catch (err) {
      return {
        ok: false,
        error: `invalid sidechainPolicy: ${err && err.message ? err.message : err}`
      };
    }
  }
  return {
    ok: true,
    manifest: {
      version: 1,
      programId,
      programHash,
      allowedMessageTypes,
      federation,
      sidechainPolicy
    }
  };
}

/** @deprecated Use {@link parseProgramManifestV1}. */
const parseDistributedManifestV1 = parseProgramManifestV1;

Program.parseProgramManifestV1 = parseProgramManifestV1;
Program.parseDistributedManifestV1 = parseDistributedManifestV1;

module.exports = Program;

const program_run = (function () {
/**
 * Federation attestation strings for execution program runs.
 */

const crypto = require('crypto');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const keyHasPrivateSigningMaterial = require('./key').hasPrivateSigningMaterial;


const EXECUTION_RUN_SIGNING_KIND = 'FabricProgramRun';

/**
 * UTF-8 string federation members sign for an execution run commitment.
 * @param {Object} run
 * @param {string} run.programHash
 * @param {string} run.runCommitmentHex
 * @param {string|null} [run.contractId]
 * @returns {string}
 */
function signingStringForExecutionRun (run) {
  return fabricCanonicalJson({
    version: 1,
    kind: EXECUTION_RUN_SIGNING_KIND,
    programHash: String(run.programHash || ''),
    runCommitmentHex: String(run.runCommitmentHex || '').toLowerCase(),
    contractId: run.contractId != null ? String(run.contractId) : null
  });
}

/**
 * SHA-256 hex digest of {@link signingStringForExecutionRun}.
 * @param {Object} run
 * @param {string} run.programHash
 * @param {string} run.runCommitmentHex
 * @param {string|null} [run.contractId]
 * @returns {string}
 */
function executionRunCommitmentDigestHex (run) {
  const s = signingStringForExecutionRun(run);
  return crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

/**
 * Build federation witness for an execution run attestation.
 * @param {Object} opts
 * @param {string} opts.programHash
 * @param {string} opts.runCommitmentHex
 * @param {string|null} [opts.contractId]
 * @param {Object} opts.signKey
 * @param {string[]} [opts.validators]
 * @param {number} [opts.threshold]
 * @returns {object|null}
 */
function buildFederationWitnessForExecutionRun (opts) {
  const signKey = opts.signKey;
  if (!signKey || typeof signKey.signSchnorr !== 'function') return null;
  if (!keyHasPrivateSigningMaterial(signKey)) return null;
  const msgBuf = Buffer.from(signingStringForExecutionRun(opts), 'utf8');
  const sigHex = signKey.signSchnorr(msgBuf, require('./beacon').FEDERATION_WITNESS_TAG).toString('hex');
  const pk = signKey.pubkey != null ? String(signKey.pubkey) : '';
  if (!pk) return null;
  const witness = { version: 1, signatures: { [pk]: sigHex } };
  if (Array.isArray(opts.validators) && opts.validators.length) {
    witness.validators = opts.validators.slice();
    witness.threshold = Math.max(1, Number(opts.threshold) || 1);
  }
  return witness;
}

/**
 * Verify federation witness over an execution run attestation.
 * @param {Object} run
 * @param {string} run.programHash
 * @param {string} run.runCommitmentHex
 * @param {string|null} [run.contractId]
 * @param {object|null} federationWitness
 * @param {string[]} validators
 * @param {number} threshold
 * @returns {boolean}
 */
function verifyExecutionRunFederationWitness (run, federationWitness, validators, threshold) {
  const msgBuf = Buffer.from(signingStringForExecutionRun(run), 'utf8');
  return require('./beacon').verifyFederationWitnessOnMessage(msgBuf, federationWitness, validators, threshold);
}
  return {
    EXECUTION_RUN_SIGNING_KIND,
    signingStringForExecutionRun,
    executionRunCommitmentDigestHex,
    buildFederationWitnessForExecutionRun,
    verifyExecutionRunFederationWitness
  };
})();
Program.EXECUTION_RUN_SIGNING_KIND = program_run.EXECUTION_RUN_SIGNING_KIND;
Program.signingStringForExecutionRun = program_run.signingStringForExecutionRun;
Program.executionRunCommitmentDigestHex = program_run.executionRunCommitmentDigestHex;
Program.buildFederationWitnessForExecutionRun = program_run.buildFederationWitnessForExecutionRun;
Program.verifyExecutionRunFederationWitness = program_run.verifyExecutionRunFederationWitness;

const programBlinded = (function () {

/**
 * Blinded-execution circuit composition / commitment scaffold.
 *
 * Matches Fabric's Yao-oriented methodology at the **composition** layer:
 * garbler publishes initial state + rules, peers coordinate via
 * ContractProposal accept/reject, then a content-addressed circuit
 * commitment binds the simplest useful L1 surface (hashlock Taproot).
 *
 * This is **not** Yao gate garbling / OT. Real GC remains a future backend
 * behind the same digests.
 *
 *
 * @see docs/PROGRAM.md
 * @see docs/CONTRACT_PROPOSAL.md
 */

const crypto = require('crypto');

const Actor = require('./actor');
const Key = require('./key');

const CIRCUIT_DECISION_TAG = require('./key').TAGS.CIRCUIT_DECISION;
const Program = require('./program');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const { jsonSafe } = fabricCanonicalJson;
function policyApi () {
  return require('./policy');
}

const SESSION_VERSION = 1;
const HASHLOCK_LEAF_ID = 'blinded-execution-hashlock';
/** Protocol string version for {@link decisionSigningMessage} (v2 binds `at`). */
const DECISION_SIGNING_VERSION = 2;

/**
 * Normalize a decision timestamp for signing / coordination.
 * @param {*} value
 * @returns {number} non-negative safe integer
 */
function normalizeDecisionAt (value) {
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) {
    throw new Error('blindedExecutionCircuit: at must be a non-negative safe integer');
  }
  return n;
}

/**
 * Canonical UTF-8 message for BIP340 accept/reject attestations.
 * Version 2 binds `at` so a relay cannot pair a valid signature with an
 * arbitrary timestamp on first delivery (PR #183).
 * @param {object} fields
 * @returns {string}
 */
function decisionSigningMessage (fields = {}) {
  const sessionId = String(fields.sessionId || '').trim().toLowerCase();
  const proposalMerkleRoot = String(fields.proposalMerkleRoot || '').trim().toLowerCase();
  const decision = String(fields.decision || '').trim().toLowerCase();
  const at = normalizeDecisionAt(fields.at);
  return `fabric:blinded-execution-decision:${DECISION_SIGNING_VERSION}:${sessionId}:${proposalMerkleRoot}:${decision}:${at}`;
}

/**
 * @param {string|Buffer} hexOrBuf
 * @returns {string} lowercase 64-hex
 */
function sha256Hex (hexOrBuf) {
  const buf = Buffer.isBuffer(hexOrBuf)
    ? hexOrBuf
    : Buffer.from(String(hexOrBuf), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * @param {*} value
 * @returns {string} 64-hex digest of canonical JSON
 */
function digestCanonical (value) {
  return sha256Hex(Buffer.from(fabricCanonicalJson(jsonSafe(value)), 'utf8'));
}

/**
 * @param {unknown} list
 * @returns {string[]} sorted unique compressed pubkey hex
 */
function normalizeParties (list) {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    const s = String(raw || '').trim().toLowerCase().replace(/^0x/i, '');
    if (!/^(02|03)[0-9a-f]{64}$/.test(s)) {
      throw new Error('blindedExecutionCircuit: party pubkey must be 33-byte compressed hex');
    }
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  out.sort();
  return out;
}

/**
 * @param {Program|object} programOrOpts
 * @returns {Program}
 */
function resolveProgram (programOrOpts) {
  if (programOrOpts instanceof Program) {
    if (!programOrOpts.steps.length && programOrOpts.settings && programOrOpts.settings.source) {
      programOrOpts.compile();
    }
    return programOrOpts;
  }
  const prog = Program.from(programOrOpts || { language: 'fabric-opcodes', steps: ['OP_TRUE'] });
  prog.compile();
  return prog;
}

/**
 * Initial circuit commitment over program, state, and coordinator set.
 * @param {{ programHash: string, stateDigest: string, parties: string[], name: string, garbler: string|null }} parts
 * @returns {string}
 */
function computeBaseCircuitCommitment (parts) {
  return digestCanonical({
    version: SESSION_VERSION,
    kind: 'BlindedExecutionCircuit',
    name: parts.name,
    programHash: parts.programHash,
    stateDigest: parts.stateDigest,
    parties: parts.parties.slice(),
    garbler: parts.garbler || null
  });
}

/**
 * @param {object[]} decisions
 * @returns {string|null}
 */
function computeCoordinationRoot (decisions) {
  if (!Array.isArray(decisions) || decisions.length === 0) return null;
  const digests = decisions.map((d) => digestCanonical({
    decision: d.decision,
    actorPubkey: d.actorPubkey,
    proposalMerkleRoot: d.proposalMerkleRoot,
    at: d.at
  })).sort();
  return digestCanonical({ version: SESSION_VERSION, decisions: digests });
}

/**
 * Garbler composes the initial CONTRACT_PUBLISH-shaped definition and session.
 *
 * Requires at least one coordinator/evaluator in `parties` so the circuit has
 * ≥2 peer roles (garbler + evaluator).
 *
 * @param {object} opts
 * @param {string} [opts.name]
 * @param {object} [opts.state] known initial state
 * @param {Program|object} [opts.program]
 * @param {string[]} opts.parties evaluator / coordinator compressed pubkeys
 * @param {string} [opts.garbler] garbler compressed pubkey
 * @param {string} opts.network bitcoin network name
 * @param {number} [opts.csvBlocks]
 * @param {number} [opts.threshold]
 * @returns {object} session
 */
function composeGarblerPublish (opts = {}) {
  const parties = normalizeParties(opts.parties);
  if (parties.length < 1) {
    throw new Error('composeGarblerPublish: at least one evaluator/coordinator party is required');
  }

  let garbler = opts.garbler != null
    ? String(opts.garbler).trim().toLowerCase().replace(/^0x/i, '')
    : null;
  if (garbler) {
    if (!/^(02|03)[0-9a-f]{64}$/.test(garbler)) {
      throw new Error('composeGarblerPublish: garbler must be 33-byte compressed hex');
    }
  } else {
    garbler = parties[0];
  }

  // Evaluators must be distinct from the garbler — a garbler-only accept must
  // never satisfy finalizeBlindedExecution.
  const evaluators = parties.filter((p) => p !== garbler);
  if (!evaluators.length) {
    throw new Error('composeGarblerPublish: at least one evaluator distinct from garbler is required');
  }

  const network = opts.network || opts.networkName;
  if (!network) throw new Error('composeGarblerPublish: network required');

  const name = opts.name != null ? String(opts.name) : 'blinded-execution';
  const state = opts.state != null && typeof opts.state === 'object' ? jsonSafe(opts.state) : {};
  const prog = resolveProgram(opts.program);
  const programHash = prog.programHash;
  const stateDigest = digestCanonical(state);
  const circuitCommitment = computeBaseCircuitCommitment({
    name,
    programHash,
    stateDigest,
    parties: evaluators,
    garbler
  });

  const signers = Array.from(new Set([garbler].concat(evaluators))).sort();
  const threshold = Math.max(1, Math.min(Number(opts.threshold) || 1, signers.length));
  const csvBlocks = Math.max(1, Number(opts.csvBlocks) || policyApi().DEFAULT_CSV_BLOCKS);

  const definition = {
    '@type': 'FabricContract',
    name,
    interfaces: ['arc.core', 'fabric.blinded-execution'],
    primitives: {
      messageTypes: ['ContractProposal', 'CONTRACT_MESSAGE'],
      opcodes: prog.steps.slice()
    },
    members: {
      signers,
      readers: ['*'],
      threshold
    },
    state,
    spendPolicy: {
      network: String(network),
      publisher: garbler,
      validators: signers,
      threshold,
      csvBlocks,
      // Withdrawals must carry this publish's run commitment. The flag is
      // not an input to the Taproot tree, so the vault address is unchanged.
      requireProgramRun: true
    },
    blindedExecution: {
      version: SESSION_VERSION,
      programHash,
      stateDigest,
      circuitCommitment,
      parties: evaluators.slice(),
      garbler
    }
  };

  const circuitId = new Actor({
    type: 'FabricContract',
    object: definition
  }).id;

  return {
    version: SESSION_VERSION,
    definition,
    circuitId,
    programHash,
    stateDigest,
    parties: evaluators.slice(),
    garbler,
    roles: {
      garbler,
      evaluators: evaluators.slice()
    },
    decisions: [],
    coordinationRoot: null,
    circuitCommitment,
    hashlockCommitmentHex: null,
    hashlockPreimageHex: null,
    runCommitmentHex: null,
    finalized: false,
    network: String(network),
    program: {
      language: prog.language,
      steps: prog.steps.slice(),
      programId: prog.programId
    }
  };
}

/**
 * Pubkeys allowed to record accept/reject on a session (garbler ∪ evaluators).
 * @param {object} session
 * @returns {Set<string>}
 */
function sessionRolePubkeys (session) {
  const allowed = new Set();
  const add = (raw) => {
    const s = String(raw || '').trim().toLowerCase().replace(/^0x/i, '');
    if (/^(02|03)[0-9a-f]{64}$/.test(s)) allowed.add(s);
  };
  add(session.garbler);
  for (const p of session.parties || []) add(p);
  if (session.roles && typeof session.roles === 'object') {
    add(session.roles.garbler);
    for (const e of session.roles.evaluators || []) add(e);
  }
  return allowed;
}

/**
 * Verify a ContractProposal and record accept/reject against the session.
 *
 * @param {object} opts
 * @param {object} opts.session
 * @param {object} opts.proposalPayload from buildContractProposalPayload
 * @param {'accept'|'reject'} opts.decision
 * @param {string} opts.actorPubkey compressed hex (must be session garbler or evaluator)
 * @param {string} opts.signature BIP340 hex over {@link decisionSigningMessage}
 * @param {number} opts.at non-negative integer bound into the signature and coordination root
 * @returns {object} updated session (shallow clone)
 */
function recordProposalDecision (opts = {}) {
  const session = opts.session;
  if (!session || typeof session !== 'object') {
    throw new Error('recordProposalDecision: session required');
  }
  if (session.finalized) {
    throw new Error('recordProposalDecision: session already finalized');
  }

  const decision = String(opts.decision || '').trim().toLowerCase();
  if (decision !== 'accept' && decision !== 'reject') {
    throw new Error('recordProposalDecision: decision must be accept or reject');
  }

  const actorPubkey = String(opts.actorPubkey || '').trim().toLowerCase().replace(/^0x/i, '');
  if (!/^(02|03)[0-9a-f]{64}$/.test(actorPubkey)) {
    throw new Error('recordProposalDecision: actorPubkey must be 33-byte compressed hex');
  }
  if (!sessionRolePubkeys(session).has(actorPubkey)) {
    throw new Error('recordProposalDecision: actorPubkey is not a session party');
  }

  const proposalPayload = opts.proposalPayload;
  const { verifyContractProposalPayload } = require('./contract').proposal;
  const verified = verifyContractProposalPayload(proposalPayload);
  if (!verified.ok) {
    throw new Error(`recordProposalDecision: invalid proposal (${verified.error || 'verify failed'})`);
  }

  const proposalMerkleRoot = proposalPayload.chain && proposalPayload.chain.merkleRoot
    ? String(proposalPayload.chain.merkleRoot).toLowerCase()
    : null;
  if (!proposalMerkleRoot || !/^[0-9a-f]{64}$/.test(proposalMerkleRoot)) {
    throw new Error('recordProposalDecision: proposal merkleRoot missing');
  }

  if (proposalPayload.contractId != null && session.circuitId &&
      String(proposalPayload.contractId) !== String(session.circuitId)) {
    throw new Error('recordProposalDecision: proposal contractId does not match session');
  }

  const sessionId = String(session.circuitId || session.id || '').trim().toLowerCase();
  if (!sessionId) {
    throw new Error('recordProposalDecision: session id required');
  }
  if (opts.at == null) {
    throw new Error('recordProposalDecision: at required (bound into decision signature)');
  }
  const at = normalizeDecisionAt(opts.at);
  const sigHex = String(opts.signature || '').trim().toLowerCase().replace(/^0x/i, '');
  if (!/^[0-9a-f]{128}$/.test(sigHex)) {
    throw new Error('recordProposalDecision: signature required (64-byte BIP340 hex)');
  }
  const msg = decisionSigningMessage({
    sessionId,
    proposalMerkleRoot,
    decision,
    at
  });
  const verifyKey = new Key({ public: actorPubkey });
  if (!verifyKey.verifySchnorr(msg, Buffer.from(sigHex, 'hex'), CIRCUIT_DECISION_TAG)) {
    throw new Error('recordProposalDecision: invalid decision signature');
  }

  const prior = Array.isArray(session.decisions) ? session.decisions : [];
  const existing = prior.find((d) =>
    d &&
    String(d.actorPubkey || '').toLowerCase() === actorPubkey &&
    String(d.proposalMerkleRoot || '').toLowerCase() === proposalMerkleRoot &&
    String(d.decision || '').toLowerCase() === decision
  );
  // Same actor/proposal/decision is idempotent. `at` is bound into the signature,
  // so a relay cannot swap timestamps; a later different `at` is a conflict.
  if (existing) {
    if (Number(existing.at) !== at) {
      throw new Error('recordProposalDecision: conflicting at for existing decision');
    }
    if (String(existing.signature || '').toLowerCase() !== sigHex) {
      throw new Error('recordProposalDecision: conflicting signature for existing decision');
    }
    return Object.assign({}, session, {
      decisions: prior.slice(),
      coordinationRoot: session.coordinationRoot || computeCoordinationRoot(prior)
    });
  }

  const entry = {
    decision,
    actorPubkey,
    proposalMerkleRoot,
    signature: sigHex,
    at
  };

  const decisions = prior.concat([entry]);
  const coordinationRoot = computeCoordinationRoot(decisions);

  return Object.assign({}, session, {
    decisions,
    coordinationRoot
  });
}

/**
 * Require ≥1 evaluator accept; fold coordination (+ optional run) into final digests.
 *
 * Hashlock binds `SHA256(preimage)` where preimage is the 32-byte finalized
 * circuit commitment. Because that digest is public, the L1 leaf MUST also
 * require a Schnorr sig from an authorized key (`preimage+sig`) — see
 * {@link bindBlindedExecutionToHashlock}.
 *
 * @param {object} opts
 * @param {object} opts.session
 * @param {string} [opts.runCommitmentHex]
 * @returns {object} finalized session
 */
function finalizeBlindedExecution (opts = {}) {
  const session = opts.session;
  if (!session || typeof session !== 'object') {
    throw new Error('finalizeBlindedExecution: session required');
  }
  if (session.finalized) {
    throw new Error('finalizeBlindedExecution: session already finalized');
  }

  const garblerHex = String(session.garbler || '').trim().toLowerCase().replace(/^0x/i, '');
  const evaluators = new Set(
    normalizeParties(
      (session.roles && session.roles.evaluators) ||
      session.parties ||
      []
    ).filter((p) => p !== garblerHex)
  );
  const accepts = (session.decisions || []).filter((d) => d.decision === 'accept');
  const evaluatorAccept = accepts.some((d) => {
    const actor = String(d.actorPubkey || '').trim().toLowerCase().replace(/^0x/i, '');
    return evaluators.has(actor);
  });
  if (!evaluatorAccept) {
    throw new Error('finalizeBlindedExecution: at least one evaluator accept is required');
  }

  let runCommitmentHex = opts.runCommitmentHex != null
    ? String(opts.runCommitmentHex).trim().toLowerCase().replace(/^0x/i, '')
    : (session.runCommitmentHex || null);
  if (runCommitmentHex != null && !/^[0-9a-f]{64}$/.test(runCommitmentHex)) {
    throw new Error('finalizeBlindedExecution: runCommitmentHex must be 64-hex');
  }

  const coordinationRoot = session.coordinationRoot || computeCoordinationRoot(session.decisions);
  const circuitCommitment = digestCanonical({
    version: SESSION_VERSION,
    kind: 'BlindedExecutionFinal',
    baseCircuitCommitment: session.circuitCommitment,
    coordinationRoot,
    runCommitmentHex: runCommitmentHex || null
  });

  const hashlockPreimage = Buffer.from(circuitCommitment, 'hex');
  const hashlockCommitmentHex = crypto.createHash('sha256').update(hashlockPreimage).digest('hex');

  return Object.assign({}, session, {
    coordinationRoot,
    circuitCommitment,
    runCommitmentHex: runCommitmentHex || null,
    hashlockPreimageHex: hashlockPreimage.toString('hex'),
    hashlockCommitmentHex,
    finalized: true
  });
}

/**
 * Bind a finalized session to the hashlock Taproot contract (simplest useful L1 surface).
 *
 * @param {object} opts
 * @param {object} opts.session finalized session
 * @param {string[]} [opts.validators] defaults to session signers
 * @param {string} [opts.publisher]
 * @param {string} [opts.network]
 * @param {number} [opts.threshold]
 * @param {number} [opts.csvBlocks]
 * @returns {object}
 */
function bindBlindedExecutionToHashlock (opts = {}) {
  const session = opts.session;
  if (!session || typeof session !== 'object') {
    throw new Error('bindBlindedExecutionToHashlock: session required');
  }
  if (!session.finalized || !session.hashlockCommitmentHex) {
    throw new Error('bindBlindedExecutionToHashlock: session must be finalized');
  }

  const network = opts.network || opts.networkName || session.network;
  if (!network) throw new Error('bindBlindedExecutionToHashlock: network required');

  const publisher = opts.publisher
    ? String(opts.publisher).trim().toLowerCase()
    : session.garbler;
  const validators = Array.isArray(opts.validators) && opts.validators.length
    ? opts.validators
    : (session.definition && session.definition.members && session.definition.members.signers) ||
      [session.garbler].concat(session.parties || []);
  const threshold = Math.max(1, Number(opts.threshold) || 1);
  const csvBlocks = Math.max(1, Number(opts.csvBlocks) || policyApi().DEFAULT_CSV_BLOCKS);

  // Public circuit commitment must not be a pure-preimage leaf (any observer
  // could recompute and sweep). Bind hashlock+pubkey so spend needs Schnorr.
  const hashlock = {
    commitmentHex: session.hashlockCommitmentHex,
    id: HASHLOCK_LEAF_ID,
    pubkeyHex: publisher
  };

  const policy = policyApi().synthesizeDefaultLadder({
    validators,
    threshold,
    publisher,
    network,
    csvBlocks,
    hashlock
  });

  const tree = policyApi().composeTaprootTree({
    network,
    policy,
    hashlock
  });

  const ladderOnly = policyApi().synthesizeDefaultLadder({
    validators,
    threshold,
    publisher,
    network,
    csvBlocks
  });

  return {
    session,
    policy,
    tree,
    address: tree.address,
    ladderOnlyAddress: policyApi().toAddress(ladderOnly),
    hashlockCommitmentHex: session.hashlockCommitmentHex,
    hashlockPreimageHex: session.hashlockPreimageHex,
    circuitCommitment: session.circuitCommitment,
    /**
     * @param {object} withdrawOpts
     * @param {string} withdrawOpts.fundedTxHex
     * @param {string} withdrawOpts.destinationAddress
     * @param {number} [withdrawOpts.feeSats]
     * @param {string} [withdrawOpts.vaultAddress]
     */
    prepareWithdrawal (withdrawOpts = {}) {
      return policyApi().prepareHashlockWithdrawalPsbt({
        policy,
        fundedTxHex: withdrawOpts.fundedTxHex,
        vaultAddress: withdrawOpts.vaultAddress || tree.address,
        destinationAddress: withdrawOpts.destinationAddress,
        feeSats: withdrawOpts.feeSats,
        preimage32: Buffer.from(session.hashlockPreimageHex, 'hex'),
        leafId: HASHLOCK_LEAF_ID
      });
    },
    /**
     * @param {object} finOpts
     * @param {string} finOpts.psbtBase64 signed PSBT (tapScriptSig for publisher)
     * @param {string} [finOpts.witnessShape='preimage+sig']
     */
    finalizeWithdrawal (finOpts = {}) {
      return policyApi().finalizeHashlockPsbt({
        psbtBase64: finOpts.psbtBase64,
        preimage32: Buffer.from(session.hashlockPreimageHex, 'hex'),
        witnessShape: finOpts.witnessShape || 'preimage+sig'
      });
    }
  };
}

return {
  CIRCUIT_DECISION_TAG,
  SESSION_VERSION,
  DECISION_SIGNING_VERSION,
  HASHLOCK_LEAF_ID,
  sha256Hex,
  digestCanonical,
  normalizeParties,
  normalizeDecisionAt,
  sessionRolePubkeys,
  computeBaseCircuitCommitment,
  computeCoordinationRoot,
  decisionSigningMessage,
  composeGarblerPublish,
  recordProposalDecision,
  finalizeBlindedExecution,
  bindBlindedExecutionToHashlock
};

})();
Program.blinded = programBlinded;

Program.scriptSource = programScriptSource;
Program.scriptBitcoin = programScriptBitcoin;
const programRun = (function () {

/**
 * `fabric run` — the only streaming CLI command. Reads a `.script` ARC
 * definition, runs it on stdin, and writes the human-readable Fabric Message log.
 *
 *
 * @see docs/PROGRAM.md
 */

const fs = require('fs');
const readline = require('readline');

const Message = require('./message');
const Machine = require('./machine');
const Program = require('./program');
const { jsonSafe } = require('../functions/fabricCanonicalJson');
function parseFrame (buf) {
  return require('./block').messages.parseFrame(buf);
}
function opcodes () {
  return require('./machine').opcodes;
}
const {
  parseScript,
  inlineScript
} = programScriptSource;

const RUN_USAGE_TEXT = [
  'Usage: fabric run FILE.script',
  '',
  'Run a .script ARC definition. This is the only streaming CLI command.',
  'shell and chat open the TUI. fabric setup is an interactive CLI command.',
  '',
  '  echo "OP_VERIFY_MESSAGE PUBKEY" | fabric run examples/localVerifier.script',
  ''
].join('\n');

/**
 * Standard inline form of a parsed program.
 * @param {Array<{ op: string, args: Array<string> }>} steps
 * @returns {string}
 */
function renderScript (steps) {
  return inlineScript(steps);
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function isFrameLine (line) {
  const text = String(line || '').trim();
  if (text.startsWith('fabric:')) return true;
  if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) return false;
  if (text.length < 208 * 2) return false;
  const parsed = parseFrame(Buffer.from(text, 'hex'));
  return parsed.ok === true;
}

/**
 * @param {string} line
 * @returns {{ ok: true, message: Message }|{ ok: false, error: string }}
 */
function messageFromLine (line) {
  const text = String(line || '').trim();
  if (text.startsWith('fabric:')) {
    const decoded = Message.decodeFabricUri(text, { allowUnsigned: true });
    if (!decoded.ok) return { ok: false, error: decoded.error || 'fabric: uri rejected' };
    return { ok: true, message: decoded.message };
  }
  const parsed = parseFrame(Buffer.from(text, 'hex'));
  if (!parsed.ok) return { ok: false, error: parsed.error || 'frame rejected' };
  return { ok: true, message: parsed.message };
}

/**
 * Unsigned GenericMessage whose body is one FabricScript.
 * @param {{ script: string, steps: Array<object> }} parsed
 * @param {string} [parent]
 * @returns {Message}
 */
function scriptMessage (parsed, parent) {
  return new Message({
    type: 'GenericMessage',
    data: {
      type: 'FabricScript',
      object: {
        script: parsed.script,
        steps: parsed.steps
      }
    },
    parent: parent || Message.ZERO_PARENT
  });
}

/**
 * @param {Message} message
 * @returns {object|null}
 */
function readBody (message) {
  try {
    const body = JSON.parse(message.data || '');
    if (body && typeof body === 'object' && body.type) return body;
  } catch (_) { /* not JSON */ }
  return null;
}

/**
 * @param {string} author
 * @returns {boolean}
 */
function authorUnsigned (author) {
  return !author || /^0+$/.test(author);
}

/**
 * @param {object} object
 * @returns {string}
 */
function resultLine (object) {
  const op = object.op || 'OP_VERIFY_MESSAGE';
  const parts = [op];
  if (object.pubkeyOk === true) parts.push('pubkey ok');
  else if (object.pubkeyOk === false) parts.push('pubkey invalid');
  if (object.signature === 'absent') parts.push('signature absent');
  else if (object.signature === 'ok') parts.push('signature ok');
  else if (object.signature === 'invalid') parts.push('signature invalid');
  return parts.join('  ');
}

/**
 * One human-readable block.
 * @param {Message} message
 * @param {number} index
 * @returns {string}
 */
function formatMessage (message, index) {
  const view = message.toObject();
  const body = readBody(message);
  const inner = body && body.type ? body.type : '';
  const parent = view.headers.parent;
  const parentLabel = !parent || /^0+$/.test(parent) ? 'genesis' : parent;
  const author = authorUnsigned(view.headers.author) ? 'unsigned' : view.headers.author;
  const lines = [
    index + '  ' + view.type + (inner ? '  ' + inner : ''),
    '   hash    ' + message.id,
    '   parent  ' + parentLabel,
    '   author  ' + author
  ];
  if (body && body.type === 'FabricScript' && body.object && body.object.script) {
    lines.push('   script');
    const scriptLines = String(body.object.script).split(/\r?\n/).filter(Boolean);
    for (let i = 0; i < scriptLines.length; i++) lines.push('   ' + scriptLines[i]);
  } else if (body && body.type === 'FabricMachineResult' && body.object && body.object.op) {
    lines.push('   ' + resultLine(body.object));
  } else if (body && body.type === 'FabricMachineResult' && body.object && typeof body.object.top === 'string') {
    lines.push('   top ' + (body.object.top === '' ? 'empty' : body.object.top));
  } else {
    const summary = String(message.data || '').replace(/\s+/g, ' ').trim();
    if (summary) lines.push('   ' + summary.slice(0, 200));
  }
  return lines.join('\n');
}

/**
 * @param {Array<Message>} messages
 * @param {number} [startIndex]
 * @returns {string}
 */
function formatMessageLog (messages, startIndex) {
  const start = startIndex || 0;
  const blocks = [];
  for (let i = 0; i < messages.length; i++) {
    blocks.push(formatMessage(messages[i], start + i));
  }
  return blocks.join('\n\n') + '\n';
}

/**
 * @param {Array<{ op: string, args: Array<string> }>} programSteps
 * @returns {{ program: Program, machine: Machine }}
 */
function prepareProgram (programSteps) {
  const machine = new Machine();
  opcodes().defineStackOpcodes(machine);
  const program = Program.from({
    language: 'fabric-opcodes',
    source: renderScript(programSteps)
  });
  const compiled = program.compile();
  if (!compiled.ok) throw new Error(compiled.error || 'program compile failed');
  return { program, machine };
}

/**
 * @param {*} tip
 * @param {string} script
 * @returns {object}
 */
function resultObject (tip, script, program, trace, report) {
  const check = report && typeof report === 'object'
    ? report
    : (tip && typeof tip === 'object' && !Buffer.isBuffer(tip) ? tip : {});
  const top = Buffer.isBuffer(tip) ? tip.toString('hex') : null;
  const tipOk = Buffer.isBuffer(tip)
    ? opcodes().castToBool(tip)
    : !!(tip && tip.ok === true);
  // A failed verification report stays false. Otherwise ok follows the stack tip.
  const ok = check.ok === false ? false : tipOk;
  return {
    programHash: program.programHash,
    runCommitmentHex: program.runCommitmentHex({
      tip: jsonSafe(tip),
      stack: jsonSafe(trace || [])
    }),
    ok,
    pubkeyOk: typeof check.pubkeyOk === 'boolean' ? check.pubkeyOk : false,
    signature: check.signature || 'absent',
    top,
    tip: jsonSafe(tip),
    script: script || '',
    op: check.op || null
  };
}

/**
 * Run the program once against one input message. Writes nothing.
 * @param {object} ready
 * @param {Array<{ op: string, args: Array<string> }>} programSteps
 * @param {Message} inputMessage
 * @param {number} index
 * @returns {{ ok: true, text: string, nextIndex: number, parent: string }|{ ok: false, error: string }}
 */
function runOnce (ready, programSteps, inputMessage, index) {
  const body = readBody(inputMessage);
  const script = body && body.object && body.object.script ? body.object.script : '';
  const ran = opcodes().executeScript(programSteps, {
    message: inputMessage,
    messageText: script
  });
  if (!ran.ok) return { ok: false, error: ran.error || 'script failed' };
  const result = new Message({
    type: 'GenericMessage',
    data: {
      type: 'FabricMachineResult',
      object: resultObject(ran.tip, script, ready.program, ran.trace, ran.report)
    },
    parent: inputMessage.id
  });
  return {
    ok: true,
    text: formatMessageLog([inputMessage, result], index),
    nextIndex: index + 2,
    parent: result.id
  };
}

/**
 * Stream of input messages. Each record is written before the next is taken.
 * @param {Array<{ op: string, args: Array<string> }>} programSteps
 * @param {AsyncIterable<Message>|Iterable<Message>} records
 * @param {{ write: function(string): * }} out
 * @returns {Promise<number>}
 */
async function runInputs (programSteps, records, out) {
  const ready = prepareProgram(programSteps);
  let index = 0;
  for await (const message of records) {
    const ran = runOnce(ready, programSteps, message, index);
    if (!ran.ok) {
      const error = new Error(ran.error || 'script failed');
      error.code = 1;
      throw error;
    }
    out.write(ran.text);
    index = ran.nextIndex;
  }
  return 0;
}

/**
 * @param {string} filePath
 * @returns {{ ok: true, steps: Array<object>, script: string }|{ ok: false, error: string }}
 */
function loadProgramFile (filePath) {
  const file = String(filePath || '');
  if (!file.toLowerCase().endsWith('.script')) {
    return { ok: false, error: 'fabric run: ARC definition must end in .script' };
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, error: 'fabric run: ' + (err && err.message ? err.message : 'read failed') };
  }
  const parsed = parseScript(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, steps: parsed.steps, script: parsed.script };
}

/**
 * @param {NodeJS.ReadableStream} stdin
 * @param {Array<object>} programSteps
 * @param {{ write: function(string): * }} out
 * @param {{ write: function(string): * }} err
 * @param {string} programScript
 * @returns {Promise<number>}
 */
async function consumeStdin (stdin, programSteps, out, err, programScript) {
  if (!stdin || stdin.isTTY) {
    return runProgramText(programSteps, programScript, null, out, err);
  }
  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  let mode = null;
  const scriptLines = [];
  let index = 0;
  let ready = null;
  try {
    for await (const line of rl) {
      if (!mode) {
        if (!String(line).trim()) {
          scriptLines.push(line);
          continue;
        }
        mode = isFrameLine(String(line).trim()) ? 'frames' : 'script';
      }
      if (mode === 'script') {
        scriptLines.push(line);
        continue;
      }
      const trimmed = String(line).trim();
      if (!trimmed) continue;
      const decoded = messageFromLine(trimmed);
      if (!decoded.ok) {
        err.write((decoded.error || 'frame rejected') + '\n');
        return 1;
      }
      if (!ready) ready = prepareProgram(programSteps);
      const ran = runOnce(ready, programSteps, decoded.message, index);
      if (!ran.ok) {
        err.write((ran.error || 'script failed') + '\n');
        return 1;
      }
      out.write(ran.text);
      index = ran.nextIndex;
    }
  } catch (exception) {
    err.write((exception && exception.message ? exception.message : 'stream failed') + '\n');
    return 1;
  }
  if (mode === 'frames') return 0;
  if (!mode) return runProgramText(programSteps, programScript, null, out, err);
  return runProgramText(programSteps, programScript, scriptLines.join('\n'), out, err);
}

/**
 * Execute the program on one `.script` document, or on the program file when
 * stdin is empty.
 * @returns {number|Promise<number>}
 */
function runProgramText (programSteps, programScript, stdinText, out, err) {
  const hasStdin = stdinText != null && String(stdinText).trim() !== '';
  const source = hasStdin ? String(stdinText) : programScript;
  const parsed = parseScript(source);
  if (!parsed.ok) {
    err.write(parsed.error + '\n');
    return 1;
  }
  const steps = hasStdin ? programSteps : parsed.steps;
  let ready;
  try {
    ready = prepareProgram(steps);
  } catch (exception) {
    err.write((exception && exception.message ? exception.message : 'program failed') + '\n');
    return 1;
  }
  const input = scriptMessage(parsed, Message.ZERO_PARENT);
  const ran = runOnce(ready, steps, input, 0);
  if (!ran.ok) {
    err.write((ran.error || 'script failed') + '\n');
    return 1;
  }
  out.write(ran.text);
  return 0;
}

/**
 * @param {string[]} argv Arguments after `run`.
 * @param {Object} [io]
 * @param {NodeJS.ReadableStream} [io.stdin]
 * @param {NodeJS.WritableStream} [io.stdout]
 * @param {NodeJS.WritableStream} [io.stderr]
 * @returns {Promise<number>}
 */
async function runCli (argv, io) {
  const out = (io && io.stdout) || process.stdout;
  const err = (io && io.stderr) || process.stderr;
  const stdin = (io && io.stdin) || process.stdin;
  const args = (argv || []).filter((arg) => arg !== '--');
  if (args.includes('-h') || args.includes('--help')) {
    out.write(RUN_USAGE_TEXT);
    return 0;
  }
  const file = args.find((arg) => arg && !String(arg).startsWith('-'));
  if (!file) {
    err.write(RUN_USAGE_TEXT);
    return 1;
  }
  const loaded = loadProgramFile(file);
  if (!loaded.ok) {
    err.write(loaded.error + '\n');
    return 1;
  }
  return consumeStdin(stdin, loaded.steps, out, err, loaded.script);
}

return {
  USAGE: RUN_USAGE_TEXT,
  RUN_USAGE_TEXT,
  parseScript,
  renderScript,
  scriptMessage,
  formatMessage,
  formatMessageLog,
  isFrameLine,
  messageFromLine,
  runInputs,
  runOnce,
  runCli,
  loadProgramFile
};

})();
Program.run = programRun;
const programComputeJob = (function () {

/**
 * Paid run of a known program.
 *
 * A {@link ComputeOffer} is a `CONTRACT_MESSAGE` body: `programHash`, an input
 * commitment, a price, a bond, and a challenge window. The worker posts a
 * `FabricProgramRun`. Any peer reruns the program. A matching rerun lets the
 * worker claim the bounty with the run commitment as the preimage. A different
 * claim is a `wrong-run` fraud proof, and {@link bondApi().preparePenaltySpend}
 * can move the worker's deposit.
 *
 * Only deterministic `fabric` programs of at most 16384 steps can be bonded.
 * Opcode programs run on the Fabric VM: the Bitcoin VM plus Fabric opcodes.
 * `javascript` and `trusted: true` are refused.
 * This is not a hardened virtual machine. Bonds stay off mainnet.
 */

const crypto = require('crypto');
const { fabricCanonicalJson } = require('../functions/fabricCanonicalJson');
function bondApi () {
  return require('./bond');
}

const MAX_STEPS = 16384;
const HEX64 = /^[0-9a-f]{64}$/;
const BONDABLE = new Set(['fabric']);

function sha256Hex (text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * SHA-256 of the canonical JSON input. The proof carries the input; the
 * offer carries this digest.
 * @param {*} input
 * @returns {string}
 */
function inputCommitmentHex (input) {
  return sha256Hex(fabricCanonicalJson(input == null ? null : input));
}

/**
 * @param {object} program plain program or a {@link Program}
 * @returns {Program}
 */
function asProgram (program) {
  const Program = require('./program');
  if (program instanceof Program) return program;
  return Program.from(program || {});
}

/**
 * @param {Program} program
 */
function positiveInt (value, label) {
  const n = Math.floor(Number(value));
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`compute: ${label} must be a positive integer`);
  }
  return n;
}

/**
 * Compile, then reject anything that is not a short deterministic program.
 * @param {object} program
 * @returns {Program}
 */
function prepareProgram (program) {
  const prog = asProgram(program);
  if (!prog) throw new Error('compute: program required');
  if (prog.language === 'javascript' || prog.settings.trusted === true) {
    throw new Error('compute: javascript and trusted programs cannot be bonded');
  }
  if (BONDABLE.has(prog.language) === false) {
    throw new Error('compute: only fabric programs can be bonded');
  }
  const compiled = prog.compile();
  if (!compiled.ok) throw new Error(compiled.error || 'compute: compile failed');
  const steps = prog.fabricForm === 'execution'
    ? ((prog.source && prog.source.steps) || prog.steps)
    : prog.steps;
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) {
    throw new Error(`compute: program exceeds ${MAX_STEPS} steps`);
  }
  return prog;
}

function assertBondable (program) {
  prepareProgram(program);
}

/**
 * Canonical JSON value placed on the stack before the program steps.
 * @param {*} input
 * @returns {*}
 */
function seedValueFor (input) {
  return JSON.parse(fabricCanonicalJson(input == null ? null : input));
}

/**
 * Digest of one paid run: program, the input commitment, and the machine result.
 * `Program.runCommitmentHex` stays the machine result alone.
 * @param {string} programHash
 * @param {string} inputCommitment
 * @param {string} runCommitmentHex
 * @returns {string}
 */
function jobCommitmentHex (programHash, inputCommitment, runCommitmentHex) {
  return sha256Hex(
    String(programHash || '').toLowerCase()
    + String(inputCommitment || '').toLowerCase()
    + String(runCommitmentHex || '').toLowerCase()
  );
}

/**
 * Rerun a bondable program on a Machine. Synchronous on Node. The paid input is the
 * first stack value. {@link jobCommitmentHex} binds that input to the result.
 * @param {object} program
 * @param {*} [input]
 * @returns {object}
 */
function rerun (program, input) {
  const Program = require('./program');
  const prog = prepareProgram(program);
  const seedValue = seedValueFor(input);
  const inputCommitment = inputCommitmentHex(input);
  let out;
  if (prog.fabricForm === 'execution') {
    const source = prog.source && typeof prog.source === 'object' ? prog.source : { steps: prog.steps };
    const Machine = require('./machine');
    out = Machine.runIsolated(source, { seedValue });
  } else {
    const Machine = require('./machine');
    const seedHex = Buffer.from(fabricCanonicalJson(seedValue), 'utf8').toString('hex');
    const source = typeof prog.settings.source === 'string'
      ? prog.settings.source
      : (prog.steps || []).join(' ');
    out = Machine.runScript({ language: 'fabric', source: source }, {
      state: { stack: seedHex ? [seedHex] : [], altstack: [], pc: 0 }
    });
  }
  const job = (out && out.ok === true && out.runCommitmentHex)
    ? jobCommitmentHex(out.programHash || prog.programHash, inputCommitment, out.runCommitmentHex)
    : null;
  return Object.assign({}, out, { inputCommitment, jobCommitmentHex: job });
}

/**
 * A bonded job. `priceSats` is the worker's price. A peer who only reruns
 * the program is not paid: `verifierSats`, `verifierFeeSats`, and
 * `verifierPubkey` are refused.
 * @param {object} opts
 * @returns {object} `ComputeOffer`
 */
function offer (opts = {}) {
  if (opts.verifierSats != null || opts.verifierFeeSats != null || opts.verifierPubkey != null) {
    throw new Error('compute: a verifier is not paid');
  }
  const prog = prepareProgram(opts.program);
  const priceSats = positiveInt(opts.priceSats, 'priceSats');
  const bondSats = positiveInt(opts.bondSats, 'bondSats');
  const challengeWindowBlocks = positiveInt(opts.challengeWindowBlocks, 'challengeWindowBlocks');
  return {
    type: 'ComputeOffer',
    version: 1,
    programHash: prog.programHash,
    program: prog.toJSON(),
    inputCommitment: inputCommitmentHex(opts.input),
    priceSats,
    bondSats,
    challengeWindowBlocks,
    workerPubkey: opts.workerPubkey ? String(opts.workerPubkey).toLowerCase() : null,
    depositAddress: opts.depositAddress ? String(opts.depositAddress) : null
  };
}

/**
 * Bounty whose epoch leaf opens with the run commitment as the preimage.
 * @param {object} opts `{ offer, runCommitmentHex, publisherPubkey, workerPubkey, refundAfter, network, epoch }`
 * @returns {object}
 */
function bountyForRun (opts = {}) {
  const worker = String(opts.workerPubkey || '').toLowerCase();
  const run = String(opts.runCommitmentHex || '').toLowerCase();
  if (!HEX64.test(run)) throw new Error('compute: runCommitmentHex must be 64 hex chars');
  const epoch = Math.floor(Number(opts.epoch) || 1);
  const commitments = {};
  commitments[worker] = bondApi().commitmentFor(run);
  return bondApi().buildBounty({
    network: opts.network || 'regtest',
    publisherPubkey: opts.publisherPubkey,
    providerPubkeys: [worker],
    epochs: [{ epoch, amountSats: Math.floor(Number(opts.priceSats)), commitments }],
    refundAfter: opts.refundAfter,
    merkleRootHex: opts.programHash
  });
}

/**
 * Answer-leaf commitment for a claimed run: SHA-256 of the 32-byte commitment.
 * @param {string} runCommitmentHex
 * @returns {string}
 */
function answerHashForRun (runCommitmentHex) {
  return bondApi().commitmentFor(runCommitmentHex);
}

/**
 * @param {object} artifacts
 * @returns {{ ok: boolean, offender: (string|null), reputational: boolean, reason: (string|null), evidence: (string|undefined) }}
 */
function verifyWrongRun (artifacts = {}) {
  const fail = (reason) => ({ ok: false, offender: null, reputational: false, reason });
  if (artifacts && artifacts.contractBlock) return verifyContractBlockRun(artifacts, fail);
  const Program = require('./program');
  let prog;
  try {
    prog = asProgram(artifacts.program);
    assertBondable(prog);
  } catch (err) {
    return fail(err.message);
  }
  if (artifacts.programHash && prog.programHash !== String(artifacts.programHash).toLowerCase()) {
    return fail('program bytes do not match programHash');
  }
  let inputCommitment;
  try {
    inputCommitment = inputCommitmentHex(artifacts.input);
  } catch (err) {
    return fail(err && err.message ? err.message : 'input cannot be canonicalized');
  }
  if (!artifacts.inputCommitment || inputCommitment !== String(artifacts.inputCommitment).toLowerCase()) {
    return fail('input does not match inputCommitment');
  }
  const claimed = String(artifacts.claimedRunCommitmentHex || '').toLowerCase();
  if (!HEX64.test(claimed)) return fail('claimedRunCommitmentHex must be 64 hex chars');
  const worker = String(artifacts.workerPubkey || '').toLowerCase();
  if (!HEX64.test(worker)) return fail('workerPubkey must be x-only hex');
  const Witness = require('./witness');
  const claim = artifacts.claim;
  if (!claim || !Witness.verifyArtifact(claim, worker)) {
    return fail('worker signature required');
  }
  if (String(claim.programHash || '').toLowerCase() !== prog.programHash) {
    return fail('claim program does not match');
  }
  if (String(claim.inputCommitment || '').toLowerCase() !== inputCommitment) {
    return fail('claim input does not match');
  }
  if (String(claim.claimedRunCommitmentHex || '').toLowerCase() !== claimed) {
    return fail('claim commitment does not match');
  }
  if (artifacts.depositAddress && String(claim.depositAddress || '') !== String(artifacts.depositAddress)) {
    return fail('claim deposit does not match');
  }
  let out;
  try {
    out = rerun(prog, artifacts.input);
  } catch (err) {
    return fail(err.message);
  }
  if (!out || out.ok !== true || !out.runCommitmentHex || !out.jobCommitmentHex) {
    return fail(out && out.error ? out.error : 'rerun failed');
  }
  // The protocol name of a run is the Bitcoin txid of Transaction.fromRun.
  const Transaction = require('./transaction');
  const sealed = Transaction.fromRun(out);
  if (!sealed || String(sealed.txid).toLowerCase() !== String(out.runCommitmentHex).toLowerCase()) {
    return fail('rerun commitment is not the transaction id');
  }
  if (claimed === out.jobCommitmentHex) {
    return fail('claimed run matches the rerun');
  }
  return {
    ok: true,
    offender: worker,
    reputational: true,
    reason: 'claimed job commitment does not match the rerun',
    evidence: 'wrong-run'
  };
}

/**
 * A round-robin contract block whose published stack is not the replay.
 * @param {Object} artifacts
 * @param {function(string): Object} fail
 * @returns {Object}
 */
function verifyContractBlockRun (artifacts, fail) {
  const block = artifacts.contractBlock || {};
  const worker = String(artifacts.workerPubkey || block.producer || '').toLowerCase();
  if (!HEX64.test(worker)) return fail('workerPubkey must be x-only hex');
  const claimed = String(artifacts.claimedRunCommitmentHex || '').toLowerCase();
  if (!HEX64.test(claimed)) return fail('claimedRunCommitmentHex must be 64 hex chars');
  const programHash = String(artifacts.programHash || '').toLowerCase();
  if (!HEX64.test(programHash)) return fail('programHash must be 64 hex chars');
  // Convict only the key that signed this block (Q1): the claim binds the
  // parent digest, the patches, the claimed run commitment and programHash.
  const Contract = require('./contract');
  const Witness = require('./witness');
  const published = block.block || block;
  const claim = block.claim || (published && published.claim) || null;
  if (!claim || !Witness.verifyArtifact(claim, worker)) return fail('contract block is not signed by the accused');
  const parent = block.parent;
  const scriptHex = parent && parent.content && parent.content.scriptHex;
  if (typeof scriptHex !== 'string' || !scriptHex) return fail('parent has no program');
  const kind = parent.content.kind === 'tapscript' ? 'tapscript' : 'bitcoin-script';
  let parentProgramHash;
  try {
    const Program = require('./program');
    const prog = Program.from({ language: kind, source: scriptHex });
    if (!prog.compile().ok) return fail('parent program did not compile');
    parentProgramHash = String(prog.programHash).toLowerCase();
  } catch (err) {
    return fail('parent program did not compile');
  }
  if (parentProgramHash !== programHash) return fail('programHash is not the parent program');
  let expected;
  try {
    // The commitment in the signature is the block's own, never the value
    // the proof names. A random claimed hash cannot mint a new offence.
    expected = Contract.blockClaimBody({ parent, block: published, programHash });
  } catch (err) {
    return fail(err.message);
  }
  for (const field of ['type', 'basisDigest', 'patchesDigest', 'runCommitmentHex', 'programHash']) {
    if (String(claim[field] || '').toLowerCase() !== String(expected[field]).toLowerCase()) {
      return fail(`signed claim does not match the block (${field})`);
    }
  }
  if (String(expected.runCommitmentHex).toLowerCase() !== claimed) {
    return fail('claimed run is not the block\'s own run commitment');
  }
  const verdict = Contract.verifyBlock({
    parent: block.parent,
    block: published
  });
  if (verdict.ok) return fail('claimed run matches the rerun');
  const own = verdict.claimed && verdict.claimed.content ? verdict.claimed.content : null;
  if (own && own.runCommitmentHex != null && String(own.runCommitmentHex).toLowerCase() !== claimed) {
    return fail('claimed run is not the block\'s own run commitment');
  }
  if (own && own.producer != null && String(own.producer).toLowerCase() !== worker) {
    return fail('block names another producer');
  }
  if (!verdict.replay) return fail('block did not replay');
  // The signed programHash must name the program the replay ran (the parent's
  // script), as the FabricProgramRun path binds it.
  const ran = verdict.replay.run || {};
  if (!ran.programHash || String(ran.programHash).toLowerCase() !== programHash) {
    return fail('programHash is not the replayed program');
  }
  // A signed block that does not replay is a wrong run, whether or not its
  // claimed commitment equals the replay's (a false stack can keep it).
  return {
    ok: true,
    offender: worker,
    reputational: true,
    reason: verdict.error || 'claimed block does not match the replay',
    evidence: 'wrong-run'
  };
}

return {
  MAX_STEPS,
  inputCommitmentHex,
  jobCommitmentHex,
  assertBondable,
  rerun,
  offer,
  bountyForRun,
  answerHashForRun,
  verifyWrongRun
};

})();
Program.computeJob = programComputeJob;
