# Sidechain
A sidechain is a [`Chain`](../types/chain.js) of [`Block`](../types/block.js)s.
The same methods serve a Bitcoin chain and a Fabric chain. Fabric adds
transitions on those blocks. It does not replace the chain with a JSON document.

Bitcoin transactions and blocks are the standard encoding (`toBitcoin()`).
JSON is another output: `document()` folds RFC6902 patches carried on the
blocks into `{ version, clock, content }`. `Chain.sidechain` is that encoding.

```js
const Chain = require('@fabric/core/types/chain');
const chain = new Chain({ network: 'regtest' });
chain.apply([{ op: 'add', path: '/hello', value: 'world' }]);
chain.toBitcoin();   // standard encoding
chain.document();    // JSON encoding
```

Every [`Channel`](../types/channel.js) and [`Contract`](../types/contract.js)
has its own `chain`, mapping to those blocks and transactions.

See [DISTRIBUTED_EXECUTION.md](./DISTRIBUTED_EXECUTION.md).

## OP_RETURN hallmarks (short format)

**[`types/hallmark.js`](../types/hallmark.js)** encodes a **40-byte** on-chain mark (not a 208-byte AMP Message):

| Bytes | Content |
|------:|---------|
| 0–3 | `c0d3f33d` (`MAGIC_BYTES`) |
| 4–7 | last 4 bytes of tip Bitcoin block hash |
| 8–39 | SHA-256 of canonical `{ tipBlockHash, contractId, state: { sidechain, contracts } }` |

Hallmarks are **on-chain only** (Hub opt-in publish/scan). They are not Fabric P2P broadcast frames.

