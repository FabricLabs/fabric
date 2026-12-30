'use strict';

const assert = require('assert');
const Key = require('../types/key');
const {
  BEACON_CONTRACT_NAME,
  BEACON_MESSAGE_TYPES,
  beaconContractDefinition,
  beaconContractId,
  beaconRedeploySteps,
  normalizeValidatorPubkeys
} = require('../types/beacon');
const { normalizeGenesis, resolveSpend } = require('../types/contract');
const { buildFederationVaultFromPolicy, DEFAULT_CSV_BLOCKS } = require('../types/policy');

describe('beaconContractDefinition', function () {
  it('builds network-agnostic ARC genesis with stable Actor id', function () {
    const a = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const b = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const def1 = beaconContractDefinition({
      validators: [b.pubkey, a.pubkey],
      threshold: 1,
      publisher: a.pubkey
    });
    const def2 = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 1,
      publisher: a.pubkey
    });
    assert.strictEqual(def1.name, BEACON_CONTRACT_NAME);
    assert.ok(!Object.prototype.hasOwnProperty.call(def1.spendPolicy, 'network'));
    assert.ok(!Object.prototype.hasOwnProperty.call(def1, 'bitcoinAnchor'));
    assert.deepStrictEqual(def1.primitives.messageTypes, BEACON_MESSAGE_TYPES.slice());
    assert.strictEqual(beaconContractId(def1), beaconContractId(def2));
    assert.strictEqual(def1.spendPolicy.csvBlocks, DEFAULT_CSV_BLOCKS);
  });

  it('normalizeValidatorPubkeys sorts and dedupes', function () {
    const a = new Key({ private: '3333333333333333333333333333333333333333333333333333333333333333' });
    const list = normalizeValidatorPubkeys([a.pubkey, a.pubkey, String(a.pubkey).toUpperCase()]);
    assert.strictEqual(list.length, 1);
  });

  it('normalizeValidatorPubkeys drops invalid x-only points', function () {
    const a = new Key({ private: '6666666666666666666666666666666666666666666666666666666666666666' });
    const invalidXOnly = '00'.repeat(32); // not a lift-able curve x
    const list = normalizeValidatorPubkeys([invalidXOnly, a.pubkey, 'not-a-key']);
    assert.deepStrictEqual(list, [String(a.pubkey).toLowerCase()]);
  });

  it('spendAddress matches federation vault on each network overlay', function () {
    const a = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const b = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const def = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      csvBlocks: 144
    });
    const arc = normalizeGenesis(def);
    const tip = {
      content: { members: arc.members.signers.map((p) => String(p).replace(/^0[23]/i, '')) },
      stateDigest: 'aa'.repeat(32),
      bitcoinBlockHash: 'bb'.repeat(32)
    };
    for (const network of ['regtest', 'signet']) {
      const spend = resolveSpend({ genesis: arc, tip, overrides: { network } });
      const vault = buildFederationVaultFromPolicy({
        validatorPubkeysHex: arc.spendPolicy.validators,
        threshold: 2,
        networkName: network,
        publisher: a.pubkey,
        csvBlocks: 144
      });
      assert.strictEqual(spend.address, vault.address, network);
    }
    // Mainnet refuses the default (publisher-only) soft tier for a 2-of-2 vault.
    assert.throws(
      () => resolveSpend({ genesis: arc, tip, overrides: { network: 'mainnet' } }),
      /mainnet refuses a publisher-only soft tier/
    );
    const reducedArc = normalizeGenesis(beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      csvBlocks: 144,
      softMode: 'reduced'
    }));
    const mainnetSpend = resolveSpend({ genesis: reducedArc, tip, overrides: { network: 'mainnet' } });
    const mainnetVault = buildFederationVaultFromPolicy({
      validatorPubkeysHex: reducedArc.spendPolicy.validators,
      threshold: 2,
      networkName: 'mainnet',
      publisher: a.pubkey,
      csvBlocks: 144,
      softMode: 'reduced'
    });
    assert.strictEqual(mainnetSpend.address, mainnetVault.address, 'mainnet');
    assert.strictEqual(mainnetSpend.softMode, 'reduced');
    assert.strictEqual(mainnetSpend.softTier.threshold, 2, 'mainnet soft tier keeps the full threshold');
  });

  it('NUMS overlay keeps vault ≡ spendAddress (historical coins)', function () {
    const a = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const b = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const def = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      csvBlocks: 144
    });
    assert.ok(!Object.prototype.hasOwnProperty.call(def.spendPolicy, 'internalKeyMode'));
    const arc = normalizeGenesis(def);
    const spend = resolveSpend({
      genesis: arc,
      tip: {
        content: { members: arc.members.signers.map((p) => String(p).replace(/^0[23]/i, '')) },
        stateDigest: 'aa'.repeat(32),
        bitcoinBlockHash: 'bb'.repeat(32)
      },
      overrides: { network: 'regtest', spendPolicy: { internalKeyMode: 'nums' } }
    });
    const vault = buildFederationVaultFromPolicy({
      validatorPubkeysHex: arc.spendPolicy.validators,
      threshold: 2,
      networkName: 'regtest',
      publisher: a.pubkey,
      csvBlocks: 144,
      internalKeyMode: 'nums'
    });
    assert.strictEqual(spend.address, vault.address);
    const musigVault = buildFederationVaultFromPolicy({
      validatorPubkeysHex: arc.spendPolicy.validators,
      threshold: 2,
      networkName: 'regtest',
      publisher: a.pubkey,
      csvBlocks: 144
    });
    assert.notStrictEqual(musigVault.address, vault.address);
  });

  it('exposes redeploy steps', function () {
    const steps = beaconRedeploySteps();
    assert.ok(Array.isArray(steps));
    assert.ok(steps.length >= 4);
    assert.ok(steps.some((s) => /FABRIC_BEACON_RESET_NETWORK/.test(s)));
    assert.ok(steps.some((s) => /internalKeyMode|NUMS|MuSig2|musig2/i.test(s)));
  });

  it('softMode reduced stays network-agnostic and vault-stable under overlay', function () {
    const a = new Key({ private: '7777777777777777777777777777777777777777777777777777777777777777' });
    const b = new Key({ private: '8888888888888888888888888888888888888888888888888888888888888888' });
    const def = beaconContractDefinition({
      validators: [a.pubkey, b.pubkey],
      threshold: 2,
      publisher: a.pubkey,
      softMode: 'reduced'
    });
    assert.ok(!Object.prototype.hasOwnProperty.call(def.spendPolicy, 'internalKeyMode'));
    assert.ok(!Object.prototype.hasOwnProperty.call(def.spendPolicy, 'network'));
    const arc = normalizeGenesis(def);
    const spend = resolveSpend({
      genesis: arc,
      tip: {
        content: { members: arc.members.signers.map((p) => String(p).replace(/^0[23]/i, '')) },
        stateDigest: 'aa'.repeat(32),
        bitcoinBlockHash: 'bb'.repeat(32)
      },
      overrides: { network: 'regtest', spendPolicy: { internalKeyMode: 'nums' } }
    });
    assert.strictEqual(spend.spendPolicy.internalKeyMode, 'nums');
    assert.ok(spend.address);
  });
});
