# Document publish envelope & L1 payment binding

**Buy / HTLC commitment (single path):** [`functions/documentPaymentHash.js`](../functions/documentPaymentHash.js) → `resolveDocumentContentHashHex`. Wire field: **`contentHashHex`**.

## Legacy unsealed envelope (unsigned only)

Helpers in [`publishedDocumentEnvelope.js`](../functions/publishedDocumentEnvelope.js):

1. The **`DOCUMENT_PUBLISH`** field frame (`documentPublishMessage`) as AMP bytes from **`documentPublishEnvelopeBuffer`** — **author and signature fields all zeros**. Byte layout: [bip-fabric-file-exchange.md](./bip-fabric-file-exchange.md#unsealed-commitments).
2. **32-byte preimage** = `SHA256(those unsigned bytes)`.
3. **`purchaseContentHashHex`** = `SHA256(preimage)`.

Peer gossips the same frame signed, so the gossiped bytes are the envelope with bytes 40–71 (author) and 144–207 (signature) filled in.

**Footgun eliminated:** do **not** hash a Schnorr-**signed** gossip `DocumentPublish` `toBuffer()`. Signing changes the author and signature and diverges from the payment commitment. `assertUnsignedDocumentPublishEnvelope` / `inventoryHtlcPreimage32FromEnvelopeBuffer` **throw** if either region is non-zero.

The envelope's whitelisted fields omit timestamps (`created` / `edited`) and lineage so Hub store vs Peer rebuild stay aligned.

## AMP header `preimage` (Lightning-style)

On Fabric **Messages**, wire `preimage` is a **payment secret**, not a body hash (body integrity is header `hash` = double-SHA256(body)):

| Frame | `preimage` |
|-------|------------|
| Public / default | all zeros |
| Inventory HTLC / Circuit hop | explicit 32-byte secret (`payment_hash = SHA256(preimage)`) |

Same separation as Lightning HTLC chains: multi-hop Fabric Circuits need independent secrets per hop; stuffing `SHA256(body)` into `preimage` would collide with that model. See [`MESSAGE_BODY.md`](MESSAGE_BODY.md).

## Per-blob commitments
Every document is advertised as a **`DocumentBlobIndex`** (Tree merkle over blob leaves):

- Small files → one content blob listed in `blobs[]`
- Large files → many wire-sized blobs (default chunk ≤ AMP `MAX_MESSAGE_SIZE` budget — ~24 KiB raw per blob with the 32 KiB body cap)
- `blobHashHex` = `SHA256(blob bytes)` (ciphertext bytes when sealed)
- `merkleRootHex` = Fabric [`Tree`](../types/tree.js) root over those leaf hashes
- **Priced / sealed:** sold only through a negotiated document exchange (`Peer#openDocumentExchange`, [`types/documentExchange.js`](../types/documentExchange.js)). Listings carry no hash; each buyer's keys are wrapped for its own exchange, so no static payment hash, claim witness or broadcast key reveal opens the document. The retired static-hash path (`DocumentContentKeyReveal`, blob quotes and batches, `/claimwatch`) is gone; its opcodes are dropped on receipt.
- **Buyer-side reassembly** is keyed by `documentId | merkleRootHex`; frames whose root / `blobTotal` / origin disagree with that row (or with the purchase's `expectTransfer`) are rejected, and each held part keeps the seller's raw signed `P2P_FILE_SEND` frame for `wrong-bytes` fraud proofs ([`L1_DOCUMENT_EXCHANGE.md`](L1_DOCUMENT_EXCHANGE.md)).
- **Unsealed per-blob:** `Document.blobPaymentHash` tagged hash — see [`types/document.js`](../types/document.js)
- **Refund:** after `refundLocktimeHeight`, buyer `/refund` spends the CLTV leaf if the sale never completed

When the full leaf list will not fit one AMP body, the index is compacted (`leavesInline: false`) and carries only the Tree root; leaves are recovered from verified blob frames.

Hop budgets for private relay nest with monotone `maxSats` ([`types/documentBook.js`](../types/documentBook.js)).

## API (`@fabric/core/functions/*`)
| Export | Purpose |
|--------|---------|
| `documentPaymentHash` | **`resolveDocumentContentHashHex`**, alias normalize, re-exports |
| `publishedDocumentEnvelope` | Unsigned envelope + legacy `purchaseContentHashHex` |
| `Htlc` (`types/htlc`) | P2TR build / fund hints / claim+refund PSBTs / `extractPreimage` / `refundMature` / `validateOffer` |
| `Document` | AES-GCM seal; `paymentHashHexFromKey`; sealed sale helpers |
| `DocumentBook` | Offer book, purchase sessions, private request relay |
| `walletTransactionWatch` | Block/mempool classification against multi-seed wallet watch set |
| `Wallet.loadSeed` / `watchHtlc` / `ingestBitcoinBlock` | Key collection + on-chain watch |

## Consumption
- **hub.fabric.pub** — `functions/documentPaymentHash.js` → `@fabric/core` (invoice, inventory HTLC, HTTP 402).
- **@fabric/http** — `X-Fabric-Payment-Request` `documentOffer.contentHashHex` must be the resolved commitment (never file `sha256`).

## See also
- [L1 document exchange](L1_DOCUMENT_EXCHANGE.md)
- [BIP draft: content-addressed file exchange](bip-fabric-file-exchange.md)
- [hub `INVENTORY_HTLC_ONCHAIN.md`](https://github.com/FabricLabs/hub.fabric.pub/blob/main/INVENTORY_HTLC_ONCHAIN.md)
