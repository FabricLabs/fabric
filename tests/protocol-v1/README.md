# Strict Protocol V1 — adversarial Peer tests

Test contract for `@fabric/core` Peer under a **strict** assumption:

> After NOISE handshake, every ciphertext payload is a single raw, length-bounded,
> **well-formed Fabric `Message`** (AMP header + body + BIP-340). Random bytes
> belong in `tests/fuzz/` (crash-only), not here.

## Invariants

For each curated opcode × delivery mode (`direct` | `foreignRelay` | `peel`):

- Valid signature + body hash (unless the case is integrity-fail).
- **foreignRelay / peel:** local-observe for application side-effects — no last-hop
  ban/rebind, no candidate enqueue, no alias bind, no second inner mesh flood.
  Outer `P2P_RELAY` may flood bit-identical once.
- **Integrity fail:** direct hard-punishes TCP peer; peel / foreign-RELAY corrupt
  **inner** must not ban the honest last hop.
- **Forbidden contract ops:** same soft/hard split; ops must not apply.
- **Unknown opcodes** decode as `UNKNOWN_MESSAGE` (not `P2P_BASE_MESSAGE`).
- Memory surfaces stay capped under Sybil / typed storms.

## Files

| File | Role |
|------|------|
| `helpers.js` | `signFrame`, corruptors, `deliver`, snapshots / local-observe |
| `matrix.delivery.js` | Base opcode × delivery × ok/hostile |
| `matrix.extended.js` | CONTRACT_*, DocumentRequest, FILE_SEND, BitcoinBlock |
| `integrity.delivery.js` | Body-hash / bad-sig × delivery |
| `contract-ops.delivery.js` | Forbidden CONTRACT_MESSAGE ops × delivery |
| `phase-b.typed-bodies.js` | `fromFields` + Peer dual parse (JSON \| fields) |
| `unknown-and-base.js` | Unknown opcode + attacker `P2P_BASE_MESSAGE` types |
| `collusion.mesh.js` | Multi-origin budgets, forwarder non-ban, candidate FIFO |
| `noise.typed-storm.js` | Live TCP+NOISE typed opcode storm |

## Run

```bash
npx mocha tests/protocol-v1 --timeout 120000
```

Included in default `npm test` (recursive `tests/`, fuzz ignored separately).

See also [SECURITY.md](../../SECURITY.md), [AUDIT.md](../../AUDIT.md),
[docs/MESSAGE_BODY.md](../../docs/MESSAGE_BODY.md).
