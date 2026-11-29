'use strict';

/**
 * `fabric run` — the only streaming CLI command. Reads a `.script` ARC
 * definition, runs it on stdin, and writes the human-readable Fabric Message log.
 *
 * @module functions/fabricRun
 * @see docs/PROGRAM.md
 */

const fs = require('fs');
const readline = require('readline');

const Message = require('../types/message');
const Machine = require('../types/machine');
const Program = require('../types/program');
const { jsonSafe } = require('./fabricCanonicalJson');
const { parseFrame } = require('./fabricMessageCollection');
const {
  executeScript,
  defineStackOpcodes,
  castToBool
} = require('./machineStackOpcodes');
const {
  parseScript,
  inlineScript
} = require('./scriptSource');

const USAGE = [
  'Usage: fabric run <file.script>',
  '',
  'Run a .script ARC definition. This is the only streaming CLI command.',
  'shell and chat open the TUI. fabric setup is an interactive CLI command.',
  '',
  '  echo "OP_CHECKSIG <pubkey>" | fabric run examples/localVerifier.script',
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
  const op = object.op || 'OP_CHECKSIG';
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
  defineStackOpcodes(machine);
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
  const ok = typeof check.ok === 'boolean'
    ? check.ok
    : (Buffer.isBuffer(tip) ? castToBool(tip) : false);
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
  const ran = executeScript(programSteps, {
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
 * @param {{ stdin?: NodeJS.ReadableStream, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
async function runCli (argv, io) {
  const out = (io && io.stdout) || process.stdout;
  const err = (io && io.stderr) || process.stderr;
  const stdin = (io && io.stdin) || process.stdin;
  const args = (argv || []).filter((arg) => arg !== '--');
  if (args.includes('-h') || args.includes('--help')) {
    out.write(USAGE);
    return 0;
  }
  const file = args.find((arg) => arg && !String(arg).startsWith('-'));
  if (!file) {
    err.write(USAGE);
    return 1;
  }
  const loaded = loadProgramFile(file);
  if (!loaded.ok) {
    err.write(loaded.error + '\n');
    return 1;
  }
  return consumeStdin(stdin, loaded.steps, out, err, loaded.script);
}

module.exports = {
  USAGE,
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
