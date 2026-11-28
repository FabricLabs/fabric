'use strict';

const { tryParsePersistedJson } = require('../functions/wireJson');

// Dependencies
const fs = require('fs');
const path = require('path');
const mkdirp = require('mkdirp');
//const chokidar = require('chokidar');

// Fabric Types
const Actor = require('./actor');
const Hash256 = require('./hash256');
const Key = require('./key');
const Store = require('./store');
const Tree = require('./tree');

// Event records live beside user content so a key named documents stays the
// caller's value. Older STATE files stored them on the content object.
const EVENT_ENVELOPE = 'fabricEvents';

function isEventMap (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const names = Object.keys(value);
  if (!names.length) return false;
  for (let i = 0; i < names.length; i++) {
    const row = value[names[i]];
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string') return false;
  }
  return true;
}

function liftFilesystemEvents (loaded) {
  const content = Object.assign({}, loaded);
  let documents = null;
  let log = null;
  const envelope = content[EVENT_ENVELOPE];
  if (envelope && typeof envelope === 'object' && !Array.isArray(envelope)) {
    if (isEventMap(envelope.documents)) documents = envelope.documents;
    if (Array.isArray(envelope.log)) log = envelope.log.slice();
    delete content[EVENT_ENVELOPE];
  } else if (Array.isArray(content.log) && isEventMap(content.documents)) {
    documents = content.documents;
    log = content.log.slice();
    delete content.documents;
    delete content.log;
  }
  return { content, documents, log };
}

/**
 * A {@link Store} whose engine is a directory. Level stays closed.
 * Path containment, publish, and the <code>.fabric</code> STATE file stay here.
 */
class Filesystem extends Store {
  /**
   * Synchronize a store with a local filesystem.
   * @param {Object} [settings] Configuration for the Fabric filesystem.
   * @param {string} [settings.path] Path of the local filesystem.
   * @param {Object} [settings.key] Signing key for the filesystem.
   * @returns {Filesystem} Instance of the Fabric filesystem.
   */
  constructor (settings = {}) {
    super(Object.assign({
      name: '@fabric/filesystem',
      type: 'disk',
      encoding: 'utf8',
      path: './',
      key: null,
      persistent: true
    }, settings));

    // Ensure path is absolute. Disk stores do not open Level.
    this.settings.path = path.resolve(this.settings.path);

    // Initialize signing key
    this.key = this.settings.key ? new Key(this.settings.key) : new Key();
    this.pubkey = this.key.pubkey;

    this.tree = new Tree({
      leaves: []
    });

    this._state = {
      actors: {},
      content: {
        files: [],
        parent: null,
        status: 'INITIALIZED'
      },
      documents: {},
      metadata: {},
      indices: {}
    };

    return this;
  }

  get path () {
    return this.settings.path;
  }

  get hashes () {
    const self = this;
    return self.files.map(f => {
      const content = self.readFile(f);
      if (!content) return null;
      return Hash256.digest(content);
    }).filter(hash => hash !== null);
  }

  get files () {
    return this.ls().filter(file => file !== '.fabric');
  }

  get leaves () {
    const self = this;
    return self.files.map(f => {
      const content = self.readFile(f);
      if (!content) return null;
      const hash = Hash256.digest(content);
      const key = [f, hash].join(':');
      return Hash256.digest(key);
    }).filter(leaf => leaf !== null);
  }

  get documents () {
    return this._state.documents;
  }

  /**
   * Lexical containment: `name` resolves under this store root.
   * @param {string} name
   * @returns {string|null}
   * @private
   */
  _resolveContained (name) {
    const base = path.resolve(this.path);
    const file = path.resolve(base, String(name || ''));
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    if (file === base || file.startsWith(prefix)) return file;
    return null;
  }

  /**
   * @param {string} candidate
   * @returns {boolean}
   * @private
   */
  _isInsideRoot (candidate) {
    const base = path.resolve(this.path);
    const resolved = path.resolve(candidate);
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    return resolved === base || resolved.startsWith(prefix);
  }

  /**
   * Realpath of the nearest existing ancestor must stay under the store root
   * (intermediate directory symlinks that escape are refused).
   * @param {string} file
   * @returns {boolean}
   * @private
   */
  _parentTreeContained (file) {
    let cur = path.dirname(file);
    const root = path.resolve(this.path);
    for (;;) {
      if (!this._isInsideRoot(cur) && cur !== root) return false;
      try {
        if (fs.existsSync(cur)) {
          return this._isInsideRoot(fs.realpathSync(cur));
        }
      } catch {
        return false;
      }
      const next = path.dirname(cur);
      if (next === cur) return this._isInsideRoot(root);
      cur = next;
    }
  }

  /**
   * Refuse a final-component symlink (`O_NOFOLLOW`). Missing path is allowed
   * unless `mustExist`.
   * @param {string} file
   * @param {object} [opts]
   * @param {boolean} [opts.mustExist]
   * @returns {string|null}
   * @private
   */
  _nofollowContained (file, opts = {}) {
    if (!this._parentTreeContained(file)) return null;
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) return null;
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        if (opts.mustExist) return null;
        return file;
      }
      return null;
    }
    return file;
  }

  delete (name) {
    const file = this._resolveContained(name);
    if (!file || !this._parentTreeContained(file)) return false;
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(file);
      else if (st.isDirectory()) return false;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return false;
    }
    return true;
  }

  /**
   * Get the list of files.
   * @returns {Array} List of files.
   */
  ls () {
    return this._state.content.files;
  }

  touch (path) {
    if (!fs.existsSync(path)) {
      const time = new Date();

      try {
        fs.utimesSync(path, time, time);
      } catch {
        fs.closeSync(fs.openSync(path, 'w'));
      }
    }

    return true;
  }

  touchDir (path) {
    if (!fs.existsSync(path)) mkdirp.sync(path);
    return true;
  }

  /**
   * Read a file by name.
   * @param {String} name Name of the file to read.
   * @returns {Buffer} Contents of the file.
   */
  readFile (name) {
    const file = this._resolveContained(name);
    if (!file) return null;
    const safe = this._nofollowContained(file, { mustExist: true });
    if (!safe) return null;

    try {
      const st = fs.lstatSync(safe);
      if (!st.isFile()) return null;
      return fs.readFileSync(safe);
    } catch {
      return null;
    }
  }

  /**
   * Write a file by name.
   * @param {String} name Name of the file to write.
   * @param {Buffer} content Content of the file.
   * @returns {Boolean} `true` if the write succeeded, `false` if it did not.
   */
  writeFile (name, content) {
    const file = this._resolveContained(name);
    if (!file) {
      const msg = `Could not write file ${name}: path escapes filesystem root`;
      if (this.listenerCount('error') > 0) this.emit('error', msg);
      else this.emit('warning', msg);
      return false;
    }

    const safe = this._nofollowContained(file);
    if (!safe) {
      const msg = `Could not write file ${name}: path escapes filesystem root or is a symlink`;
      if (this.listenerCount('error') > 0) this.emit('error', msg);
      else this.emit('warning', msg);
      return false;
    }

    try {
      const parentDir = path.dirname(safe);
      if (!fs.existsSync(parentDir)) {
        mkdirp.sync(parentDir);
      }

      const follow = fs.constants.O_NOFOLLOW || 0;
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | follow;
      const fd = fs.openSync(safe, flags);
      try {
        fs.writeFileSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }

      this._handleDiskChange('change', name);

      return true;
    } catch (exception) {
      const msg = `Could not write file ${name}: ${exception}`;
      if (this.listenerCount('error') > 0) this.emit('error', msg);
      else this.emit('warning', msg);
      return false;
    }
  }

  _handleDiskChange (type, filename) {
    this.emit('file:update', {
      name: filename,
      type: type
    });

    // TODO: only sync changed files
    // this._loadFromDisk();

    return this;
  }

  /**
   * Load Filesystem state from disk.
   * @returns {Promise} Resolves with Filesystem instance.
   */
  _loadFromDisk () {
    return new Promise((resolve, reject) => {
      try {
        // Check for STATE file in .fabric directory
        const statePath = path.join(this.path, '.fabric', 'STATE');
        if (fs.existsSync(statePath)) {
          const stateHex = fs.readFileSync(statePath, 'utf8').trim();
          if (stateHex.length > 0) {
            try {
              const stateBuffer = Buffer.from(stateHex, 'hex');
              const stateStr = stateBuffer.toString('utf8');
              if (stateStr.length > 0) {
                const pr = tryParsePersistedJson(stateStr);
                if (!pr.ok) throw pr.error;
                if (pr.value && typeof pr.value === 'object' && !Array.isArray(pr.value)) {
                  const lifted = liftFilesystemEvents(pr.value);
                  this._state.content = lifted.content;
                  if (lifted.documents) this._state.documents = lifted.documents;
                  if (lifted.log) this._log = lifted.log;
                } else {
                  this._state.content = pr.value;
                }
              }
            } catch (parseErr) {
              // STATE file is empty, truncated, or corrupted; use default state
              if (this.settings.debug) {
                console.debug('[FILESYSTEM]', 'STATE file invalid, using default:', parseErr.message);
              }
            }
          }
        }

        const files = fs.readdirSync(this.path);
        if (!this._state.content || typeof this._state.content !== 'object' || Array.isArray(this._state.content)) {
          this._state.content = {};
        }
        this._state.content.files = files.filter(file => file !== '.fabric');
        this.commit();

        resolve(this);
      } catch (exception) {
        this.emit('error', exception);
        reject(exception);
      }
    });
  }

  async ingest (document, _name = null) {
    if (typeof document !== 'string') {
      document = JSON.stringify(document);
    }

    const actor = new Actor(document);

    return {
      id: actor.id
    };
  }

  /**
   * Remember a published path in the top-level file list without re-reading the tree.
   * Nested paths only add the first segment (same as `readdir` of `this.path`).
   * @param {string} name
   * @returns {void}
   */
  _notePublishedName (name) {
    const resolved = this._resolveContained(name);
    if (!resolved) return;
    const rel = path.relative(this.path, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const top = rel.split(path.sep).filter(Boolean)[0];
    if (!top || top === '.fabric') return;
    if (!Array.isArray(this._state.content.files)) this._state.content.files = [];
    const files = this._state.content.files;
    if (!files.includes(top)) {
      files.push(top);
      files.sort();
    }
  }

  async publish (name, document) {
    const content = typeof document === 'string' ? document : JSON.stringify(document, null, '  ');
    const actor = new Actor(document);
    const hash = Hash256.digest(content);

    if (!this.writeFile(name, content)) {
      throw new Error(`Could not publish ${name}`);
    }
    this._notePublishedName(name);

    return {
      id: actor.id,
      document: hash
    };
  }

  async start () {
    if (this.settings.debug) console.debug('[FILESYSTEM]', 'Starting filesystem:', this.path);
    if (!this._state.content || typeof this._state.content !== 'object') this._state.content = {};
    this._state.content.status = 'STARTING';

    // Create .fabric directory
    const fabricPath = path.join(this.path, '.fabric');
    this.touchDir(fabricPath);

    this.touchDir(this.path); // ensure exists

    // Load from disk
    await this._loadFromDisk();

    // Watch for changes in the filesystem
    /* chokidar.watch(this.path, {
      ignoreInitial: true,
      persistent: false,
      ignored: /(^|[/\\])\.fabric([/\\]|$)/ // ignore .fabric directory
    }).on('all', (event, filePath) => {
      this._handleDiskChange(event, filePath);
    }); */

    this._state.content.status = 'STARTED';
    this.commit();

    return this;
  }

  async stop () {
    this.commit();
    return this;
  }

  /**
   * Synchronize state from the local filesystem.
   * @returns {Filesystem} Instance of the Fabric filesystem.
   */
  async synchronize () {
    await this._loadFromDisk();
    this.commit();
    return this;
  }

  async addToChain (message) {
    if (!message) throw new Error('Message is required');

    // Convert message to buffer
    const buffer = message.toBuffer();

    // Convert buffer to hex
    const hex = buffer.toString('hex');

    // Write hex to CHAIN in .fabric directory
    const chainPath = path.join(this.path, '.fabric', 'CHAIN');
    const result = await this.writeFile(chainPath, hex);

    if (!result) {
      this.emit('error', 'Failed to write message to chain');
      return false;
    }

    this.emit('chain:update', {
      message: message,
      hex: hex
    });

    return true;
  }

  commit () {
    const content = Object.assign({}, this._state.content || {});
    delete content[EVENT_ENVELOPE];
    const documents = this._state.documents;
    const log = Array.isArray(this._log) ? this._log.slice() : [];
    const hasEvents = (documents && Object.keys(documents).length) || log.length;
    if (hasEvents) {
      content[EVENT_ENVELOPE] = {
        documents: documents || {},
        log
      };
    }
    const serialized = JSON.stringify(content);

    // Write state to STATE file using absolute path
    const statePath = path.resolve(this.path, '.fabric', 'STATE');
    const stateHex = Buffer.from(serialized).toString('hex');
    this.writeFile(statePath, stateHex);
    this.writeFile(statePath + '.json', serialized);

    // Local record of the write (never sent to peers): the state digest,
    // signed when the key can sign.
    const id = Hash256.digest(serialized);
    const commit = { type: 'COMMIT', id, state: serialized, signatures: [] };
    if (this.key && this.key.xprv) {
      commit.signatures.push(this.key.sign(Buffer.from(id, 'hex')));
    }

    this.emit('commit', commit);
  }

  /**
   * Synchronize the filesystem with the local state.
   * @returns {Promise} Resolves with Filesystem instance.
   */
  sync () {
    return new Promise((resolve, reject) => {
      try {
        this.synchronize().then(() => {
          resolve(this);
        });
      } catch (exception) {
        this.emit('error', exception);
        reject(exception);
      }
    });
  }
}

module.exports = Filesystem;
