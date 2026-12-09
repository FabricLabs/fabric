# BIP: Content-Addressed File Exchange over Peer Channels (Draft)

```
BIP: ????
Title: Content-Addressed File Exchange with Optional Bitcoin Settlement
Author: Fabric Labs <dev@fabric.pub>
Comments-URI: https://github.com/FabricLabs/fabric
Status: Draft
Layer: Applications
Type: Standards Track
Created: 2026-07-24
License: BSD-2-Clause
```

## Abstract

This document describes a peer-to-peer **file exchange** pattern for Bitcoin-adjacent networks: parties discover content by inventory, request delivery, and transfer bytes only after **explicit consent**. Priced content is delivered **sealed**: each chunk is encrypted under a key `K`, and the payment hash is `SHA256(K)`, so a P2TR HTLC atomically trades payment for the key that opens bytes the buyer may already hold.

The goal is a mailing-list-ready sketch that Bitcoin developers can review independently of any particular application stack. A concrete open-source profile is implemented in Fabric; test vectors are in [Appendix A](#appendix-a-test-vectors).

## Motivation

Bitcoin already settles value. Operators still need a **minimal, auditable** way to:

1. Advertise that a peer **holds** a blob (inventory).
2. Ask for that blob (request).
3. Receive bytes only when the holder **approves** (consent).
4. Optionally require an on-chain or HTLC payment keyed to the **same commitment** used in discovery.

Existing approaches (HTTP downloads, LN URL, ad-hoc torrents) do not share a single commitment usable both to identify content and as an HTLC payment hash. This BIP specifies that binding at a protocol level without mandating a particular transport beyond authenticated peer messaging.

## Definitions

- **Chunk** — A wire-sized piece of a file, at most `chunk_bytes` long (see [Chunking](#chunking)).
- **Content key `K_i`** — 32-byte AES-256-GCM key sealing chunk `i`; always random. Keys derived from content (convergent keys) are not allowed: they let anyone test a guess of a chunk against its public hashes.
- **Chunk id** — `SHA256(ciphertext_i)` for a sealed chunk, `SHA256(plaintext_i)` for an unsealed one. Wire field `blobHashHex`.
- **Payment hash** — The 32-byte value an HTLC locks to. For sealed chunks it is `SHA256(K_i)`. Wire field `contentHashHex` (accepted aliases on ingest: `contentHash`, `paymentHashHex`). This document calls it `payment_hash`.
- **Document id** — The document tree root over the chunk leaves ([Document tree](#document-tree)). Wire field `merkleRootHex`; applications MAY keep a separate catalog id.
- **Inventory** — List of documents a peer is willing to sell. A sealed document is listed as `{ id, size, blobTotal, rateSats, sealed: true, exchange: 1 }` and nothing else; its hashes are only ever sent inside a negotiated exchange.
- **Exchange** — One private, per-buyer sale of some chunks, negotiated between the two parties ([Negotiated exchange](#negotiated-exchange)).
- **Consent** — Holder must approve before bytes leave their node (no silent auto-exfil on request alone).

## Specification

The key words "MUST", "MUST NOT", "SHOULD", "SHOULD NOT", and "MAY" are to be interpreted as described in RFC 2119. An implementation is conforming when it follows every MUST in this section; sections marked *(informative)* are not normative.

### Messages (logical)

| Step | Message | From → To | Purpose |
|------|---------|-----------|---------|
| 1 | `inventory_request` | Buyer → Seller | Ask for catalog (`kind=documents`) or priced offers |
| 2 | `inventory_response` | Seller → Buyer | Items + optional `rate_sats` + `payment_hash` + chunk list |
| 3 | `document_request` | Buyer → Seller | Ask to receive document `id` (optionally chunk indices) |
| 4 | *(local)* approve/deny | Seller operator/policy | Consent gate |
| 5 | `file_send` | Seller → Buyer | One chunk per message (sealed when priced) |
| 6 *(priced)* | HTLC funding + claim | Buyer ↔ Seller | Claim reveals `K_i`, opening the chunk |

Fabric wire mapping: `P2P_INVENTORY_REQUEST` (`0x57`), `P2P_INVENTORY_RESPONSE` (`0x58`), `DocumentRequest`, `P2P_FILE_SEND`.

Transports MUST authenticate peers (e.g. Noise + static keys). Relays MUST NOT rewrite message bodies when forwarding, except as in [Private paid relay](#private-paid-relay-informative).

### Consent rule

When a seller holds `id` and receives `document_request`:

- **Consent mode (recommended for interactive nodes):** enqueue; send `file_send` only after approve.
- **Auto-fulfill mode (optional for bots):** may send immediately — MUST be explicit in node policy.

### Sealed commitment (primary)

A seller holds each chunk `P_i` sealed under a random `K_i` and random 12-byte `iv_i` (`ciphertext_i = AES-256-GCM(K_i, iv_i, P_i) ‖ tag16`). Nothing derived from `K_i`, `iv_i`, or the ciphertext is published: a sale re-encrypts the chunks for one buyer.

### Negotiated exchange

1. **Open** (buyer → seller, directed, BIP-340 signed under the tag `Fabric/DocumentExchange`): a fresh 32-byte `exchange_id`, the document id, the chunk indices (at most 128), the most the buyer will pay (`maxSats`), the payment rail (`htlc`, `channel`, `credit`, `free`), the buyer's x-only key, and an expiry.
2. **Terms** (seller → buyer, signed under the same tag): the seller draws a fresh 32-byte secret `S` and, for each requested chunk, `K'_i = HKDF-SHA256(ikm = S, salt = exchange_id, info = "Fabric/DocumentExchange/v1/blob/" ‖ decimal(i))`, a random `iv'_i`, and `C'_i = AES-256-GCM(K'_i, iv'_i, P_i, aad = exchange_id ‖ u32(i)) ‖ tag16`. The terms name the open (by the SHA-256 of its signing string), the price, `payment_hash = SHA256(S)`, the seller's x-only key, and for each chunk its index, size, `SHA256(C'_i)`, and `iv'_i`. The ciphertexts follow, free.
3. **Delivery.** The buyer keeps `C'_i` only when its size and hash match the terms. It MUST NOT pay before every committed ciphertext is held.
4. **Funding.** An HTLC to `payment_hash` and the seller's key (on chain, [HTLC template](#p2tr-htlc-template), or in a payment channel), reported in a signed `DocumentExchangeFunded`.
5. **Reveal.** `S` reaches the buyer through the seller's HTLC claim witness, a channel fulfil, or a signed `DocumentExchangeReveal`. The buyer derives every `K'_i` and opens what it holds. On the `credit` and `free` rails the seller reveals first; a credit buyer pays (by channel transfer naming the exchange) only once the chunks open.

The exchange guarantees delivery of decryptable committed ciphertext: the payment releases exactly the secret that opens ciphertext the buyer already verified against signed terms. It does not bind that plaintext to the requested document (listings carry no content hash); a buyer that needs that binding checks the assembled bytes against a commitment it already trusts (a signed revision or pinned SHA-256). If a chunk does not open, the signed terms, `S`, and that ciphertext are a fraud proof anyone can check. Because every exchange uses a fresh secret, no two buyers (and no observer) ever see the same hash for the same content.

Sellers MUST NOT advertise `SHA256(P_i)`, a plaintext digest, or any value derived from `K_i` or the ciphertext outside an exchange: for guessable content any of these is a confirmation oracle.

#### Why `SHA256(K)` and not a tagged hash

The commitment is frozen as plain `SHA256(S)`. The claim leaf checks a 32-byte preimage with a single `OP_SHA256` (see [HTLC template](#p2tr-htlc-template)), and a Lightning payment hash is likewise `SHA256(preimage)`, so the same `payment_hash` locks an on-chain HTLC or an LN payment with no extra opcode. `S` is 32 random bytes, so a tag would add no separation, and would cost a second hash in every claim script and break the shared Lightning payment hash.

### Unsealed commitments

Unsealed content (free, or sold without secrecy) uses one of two commitments instead of a key:

- **Envelope (unsealed, single blob).** The envelope is the **unsigned** AMP `DocumentPublish` frame (type `0x3e6`) of the document fields, then `preimage = SHA256(envelope_bytes)` and `payment_hash = SHA256(preimage)`. With `bytes(x) = u32(len(x)) ‖ x`, `str(s) = bytes(UTF-8(s))`, and every integer big-endian, the frame is:

  ```
  body     = u32(present) ‖ bytes(content) ‖ str(id) ‖ str(mime) ‖ str(name)
             ‖ u32(revision) ‖ str(sha256) ‖ u64(size) ‖ str(extra)
  envelope = c0d3f33d ‖ u32(1) ‖ 0^32 (parent) ‖ 0^32 (author) ‖ u32(0x3e6)
             ‖ u32(len(body)) ‖ SHA256(SHA256(body)) ‖ 0^32 ‖ 0^64 (signature) ‖ body
  ```

  `content` is the file bytes. Bit *i* of `present` is set when the *i*-th of the seven fields is written in its slot (`0x7f` when all are); a value that does not fit its slot (a non-integer `revision`, say) is left out of the mask, its slot is written empty, and it goes into `extra` as a key of a JSON object (`extra` is the empty string when there is none). The seller gossips this same frame signed, which sets only the author and signature. A buyer rebuilds the envelope from the decoded fields (for a conforming seller's frame that is the received bytes with author and signature zeroed) and MUST NOT hash a signed frame. The preimage is public to anyone with the document, so this path proves delivery of a known item, not secrecy.
- **Per-blob (unsealed, multi-blob).** `payment_hash = SHA256("Fabric/DocumentBlob" ‖ document_id ‖ 0x00 ‖ decimal(blob_index) ‖ 0x00 ‖ hex(chunk_id))`, with `document_id` and the strings in UTF-8. Note this is a prefix-tagged SHA256, not a BIP-340 tagged hash.

A buyer selects the path from the offer: a sealed listing (`exchange: 1`) is bought through a negotiated exchange; an unsealed item uses per-blob commitments when it lists blobs with hashes, else the envelope. The scheme `aes-256-gcm-convergent` is retired and MUST be refused.

### Chunking

- **Chunk size.** 32,768 bytes (32 KiB) for unsealed and sealed chunks; a sealed chunk's plaintext is 32,752 bytes (the chunk minus the 16-byte GCM tag). `file_send` carries the chunk as raw bytes in a field body, so the chunk, its fields and the deepest inclusion proof fit one 65,519-byte AMP frame. The chunk size is fixed per document; only the last chunk may be shorter. An empty file is one empty chunk.
- **Limits.** A document is at most 2^32 − 1 bytes, the maximum file size of both FAT16 and FAT32 (each stores file size as an unsigned 32-bit count). At the sealed plaintext chunk that is `MAX_DOCUMENT_BLOBS` chunks (131,137 at 32,752 bytes). Receivers SHOULD bound incomplete transfers (Fabric: 64 at once, 8 per origin, a pending budget large enough for one such file, expired after 10 minutes).
- **`file_send` fields.** `documentId`, `name`, `body` (chunk bytes; base64 in the JSON view), `blobIndex` (0-based), `blobTotal`, `blobHashHex` (chunk id), `merkleRootHex` (document id); sealed chunks add `iv`, `scheme`, `paymentHashHex`, and `proof` (the inclusion proof, a hex list). Receivers MUST check `SHA256(body) = blobHashHex` and the proof against `merkleRootHex` before storing a chunk.
- **Resume.** Each chunk is independently addressed, verified, and (when priced) paid. A buyer resumes by sending `document_request` again for the indices it lacks; a seller MUST serve any listed index on its own. No session state is required.

### Document tree

Every document, sealed or not, has one tree, domain-separated and bound to its chunk count:

```
leaf_i = SHA256(0x00 ‖ chunk_id_i ‖ payment_hash_i ‖ iv_i)     // 32 + 32 + 12 bytes
node   = SHA256(0x01 ‖ left ‖ right)
// an odd last node is promoted unchanged to the next layer
root   = SHA256(0x02 ‖ uint32_be(n) ‖ top)                    // n = chunk count, 1..MAX_DOCUMENT_BLOBS
```

For an unsealed chunk, `payment_hash_i` is 32 zero bytes and `iv_i` 12 zero bytes. When one key seals the whole document, every leaf carries that key's `payment_hash`.

Binding `payment_hash_i` and `iv_i` into each leaf means a seller cannot swap the key commitment for one chunk without changing the document id. The distinct prefixes keep a leaf from being read as a node, and the count in the root keeps a chunk list from sharing a root with a padded copy of itself (the CVE-2012-2459 ambiguity of Bitcoin's transaction tree), so repeated chunks are allowed anywhere. The inclusion proof is the list of sibling hashes from leaf to top, skipping levels where the node was promoted; positions follow from `blobIndex` and `blobTotal`. Receivers MUST reject a chunk whose proof does not open to `merkleRootHex`, and an offer whose listed leaves (all of them, or each with its proof) do not.

### P2TR HTLC template

One output, script-path only, BIP-341:

- **Internal key:** the NUMS point `50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0` (no key-path spend).
- **Claim leaf (seller):** `OP_SIZE 32 OP_EQUALVERIFY OP_SHA256 <payment_hash> OP_EQUALVERIFY <claim_x> OP_CHECKSIG` (the size check stops a preimage of another length from claiming)
  Witness: `<sig> <K> <claim_script> <control_block>`.
- **Refund leaf (buyer):** `<lock> OP_CHECKLOCKTIMEVERIFY OP_DROP <refund_x> OP_CHECKSIG`
  Witness: `<sig> <refund_script> <control_block>`; the spending transaction's `nLockTime ≥ lock` and a non-final `nSequence` (Fabric uses `0xfffffffe`).
- **Tree:** two leaves at depth 1, in the order `[claim, refund]`, leaf version `0xc0`; each control block is `0xc0|parity ‖ internal_key ‖ sibling_leaf_hash`.
- `lock` MUST be a block height (`< 500000000`). Claim and refund outputs MUST be at least 546 sats.

The buyer builds the script from its own refund key and the advertised `payment_hash` and claim key, and MUST refuse to fund a seller-advertised address that does not match.

**Timelines.** The seller claims only after the funding transaction has the confirmations it requires (`c`). The seller SHOULD refuse to claim when fewer than `d` blocks remain before `lock`, so its claim cannot race the refund. The buyer chooses `lock ≥ funding_height + c + d + margin`. Recommended: `c = 1` and `d = 6` (the values Fabric's swap type already uses), more confirmations on mainnet for large amounts, and `lock` about 144 blocks (one day) past funding. The document path enforces these: `c = 1`, `d = 6`, and one extra block on the buyer's lock (`Htlc.claimRefusal`, `Htlc.minimumLockBlocks`). `inventoryHtlcLocktimeHeight` is still the absolute lock the node publishes. A buyer that sees the claim extracts `K` from the witness, even if the seller never sends a key reveal. After `lock`, an unclaimed output is refunded.

### Pay after verify (informative)

A seller MAY extend **credit** on an exchange (`credit` rail): it reveals `S` before payment, the buyer checks that every chunk opens, and only then pays over a pre-existing two-party payment channel by a plain balance transfer naming the exchange. Chunks that do not open are never paid. The seller bounds its risk with a per-channel credit limit. Small prices are then possible, since no HTLC output (and its dust floor) is created.

## Rationale

- Separating **discovery** (inventory) from **delivery** (`file_send`) allows consent and payment gates without encrypting a whole DHT.
- Sealing makes payment buy the **key**, not the bytes, and the HTLC claim is the delivery receipt.
- Negotiating each sale privately, under a fresh secret, keeps every published value independent of the content, so listings reveal nothing a guess could be checked against.
- Consent-by-default matches operator-run nodes; auto-fulfill remains available for unattended mirrors.
- **No version fields.** Every identifier names a construction, not a revision: the hash tags, the scheme strings, and the tree prefixes. A node never has to trust a peer's claim about which rules apply, so there is nothing to downgrade. A different construction gets a different name, and nodes that don't know it refuse it.

## Backward compatibility

This proposal adds no consensus or relay rules; it uses only standard P2TR outputs and existing opcodes. Free file drops are auto-fulfill with `rate_sats = 0`.

## Multi-peer blobs and ranking (informative)

A buyer assembles an **offer book** from many inventory responses for the same document id and ranks sellers by price, latency, and peer score. It buys the chunks it still needs from the best seller through exchanges of at most 128 chunks, and moves to the next seller when one refuses or fails.

## Private paid relay (informative)

A `document_request` may carry a budget `maxSats`. A relay forwarding it re-signs it under its own key with a lower `maxSats` and remembers the return route, so the seller sees only the last relay, not the buyer. Each relay keeps `maxSats_in − maxSats_out` as its fee. This is the one case where a relay rewrites a body.

## Reference implementation

- Sealing: `@fabric/core` `types/document.js`. Negotiated exchange: `types/documentExchange.js` (Peer transport: `Peer#openDocumentExchange`; buyer agent: `services/market.js`).
- Chunking, document tree, inclusion proofs: `Document` statics in `types/document.js`; buyer reassembly: `types/documentBlobTransferBook.js`.
- Commitment selection: `functions/documentPaymentHash.js`; envelope: `functions/publishedDocumentEnvelope.js`.
- HTLC: `types/htlc.js`. Offer book and private relay: `types/documentBook.js`, `types/peer.js`.
- Interactive CLI: `/import`, `/publish`, `/inventory`, `/offers`, `/buy`, `/confirm`, `/refund`, `/request`, `/pending`, `/approve`, `/relayfees` (`functions/cliDocumentExchange.js`).
- Status tracker: [`docs/L1_DOCUMENT_EXCHANGE.md`](L1_DOCUMENT_EXCHANGE.md).

## Next steps (for Bitcoin ML / BIP process)

Done in this draft: commitment frozen as `SHA256(K)` with test vectors, chunking and document tree specified, HTLC template normative, sealed delivery implemented.

Type decided: Standards Track (Applications layer).

1. Specify the JSON shapes of `inventory_request`, `inventory_response`, and `document_request` field by field. A Standards Track BIP needs these for a second implementation to interoperate.
2. Decide whether pay-after-verify and private relay stay here (as informative sections) or move to a follow-up BIP.
3. Enforce the claim-safety window `d` and a minimum lock in the document HTLC path, as `types/swap.js` already does. Done: the seller claims only after 1 confirmation and only while at least 6 blocks remain before the refund lock, and the buyer lock leaves that room plus one block.
4. Implement explicit resume in the CLI (`/request <id> --missing`); the protocol already supports it.
5. Assign BIP number; post to bitcoin-dev with subject `BIP proposal: content-addressed file exchange`.

## Appendix A: Test vectors

Full vectors: [`tests/vectors/bip-fabric-file-exchange.json`](../tests/vectors/bip-fabric-file-exchange.json), checked by `tests/functions.bip39.js` (the file exchange suite) both against the library and against the formulas above recomputed from SHA-256 alone. Selected values:

**Chunk seal** (AES-256-GCM under a fixed key and IV), `chunk[0..3]`. Empty plaintext:

```
K            3c409b5692fa7546cb8f13e580912df474fe63835c06c778a458c2b2fb90b77b
iv           a940fe790f44840d8c1174f4
payment_hash 7b8f8bb388b7b38af13899f3337225b4468da2ceac664f5f907b5cfbdd0cf616
ciphertext   3ec52709bd59c2e5b4181c77a423b537
chunk_id     79f6d2dc872308e323139de1f66b6eb7be7a4166bace63c1cb582ef6322209c1
```

**Document tree:** `tree[0..3]` cover 1, 2, 3, and 5 chunks (an odd node promoted at two levels). Roots:

```
n=1  5ce271dd9a79fdc2e93e52f9a0ce7cc5d954ec7d9ff5e3c275aac887c4fea8ad
n=2  5625e819336a37eedd6b8440e08e57c330bd52553c9ace1668d2562c30973cee
n=3  af180242fbf323ba9e0828ced2451f62bab4af37eee8bdbfe8c0420aa43ed050
n=5  51ff8d317deb2479c56edd101784f938091d770b34974df1229665d0438facff
```

**Envelope,** `"hello fabric"` as `hello.txt` (`text/plain`, revision 1, size 12, `id` and `sha256` both the plaintext SHA256); full bytes in `envelope[0]`:

```
body length  199 (0xc7), present 0x7f, extra ""
body hash    e26a3c0ac07dd7d3b171ad22e271219063a20a211f7ff02287959d13d284b3de
preimage     b3a0adde645c19cfb0e6541c09d3f3ecef25145d9d3dc0b7416275df44839805
payment_hash 6668ca759f1d744969c3e154305c86c7f23140c32a38ca4611e8b35a854ff451
```

**HTLC (regtest),** claim key `1·G`, refund key `2·G`, `payment_hash = SHA256(K)` for `"hello fabric"`, `lock = 500`:

```
claim_script  82012088a82091bf81807fca93a4b24343d777bd4526d3dab6b0555e174220f8c610
              d87c47ee882079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8
              1798ac
refund_script 02f401b17520c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac
merkle_root   3d1281e82fbd17ad94c1cd060bba51b891d89e7f882cc4ba574dc6a553da8561
output        5120af627f8b97bdf7cf592ee57adb4c4f0d9dd1a3a8d737e14ff1ee5884f53c3e2c
address       bcrt1p4a38lzuhhhmu7kfwu4adknz0pkwargag6um7znl3aevgfafu8ckquv5uaa
```

## Copyright

This document is dual-licensed under the BSD 2-clause license and the MIT license.
