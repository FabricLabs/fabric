# Fabric Chain
`Chain` is a ledger of Bitcoin-shaped **[`Block`](../types/block.js)** values.
Consensus policy on the Chain chooses how a tip is accepted — not a parallel
entry type:

| Consensus | Use | Authority |
|-----------|-----|-----------|
| `pow` (default) | Bitcoin / playnet Block + mempool | Parent link; optional `bits`/`nonce` PoW |
| `federation` | Hub Beacon `BEACON_EPOCH` (`beacon/CHAIN`) | Linear tip; Elements-style k-of-n Schnorr on the block |
| `gossip` | Combined authored observation / event-batch firehose | Content-addressed union by block id; optional author Schnorr |

**Prior art:** Bitcoin (PoW + parent); Blockstream Elements / Strong Federations
(`signblockscript`, threshold block signers); application **data** blocks for
authored observations.

**Sidechain.** A sidechain is a `Chain` of `Block`s. Bitcoin blocks and
transactions are the standard encoding (`chain.toBitcoin()`, `block.toBitcoin()`,
`transaction.toBitcoin()`). `chain.document()` is the JSON encoding of Fabric
transitions carried on those blocks. JSON is not the chain. A sidechain is the local name for that Chain when it holds L2 state. L1 is always Bitcoin, the mainchain. Peg-in and peg-out are on-chain transactions.

Related: [DISTRIBUTED_EXECUTION.md](./DISTRIBUTED_EXECUTION.md), [PROGRAM.md](./PROGRAM.md).

## Module
```js
const Chain = require('@fabric/core/types/chain');
const Block = require('@fabric/core/types/block');
// or: Fabric.Chain / Fabric.Block
```

### Block header (Bitcoin-shaped)
| Field | Role |
|-------|------|
| `parent` | Previous tip id (`null` at genesis) |
| `height` | Monotonic clock on this chain |
| `transactions` | Map id → tx |
| `data` | Opaque JSON (Beacon epoch payload or SCEvent body) |
| `type` | e.g. `Block` \| `BEACON_EPOCH` \| `SCEvent` |
| `merkleRoot` | From tx ids and/or data digest |
| `nonce` / `bits` | Optional PoW |
| `author` | Optional pubkey (gossip) |
| `signatures` / `federationWitness` | Optional Elements-style multi-sig |

Methods: `digest()`, `signingString()`, `sign(key)`, `addSignature(pubkey, sig)`,
`validate({ consensus, validators, threshold, bits })`, `toRecord()` / `fromRecord()`,
`addMessage`, `toMessageCollection()`, `fromMessageCollection(doc)`.

`transactions` are the Bitcoin-shaped leaves. Fabric Messages are the block's
other body (`Block.messages`). Passing a `FabricMessageCollection` document
constructs a block whose `data.root` and `data.merkleRoot` are that
collection, and whose id commits to them. Adding a message to any other
block keeps the playnet id.

### Chain API
| Concern | API |
|---------|-----|
| Construct | `Chain.create({ consensus })`, `fromJSON` / `toJSON` |
| Mutate | `append(block)`, `pop`, `merge`, `truncateAt`, `pruneByBeaconHeight` |
| Read | `tip`, `height`, `entries` / `blocks`, `at`, `replay`, `digest`, `document`, `isSubsidyComplete()`, `work`, `chainwork`, `subsidyAt(height)` |
| Work | `pow` designates `work: 'bitcoin'`. `Chain.compareWork(a, b)` orders cumulative work |
| Encode | `toBitcoin()` (standard), `toJSON()` / `document()` (JSON output), `encode('bitcoin'\|'json')` |
| Fabric transition | `apply(patches, policy)` appends a block; the JSON view is derived |
| Split | `split({ by: 'clock'\|'time'\|'author'\|'predicate', ... })` |
| Verify | `verify(validators?, threshold?)` |
| Beacon codec | `fromBeaconMessages`, `toBeaconMessages` |
| Gossip ids | `eventId({ source, kind, fields, timestamp })` |
| Playnet mine | `proposeTransaction` → `generateBlock` → `append` |

Deprecated aliases: `seal: 'block'|'federation'|'gossip'` maps to
`consensus: 'pow'|'federation'|'gossip'` for one release (`SEAL_*` exports remain).

## Consensus rules (short)
- **pow:** playnet Block ledger. The work function is Bitcoin's: double-SHA256 of the 80-byte header, compared as an integer against the compact target. A block that carries a header or a compact `bits` must meet that target. Cumulative work is Bitcoin's block proof. With `bits` unset, append does not invent a target. A small playnet `bits` (at most `0xff`) is mined at the regtest limit `0x207fffff`.
- **federation:** `append` requires `parent === tip.id`; `merge` rejects forks;
  `verify` checks `federationWitness` (Beacon epochs use
  `signingStringForBeaconEpoch`).
- **gossip:** `append` is idempotent by block id; `merge` unions by id then
  stable-orders by `(timestamp, height, author, id)`; `verify` checks author
  signatures when present.
