# Fabric Contracts
**Contracts** are Fabric’s unit of agreement and execution beyond the base-layer
peer protocol (identity, NOISE sessions, AMP message relay). Anything that
binds parties, funds, state, or programs is a contract — not a separate “app”
layer.

**Application Resource Contracts (ARC)** — genesis primitives, Token members,
tip→UTXO, and Bitcoin block-hash anchors — are specified [below](#application-resource-contracts-arc).

A contract is **not** classified by a single `kind` field. Instead, a contract
**implements one or more interfaces** (capabilities peers and hubs can discover
and call). The same published object may expose payment/escrow, document
exchange, crowdfunding, program execution, proposal intake, and/or a CLI shell
surface at once.

## Interfaces (capabilities)
Interfaces are named capability surfaces — not mutually exclusive types:

| Interface (examples) | What peers expect | Typical tools |
|----------------------|-------------------|---------------|
| Payment / escrow | Hashlock / timelock / invoice settlement | HTLC builders, `/buy`, `/confirm`, `/claimwatch`, `/refund` |
| Document exchange | Offers, sealed delivery, purchase sessions | `/offers`, `/inventory`, blob plans |
| Crowdfund / federation | Threshold funding, validator rounds | Hub crowdfunds, Beacon federation |
| Federated settlement | Explicit reserve, tip-bound vault spend | [FEDERATED_SETTLEMENT.md](FEDERATED_SETTLEMENT.md) |
| Issued instruments | Named contract-layer balances (later) | [ISSUED_INSTRUMENTS.md](ISSUED_INSTRUMENTS.md) |
| Program / machine | Deterministic opcode runs | `/create`, `/deploy`, `Machine` + `Program` |
| Proposal / patch | Merkle-batched messages + JSON Patch (+ optional PSBT) | [CONTRACT_PROPOSAL.md](CONTRACT_PROPOSAL.md) |
| CLI shell | Slash-command packs loaded into the TUI | [cliContracts.js](../functions/cliContracts.js) |

Wire publish still uses `CONTRACT_PUBLISH` → namespace id =
`Actor(definition).id` ([APPLICATION_NAMESPACES.md](APPLICATION_NAMESPACES.md)).
Body semantics ride `CONTRACT_MESSAGE` under that id.

## Fabric Registry
The Fabric Registry is the sidechain document of the Fabric Beacon. Its signers
are a public set (`federationValidators`, threshold k). They accept public
Application namespaces and the protocol rules the same set can change.
`Beacon#registry` returns `{ namespaces }`. `acceptNamespace` builds an RFC6902
patch under `/namespaces/<id>`. `acceptRule` is that same write with interface
`protocol.rule`. With signers configured,
the patch enters the document only after k signatures. The next epoch seals
that document as `contracts.kind: 'FabricRegistry'`.

A rule is a namespace the signers have accepted. Applications read it from
`registry().namespaces`. Accepting one does not itself change Chain or Machine behavior.

Any other application uses the same Beacon type for its own registry of
composite applications, functions, and programs: `new Beacon({
federationValidators, federationThreshold })` and
`Beacon.beaconContractDefinition({ validators, threshold })`. Entries are an
id plus a digest. The Fabric Beacon is this pattern with the public signer set.

Hub's tracked-application list is a consumer of that registry, not a second
one. The Hub contract is still published first on the public network: it is
the genesis registry entry other contracts hang from (rendezvous, document
market, federation policy, and later distributed execution).

Local CLI shell packs and in-flight purchase sessions are still contracts (they
implement interfaces); they are not registry entries until the signers accept
them.

## CLI: `/contracts`
```text
/contracts                 # overview: sessions + shell packs + runtime
/contracts interfaces      # capability surfaces (not exclusive kinds)
/contracts shell           # CLI shell-pack surfaces (enable/disable)
/contracts sessions        # live document-exchange / HTLC sessions
/contracts enable <id>     # enable a shell pack
/contracts disable <id>    # disable a shell pack (not core)
/contracts runtime         # in-memory runtime contract store
```

Shell packs (`core`, `documents-market`, `execution`, …) are local contracts
that advertise the **CLI shell** interface (`@type: FabricCliContract`,
`interfaces: ['cli.shell']`). Disabling a pack only unregisters slash-commands;
it does not cancel on-chain HTLCs, open sessions, or Hub-registry publishes.

## Related modules
- HTLC — [`types/htlc.js`](../types/htlc.js)
- Purchase sessions / offer book — [`types/documentBook.js`](../types/documentBook.js)
- Sealed document sale — [`types/document.js`](../types/document.js)
- L1 binding — [L1_DOCUMENT_EXCHANGE.md](L1_DOCUMENT_EXCHANGE.md), [PAYMENTS_DOCUMENT_BINDING.md](PAYMENTS_DOCUMENT_BINDING.md)
- Namespaces — [APPLICATION_NAMESPACES.md](APPLICATION_NAMESPACES.md)
- Programs — [PROGRAM.md](PROGRAM.md)
- Proposals — [CONTRACT_PROPOSAL.md](CONTRACT_PROPOSAL.md)
- Terminal shell — [CLI.md](CLI.md)
- Hub Bitcoin / value flows — Hub repo `CONTRACTS.md`

## Application Resource Contracts (ARC)
**Status:** Draft — formalizes the Contract / ARC wire + state model for `@fabric/core` 0.1.x (`VERSION_NUMBER = 0x01`).
**Driven by:** security review themes on [FabricLabs/fabric#183](https://github.com/FabricLabs/fabric/pull/183) (authz, spend-policy fail-closed, path policy, Token grants).

Related: [`CONTRACTS.md`](#fabric-contracts), [`APPLICATION_NAMESPACES.md`](APPLICATION_NAMESPACES.md), [`DISTRIBUTED_EXECUTION.md`](DISTRIBUTED_EXECUTION.md), [`functions/applicationNamespaces.js`](../functions/applicationNamespaces.js).

---

### 1. What an ARC is
An **Application Resource Contract (ARC)** is a published Fabric **Contract** whose
genesis declares:

1. **Primitives** — which `CONTRACT_MESSAGE` body types (and optional Machine opcodes) are in-bounds
2. **Members** — who may read and who may sign (via Tip roster and/or `Token` grants)
3. **Spend policy** — how tip state maps to a Bitcoin P2TR (and related L2) spending surface
4. **Anchor** — a **Bitcoin block hash** (and preferably height) binding the publish / tip to L1 time

Namespace id = `Actor(genesis).id` after `CONTRACT_PUBLISH` (same as today).

An ARC is **not** a separate opcode family. Outer wire remains:

| Outer | Role |
|-------|------|
| `CONTRACT_PUBLISH` (`0x5f`) | Genesis |
| `CONTRACT_MESSAGE` (`0x60`) | Namespaced events |
| `CONTRACT_PROPOSAL` (`0x8a`) | Batched proposal / patch / optional PSBT |

---

### 2. Genesis object (`CONTRACT_PUBLISH` body)
Minimum fields for a 0.1 ARC genesis (extensible; unknown fields ignored by core):

```json
{
  "@type": "FabricContract",
  "name": "example-arc",
  "interfaces": ["arc.core"],
  "primitives": {
    "messageTypes": [
      "GroupChat",
      "GroupChange",
      "ContractCapabilityGrant",
      "ContractWithdrawalRequest",
      "ContractWithdrawalWitness",
      "MessageReceived",
      "MessageReceipt"
    ],
    "opcodes": []
  },
  "members": {
    "signers": ["<compressed-or-xonly-hex>", "..."],
    "readers": ["*"],
    "threshold": 1
  },
  "spendPolicy": {
    "network": "regtest",
    "publisher": "<pubkey>",
    "validators": ["..."],
    "threshold": 1,
    "csvBlocks": 144
  },
  "sidechainPolicy": {
    "allowedPathPrefixes": ["/registry", "/members"],
    "maxOps": 32
  },
  "bitcoinAnchor": {
    "blockHash": "<64-hex>",
    "height": 0
  }
}
```

#### Rules

- **`primitives.messageTypes`**: ingest MUST reject `CONTRACT_MESSAGE` body `type` values not listed (apps may subclass catalogs only by publishing a new genesis or an authorized primitive-extend message — TBD; default fail-closed).
- **`primitives.deliverySync`**: optional synchronization filter for which body types open per-reader `MessageReceived` / `MessageReceipt` 2PC rows (`mode`: `all` | `none` | `include` | `exclude`). Delivery ACK types never open a new pending row.
- **`primitives.opcodes`**: Machine / Program opcode allow-list when the ARC exposes a program interface. Enforced by `Machine.setAllowedOpcodes` / `applyGenesisOpcodes` / `loadProgram({ genesis })` (fail closed when non-empty).
- **`.script`**: the human-readable executable definition. One opcode per line, Bitcoin script plus Fabric extensions (`OP_PUSH`, `OP_IF` with an immediate). The JSON genesis stays the wire body (members, spend policy, anchor). `fabric run <file.script>` is the CLI that streams it. See [PROGRAM.md](PROGRAM.md).
- **`members`**: initial tip roster. Later changes only via authorized `GroupChange` / grant messages (see §4).
- **`spendPolicy`**: input to `Policy` / `Contract#toTaprootContract`. Fail closed on invalid threshold, CSV range, CLTV BIP65 boundary (see PR #183).
- **`bitcoinAnchor.blockHash`**: **required** for public-network ARCs; MUST be a known Bitcoin best-block hash at publish time (or last accepted tip when re-anchoring).

---

### 3. Tip state
Each ARC maintains a tip:

```text
tip = {
  contractId,
  clock,
  stateDigest,          // SHA256(canonical { version, clock, content })
  content,              // members, messages, app bags, …
  bitcoinBlockHash,     // most recent L1 tip this state claims
  bitcoinHeight?
}
```

**Standard:** every accepted state transition that advances `clock` SHOULD refresh
`bitcoinBlockHash` to the peer’s current Bitcoin tip (or Hub Beacon tip). Withdrawal
and L2 spend proofs MUST include the tip’s `stateDigest` **and** `bitcoinBlockHash`.

---

### 4. Members, Tokens, and authz
| Role | Capability | How granted |
|------|------------|-------------|
| Reader | `OP_CONTRACT_READ` | Genesis `members.readers` or `ContractCapabilityGrant` Token |
| Signer | `OP_CONTRACT_SIGN` | Genesis `members.signers` / threshold set or grant Token |

`Contract.issueCapability` / `Contract.verifyCapability` issue and verify Tokens with `ctx.contractId`.

#### MUST (security — PR #183)
1. **Ingest authz:** `contractMessageAccumulate.ingestMessageBuffer` (and equivalents) MUST NOT fold `GroupChange` (or other member/spend mutations) on AMP signature alone. Author MUST be in the current signer set **or** present a verified `OP_CONTRACT_SIGN` Token for this `contractId`.
2. **Verify vs parse:** Token verify without `issuerKey` MUST NOT look like authorization (`allowUnverified` only, result labeled `verified: false`).
3. **Path policy:** RFC6902 / `patchesCanonical` paths MUST stay inside genesis `sidechainPolicy` (no fail-open `policy = null` for registry helpers).

---

### 5. Primitives catalog (core)
Shared body `type` strings (`CONTRACT_BODY_TYPES` in `applicationNamespaces.js`):

| Type | Mutates tip? | Authz |
|------|--------------|--------|
| `GroupChat` | append messages | reader or signer (policy) |
| `GroupChange` | members | **signer only** |
| `ContractCapabilityGrant` | grants | signer / issuer |
| `ContractWithdrawalRequest` | pending spend | signer |
| `ContractWithdrawalWitness` | witness set | signer |
| `GroupJournalRequest` / `Batch` / `GroupStateJournal` | sync | signer / federation |
| `MessageReceived` / `MessageReceipt` | sync filter (sidecar only) | participant (reader set) |


| `FederationContractInvite` (+ Response) | join flow | genesis / validators |

Product apps MAY add types **only** if listed in that contract’s `primitives.messageTypes`.

---

### 6. Tip → UTXO / spending contract
```text
resolveSpend({ genesis, tip }) =
  Policy.compile(
    spendPolicy from Contract.normalizeGenesis(genesis),
    keys := tip.content.signers (else tip.content.members, else genesis signers/validators),
    threshold := tip or genesis threshold
  )
→ { address, policy, leaves, network, stateDigest, bitcoinBlockHash }
```

Implementation: statics on [`types/contract.js`](../types/contract.js) (`Contract.resolveSpend`, `buildWithdrawalRequest`, `validateWithdrawalRequest`, `prepareWithdrawalFromRequest`). The instance `Contract#resolveSpend` calls the static with its own settings as genesis.

- **L1 withdrawal:** `ContractWithdrawalRequest` **MUST** bind `{ stateDigest, bitcoinBlockHash, destinationAddress, amountSats, feeSats, … }` to the current tip (`amountSats` is hashed into `requestId`); co-signers add `ContractWithdrawalWitness` with the same tip fields + `requestId`. Accumulate rejects stale bindings at ingest. Federation vault PSBT prep uses `prepareWithdrawalFromRequest` (partial send + change to vault when `amountSats` is set). Peg conservation: `Federation` reserve ledger in `types/federation.js` (`/federationReserve`).
- **Program run binding:** When the tip seals `content.program` (`programHash` + `runCommitmentHex` from `Machine.runProgram` / `FabricProgramRun`), withdrawals MUST carry matching digests (`Program.validateBinding`). Genesis may require this via `interfaces: ['fabric.program']`, non-empty `primitives.opcodes`, or `spendPolicy.requireProgramRun`. Binding does **not** by itself change the P2TR address — Machine is the deterministic compute layer; Taproot remains the authority redeem surface.
- **Optional hashlock leaf:** `spendPolicy.hashlock` / `composeTaprootTree({ hashlock, extraLeaves })` adds a tapscript leaf (`OP_SHA256 <commitment> EQUAL` or `… EQUALVERIFY <pk> CHECKSIG`). This **does** change the address. Commitment MAY be `runCommitmentHex` or `SHA256(preimage)`. See `docs/PROGRAM.md` and `prepareHashlockWithdrawalPsbt` / `finalizeHashlockPsbt`.
- **Composable trees:** `buildSpendLeaf` / `buildHashlockLeaf` / `buildScriptLeaf` + `composeTaprootTree` are the wallet-facing leaf API; Hub vault summaries expose `leaves[]` for UI selection.
- **L2 spending:** HTLC / channel offers SHOULD embed the same `contractId`, `stateDigest`, and `bitcoinBlockHash` so counterparties refuse stale tips.
- **Decay / CSV / CLTV:** encode and mature per BIP68/BIP65; never silently clamp k-of-n below declared threshold.

`Contract#_handleBitcoinTransaction` remains a TODO: watch L1 for payments **to** `toAddress()` and fold balance into tip content under signer policy.

---

### 7. Implementation map
| Concern | Module |
|---------|--------|
| Contract class | `types/contract.js` |
| Body type names | `functions/applicationNamespaces.js` |
| Tip → P2TR / withdrawals | `types/contract.js` (`Contract.resolveSpend`, withdrawal statics) |
| Machine/Program run bind | `types/program.js` (`Program.bindRun`, `Program.validateBinding`) |
| Accumulate / fold | `functions/contractMessageAccumulate.js` (signer authz + primitives + withdrawal fold) |
| Token grants | `Contract.issueCapability` / `Contract.verifyCapability`, `types/token.js` |
| Tip Schnorr | `Contract.stateSigning` in `types/contract.js` |
| P2TR ladder | `types/policy.js` (`Policy`) |
| Sidechain doc | `Chain.sidechain` (`types/chain.js`), `Contract.sidechain` |
| Hub tracked accept | Hub `functions/trackedApplicationContracts.js` (`Contract.normalizeGenesis` + `Contract.resolveSpend`) |

---

### 8. Work remaining
1. ~~**Fix** `GroupChange` / member mutation authz in accumulate (PR #183 High)~~
2. ~~**Enforce** `primitives.messageTypes` at ingest~~ — empty declared array is deny-all (not fail-open)
3. ~~**Thread** `bitcoinBlockHash` through withdrawal messages~~ — reject non-64-hex `meta.bitcoinBlockHash` before tip mutate
4. ~~**Wire** Token grants into member checks~~
5. ~~**Document** Machine `opcodes[]` / Program bind when Program interface is attached~~ — see `docs/PROGRAM.md` + `Program.bindRun`
6. ~~**Complete** L1 payment observation on `Contract`~~ — `Contract.observePayment` + `Contract#_handleBitcoinTransaction`
7. ~~Align Hub tracked-contract accept path with this genesis shape~~
8. ~~Call sites must pass `meta.genesis.signers` (or persist genesis)~~ — `ingestContractPublishBuffer` seeds genesis; later `GroupChange` reuses it
9. ~~**Enforce** GroupChat reader∪signer authz + BIP340 withdrawal witness / MessageReceipt~~ — `authorizeIngest` + `verifyWithdrawalWitnessSignature` / `markReceipt` (PR #183 review follow-up)
10. **RC deploy:** tag `@fabric/core`, bump Hub + application / relay deploy to the tag, verify AcceptTrackedApplicationContract attaches `spendAddress` + tip `bitcoinAnchor`
11. **Network promotion:** `beacon/NETWORK` binding + `FABRIC_BEACON_RESET_NETWORK=1` when flipping regtest → signet/mainnet (see `functions/beaconNetworkGuard.js`)
12. **Beacon as native ARC:** Hub auto-publishes `fabric-beacon` via `functions/beaconContractDefinition` on `startBeacon` (see Hub `docs/DISTRIBUTED_CONTRACT_EXECUTION.md`)
13. **Optional hashlock / composable trees:** `composeTaprootTree`, leaf builders, `prepareHashlockWithdrawalPsbt` — Hub vault PSBT uses full `policy` leaves; wallet UIs list `leaves[]`
14. ~~**ExecutionRun → FabricProgramRun / full Machine runner:**~~ Hub uses `fabric-execution` on `Machine`/`Program` (`executionProgramRunner`); digests via `executionRunBridge`
15. ~~**Enforce** genesis `primitives.opcodes` on `Machine.loadProgram` / `define`~~ — `functions/opcodeAllowList.js` + `Machine.setAllowedOpcodes` / `applyGenesisOpcodes` (fail closed when set; unknown opcodes throw with or without an allow-list)
16. **API naming (Author Style):** public short ids such as `contractId` → `contractIdentifier` (and kin) where call sites allow — breaking; coordinate Hub / `@fabric/http` / apps (see root `AGENTS.md`). Prep helpers (dual-read / stamp both fields): `Contract.resolveIdentifier` / `Contract.stampIdentifier` — do not rewrite wire schemas until consumers land.
17. ~~**Journal / re-fold growth:**~~ compactable types (`GroupChat`, `MessageReceived`, `MessageReceipt`) drop by hex-hash order above `maxJournalEntries` (genesis/meta; hard cap 20000); mutations are never evicted
18. ~~**Seal AAD:**~~ tip-bound `groupChatSeal` and participant / onion seals bind scheme (+ tip / contract / ephemeral) as AES-GCM AAD. Public API renames (16) remain.
19. ~~**Blinded-execution `at` bind (PR #183 follow-up):**~~ `decisionSigningMessage` v2 includes `at`; `recordProposalDecision` requires it. Same actor/proposal/decision/`at` is idempotent; a different `at` conflicts.
20. ~~**Peering self-suppress trust:**~~ offer/announce enqueue suppresses only from verified AMP `verifiedPubkey`, not remote-advertised `obj.pubkey` ([AUDIT.md](../AUDIT.md) §16).
21. **Eager `messageHex`:** Peer hot paths still materialize hex wire forms eagerly — laziness / cache invalidation is performance work.
22. **`API.md` regeneration:** run `npm run make:api` when next syncing field docs for gossip / `tryParseMessageBody` / `resolveSpend` opts.
23. ~~**Empty tip `signers` spend widen:**~~ `tipSpendKeys` treats explicit `signers: []` as authoritative so reader-only folds do not replace genesis Taproot validators with participant `members` (`resolveSpend` keeps genesis keys).
24. ~~**`createRound` omitted policy:**~~ defaults to `{}` (empty validators / threshold 1) instead of throwing.
25. ~~**Beacon federation `ready` finalization:**~~ `addSignature` stays closed at `ready`; core `Beacon#submitFederationEpochSignature` idempotently finalizes already-`ready` rounds if persist fails (does not reopen for new signatures).
26. ~~**GroupChangeProposal roster bind:**~~ vote string v2 includes canonical `members` / `signers`; fold still uses genesis/tip k-of-n (proposer `threshold` cannot lower the bar).

#### Dual P2TR surfaces → single authority ladder
| Surface | Role |
|---------|------|
| **Authority P2TR** (`taproot-authority-ladder-v1`) | One address: **t0-authority** = k-of-n validators/signers (immediate main-chain withdrawals); **t1-soft** unlocks after ~**144** blocks CSV (default softer rule = 1-of-publisher; optional `softMode: 'reduced'`) |
| Hub Federation vault | Same ladder via `buildFederationVaultFromPolicy` (default; legacy single-leaf opt-in only) |
| ARC `resolveSpend` / `spendAddress` | Same ladder when validators + threshold + network + csvBlocks + publisher match |
| **Beacon ARC** (`fabric-beacon`) | Same authority set as Federation validators; Actor id stable across networks; spend overlay at Accept / re-enrich |

Do **not** maintain a second unrelated vault script for the same authority set. Genesis **MUST NOT** embed tip `bitcoinBlockHash` if Actor id stability across networks is required — Hub overlays network/tip at Accept time.

**Canonical authority bag** (Beacon ARC genesis `spendPolicy`, Hub vault, `resolveSpend` return):

```json
{
  "publisher": "<compressed-hex>",
  "validators": ["..."],
  "threshold": 1,
  "csvBlocks": 144,
  "softMode": "publisher"
}
```

Do **not** put `internalKeyMode` in Beacon genesis (Actor id stays network-stable). Overlay it at Accept / vault build. Default `synthesizeDefaultLadder` / `buildFederationVaultFromPolicy` for **n≥2** is **`musig2`** (new Taproot internal key / address vs historical NUMS). Operators with coins at a NUMS vault MUST pass `internalKeyMode: "nums"` on the vault builder **and** on `resolveSpend` overrides so Hub `authorityUnity` still holds. Existing UTXOs are not migrated by a policy rebuild. `musig2.autoAccept` stays off (signing oracle).

`depositMaturityBlocks` is a deposit-UX alias of `csvBlocks` only. Tip overlays nest as `bitcoinAnchor: { blockHash, height }` (flat `bitcoinBlockHash` remains a summary alias). Spend tip keys prefer `content.signers` over a general `members` roster. Group folds keep **participants** in `members` and **authority** in `signers` / `proposedPolicy.validators` (application accept does not widen spend keys).

Hub asserts vault `spendAddress` ≡ accepted `fabric-beacon` ARC after `startBeacon` (`authorityUnity` on vault / manifest). Overlay `internalKeyMode` must match (Hub default `nums`).

---

### 9. Non-goals (0.1)
- Full isolate/vm for arbitrary JS Programs (see `AUDIT.md`)
- Sphinx-level onion privacy inside ARC payloads
- Collapsing Beacon **epoch sealing** (`BEACON_EPOCH` / `beacon/CHAIN`) into application CONTRACT_MESSAGE traffic — the Beacon **service** stays the L1 clock; the Beacon **ARC** is the authority/spend/namespace surface under the same tracked-contract path
- Rewriting frozen application / Group Actor ids — Hub **normalizes** legacy `messageTypes` / `proposedPolicy` into ARC fields without republishing genesis
