'use strict';

const assert = require('assert');
const Actor = require('../types/actor');

describe('contract clock', function () {
  it('matches a Machine step to the channel state number', function () {
    assert.doesNotThrow(() => Actor.assertContractClock({ machineClock: 1, channelNumber: 1 }));
    assert.throws(
      () => Actor.assertContractClock({ machineClock: 1, channelNumber: 0 }),
      /does not match channel state 0/
    );
  });

  it('treats a Bitcoin restriction as a block height', function () {
    assert.strictEqual(Actor.assertBitcoinHeightLock(4000), 4000);
    assert.throws(() => Actor.assertBitcoinHeightLock(0), /block height/);
    assert.throws(() => Actor.assertBitcoinHeightLock(500000000), /block height/);
  });
});
