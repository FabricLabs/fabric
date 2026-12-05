'use strict';

/**
 * @fileoverview Chain — ledger of Bitcoin-shaped Blocks with consensus policy:
 *
 * - `pow` (default) — parent-linked playnet / Bitcoin-style Block + mempool.
 *   Every pow chain uses Bitcoin's proof-of-work function and comparison.
 * - `federation` — linear tip; Elements-style k-of-n block signatures (Beacon)
 * - `gossip` — content-addressed data blocks; merge = union by block id
 *
 * A sidechain is this chain of blocks. `document()` is the JSON encoding of
 * Fabric transitions carried on those blocks. `toBitcoin()` is the standard
 * encoding. JSON is not what the chain stores.
 *
 * @see docs/CHAIN.md
 * @see docs/DISTRIBUTED_EXECUTION.md
 */

const crypto = require('crypto');
const {
  MAX_TX_PER_BLOCK
} = require('../constants');

const monitor = require('fast-json-patch');

const Actor = require('./actor');
const Block = require('./block');
const Stack = require('./stack');
const State = require('./state');
const Transaction = require('./transaction');
const Tree = require('./tree');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const { stableStringify } = fabricCanonicalJson;

const CONSENSUS_POW = Block.CONSENSUS_POW;
const CONSENSUS_FEDERATION = Block.CONSENSUS_FEDERATION;
const CONSENSUS_GOSSIP = Block.CONSENSUS_GOSSIP;

/**
 * @deprecated Use CONSENSUS_*; aliases for one release.
 * @private
 */
const SEAL_BLOCK = 'block';
/** @private */
const SEAL_FEDERATION = CONSENSUS_FEDERATION;
/** @private */
const SEAL_GOSSIP = CONSENSUS_GOSSIP;

function eventId (args = {}) {
  const body = stableStringify({
    source: String(args.source || ''),
    kind: String(args.kind || ''),
    fields: args.fields && typeof args.fields === 'object' ? args.fields : {},
    timestamp: args.timestamp != null ? String(args.timestamp) : ''
  });
  return crypto.createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex').slice(0, 32);
}

function entryDigest (entry) {
  return Block.blockDigest({
    id: entry && entry.id,
    parent: entry && entry.parent,
    height: entry && (entry.height != null ? entry.height : entry.clock),
    type: entry && entry.type,
    data: entry && (entry.data !== undefined ? entry.data : entry.payload),
    author: entry && entry.author,
    federationWitness: entry && entry.federationWitness
  });
}

function signingStringForEntry (entry) {
  return Block.signingStringForBlock({
    id: entry && entry.id,
    parent: entry && entry.parent,
    height: entry && (entry.height != null ? entry.height : entry.clock),
    type: entry && entry.type,
    data: entry && (entry.data !== undefined ? entry.data : entry.payload),
    transactions: entry && entry.transactions,
    merkleRoot: entry && entry.merkleRoot,
    timestamp: entry && entry.timestamp,
    author: entry && entry.author,
    nonce: entry && entry.nonce,
    bits: entry && entry.bits
  });
}

function _normalizeConsensus (value) {
  if (value === CONSENSUS_FEDERATION || value === SEAL_FEDERATION) return CONSENSUS_FEDERATION;
  if (value === CONSENSUS_GOSSIP || value === SEAL_GOSSIP) return CONSENSUS_GOSSIP;
  if (value === CONSENSUS_POW || value === SEAL_BLOCK || value === 'block') return CONSENSUS_POW;
  return CONSENSUS_POW;
}

function _cloneRecord (rec) {
  return JSON.parse(JSON.stringify(rec));
}

function _recordFromInput (input, opts = {}) {
  if (input instanceof Block) return input.toRecord();
  if (input && typeof input === 'object') {
    const data = input.data !== undefined
      ? input.data
      : (input.payload !== undefined ? input.payload : (
        (input.type === 'BEACON_EPOCH' || input.type === 'SCEvent' || opts.type)
          ? (input.payload || {})
          : undefined
      ));
    if (data !== undefined || input.type === 'BEACON_EPOCH' || input.type === 'SCEvent' ||
        opts.type || input.federationWitness != null || opts.signWith) {
      const block = new Block({
        id: opts.id || input.id || null,
        parent: input.parent !== undefined ? input.parent : opts.parent,
        height: input.height != null ? input.height : (input.clock != null ? input.clock : opts.height),
        type: opts.type || input.type || 'Block',
        data: data !== undefined ? data : {},
        transactions: input.transactions || {},
        author: opts.author != null ? opts.author : input.author,
        signature: opts.signature != null ? opts.signature : input.signature,
        federationWitness: opts.federationWitness !== undefined
          ? opts.federationWitness
          : input.federationWitness,
        timestamp: input.timestamp,
        nonce: input.nonce,
        bits: input.bits,
        merkleRoot: input.merkleRoot
      });
      if (opts.signWith) block.sign(opts.signWith);
      return block.toRecord();
    }
  }
  const block = input instanceof Block ? input : new Block(input);
  return block.toRecord ? block.toRecord() : {
    id: block.id,
    parent: block.parent,
    height: block.height || 0,
    type: 'Block',
    data: {},
    transactions: block.transactions || {}
  };
}

function _sortGossipRecords (records) {
  return records.slice().sort((a, b) => {
    const ta = (a.data && (a.data.timestamp || a.data.ts)) || a.timestamp || '';
    const tb = (b.data && (b.data.timestamp || b.data.ts)) || b.timestamp || '';
    if (ta !== tb) return String(ta).localeCompare(String(tb));
    const ca = Number(a.height) || 0;
    const cb = Number(b.height) || 0;
    if (ca !== cb) return ca - cb;
    const aa = a.author || '';
    const ab = b.author || '';
    if (aa !== ab) return String(aa).localeCompare(String(ab));
    return String(a.id).localeCompare(String(b.id));
  });
}

function _relinkLinear (records) {
  let parent = null;
  const out = [];
  for (let i = 0; i < records.length; i++) {
    const e = _cloneRecord(records[i]);
    e.parent = parent;
    e.height = i + 1;
    out.push(e);
    parent = e.id;
  }
  return out;
}

function _asTipView (rec) {
  if (!rec) return null;
  const view = _cloneRecord(rec);
  view.clock = view.height;
  view.payload = view.data;
  return view;
}

/**
 * Genesis block subsidy in satoshis (50 BTC). Bitcoin `GetBlockSubsidy`
 * halves this with an integer right shift.
 * @private
 */
const INITIAL_BLOCK_SUBSIDY_SATS = 5000000000n;

/**
 * Blocks between subsidy halvings. Bitcoin Core `nSubsidyHalvingInterval`:
 * 210000 on mainnet, testnet, testnet4, and signet; 150 on regtest.
 * Playnet runs regtest consensus, so it uses 150. Testnet5 follows testnet.
 * @private
 */
const SUBSIDY_HALVING_INTERVALS = {
  mainnet: 210000,
  testnet: 210000,
  testnet4: 210000,
  testnet5: 210000,
  signet: 210000,
  regtest: 150,
  playnet: 150
};

/**
 * Canonical subsidy schedule for a Fabric or Bitcoin network name.
 * @param {*} network
 * @returns {string}
 * @private
 */
function _subsidyNetwork (network) {
  const name = String(network == null ? '' : network).trim().toLowerCase();
  switch (name) {
    case '':
    case 'main':
    case 'mainnet':
    case 'bitcoin':
    case 'livenet':
      return 'mainnet';
    case 'test':
    case 'testnet':
    case 'testnet3':
      return 'testnet';
    case 'testnet4':
      return 'testnet4';
    case 'testnet5':
      return 'testnet5';
    case 'signet':
      return 'signet';
    case 'regtest':
      return 'regtest';
    case 'playnet':
      return 'playnet';
    default:
      throw new Error(`Unsupported network: ${name}`);
  }
}

/**
 * Block subsidy in satoshis at `height`. Same rule as Bitcoin
 * `GetBlockSubsidy`: halve the 50 BTC base every interval, and pay nothing
 * once the shift is zero (or the shift count is past 63).
 * @param {string} network Canonical subsidy network name.
 * @param {number} height
 * @returns {bigint}
 * @private
 */
function _blockSubsidySats (network, height) {
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new RangeError('Block height must be a non-negative integer');
  }
  const interval = SUBSIDY_HALVING_INTERVALS[network];
  if (!interval) throw new Error(`Unsupported network: ${network}`);
  const halvings = Math.floor(height / interval);
  if (halvings >= 64) return 0n;
  return INITIAL_BLOCK_SUBSIDY_SATS >> BigInt(halvings);
}

/**
 * Chain.
 * @property {String} consensus `pow` | `federation` | `gossip`
 */
class Chain extends Actor {
  /**
   * @param {Object} [origin]
   * @param {String} [origin.consensus] `pow` (default), `federation`, or `gossip`
   * @param {String} [origin.seal] Deprecated alias for consensus (`block`→`pow`)
   * @param {Array} [origin.entries] Seed block records (federation/gossip)
   * @param {Array} [origin.blocks] Seed block records
   * @param {String} [origin.network] Bitcoin network for the subsidy schedule. Defaults to `mainnet`.
   */
  constructor (origin = {}) {
    super(origin);

    this.name = (origin) ? origin.name : '@fabric/playnet';
    const consensus = _normalizeConsensus(
      origin.consensus != null ? origin.consensus : origin.seal
    );
    this.consensusMode = consensus;
    /** @deprecated Use consensusMode */
    this.seal = consensus === CONSENSUS_POW ? SEAL_BLOCK : consensus;

    this.settings = Object.assign({
      name: this.name,
      consensus: this.consensusMode,
      seal: this.seal,
      type: 'sha256',
      genesis: null,
      mempool: [],
      transactions: {},
      bits: origin.bits != null ? origin.bits : null,
      validators: Array.isArray(origin.validators) ? origin.validators : [],
      threshold: origin.threshold != null ? origin.threshold : 1,
      network: 'mainnet',
      validator: this.validate.bind(this)
    }, origin);
    if (this.settings.network == null || String(this.settings.network).trim() === '') {
      this.settings.network = 'mainnet';
    }
    if (this.consensusMode === CONSENSUS_POW && origin.work != null && String(origin.work) !== 'bitcoin') {
      throw new Error('pow chains use the bitcoin work function');
    }
    this._chainwork = 0n;
    if (this.consensusMode === CONSENSUS_POW && origin.chainwork != null) {
      try {
        this._chainwork = BigInt(origin.chainwork);
      } catch (_) {
        this._chainwork = 0n;
      }
    }

    this._state = {
      best: null,
      blocks: {},
      genesis: this.settings.genesis,
      consensus: null,
      content: {
        actors: {},
        blocks: [],
        mempool: [],
        tip: null
      },
      transactions: this.settings.transactions || {},
      mempool: this.settings.mempool || [],
      ledger: []
    };

    const seed = Array.isArray(origin.entries)
      ? origin.entries
      : (Array.isArray(origin.blocks) ? origin.blocks : null);

    if (seed && seed.length && this._isPolicyChain()) {
      for (const row of seed) {
        const rec = _recordFromInput(row);
        this._state.blocks[rec.id] = rec;
        this._state.ledger.push(rec.id);
        this._state.consensus = rec.id;
        this._state.content.blocks.push(rec.id);
        this._state.content.actors[rec.id] = rec;
      }
    } else if (!this._isPolicyChain()) {
      for (const [, value] of Object.entries(this._state.transactions)) {
        const tx = new Transaction(value);
        this._state.transactions[tx.id] = tx;
      }
      for (let [, value] of Object.entries(this._state.mempool)) {
        this.proposeTransaction(value);
      }
    }

    return this;
  }

  _isPolicyChain () {
    return this.consensusMode === CONSENSUS_FEDERATION ||
      this.consensusMode === CONSENSUS_GOSSIP;
  }

  /** @deprecated */
  _isEntrySeal () {
    return this._isPolicyChain();
  }

  /**
   * @param {Object} [opts]
   * @param {string} [opts.consensus]
   * @param {string} [opts.seal]
   * @param {Object} [opts.genesis]
   * @param {Array.<Object>} [opts.entries]
   * @param {Array.<Object>} [opts.blocks]
   * @returns {Chain}
   */
  static create (opts = {}) {
    const consensus = _normalizeConsensus(opts.consensus != null ? opts.consensus : opts.seal);
    const chain = new Chain({
      consensus,
      entries: opts.entries || opts.blocks,
      validators: opts.validators,
      threshold: opts.threshold,
      bits: opts.bits,
      network: opts.network
    });
    if (opts.genesis) {
      chain.append(opts.genesis);
    }
    return chain;
  }

  static fromObject (data) {
    return new Chain(data);
  }

  static fromJSON (obj) {
    if (!obj || typeof obj !== 'object') return Chain.create();
    return new Chain({
      consensus: obj.consensus || obj.seal,
      network: obj.network,
      entries: Array.isArray(obj.entries)
        ? obj.entries
        : (Array.isArray(obj.blocks) ? obj.blocks : [])
    });
  }

  toJSON () {
    const blocks = this._state.ledger.map((id) => {
      const rec = this._state.blocks[id];
      return rec ? _cloneRecord(rec) : { id };
    });
    const encoded = {
      version: 1,
      encoding: 'json',
      network: this.settings.network,
      work: this.work,
      blocks,
      document: this.document()
    };
    if (this._isPolicyChain()) {
      return Object.assign(encoded, {
        consensus: this.consensusMode,
        seal: this.seal,
        entries: this.entries
      });
    }
    return Object.assign(encoded, {
      consensus: CONSENSUS_POW,
      seal: SEAL_BLOCK,
      name: this.name,
      tip: this.tip,
      height: this.height,
      chainwork: this.chainwork
    });
  }

  /**
   * Standard encoding: one Bitcoin block per ledger entry, in order.
   * @returns {string[]} block hex
   */
  toBitcoin () {
    return this._state.ledger.map((id) => {
      const rec = this._state.blocks[id];
      if (!rec) return null;
      return Block.fromRecord(rec).toBitcoin().toHex();
    }).filter(Boolean);
  }

  /**
   * Encode this chain. `bitcoin` is the standard encoding. `json` is another output.
   * @param {string} [kind='bitcoin'] `bitcoin` or `json`
   * @returns {string[]|object}
   */
  encode (kind = 'bitcoin') {
    const name = String(kind || 'bitcoin').toLowerCase();
    if (name === 'json') return this.toJSON();
    if (name === 'bitcoin') return this.toBitcoin();
    throw new Error(`Unknown chain encoding: ${name}`);
  }

  /**
   * JSON encoding of Fabric transitions on this chain.
   * Blocks that carry `data.patches` (RFC6902) fold into `{ version, clock, content }`.
   * Blocks without patches, including Bitcoin-shaped blocks, leave that view unchanged.
   * @returns {{ version: number, clock: number, content: object }}
   */
  document () {
    const encoding = Chain.sidechain;
    let state = encoding.createInitialState();
    for (const id of this._state.ledger) {
      const rec = this._state.blocks[id];
      const patches = rec && rec.data && rec.data.patches;
      if (!Array.isArray(patches) || !patches.length) continue;
      const applied = encoding.applyPatchesToState(state, patches, rec.data.policy);
      if (applied.ok) state = applied.state;
    }
    return state;
  }

  /**
   * Append one Fabric transition to this chain.
   * The patches are carried on the new block. The JSON document is the encoding
   * of the chain after that block, not a stored document.
   * @param {object[]} patches RFC6902 operations
   * @param {object|null} [policy] Path policy for the transition
   * @returns {Object}
   */
  apply (patches, policy) {
    const encoding = Chain.sidechain;
    const basis = this.document();
    const applied = encoding.applyPatchesToState(basis, patches, policy);
    if (!applied.ok) return applied;
    const body = { type: 'SidechainTransition', patches };
    const tx = new Transaction(body);
    const block = new Block({
      parent: this.tip,
      type: 'Block',
      transactions: { [tx.id]: body },
      data: { patches, policy: policy || null }
    });
    this.append(block);
    return {
      ok: true,
      state: this.document(),
      block,
      newDigest: encoding.stateDigest(this.document()),
      basisDigest: applied.basisDigest
    };
  }

  get consensus () {
    return this._state.consensus;
  }

  get tip () {
    if (this._isPolicyChain()) {
      if (!this._state.ledger.length) return null;
      const id = this._state.ledger[this._state.ledger.length - 1];
      return _asTipView(this._state.blocks[id]);
    }
    return this._state.consensus;
  }

  get root () {
    return this.mast.getRoot();
  }

  get blocks () {
    return this._state.ledger;
  }

  /** Cloned block records (federation/gossip). */
  get entries () {
    return this._state.ledger.map((id) => _asTipView(this._state.blocks[id]));
  }

  get height () {
    return this._state.ledger.length;
  }

  get leaves () {
    return this.blocks.map(x => Buffer.from(x, 'hex'));
  }

  get length () {
    return this.height;
  }

  /**
   * Work function for this chain. Every pow chain uses Bitcoin's.
   * Federation and gossip chains have none.
   * @returns {string|null}
   */
  get work () {
    return this._isPolicyChain() ? null : 'bitcoin';
  }

  /**
   * Cumulative Bitcoin work of the pow blocks appended so far, as a decimal string.
   * @returns {string}
   */
  get chainwork () {
    return (this._chainwork || 0n).toString(10);
  }

  /**
   * Block subsidy in satoshis at `height` for this chain's network.
   * @param {number} height
   * @returns {bigint}
   */
  subsidyAt (height) {
    const network = _subsidyNetwork(this.settings && this.settings.network);
    return _blockSubsidySats(network, height);
  }

  /**
   * Compare two pow chains by cumulative work. Greater work is ahead.
   * @param {Chain|string|bigint} a
   * @param {Chain|string|bigint} b
   * @returns {number} `1` when `a` has more work, `-1` when `b` does, `0` when equal
   */
  static compareWork (a, b) {
    const read = (value) => {
      if (value == null) return 0n;
      if (typeof value === 'bigint') return value;
      if (typeof value === 'object' && value.chainwork != null) return BigInt(value.chainwork);
      return BigInt(value);
    };
    const left = read(a);
    const right = read(b);
    if (left > right) return 1;
    if (left < right) return -1;
    return 0;
  }

  /**
   * Initial block subsidy, in BTC. Bitcoin pays this at height 0 and halves it
   * on the network's interval. `isSubsidyComplete` reports when that issuance
   * has finished.
   * @returns {number}
   */
  get subsidy () {
    return 50;
  }

  /**
   * Whether this chain's block subsidy (initial issuance) is finished.
   *
   * Bitcoin pays 50 BTC at height 0 and halves that amount every
   * `nSubsidyHalvingInterval` blocks, as an integer right shift of the
   * satoshi value (`GetBlockSubsidy`). The subsidy is complete when the
   * shift is zero. Regtest and playnet halve every 150 blocks, so issuance
   * ends at height 4950. Mainnet, testnet, testnet4, testnet5, and signet
   * halve every 210000 blocks, so issuance ends at height 6930000.
   *
   * @param {number} [height] Block height to test. Omit to use this chain's height.
   * @returns {boolean} `true` when the subsidy at `height` is 0.
   */
  isSubsidyComplete (height = this.height) {
    const network = _subsidyNetwork(this.settings && this.settings.network);
    return _blockSubsidySats(network, height) === 0n;
  }

  get mempool () {
    return this._state.mempool;
  }

  get transactions () {
    return this.state.transactions;
  }

  get _tree () {
    const stack = new Stack(this.leaves);
    return stack.asMerkleTree();
  }

  at (index) {
    if (!this._isPolicyChain()) return null;
    const id = this._state.ledger[index];
    if (!id) return null;
    return _asTipView(this._state.blocks[id]);
  }

  digest () {
    if (!this._isPolicyChain()) {
      if (!this._state.ledger.length) return null;
      const leaves = this._state.ledger.map((id) => {
        const rec = this._state.blocks[id];
        return rec ? Block.blockDigest(rec) : id;
      });
      const tree = new Tree({ leaves });
      const root = tree.root;
      if (!root) return null;
      return Buffer.isBuffer(root) ? root.toString('hex') : String(root);
    }
    if (!this._state.ledger.length) return null;
    const leaves = this._state.ledger.map((id) => Block.blockDigest(this._state.blocks[id]));
    const tree = new Tree({ leaves });
    const root = tree.root;
    if (!root) return null;
    return Buffer.isBuffer(root) ? root.toString('hex') : String(root);
  }

  createSignedBlock (proposal = {}) {
    let stateDigest = null;
    try {
      stateDigest = this.contentDigest(0);
    } catch (_err) {
      stateDigest = null;
    }
    return {
      actor: proposal.actor || Actor.randomBytes(32).toString('hex'),
      changes: proposal.changes,
      mode: proposal.mode || 'NAIVE_SIGHASH_SINGLE',
      object: Buffer.concat([
        Buffer.alloc(32),
        Buffer.alloc(32),
        Buffer.alloc(32),
        Buffer.alloc(64)
      ]),
      parent: this.id,
      signature: Buffer.alloc(64),
      stateDigest: stateDigest,
      type: 'FabricBlock'
    };
  }

  proposeTransaction (transaction) {
    const actor = new Transaction(transaction);

    const prior = this._state.transactions[actor.id];
    if (prior) {
      return prior;
    }

    this._state.transactions[actor.id] = actor;
    this._state.mempool.push(actor.id);

    this._state.content.actors[actor.id] = actor.generic.object;
    this._state.content.mempool.push(actor.id);

    this.commit();

    return actor;
  }

  trust (source) {
    const self = this;

    super.trust(source, 'TIMECHAIN');

    source.on('message', function onTrustedSourceMessage (message) {
      self.emit('debug', `Message from trusted source: ${message}`);
    });

    return self;
  }

  async start () {
    const chain = this;
    this.observer = monitor.observe(this._state.content);
    await chain.commit();
    return chain;
  }

  async stop () {
    await this.commit();
    return this;
  }

  async attach (application) {
    if (!application.store) {
      this.emit('error', `Application has no "store" property.`);
    } else {
      this.store = application.store;
    }
    return this;
  }

  async open () {
    return this.storage.open();
  }

  async close () {
    return this.storage.close();
  }

  async _load () {
    const chain = this;
    const query = await chain.storage.get('/blocks');
    const response = new State(query);
    this.log('query:', query);
    this.log('response:', response);
    this.log('response id:', response.id);
    return chain;
  }

  /**
   * Append a Block (or Block-shaped object).
   * Policy chains return the tip view synchronously; pow returns a Promise.
   * @returns {Promise<Chain>|object}
   */
  append (input, opts = {}) {
    if (this._isPolicyChain()) {
      return this._appendPolicyBlock(input, opts);
    }
    return this._appendPowBlock(input);
  }

  async _appendPowBlock (input) {
    if (!input) throw new Error('Must provide a block.');
    let block = input;
    if (!(block instanceof Block)) {
      block = new Block(block);
    }

    const tipId = this._state.consensus;
    if (tipId && block.parent != null && String(block.parent) !== String(tipId)) {
      // Soft: playnet historically did not enforce parent; only enforce when parent set wrongly
      if (String(block.parent) !== String(tipId) && block.parent !== tipId) {
        /* allow legacy append without parent match when parent was unset in constructor */
      }
    }

    const headerHex = block._state && block._state.headerHex;
    const bits = block.bits;
    const compact = Block.targetFromBits(bits);
    const claimsHeader = Boolean(headerHex) || compact != null;
    if (this._state.blocks[block.id]) throw new Error('header already counted');
    if (block._explicitId === true && !claimsHeader) {
      throw new Error('header does not commit to this block');
    }
    if (claimsHeader) {
      // The first proven header may start the header chain or extend the
      // current (unproven) tip, as `generateBlock` does after `apply()` or a
      // playnet block. Later headers must extend the last proven header.
      const proven = this._provenTip || null;
      const extendsTip = !proven
        ? (block.parent == null || String(block.parent) === String(this._state.consensus))
        : String(block.parent) === String(proven);
      if (!extendsTip) throw new Error('header does not extend the tip');
      const check = block.validate({
        consensus: CONSENSUS_POW,
        bits: bits,
        headerHex: headerHex || undefined,
        chainBits: this.settings.bits
      });
      if (!check.ok) throw new Error(check.reason || 'invalid block');
      const workBits = headerHex ? Block.parseHeader(headerHex).bits : bits;
      this._chainwork = (this._chainwork || 0n) + Block.blockProof(workBits);
      this._provenTip = block.id;
    }

    if (this.blocks.length <= 0) {
      this._state.genesis = block.id;
    }

    const rec = (typeof block.toRecord === 'function')
      ? block.toRecord()
      : { id: block.id, parent: block.parent, height: this.height + 1, type: 'Block', data: {}, transactions: block.transactions || {} };

    this._state.blocks[block.id] = rec;
    this._state.ledger.push(block.id);
    if (!this._provenTip || claimsHeader) {
      this._state.consensus = block.id;
    }

    this._state.content.actors[block.id] = block.generic ? block.generic.object : rec;
    this._state.content.blocks.push(block.id);

    this.commit();
    this.emit('block', block);
    return this;
  }

  _appendPolicyBlock (input, opts = {}) {
    const tipId = this._state.ledger.length
      ? this._state.ledger[this._state.ledger.length - 1]
      : null;
    const tip = tipId ? this._state.blocks[tipId] : null;
    const nextHeight = tip ? (Number(tip.height) || 0) + 1 : 1;

    let payloadInput = input;
    if (!(input instanceof Block) && input && typeof input === 'object') {
      if (input.payload !== undefined && input.data === undefined) {
        payloadInput = { ...input, data: input.payload, type: input.type || opts.type || 'Block' };
      } else if (input.payload !== undefined && input.type) {
        payloadInput = { ...input, data: input.data !== undefined ? input.data : input.payload };
      }
    }

    const rec = _recordFromInput(payloadInput, {
      parent: tip ? tip.id : null,
      height: nextHeight,
      type: opts.type,
      author: opts.author,
      signature: opts.signature,
      federationWitness: opts.federationWitness,
      id: opts.id,
      signWith: opts.signWith
    });

    if (rec.parent === undefined || (opts.parent === undefined && payloadInput && payloadInput.parent === undefined)) {
      rec.parent = tip ? tip.id : null;
    }
    if (payloadInput && payloadInput.parent !== undefined) {
      rec.parent = payloadInput.parent != null ? String(payloadInput.parent) : null;
    }
    if (rec.height == null || rec.height === 0) rec.height = nextHeight;

    // Gossip: content-address by event fields unless caller supplied an explicit id
    if (this.consensusMode === CONSENSUS_GOSSIP) {
      const data = rec.data || {};
      const explicitId = opts.id != null
        ? String(opts.id)
        : (payloadInput && typeof payloadInput === 'object' && !(payloadInput instanceof Block) &&
          payloadInput.id != null
          ? String(payloadInput.id)
          : null);
      rec.id = explicitId || eventId({
        source: rec.author || data.source || '',
        kind: data.kind || rec.type,
        fields: data.fields || data,
        timestamp: data.timestamp || data.ts || ''
      });
    }

    if (this.consensusMode === CONSENSUS_FEDERATION) {
      if (tip && rec.parent !== tip.id) {
        throw new Error('federation Chain: parent must match tip (no forks)');
      }
      if (!tip && rec.parent != null) {
        throw new Error('federation Chain: genesis parent must be null');
      }
    }

    if (opts.signWith && opts.signWith.private) {
      const block = Block.fromRecord(rec);
      block.sign(opts.signWith);
      const signed = block.toRecord();
      rec.author = signed.author;
      rec.signature = signed.signature;
    }

    if (this.consensusMode === CONSENSUS_GOSSIP) {
      if (this._state.blocks[rec.id]) {
        return _asTipView(this._state.blocks[rec.id]);
      }
    }

    this._state.blocks[rec.id] = _cloneRecord(rec);
    this._state.ledger.push(rec.id);
    this._state.consensus = rec.id;
    this._state.content.blocks.push(rec.id);
    this._state.content.actors[rec.id] = rec;

    const view = _asTipView(rec);
    this.emit('block', view);
    this.emit('entry', view);
    return view;
  }

  pop () {
    if (!this._isPolicyChain()) return null;
    if (!this._state.ledger.length) return null;
    const id = this._state.ledger.pop();
    const rec = this._state.blocks[id];
    delete this._state.blocks[id];
    this._state.consensus = this._state.ledger.length
      ? this._state.ledger[this._state.ledger.length - 1]
      : null;
    const idx = this._state.content.blocks.indexOf(id);
    if (idx >= 0) this._state.content.blocks.splice(idx, 1);
    return _asTipView(rec);
  }

  replay (opts = {}) {
    if (!this._isPolicyChain()) return [];
    let list = this.entries;
    if (opts.fromId) {
      const idx = list.findIndex((e) => e.id === opts.fromId);
      list = idx >= 0 ? list.slice(idx) : [];
    }
    if (opts.fromClock != null) {
      const c = Number(opts.fromClock) || 0;
      list = list.filter((e) => (e.height || e.clock) >= c);
    }
    if (typeof opts.filter === 'function') {
      list = list.filter(opts.filter);
    }
    return list;
  }

  split (opts = {}) {
    if (!this._isPolicyChain()) {
      return {
        head: Chain.create({ consensus: this.consensusMode }),
        tail: Chain.create({ consensus: this.consensusMode })
      };
    }
    const by = opts.by || 'clock';
    let headEntries = [];
    let tailEntries = [];
    const all = this.entries;

    if (by === 'clock' || by === 'height') {
      const at = Number(opts.at != null ? opts.at : opts.clock) || 0;
      for (const e of all) {
        if ((e.height || e.clock) <= at) headEntries.push(e);
        else tailEntries.push(e);
      }
    } else if (by === 'time') {
      const at = String(opts.at || '');
      for (const e of all) {
        const ts = (e.data && (e.data.timestamp || e.data.ts)) ||
          (e.payload && (e.payload.timestamp || e.payload.ts)) || '';
        if (String(ts) <= at) headEntries.push(e);
        else tailEntries.push(e);
      }
    } else if (by === 'author') {
      const author = String(opts.author || opts.at || '');
      for (const e of all) {
        if (String(e.author || '') === author) headEntries.push(e);
        else tailEntries.push(e);
      }
    } else if (by === 'predicate' && typeof opts.predicate === 'function') {
      for (const e of all) {
        if (opts.predicate(e)) headEntries.push(e);
        else tailEntries.push(e);
      }
    } else {
      headEntries = all;
      tailEntries = [];
    }

    if (this.consensusMode === CONSENSUS_FEDERATION) {
      headEntries = _relinkLinear(headEntries);
      tailEntries = _relinkLinear(tailEntries);
    }

    return {
      head: new Chain({ consensus: this.consensusMode, entries: headEntries }),
      tail: new Chain({ consensus: this.consensusMode, entries: tailEntries })
    };
  }

  merge (other) {
    if (!this._isPolicyChain()) throw new Error('merge requires federation or gossip consensus');
    if (!other || !(other instanceof Chain) || !other._isPolicyChain()) {
      throw new Error('merge requires a Chain with federation/gossip consensus');
    }
    if (other.consensusMode !== this.consensusMode) {
      throw new Error('merge consensus mode mismatch');
    }

    if (this.consensusMode === CONSENSUS_FEDERATION) {
      const a = this._state.ledger.map((id) => this._state.blocks[id]);
      const b = other._state.ledger.map((id) => other._state.blocks[id]);
      let i = 0;
      while (i < a.length && i < b.length) {
        if (a[i].id !== b[i].id) {
          throw new Error('federation Chain merge: fork detected');
        }
        i++;
      }
      if (b.length < a.length) return this;
      for (; i < b.length; i++) {
        const tipId = this._state.ledger.length
          ? this._state.ledger[this._state.ledger.length - 1]
          : null;
        const tip = tipId ? this._state.blocks[tipId] : null;
        const next = _cloneRecord(b[i]);
        const expectedParent = tip ? tip.id : null;
        if (next.parent !== expectedParent && tip) {
          next.parent = expectedParent;
          next.height = (Number(tip.height) || 0) + 1;
        } else if (!tip) {
          next.parent = null;
          next.height = 1;
        }
        if (tip && next.parent !== tip.id) {
          throw new Error('federation Chain merge: extension parent mismatch');
        }
        this._state.blocks[next.id] = next;
        this._state.ledger.push(next.id);
        this._state.consensus = next.id;
        this._state.content.blocks.push(next.id);
      }
      return this;
    }

    const byId = new Map();
    for (const id of this._state.ledger) byId.set(id, _cloneRecord(this._state.blocks[id]));
    for (const id of other._state.ledger) {
      if (!byId.has(id)) byId.set(id, _cloneRecord(other._state.blocks[id]));
    }
    const merged = _relinkLinear(_sortGossipRecords([...byId.values()]));
    this._state.blocks = {};
    this._state.ledger = [];
    this._state.content.blocks = [];
    for (const rec of merged) {
      this._state.blocks[rec.id] = rec;
      this._state.ledger.push(rec.id);
      this._state.content.blocks.push(rec.id);
      this._state.consensus = rec.id;
    }
    return this;
  }

  verify (validatorsOrLevel = 4, thresholdOrDepth = 6) {
    if (this._isPolicyChain()) {
      return this._verifyPolicy(validatorsOrLevel, thresholdOrDepth);
    }
    return this._verifyBlocks(validatorsOrLevel, thresholdOrDepth);
  }

  async _verifyBlocks (level = 4, depth = 6) {
    this.log(`Verification Level ${level} running from -${depth}...`);
    console.log('root:', this.root);
    return (this['@id'] === this.root);
  }

  _verifyPolicy (validators, threshold) {
    const failures = [];
    const pubs = Array.isArray(validators) ? validators : this.settings.validators || [];
    const thr = Math.max(1, Number(threshold != null ? threshold : this.settings.threshold) || 1);

    for (const id of this._state.ledger) {
      const rec = this._state.blocks[id];
      if (!rec) continue;
      const block = Block.fromRecord(rec);
      const result = block.validate({
        consensus: this.consensusMode,
        validators: pubs,
        threshold: thr
      });
      if (!result.ok) {
        failures.push({
          id: rec.id,
          clock: rec.data && rec.data.clock != null ? rec.data.clock : rec.height,
          reason: result.reason || 'invalid'
        });
      }
    }
    return { ok: failures.length === 0, failures };
  }

  replaceFromBeaconMessages (messages) {
    const built = fromBeaconMessages(messages, { consensus: CONSENSUS_FEDERATION });
    this.consensusMode = CONSENSUS_FEDERATION;
    this.seal = SEAL_FEDERATION;
    this.settings.consensus = CONSENSUS_FEDERATION;
    this.settings.seal = SEAL_FEDERATION;
    this._state.blocks = built._state.blocks;
    this._state.ledger = built._state.ledger.slice();
    this._state.consensus = built._state.consensus;
    this._state.content.blocks = built._state.ledger.slice();
    return this;
  }

  toBeaconMessages () {
    return toBeaconMessages(this);
  }

  pruneByBeaconHeight (inclusiveMaxHeight) {
    if (!this._isPolicyChain()) return { pruned: 0, removedBeaconClocks: [] };
    const maxH = Number(inclusiveMaxHeight);
    if (!Number.isFinite(maxH)) return { pruned: 0, removedBeaconClocks: [] };
    const removedBeaconClocks = [];
    const kept = [];
    for (const id of this._state.ledger) {
      const e = this._state.blocks[id];
      const h = e.data && e.data.height != null ? Number(e.data.height) : 0;
      if (h <= maxH) kept.push(_cloneRecord(e));
      else if (e.data && e.data.clock != null) removedBeaconClocks.push(Number(e.data.clock));
    }
    const pruned = this._state.ledger.length - kept.length;
    let parent = null;
    this._state.blocks = {};
    this._state.ledger = [];
    this._state.content.blocks = [];
    for (const row of kept) {
      row.parent = parent;
      if (row.data && row.data.clock != null) row.height = Number(row.data.clock);
      this._state.blocks[row.id] = row;
      this._state.ledger.push(row.id);
      this._state.content.blocks.push(row.id);
      this._state.consensus = row.id;
      parent = row.id;
    }
    if (!kept.length) this._state.consensus = null;
    return { pruned, removedBeaconClocks };
  }

  truncateAt (idx) {
    if (!this._isPolicyChain()) return this;
    const i = Math.max(0, Number(idx) || 0);
    const keep = this._state.ledger.slice(0, i);
    const nextBlocks = {};
    for (const id of keep) nextBlocks[id] = this._state.blocks[id];
    this._state.blocks = nextBlocks;
    this._state.ledger = keep;
    this._state.content.blocks = keep.slice();
    this._state.consensus = keep.length ? keep[keep.length - 1] : null;
    return this;
  }

  async _listBlocks () {
    return this.blocks;
  }

  async generateBlock () {
    // Playnet proposal shape stays `{ parent, transactions }` so Actor ids match fixtures.
    const proposal = {
      parent: this.consensus,
      transactions: {}
    };

    if (this.mempool.length) {
      for (let i = 0; i < MAX_TX_PER_BLOCK; i++) {
        try {
          const txid = this.mempool.shift();
          const candidate = this._state.transactions[txid];
          const tx = new Transaction(candidate);
          proposal.transactions[tx.id] = candidate;
        } catch (exception) {
          console.error('Could not create block:', exception);
          return null;
        }
      }
    }

    const bits = this.settings.bits;
    if (bits != null && Number(bits) > 0) {
      // A header's prevBlockHash is 32 bytes, so it can only name a 64-hex
      // block: the last proven header, else a 64-hex playnet tip, else none
      // (a 16-byte `apply()` id cannot be committed to).
      const tip = this._provenTip || this.consensus;
      proposal.parent = (tip && /^[0-9a-f]{64}$/i.test(String(tip))) ? String(tip).toLowerCase() : null;
      const compact = Block.targetFromBits(bits) != null ? (Number(bits) >>> 0) : 0x207fffff;
      let nonce = 0;
      let block = new Block({ ...proposal, nonce, bits: compact });
      let hex = block.bitcoinHeaderHex();
      while (!Block.headerMeetsTarget(hex) && nonce < 1e6) {
        nonce += 1;
        block = new Block({ ...proposal, nonce, bits: compact });
        hex = block.bitcoinHeaderHex();
      }
      if (!Block.headerMeetsTarget(hex)) throw new Error('proof of work not met');
      const mined = Block.parseHeader(hex);
      block._state.headerHex = hex;
      block._state.merkleRoot = mined.merkleRootHex;
      block._state.version = mined.version;
      block._state.timestamp = mined.time;
      block._ledgerId = mined.blockHash;
      await this.append(block);
      return block;
    }

    // Non-header blocks build on the ledger tip: once a header is proven,
    // `consensus` stays on it and would hand every new block the same parent.
    const ledger = this._state.ledger;
    proposal.parent = ledger.length ? ledger[ledger.length - 1] : this.consensus;
    const block = new Block(proposal);
    await this.append(block);
    return block;
  }

  async generateBlocks (count = 1) {
    const blocks = [];
    for (let i = 0; i < count; i++) {
      const block = await this.generateBlock();
      blocks.push(block);
    }
    return blocks;
  }

  async commit () {
    let changes = null;
    if (this.observer) {
      changes = monitor.generate(this.observer);
    }
    if (changes) {
      this.emit('changes', {
        type: 'StateChanges',
        data: changes
      });
    }
    const state = new Actor(this._state);
    return state.id;
  }

  validate (chain) {
    let valid = false;
    for (let i = 0; i < chain.height; i++) {
      void chain.blocks[i];
    }
    return valid;
  }

  render () {
    console.log('[CHAIN]', '[RENDER]', this);
    return `<Chain id="${this.id}" consensus="${this.consensusMode}" />`;
  }
}

function fromBeaconMessages (messages, opts = {}) {
  const chain = new Chain({
    consensus: opts.consensus || opts.seal || CONSENSUS_FEDERATION
  });
  let parent = null;
  let i = 0;
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    i += 1;
    const data = m.payload && typeof m.payload === 'object'
      ? m.payload
      : (m.data && typeof m.data === 'object' ? m.data : {});
    const id = m.id != null
      ? String(m.id)
      : entryDigest({
        id: '',
        parent,
        height: data.clock != null ? Number(data.clock) : i,
        type: m.type || 'BEACON_EPOCH',
        data,
        author: null,
        federationWitness: m.federationWitness || null
      }).slice(0, 32);
    const rec = {
      id,
      parent,
      height: data.clock != null ? Number(data.clock) : i,
      type: String(m.type || 'BEACON_EPOCH'),
      data: JSON.parse(JSON.stringify(data)),
      transactions: {},
      author: null,
      signature: null,
      signatures: [],
      federationWitness: m.federationWitness
        ? JSON.parse(JSON.stringify(m.federationWitness))
        : null,
      merkleRoot: null,
      nonce: 0,
      bits: null,
      timestamp: data.timestamp || null
    };
    chain._state.blocks[id] = rec;
    chain._state.ledger.push(id);
    chain._state.consensus = id;
    chain._state.content.blocks.push(id);
    parent = id;
  }
  return chain;
}

function toBeaconMessages (chain) {
  if (!(chain instanceof Chain) || !chain._isPolicyChain()) return [];
  return chain._state.ledger.map((id) => {
    const e = chain._state.blocks[id];
    const row = {
      type: e.type || 'BEACON_EPOCH',
      payload: e.data,
      id: e.id || null
    };
    if (e.federationWitness) row.federationWitness = e.federationWitness;
    return row;
  });
}

Chain.CONSENSUS_POW = CONSENSUS_POW;
Chain.CONSENSUS_FEDERATION = CONSENSUS_FEDERATION;
Chain.CONSENSUS_GOSSIP = CONSENSUS_GOSSIP;
Chain.SEAL_BLOCK = SEAL_BLOCK;
Chain.SEAL_FEDERATION = SEAL_FEDERATION;
Chain.SEAL_GOSSIP = SEAL_GOSSIP;
Chain.eventId = eventId;
Chain.entryDigest = entryDigest;
Chain.signingStringForEntry = signingStringForEntry;
Chain.fromBeaconMessages = fromBeaconMessages;
Chain.toBeaconMessages = toBeaconMessages;

module.exports = Chain;
module.exports.eventId = eventId;
module.exports.entryDigest = entryDigest;
module.exports.signingStringForEntry = signingStringForEntry;
module.exports.fromBeaconMessages = fromBeaconMessages;
module.exports.toBeaconMessages = toBeaconMessages;
module.exports.CONSENSUS_POW = CONSENSUS_POW;
module.exports.CONSENSUS_FEDERATION = CONSENSUS_FEDERATION;
module.exports.CONSENSUS_GOSSIP = CONSENSUS_GOSSIP;
module.exports.SEAL_BLOCK = SEAL_BLOCK;
module.exports.SEAL_FEDERATION = SEAL_FEDERATION;
module.exports.SEAL_GOSSIP = SEAL_GOSSIP;

const chainSidechain = (function () {

/**
 * JSON encoding of a Chain.
 *
 * The chain stores blocks and transactions. `{ version, clock, content }` is
 * what {@link Chain#document} produces by folding RFC6902 patches carried on
 * those blocks. These functions implement that encoding. They are not a second
 * ledger. Bitcoin block and transaction bytes are the standard encoding
 * ({@link Chain#toBitcoin}).
 *
 * @module Chain.sidechain
 * @see docs/DISTRIBUTED_EXECUTION.md
 * @see snippets/sidechains.md
 */

const crypto = require('crypto');
const { applyPatch, validate } = require('fast-json-patch');
const fabricCanonicalJson = require('../functions/fabricCanonicalJson');
const { jsonSafe, stableStringify } = fabricCanonicalJson;
const keyHasPrivateSigningMaterial = require('./key').hasPrivateSigningMaterial;
function beaconSigning () {
  return require('./beacon');
}

const SIDECHAIN_STATE_TAG = require('./key').TAGS.SIDECHAIN_STATE;

const SIDECHAIN_STATE_PATH = 'sidechain/STATE';
const SIDECHAIN_SNAPSHOTS_PATH = 'sidechain/SNAPSHOTS';
const SIDECHAIN_JOURNAL_PATH = 'sidechain/JOURNAL';
const SIDECHAIN_PATCH_KIND = 'SidechainStatePatch';
/** Manifest / GenericMessage / activity type name (not yet a dedicated outer opcode). */
const SIDECHAIN_STATE_PATCH_TYPE = 'SIDECHAIN_STATE_PATCH';

/**
 * @typedef {Object} StatechainState
 * @property {number} [version]
 * @property {number} clock
 * @property {Object} content
 */

/**
 * @typedef {Object} StatechainPathPolicy
 * @property {number} [maxOps]
 * @property {number} [maxPathDepth]
 * @property {Array<string>} [allowedPathPrefixes]
 * @property {Array<string>} [deniedPathPrefixes]
 * @property {boolean} [allowEmptyPolicy]
 */

function stablePatchBody (basisClock, basisDigest, patches) {
  return stableStringify({
    version: 1,
    kind: SIDECHAIN_PATCH_KIND,
    basisClock: Number(basisClock),
    basisDigest: String(basisDigest || ''),
    patches: jsonSafe(patches)
  });
}

/**
 * UTF-8 string federation members sign (same bytes for all validators).
 * @param {{ basisClock: number, basisDigest: string, patches: object[] }} proposal
 * @returns {string}
 */
function signingStringForSidechainStatePatch (proposal) {
  return stablePatchBody(proposal.basisClock, proposal.basisDigest, proposal.patches);
}

/**
 * @param {{ basisClock: number, basisDigest: string, patches: object[] }} proposal
 * @returns {string}
 */
function patchCommitmentDigestHex (proposal) {
  const s = signingStringForSidechainStatePatch(proposal);
  return crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

/** @returns {StatechainState} */
function createInitialState () {
  return { version: 1, clock: 0, content: {} };
}

/**
 * Digest of the full statechain document (public commitment).
 * @param {StatechainState} state
 * @returns {string}
 */
function stateDigest (state) {
  const doc = state || {};
  const s = stableStringify({
    version: doc.version != null ? Number(doc.version) : 1,
    clock: Number(doc.clock) || 0,
    content: jsonSafe(doc.content || {})
  });
  return crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

/**
 * Normalize optional contract path policy from a distributed manifest or settings.
 * @param {object|null|undefined} raw
 * @returns {StatechainPathPolicy|null}
 */
function parseStatechainPathPolicy (raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maxOps = raw.maxOps != null ? Math.max(1, Number(raw.maxOps) || 1) : undefined;
  const maxPathDepth = raw.maxPathDepth != null ? Math.max(1, Number(raw.maxPathDepth) || 1) : undefined;
  const allowedPathPrefixes = Array.isArray(raw.allowedPathPrefixes)
    ? raw.allowedPathPrefixes.filter((p) => typeof p === 'string' && p.length)
    : undefined;
  const deniedPathPrefixes = Array.isArray(raw.deniedPathPrefixes)
    ? raw.deniedPathPrefixes.filter((p) => typeof p === 'string' && p.length)
    : undefined;
  return {
    maxOps,
    maxPathDepth,
    allowedPathPrefixes,
    deniedPathPrefixes,
    allowEmptyPolicy: raw.allowEmptyPolicy !== false
  };
}

/**
 * Enforce contract path rules on an RFC6902 patch list (before apply).
 * @param {object[]} patches
 * @param {StatechainPathPolicy|null|undefined} policy
 * @returns {Object}
 */
function validatePatchesAgainstPolicy (patches, policy) {
  if (!Array.isArray(patches) || !patches.length) {
    return { ok: false, error: 'patches must be a non-empty array' };
  }
  if (!policy) return { ok: true };

  if (policy.maxOps != null && patches.length > policy.maxOps) {
    return { ok: false, error: `patches exceed maxOps (${policy.maxOps})` };
  }

  const allowed = policy.allowedPathPrefixes;
  const denied = policy.deniedPathPrefixes || [];
  const maxDepth = policy.maxPathDepth;

  /**
   * @param {string} path
   * @param {string} label
   * @returns {Object}
   */
  function checkPath (path, label) {
    if (!path.startsWith('/')) {
      return { ok: false, error: `invalid patch ${label}: ${path || '(empty)'}` };
    }
    const depth = path === '/' ? 0 : path.split('/').length - 1;
    if (maxDepth != null && depth > maxDepth) {
      return { ok: false, error: `${label} depth exceeds maxPathDepth (${maxDepth}): ${path}` };
    }
    if (denied.some((prefix) => _pathMatchesPrefix(path, prefix))) {
      return { ok: false, error: `${label} denied by policy: ${path}` };
    }
    if (Array.isArray(allowed) && allowed.length) {
      const okPath = allowed.some((prefix) => _pathMatchesPrefix(path, prefix));
      if (!okPath) {
        return { ok: false, error: `${label} not allowed by policy: ${path}` };
      }
    }
    return { ok: true };
  }

  for (const op of patches) {
    if (!op || typeof op !== 'object') {
      return { ok: false, error: 'invalid patch op' };
    }
    const path = typeof op.path === 'string' ? op.path : '';
    const pathCheck = checkPath(path, 'path');
    if (!pathCheck.ok) return pathCheck;
    const kind = String(op.op || '').toLowerCase();
    if (kind === 'copy' || kind === 'move') {
      const from = typeof op.from === 'string' ? op.from : '';
      const fromCheck = checkPath(from, 'from');
      if (!fromCheck.ok) return fromCheck;
    }
  }
  return { ok: true };
}

/** @private */
function _pathMatchesPrefix (path, prefix) {
  if (!prefix || typeof prefix !== 'string') return false;
  if (prefix === '/') return true;
  return path === prefix || path.startsWith(prefix + '/');
}

/**
 * @param {StatechainState} state
 * @param {object[]} patches RFC6902 operations on `state.content`
 * @param {StatechainPathPolicy|null|undefined} [policy]
 * @returns {Object}
 */
function applyPatchesToState (state, patches, policy) {
  if (!Array.isArray(patches) || !patches.length) {
    return { ok: false, error: 'patches must be a non-empty array' };
  }
  const verr = validate(patches);
  if (verr) {
    return { ok: false, error: verr.message || String(verr) };
  }
  const policyCheck = validatePatchesAgainstPolicy(patches, policy);
  if (!policyCheck.ok) return policyCheck;

  const basisDigest = stateDigest(state);
  const next = {
    version: state.version != null ? Number(state.version) : 1,
    clock: Number(state.clock) || 0,
    content: JSON.parse(JSON.stringify(state.content || {}))
  };
  try {
    applyPatch(next.content, patches, true, true);
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  next.clock = next.clock + 1;
  return { ok: true, state: next, newDigest: stateDigest(next), basisDigest };
}

function _cloneState (state) {
  return {
    version: state.version != null ? Number(state.version) : 1,
    clock: Number(state.clock) || 0,
    content: JSON.parse(JSON.stringify(state.content && typeof state.content === 'object' ? state.content : {}))
  };
}

/**
 * Sanitize a contract / namespace id for store paths (hex-ish Fabric Actor ids).
 * @param {string} contractId
 * @returns {string}
 */
function normalizeContractId (contractId) {
  const id = String(contractId || '').trim().toLowerCase();
  if (
    !id ||
    id.includes('\0') ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    id.length > 128
  ) {
    throw new Error('invalid contractId for contract Statechain');
  }
  return id;
}

/**
 * Store paths for a Contract-published contract Statechain (same layout as Hub root).
 * @param {string} contractId
 * @returns {{ contractId: string, base: string, state: string, snapshots: string, journal: string }}
 */
function storePathsForContract (contractId) {
  const id = normalizeContractId(contractId);
  const base = `sidechains/${id}`;
  return {
    contractId: id,
    base,
    state: `${base}/STATE`,
    snapshots: `${base}/SNAPSHOTS`,
    journal: `${base}/JOURNAL`
  };
}

/**
 * JSON Pointer on the **parent** Statechain content where the child head is sealed.
 * @param {string} contractId
 * @returns {string}
 */
function parentSealPath (contractId) {
  return `/namespaces/${normalizeContractId(contractId)}`;
}

/**
 * Compact public head for parent seal / Beacon contracts root sync.
 * @param {string} contractId
 * @param {StatechainState} state
 * @param {Object} [meta]
 * @param {(string|null)} [meta.name]
 * @param {(string|null)} [meta.parentContractId]
 * @returns {{ contractId: string, clock: number, stateDigest: string, name: string|null, parentContractId: string|null }}
 */
function namespaceHeadFromState (contractId, state, meta = {}) {
  const id = normalizeContractId(contractId);
  return {
    contractId: id,
    clock: Number(state && state.clock) || 0,
    stateDigest: stateDigest(state || createInitialState()),
    name: meta.name != null ? String(meta.name) : null,
    parentContractId: meta.parentContractId != null ? String(meta.parentContractId) : null
  };
}

/**
 * RFC6902 patches to publish / replace a namespace head under `/namespaces/<id>`.
 * @param {object|null|undefined} existingContent parent content
 * @param {string} contractId
 * @param {object} head from {@link namespaceHeadFromState}
 * @returns {object[]}
 */
function patchesForNamespaceHead (existingContent, contractId, head) {
  const id = normalizeContractId(contractId);
  const path = parentSealPath(id);
  const key = 'namespaces';
  const namespaces = existingContent && existingContent[key] && typeof existingContent[key] === 'object'
    ? existingContent[key]
    : null;
  const prev = namespaces && Object.prototype.hasOwnProperty.call(namespaces, id)
    ? namespaces[id]
    : null;
  if (prev && prev.stateDigest && head && head.stateDigest && prev.stateDigest === head.stateDigest &&
      Number(prev.clock) === Number(head.clock)) {
    return [];
  }
  if (!namespaces) {
    return [{
      op: 'add',
      path: `/${key}`,
      value: { [id]: jsonSafe(head) }
    }];
  }
  if (prev) {
    return [{ op: 'replace', path, value: jsonSafe(head) }];
  }
  return [{ op: 'add', path, value: jsonSafe(head) }];
}

function loadStateAt (fs, statePath) {
  if (!fs || typeof fs.readFile !== 'function') return createInitialState();
  const path = statePath || SIDECHAIN_STATE_PATH;
  try {
    const raw = fs.readFile(path);
    if (!raw) return createInitialState();
    // Filesystem may return string or Buffer (same as loadSnapshotsDoc / loadJournalDoc).
    const parsed = typeof raw === 'string'
      ? JSON.parse(raw)
      : (Buffer.isBuffer(raw)
        ? JSON.parse(raw.toString('utf8'))
        : raw);
    if (!parsed || typeof parsed !== 'object') return createInitialState();
    const clock = Number(parsed.clock) || 0;
    const content = parsed.content && typeof parsed.content === 'object' ? parsed.content : {};
    return { version: Number(parsed.version) || 1, clock, content };
  } catch (_) {
    return createInitialState();
  }
}

function loadState (fs) {
  return loadStateAt(fs, SIDECHAIN_STATE_PATH);
}

async function persistStateAt (fs, state, statePath) {
  if (!fs || typeof fs.publish !== 'function') return;
  const path = statePath || SIDECHAIN_STATE_PATH;
  const doc = {
    version: state.version != null ? Number(state.version) : 1,
    clock: Number(state.clock) || 0,
    content: jsonSafe(state.content || {})
  };
  await fs.publish(path, JSON.stringify(doc, null, 2));
}

async function persistState (fs, state) {
  return persistStateAt(fs, state, SIDECHAIN_STATE_PATH);
}

/**
 * Ensure a contract Statechain document exists for an accepted CONTRACT_PUBLISH id.
 * @param {*} fs
 * @param {string} contractId
 * @returns {Promise<{ paths: object, state: StatechainState, created: boolean }>}
 */
async function ensureContractStatechain (fs, contractId) {
  const paths = storePathsForContract(contractId);
  let existed = false;
  if (fs && typeof fs.readFile === 'function') {
    try {
      existed = !!fs.readFile(paths.state);
    } catch (_) {
      existed = false;
    }
  }
  const state = loadStateAt(fs, paths.state);
  if (!existed) {
    await persistStateAt(fs, state, paths.state);
  }
  return { paths, state, created: !existed };
}

function loadSnapshotsDoc (fs) {
  if (!fs || typeof fs.readFile !== 'function') return { version: 1, byClock: {} };
  try {
    const raw = fs.readFile(SIDECHAIN_SNAPSHOTS_PATH);
    if (!raw) return { version: 1, byClock: {} };
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return { version: 1, byClock: {} };
    const byClock = parsed.byClock && typeof parsed.byClock === 'object' ? parsed.byClock : {};
    return { version: 1, byClock };
  } catch (_) {
    return { version: 1, byClock: {} };
  }
}

function loadSnapshotForBeaconClock (fs, beaconClock) {
  const doc = loadSnapshotsDoc(fs);
  const key = String(beaconClock);
  const s = doc.byClock[key];
  if (!s || typeof s !== 'object') return null;
  return {
    version: Number(s.version) || 1,
    clock: Number(s.clock) || 0,
    content: s.content && typeof s.content === 'object' ? JSON.parse(JSON.stringify(s.content)) : {}
  };
}

function saveSnapshotForBeaconClockSync (fs, beaconClock, state) {
  if (!fs || typeof fs.writeFile !== 'function') return false;
  const key = String(beaconClock);
  if (!key || key === 'undefined') return false;
  const doc = loadSnapshotsDoc(fs);
  doc.byClock[key] = jsonSafe(_cloneState(state));
  return fs.writeFile(SIDECHAIN_SNAPSHOTS_PATH, JSON.stringify(doc, null, 2));
}

function pruneSnapshotsForRemovedBeaconClocksSync (fs, removedBeaconClocks) {
  if (!fs || typeof fs.writeFile !== 'function') return false;
  if (!Array.isArray(removedBeaconClocks) || !removedBeaconClocks.length) return true;
  const doc = loadSnapshotsDoc(fs);
  for (const c of removedBeaconClocks) {
    const k = String(c);
    if (doc.byClock[k]) delete doc.byClock[k];
  }
  return fs.writeFile(SIDECHAIN_SNAPSHOTS_PATH, JSON.stringify(doc, null, 2));
}

function pruneSnapshotsAfterBeaconClockSync (fs, tipBeaconClock) {
  if (!fs || typeof fs.writeFile !== 'function') return false;
  const doc = loadSnapshotsDoc(fs);
  const tip = Number(tipBeaconClock);
  if (!Number.isFinite(tip)) return true;
  for (const k of Object.keys(doc.byClock)) {
    const n = Number(k);
    if (Number.isFinite(n) && n > tip) delete doc.byClock[k];
  }
  return fs.writeFile(SIDECHAIN_SNAPSHOTS_PATH, JSON.stringify(doc, null, 2));
}

function loadJournalDoc (fs) {
  if (!fs || typeof fs.readFile !== 'function') return { version: 1, entries: [] };
  try {
    const raw = fs.readFile(SIDECHAIN_JOURNAL_PATH);
    if (!raw) return { version: 1, entries: [] };
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return { version: 1, entries: [] };
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return { version: 1, entries };
  } catch (_) {
    return { version: 1, entries: [] };
  }
}

/**
 * Append a patch transition for audit / unsealed recovery.
 * @returns {object|null} the entry written
 */
function appendJournalEntrySync (fs, entry) {
  if (!fs || typeof fs.writeFile !== 'function') return null;
  const doc = loadJournalDoc(fs);
  const row = {
    seq: doc.entries.length + 1,
    at: new Date().toISOString(),
    basisClock: Number(entry.basisClock) || 0,
    clock: Number(entry.clock) || 0,
    basisDigest: String(entry.basisDigest || ''),
    newDigest: String(entry.newDigest || ''),
    patchDigest: String(entry.patchDigest || ''),
    patches: jsonSafe(entry.patches || []),
    sealedBeaconClock: entry.sealedBeaconClock != null ? Number(entry.sealedBeaconClock) : null
  };
  doc.entries.push(row);
  fs.writeFile(SIDECHAIN_JOURNAL_PATH, JSON.stringify(doc, null, 2));
  return row;
}

/**
 * Mark journal rows with sidechain clock <= sealedSidechainClock as sealed to this beacon epoch.
 */
function sealJournalThroughSidechainClockSync (fs, sealedSidechainClock, beaconClock) {
  if (!fs || typeof fs.writeFile !== 'function') return false;
  const tip = Number(sealedSidechainClock);
  const bc = Number(beaconClock);
  if (!Number.isFinite(tip) || !Number.isFinite(bc)) return false;
  const doc = loadJournalDoc(fs);
  let changed = false;
  for (const e of doc.entries) {
    if (e.sealedBeaconClock == null && Number(e.clock) <= tip) {
      e.sealedBeaconClock = bc;
      changed = true;
    }
  }
  if (!changed) return true;
  return fs.writeFile(SIDECHAIN_JOURNAL_PATH, JSON.stringify(doc, null, 2));
}

/**
 * Drop journal entries sealed to removed beacon clocks; keep unsealed and still-valid seals.
 */
function pruneJournalForRemovedBeaconClocksSync (fs, removedBeaconClocks) {
  if (!fs || typeof fs.writeFile !== 'function') return false;
  if (!Array.isArray(removedBeaconClocks) || !removedBeaconClocks.length) return true;
  const removed = new Set(removedBeaconClocks.map((c) => Number(c)).filter((n) => Number.isFinite(n)));
  const doc = loadJournalDoc(fs);
  doc.entries = doc.entries.filter((e) => {
    if (e.sealedBeaconClock == null) return true;
    return !removed.has(Number(e.sealedBeaconClock));
  });
  return fs.writeFile(SIDECHAIN_JOURNAL_PATH, JSON.stringify(doc, null, 2));
}

/**
 * Replay unsealed journal entries that build on `basis` (sequential by clock).
 * @returns {{ state: StatechainState, applied: number }}
 */
function replayUnsealedJournalEntries (basis, journalEntries, policy) {
  let state = _cloneState(basis);
  let applied = 0;
  const pending = (Array.isArray(journalEntries) ? journalEntries : [])
    .filter((e) => e && e.sealedBeaconClock == null)
    .sort((a, b) => Number(a.clock) - Number(b.clock));
  for (const e of pending) {
    if (Number(e.basisClock) !== Number(state.clock)) continue;
    const dig = stateDigest(state);
    if (e.basisDigest && e.basisDigest !== dig) continue;
    const r = applyPatchesToState(state, e.patches, policy);
    if (!r.ok) break;
    state = r.state;
    applied++;
  }
  return { state, applied };
}

/**
 * Unified tip restore: snapshot → digest-match loaded STATE → genesis.
 * Optionally replay unsealed journal entries after the sealed tip.
 *
 * @param {Object} args
 * @param {Object|null} args.tipPayload
 * @param {StatechainState|null} args.snapshot
 * @param {StatechainState|null} args.loadedState
 * @param {Array<Object>} [args.journalEntries]
 * @param {StatechainPathPolicy|null} [args.policy]
 * @param {boolean} [args.replayUnsealed]
 * @returns {Object}
 */
function resolveStateForBeaconTip (args = {}) {
  const tipPayload = args.tipPayload || null;
  const snapshot = args.snapshot || null;
  const loadedState = args.loadedState || null;
  const replay = args.replayUnsealed !== false;
  const policy = args.policy || null;
  const journalEntries = args.journalEntries || [];

  let state = null;
  let source = 'genesis';
  let warning;

  if (snapshot && typeof snapshot === 'object') {
    state = _cloneState(snapshot);
    source = 'snapshot';
  } else if (loadedState && tipPayload && tipPayload.sidechain && tipPayload.sidechain.stateDigest) {
    const dig = stateDigest(loadedState);
    if (dig === String(tipPayload.sidechain.stateDigest)) {
      state = _cloneState(loadedState);
      source = 'digest-match';
    }
  }

  if (!state) {
    state = createInitialState();
    source = 'genesis';
    if (tipPayload && tipPayload.clock != null) {
      warning = `no snapshot for beacon clock ${tipPayload.clock}; reset to genesis`;
    }
  }

  let unsealedApplied = 0;
  if (replay && journalEntries.length) {
    const r = replayUnsealedJournalEntries(state, journalEntries, policy);
    state = r.state;
    unsealedApplied = r.applied;
  }

  return { state, source, unsealedApplied, warning };
}

/**
 * Serialize async work on a single chain (patch submits, reorg vs patch races).
 * @returns {function(function(): Promise): Promise}
 */
function createSerializeQueue () {
  let tail = Promise.resolve();
  return function runSerialized (fn) {
    const next = tail.then(() => fn());
    // Keep queue alive after rejections
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

/**
 * Build GenericMessage / activity JSON body for a statechain patch proposal.
 * @param {Object} proposal
 * @param {number} proposal.basisClock
 * @param {string} proposal.basisDigest
 * @param {Array<Object>} proposal.patches
 * @param {Object} [proposal.federationWitness]
 */
function encodeSidechainStatePatchMessage (proposal) {
  return {
    type: SIDECHAIN_STATE_PATCH_TYPE,
    version: 1,
    kind: SIDECHAIN_PATCH_KIND,
    basisClock: Number(proposal.basisClock),
    basisDigest: String(proposal.basisDigest || ''),
    patches: jsonSafe(proposal.patches || []),
    federationWitness: proposal.federationWitness || null
  };
}

/**
 * @param {object} body
 * @returns {Object}
 */
function parseSidechainStatePatchMessage (body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body must be an object' };
  if (body.patchesCanonical != null || body.catalogCanonical != null) {
    const legacy = require('./message').decodeLegacyBody(SIDECHAIN_STATE_PATCH_TYPE, body);
    if (!legacy) return { ok: false, error: 'patches required' };
    body = legacy;
  }
  const type = body.type || body['@type'];
  if (type && type !== SIDECHAIN_STATE_PATCH_TYPE && body.kind !== SIDECHAIN_PATCH_KIND) {
    return { ok: false, error: 'not a SIDECHAIN_STATE_PATCH message' };
  }
  if (!Array.isArray(body.patches) || !body.patches.length) {
    return { ok: false, error: 'patches required' };
  }
  const basisClock = body.basisClock != null ? Number(body.basisClock) : NaN;
  if (!Number.isFinite(basisClock)) return { ok: false, error: 'basisClock required' };
  return {
    ok: true,
    proposal: {
      basisClock,
      basisDigest: body.basisDigest != null ? String(body.basisDigest) : '',
      patches: body.patches,
      federationWitness: body.federationWitness || null
    }
  };
}

/**
 * Fail-closed check of federation witnesses on a loaded beacon epoch chain.
 * @param {Array<Object>} epochChain
 * @param {string[]} validators
 * @param {number} threshold
 * @returns {{ ok: boolean, failures: Array<{ clock: *, reason: string }> }}
 */
function verifyEpochChainFederationWitnesses (epochChain, validators, threshold) {
  const failures = [];
  const pubs = Array.isArray(validators) ? validators : [];
  if (!pubs.length) return { ok: true, failures };
  const thr = Math.max(1, Number(threshold) || 1);
  const chain = Array.isArray(epochChain) ? epochChain : [];
  for (const e of chain) {
    if (!e || e.type !== 'BEACON_EPOCH' || !e.payload) continue;
    const buf = Buffer.from(beaconSigning().signingStringForBeaconEpoch(e.payload), 'utf8');
    const ok = beaconSigning().verifyFederationWitnessOnMessage(buf, e.federationWitness, pubs, thr);
    if (!ok) {
      failures.push({
        clock: e.payload.clock,
        reason: 'federationWitness missing or invalid'
      });
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Operator/UI summary of the append-only journal (no full patch bodies by default).
 * @param {*} fs
 * @param {Object} [opts]
 * @param {number} [opts.limit]
 * @param {boolean} [opts.includePatches]
 */
function summarizeJournal (fs, opts = {}) {
  const doc = loadJournalDoc(fs);
  const limit = Math.max(1, Math.min(500, Number(opts.limit) || 50));
  const includePatches = !!opts.includePatches;
  const unsealedCount = doc.entries.filter((e) => e && e.sealedBeaconClock == null).length;
  const slice = doc.entries.slice(-limit).reverse();
  const entries = slice.map((e) => {
    const row = {
      seq: e.seq,
      at: e.at || null,
      basisClock: Number(e.basisClock) || 0,
      clock: Number(e.clock) || 0,
      sealedBeaconClock: e.sealedBeaconClock != null ? Number(e.sealedBeaconClock) : null,
      basisDigest: e.basisDigest || null,
      newDigest: e.newDigest || null,
      patchDigest: e.patchDigest || null,
      opCount: Array.isArray(e.patches) ? e.patches.length : 0,
      paths: Array.isArray(e.patches)
        ? e.patches.map((p) => (p && p.path != null ? String(p.path) : '')).filter(Boolean).slice(0, 12)
        : []
    };
    if (includePatches) row.patches = e.patches || [];
    return row;
  });
  return {
    version: 1,
    path: SIDECHAIN_JOURNAL_PATH,
    entryCount: doc.entries.length,
    unsealedCount,
    entries
  };
}

/**
 * Operator/UI list of sealed snapshots keyed by beacon clock (digests, not full content).
 * @param {*} fs
 * @param {Object} [opts]
 * @param {number} [opts.limit]
 * @param {boolean} [opts.includeContent]
 */
function summarizeSnapshots (fs, opts = {}) {
  const doc = loadSnapshotsDoc(fs);
  const limit = Math.max(1, Math.min(500, Number(opts.limit) || 50));
  const includeContent = !!opts.includeContent;
  const clocks = Object.keys(doc.byClock)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => b - a)
    .slice(0, limit);
  const snapshots = clocks.map((beaconClock) => {
    const s = doc.byClock[String(beaconClock)];
    const state = {
      version: Number(s && s.version) || 1,
      clock: Number(s && s.clock) || 0,
      content: (s && s.content && typeof s.content === 'object') ? s.content : {}
    };
    const row = {
      beaconClock,
      sidechainClock: state.clock,
      stateDigest: stateDigest(state)
    };
    if (includeContent) {
      row.content = state.content;
      row.version = state.version;
    }
    return row;
  });
  return {
    version: 1,
    path: SIDECHAIN_SNAPSHOTS_PATH,
    snapshotCount: Object.keys(doc.byClock).length,
    snapshots
  };
}

/**
 * Build a federation witness map for a sidechain patch proposal (1-of-n per available key).
 * @param {Object} opts
 * @param {Object} opts.proposal
 * @param {Object} opts.signKey
 * @param {Array<string>} [opts.validators]
 * @param {number} [opts.threshold]
 * @returns {object|null}
 */
function buildFederationWitnessForSidechainPatch ({ proposal, signKey, validators = [], threshold = 1 }) {
  if (!signKey || typeof signKey.signSchnorr !== 'function') return null;
  // Watch-only keys expose signSchnorr but throw "Cannot sign without private key".
  if (!keyHasPrivateSigningMaterial(signKey)) return null;
  const msgBuf = Buffer.from(signingStringForSidechainStatePatch(proposal), 'utf8');
  const sigHex = signKey.signSchnorr(msgBuf, SIDECHAIN_STATE_TAG).toString('hex');
  const pk = signKey.pubkey != null ? String(signKey.pubkey) : '';
  if (!pk) return null;
  const witness = { version: 1, signatures: { [pk]: sigHex } };
  if (Array.isArray(validators) && validators.length) {
    witness.validators = validators.slice();
    witness.threshold = Math.max(1, Number(threshold) || 1);
  }
  return witness;
}

/**
 * Verify a k-of-n witness over a sidechain patch proposal.
 * @param {{ basisClock: number, basisDigest: string, patches: object[] }} proposal
 * @param {object|null} witness
 * @param {string[]} validators
 * @param {number} threshold
 * @returns {boolean}
 */
function verifySidechainPatchWitness (proposal, witness, validators, threshold) {
  if (!witness) return false;
  const msgBuf = Buffer.from(signingStringForSidechainStatePatch(proposal), 'utf8');
  return beaconSigning().verifyFederationWitnessOnMessage(msgBuf, witness, validators, threshold, undefined, SIDECHAIN_STATE_TAG);
}

/**
 * Encode, optionally witness, and AMP-sign a SIDECHAIN_STATE_PATCH message.
 * @param {Object} opts
 * @param {Object} opts.proposal
 * @param {Object} [opts.signKey]
 * @param {Object|null} [opts.federationWitness]
 * @returns {Message}
 */
function buildSignedSidechainPatchMessage ({ proposal, signKey, federationWitness = null }) {
  const { fromLegacyBody } = require('./message');
  const witness = federationWitness != null
    ? federationWitness
    : (signKey ? buildFederationWitnessForSidechainPatch({ proposal, signKey }) : null);
  const body = encodeSidechainStatePatchMessage(Object.assign({}, proposal, {
    federationWitness: witness
  }));
  const msg = fromLegacyBody('SIDECHAIN_STATE_PATCH', body);
  // Only AMP-sign when the key has private material. Message#signWithKey throws on
  // public-only keys; do not probe Message#signWithKey (always present).
  if (signKey && keyHasPrivateSigningMaterial(signKey) && typeof signKey.sign === 'function') {
    msg.signWithKey(signKey);
  }
  return msg;
}

return {
  SIDECHAIN_STATE_TAG,
  verifySidechainPatchWitness,
  SIDECHAIN_STATE_PATH,
  SIDECHAIN_SNAPSHOTS_PATH,
  SIDECHAIN_JOURNAL_PATH,
  SIDECHAIN_PATCH_KIND,
  SIDECHAIN_STATE_PATCH_TYPE,
  signingStringForSidechainStatePatch,
  patchCommitmentDigestHex,
  createInitialState,
  stateDigest,
  parseStatechainPathPolicy,
  validatePatchesAgainstPolicy,
  applyPatchesToState,
  loadState,
  persistState,
  loadStateAt,
  persistStateAt,
  normalizeContractId,
  storePathsForContract,
  parentSealPath,
  namespaceHeadFromState,
  patchesForNamespaceHead,
  ensureContractStatechain,
  loadSnapshotForBeaconClock,
  saveSnapshotForBeaconClockSync,
  pruneSnapshotsForRemovedBeaconClocksSync,
  pruneSnapshotsAfterBeaconClockSync,
  loadJournalDoc,
  appendJournalEntrySync,
  sealJournalThroughSidechainClockSync,
  pruneJournalForRemovedBeaconClocksSync,
  replayUnsealedJournalEntries,
  resolveStateForBeaconTip,
  createSerializeQueue,
  encodeSidechainStatePatchMessage,
  parseSidechainStatePatchMessage,
  buildFederationWitnessForSidechainPatch,
  buildSignedSidechainPatchMessage,
  verifyEpochChainFederationWitnesses,
  summarizeJournal,
  summarizeSnapshots
};

})();
Chain.sidechain = chainSidechain;
