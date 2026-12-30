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

  it('refuses a layer that changes an inherited list\'s elements or key', function () {
    const of = [{ name: 'id', type: 'u8' }, { name: 'n', type: 'u32' }];
    class Listed extends Actor { static get properties () { return { rows: { type: 'list', max: 4, key: 'id', of } }; } }
    class Same extends Listed { static get properties () { return { rows: { type: 'list', max: 4, key: 'id', of: of.map((e) => Object.assign({}, e)) } }; } }
    assert.doesNotThrow(() => new Same());
    class Reorder extends Listed { static get properties () { return { rows: { type: 'list', max: 4, key: 'id', of: [of[1], of[0]] } }; } }
    assert.throws(() => new Reorder(), /changes the type/);
    class Widen extends Listed { static get properties () { return { rows: { type: 'list', max: 4, key: 'id', of: [of[0], { name: 'n', type: 'u64' }] } }; } }
    assert.throws(() => new Widen(), /changes the type/);
    class Rekey extends Listed { static get properties () { return { rows: { type: 'list', max: 4, key: 'n', of } }; } }
    assert.throws(() => new Rekey(), /changes the type/);
  });

  it('detaches buffers at assign and property, including inside list entries', function () {
    class Rows extends Actor { static get properties () { return { owner: { type: 'bytes32' }, rows: { type: 'list', max: 2, of: [{ name: 'k', type: 'bytes32' }] } }; } }
    const owner = Buffer.alloc(32, 1);
    const k = Buffer.alloc(32, 2);
    const a = new Rows();
    a.assign('owner', owner).assign('rows', [{ k }]);
    owner.fill(9);
    k.fill(9);
    assert.ok(a.property('owner').equals(Buffer.alloc(32, 1)));
    assert.ok(a.property('rows')[0].k.equals(Buffer.alloc(32, 2)));
    a.property('owner').fill(7);
    a.property('rows')[0].k.fill(7);
    assert.ok(a.property('owner').equals(Buffer.alloc(32, 1)));
    assert.ok(a.property('rows')[0].k.equals(Buffer.alloc(32, 2)));
    a.assign('owner', new Uint8Array(32).fill(3));
    assert.ok(Buffer.isBuffer(a.property('owner')));
  });

  it('routes get, set, the state setter and commit through typed state', function () {
    const d = new Deeper({ amount: 1n });
    d.set('/amount', 2n);
    assert.strictEqual(d.property('amount'), 2n);
    assert.strictEqual(d.get('/amount'), '2');
    assert.throws(() => d.get('/preimage'), /Invalid reference token/);
    assert.throws(() => d.set('/amount/deep', 1n), /one property at a time/);
    assert.throws(() => d.set('/nonsense', 1), /unknown property/);
    assert.throws(() => d.set('/amount', 1.5), TypeError);

    const commits = [];
    d.on('commit', (c) => commits.push(c));
    d.assign('phase', 'done');
    d.assign('preimage', Buffer.alloc(32, 5));
    d.commit();
    const changes = commits[0].state.changes;
    assert.deepStrictEqual(changes, [{ op: 'replace', path: '/phase', value: 'done' }]);

    d.state = { amount: 9n };
    assert.strictEqual(d.property('amount'), 9n);
    assert.strictEqual(d.property('phase'), 'open');
    assert.throws(() => { d.state = { nonsense: 1 }; }, /unknown property/);
  });

  it('rejects nonempty bytes when no field is read', function () {
    class OnlySecret extends Actor { static get properties () { return { preimage: { type: 'bytes32', secret: true } }; } }
    assert.throws(() => OnlySecret.from(Buffer.from([1])), /trailing bytes/);
    assert.ok(OnlySecret.from(Buffer.alloc(0)).property('preimage').equals(Buffer.alloc(32)));
    const sealed = new OnlySecret({ preimage: Buffer.alloc(32, 4) }).toBuffer({ secrets: true });
    assert.ok(OnlySecret.from(sealed, { secrets: true }).property('preimage').equals(Buffer.alloc(32, 4)));
  });

  it('leaves types without declarations unchanged', function () {
    const a = new Actor({ a: 1 });
    assert.deepStrictEqual(a.state, { a: 1 });
    assert.ok(/^[0-9a-f]{64}$/.test(a.id));
    assert.throws(() => Actor.from(Buffer.alloc(0)), /declares no properties/);
  });
});
