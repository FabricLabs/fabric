'use strict';

const {
  MAX_TX_PER_BLOCK
} = require('../constants');

const Chain = require('../types/chain');
const Block = require('../types/block');
const assert = require('assert');

describe('@fabric/core/types/chain', function () {
  describe('Chain', function () {
    it('is available from @fabric/core', function () {
      assert.equal(Chain instanceof Function, true);
    });

    it('can cleanly start and stop a chain', async function () {
      const chain = new Chain();

      await chain.start();
      await chain.stop();

      assert.ok(chain);
    });

    it('can append an arbitrary message', async function () {
      const chain = new Chain();

      await chain.start();
      await chain.append({ debug: true, input: 'Hello, world.' });
      await chain.stop();

      assert.ok(chain);
    });

    it('can append a known block', async function () {
      const chain = new Chain();
      const block = new Block({ debug: true, input: 'Hello, world.' });

      assert.strictEqual(block.id, '915b0d50a7bda25ccee15aa2bd6c51a1e7bba3d3ffa599897127c01a72e58104');

      await chain.start();
      await chain.append(block);
      await chain.stop();

      assert.ok(chain);
    });

    it('exposes tip as the consensus id of the latest appended block', async function () {
      const chain = new Chain();
      const block = new Block({ debug: true, input: 'Hello, world.' });

      await chain.start();
      await chain.append(block);
      assert.strictEqual(chain.tip, block.id);
      assert.strictEqual(chain.consensus, block.id);
      assert.strictEqual(chain.blocks[chain.blocks.length - 1], block.id);
      await chain.stop();
    });

    it('advances tip and ledger entries as blocks are mined', async function () {
      const chain = new Chain();
      const first = new Block({ debug: true, input: 'Hello, world.' });
      await chain.start();
      await chain.append(first);
      assert.strictEqual(chain.tip, first.id);
      const second = await chain.generateBlock();
      assert.strictEqual(chain.tip, second.id);
      assert.strictEqual(chain.blocks.length, 2);
      assert.ok(chain.blocks.includes(first.id));
      assert.ok(chain.blocks.includes(second.id));
      await chain.stop();
    });

    it('can mine a second block', async function () {
      const chain = new Chain();
      const block = new Block({ debug: true, input: 'Hello, world.' });

      assert.strictEqual(block.id, '915b0d50a7bda25ccee15aa2bd6c51a1e7bba3d3ffa599897127c01a72e58104');

      await chain.start();
      await chain.append(block);
      const second = await chain.generateBlock();
      assert.strictEqual(second.id, '0f9e784f61b4f71ac6ae8f0a50073951e5ae93e4228eef121c5c674b2bf5a2a8');
      await chain.stop();

      assert.ok(chain);
    });

    it('proposeTransaction ignores duplicate ids (single mempool entry)', async function () {
      const chain = new Chain();
      const block = new Block({ debug: true, input: 'Hello, world.' });

      await chain.start();
      await chain.append(block);

      const payload = { type: 'Transaction', input: 'duplicate-proposal' };
      const tx1 = chain.proposeTransaction(payload);
      const tx2 = chain.proposeTransaction(payload);

      assert.strictEqual(tx1.id, tx2.id);
      assert.strictEqual(tx1, tx2, 'duplicate proposal should return the same Transaction instance');
      assert.strictEqual(chain.mempool.filter((id) => id === tx1.id).length, 1);
      await chain.stop();
    });

    it('can mine a second block with transactions', async function () {
      const chain = new Chain();
      const block = new Block({
        debug: true,
        transactions: {
          'dcfe2ae42b3dd7538f1bada55374beff198e446537b8d001bb0a0bc68cf0d2b9': {
            type: 'Transaction',
            input: 'Hello, world.'
          }
        }
      });

      assert.strictEqual(block.id, 'fe83ca7e172b82201f255a3ff34bf73b6721a95078685fe1d184bf4a6c7a20fb');

      await chain.start();
      await chain.append(block);

      const tx = await chain.proposeTransaction({
        type: 'Transaction',
        input: 'Hello, world.'
      });

      const second = await chain.generateBlock();
      assert.strictEqual(second.id, '0df315e21035f10935116619aa5b1233195aa0f627dcbd7e81f895936d8e0141');
      await chain.stop();

      assert.ok(chain);
    });

    it('fails gracefully if too many transactions', async function () {
      const chain = new Chain();
      const block = new Block({ debug: true, input: 'Hello, world.' });

      assert.strictEqual(block.id, '915b0d50a7bda25ccee15aa2bd6c51a1e7bba3d3ffa599897127c01a72e58104');

      await chain.start();
      await chain.append(block);

      // generate n transactions, where n = 1 + MAX_TX_PER_BLOCK
      for (let i = 0; i < MAX_TX_PER_BLOCK + 1; i++) {
        chain.proposeTransaction({
          index: i,
          input: 'Hello, world.',
        });
      }

      assert.equal(chain.mempool.length, MAX_TX_PER_BLOCK + 1);

      const second = await chain.generateBlock();

      assert.equal(chain.mempool.length, 1);
      // assert.strictEqual(second.id, '0fd4ecf2186fea71fedf7d839f2e6df511661ada426a86f654ab45636e0eabed');
      await chain.stop();

      assert.strictEqual(chain.length, 2);
      assert.strictEqual(chain.mempool.length, 1);

      assert.ok(chain);
    });

    it('generates a merkle tree with proofs for appended blocks', async function () {
      const chain = new Chain();

      await chain.start();
      await chain.append({ debug: true, input: 'Hello, world.' });
      await chain.append({ debug: true, input: 'Why trust?  Verify.' });
      await chain.stop();

      const sample = chain.blocks.map((id) => Buffer.from(id, 'hex'));
      const tree = chain._tree;
      const root = tree.getRoot();

      const proofs = {
        genesis: tree.getProof(sample[0], 0),
        'blocks/1': tree.getProof(sample[1], 1)
      };

      assert.ok(chain);
      assert.equal(sample.length, 2);
      assert.ok(Buffer.isBuffer(root));
      assert.ok(root.length > 0);
      assert.ok(Array.isArray(proofs.genesis));
      assert.ok(Array.isArray(proofs['blocks/1']));
      assert.ok(proofs.genesis.length > 0);
      assert.ok(proofs['blocks/1'].length > 0);
    });

    describe('isSubsidyComplete', function () {
      // Bitcoin GetBlockSubsidy: 50 BTC >>= halvings, zero once halvings >= 33.
      const PUBLIC_END = 33 * 210000;
      const REGTEST_END = 33 * 150;

      it('is false at height 0 and still false in the last satoshi era', function () {
        const networks = ['mainnet', 'main', 'bitcoin', 'testnet', 'test', 'testnet4', 'testnet5', 'signet'];
        for (const network of networks) {
          const chain = new Chain({ network });
          assert.strictEqual(chain.isSubsidyComplete(0), false, network);
          assert.strictEqual(chain.isSubsidyComplete(32 * 210000), false, network);
          assert.strictEqual(chain.isSubsidyComplete(PUBLIC_END - 1), false, network);
          assert.strictEqual(chain.isSubsidyComplete(PUBLIC_END), true, network);
        }
      });

      it('ends at height 4950 on regtest and playnet', function () {
        for (const network of ['regtest', 'playnet']) {
          const chain = new Chain({ network });
          assert.strictEqual(chain.isSubsidyComplete(0), false, network);
          assert.strictEqual(chain.isSubsidyComplete(32 * 150), false, network);
          assert.strictEqual(chain.isSubsidyComplete(REGTEST_END - 1), false, network);
          assert.strictEqual(chain.isSubsidyComplete(REGTEST_END), true, network);
          assert.strictEqual(chain.isSubsidyComplete(64 * 150), true, network);
        }
      });

      it('keeps mainnet issuance open at the regtest end height', function () {
        const main = new Chain({ network: 'mainnet' });
        const regtest = new Chain({ network: 'regtest' });
        assert.strictEqual(main.isSubsidyComplete(REGTEST_END), false);
        assert.strictEqual(regtest.isSubsidyComplete(REGTEST_END), true);
        assert.strictEqual(main.subsidy, 50);
      });

      it('uses the chain height when none is passed', function () {
        const chain = new Chain({ network: 'regtest' });
        assert.strictEqual(chain.height, 0);
        assert.strictEqual(chain.isSubsidyComplete(), false);
        for (let i = 0; i < REGTEST_END; i++) chain._state.ledger.push(String(i));
        assert.strictEqual(chain.height, REGTEST_END);
        assert.strictEqual(chain.isSubsidyComplete(), true);
      });

      it('defaults an unset network to mainnet', function () {
        const chain = new Chain();
        assert.strictEqual(chain.settings.network, 'mainnet');
        assert.strictEqual(chain.isSubsidyComplete(REGTEST_END), false);
        assert.strictEqual(chain.isSubsidyComplete(PUBLIC_END), true);
      });

      it('keeps the network across JSON', function () {
        const chain = new Chain({ network: 'regtest' });
        const restored = Chain.fromJSON(chain.toJSON());
        assert.strictEqual(restored.settings.network, 'regtest');
        assert.strictEqual(restored.isSubsidyComplete(REGTEST_END), true);
        assert.strictEqual(Chain.create({ network: 'signet' }).isSubsidyComplete(PUBLIC_END), true);
      });

      it('rejects an unknown network or a bad height', function () {
        const chain = new Chain({ network: 'litecoin' });
        assert.throws(() => chain.isSubsidyComplete(0), /Unsupported network: litecoin/);
        const regtest = new Chain({ network: 'Regtest' });
        assert.throws(() => regtest.isSubsidyComplete(-1), /non-negative integer/);
        assert.throws(() => regtest.isSubsidyComplete(1.5), /non-negative integer/);
        assert.strictEqual(regtest.isSubsidyComplete(REGTEST_END), true);
      });
    });

    it('stores Fabric transitions as blocks and encodes them as Bitcoin or JSON', function () {
      const bitcoin = require('bitcoinjs-lib');
      const chain = new Chain({ network: 'regtest' });
      assert.deepStrictEqual(chain.document(), { version: 1, clock: 0, content: {} });
      assert.deepStrictEqual(chain.toBitcoin(), []);

      const applied = chain.apply([{ op: 'add', path: '/hello', value: 'world' }]);
      assert.strictEqual(applied.ok, true);
      assert.strictEqual(chain.height, 1);
      assert.deepStrictEqual(chain.document(), {
        version: 1,
        clock: 1,
        content: { hello: 'world' }
      });
      assert.deepStrictEqual(applied.state, chain.document());
      assert.deepStrictEqual(chain.toJSON().document, chain.document());
      assert.strictEqual(chain.encode('json').document.clock, 1);

      const hex = chain.toBitcoin();
      assert.strictEqual(hex.length, 1);
      const block = bitcoin.Block.fromHex(hex[0]);
      assert.ok(block.transactions.length >= 1);
      assert.strictEqual(block.transactions[0].toHex().length > 0, true);
      assert.strictEqual(chain.encode('bitcoin')[0], hex[0]);

      const tx = new (require('../types/transaction'))({ type: 'Payment', raw: block.transactions[0].toHex() });
      assert.strictEqual(tx.toBitcoin().getId(), block.transactions[0].getId());
    });

    it('gives a Channel and a Contract their own chain', function () {
      const Channel = require('../types/channel');
      const Contract = require('../types/contract');
      const channel = new Channel({});
      const contract = new Contract({});
      assert.ok(channel.chain instanceof Chain);
      assert.ok(contract.chain instanceof Chain);
      channel.chain.apply([{ op: 'add', path: '/paid', value: 1 }]);
      assert.strictEqual(channel.chain.document().content.paid, 1);
      assert.strictEqual(channel.chain.toBitcoin().length, 1);
      assert.notStrictEqual(channel.chain, contract.chain);
    });

    it('designates bitcoin work on every pow chain', function () {
      const pow = new Chain({ consensus: 'pow', network: 'mainnet' });
      const federation = Chain.create({ consensus: 'federation' });
      const gossip = Chain.create({ consensus: 'gossip' });
      assert.strictEqual(pow.work, 'bitcoin');
      assert.strictEqual(pow.toJSON().work, 'bitcoin');
      assert.strictEqual(federation.work, null);
      assert.strictEqual(gossip.work, null);
      assert.strictEqual(federation.toJSON().work, null);
      assert.throws(() => new Chain({ work: 'sha1' }), /bitcoin work function/);
      assert.strictEqual(Chain.compareWork(pow, federation), 0);
    });

    it('checks bitcoin header work and adds chainwork', async function () {
      assert.strictEqual(Block.targetFromBits(0x1d00ffff), 0xffffn << 208n);
      const header = Buffer.alloc(80);
      header.writeInt32LE(1, 0);
      Buffer.from('4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b', 'hex').reverse().copy(header, 36);
      header.writeUInt32LE(1231006505, 68);
      header.writeUInt32LE(0x1d00ffff, 72);
      header.writeUInt32LE(2083236893, 76);
      const hex = header.toString('hex');
      const parsed = Block.parseHeader(hex);
      assert.strictEqual(parsed.blockHash, '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f');
      assert.strictEqual(Block.headerMeetsTarget(hex), true);
      const bad = Buffer.from(header);
      bad.writeUInt32LE(0, 76);
      assert.strictEqual(Block.headerMeetsTarget(bad.toString('hex')), false);

      const chain = new Chain({ network: 'mainnet' });
      const block = new Block({
        id: parsed.blockHash,
        parent: null,
        height: 0,
        merkleRoot: parsed.merkleRootHex,
        bits: parsed.bits,
        nonce: parsed.nonce,
        timestamp: parsed.time,
        version: parsed.version,
        headerHex: hex,
        data: {}
      });
      await chain.append(block);
      const proof = Block.blockProof(0x1d00ffff);
      assert.strictEqual(chain.chainwork, proof.toString(10));
      assert.strictEqual(chain.toJSON().chainwork, proof.toString(10));
      assert.strictEqual(Chain.compareWork(chain, new Chain()), 1);
      assert.strictEqual(chain.subsidyAt(0), 5000000000n);

      const rejected = new Block({
        id: '11'.repeat(32),
        headerHex: bad.toString('hex'),
        bits: 0x1d00ffff,
        data: {}
      });
      const empty = new Chain({ network: 'mainnet' });
      await assert.rejects(() => empty.append(rejected), /proof of work not met/);
      const pasted = new Block({
        id: '22'.repeat(32),
        parent: null,
        height: 1,
        merkleRoot: parsed.merkleRootHex,
        bits: parsed.bits,
        nonce: parsed.nonce,
        timestamp: parsed.time,
        version: parsed.version,
        headerHex: hex,
        data: { note: 'not the genesis payload' }
      });
      const noted = new Chain({ network: 'mainnet' });
      await assert.rejects(() => noted.append(pasted), /does not commit to this block/);
      const injected = new Block({
        id: parsed.blockHash,
        parent: null,
        merkleRoot: parsed.merkleRootHex,
        bits: parsed.bits,
        nonce: parsed.nonce,
        timestamp: parsed.time,
        version: parsed.version,
        headerHex: hex,
        data: ['injected']
      });
      const clean = new Chain({ network: 'mainnet' });
      await assert.rejects(() => clean.append(injected), /does not commit to this block/);
      assert.strictEqual(clean.chainwork, '0');
      assert.strictEqual(clean.blocks.length, 0);
      await assert.rejects(() => chain.append(block), /header already counted/);
      assert.strictEqual(chain.blocks.length, 1);
      const side = new Chain({ bits: 0x207fffff });
      const mined = await side.generateBlock();
      await assert.rejects(() => chain.append(mined), /does not extend the tip/);
      assert.strictEqual(chain.chainwork, proof.toString(10));
      assert.strictEqual(chain.tip, parsed.blockHash);
      const easy = new Chain({ bits: 0x1d00ffff });
      const loose = new Block({
        id: parsed.blockHash,
        parent: null,
        merkleRoot: parsed.merkleRootHex,
        bits: 0x207fffff,
        nonce: parsed.nonce,
        timestamp: parsed.time,
        version: parsed.version,
        headerHex: hex,
        data: {}
      });
      await assert.rejects(() => easy.append(loose), /proof of work not met|does not commit/);
      assert.strictEqual(chain.chainwork, proof.toString(10));
      const squat = {
        id: parsed.blockHash,
        data: { patches: [{ op: 'add', path: '/paid', value: 1 }] }
      };
      await assert.rejects(() => chain.append(squat), /does not commit to this block|header already counted/);
      assert.strictEqual(chain.document().content.paid, undefined);
      const early = new Chain({ network: 'mainnet' });
      await assert.rejects(() => early.append(squat), /does not commit to this block/);
      await early.append({ tip: parsed.blockHash, hash: parsed.blockHash, height: 1, tx: [] });
      await early.append(block);
      assert.strictEqual(early.tip, parsed.blockHash);
      assert.strictEqual(early.chainwork, proof.toString(10));
      assert.strictEqual(early.document().content.paid, undefined);
      // Constructor coerces non-objects to {}, so plant them after build to
      // cover `_boundProofOfWork`'s non-object branch.
      for (const data of ['payload', 7, true]) {
        const typed = new Block({
          id: parsed.blockHash,
          parent: null,
          merkleRoot: parsed.merkleRootHex,
          bits: parsed.bits,
          nonce: parsed.nonce,
          timestamp: parsed.time,
          version: parsed.version,
          headerHex: hex,
          data: {}
        });
        typed._state.data = data;
        assert.strictEqual(typed.validate({
          consensus: 'pow',
          bits: parsed.bits,
          headerHex: hex
        }).ok, false);
        const fresh = new Chain({ network: 'mainnet' });
        await assert.rejects(() => fresh.append(typed), /does not commit to this block/);
        assert.strictEqual(fresh.chainwork, '0');
      }
    });

    it('replays recorded playnet and apply() blocks whose id is their own content id', async function () {
      const source = new Chain({});
      const played = await source.generateBlock();
      const applied = source.apply([{ op: 'add', path: '/replayed', value: 1 }]).block;
      const replay = new Chain({});
      await replay.append(Block.fromRecord(played.toRecord()));
      await replay.append(JSON.parse(JSON.stringify(applied.toRecord())));
      assert.strictEqual(replay.blocks.length, 2);
      assert.strictEqual(replay.tip, applied.id);
      const forged = Object.assign(applied.toRecord(), { id: 'ab'.repeat(32) });
      await assert.rejects(() => new Chain({}).append(forged), /does not commit to this block/);
    });

    it('refuses a recorded block whose payload changed under its original id', async function () {
      const source = new Chain({});
      const played = await source.generateBlock();
      const applied = source.apply([{ op: 'add', path: '/paid', value: false }]).block;
      // A playnet id covers only { parent, transactions }: added patches are not vouched for.
      const padded = played.toRecord();
      padded.data = { patches: [{ op: 'add', path: '/paid', value: true }] };
      await assert.rejects(() => new Chain({}).append(padded), /does not commit to this block/);
      // An apply() record whose patches changed no longer matches its digest.
      const edited = JSON.parse(JSON.stringify(applied.toRecord()));
      edited.data.patches[0].value = true;
      await assert.rejects(() => new Chain({}).append(edited), /does not commit to this block/);
      // Unchanged records still replay, and the folded state is the original.
      const replay = new Chain({});
      await replay.append(played.toRecord());
      await replay.append(applied.toRecord());
      assert.strictEqual(replay.document().content.paid, false);
    });

    it('mines after apply() or a playnet block on a fresh chain', async function () {
      const afterApply = new Chain({ bits: 0x207fffff });
      afterApply.apply([{ op: 'add', path: '/x', value: 1 }]);
      const first = await afterApply.generateBlock();
      const second = await afterApply.generateBlock();
      assert.strictEqual(first.parent, null);
      assert.strictEqual(second.parent, first.id);
      assert.strictEqual(afterApply.tip, second.id);

      const afterPlaynet = new Chain({});
      const played = await afterPlaynet.generateBlock();
      afterPlaynet.settings.bits = 0x207fffff;
      const mined = await afterPlaynet.generateBlock();
      assert.strictEqual(mined.parent, played.id);
      assert.strictEqual(afterPlaynet.tip, mined.id);
    });

    it('builds non-header blocks on the ledger tip after a proven header', async function () {
      const chain = new Chain({ bits: 0x207fffff });
      const header = await chain.generateBlock();
      chain.settings.bits = null;
      const [a, b] = await chain.generateBlocks(2);
      assert.strictEqual(a.parent, header.id);
      assert.strictEqual(b.parent, a.id);
      assert.strictEqual(chain.tip, header.id);
    });

    it('mines a compact target with the bitcoin header check', async function () {
      const chain = new Chain({ bits: 0x207fffff });
      const block = await chain.generateBlock();
      assert.strictEqual(Block.headerMeetsTarget(block._state.headerHex), true);
      assert.ok(BigInt(chain.chainwork) > 0n);
    });
  });
});
