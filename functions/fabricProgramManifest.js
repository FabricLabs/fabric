'use strict';

/**
 * Compatibility surface. The implementation is {@link Program.parseProgramManifestV1}.
 * @module functions/fabricProgramManifest
 */

const Program = require('../types/program');

module.exports = {
  parseProgramManifestV1: Program.parseProgramManifestV1,
  parseDistributedManifestV1: Program.parseDistributedManifestV1
};
