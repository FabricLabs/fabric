'use strict';

/**
 * @fileoverview <strong>Layout</strong>: the declared properties of a layered type, folded from
 * the base class down to the leaf. A class declares `static get properties()` as a map of name to
 * `{ type, default?, persist?, secret?, ...field options }`, where `type` and its options are the
 * same ones a {@link Body} field uses. {@link Layout.of} folds the declarations, so each layer
 * only adds properties. {@link Actor.layout} is the Layout of an Actor class.
 *
 * - A layer may not remove a parent's property, change its type, or turn a `secret` property
 *   into a visible one.
 * - `secret: true` properties never appear in {@link Layout#view}, ids or bytes unless the
 *   caller asks for secrets. Private keys are never properties; types hold derivation indexes.
 * - `persist: false` properties are working values, left out of ids and stored bytes.
 */

const Body = require('./body');
const Hash256 = require('./hash256');

/**
 * Field types a property may not take.
 * @private
 */
const SECRET_FIELD_TYPES = Object.freeze(['sig']);
/**
 * Folded layouts by class.
 * @private
 */
const cache = new WeakMap();

/** @private */
function ownDeclaration (Class) {
  const descriptor = Object.getOwnPropertyDescriptor(Class, 'properties');
  if (!descriptor || typeof descriptor.get !== 'function') return null;
  return descriptor.get.call(Class);
}

/** @private */
function sameShape (a, b) {
  if (a.type !== b.type) return false;
  if (a.max !== b.max) return false;
  if (a.key !== b.key) return false;
  const av = a.values || [];
  const bv = b.values || [];
  if (av.length !== bv.length || !av.every((v, i) => v === bv[i])) return false;
  // List elements: same names, in the same order, each of the same shape.
  const ao = a.of || [];
  const bo = b.of || [];
  return ao.length === bo.length && ao.every((e, i) => e.name === bo[i].name && sameShape(e, bo[i]));
}

/** @private */
function clone (v) {
  // Buffer and Uint8Array alike come back as a fresh Buffer, never shared with the caller.
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}

/** @private */
function show (v) {
  if (Buffer.isBuffer(v)) return v.toString('hex');
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(show);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)]));
  return v;
}

/**
 * A Map from property name to its definition, in declaration order, base layer first.
 * @extends Map
 */
class Layout extends Map {
  /**
   * The folded layout of a class. Cached per class.
   * @param {Function} Class A class, usually an Actor subclass.
   * @returns {Layout}
   */
  static of (Class) {
    if (cache.has(Class)) return cache.get(Class);
    const chain = [];
    for (let c = Class; c && c !== Function.prototype; c = Object.getPrototypeOf(c)) chain.unshift(c);
    const out = new Layout();
    for (const layer of chain) {
      const own = ownDeclaration(layer);
      if (!own) continue;
      for (const [name, raw] of Object.entries(own)) {
        if (!raw || typeof raw.type !== 'string' || SECRET_FIELD_TYPES.includes(raw.type)) {
          throw new TypeError(`${layer.name}.${name}: invalid property declaration`);
        }
        const def = Object.assign({ persist: true, secret: false }, raw, { name });
        if (def.secret && def.persist === false) throw new TypeError(`${layer.name}.${name}: a secret must persist to be sealed`);
        const parent = out.get(name);
        if (parent) {
          if (!sameShape(parent, def)) throw new TypeError(`${layer.name}.${name}: changes the type of an inherited property`);
          if (parent.secret && !def.secret) throw new TypeError(`${layer.name}.${name}: makes a secret property visible`);
          if (parent.persist && !def.persist) throw new TypeError(`${layer.name}.${name}: stops persisting an inherited property`);
          out.set(name, Object.assign({}, parent, def, { secret: parent.secret || def.secret }));
          continue;
        }
        // Validate the declaration as a field now, so a bad one fails at definition time.
        Body.encode([def], { [name]: def.default !== undefined ? def.default : Layout.zero(def) });
        out.set(name, def);
      }
    }
    cache.set(Class, out);
    return out;
  }

  /**
   * A detached copy of a typed value: buffers (also inside list entries) are copied, so a
   * caller that keeps or changes the original cannot reach stored state.
   * @param {*} value
   * @returns {*}
   */
  static clone (value) {
    return clone(value);
  }

  /**
   * The zero value of a property type: what a property holds when it has no default.
   * @param {Object} def Property definition.
   * @returns {*}
   */
  static zero (def) {
    switch (def.type) {
      case 'u8': case 'u16': case 'u32': case 'i32': return 0;
      case 'u64': return 0n;
      case 'bytes32': return Buffer.alloc(32);
      case 'bytes': return Buffer.alloc(0);
      case 'string': return '';
      case 'enum': return def.values[0];
      case 'list': return [];
      default: throw new TypeError(`property type ${def.type} has no default`);
    }
  }

  /**
   * @param {Object} [input] Values by property name. Unknown names throw.
   * @returns {Object} Complete typed values, defaults filled in.
   */
  build (input = {}) {
    for (const k of Object.keys(input || {})) {
      if (!this.has(k)) throw new TypeError(`unknown property ${k}`);
    }
    const values = {};
    for (const [name, def] of this) {
      const v = input && input[name] !== undefined ? input[name] : (def.default !== undefined ? def.default : Layout.zero(def));
      values[name] = clone(v);
    }
    this.check(values);
    return values;
  }

  /**
   * Throws when a value does not fit its declared type.
   * @param {Object} values
   */
  check (values) {
    for (const def of this.values()) {
      Body.encode([def], { [def.name]: values[def.name] });
    }
  }

  /**
   * Field definitions of the persisted properties, in order.
   * @param {Object} [opts]
   * @param {boolean} [opts.secrets] Include secret properties.
   * @returns {Array<Object>}
   */
  fields ({ secrets = false } = {}) {
    const out = [];
    for (const def of this.values()) {
      if (!def.persist) continue;
      if (def.secret && !secrets) continue;
      out.push(Object.assign({}, def));
    }
    return out;
  }

  /**
   * Typed bytes of the persisted properties in declaration order.
   * @param {Object} values
   * @param {Object} [opts]
   * @param {boolean} [opts.secrets] Include secret properties (sealed storage only).
   * @returns {Buffer}
   */
  encode (values, opts = {}) {
    const fields = this.fields(opts);
    if (!fields.length) return Buffer.alloc(0);
    return Body.encode(fields, Object.fromEntries(fields.map((f) => [f.name, values[f.name]])));
  }

  /**
   * @param {Buffer} bytes
   * @param {Object} [opts]
   * @param {boolean} [opts.secrets] Read secret properties too.
   * @returns {Object} Typed values; properties that were not stored take their defaults.
   */
  decode (bytes, opts = {}) {
    const fields = this.fields(opts);
    if (!fields.length) {
      // Nothing to read: input bytes would be silently dropped, so only an empty buffer fits.
      if (bytes && bytes.length) throw new RangeError('trailing bytes after body');
      return this.build({});
    }
    const decoded = Body.decode(fields, bytes);
    return this.build(decoded);
  }

  /**
   * Content id of typed state: SHA-256 over a tag naming the class and the visible persisted bytes.
   * @param {string} tag
   * @param {Object} values
   * @returns {string} 64-character hex.
   */
  id (tag, values) {
    return Hash256.tagged(`Fabric/State/v1/${tag}`, this.encode(values)).toString('hex');
  }

  /**
   * JSON-safe view for HTTP and logs. Secrets are left out. Never read back.
   * @param {Object} values
   * @returns {Object}
   */
  view (values) {
    const out = {};
    for (const [name, def] of this) {
      if (def.secret) continue;
      out[name] = show(values[name]);
    }
    return out;
  }
}

module.exports = Layout;
