'use strict';

const Fabric = require('../');
const Transaction = require('../types/transaction');
const assert = require('assert');

describe('@fabric/core/types/transaction', function () {
  describe('Transaction', function () {
    it('is available as a direct type module', function () {
      assert.equal(Transaction instanceof Function, true);
      assert.equal(Fabric.Transaction instanceof Function, false);
    });
  });
});

describe('@fabric/core/types/transaction run commitments', function () {
  const Transaction = require('../types/transaction');
  const txid = (stack) => Transaction.fromRun({ ok: true, accepts: true, programHash: 'aa'.repeat(32), stack, tip: stack[stack.length - 1] }).txid;

  it('keeps bigints apart from numbers and from each other', function () {
    assert.notStrictEqual(txid([9007199254740992n]), txid([9007199254740993n]));
    assert.notStrictEqual(txid([1n]), txid([1]));
    assert.strictEqual(txid([1n]), txid([1n]));
    assert.notStrictEqual(txid([-5n]), txid([5n]));
  });

  it('keeps strings with unpaired surrogates apart, and well-formed strings as before', function () {
    assert.notStrictEqual(txid(['\ud800']), txid(['\ufffd']));
    assert.notStrictEqual(txid([{ ['\udc00']: 1 }]), txid([{ ['\ufffd']: 1 }]), 'object keys too');
    assert.notStrictEqual(txid(['\ud800\udc00'.slice(0, 1)]), txid(['\ud800\udc00']));
    // A valid surrogate pair and plain text keep their UTF-8 encoding.
    const encoded = (value) => Transaction.fromRun({ programHash: 'aa'.repeat(32), stack: [value] }).settings.vm.stack[0];
    assert.strictEqual(encoded('\ud83d\ude00'), '04' + '00000004' + Buffer.from('\ud83d\ude00', 'utf8').toString('hex'));
    assert.strictEqual(encoded('hi'), '04' + '00000002' + Buffer.from('hi').toString('hex'));
    assert.strictEqual(encoded('\ud800'), '09' + '00000002' + 'd800', 'UTF-16 code units');
    assert.strictEqual(encoded(12345678901234567890n), '08' + '00000014' + Buffer.from('12345678901234567890').toString('hex'));
  });
});
