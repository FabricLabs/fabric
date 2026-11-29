'use strict';

/**
 * Compatibility surface. The implementation is on {@link Beacon}.
 * @module functions/beaconContractDefinition
 */

const Beacon = require('../types/beacon');

module.exports = {
  BEACON_CONTRACT_NAME: Beacon.BEACON_CONTRACT_NAME,
  BEACON_CONTRACT_VERSION: Beacon.BEACON_CONTRACT_VERSION,
  BEACON_CONTRACT_INTERFACES: Beacon.BEACON_CONTRACT_INTERFACES,
  BEACON_MESSAGE_TYPES: Beacon.BEACON_MESSAGE_TYPES,
  normalizeValidatorPubkeys: Beacon.normalizeValidatorPubkeys,
  beaconContractDefinition: Beacon.beaconContractDefinition,
  beaconContractId: Beacon.beaconContractId,
  beaconRedeploySteps: Beacon.beaconRedeploySteps
};
