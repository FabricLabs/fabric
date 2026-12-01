'use strict';

const Block = require('../types/block');
const assert = require('assert');

describe('@fabric/core/types/block', function () {
  describe('Block', function () {
    it('is available from @fabric/core', function () {
      assert.strictEqual(Block instanceof Function, true);
    });

    it('can smoothly create a new block', function () {
      const block = new Block();
      assert.strictEqual(block.id, 'a5b08f19adfd2918e354af8c11e1b4efd963b5f5a525900d63a01cd2fd28176f');
    });

    it('can smoothly create a known block', function () {
      const block = new Block({ debug: true, input: 'Hello, world.' });
      assert.strictEqual(block.id, '915b0d50a7bda25ccee15aa2bd6c51a1e7bba3d3ffa599897127c01a72e58104');
    });

    it('can be constructed from a list of transactions', function () {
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
    });

    it('generates the correct merkle tree', function () {
      const block = new Block({ debug: true, input: 'Hello, world.' });
      assert.strictEqual(block.id, '915b0d50a7bda25ccee15aa2bd6c51a1e7bba3d3ffa599897127c01a72e58104');
      assert.ok(block.tree);
      assert.ok(block.tree.root);
      assert.strictEqual(block.tree.root.toString('hex'), '');
    });

    it('can sign a known block when key is configured', function () {
      const block = new Block({ debug: true, input: 'Hello, world.' });
      block.key = { _sign: () => Buffer.from('abcd', 'hex') };
      const signature = block.sign();
      assert.ok(Buffer.isBuffer(signature));
      assert.ok(signature.length > 0);
    });

    it('can smoothly create a new block from data', function () {
      const first = new Block({
        name: 'fun'
      });
      const second = new Block({
        name: 'fun'
      });
      assert.ok(first.id);
      assert.strictEqual(first.id, second.id);
    });

    it('keeps its id when a message is added beside its transactions', function () {
      const Message = require('../types/message');
      const Key = require('../types/key');
      const block = new Block();
      const before = block.id;
      const msg = Message.fromVector(['P2P_CHAT_MESSAGE', 'beside the transactions']).signWithKey(new Key());
      const added = block.addMessage(msg);
      assert.strictEqual(added.accepted, true);
      assert.strictEqual(block.id, before);
      assert.strictEqual(block.messages.length, 1);
      assert.strictEqual(block.messageRoot, Block.messages.rootOf(block.messageLog.messages));
      assert.strictEqual(block.toMessageCollection().type, 'FabricMessageCollection');
      const saved = Block.fromRecord(block.toRecord());
      assert.strictEqual(saved.id, before);
      assert.strictEqual(saved.messages.length, 1);
      assert.strictEqual(saved.messages[0].hash, block.messages[0].hash);
    });

    it('commits a Fabric Message collection in the block id', function () {
      const Message = require('../types/message');
      const Key = require('../types/key');
      const key = new Key();
      const first = Message.fromVector(['P2P_CHAT_MESSAGE', 'frame-one']).signWithKey(key);
      const second = Message.fromVector(['P2P_CHAT_MESSAGE', 'frame-two']).signWithKey(key);
      const log = Block.messages.createCollection();
      Block.messages.ingest(log, first);
      Block.messages.ingest(log, second);
      const doc = Block.messages.toJSON(log);
      const block = Block.fromMessageCollection(doc);
      const again = new Block(block);
      assert.strictEqual(block.blockType, 'FabricMessageCollection');
      assert.strictEqual(block.messages.length, 2);
      assert.strictEqual(block.data.root, doc.root);
      assert.strictEqual(block.data.merkleRoot, doc.merkleRoot);
      assert.strictEqual(block.id, again.id);
      assert.notStrictEqual(block.id, new Block().id);
      const extra = Message.fromVector(['P2P_CHAT_MESSAGE', 'frame-three']).signWithKey(key);
      const idBefore = block.id;
      block.addMessage(extra);
      assert.notStrictEqual(block.id, idBefore);
      assert.strictEqual(block.messages.length, 3);
      assert.strictEqual(block.data.root, block.messageRoot);
      const saved = Block.fromRecord(block.toRecord());
      assert.strictEqual(saved.id, block.id);
      assert.strictEqual(saved.messages.length, 3);
      assert.strictEqual(saved.toMessageCollection().root, block.toMessageCollection().root);
    });
  });
});
