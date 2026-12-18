'use strict';

const assert = require('assert');
const Actor = require('../types/actor');
const Layout = require('../types/layout');

class Layer extends Actor {
  static get properties () {
    return { amount: { type: 'u64' }, owner: { type: 'bytes32' } };
  }
}

class Deeper extends Layer {
  static get properties () {
    return {
      phase: { type: 'enum', values: ['open', 'done'] },
      preimage: { type: 'bytes32', secret: true },
      scratch: { type: 'u32', persist: false }
    };
  }
}

describe('Actor declared properties', function () {
  it('accumulate from the base layer down', function () {
    assert.ok(Deeper.layout instanceof Layout);
    assert.strictEqual(Deeper.layout, Layout.of(Deeper));
    assert.deepStrictEqual([...Deeper.layout.keys()], ['amount', 'owner', 'phase', 'preimage', 'scratch']);
    assert.deepStrictEqual([...Layer.layout.keys()], ['amount', 'owner']);
    const d = new Deeper({ amount: 5n });
    assert.strictEqual(d.property('amount'), 5n);
    assert.strictEqual(d.property('phase'), 'open');
  });

  it('keeps secrets out of ids, views and stored bytes unless sealed', function () {
    const a = new Deeper({ amount: 5n, preimage: Buffer.alloc(32, 9) });
    const b = new Deeper({ amount: 5n, preimage: Buffer.alloc(32, 1) });
    assert.strictEqual(a.id, b.id);
    assert.ok(!('preimage' in a.toObject()));
    assert.ok(!('preimage' in a.state));
    assert.strictEqual(a.toBuffer().length + 32, a.toBuffer({ secrets: true }).length);
    assert.strictEqual(Deeper.from(a.toBuffer({ secrets: true }), { secrets: true }).property('preimage')[0], 9);
    assert.ok(Deeper.from(a.toBuffer()).property('preimage').equals(Buffer.alloc(32)));
  });

  it('ids come from typed bytes and change with persisted properties only', function () {
    const a = new Deeper({ amount: 5n });
    assert.strictEqual(a.id, new Deeper({ amount: 5n, scratch: 7 }).id);
    assert.notStrictEqual(a.id, new Deeper({ amount: 6n }).id);
    assert.ok(/^[0-9a-f]{64}$/.test(a.id));
  });

  it('refuses a layer that retypes, hides or drops a parent property', function () {
    class Retype extends Layer { static get properties () { return { amount: { type: 'u32' } }; } }
    assert.throws(() => new Retype(), /changes the type/);
    class Hide extends Deeper { static get properties () { return { preimage: { type: 'bytes32' } }; } }
    assert.throws(() => new Hide(), /secret property visible/);
    class Drop extends Deeper { static get properties () { return { phase: { type: 'enum', values: ['open', 'done'], persist: false } }; } }
    assert.throws(() => new Drop(), /stops persisting/);
  });

  it('refuses unknown properties and values that do not fit', function () {
    assert.throws(() => new Layer({ nonsense: 1 }).property('x'), TypeError);
    const a = new Layer({ amount: 1n });
    assert.throws(() => a.assign('amount', 1.5), TypeError);
    assert.throws(() => a.assign('owner', Buffer.alloc(3)), RangeError);
    assert.strictEqual(a.assign('amount', 2n).property('amount'), 2n);
  });

  it('leaves types without declarations unchanged', function () {
    const a = new Actor({ a: 1 });
    assert.deepStrictEqual(a.state, { a: 1 });
    assert.ok(/^[0-9a-f]{64}$/.test(a.id));
    assert.throws(() => Actor.from(Buffer.alloc(0)), /declares no properties/);
  });
});
