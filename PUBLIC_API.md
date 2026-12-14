# Public API — `@fabric/core` 0.1.x
Frozen **leaf import map** for downstream applications. Prefer these paths over the
`Fabric` facade (`require('@fabric/core')` / `types/fabric.js`), which remains for
experiments and demos.

**Release claim (0.1.0):** reference **NOISE P2P** with bounded gossip/discovery,
**Bitcoin-settled document market helpers**, and **local** `Program` / `Machine`
execution. Distributed Beacon / federation orchestration is Hub-composed and
**experimental**. This package is **not** a sandboxed remote contract VM —
untrusted `fabric` programs (`fabricForm` `execution`) run on a Worker thread (`Machine.runIsolated`
in `types/machine.js`: `worker_threads` on Node, a browser `Worker` otherwise)
with no parent environment and no host `define()` functions. A synchronous
verifier blocks on Node and fails closed in the browser; `Machine.runProgram`
awaits the worker. A local `Machine.define` / `{ trusted: true }` run still
binds host JavaScript in this process.
Blinded-execution helpers are a **composition scaffold** (digests + BIP340
decisions), not Yao GC/OT. New blinded-execution publishes set
`spendPolicy.requireProgramRun`; that flag is not part of the Taproot tree.

## Canonical imports

| Concern | Import | Notes |
|---------|--------|-------|
| Identity / keys | `@fabric/core/types/key` | BIP32/39 + Schnorr; `Key.BIP32`, `Key.Mnemonic.*`, `Key.BIP49`, `Key.BIP85`, `Key.Base58`, `Key.TAGS`, pubkey helpers |
| Hashing | `@fabric/core/types/hash256`, `@fabric/core/types/hkdf` | `Hash256.tagged` (BIP-340 tagged hash), `hmac`, `keystream`; `HKDF.extract` / `expand` (RFC 5869) |
| Wallet / accounts | `@fabric/core/types/wallet` | Account keys (`Wallet.deriveAccount`, vaults, descriptors), `Wallet.Watch`, `Wallet.BIP21`, `Wallet.BIP86`; receive addresses are BIP-86 Taproot |
| Signatures | `@fabric/core/types/witness` | `Witness.MuSig2` (BIP-327), `Witness.MuSig2.Session`, `Witness.BLS`; signed artifacts and `Witness.FraudProof` |
| Bech32 | `@fabric/core/types/bech32` | `Bech32.Codec` (BIP-173 / BIP-350), segwit addresses, `Bech32.Payment` (`fa1…`) |
| Wire message | `@fabric/core/types/message` | JS protocol oracle |
| P2P node | `@fabric/core/types/peer` | TCP/NOISE; `Peer.Swarm` |
| Opcodes / constants | `@fabric/core/constants` | Shared with Hub |
| Document exchange | `@fabric/core/types/documentBook` | `DocumentBook.exchange` (`CliDocumentExchange`) |
| HTLC | `@fabric/core/types/htlc` | P2TR claim / refund HTLC (`Htlc`) |
| Spend policy | `@fabric/core/types/policy` | Contract failover ladder → P2TR, leaves, PSBTs (`Policy`) |
| Sealed delivery | `@fabric/core/types/document` | AES-GCM + content key (convergent by default, or random) |
| Sealed document | `@fabric/core/types/document` | Per-chunk sealed Tree (`Document.seal`, `fromRecord`) |
| Publish envelope | `@fabric/core/types/document` | `Document.publishEnvelope` |
| Payment hash | `@fabric/core/types/document` | `Document.resolveContentHash` |
| Onion forward | `@fabric/core/functions/fabricOnion` | `P2P_FORWARD` wrap / decode; `Peer#sendOnion` |
| Gossip catalog | `@fabric/core/types/network` | Public flood vs directed/session; `gossipRelayPeerSettings` |
| AMP parent | `@fabric/core/types/message` | `Message.ZERO_PARENT`, `normalizeParent`, `setMessageParent`, … for header `parent` (previous `Message.id` or genesis zeros) |
| Programs | `@fabric/core/types/program` | Multi-language artifact; `Program.parseProgramManifestV1` |
| Local VM | `@fabric/core/types/machine` | `Machine.run` verifies `script`, Tapscript, Simplicity, and `fabric`. `Machine.runner` runs the `fabric` execution form |
| Script / Tapscript | `@fabric/core/types/script` | On-chain stack machine. `Script.execute` / `Script.debug`; `kind` is `script` or `tapscript` |
| Simplicity | `@fabric/core/types/simplicity` | Nine combinators and the Bit Machine. Not Liquid consensus and not a hardened sandbox |
| Federation | `@fabric/core/types/federation` | Multi-party signing and execution. A sequencer such as `RoundRobin` is opt-in |
| Channel | `@fabric/core/types/channel` | Private L2 state for a Contract. Off-chain data stays in the channel |
| Sidechain document | `@fabric/core/types/chain` | `Chain.sidechain` patches, digests, journal |
| Passport sign-in | `@fabric/core/types/passport` | `PASSPORT_CHALLENGE` / `PASSPORT_ASSERTION` frames ([docs/PASSPORT.md](docs/PASSPORT.md)) |
| Delegation | `@fabric/core/types/delegation` | Pairing (commit-then-reveal code), grants, revokes, requests and results as `DELEGATION_*` frames; `Delegation` keeps one participant's state on its own key and store ([docs/DELEGATION.md](docs/DELEGATION.md)) |

### Common supporting leaves
`@fabric/core/types/actor`, `service`, `store`, `chain`, `block`, `collection`,
`contract`, `filesystem`, `hash256`, `entity`, `token`, `worker`, `environment`,
`beacon`. Prefer explicit leaf requires; do not rely on `Fabric.*` statics in production.

Password-sealed JSON and in-memory lock sessions (CLI / setup wallets):
`Key.seal` and `Key.lock` on `@fabric/core/types/key`.
New seals use 600000 PBKDF2 iterations; `needsReseal` flags older envelopes
(which still open) so callers seal them again on unlock.

### Services

`@fabric/core/services/bitcoin`, `@fabric/core/services/lightning` — optional RPC
integrations. Explorer URLs must be configured explicitly (no public default).

### Experimental (not frozen)

L1/L2 liquidity swap market, regtest-only prototype
([docs/LIQUIDITY_MARKET.md](docs/LIQUIDITY_MARKET.md)):
`@fabric/core/types/swap` (settlement state machine; statics for bodies, quotes,
escrow / invoice checks),
`@fabric/core/types/liquidityBook` (local order book). Paths and body
shapes may change in any 0.1.x release.

Adaptor signatures and DLEQ proofs for the document sale protocol:
`Witness.Adaptor` (BIP-340 pre-sign / pre-verify / adapt / extract),
`Witness.MuSig2.Adaptor` (secp256k1-zkp-compatible MuSig2 adaptor sessions),
and `Witness.DLEQ` (secp256k1-zkp-compatible Chaum-Pedersen proofs), all on
`@fabric/core/types/witness`. Byte formats follow secp256k1-zkp and are
checked against its output; the API may change before the sale protocol ships.

## Minimal Peer example

```js
const Peer = require('@fabric/core/types/peer');

const peer = new Peer({
  alias: 'Example',
  peers: ['hub.fabric.pub:7777']
});

peer.on('message', (message) => {
  console.log('message', message);
});

peer.start();
```

## Document exchange

Operator flows: [docs/L1_DOCUMENT_EXCHANGE.md](docs/L1_DOCUMENT_EXCHANGE.md).
Programmatic surface: `CliDocumentExchange` on `DocumentBook.exchange` from
`@fabric/core/types/documentBook`.

`Document.seal` is **convergent** by default: the same bytes seal to the same
chunks and root for every seller who uses no `convergenceSecret` (or the same
one), and `Peer#publishSealedDocument` lists such a document under its
`merkleRootHex` (a custom `documentId` is a local label). Different secrets
give different chunks and roots. Pass `{ private: true }` for random keys. Sellers may also sell convergent
chunks on credit (`creditRateSats`, `settings.sealedBlobCredit`), paid by a
channel balance transfer after the buyer opens the chunk (`Channel.Session#transfer`,
`ChannelBook#transfer` / `extendCredit`); buyers may sell a received tree again
with `Peer#seedDocument`. These market surfaces are experimental.

## TypeScript

`package.json` `"types"` points at `types/fabric.d.ts` (facade). Per-module
`.d.ts` stubs are not shipped. **Runtime `.js` files remain authoritative**.

## Packaging

`package.json` `"files"` whitelists runtime + docs needed by consumers. Excluded
by design: `tests/`, `reports/`, coverage trees, `_book/`, local `stores/`, and
operator `settings/local.js` (use `settings/local.example.js`).

Passport, directory libraries, script running, and compute jobs are the types
`types/passport`, `types/directory` (`Directory.library`), `types/program`,
and `types/machine`. Contract journals, proposals, and namespace sidechains are
`Contract` (`types/contract`). Group-change signing is `Federation.governance`.
Document payment hashes, publish envelopes, and the registry sidechain are
`Document`. The headless exchange is `DocumentBook.exchange`. The sidechain
document is `Chain.sidechain`. Beacon network binding is `Beacon.networkGuard`.
Password seals are `Key.seal` and `Key.lock`. There is no `functions/` re-export
for any of these.

## Wire and runtime limits (`constants.js`)

| Constant | Value | Notes |
|----------|-------|-------|
| `HEADER_SIZE` | 208 bytes | AMP header |
| `MAX_FRAME_BYTES` | 65519 bytes | Largest frame one Noise transport message carries (`NOISE_MAX_MESSAGE_BYTES` 65535 − `NOISE_MAC_BYTES` 16); was 32976 before 2026-11-05 |
| `MAX_MESSAGE_SIZE` | 65311 bytes | AMP body cap, `MAX_FRAME_BYTES − HEADER_SIZE` |
| `DOCUMENT_CHUNK_BYTES` / `DOCUMENT_SEALED_CHUNK_BYTES` | 32768 bytes | Document blob size (32 KiB); a blob's `P2P_FILE_SEND` field frame fits one AMP frame |
| `MACHINE_MAX_MEMORY` | ≈3.8 MiB | `MAX_MEMORY_ALLOC × MACHINE_MEMORY_PAGE_SIZE` (3888, independent of the wire cap); allocated on first access by `Machine` |

Peers drop frames shorter than `HEADER_SIZE` or longer than `MAX_FRAME_BYTES`
before parse/crypto. A peer that advertises no `maxFrameBytes` is assumed to take
`MAX_FRAME_BYTES`; there is no smaller legacy default. Per-origin relay budgets (chat, gossip,
inventory) are peer settings — not global throughput caps. `Machine` enforces
`MACHINE_MAX_MEMORY` as a heap budget only — it does **not** provide VM
isolation or gas metering (see [PUBLIC_API](#out-of-scope-for-stable-api) /
AUDIT known gap #1).

## Deprecated facade aliases

Prefer direct `require('@fabric/core/types/…')` imports. The `Fabric` static
facade still exposes:

| Alias | Prefer |
|-------|--------|
| `Fabric.Scribe` | `State` |
| `Reader` (`types/reader.js`) | Peer / Message ingest (not on `Fabric.*`) |

## Out of scope for “stable API”

- C / `fabric.node` (optional accel only)
- WebGPU / garbled-circuit research examples
- Hardened Program/Machine sandbox (host JS binds today)
- One-off root analysis Markdown ([docs/NON_CANONICAL.md](docs/NON_CANONICAL.md))
- Unlisted deep paths may move without a major bump during 0.1 RC — pin a git tag
