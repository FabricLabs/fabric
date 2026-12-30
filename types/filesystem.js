'use strict';

// Dependencies
const fs = require('fs');
const path = require('path');
const mkdirp = require('mkdirp');
//const chokidar = require('chokidar');

// Fabric Types
const Actor = require('./actor');
const Hash256 = require('./hash256');
const Key = require('./key');
const Message = require('./message');
const Store = require('./store');
const Tree = require('./tree');
const { indexPath, normalizeRate } = require('./directory');

const ZERO_ROOT = Buffer.alloc(32);

/**
 * Counted list of event id, type, and content. Not JSON.
 * @param {Object} documents
 * @param {string[]} log
 * @returns {Buffer}
 * @private
 */
function encodeEventLog (documents, log) {
  const ids = Array.isArray(log) ? log : [];
  const parts = [Buffer.alloc(4)];
  parts[0].writeUInt32BE(ids.length, 0);
  for (let i = 0; i < ids.length; i++) {
    const id = String(ids[i]);
    const row = documents && documents[id] ? documents[id] : {};
    const type = row && typeof row.type === 'string' ? row.type : '';
    const content = row && row.object && typeof row.object.content === 'string'
      ? row.object.content
      : '';
    for (const text of [id, type, content]) {
      const raw = Buffer.from(text, 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(raw.length, 0);
      parts.push(len, raw);
    }
  }
  return Buffer.concat(parts);
}

/**
 * @param {Buffer} buffer
 * @returns {{ documents: Object, log: string[] }|null}
 * @private
 */
function decodeEventLog (buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (buf.length < 4) return { documents: {}, log: [] };
  const count = buf.readUInt32BE(0);
  const documents = {};
  const log = [];
  let offset = 4;
  for (let i = 0; i < count; i++) {
    const fields = [];
    for (let f = 0; f < 3; f++) {
      if (offset + 4 > buf.length) return null;
      const len = buf.readUInt32BE(offset);
      offset += 4;
      if (offset + len > buf.length) return null;
      fields.push(buf.subarray(offset, offset + len).toString('utf8'));
      offset += len;
    }
    const row = { type: fields[1] };
    if (fields[2]) row.object = { content: fields[2] };
    documents[fields[0]] = row;
    log.push(fields[0]);
  }
  return { documents, log };
}

/**
 * @param {Buffer} root
 * @returns {boolean}
 * @private
 */
function rootIsZero (root) {
  return !root || !Buffer.isBuffer(root) || root.length !== 32 || root.equals(ZERO_ROOT);
}

/**
 * A {@link Store} whose engine is a directory of raw files. Level stays closed.
 * <code>.fabric/STATE</code> is the hex of a signed <code>P2P_STATE_COMMITTMENT</code>.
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

    // Absolute, and the real path when the directory already exists, so a
    // symlinked parent (`/var` → `/private/var`) still contains its own files.
    let root = path.resolve(this.settings.path);
    try {
      if (fs.existsSync(root)) root = fs.realpathSync(root);
    } catch (_) { /* keep the resolved path */ }
    this.settings.path = root;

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
    this._log = [];
    this._stagedRoot = null;
    this._stagedPath = '';
    this._stagedName = '';
    this._stagedRate = 0;
    this._stagedChunk = 0;
    this._stagedMax = 0;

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
    const chunk = Buffer.allocUnsafe(64 * 1024);
    return this.files.map(f => {
      const resolved = this._resolveContained(f);
      const safe = resolved && this._nofollowContained(resolved, { mustExist: true });
      if (!safe) return null;
      let fd;
      let hash;
      try {
        if (!fs.lstatSync(safe).isFile()) return null;
        fd = fs.openSync(safe, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const digest = require('crypto').createHash('sha256');
        let count;
        while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) digest.update(chunk.subarray(0, count));
        hash = digest.digest('hex');
      } catch {
        return null;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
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
        this._applyStateMessage(this._readStateMessage());
        if (!fs.existsSync(this.path)) this.touchDir(this.path);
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

  /**
   * Hex text of the signed state message, or null when the file is missing
   * or is not that message (including an older hex-of-JSON state).
   * @returns {Message|null}
   * @private
   */
  _readStateMessage () {
    const statePath = path.join(this.path, '.fabric', 'STATE');
    if (!fs.existsSync(statePath)) return null;
    try {
      const text = fs.readFileSync(statePath, 'utf8').trim();
      if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) return null;
      const message = Message.fromBuffer(Buffer.from(text, 'hex'));
      const code = message && message.raw && message.raw.type && message.raw.type.readUInt32BE(0);
      if (!message || Message.canonicalTypeName(code) !== 'P2P_STATE_COMMITTMENT') return null;
      const fields = message.toFields();
      if (!fields) return null;
      message._filesystemFields = fields;
      return message;
    } catch (err) {
      if (this.settings.debug) {
        console.debug('[FILESYSTEM]', 'STATE is not a state message:', err.message);
      }
      return null;
    }
  }

  /**
   * @param {Message|null} message
   * @private
   */
  _applyStateMessage (message) {
    this._stagedRoot = null;
    this._stagedPath = '';
    this._stagedName = '';
    this._stagedRate = 0;
    this._stagedChunk = 0;
    this._stagedMax = 0;
    this._state.documents = {};
    this._log = [];
    if (!message) return;
    const fields = message._filesystemFields;
    if (!rootIsZero(fields.directoryRoot)) {
      this._stagedRoot = fields.directoryRoot.toString('hex');
      this._stagedPath = typeof fields.stagedPath === 'string' ? fields.stagedPath : '';
      this._stagedName = typeof fields.stagedName === 'string' ? fields.stagedName : '';
    }
    const rate = typeof fields.rateSats === 'bigint' ? Number(fields.rateSats) : Number(fields.rateSats) || 0;
    this._stagedRate = Number.isSafeInteger(rate) && rate >= 0 ? rate : 0;
    this._stagedChunk = Number(fields.chunkBytes) || 0;
    this._stagedMax = Number(fields.maxDocumentBytes) || 0;
    const events = decodeEventLog(fields.eventLog);
    if (!events) return;
    this._state.documents = events.documents;
    this._log = events.log;
  }

  /**
   * 32-byte root over the current file leaves. Empty when the tree has no files.
   * @returns {Buffer}
   */
  treeRoot () {
    const leaves = this.leaves.slice().sort();
    if (!leaves.length) return Buffer.alloc(32);
    return Buffer.from(Hash256.digest(leaves.join('\n')), 'hex');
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
    if (typeof document !== 'string' && !Buffer.isBuffer(document)) {
      throw new Error('Filesystem.publish writes raw bytes');
    }
    const raw = Buffer.isBuffer(document) ? document : Buffer.from(document, 'utf8');
    if (!this.writeFile(name, document)) {
      throw new Error(`Could not publish ${name}`);
    }
    this._notePublishedName(name);
    const hash = Hash256.digest(raw);
    return { id: hash, document: hash };
  }

  async start () {
    if (this.settings.debug) console.debug('[FILESYSTEM]', 'Starting filesystem:', this.path);
    if (!this._state.content || typeof this._state.content !== 'object') this._state.content = {};
    this._state.content.status = 'STARTING';

    // Create .fabric directory
    const fabricPath = path.join(this.path, '.fabric');
    this.touchDir(fabricPath);

    this.touchDir(this.path); // ensure exists

    this.settings.path = fs.realpathSync(this.path);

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
    const directoryRoot = this._stagedRoot
      ? Buffer.from(this._stagedRoot, 'hex')
      : Buffer.alloc(32);
    const message = Message.fromFields('P2P_STATE_COMMITTMENT', {
      treeRoot: this.treeRoot(),
      directoryRoot,
      rateSats: this._stagedRate || 0,
      chunkBytes: this._stagedChunk || 0,
      maxDocumentBytes: this._stagedMax || 0,
      stagedPath: this._stagedPath || '',
      stagedName: this._stagedName || '',
      eventLog: encodeEventLog(this._state.documents, this._log)
    });
    message.signWithKey(this.key);
    const raw = message.toBuffer();
    const hex = raw.toString('hex');
    const statePath = path.resolve(this.path, '.fabric', 'STATE');
    this.touchDir(path.dirname(statePath));
    if (!this.writeFile(statePath, hex + '\n')) {
      throw new Error('Could not write filesystem state');
    }
    const jsonPath = statePath + '.json';
    if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    this.emit('commit', {
      type: 'P2P_STATE_COMMITTMENT',
      id: Hash256.digest(raw),
      state: hex
    });
  }

  /**
   * Copy raw bytes into this filesystem. Symlinks are refused.
   * @param {string} from absolute source
   * @param {string} rel destination relative to the filesystem root
   * @private
   */
  _copyRaw (from, rel) {
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) throw new Error('refusing to follow a symlink');
    if (stat.isFile()) {
      if (!this.writeFile(rel, fs.readFileSync(from))) {
        throw new Error(`Could not copy ${rel}`);
      }
      return;
    }
    if (!stat.isDirectory()) throw new Error(`${rel} is not a file or directory`);
    const dest = this._resolveContained(rel);
    if (!dest || !this._nofollowContained(dest)) throw new Error('path escapes filesystem root');
    mkdirp.sync(dest);
    const names = fs.readdirSync(from);
    for (let i = 0; i < names.length; i++) {
      if (names[i] === '.fabric') continue;
      this._copyRaw(path.join(from, names[i]), path.join(rel, names[i]));
    }
  }

  /**
   * Stage a file or directory into the state message. Bytes already inside
   * this filesystem stay where they are. The Directory root is committed;
   * chunk rows are rebuilt from the files by {@link Filesystem#staged}.
   * @param {string} target
   * @param {Object} [opts]
   * @param {number} [opts.rateSats] sats per Fabric chunk
   * @param {string} [opts.directoryName]
   * @param {number} [opts.chunkBytes]
   * @param {number} [opts.maxDocumentBytes]
   * @returns {Object} the indexed library
   */
  stage (target, opts = {}) {
    const lexical = path.resolve(String(target));
    const stat = fs.lstatSync(lexical);
    if (stat.isSymbolicLink()) throw new Error('refusing to follow a symlink');
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('stage target must be a file or directory');
    // The store root is a real path. Follow ancestors of an existing target so
    // `/var` → `/private/var` still compares as the same tree.
    let resolved = lexical;
    try {
      if (fs.existsSync(lexical)) resolved = fs.realpathSync(lexical);
    } catch (_) { /* keep the lexical path */ }
    const rate = normalizeRate(opts.rateSats);
    let rel;
    if (this._isInsideRoot(resolved)) {
      rel = path.relative(this.path, resolved);
      if (!rel) rel = '.';
    } else {
      rel = path.basename(resolved);
      const from = fs.realpathSync(resolved);
      const relative = path.relative(from, path.resolve(this.path, rel));
      if (stat.isDirectory() && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        throw new Error('refusing to copy a directory that contains this filesystem');
      }
      this._copyRaw(resolved, rel);
    }
    const stagedName = opts.directoryName || (rel === '.' ? path.basename(this.path) : path.basename(resolved));
    const full = rel === '.' ? this.path : path.resolve(this.path, rel);
    const library = indexPath(full, {
      directoryName: stagedName,
      rateSats: rate,
      chunkBytes: opts.chunkBytes,
      maxDocumentBytes: opts.maxDocumentBytes
    });
    this._notePublishedName(rel);
    this._stagedRoot = library.directory.merkleRootHex;
    this._stagedPath = rel;
    this._stagedName = stagedName;
    this._stagedRate = rate;
    this._stagedChunk = opts.chunkBytes ? Number(opts.chunkBytes) : 0;
    this._stagedMax = opts.maxDocumentBytes ? Number(opts.maxDocumentBytes) : 0;
    this.commit();
    return library;
  }

  /**
   * Rebuild the staged library from the raw files and check its root.
   * @returns {Object|null}
   */
  staged () {
    if (!this._stagedRoot) return null;
    const full = !this._stagedPath || this._stagedPath === '.'
      ? this.path
      : path.resolve(this.path, this._stagedPath);
    const library = indexPath(full, {
      directoryName: this._stagedName || undefined,
      rateSats: this._stagedRate,
      chunkBytes: this._stagedChunk || undefined,
      maxDocumentBytes: this._stagedMax || undefined
    });
    if (library.directory.merkleRootHex !== this._stagedRoot) {
      throw new Error('staged directory root does not match the state message');
    }
    return library;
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
