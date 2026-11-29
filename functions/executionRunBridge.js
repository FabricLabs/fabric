'use strict';

/**
 * Compatibility surface. The implementation is on {@link Program}.
 * @module functions/executionRunBridge
 * @see types/program.js
 */

const Program = require('../types/program');

module.exports = {
  EXECUTION_RUN_KIND: Program.EXECUTION_RUN_KIND,
  FABRIC_PROGRAM_RUN_KIND: Program.FABRIC_PROGRAM_RUN_KIND,
  normalizeExecutionResult: Program.normalizeExecutionResult,
  computeExecutionRunCommitmentHex: Program.computeExecutionRunCommitmentHex,
  computeFabricProgramRunFromExecution: Program.computeFabricProgramRunFromExecution,
  buildExecutionRunOutput: Program.buildExecutionRunOutput
};
