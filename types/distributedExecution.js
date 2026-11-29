'use strict';

/**
 * @fileoverview @deprecated Not a Fabric type. Prefer:
 * - `functions/fabricCanonicalJson` (jsonSafe / stableStringify)
 * - `types/beacon` (epoch signing / federation verify)
 * - `functions/fabricProgramManifest` / `Machine.parseManifest` (manifest v1)
 * - `types/program` + `types/machine` for execution
 *
 * Thin re-export kept for one release so Hub / older requires keep working.
 */

const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const Beacon = require('./beacon');
const { parseProgramManifestV1, parseDistributedManifestV1 } = require('../functions/fabricProgramManifest');

module.exports = {
  stableStringify: fabricCanonicalJson.stableStringify || fabricCanonicalJson,
  jsonSafe: fabricCanonicalJson.jsonSafe,
  signingStringForBeaconEpoch: Beacon.signingStringForBeaconEpoch,
  epochCommitmentDigestHex: Beacon.epochCommitmentDigestHex,
  verifyFederationWitnessOnMessage: Beacon.verifyFederationWitnessOnMessage,
  parseDistributedManifestV1,
  parseProgramManifestV1,
  BEACON_EPOCH_SIGNING_KIND: Beacon.BEACON_EPOCH_SIGNING_KIND
};
