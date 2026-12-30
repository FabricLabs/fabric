# Distributed execution (core)

There is **no** `DistributedExecution` Fabric type and **no** `Statechain` Fabric
type. Distributed runs use:

| Layer | Role |
|-------|------|
| **`Program` + `Machine`** | Executable artifact + runner (`docs/PROGRAM.md`) |
| **`Contract` / `Federation`** | Shared coordination + k-of-n Schnorr policy, optional BLS12-381 witnesses |
| **`Chain` + `Block`** | Consensus ledgers (`pow` \| `federation` \| `gossip`) and the sidechain. Bitcoin blocks and transactions are the standard encoding — `docs/CHAIN.md` |
| **`functions/` helpers** | Canonical JSON, Beacon epoch signing, program manifest |

Hub’s longer narrative (Beacon, delegation, signing rounds): hub.fabric.pub
`docs/DISTRIBUTED_CONTRACT_EXECUTION.md`. HTTP binder:
`@fabric/http` `types/distributedExecutionHttp` (manifest / epoch / sidechain routes).

**Signature vs L1 proof:** [SIGNATURE_PROOF_MODEL.md](SIGNATURE_PROOF_MODEL.md). Operator deployment ladder: hub.fabric.pub `docs/FEDERATION_DEPLOYMENT.md`. Settlement tracks: [FEDERATED_SETTLEMENT.md](FEDERATED_SETTLEMENT.md).

## Protocol helpers (`functions/`)

| Module | Role |
|--------|------|
| `fabricCanonicalJson` | Deterministic digests (Actor / sidechain / Program) |
| `Beacon` | Epoch commitment strings + federation witness verify (Schnorr, or BLS when `signatureScheme` is `bls`) |
| `bls` | BLS12-381 sign / verify / aggregate and federation bundles |
| `Contract.stateSigning` | Contract-namespace tip Schnorr (`ContractStateTip`); same witness shape as Beacon |
| `Policy` (`types/policy`) | Failover ladder → P2TR (`policy.address` / `toTaprootContract`); `after`/`until` decay + migrate; off-chain `when` predicates for tier activation |
| `Contract.issueCapability` / `verifyCapability` | Token issue/verify for `OP_CONTRACT_READ` / `OP_CONTRACT_SIGN` |
| `fabricProgramManifest` | Manifest v1 (`programId` / `programHash` / allowed types / optional `sidechainPolicy`) |
| **`Chain.sidechain`** | JSON encoding of a Chain: digests, RFC6902 fold, path policy, journal, snapshots, Beacon tip restore, contract namespace seals |

## Shared mutual state

A sidechain is a `Chain`. Its blocks and transactions are the state. Fabric
transitions ride on those blocks as `data.patches`. `chain.document()` folds
them into `{ version, clock, content }` for callers that want JSON.
`chain.toBitcoin()` is the standard encoding. `Chain.sidechain` implements the
JSON fold, the path policy, and the journal. It is not a second chain.

```js
const Chain = require('@fabric/core/types/chain');
const chain = new Chain({ network: 'regtest' });
chain.apply([{ op: 'add', path: '/app/n', value: 1 }]);
chain.encode('bitcoin');
chain.encode('json');
```

| Concern | API |
|---------|-----|
| Document | `createInitialState`, `stateDigest`, `applyPatchesToState` |
| Contract rules | `parseStatechainPathPolicy`, `validatePatchesAgainstPolicy` |
| Federation string | `signingStringForSidechainStatePatch`, `patchCommitmentDigestHex` |
| Persistence | `loadState` / `persistState`, snapshot helpers, `sidechain/JOURNAL` |
| Tip restore | `resolveStateForBeaconTip` |
| Wire body | `SIDECHAIN_STATE_PATCH_TYPE`, `encodeSidechainStatePatchMessage` / `parse…` |

Store paths: `sidechain/STATE`, `sidechain/SNAPSHOTS`, `sidechain/JOURNAL`.

**Opcode catalog + common-state Program:** [NETWORK_STATE_PROGRAM.md](./NETWORK_STATE_PROGRAM.md).

**Chain digests may feed** the document / app state snapshots; raw gossip is never
Beacon authority.

### Contract namespaces

Accepted `CONTRACT_PUBLISH` ids reuse the **same** document helpers under
`sidechains/<contractId>/STATE` (Hub ADR-001). Parents seal child heads at
`/namespaces/<contractId>`.

| Module | Host | Role |
|--------|------|------|
| `functions/contractStatechains` | Fabric Filesystem | Provision + parent seal + contract patches |
| `functions/contractSidechainLocal` | Node `fs` | Desktop / relay `<storeRoot>/sidechains/<id>/STATE.json` |

### Manifest `sidechainPolicy`

```json
{
  "version": 1,
  "programId": "…",
  "programHash": "…",
  "allowedMessageTypes": ["BEACON_EPOCH", "SIDECHAIN_STATE_PATCH"],
  "sidechainPolicy": {
    "maxOps": 32,
    "maxPathDepth": 8,
    "allowedPathPrefixes": ["/app"],
    "deniedPathPrefixes": ["/app/admin"]
  }
}
```

### Wire note

`SIDECHAIN_STATE_PATCH` uses the **same opcode / type name** across Peer, Beacon,
and HTTP. Core prefers **typed fields** (`basisClock`, `basisDigest`,
`catalogCanonical`, optional `patchesCanonical`) via `Message` body codecs /
`functions/documentRegistrySidechain`. **RFC6902 JSON patch arrays are an
`@fabric/http` edge transform** (`messageBodyJsonBridge`) of those fields — not
the core/simulator primary API. Multi-op sequences round-trip through
`patchesCanonical` (UTF-8 JSON array); `/registry` still seeds `catalogCanonical`.
Digests of `sidechain/STATE` still use `fabricCanonicalJson` (digest ≠ wire body).

A dedicated numeric outer opcode may be allocated later.

Related: [PROGRAM.md](./PROGRAM.md), [CHAIN.md](./CHAIN.md),
[APPLICATION_NAMESPACES.md](./APPLICATION_NAMESPACES.md),
[FEDERATED_SETTLEMENT.md](./FEDERATED_SETTLEMENT.md),
[snippets/sidechains.md](../snippets/sidechains.md).
