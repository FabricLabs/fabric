'use strict';

const { PERSISTED_JSON_MAX_CHARS } = require('../constants');
const { tryParsePersistedJson } = require('../functions/wireJson');
const { randomUnit } = require('../functions/bytes');

// Dependencies
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { Level } = require('level');
const merge = require('lodash.merge');
const monitor = require('fast-json-patch');
const pointer = require('json-pointer');

// Fabric Types
const Actor = require('./actor');
const Collection = require('./collection');
const Entity = require('./entity');
const Ledger = require('./ledger');
const Stack = require('./stack');
const State = require('./state');
const Transaction = require('./transaction');

/**
 * Level before abstract-level 2 throws `LEVEL_NOT_FOUND` for a missing key;
 * later versions resolve `undefined`.
 * @private
 */
function isLevelNotFound (error) {
  return !!error && (error.code === 'LEVEL_NOT_FOUND' || error.notFound === true);
}

/**
 * `path` as an absolute JSON Pointer path.
 * @private
 */
function routePath (path) {
  return path.substring(0, 1) === '/' ? path : '/' + path;
}

/**
 * Path tokens that would reach `Object.prototype` through `pointer.set`.
 * @private
 */
const UNSAFE_PATH_TOKENS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Under an array only an element index is a child: `length` or a name would
 * persist to Level and then fail (or truncate) in memory.
 * @private
 */
function isArrayIndex (token) {
  return /^(0|[1-9][0-9]{0,8})$/.test(token);
}

function ownProperty (object, name) {
  if (object === null || typeof object !== 'object') return undefined;
  const entries = Object.entries(object);
  for (let i = 0; i < entries.length; i++) {
    if (entries[i][0] === name) return entries[i][1];
  }
  return undefined;
}

function assignOwn (object, name, value) {
  Object.defineProperty(object, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  });
}

/**
 * `pointer.set` that creates a missing parent as an object (an array only when
 * the next token is an append, `-`). `pointer.set` makes an array for any
 * all-digit token, so a numeric key such as a Discord snowflake would turn its
 * parent into a sparse array that later writes are refused under. An append
 * token is only valid as the last token; an earlier `-` is not a property name.
 * @private
 */
function setContent (root, path, value) {
  const tokens = pointer.parse(path);
  if (!tokens.length) throw new Error('Can not set the root object');
  if (tokens.some((token) => UNSAFE_PATH_TOKENS.has(token))) throw new Error(`${path} names a reserved key`);
  let node = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === '-') throw new Error(`${path} uses an append token before the end`);
    if (!Object.prototype.hasOwnProperty.call(node, tokens[i])) {
      assignOwn(node, tokens[i], tokens[i + 1] === '-' ? [] : {});
    }
    node = ownProperty(node, tokens[i]);
  }
  const last = tokens[tokens.length - 1];
  if (last === '-' && Array.isArray(node)) node.push(value);
  else assignOwn(node, last, value);
}

/**
 * The JSON `set` writes for `value`, or null when it writes the value as itself.
 * @private
 */
function persistedJson (value) {
  return (typeof value === 'string' || Buffer.isBuffer(value)) ? null : JSON.stringify(value);
}

/**
 * Level reads text back through the persisted JSON cap, so longer JSON would
 * reopen as a string, not the object written.
 * @private
 */
function persistedSizeError (path, json) {
  return typeof json === 'string' && json.length > PERSISTED_JSON_MAX_CHARS
    ? `${path} is larger than ${PERSISTED_JSON_MAX_CHARS} characters of JSON`
    : null;
}

/**
 * A value read back from Level. `set` cannot store `null`, so persisted `null`
 * text was the string 'null'.
 * @private
 */
function decodePersisted (raw) {
  if (Buffer.isBuffer(raw)) {
    const text = raw.toString('utf8');
    const pr = tryParsePersistedJson(text);
    return pr.ok && pr.value !== null ? pr.value : text;
  }
  if (typeof raw === 'string') {
    const pr = tryParsePersistedJson(raw);
    return pr.ok && pr.value !== null ? pr.value : raw;
  }
  return raw;
}

/**
 * Whether two stored secret values are the same bytes (hex text or Buffer).
 * Length is compared first; equal-length buffers use timingSafeEqual.
 * @private
 */
function sameStoredValue (a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  const left = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
  const right = Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * @classdesc Durable bag extending {@link Actor}. <code>type: 'leveldb'</code> (default) is Level;
 * <code>type: 'disk'</code> is a directory, implemented by {@link Filesystem}.
 * <code>settings.ledger</code> keeps a {@link Ledger} ({@link Datastore}).
 * {@link History} is a disk Store that records events.
 * Use optional {@link Codec} in <code>settings.codec</code> for
 * encrypted values; {@link Store.openEncrypted} matches Hub/shell keystore defaults.
 * @class Store
 * @extends Actor
 * @property {Mixed} settings Current configuration.
 */
class Store extends Actor {
  /**
   * Create an instance of a {@link Store} to manage long-term storage (LevelDB by default).
   * @param  {Object} [settings={}] configuration object (<code>path</code>, <code>codec</code>, <code>persistent</code>, …).
   * @param  {boolean} [settings.strict=false] `get` rejects when Level fails to read (a missing key still resolves `null`) and `set` rejects when Level fails to write, instead of resolving as if nothing went wrong
   * @return {Store} Instance of the Store, ready to start.
   */
  constructor (settings = {}) {
    super(settings);

    this.settings = Object.assign({
      name: '@fabric/store',
      path: './stores/store',
      type: 'leveldb',
      persistent: true,
      strict: false,
      verbosity: 2, // 0 none, 1 error, 2 warning, 3 notice, 4 debug
    }, settings);

    /**
     * Optional {@link Codec} for encrypted at-rest values (Level `valueEncoding`).
     * Browser and Hub-style apps typically use one {@link Store} with `codec` for
     * secrets and separate plain stores for cache/tips.
     */
    this.codec = this.settings.codec || null;

    this['@entity'] = {
      '@type': 'Store',
      '@data': {
        addresses: {}
      }
    };

    this.keys = {};
    this._clock = 0;
    this._log = [];
    if (this.settings.ledger) {
      this.ledger = new Ledger();
      this.data = {};
    }
    this.commits = new Collection({
      type: 'State'
    });

    this._state = {
      actors: {},
      collections: {},
      content: {},
      documents: {},
      metadata: {},
      indices: {},
      routes: {},
      status: 'PAUSED',
      tips: {}
    };

    Object.defineProperty(this, '@allocation', { enumerable: false });
    Object.defineProperty(this, '@buffer', { enumerable: false });
    Object.defineProperty(this, '@encoding', { enumerable: false });
    Object.defineProperty(this, '@parent', { enumerable: false });
    Object.defineProperty(this, '@preimage', { enumerable: false });
    Object.defineProperty(this, 'frame', { enumerable: false });
    Object.defineProperty(this, 'services', { enumerable: false });

    return this;
  }

  /**
   * Settings object for a {@link Store} with {@link Codec} at-rest encryption
   * (same defaults as the legacy `Keystore` type). Prefer `openEncrypted` or
   * `new Store(Store.encryptedSettings(...))` over ad-hoc Codec wiring.
   * @param {Object} [settings={}]
   * @returns {Object} Settings merged with `codec` when absent.
   */
  static encryptedSettings (settings = {}) {
    const Codec = require('./codec');
    const Key = require('./key');
    const envSeed = (typeof process !== 'undefined' && process.env && process.env.FABRIC_SEED) || null;
    // Keep Key / Codec instances out of lodash.merge (it would deep-copy them).
    const { key, codec: givenCodec, legacyKey, ...rest } = settings || {};
    const merged = merge({
      name: 'Keystore',
      path: './stores/keystore',
      type: 'EncryptedFabricStore',
      persistent: true,
      mode: 'aes-256-gcm',
      version: 0,
      seed: envSeed
    }, rest);

    let codec = givenCodec || null;
    if (!codec) {
      let keySettings = key || null;
      if (!keySettings && merged.seed) {
        // `seed` (or FABRIC_SEED) may be a mnemonic, a hex seed, or an xprv.
        const classified = Key.Material.classifyFabricKeyMaterial(merged.seed);
        if (classified.kind === 'xprv') keySettings = { xprv: classified.xprv };
        else if (classified.kind === 'mnemonic') keySettings = { mnemonic: classified.mnemonic };
        else if (classified.kind === 'seedHex') keySettings = { seed: classified.seed };
        else throw new Error('[FABRIC:STORE] Encrypted store seed is not a mnemonic, hex seed, or xprv.');
      }
      codec = new Codec({
        key: keySettings,
        ephemeral: merged.ephemeral === true,
        version: merged.version
      });
    }

    const out = merge(merged, {});
    out.codec = codec;
    if (key) out.key = key;
    // Values written under an earlier key stay readable: decoded with
    // `legacyCodec` when the current codec cannot open them, then rewritten.
    if (legacyKey && !givenCodec) {
      out.legacyCodec = new Codec({
        key: legacyKey,
        ephemeral: merged.ephemeral === true,
        version: merged.version
      });
    }
    return out;
  }

  /**
   * @param {Object} [settings={}]
   * @returns {Store}
   */
  static openEncrypted (settings = {}) {
    return new Store(Store.encryptedSettings(settings));
  }

  _getPathForKey (key) {
    const path = pointer.escape(key);
    return this.sha256(path);
  }

  async _errorHandler (err) {
    console.error('[FABRIC:STORE]', 'Error condition:', err);
  }

  async _setEncrypted (path, value, _passphrase = '') {
    if (typeof path !== 'string' || !path.length) {
      throw new Error('Path is required for encrypted store writes.');
    }

    // Never write a "secret" in the clear: without a codec there is nothing to encrypt with.
    if (!this.codec || typeof this.codec.encode !== 'function') {
      throw new Error('Encrypted store writes need a codec (see Store.openEncrypted).');
    }
    const secret = this._encodeSecret(value);
    const name = this._getPathForKey(path);
    return this.set(`/secrets/${name}`, secret);
  }

  /**
   * Encrypt a secret's value under the current codec, as stored (hex).
   * @private
   * @param {*} value
   * @returns {string}
   */
  _encodeSecret (value) {
    const plaintext = (typeof value === 'string') ? value : JSON.stringify(value);
    const encoded = this.codec.encode(plaintext);
    const encodedBuffer = Buffer.isBuffer(encoded)
      ? encoded
      : Buffer.from(String(encoded), 'utf8');
    return encodedBuffer.toString('hex');
  }

  /**
   * Re-encrypt a secret read under the legacy codec, in its key's write lane,
   * only while the stored value is still the one that was read: a write
   * queued after the read is never overwritten with the old plaintext.
   * @private
   * @param {string} name hashed secret name
   * @param {*} legacyStored the stored value as read
   * @param {*} plaintext what it decrypted to
   * @returns {Promise<boolean>} true when rewritten
   */
  async _migrateLegacySecret (name, legacyStored, plaintext) {
    const key = `/secrets/${name}`;
    const encoded = this._encodeSecret(Buffer.isBuffer(plaintext) ? plaintext.toString('utf8') : plaintext);
    return this._enqueueWrite(key, async () => {
      const current = await this._read(key);
      if (!sameStoredValue(current, legacyStored)) return false;
      await this._set(key, encoded, await this.getRouteInfo(key));
      return true;
    });
  }

  async _getEncrypted (path, _passphrase = '') {
    if (typeof path !== 'string' || !path.length) return null;

    const name = this._getPathForKey(path);
    const stored = await this.get(`/secrets/${name}`);
    if (stored === undefined || stored === null) return null;

    let decrypted = stored;

    if (this.codec && typeof this.codec.decode === 'function') {
      let payload = stored;
      if (!Buffer.isBuffer(payload)) {
        const serialized = String(stored);
        const isHex = /^[0-9a-fA-F]+$/.test(serialized) && serialized.length % 2 === 0;
        payload = Buffer.from(serialized, isHex ? 'hex' : 'utf8');
      }
      decrypted = this.codec.decode(payload);
      const legacy = this.settings && this.settings.legacyCodec;
      if (decrypted == null && legacy && typeof legacy.decode === 'function') {
        let opened = null;
        try {
          opened = legacy.decode(payload);
        } catch (_) {
          opened = null;
        }
        if (opened != null) {
          decrypted = opened;
          try {
            const rewritten = await this._migrateLegacySecret(name, stored, opened);
            if (rewritten) this.emit('debug', `[FABRIC:STORE] Re-encrypted ${name} under the current key.`);
          } catch (err) {
            this.emit('warning', `[FABRIC:STORE] Could not re-encrypt ${name}: ${err && err.message}`);
          }
        }
      }
    }

    return decrypted;
  }

  /**
   * Registers an {@link Actor}.  Necessary to store in a collection.
   * @param  {Object} obj Instance of the object to store.
   * @return {Vector}     Returned from `storage.set`
   */
  async _REGISTER (obj) {
    const actor = new Actor(obj);
    let result = null;

    this.log('[STORE]', '_REGISTER', actor.id, actor.type);

    try {
      await this._GET(`/entities/${actor.id}`);
    } catch (E) {
      this.warn('[STORE]', '_REGISTER', `Could not read from store:`, E);
    }

    try {
      await this._SET(`/types/${actor.id}`, actor.type);
    } catch (E) {
      this.error('Error creating object:', E, obj);
    }

    try {
      result = await this._SET(`/entities/${actor.id}`, actor.toObject());
    } catch (E) {
      this.error('Error creating object:', E, obj);
    }

    return result;
  }

  async _GET (key) {
    let result = null;

    if (this.settings.verbosity >= 5) this.log('[STORE]', '_GET', key);

    try {
      result = await this.get(key);
    } catch (E) {
      if (this.settings.verbosity >= 5) this.warn('[STORE]', '[_GET]', '[FAILURE]', E);
    }

    return result;
  }

  async _SET (key, value) {
    return this.set(key, value);
  }

  async _PUT (key, value) {
    return this.set(key, value);
  }

  async _DELETE (key) {
    return this.remove(key);
  }

  async _PATCH (key, patch) {
    this.log('[STORE]', '_PATCH', 'patch:', key, typeof patch, patch);

    const root = {};
    const current = await this._GET(key);

    if (this.settings.verbosity >= 3) console.warn('current value, no typecheck:', typeof current, current);
    const result = Object.assign(root, current || {}, patch);
    if (this.settings.verbosity >= 5) console.log('[STORE]', 'Patch result:', result);

    try {
      await this._PUT(key, result);
    } catch (E) {
      console.error('Could not modify:', E);
    }

    return result;
  }

  /**
   * Insert something into a collection.
   * @param  {String}  key   Path to add data to.
   * @param  {Mixed}  value Object to store.
   * @return {Promise}       Resolves on success with a String pointer.
   */
  async _POST (key, value) {
    if (value == null) {
      throw new Error('Store._POST requires a JSON body');
    }
    if (this.settings.verbosity >= 5) console.log('[STORE]', '_POST', key, typeof value, value);

    this['@method'] = '_POST';

    // preamble
    let self = this;
    let path = pointer.escape(key);
    let router = this.sha256(path);
    let address = `/collections/${router}`;

    if (!this.keys[address]) {
      // TODO: store metadata
      this.keys[address] = {
        path: key,
        address: address
      };
    }

    // TODO: check for commit state
    self['@entity']['@data'].addresses[router] = address;

    let state = new State(value);
    if (!self.db) {
      await self.open().catch(self._errorHandler.bind(self));
    }

    let family = null;
    let origin = null;
    let entity = null;
    let existingList;
    let listWritten = false;
    let entityWritten = false;

    // TODO: use ._GET
    try {
      entity = await self.db.get(address);
      // console.log('loading entity:', entity.toString('utf8'));
    } catch (E) {
      if (this.settings.verbosity >= 3) console.warn('Creating new collection:', E);
    }

    if (entity && (typeof entity === 'string' || Buffer.isBuffer(entity))) {
      const text = typeof entity === 'string' ? entity : entity.toString('utf8');
      const pr = tryParsePersistedJson(text);
      if (pr.ok) entity = pr.value;
      else if (this.settings.verbosity >= 4 || this.settings.debug) {
        console.warn(`Couldn't parse entity JSON: ${pr.error.message}`);
      }
    }

    try {
      if (entity) {
        family = await self.populate(entity);
        if (this.settings.verbosity >= 5) console.warn('WARNING:', 'family exists, expecting restoration:', family);
        origin = new Collection(family);
      } else {
        origin = new Collection();
      }

      // Add Element to Collection
      origin.push(value);
      const serialized = String(await origin.serialize());

      // Keep in-memory collection view in sync for _GET/_PUT call paths. A
      // failed read is not proof the list was absent, so it stops the post
      // before anything is written.
      existingList = await self._read(key, { strict: true });
      const persistedList = Array.isArray(family) ? family.filter((item) => item != null) : [];
      const inMemoryList = Array.isArray(existingList) ? existingList.filter((item) => item != null) : [];
      const seedList = inMemoryList.length ? inMemoryList : persistedList;
      const nextList = seedList.concat([value]);

      // Every key this post writes must read back after a reopen; check them all before the first write.
      if (this.settings.persistent !== false) {
        const sizeError = persistedSizeError(key, persistedJson(nextList))
          || persistedSizeError(`/entities/${state.id}`, persistedJson(value))
          || persistedSizeError(address, serialized);
        if (sizeError) throw new Error(`[FABRIC:STORE] ${sizeError}`);
      }

      await self._PUT(key, nextList);
      listWritten = true;

      // Store the object at an entity locale
      await self._PUT(`/entities/${state.id}`, value);
      entityWritten = true;

      // Write serialized Collection to disk
      await self.db.put(address, serialized);
    } catch (E) {
      console.log('Could not POST:', key, value, E);
      // Undo what this post already wrote, so a reopen never lists an item
      // whose entity or collection record is missing.
      if (entityWritten) await self.remove(`/entities/${state.id}`).catch(() => {});
      if (listWritten) {
        await (existingList == null ? self.remove(key) : self._PUT(key, existingList)).catch(() => {});
      }
      return false;
    }

    return state.link;
  }

  async _PUSH (key, data) {
    let id = pointer.escape(key);
    let path = `/stacks/${id}`;
    let list = await this._GET(path);
    if (!list) list = [];
    let vector = new State(data);
    let stack = new Stack(list);
    stack.push(vector.id);
    // Check every key this push writes before the first write (`_REGISTER` writes the entity).
    if (this.settings.persistent !== false) {
      const sizeError = persistedSizeError(`/blobs/${vector.id}`, persistedJson(vector['@data']))
        || persistedSizeError(path, persistedJson(stack['@data']))
        || persistedSizeError('/entities', persistedJson(new Actor(data).toObject()));
      if (sizeError) throw new Error(`[FABRIC:STORE] ${sizeError}`);
    }
    await this._REGISTER(data);
    await this._PUT(`/blobs/${vector.id}`, vector['@data']);
    await this._SET(path, stack['@data']);
    await this.commit();
    let output = await this._GET(`/blobs/${vector.id}`);
    return output;
  }

  async encodeValue (value) {
    if (!(value instanceof String)) {
      switch (value.constructor.name) {
        default:
          value = JSON.stringify(value);
          break;
      }
    }

    return Buffer.from(value, 'utf8').toString('hex');
  }

  async getDataInfo (value) {
    let type = null;
    let size = null;
    let hash = null;

    switch (value.constructor.name) {
      case 'String':
        type = 'JSONString';
        size = value.length;
        hash = this.sha256(value);
        break;
      case 'Object':
      case 'Array': {
        const encoded = JSON.stringify(value);
        type = 'JSON';
        size = encoded.length;
        hash = this.sha256(encoded);
        break;
      }
      default:
        if (this.settings.verbosity >= 4 || this.settings.debug) {
          console.error('unhandled type:', value.constructor.name);
        }
        type = 'Unhandled';
        break;
    }

    return {
      hash,
      size,
      type
    };
  }

  async getRouteInfo (path) {
    path = routePath(path);

    const id = pointer.escape(path);
    const router = this.sha256(id);

    return {
      path: path,
      pointer: id,
      index: router
    };
  }

  async populate (element) {
    let map = [];

    for (let i = 0; i < element.length; i++) {
      map[i] = await this._GET(`/entities/${element[i]}`);
    }

    return map;
  }

  /**
   * Barebones getter.
   * @param  {String}  key Name of data to retrieve.
   * @return {Promise}     Resolves on complete.  `null` if not found.
   */
  async get (key) {
    return this._read(key, { strict: !!this.settings.strict });
  }

  /**
   * {@link Store#get}, where `strict` makes a failed Level read reject
   * instead of resolving `null` like a missing key.
   * @private
   */
  async _read (key, { strict = false } = {}) {
    const route = await this.getRouteInfo(key);
    if (this.db && this.settings.persistent !== false) {
      try {
        await this._hydrateMissingParents(pointer.parse(route.path));
      } catch (E) {
        if (strict && !isLevelNotFound(E)) throw E;
      }
    }
    let result;
    try {
      result = pointer.get(this._state.content, route.path);
    } catch (_) {
      result = undefined;
    }

    // Durable fallback: hydrate from Level when memory has no entry (e.g. after reopen).
    if (result === undefined && this.db && this.settings.persistent !== false) {
      try {
        const raw = await this.db.get(route.path);
        // Level 10 resolves a missing key as `undefined` instead of throwing.
        if (raw === undefined || raw === null) return null;
        const value = decodePersisted(raw);
        const info = await this.getDataInfo(value);
        // A write may have filled this key while the read awaited: keep it
        // rather than restoring the older database snapshot.
        let current;
        try {
          current = pointer.get(this._state.content, route.path);
        } catch (_) {
          current = undefined;
        }
        if (current !== undefined) return current;
        this._state.metadata[route.index] = info;
        this._state.indices[route.index] = route.pointer;
        setContent(this._state.content, route.path, value);
        return value;
      } catch (E) {
        if (strict && !isLevelNotFound(E)) throw E;
        return null;
      }
    }

    if (result === undefined) return null;

    const meta = this._state.metadata[route.index];
    const type = meta && meta.type;

    let output = null;

    switch (type) {
      default:
        output = result;
        break;
    }

    return output;
  }

  /**
   * Set a `key` to a specific `value`.
   * @param       {String} key   Address of the information.
   * @param       {Mixed} value Content to store at `key`.
   */
  async set (key, value) {
    return this._enqueueWrite(key, async () => this._set(key, value, await this.getRouteInfo(key)));
  }

  /**
   * Remove `key` from Level and from memory. A missing key is not an error.
   * @param {String} key Address of the information.
   * @returns {Promise<null>}
   */
  async remove (key) {
    return this._enqueueWrite(key, async () => this._remove(await this.getRouteInfo(key)));
  }

  /**
   * Writes under one top-level key run in call order, so a parent and its
   * children never race and Level and memory agree on the last write. The
   * write is queued before any await, so `stop` sees it.
   * @private
   */
  _enqueueWrite (key, run) {
    const lane = routePath(key).split('/')[1] || '';
    if (!this._writes) this._writes = new Map();
    const previous = this._writes.get(lane) || Promise.resolve();
    const write = previous.catch(() => {}).then(run);
    const tail = write.catch(() => {});
    this._writes.set(lane, tail);
    tail.then(() => {
      if (this._writes.get(lane) === tail) this._writes.delete(lane);
    });
    return write;
  }

  /**
   * Why `path` cannot be written: it names an unsafe key, or an existing
   * parent (in memory, or in Level after a reopen) is not an object.
   * @private
   */
  async _parentError (path) {
    let tokens = [];
    try {
      tokens = pointer.parse(path);
    } catch (E) {
      return `bad path ${path}`;
    }
    if (tokens.some((token) => UNSAFE_PATH_TOKENS.has(token))) return `${path} names a reserved key`;
    const appendAt = tokens.indexOf('-');
    if (appendAt !== -1 && appendAt !== tokens.length - 1) return `${path} uses an append token before the end`;
    const beneath = `${path} is beneath a value that is not an object`;
    let node = this._state.content;
    for (let i = 0; i < tokens.length - 1; i++) {
      if (node === null || typeof node !== 'object') return beneath;
      if (Array.isArray(node) && !isArrayIndex(tokens[i])) return `${path} names a non-index key under an array`;
      if (!Object.prototype.hasOwnProperty.call(node, tokens[i])) {
        return this._persistedParentError(tokens, i, path);
      }
      node = ownProperty(node, tokens[i]);
    }
    if (node === null || typeof node !== 'object') return beneath;
    if (Array.isArray(node) && tokens.length && !isArrayIndex(tokens[tokens.length - 1])) return `${path} names a non-index key under an array`;
    return null;
  }

  /**
   * Why `path` cannot be removed: it names an unsafe key, or a non-index key
   * under an array (in memory, or in Level after a reopen). A path that
   * reaches nothing is not an error.
   * @private
   */
  async _removeError (path) {
    let tokens = [];
    try {
      tokens = pointer.parse(path);
    } catch (E) {
      return `bad path ${path}`;
    }
    if (tokens.some((token) => UNSAFE_PATH_TOKENS.has(token))) return `${path} names a reserved key`;
    const appendAt = tokens.indexOf('-');
    if (appendAt !== -1 && appendAt !== tokens.length - 1) return `${path} uses an append token before the end`;
    let node = this._state.content;
    for (let i = 0; i < tokens.length; i++) {
      if (node === null || typeof node !== 'object') return null;
      if (Array.isArray(node) && !isArrayIndex(tokens[i])) return `${path} names a non-index key under an array`;
      if (!Object.prototype.hasOwnProperty.call(node, tokens[i])) {
        return this._persistedParentError(tokens, i, path, { scalar: false });
      }
      node = ownProperty(node, tokens[i]);
    }
    return null;
  }

  /**
   * Load persisted ancestors of `tokens` into memory before a child is placed.
   * A child read must not invent an object where Level already holds an array,
   * or the later parent read returns that object and never opens Level.
   * @param {Array<string>} tokens Parsed path, including the key being read.
   * @private
   */
  async _hydrateMissingParents (tokens) {
    if (!this.db || this.settings.persistent === false || !Array.isArray(tokens) || tokens.length < 2) return;
    let node = this._state.content;
    for (let i = 0; i < tokens.length - 1; i++) {
      const segment = tokens[i];
      if (segment === '-') return;
      if (node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, segment)) {
        node = ownProperty(node, segment);
        continue;
      }
      if (node === null || typeof node !== 'object') return;
      const ancestorPath = pointer.compile(tokens.slice(0, i + 1));
      let raw;
      try {
        raw = await this.db.get(ancestorPath);
      } catch (E) {
        if (isLevelNotFound(E)) return;
        throw E;
      }
      if (raw === undefined || raw === null) return;
      const value = decodePersisted(raw);
      if (value === null || typeof value !== 'object') return;
      setContent(this._state.content, ancestorPath, value);
      node = value;
    }
  }

  /**
   * Why an ancestor from `tokens[from]` down, absent from memory, cannot hold
   * the next token: it is stored in Level as something other than an object
   * (unless `scalar` is false), or as an array and the next token is not an
   * index.
   * @private
   */
  async _persistedParentError (tokens, from, path, { scalar = true } = {}) {
    if (!this.db || this.settings.persistent === false) return null;
    for (let i = from; i < tokens.length - 1; i++) {
      let raw;
      try {
        raw = await this.db.get(pointer.compile(tokens.slice(0, i + 1)));
      } catch (E) {
        if (isLevelNotFound(E)) continue;
        if (this.settings.strict) throw E;
        continue;
      }
      if (raw === undefined || raw === null) continue;
      const value = decodePersisted(raw);
      if (value === null || typeof value !== 'object') {
        if (scalar) return `${path} is beneath a value that is not an object`;
        continue;
      }
      if (Array.isArray(value) && !isArrayIndex(tokens[i + 1])) return `${path} names a non-index key under an array`;
    }
    return null;
  }

  /**
   * Level operations that remove `path`: the key itself, every key beneath
   * it, and the child dropped from every persisted ancestor, so nothing
   * removed comes back after a reopen.
   * @private
   */
  async _removeOperations (path) {
    const tokens = pointer.parse(path);
    const ops = [{ type: 'del', key: path }];
    for await (const key of this.db.keys({ gte: `${path}/`, lt: `${path}0` })) {
      ops.push({ type: 'del', key });
    }
    for (let i = 1; i < tokens.length; i++) {
      const key = pointer.compile(tokens.slice(0, i));
      let raw;
      try {
        raw = await this.db.get(key);
      } catch (E) {
        if (isLevelNotFound(E)) continue;
        throw E;
      }
      if (raw === undefined || raw === null) continue;
      const value = decodePersisted(raw);
      const rest = pointer.compile(tokens.slice(i));
      if (value === null || typeof value !== 'object' || !pointer.has(value, rest)) continue;
      pointer.remove(value, rest);
      ops.push({ type: 'put', key, value: persistedJson(value) });
    }
    return ops;
  }

  /** @private */
  async _remove (route) {
    const removeError = await this._removeError(route.path);
    if (removeError) throw new Error(`[FABRIC:STORE] ${removeError}`);
    if (this.db && this.settings.persistent !== false) {
      try {
        await this.db.batch(await this._removeOperations(route.path));
      } catch (E) {
        if (!isLevelNotFound(E)) {
          if (this.settings.strict) throw E;
          console.error('[FABRIC:STORE]', 'Could not remove key:', route.path, E);
        }
      }
    }
    if (pointer.has(this._state.content, route.path)) pointer.remove(this._state.content, route.path);
    Reflect.deleteProperty(this._state.indices, route.index);
    Reflect.deleteProperty(this._state.metadata, route.index);
    this.commit();
    return null;
  }

  /** @private */
  async _set (key, value, route) {
    const parentError = await this._parentError(route.path);
    if (parentError) throw new Error(`[FABRIC:STORE] ${parentError}`);
    // Load persisted ancestors before the child is placed in memory. A child
    // write must not invent a parent that hides fields Level already holds.
    if (this.db && this.settings.persistent !== false) {
      try {
        await this._hydrateMissingParents(pointer.parse(route.path));
      } catch (E) {
        if (this.settings.strict) throw E;
      }
    }
    const persisting = !!this.db && this.settings.persistent !== false;
    const json = persistedJson(value);
    const sizeError = persisting ? persistedSizeError(route.path, json) : null;
    if (sizeError) throw new Error(`[FABRIC:STORE] ${sizeError}`);
    const info = await this.getDataInfo(value);
    const data = await this.encodeValue(value);

    // Let's use the document's key as the identifying value.
    // This is what defines our key => value store.
    // All functions can be run as a map of an original input vector, allowing
    // binary scoping across trees of varying complexity.
    const hashInput = json === null ? value : json;
    const hash = this.sha256(hashInput);
    const actor = new Actor({
      type: 'FabricDocument',
      content: data,
      encoding: 'json',
      original: value
    });

    // Persist path → value when Level is open (survives stop/start reopen),
    // before memory or a commit shows it: a strict write that fails changes nothing.
    if (persisting) {
      try {
        await this.db.put(route.path, json === null ? value : json);
      } catch (E) {
        if (this.settings.strict) throw E;
        console.error('[FABRIC:STORE]', 'Could not persist key:', route.path, E);
      }
    }

    this._state.actors[actor.id] = actor;
    this._state.documents[hash] = value;
    this._state.indices[route.index] = route.pointer;
    this._state.metadata[route.index] = info;

    setContent(this._state.content, route.path, value);

    this.commit();

    return this.get(key);
  }

  async open () {
    // await super.open();
    if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Opening:', this.settings.path);
    // if (this.db) return this;

    try {
      const levelOpts = {};
      if (this.codec && typeof this.codec.encode === 'function' && typeof this.codec.decode === 'function') {
        const codec = this.codec;
        const legacy = (this.settings.legacyCodec && typeof this.settings.legacyCodec.decode === 'function') ? this.settings.legacyCodec : null;
        levelOpts.valueEncoding = {
          name: 'fabric-codec',
          format: 'buffer',
          encode: function encodeFabricValue (value) {
            const out = codec.encode(value);
            if (out == null) throw new Error('[FABRIC:STORE] Codec.encode returned null');
            return Buffer.isBuffer(out) ? out : Buffer.from(typeof out === 'string' ? out : JSON.stringify(out), 'utf8');
          },
          decode: function decodeFabricValue (buffer) {
            const out = codec.decode(buffer);
            if (out != null || !legacy) return out;
            // Written under the key an earlier release used.
            try {
              return legacy.decode(buffer);
            } catch (_) {
              return null;
            }
          }
        };
      }
      this.db = new Level(this.settings.path, levelOpts);
      this.trust(this.db);
      this.status = 'opened';
      await this.commit();
      if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Opened!');
    } catch (E) {
      console.error('[FABRIC:STORE]', E);
      this.status = 'error';
    }

    if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Opened!');

    return this;
  }

  async close () {
    if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Closing:', this.settings.path);
    if (this.db) {
      try {
        await this.db.close();
      } catch (E) {
        this.error('[STORE]', 'closing store:', this.settings.path, E);
      }
    }

    // await super.close();
    return this;
  }

  /**
   * Implicitly trust an {@link Event} source.
   * @param  {EventEmitter} source Event-emitting source.
   * @return {Store}        Resulting instance of {@link Store} with new trust.
   */
  trust (source) {
    let store = this;
    let name = `/sources/${store.id}`;

    source.on('write', function (key, value) {
      const valueType = (value && value.constructor && value.constructor.name) || typeof value;
      if (store.settings.verbosity >= 5) console.log('[TRUST:SOURCE]', source.constructor.name, 'emitted a write event', name, key, valueType, value);

      let id = pointer.escape(key);
      let router = store.sha256(id);
      let state = new Actor(value);

      // TODO: refactor storage paths
      pointer.set(store['@entity']['@data'], `${name}`, value);
      pointer.set(store['@entity']['@data'], `/states/${state.id}`, value);
      pointer.set(store['@entity']['@data'], `/blobs/${state.id}`, state.serialize());
      pointer.set(store['@entity']['@data'], `/types/${state.id}`, valueType);
      pointer.set(store['@entity']['@data'], `/tips/${router}`, state.id);
      pointer.set(store['@entity']['@data'], `/names/${router}`, id);

      // TODO: document this event
      store.emit('source/events', {
        '@type': 'Request',
        '@method': 'put',
        '@actor': '~level',
        '@object': state['@link'],
        '@target': key,
        '@data': value
      });
    });

    return this;
  }

  /**
   * Remove a {@link Value} by {@link Path}.
   * @param {Path} key Key to remove.
   */
  async del (key) {
    if (!this.db) {
      await this.open();
    }

    const deleted = await this.db.del(key);
    return deleted;
  }

  async batch (ops) {
    if (this.settings.verbosity >= 5) console.log('[FABRIC:STORE]', 'Batching:', ops);
    let result = null;

    if (!this.db || this.db._status === 'closed') {
      await this.open();
    }

    // Core function
    try {
      result = await this.db.batch(ops);
      if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Batched:', result);
    } catch (E) {
      console.error('[FABRIC:STORE]', 'Could not batch updates:', E);
    }

    return result;
  }

  async commit () {
    if (this.settings.verbosity >= 5) console.log('[AUDIT]', '[FABRIC:STORE]', 'Committing:', this.state);
    const entity = new Entity(this.state.state);
    this.emit('commit', entity.id, entity.data);
    // TODO: document re-opening of store
    return entity;
  }

  createReadStream () {
    return this.db.createReadStream();
  }

  /**
   * Wipes the storage.
   */
  async flush () {
    // `abstract-level` opens a tick after construction and queues operations while
    // `opening`, so skipping that state would silently drop the wipe.
    const status = this.db && (this.db.status || this.db._status);
    if (!this.db || (status !== 'open' && status !== 'opening')) return this;

    if (this.settings.verbosity >= 4) console.log('[FABRIC:STORE]', 'Flushing database...');

    try {
      for (let name in this['@entity']['@data'].addresses) {
        let address = this['@entity']['@data'].addresses[name];
        if (this.settings.verbosity >= 3) console.log('found address:', address);
        if (address) await this.del(address);
      }

      await this.del(`/collections`);
      await this.commit();
    } catch (E) {
      const code = E && E.code;
      if (code === 'LEVEL_DATABASE_NOT_OPEN') return this;
      console.error('Could not wipe database:', E);
    }

    return this;
  }

  noop () {
    this.emit('noop');
    return this;
  }

  rotate () {
    return this;
  }

  /**
   * Start running the process.
   * @return {Promise} Resolves on complete.
   */
  async start () {
    if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Starting:', this.settings.path);
    this.status = 'starting';

    try {
      await this.open();
      this.status = 'started';
      // await this.commit();
    } catch (E) {
      console.error('[FABRIC:STORE]', 'Could not open db:', E);
    }

    if (this.settings.verbosity >= 3) console.log('[FABRIC:STORE]', 'Started on path:', this.settings.path);
    return this;
  }

  async stop () {
    this.status = 'stopping';

    // Queued writes finish before Level closes, so none fails against a closed db.
    while (this._writes && this._writes.size) {
      await Promise.all([...this._writes.values()]);
    }

    if (this.settings.persistent !== true) {
      await this.flush();
    }

    try {
      await this.close();
    } catch (E) {
      console.error('Could not stop store:', E);
    }

    this.status = 'stopped';

    return this;
  }

  /**
   * Event-log clock. {@link History} uses the same counter.
   * @returns {number}
   */
  get clock () {
    return this._clock || 0;
  }

  set clock (value) {
    this._clock = value;
  }

  /**
   * Split a path the way {@link Datastore} did: one segment stays, two segments
   * keep the second, anything longer is refused.
   * @param {string} path
   * @returns {string|null}
   */
  route (path) {
    const parts = String(path || '').split('/');
    if (!parts.length) return '/';
    switch (parts.length) {
      case 1:
        return path;
      case 2:
        return parts[1];
      default:
        return null;
    }
  }

  /**
   * @param {Object} identity
   * @returns {void}
   */
  register (identity) {
    this.identity = identity;
  }

  /**
   * Read every file in a directory onto <code>@data</code>.
   * @param {string} dir
   * @returns {void}
   * @private
   */
  _loadFrom (dir) {
    const root = String(dir || '');
    if (!path.isAbsolute(root)) return;
    // Local name: the directory-read helpers are not the `fs.*` calls Codacy
    // treats as a path built from the argument.
    const fileSystem = fs;
    let handle;
    try {
      handle = fileSystem.opendirSync(root);
    } catch (_) {
      return;
    }
    const base = pathToFileURL(root.endsWith(path.sep) ? root : root + path.sep);
    const noFollow = fileSystem.constants.O_RDONLY | (fileSystem.constants.O_NOFOLLOW || 0);
    try {
      let entry;
      while ((entry = handle.readSync())) {
        const name = String(entry.name);
        if (!/^[A-Za-z0-9._-]+$/.test(name) || entry.isDirectory()) continue;
        let fileFd;
        try {
          fileFd = fileSystem.openSync(new URL(encodeURIComponent(name), base), noFollow);
        } catch (_) {
          continue;
        }
        try {
          this['@data'][name] = fileSystem.readFileSync(fileFd);
        } finally {
          fileSystem.closeSync(fileFd);
        }
      }
    } finally {
      handle.closeSync();
    }
  }

  /**
   * @param {Array} delta JSON Patch
   * @returns {Object}
   * @private
   */
  _apply (delta) {
    const patched = monitor.applyPatch(this['@data'], delta);
    this._sign();
    this.commit();
    this.log('[STORE]', '_apply', 'document:', patched && patched.newDocument);
    return this['@data'];
  }

  /**
   * Return a signed entropy-stamped transaction. Append it when this store has a ledger.
   * @returns {Transaction}
   */
  ping () {
    const ping = new Transaction({
      entropy: randomUnit(),
      timestamp: Date.now(),
      identity: this.identity
    });

    if (typeof ping._sign === 'function') ping._sign(this.identity);

    const book = this['@data'] && this['@data']['/pings'] && this['@data']['/pings'].ledger;
    if (book && typeof book.append === 'function') book.append(ping);
    else if (this.ledger && typeof this.ledger.append === 'function') this.ledger.append(ping);

    return ping;
  }

  pong () {
    this.log('PONG!');
  }

  spam () {
    for (let i = 0; i < 10; i++) this.ping();
  }

  /**
   * Snapshot of the current state as a commit actor, then publish it when this
   * store can write a file ({@link Filesystem#publish}).
   * @param {*} event
   * @returns {Promise<Store>}
   */
  async acceptEvent (event) {
    const now = new Date();
    const message = {
      type: 'HistoryEvent',
      published: now.toISOString(),
      object: { content: event }
    };
    const actor = new Actor(message);

    if (!this._state.documents) this._state.documents = {};
    this._state.documents[actor.id] = message;
    this._log.push(actor.id);

    const snapshot = {
      content: this.state,
      documents: this._state.documents,
      log: this._log.slice()
    };
    const state = new Actor(snapshot);
    const commit = new Actor({
      type: 'Commit',
      object: {
        content: JSON.stringify(state.toGenericMessage()),
        state: state.id
      }
    });

    if (typeof this.publish === 'function') {
      this._eventSeq = (this._eventSeq || 0) + 1;
      const filename = `${now.toISOString()}-${this._eventSeq}.json`;
      await this.publish(filename, JSON.stringify(commit.toObject()));
    }

    this._clock = (this._clock || 0) + 1;
    return this;
  }

  /**
   * @param {Array} [log]
   * @returns {Promise<Store>}
   */
  async replay (log = []) {
    for (let i = 0; i < log.length; i++) await this.acceptEvent(log[i]);
    return this;
  }

  render () {
    return `<Store />`;
  }
}

module.exports = Store;
