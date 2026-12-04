'use strict';

/**
 * Compile a parsed `.script` into Bitcoin script bytecode.
 * `OP_PUSH` is the human-readable data push. `OP_TRUE` / `OP_FALSE` are the
 * Bitcoin opcodes. Other names must be real Bitcoin opcodes.
 *
 * @module functions/scriptBitcoin
 */

const bitcoin = require('bitcoinjs-lib');
const { immediateBytes } = require('./machineStackOpcodes');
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
  OP_VERIFY_MESSAGE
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
  OP_VERIFY_MESSAGE: null
});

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
  const chunks = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.op === 'OP_PUSH') {
      if (!step.args || !step.args.length) throw new Error('OP_PUSH requires a value');
      chunks.push(immediateBytes(step.args[0]));
      continue;
    }
    if (step.op === 'OP_VERIFY_MESSAGE') {
      const marker = Buffer.from(OP_VERIFY_MESSAGE, 'utf8');
      if (marker.length < 1 || marker.length > 75) throw new Error('OP_VERIFY_MESSAGE marker is too long');
      chunks.push(marker);
      continue;
    }
    chunks.push(scriptOpcode(step.op));
  }
  const bytecode = bitcoin.script.compile(chunks);
  return {
    hex: Buffer.from(bytecode).toString('hex'),
    asm: bitcoin.script.toASM(bytecode)
  };
}

module.exports = {
  SCRIPT_OPCODES,
  scriptOpcode,
  compileSteps
};
