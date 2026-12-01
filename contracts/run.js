'use strict';

/**
 * OP_RUN () : stream one `.script` ARC definition.
 * The only streaming CLI command. Does not open the TUI and does not require a wallet.
 */

const { runCli } = require('../types/program').run;

/**
 * @returns {Promise<number>}
 */
async function OP_RUN () {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('run');
  const rest = at >= 0 ? argv.slice(at + 1) : argv;
  return runCli(rest, {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr
  });
}

module.exports = OP_RUN;
