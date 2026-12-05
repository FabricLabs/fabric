# L1 document exchange
This document tracks **priorities**, **expectations**, and **tests** for Layer-1 document publish, inventory, settlement, ranked offers, multi-blob delivery, and private paid relay — aligned with [`functions/publishedDocumentEnvelope.js`](../functions/publishedDocumentEnvelope.js), [`types/htlc.js`](../types/htlc.js), and hub flows.

## Canonical L1 binding (implemented)

**Single reference path:** [`functions/documentPaymentHash.js`](../functions/documentPaymentHash.js) → `resolveDocumentContentHashHex(...)`.

Wire / session / HTTP field is always **`contentHashHex`** (aliases on ingest: `contentHash`, `paymentHashHex`, `purchaseContentHashHex`).

| Binding | When | Commitment |
|---------|------|------------|
| **sealed** | priced AES-GCM docs | `SHA256(content key K)` |
| **envelope** | legacy / unsealed | `purchaseContentHashHex` = SHA256(SHA256(DocumentPublish AMP bytes)) |
| **blob** | unsealed multi-blob settles | `Document.blobPaymentHash({ documentId, blobIndex, blobHashHex })` |

See also: [`docs/PAYMENTS_DOCUMENT_BINDING.md`](PAYMENTS_DOCUMENT_BINDING.md), [`docs/bip-fabric-file-exchange.md`](bip-fabric-file-exchange.md).

## Canonical Core surface (CLI-first)

Operator document exchange is standardized on the Fabric CLI packs
`documents` + `documents-market`. Headless logic lives in Core:

| Module | Role |
|--------|------|
| [`functions/cliDocumentExchange.js`](../functions/cliDocumentExchange.js) | `CliDocumentExchange` — import/publish/inventory/offers/buy/confirm/refund + pack catalog |
| [`functions/cliContracts.js`](../functions/cliContracts.js) | Shell pack command maps |
| `types/cli.js` | Blessed TUI adapters only (delegates to `CliDocumentExchange`) |

### One protocol for free and paid documents

Every published document is listed for a negotiated **document exchange**
(`types/documentExchange`): a priced one sealed and sold on the HTLC, channel,
or credit rail, a free one sealed too (`Peer#_publishDocument` with rate 0)
and given on the **free** rail. The plaintext of a free document stays in the
catalog for consent requests (`/request` … `/approve`) and direct `/send`.
After a restart a free listing is sealed again from that plaintext.

The CLI buys any exchange listing the same way: `/buy <id> [seller|auto]
[maxSats]` (and `/request <id>` when a peer lists it) registers a want with the
CLI's market agent (`CliDocumentExchange#market`, `services/market`). It opens
each exchange, checks every chunk as it arrives, and stores the assembled
document in the CLI library. A paid exchange asks to be funded
(`Pay … sats to <HTLC address>`); pay, then `/confirm <settlementId> <txid>`,
which checks the payment on L1 before reporting it to the seller. After the
refund locktime, `/refund <settlementId> <address> [feeSats]` builds and
broadcasts the HTLC refund. `maxSats` caps a paid buy (default: the listed
price for every blob); a free buy costs nothing. Listings from peers that
predate exchanges still fall back to a legacy purchase session.

## Naming (do not conflate)

| Name | Where | Meaning |
|------|-------|---------|
| **`FABRIC_DOCUMENT_OFFER`** | Wire envelope (`publishedDocumentEnvelope`) | Inventory-request JSON `type` alias for catalog/terms |
| **`DocumentBook`** | `@fabric/core/types/documentBook` | Ranked local book of seller listings after `/inventory … btc` |
| **Hub sidechain `DocumentOffer`** | Hub Beacon / reward flows | Application-state reward offer — **not** this inventory envelope |
| **HTTP 402 `documentOffer`** | `@fabric/http` | Payment-request summary for web/extension auto-pay |

BOLT12 Lightning **offer** strings (`lno1…`) are a different vocabulary — see
[`FABRIC_LIGHTNING_OFFERS.md`](FABRIC_LIGHTNING_OFFERS.md).

## Inventory offer wire

| Role | AMP opcode | Typical inner JSON |
|------|------------|--------------------|
| Catalog / terms request | `P2P_INVENTORY_REQUEST` (`0x57`) | `{ "type": "…", "object": { … } }` |
| Items / hashes / hints | `P2P_INVENTORY_RESPONSE` (`0x58`) | `{ "kind": "documents", … }` |

Canonical JSON `type` aliases (normalized by Peer to legacy `INVENTORY_*`):

| Semantic | Canonical `type` | Synonyms | Handler `type` |
|----------|------------------|----------|----------------|
| Buyer asks | `FABRIC_DOCUMENT_OFFER` | `FABRIC_DOCUMENT_OFFER_REQUEST` | `INVENTORY_REQUEST` |
| Seller replies | `FABRIC_DOCUMENT_OFFER_RESPONSE` | `FABRIC_DOCUMENT_OFFER_REPLY` | `INVENTORY_RESPONSE` |

HTTP **402** + `X-Fabric-Payment-Request` mapping: `@fabric/http`
`docs/HTTP_402_FABRIC_PAYMENT.md`.

## Chunk bids (finding sellers)

An inventory request goes only to the peers the buyer is connected to. To
find sellers further away, a buyer floods a bid for one chunk, and sellers
answer along the path it took.

| Role | AMP opcode | Typed fields |
|------|------------|--------------|
| Buyer bids | `P2P_DOCUMENT_BID` (`0x63`, flood) | `document`, `merkleRoot`, `blobIndex`, `blobHash`, `maxSats`, `expiresAt`, `nonce` |
| Seller asks | `P2P_DOCUMENT_ASK` (`0x64`, directed) | `bid`, `document`, `merkleRoot`, `blobIndex`, `blobHash`, `priceSats`, `expiresAt` |

- **Bid.** `Peer#bidForDocumentChunk({ documentId, blobIndex, maxSats, merkleRootHex?, blobHashHex?, ttlSeconds?, book? })`
  signs it with a fresh key (bids don't link to the buyer's Peer identity) and
  returns it; its id is `sha256(author ‖ body)`. A zero `merkleRoot` or
  `blobHash` means "any". `expiresAt` is at most `DOCUMENT_BID_MAX_TTL_SECONDS`
  (1 h) ahead.
- **Relays** forward the bid bit-identical and keep `bid id → previous hop`
  until it expires (at most `PEER_MAX_DOCUMENT_BID_ROUTES`). They drop bids that
  are expired, too far ahead, already seen, or over
  `DOCUMENT_BID_MAX_RELAYS_PER_ORIGIN_PER_MINUTE` from one connection.
- **Sellers** holding the chunk as a per-blob sealed document answer when
  `answerDocumentBids` is `true` (listed rate), or a function
  `(bid, held) => priceSats | null`; otherwise `documentBid` is only emitted
  and `Peer#askDocumentBid(bidId, { priceSats? })` answers by hand. An ask is
  signed by the seller's Peer key, priced at most `maxSats`, and expires no
  later than the bid. One ask per bid per seller.
- **Asks** go back only to the previous hop of a bid the relay routed, after
  the relay checks them against the bid; an ask for a bid it never routed is
  dropped, never flooded. At most `PEER_MAX_ASKS_PER_DOCUMENT_BID` per bid.
- **Buyer.** Asks for its own bid are checked, emitted as `documentAsk`, and
  put in the `DocumentBook` passed as `book` (`DocumentBook#ingestAsk`).

An ask is a quote, not sale terms: rows are `sealed: false` until the buyer
gets an inventory item from that seller, so `pickBest` never pays on an ask
alone. Pure parts: `DocumentBook.createBid` / `readBid` / `createAsk` /
`readAsk` / `bidId`.

## Peer / CLI surface (implemented)

| Area | Status | Notes |
|------|--------|--------|
| Inventory + offer book | Implemented | `/inventory [peer] [btc]` ingests into `DocumentBook`; `/offers` ranks by price/latency/score/completeness |
| Multi-blob | Implemented | Indexed wire-sized `P2P_FILE_SEND` for free documents; Tree verify. Priced documents are sealed and sold only through document exchanges (`Peer#openDocumentExchange`) |
| Consent file path | Implemented | `/request` → `/pending` → `/approve` / `/deny`; `autoFulfillDocumentRequests` off in CLI |
| L1 buy/confirm | Implemented | `/buy` session + `/confirm <id> <txid>` (local L1 verify and/or Hub `ConfirmInventoryHtlcPayment`) via `CliDocumentExchange` |
| Claim-watch open | Retired | A claim witness no longer opens anything: sealed documents are delivered inside an exchange. `/claimwatch` reports that it is retired (naming any legacy session still awaiting delivery); the wallet watch only records the seller's claim. **Before upgrading**, drain legacy purchases: `/refunds pending` lists funded sessions; open each with `/claimwatch` on the current release, or `/refund` it after its locktime if the seller never claimed. A session whose seller claimed after the upgrade can still be opened by running `/claimwatch` from the previous release against the same store |
| Refund after locktime | Implemented | `/refund` + `/refunds` list (mature/failed/pending) + tip maturity notice |
| Wallet tx watch | Implemented | Multi-seed key collection; ZMQ `BitcoinBlock*` / `BitcoinTransaction*` → `Wallet.ingest*`; monitors all known Bitcoin message types against watched addresses |
| CLI contracts | Implemented | `/contracts` lists sessions + shell packs; interfaces model in `CONTRACTS.md`; `debug` off by default |
| Private paid relay | Implemented | Budgeted `DocumentRequest` rewritten with reduced `maxSats`; `/relayfees`; reverse-route map |
| Payment hash path | Implemented | `documentPaymentHash.resolveDocumentContentHashHex` shared by Peer, CLI, Hub, HTTP 402 |
| HTLC builders | In `@fabric/core` | `Htlc` (`types/htlc`) / `Document` |

## CLI flows

### Unpaid consent
```text
/import ./note.txt
/publish <id> 0
# buyer: /connect … ; /inventory <peer> ; /request <id> <peer>
# seller: /pending ; /approve <key>
```

### Ranked paid (L1)
```text
/inventory <seller> btc
/offers <documentId>
/buy <documentId> auto [amountSats]
# pay BIP21 / address from session
/confirm <settlementId> <txid>
# if seller never claims / never reveals after locktime:
/refunds                   # list mature / failed / pending
/refund <settlementId> [destinationAddress] [feeSats]
```

### Private relay policy
```text
/relayfees              # show
/relayfees 10           # fixed sats skim per hop
/relayfees 100bps       # percent of maxSats
```

Terminal notes (contracts as interfaces, Hub registry, shell packs, verbosity): [`docs/CLI.md`](CLI.md), [`docs/CONTRACTS.md`](CONTRACTS.md).
## Security rules
1. Never accept blob bytes without `SHA256(bytes) === blobHashHex` (Peer `DocumentBlobTransferBook`).
2. Deduplicate settlements per `(documentId, blobIndex, contentHash)` (`DocumentBook.settlementDedupeKey`).
3. Priced sealed documents are sold only through negotiated exchanges: the HTLC hash is `SHA256(S)` for a per-exchange secret `S`, committed in signed terms after the buyer holds the ciphertext; `S` reaches the buyer by reveal, claim witness, or channel fulfil. Public listings never carry a payment hash.
4. Unsealed / free docs may still use `Document.blobPaymentHash` for per-blob settles.
5. Priced `DOCUMENT_REQUEST` must not bit-identical-relay buyer frames when `relayPrivateDocumentRequests` is on; rewritten requests are **directed** (onion `relayPath`, `nextPeer`, or fan-out excluding origin) — never mesh-broadcast.
6. `maxSats` monotone decreasing across hops; fee skim cannot inflate budget.
7. Preimage / content key must not ride inside unpaid file chunks.
7a. Paid `/buy` always builds a **buyer-bound** local P2TR HTLC; seller-supplied `htlc.paymentAddress` is accepted only when it matches that script.
7b. Paid `/confirm` **fails closed** without Hub `ConfirmInventoryHtlcPayment` success or local L1 amount verify — never skip a failed RPC.
8. Ranking mixes peer score so slightly cheaper sybils do not always win; a seller that refuses or fails an exchange is skipped for that want.
9. After refund locktime, buyer recovers funds with `/refund`; completed opens refuse refund.
10. `forceReveal` on approve is ignored unless `allowForceDocumentKeyReveal` is explicitly enabled.

## Sealed documents: random keys, negotiated exchanges
A `Document` is a Tree over wire-sized blobs. Sealing gives every blob a
**random** key `K_i` and IV (`aes-256-gcm-content`). Content-derived
("convergent") keys were removed: they let anyone test a guess of a blob
against its public hashes, and so read a priced document without paying.
Cross-seller de-duplication and seed-after-download, which relied on them,
are gone with them.

### Public listing
`Document#inventoryItem` / `Peer#_sealedBlobInventoryItems` list a sealed
document as `{ id, size, blobTotal, rateSats, sealed: true, exchange: 1 }`,
plus `creditRateSats` / `paymentModes` when the seller offers credit. No blob
hash, payment hash, IV, or root is ever listed. A seller refuses to send a
sealed document's stored ciphertext, keys, quotes, or batches
(`_sendP2pFileSendToPeer` emits `documentRequestRefused`): it is sold only
through an exchange. Priced documents published with `_publishDocument` are
sealed and listed the same way and are no longer announced with content
hashes.

### Negotiated exchange (`types/documentExchange.js`)
One exchange is one private sale of up to `MAX_EXCHANGE_BLOBS` (128) blobs
between two directly connected peers, carried by the directed frames
`DOCUMENT_EXCHANGE` (signed bodies) and `DOCUMENT_EXCHANGE_BLOB` (raw
ciphertext). Relayed or onion-peeled copies are dropped, and a body's signer
must be the AMP author.

| Step | Body | What it carries |
|------|------|-----------------|
| 1 buyer | `DocumentExchangeOpen` | exchange id, document id, blob indices, `maxSats`, rail (`htlc` / `channel` / `credit` / `free`), buyer key, expiry |
| 2 seller | `DocumentExchangeTerms` + blobs | fresh secret `S`; `K'_i = HKDF(S, exchangeId, i)`; per blob: size, `SHA256(C'_i)`, IV; price; `paymentHash = SHA256(S)` |
| 3 buyer | (holds every committed `C'_i`) | `documentExchangeDelivered`: pay now |
| 4 buyer | `DocumentExchangeFunded` | txid / vout, or channel + HTLC id, or credit ref |
| 5 seller | `DocumentExchangeReveal` (or claim witness / channel fulfil) | `S`; the buyer opens every blob (`documentExchangeComplete`) |

Bodies are BIP-340 signed under `Fabric/DocumentExchange`. A blob that does
not open under the revealed `S` is a fraud proof
(`DocumentExchange.verifyFraud`: signed terms + `S` + ciphertext). Peer API:
`openDocumentExchange`, `fundDocumentExchange`, `payDocumentExchange`,
`openDocumentExchangeWithSecret`, `revealDocumentExchange`,
`canFundDocumentExchange` (all ciphertext held and terms unexpired: check
before committing funds), `confirmDocumentExchangeCredit` (or the
`sealedBlobCreditSettled(ref)` setting: a credit exchange completes only when
the seller's ledger shows the transfer),
`documentExchangePreimage(paymentHash, { amountSats })` (for a channel host's
`preimageFor` or an L1 claim), `listDocumentExchanges`. Open exchanges are
capped (`documentExchanges.maxOpen` 256, `maxPerPeer` 16).

### Buyer agent (`services/market.js`)
A want is planned against hash-free listings: the best-ranked seller, and the
blobs still needed. Each run of up to 128 blobs is one session = one
exchange. Nothing is paid before `documentExchangeDelivered`; then the
session builds the L1 HTLC from the terms (claim key = the terms' signer,
which must be the listing's signer) and funds it through `pay`, or offers a
channel HTLC, or (credit) waits for the secret and pays by channel transfer
naming the exchange. Budget buckets, funding-unknown handling, refunds,
claim observation, and channel settlement work as before. Opened blobs are
kept in memory and emitted as `documentAssembled` once the document is whole.
A seller that refuses or fails is skipped for that want.

What an exchange proves is that the committed ciphertext opens under the
paid-for secret, not that the plaintext is the requested document (listings
carry no content hash). Pin one from a source you trust,
`market.want(id, { sha256Hex })`: an assembled document that does not match
is dropped (never stored), its sellers penalized (`wrong-document`), and the
want is planned again without them (`documentRejected`).

A credit-only listing (credit rate, no base rate) is priced, not free: the
free rail is refused, HTLC and channel opens are refused, and a credit open
priced above the buyer's `maxSats` is refused before the seller's credit
policy runs (nothing is reserved).

Persistence: exchanges live in Peer memory. Hosts persist
`Peer#exportDocumentExchanges()` (sensitive: seller secrets, buyer
ciphertexts) beside `Market#export()` and restore it with
`importDocumentExchanges`; otherwise a buyer that restarts after funding keeps
its HTLC but loses the ciphertext the revealed secret would open. Opened blobs
waiting for the rest of a document are memory-only too and are bought again
after a restart. Multi-seller splitting of one document is not done yet.

## Simulator
The simulator is a local tree, `tests/simulator`, and is not part of this
repository. Its action packs include `document-market`.
- `document-swarm` — multi-seller blob plan + reassembly + sybil resistance
- `document-relay-private` — multi-hop fee skim + unlinkability flag

```bash
npm run test:simulator
node tests/simulator/run.js --scenario document-swarm
```

## Shared modules (`@fabric/core/functions`)
- `types/htlc.js` — P2TR HTLC + claim-preimage extract + refund maturity + offer validation
- `types/document.js` — random AES-GCM blob keys, sealed blob tree, public listing (`inventoryItem`)
- `types/documentExchange.js` — negotiated per-buyer exchange: re-keying, signed bodies, fraud proof, buyer / seller state machines
- `types/document.js` — split / tree / reassemble statics; `types/documentBlobTransferBook.js` — buyer `DocumentBlobTransferBook`
- `types/documentBook.js` — ranked offer book, purchase sessions, private request relay, inventory paging
- `documentPaymentHash.js` — single `contentHashHex` resolver (sealed / envelope / blob)
- `walletTransactionWatch.js` — classify/match wallet-associated Bitcoin txs (multi-seed watch set)

## Availability market (`types/bond.js`, `types/challenge.js`, `types/witness.js`)
Publisher bounties and provider deposits are **Taproot scripts only** (no custodian, no new opcode):

- `Bond.buildBounty` — one P2TR output per epoch; a hashlock leaf per provider (`SHA256(preimage_{epoch,provider})` + provider sig) and a publisher CLTV `refund` leaf. The challenger reveals an epoch preimage only after a passing `AvailabilityResponse` (`Bond.prepareBountyClaim` / `prepareBountyRefund`).
- `Bond.buildDeposit` — provider deposit with a 2-of-2 `penalty` leaf (provider + publisher, MVP adjudicator), a 2-of-2 `checkin` leaf (CSV 1 — re-deposit to the same address), and a provider CLTV `withdraw` leaf. `Bond.preparePenaltySpend` **refuses** without a verifying `FraudProof` naming that provider, and refuses `timelock` verdicts (those spend the pre-signed penalty instead).
- **Timelocked non-response** — silence is proved from chain time, not from a verifier's claim of absence. Before round *n* is live the provider signs round *n + 1*'s penalty: `Bond.prepareDepositPenalty(deposit, { fundedTxHex, deadlineHeight, destinationAddress })` is a PSBT spending the deposit through the `penalty` leaf with `nLockTime = deadlineHeight`; `Bond.signPenaltyAsProvider` yields a `DepositPenaltyPreSig` artifact (`Witness.verifyPenaltyPreSig`). `Challenge.issue({ deadlineHeight, deposit: { txid, vout } })` binds the round to that deadline and outpoint. The provider defeats the pre-signed penalty by answering **or** by broadcasting the `checkin` spend (`Bond.prepareDepositCheckIn`) before the deadline — either way the outpoint the pre-signature spends is gone. If the outpoint is still unspent at `deadlineHeight`, the publisher finalizes with `Bond.finalizePreSignedPenalty` and anyone can verify the `non-response` proof (`evidence: 'timelock'`, `enforceableAfterHeight`) with a chain view `ctx: { tipHeight, outpointUnspent }`. `Bond#recordRound(round, { penaltyPreSig, checkInPsbtBase64, deposit })` keeps these exits in a `Contract.Resolutions` tree; `resolvable` is false until the penalty pre-signature is held.
- `Challenge.issue` / `respond` / `validate` — leaf index `SHA256(root‖epoch‖nonce) mod n`; the response carries the blob's Tree inclusion proof plus `possessionHex = SHA256(nonce‖bytes)`. `validate` with a missing response only hints `fraud` when `ctx.tipHeight ≥ challenge.deadlineHeight`; `proofFor` an absence requires `extra.penaltyPreSig`.
- `Witness.FraudProof` kinds and the evidence each **must** carry (a proof without it does not verify):
  - `wrong-leaf` — signed challenge + signed response whose leaf / hash / inclusion disagree with the committed tree.
  - `non-response` — signed challenge with `deadlineHeight` + deposit outpoint, the provider's `DepositPenaltyPreSig`, and a chain view showing the outpoint unspent at or after the deadline (`evidence: 'timelock'`).
  - `wrong-bytes` — the seller's signed `DocumentOffer` (with `paymentHashHex`), the buyer's claim, and the **raw signed `P2P_FILE_SEND` frame** (`delivery.frameHex`) authored by the offer signer (`Message.verifyFrameAuthor`), whose signed body names the same `paymentHashHex` and whose body bytes hash to something other than the offered `blobHashHex` (`evidence: 'signed-frame'`). Peers keep `frameHex` per held sealed blob for exactly this.
  - `wrongful-penalty` — the honest challenge/response pair plus the **signed penalty transaction** that spent the challenge's deposit outpoint through the deposit's 2-of-2 `penalty` leaf (`penaltyTxHex`; an honest `checkin` or the provider's `withdraw` also spends the outpoint and never verifies), and broadcast evidence exactly as for `stale-commitment` (`evidence: 'inclusion' | 'chain-view'`). The penalized party can always publish it.
  - `stale-commitment` — the offender's signed `ChannelRevoke` plus the broadcast commitment **and** broadcast evidence: a `BitcoinTxInclusion` SPV artifact (`functions/bitcoinTxInclusion.js`: 80-byte header meeting its own `bits` proof-of-work target + Merkle branch, depth pinned by `txCount`, CVE-2012-2459 duplicate nodes rejected) **whose header the verifier knows** (`ctx.headerKnown(blockHash)`), or `ctx.txConfirmed(txid)` (`evidence: 'inclusion' | 'chain-view'`). An inclusion artifact alone never verifies; 64-byte transactions are refused.
  `DepositPenaltyPreSig` destinations are the publisher's: `Challenge.issue({ deposit: { penaltyAddress, minPenaltySats } })` signs them, and `Witness.verifyPenaltyPreSig` (and `Bond#recordRound` / `finalizePreSignedPenalty`) refuse a pre-signature that does not pay at least `minPenaltySats` to `penaltyAddress`.
  `DocumentBook#ingestFraudProof` penalizes the offender **locally**; reputation is never gossiped.
- Bodies `AvailabilityCommitment` / `AvailabilityChallenge` / `AvailabilityResponse` / `FraudProof` ride `CONTRACT_MESSAGE` under `SHA256('fabric-document-market')` as `Witness.signArtifact` artifacts (x-only BIP340 pubkey + signature; canonical form is the JSON round trip, so bodies verify after the wire).

## Fabric payment channels (`types/channel.js`) — Phase 4
Per-chunk settlement moves off-chain while L1 stays the funding/exit rail. The design follows Lightning (BOLT 2/3/5) penalty channels, scaled for a per-chunk market; the review that drove it covered Impulse (BitPay 2015 payer→operator→recipient channels), Lightning, Flood & Loot, RBF pinning / replacement cycling, HTLC jamming, time dilation and the wormhole attack.

- **Funding** — `Channel.buildFunding`: P2TR with a `cooperative` 2-of-2 leaf and a funder CLTV `refund` leaf after `expireAfter`. The record carries `toSelfDelay` (bound into `channelId`). Mainnet is refused.
- **Asymmetric commitments** — `Channel.buildCommitment(funding, state, { holder, holderPoint })` builds *one party's* commitment: the holder's `toLocal` is a P2TR with a `delayed` leaf (holder key after `toSelfDelay` CSV) and a `revocation` leaf (immediate, revocation key); the counterparty's `toRemote` is a plain output; each pending HTLC is a P2TR with `claim` (hashlock + receiver key), `timeout` (sender key after CLTV) and `revocation` leaves — whichever leaf pays the *holder* also carries the CSV delay, so a holder who broadcasts can always be punished first; two 330-sat **anchor** outputs (one per party) give either side a CPFP handle without pre-signed fees. HTLCs are never **trimmed**: each one is at least `HTLC_MINIMUM_SATS` (716 = 546 dust + 170 vB claim at 1 sat/vB), so every HTLC is claimable on mainnet. Peers sign **each other's** commitment and exchange only tapscript signatures (PSBT base64).
- **Revocation** — per-commitment secrets `Channel.commitmentSecret(seed, n)` (SHA-256 chain over a per-channel seed derived from the channel key; shachain compaction is out of scope), points `secret·G`, and the BOLT 3 revocation key `Channel.revocationPubkey(basepoint = counterparty key, point)` / `Channel.revocationPrivkey`. The update round is **proposal → reply (+ inline `revoke` of the replier's state n−1) → `ChannelRevoke` n−1**; `receive()` refuses state n+1 until state n−1 is revoked by the counterparty, so revocation cannot be withheld, and refuses any proposal whose balances do not follow from the previous state (HTLCs added only by the proposer from its own balance, removed only through a settlement it can prove, fee deltas paid by the funder within negotiated bounds). Open is three messages (`ChannelOpen` → `ChannelCommitment` #0 → ack) because the funder cannot sign the counterparty's commitment before learning its first point.
- **Justice** — `Session.observe(txHex, { inclusion })` classifies a funding spend as our latest, their latest, or a **stale** (revoked) commitment; stale yields `Channel.prepareJusticeSpend` (one transaction sweeping their `toLocal` and every HTLC output through the `revocation` leaves, signed with the derived revocation key; output indexes come from the built PSBT, and each swept script is checked against the broadcast transaction) plus a `FraudProof` of kind **`stale-commitment`** (the offender's own signed `ChannelRevoke` naming the commitment txid, the broadcast transaction, and a `BitcoinTxInclusion` SPV artifact when the host supplied the block). HTLC spends are scanned for preimages (`Channel.harvestPreimages`). `ChannelBook#onBlock({ height, txHexes, blockHeaderHex, txids })` is the host hook (Hub `services/market.js#onBitcoinBlock` fetches `getblock(tip, 2)` + the raw header from the ZMQ block handler; GoonCitizen `MarketManager#onBitcoinBlock` accepts the same fields from its host). The broadcast of those penalties is the node's watchtower (`services/watchtower.js`): on each revoke, `ChannelSession#penaltyFilings` signs one justice transaction per output and the node files them, encrypted under the commitment txid. `Bitcoin` scans the block and the mempool and broadcasts a filing that decrypts. The same store accepts a `WatchtowerAppointment` from a client already registered with the node (its own key, a current Passport session, or a registered Fabric peer). Live `observe` still publishes the fraud proof and learns preimages. The host also broadcasts the book's own `forceClose`, `claimHtlc`, and `timeoutHtlc` actions.
- **Chain time** — sessions are `pending` until the funding tx has `minFundingConfirmations` (1 regtest/signet, else 3; Book `confirmations` cache fed by the host); every HTLC must satisfy `tip + minCltvDelta ≤ expireAfter ≤ funding.expireAfter − toSelfDelay − closeMarginBlocks`; `Session.tick(tip)` auto-fails expired received HTLCs and flags expired offered ones for on-chain timeout; when the host's tip is unknown or older than `staleTipMs` (60 min) no new HTLC is accepted (time-dilation guard). `ChannelBook` **always** wires `tipHeight` into its sessions, and a sender-side `ChannelHtlcFail` (or our own `failHtlc`) is refused while the tip is unknown — "no chain view" is never read as "already expired".
- **Seller-fulfills** — the party that holds the preimage settles the HTLC: `ChannelBook({ preimageFor })` (`types/channelBook`) fulfills a received HTLC the moment it is committed and the round is quiet; the buyer learns the preimage from the `ChannelHtlcFulfill` (`Book` events `htlcCommitted` / `htlcFulfilled` / `htlcSettled`, payload includes `preimageHex`). Sealed document keys are never released this way: on the channel rail they travel inside a document exchange (`Peer#openDocumentExchange`), wrapped for that buyer.
- **Balance transfers** — `Session#transfer({ amountSats, ref })` proposes a commitment that moves `amountSats` from the proposer's balance to the counterparty with no HTLC (`ChannelCommitment` body `transfer: { amountSats, ref }`). The receiver refuses one whose balances do not follow, that changes HTLCs or fees, or that leaves the proposer under `channelReserveSats`; a ref already paid is refused by the sender. A received transfer is final once the proposer revoked the state before it; `ChannelBook` then emits `transferReceived` and settles the matching credit. `ChannelBook#transfer(counterparty, amountSats, ref)` proposes and publishes; `extendCredit` / `outstanding` / `listCredits` are the seller's credit ledger (exported with the book). Outputs under `BITCOIN_DUST_SATS` are trimmed from commitments, so small balances live in the counterparty's output until they grow.
- **Limits** — policy negotiated at `ChannelOpen`, stricter value wins (`Channel.negotiatePolicy`): `maxAcceptedHtlcs` (30), `maxHtlcValueInFlightSats`, `htlcMinimumSats` (716 floor, `HTLC_MINIMUM_SATS`), `channelReserveSats` (1 % of capacity, min dust), commitment fee bounds (`updateFee` within `[minCommitFeeSats, maxCommitFeeSats]`, funder pays). Duplicate payment hashes in flight are rejected (wormhole / replay).
- **Forwarding** — `Channel.planRoute` + `Channel.checkForward` (fee, CLTV delta, same payment hash) and `ChannelBook#forward(upstream, htlcId, downstream, policy)`: offers the downstream HTLC with `forwardOf` and links the legs so a downstream fulfil/fail propagates upstream automatically.
- **Sessions / registry** — `Channel.Session` (`open`, `offerHtlc`, `updateFee`, `receive`, `fulfillHtlc` / `failHtlc` / `receiveSettlement`, `ingest`, `tick`, `observe`, `close`, `finalize`, export/import), and `ChannelBook` (`types/channelBook`: `get`, `sessionFor`, `ingest`, `open`, `forward`, `setTip` / `tick` / `onBlock`, `setConfirmations`, export/import). `services/market.js` (budget agent) pays a chunk over an open channel first: a session is confirmed only once the HTLC is actually offered (`offered`); a busy round or unknown tip **defers** it (`channel_pending`, retried on `tick`) rather than requesting delivery unpaid; a dead channel falls back without penalizing the seller and the document goes back to `wanted`; spend is accounted when the HTLC settles, not when it is offered. Bodies `ChannelOpen` / `ChannelCommitment` / `ChannelRevoke` / `ChannelHtlcFulfill` / `ChannelHtlcFail` / `ChannelClose` ride `CONTRACT_MESSAGE` under the document-market namespace as `Witness.signArtifact` artifacts — **no channel opcode**, no change to `constants.js`, the AMP header or `MAX_MESSAGE_SIZE`.
- **Out of scope (explicit):** eltoo / `SIGHASH_ANYPREVOUT`, shachain compaction, second-stage HTLC-success/timeout transactions, package relay / v3 policy, onion routing. Channels stay regtest/signet/testnet and short-lived. The watchtower above covers penalty broadcast only; it does not lift the mainnet refusal.

## Next steps
1. Bind NOISE session static keys to Fabric derived identity (enables `pubkey@host` dial pins).
2. Channel hardening follow-ups: second-stage HTLC transactions, package relay once v3 policy is available. Penalty broadcast is the watchtower (`services/watchtower.js`).
3. Post BIP draft to bitcoin-dev with frozen test vectors.
