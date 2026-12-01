'use strict';

// Constants
const {
  MAX_CHAT_MESSAGE_LENGTH,
  INPUT_HINT,
  BITCOIN_GENESIS
} = require('../constants');

// Internal Dependencies
const os = require('os');
const path = require('path');
const EventEmitter = require('events').EventEmitter;

// External Dependencies
const merge = require('lodash.merge');
const pointer = require('json-pointer'); // TODO: move uses to App
const monitor = require('fast-json-patch'); // TODO: move uses to App

// Fabric Types
const Service = require('./service');
const { FabricShell } = Service;
const Peer = require('./peer');
const Actor = require('./actor');
const Message = require('./message');
const Hash256 = require('./hash256');
const Identity = require('./identity');
const Environment = require('./environment');
const Filesystem = require('./filesystem');
const Wallet = require('./wallet');
const Key = require('./key');

// Functions
const truncateMiddle = require('../functions/truncateMiddle');
const { chatTextOf, chatActorIdOf, formatChatLogLine } = require('../functions/fabricChatText');
const { tryParsePersistedJson, tryParseWireJson, messageDataToString } = require('../functions/wireJson');
const { stringifyRedacted } = require('../functions/redactSecrets');
const { CliDocumentExchange } = require('./documentBook').exchange;
const { findSession, listRefundCandidates } = require('./documentBook');
const cliContracts = (function () {

/**
 * CLI **shell packs** — local contracts that implement the `cli.shell` interface.
 *
 * In Fabric, **contracts** means *all* agreements beyond the base peer protocol.
 * A contract is not tagged with a single `kind`; it advertises **interfaces**
 * (capabilities). Hub-registry published contracts (Hub first on the public
 * network) are the durable set; these packs are local TUI surfaces. See
 * `docs/CONTRACTS.md`.
 *
 * Each pack maps slash-commands → CLI handlers and can be enabled/disabled
 * without removing code (`/contracts enable|disable <id>`). Defaults match the
 * full TUI; `debug` is off for release.
 */

/**
 * @param {object} spec
 * @param {string} spec.id
 * @param {string} spec.title
 * @param {string} [spec.description]
 * @param {boolean} [spec.defaultEnabled=true]
 * @param {boolean} [spec.required=false] when true, cannot be disabled
 * @param {string[]} [spec.interfaces] extra interfaces beyond `cli.shell`
 * @param {Object.<string, string>} spec.commands command → method name on CLI
 * @returns {Readonly<object>}
 */
function defineContract (spec = {}) {
  if (!spec.id || typeof spec.id !== 'string') throw new Error('contract id is required');
  if (!spec.title || typeof spec.title !== 'string') throw new Error('contract title is required');
  if (!spec.commands || typeof spec.commands !== 'object') {
    throw new Error('contract commands map is required');
  }
  const extra = Array.isArray(spec.interfaces) ? spec.interfaces.map(String) : [];
  const interfaces = Object.freeze(['cli.shell'].concat(extra.filter((x) => x !== 'cli.shell')));
  return Object.freeze({
    id: String(spec.id),
    title: String(spec.title),
    description: String(spec.description || ''),
    defaultEnabled: spec.defaultEnabled !== false,
    required: spec.required === true,
    commands: Object.freeze(Object.assign({}, spec.commands)),
    interfaces,
    '@type': 'FabricCliContract'
  });
}

/** @deprecated use {@link defineContract} */
const defineApplication = defineContract;

/** Built-in CLI contract catalog (order = `/contracts` listing). */
const CLI_CONTRACTS = Object.freeze([
  defineContract({
    id: 'core',
    title: 'Core',
    description: 'Shell essentials + contract surface management (always on)',
    required: true,
    commands: {
      help: '_handleHelpRequest',
      quit: '_handleQuitRequest',
      exit: '_handleQuitRequest',
      clear: '_handleClearRequest',
      flush: '_handleFlushRequest',
      alias: '_handleAliasRequest',
      settings: '_handleSettingsRequest',
      set: '_handleSetRequest',
      get: '_handleGetRequest',
      identity: '_handleIdentityRequest',
      unlock: '_handleUnlockRequest',
      lock: '_handleLockRequest',
      contracts: '_handleContractsCommand'
    }
  }),
  defineContract({
    id: 'network',
    title: 'Network',
    description: 'Peers, connect/disconnect, service status',
    commands: {
      peers: '_handlePeerListRequest',
      rotate: '_handleRotateRequest',
      connect: '_handleConnectRequest',
      disconnect: '_handleDisconnectRequest',
      service: '_handleServiceCommand',
      channels: '_handleChannelRequest',
      join: '_handleJoinRequest'
    }
  }),
  defineContract({
    id: 'documents',
    title: 'Documents',
    description: 'Local library, consent file path, inventory catalog',
    commands: {
      import: '_handleImportCommand',
      publish: '_handlePublishCommand',
      request: '_handleRequestCommand',
      approve: '_handleApproveCommand',
      deny: '_handleDenyCommand',
      send: '_handleSendDocumentCommand',
      pending: '_handlePendingDocumentRequests',
      inventory: '_handleInventoryRequest',
      grant: '_handleGrantCommand'
    }
  }),
  defineContract({
    id: 'documents-market',
    title: 'Document Market',
    description: 'L1 offers, buy/confirm, claim watch, refunds, relay fees',
    interfaces: ['document-exchange', 'payment/escrow'],
    commands: {
      offers: '_handleOffersCommand',
      buy: '_handleBuyCommand',
      confirm: '_handleConfirmCommand',
      claimwatch: '_handleClaimWatchCommand',
      refund: '_handleRefundCommand',
      refunds: '_handleRefundsCommand',
      relayfees: '_handleRelayFeesCommand',
      commit: '_handleStorageCommitCommand',
      challenge: '_handleStorageChallengeCommand',
      respond: '_handleStorageRespondCommand',
      sweep: '_handleStorageSweepCommand'
    }
  }),
  defineContract({
    id: 'wallet',
    title: 'Wallet',
    description: 'Wallet and funding',
    commands: {
      wallet: '_handleWalletCommand',
      fund: '_handleFundRequest',
      generate: '_handleGenerateRequest'
    }
  }),
  defineContract({
    id: 'execution',
    title: 'Contract Execution',
    description: 'Create, deploy, subscribe, accept — runtime contract ops',
    interfaces: ['program'],
    commands: {
      subscribe: '_handleSubscribeRequest',
      create: '_handleCreateRequest',
      deploy: '_handleDeployRequest',
      accept: '_handleAcceptRequest',
      state: '_handleStateRequest'
    }
  }),
  defineContract({
    id: 'bitcoin',
    title: 'Bitcoin',
    description: 'Bitcoin / Lightning service commands and chain sync',
    commands: {
      bitcoin: '_handleBitcoinRequest',
      lightning: '_handleLightningRequest',
      sync: '_handleChainSyncRequest'
    }
  }),
  defineContract({
    id: 'explorer',
    title: 'Explorer',
    description: 'Block / tx / address explorer',
    commands: {
      block: '_handleBlockExplorerRequest',
      tx: '_handleTxExplorerRequest',
      address: '_handleAddressExplorerRequest',
      explorer: '_handleExplorerHelpRequest'
    }
  }),
  defineContract({
    id: 'debug',
    title: 'Debug',
    description: 'Developer diagnostics (quiet by default for release)',
    defaultEnabled: false,
    commands: {
      syncui: '_handleSyncUIRequest',
      listelements: '_handleListElementsRequest',
      testrpc: '_handleTestRPCRequest',
      createwallet: '_handleCreateWalletRequest',
      loadwallet: '_handleLoadWalletRequest',
      listwallets: '_handleListWalletsRequest',
      bitcoinhelp: '_handleBitcoinHelpRequest'
    }
  })
]);

/** @deprecated alias for {@link CLI_CONTRACTS} */
const APPLICATIONS = CLI_CONTRACTS;

/**
 * Resolve enabled flags from settings.
 *
 * Precedence:
 * 1. `defaultEnabled` / `required`
 * 2. `settings.cliContractsDisabled` (or legacy `applicationsDisabled`)
 * 3. `settings.cliContracts[id]` (or legacy `applications[id]`) boolean overrides
 *
 * @param {object} [settings]
 * @returns {Array<object>} contracts with `enabled` boolean
 */
function resolveEnabledContracts (settings = {}) {
  const disabled = new Set();
  const list = settings.cliContractsDisabled ||
    settings.contractsDisabled ||
    settings.applicationsDisabled ||
    settings.disabledApplications ||
    [];
  if (Array.isArray(list)) {
    for (const id of list) disabled.add(String(id));
  }
  const overrides = (settings.cliContracts && typeof settings.cliContracts === 'object')
    ? settings.cliContracts
    : ((settings.applications && typeof settings.applications === 'object')
      ? settings.applications
      : {});

  return CLI_CONTRACTS.map((contract) => {
    let enabled = contract.defaultEnabled;
    if (disabled.has(contract.id)) enabled = false;
    if (Object.prototype.hasOwnProperty.call(overrides, contract.id)) {
      enabled = !!overrides[contract.id];
    }
    if (contract.required) enabled = true;
    return Object.assign({}, contract, { enabled });
  });
}

/** @deprecated use {@link resolveEnabledContracts} */
const resolveEnabledApplications = resolveEnabledContracts;

/**
 * @param {string} id
 * @returns {object|null}
 */
function findCliContract (id) {
  const key = String(id || '').trim();
  return CLI_CONTRACTS.find((c) => c.id === key) || null;
}

/** @deprecated use {@link findCliContract} */
const findApplication = findCliContract;

return {
  defineContract,
  defineApplication,
  CLI_CONTRACTS,
  APPLICATIONS,
  resolveEnabledContracts,
  resolveEnabledApplications,
  findCliContract,
  findApplication
};

})();
const {
  CLI_CONTRACTS,
  resolveEnabledContracts,
  findCliContract
} = cliContracts;


// Services
const Bitcoin = require('../services/bitcoin');
const Lightning = require('../services/lightning');

// UI dependencies
// TODO: use Jade to render pre-registered components
// ```jade
// fabric-application
//   fabric-box
//   fabric-row
//     fabric-log
//     fabric-list
//   fabric-input
// ```
const blessed = require('blessed');

/**
 * Provides a Command Line Interface (CLI) for interacting with
 * the Fabric network using a terminal emulator.
 */

function loadLocalSettings () {
  try {
    return require('../settings/local');
  } catch (error) {
    if (error && error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return require('../settings/local.example');
  } catch (error) {
    if (error && error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  return {};
}

function oxfordJoin (list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return list.join(' and ');
  return list.slice(0, -1).join(', ') + ', and ' + list.slice(-1);
}

class CLI extends FabricShell {
  /**
   * Create a terminal-based interface for a {@link User}.
   * @param {Object} [settings] Configuration values.
   * @param {Array} [settings.currencies] List of currencies to support.
   */
  constructor (settings = {}) {
    super(settings);

    // Create and start environment to load configurations
    this.environment = new Environment();
    this.environment.start();

    // Determine Bitcoin settings:
    // - Preserve discovered bitcoin.conf credentials/host hints.
    // - Keep regtest as the default execution target unless explicitly overridden.
    const bitcoinConfigFound = this.environment.bitcoinConfig && this.environment.bitcoinConfig.found;
    const bitcoinSettings = bitcoinConfigFound
      ? { ...this.environment.bitcoinSettings }
      : { ...(settings.bitcoin || {}) };

    // Network policy:
    // 1) explicit CLI setting
    // 2) explicit nested bitcoin setting
    // 3) regtest default for interactive/local usage
    const explicitNetwork = settings.network || (settings.bitcoin && settings.bitcoin.network);
    bitcoinSettings.network = explicitNetwork || 'regtest';

    const defaultRPCPortByNetwork = {
      mainnet: 8332,
      testnet: 18332,
      signet: 38332,
      regtest: 18443,
      testnet4: 48332,
      testnet5: 18352
    };

    const explicitRPCPort = settings.bitcoin && Object.prototype.hasOwnProperty.call(settings.bitcoin, 'rpcport');
    if (!explicitRPCPort) {
      bitcoinSettings.rpcport = defaultRPCPortByNetwork[bitcoinSettings.network] || 18443;
    }

    // Explorer API fallback: hub.fabric.pub or custom URL
    const explorerUrl = process.env.FABRIC_EXPLORER_URL || (settings.bitcoin && settings.bitcoin.explorerBaseUrl);
    if (explorerUrl) bitcoinSettings.explorerBaseUrl = String(explorerUrl).replace(/\/+$/, '');

    // SPV / remote node: use FABRIC_BITCOIN_NODE (host or host:port) for mainnet without local bitcoind
    const spvNode = process.env.FABRIC_BITCOIN_NODE || (settings.bitcoin && settings.bitcoin.spvNode);
    if (spvNode) {
      const defaultHost = '192.168.50.5';
      const [host, port] = String(spvNode).split(':');
      bitcoinSettings.host = (host && host.length > 1 && !/^1$|^true$/i.test(host)) ? host : defaultHost;
      if (port) bitcoinSettings.rpcport = parseInt(port, 10);
      bitcoinSettings.managed = false;
      if (!explicitNetwork) bitcoinSettings.network = 'mainnet';
    }

    // Managed mode policy:
    // - Allow managed startup on all supported networks by default.
    // - Bitcoin service will still disable managed mode at runtime if it detects
    //   a reachable same-network bitcoind.
    const explicitManaged = settings.bitcoin && Object.prototype.hasOwnProperty.call(settings.bitcoin, 'managed');
    const shouldAutoManageBitcoin = explicitManaged
      ? settings.bitcoin.managed
      : true;

    const defaultDatadirByNetwork = {
      regtest: './stores/bitcoin-regtest',
      signet: './stores/bitcoin-signet',
      mainnet: './stores/bitcoin-mainnet',
      testnet: './stores/bitcoin-testnet',
      testnet4: './stores/bitcoin-testnet4',
      testnet5: './stores/bitcoin-testnet5'
    };

    // Assign Settings
    this.settings = merge({
      debug: false,
      verbosity: 1,
      ephemeral: false,
      listen: false,
      peering: true,
      render: true,
      services: [],
      /** Per-contract CLI surface enable overrides: `{ explorer: false, debug: true }`. */
      cliContracts: {},
      /** Explicit disable list of CLI contract ids. `core` cannot be disabled. */
      cliContractsDisabled: [],
      network: bitcoinSettings.network,
      interval: 1000,
      port: 7777, // Default port
      bitcoin: merge({
        enable: bitcoinConfigFound || (settings.bitcoin && settings.bitcoin.enable), // Enable if config found OR explicitly enabled in settings
        mode: 'rpc', // Always use RPC mode for connections
        managed: shouldAutoManageBitcoin,
        enforceIsolatedRegtest: true,
        host: 'localhost',
        port: 8443,
        rpcport: defaultRPCPortByNetwork[bitcoinSettings.network] || 18443,
        secure: false,
        // Use per-network isolated datadirs by default; callers can override.
        datadir: defaultDatadirByNetwork[bitcoinSettings.network]
      }, bitcoinSettings), // Bitcoin settings from config/user take precedence
      lightning: {
        enable: false, // Disabled by default
        mode: 'socket',
        path: './stores/lightning-playnet/regtest/lightning-rpc'
      },
      storage: {
        path: `${process.env.HOME}/.fabric/console`
      },
      peers: [
        'localhost:7778' // Add our chat peer by default
      ],
      // Add key settings
      seed: null,
      xprv: null,
      passphrase: null
    }, settings);

    // Populate RPC probe candidates from environment so Bitcoin service can
    // detect/reuse a local bitcoind without doing filesystem/OS probing itself.
    this.settings.bitcoin.rpcProbeCandidates = this.environment.getBitcoinRPCCandidates(this.settings.bitcoin);

    // Keep Lightning pinned to the same Bitcoin RPC endpoint/credentials used by
    // the Bitcoin service so CLN startup checks don't drift.
    this.settings.lightning = this.settings.lightning || {};
    if (!this.settings.lightning.network) this.settings.lightning.network = this.settings.bitcoin.network;
    this.settings.lightning.bitcoin = merge({
      host: this.settings.bitcoin.host,
      rpcport: this.settings.bitcoin.rpcport,
      datadir: this.settings.bitcoin.datadir,
      rpcuser: this.settings.bitcoin.rpcuser || this.settings.bitcoin.username,
      rpcpassword: this.settings.bitcoin.rpcpassword || this.settings.bitcoin.password
    }, this.settings.lightning.bitcoin || {});

    // Initialize key with proper settings
    this.key = new Key({
      seed: this.settings.seed,
      xprv: this.settings.xprv,
      passphrase: this.settings.passphrase,
      network: this.settings.network
    });

    // Ensure key has required properties
    if (!this.key.private || !this.key.public || !this.key.sign) {
      // Generate new key if properties are missing
      this.key = new Key();
    }

    // Properties
    this.screen = null;
    this.history = [];

    this.aliases = {};
    this.channels = {};
    this.commands = {};
    /** @type {Map<string, object>} id → CLI contract descriptor (+ enabled) */
    this.cliContracts = new Map();
    /** @type {Map<string, string>} command → contract id */
    this._commandOwners = new Map();
    this.contracts = {};
    /**
     * Canonical headless document-exchange surface (CLI packs `documents` +
     * `documents-market`). Blessed handlers below are thin adapters.
     * @see functions/cliDocumentExchange.js
     * @see docs/L1_DOCUMENT_EXCHANGE.md
     */
    this.documentExchange = new CliDocumentExchange({
      getPeer: () => this.node,
      getBitcoin: () => this.bitcoin,
      getWallet: () => this.wallet,
      getFilesystem: () => this.fs,
      getSettings: () => this.settings,
      getNetworkName: () => (this.settings && this.settings.network) || 'regtest',
      onNotice: (msg) => this._appendMessage(msg),
      onWarning: (msg) => this._appendWarning(msg)
    });
    this.documents = this.documentExchange.documents;
    /** Last remote inventory catalogs keyed by peer address. */
    this.remoteInventories = this.documentExchange.remoteInventories;
    this.offerBook = this.documentExchange.offerBook;
    /** @type {Map<string, object>} */
    this.purchaseSessions = this.documentExchange.purchaseSessions;
    /** Paid (documentId|blobIndex|contentHash) keys — blocks double-pay. */
    this.paidSettlements = this.documentExchange.paidSettlements;
    this.elements = {};
    this.peers = {};
    this.requests = {};
    this.services = {};
    this.connections = {};
    this._originalConsole = null;

    // Add reconnection tracking
    this.reconnectTimers = {};
    this.reconnectAttempts = {};

    // Add sync operation tracking to prevent concurrent operations
    this.syncInProgress = {
      chain: false,
      balance: false,
      contracts: false,
      unspent: false
    };

    this.fs = new Filesystem(this.settings.storage);

    // State
    this._state = {
      anchor: null,
      balances: {
        confirmed: 0,
        immature: 0,
        trusted: 0,
        unconfirmed: 0,
      },
      content: {
        actors: {},
        bitcoin: {
          best: null,
          genesis: BITCOIN_GENESIS
        },
        documents: {},
        messages: {}
      },
      contracts: {},
      clock: 0
    };

    this.attachWallet();
    this.identity = new Identity(this.settings);
    this._loadPeer();
    this._loadBitcoin();
    this._loadLightning();

    // Default to META mode for vi-style interaction
    this.mode = 'META';

    // Chainable
    return this;
  }

  assumeIdentity (key) {
    this.identity = new Identity(key);
    return this;
  }

  attachWallet (wallet) {
    if (!wallet) wallet = new Wallet(this.settings);

    this.wallet = wallet;

    return this;
  }

  flush () {
    this.fs.delete('STATE');
    return this;
  }

  _loadPeer () {
    const file = this.fs.readFile('STATE');
    let state = {};
    if (file) {
      const text = typeof file === 'string' ? file : String(file);
      const pr = tryParsePersistedJson(text);
      if (pr.ok && pr.value !== null && typeof pr.value === 'object' && !Array.isArray(pr.value)) {
        state = pr.value;
      }
    }

    const peerOpts = {
      debug: this.settings.debug,
      network: this.settings.network,
      interface: this.settings.interface,
      port: this.settings.port,
      peers: this.settings.peers,
      networking: true, // Ensure networking is always enabled
      state: state,
      upnp: this.settings.upnp,
      key: this.identity.settings,
      // Consenting peer file exchange (CLI): serve catalog; do not auto-send on request.
      serveLocalDocumentInventory: this.settings.serveLocalDocumentInventory !== false,
      announceDocumentsOnPeerConnect: this.settings.announceDocumentsOnPeerConnect !== false,
      autoFulfillDocumentRequests: this.settings.autoFulfillDocumentRequests === true,
      relayPrivateDocumentRequests: this.settings.relayPrivateDocumentRequests !== false,
      attachInventoryHtlc: !!this.settings.attachInventoryHtlc,
      inventoryHtlcLocktimeHeight: this.settings.inventoryHtlcLocktimeHeight || null,
      documentRelayFeeSats: this.settings.documentRelayFeeSats != null ? this.settings.documentRelayFeeSats : null,
      documentRelayFeeBps: this.settings.documentRelayFeeBps != null ? this.settings.documentRelayFeeBps : 100,
      documentRelayMaxHops: this.settings.documentRelayMaxHops != null ? this.settings.documentRelayMaxHops : 4
    };

    // Create and assign Peer instance as the `node` property
    this.node = new Peer(peerOpts);
    this._peerAliasByPubkey = this._peerAliasByPubkey || {};

    if (this.settings.debug) {
      this.node.on('debug', (msg) => {
        this._appendDebug(`[PEER] ${msg}`);
      });
    }

    return this;
  }

  _loadBitcoin () {
    this.bitcoin = new Bitcoin(this.settings.bitcoin);
    return this;
  }

  _loadLightning () {
    this.lightning = new Lightning(this.settings.lightning);
    return this;
  }

  _getDefaultBitcoinDatadir () {
    switch (os.platform()) {
      case 'darwin': // macOS
        return path.join(os.homedir(), 'Library', 'Application Support', 'Bitcoin');
      case 'win32': // Windows
        return path.join(os.homedir(), 'AppData', 'Roaming', 'Bitcoin');
      default: // Linux and other Unix-like systems
        return path.join(os.homedir(), '.bitcoin');
    }
  }

  async bootstrap () {
    try {
      await this.fs.start();
      return true;
    } catch (exception) {
      this._appendError(`Could not bootstrap: ${exception}`);
      return false;
    }
  }

  async tick () {
    // Poll for new information with much more conservative throttling
    // Only sync Bitcoin data every 30 ticks (30 seconds) to avoid overwhelming RPC
    if (this._state.clock % 30 === 0 && this.settings.bitcoin.enable) {
      if (this.settings.debug) this._appendMessage(`Tick ${this._state.clock}: syncing Bitcoin displays...`);
      try {
        await this._syncChainDisplay();
        // Wait between RPC calls to avoid queue depth issues
        await new Promise(resolve => setTimeout(resolve, 1000));
        await this._syncBalance();
      } catch (exception) {
        this._appendError(`Sync failed during tick: ${exception.message}`);
      }
    }

    // Sync contracts and unspent even less frequently
    if (this._state.clock % 60 === 0) {
      try {
        await this._syncContracts();
        await new Promise(resolve => setTimeout(resolve, 1000));
        await this._syncUnspent();
      } catch (exception) {
        this._appendError(`Contract/unspent sync failed: ${exception.message}`);
      }
    }

    // Increment clock and commit
    this._state.clock++;
    this.commit();
  }

  /**
   * Starts (and renders) the CLI.
   */
  async start () {
    // Register composable CLI contracts (default-on surfaces; disable via /contracts).
    this._loadCliContracts();

    // Services
    this._registerService('bitcoin', Bitcoin);
    this._registerService('lightning', Lightning);

    await this.bootstrap();

    if (this.settings.render) {
      // Render UI
      this.render();
      this._installConsoleBridge();
    }

    // Log the listening port and peer list when debugging is enabled
    if (this.settings.debug) {
      this._appendDebug(`[FABRIC:CLI] Listening on port: ${this.settings.port}`);
      this._appendDebug(`[FABRIC:CLI] Peer list: ${JSON.stringify(this.settings.peers)}`);
    }

    // ## Bindings
    this.on('log', this._handleSourceLog.bind(this));
    this.on('debug', this._handleSourceDebug.bind(this));
    this.on('error', this._handleSourceError.bind(this));
    this.on('warning', this._handleSourceWarning.bind(this));

    // ## P2P message handlers
    this.node.on('log', this._handlePeerLog.bind(this));
    this.node.on('ready', this._handleNodeReady.bind(this));
    this.node.on('debug', this._handlePeerDebug.bind(this));
    this.node.on('error', this._handlePeerError.bind(this));
    this.node.on('warning', this._handlePeerWarning.bind(this));
    this.node.on('message', this._handlePeerMessage.bind(this));
    this.node.on('changes', this._handlePeerChanges.bind(this));
    this.node.on('commit', this._handlePeerCommit.bind(this));
    this.node.on('state', this._handlePeerState.bind(this));
    this.node.on('chat', this._handlePeerChat.bind(this));
    this.node.on('peerAlias', this._handlePeerAlias.bind(this));
    this.node.on('upnp', this._handlePeerUPNP.bind(this));
    this.node.on('actorset', this._handleActorSet.bind(this));
    this.node.on('contractset', this._handleContractSet.bind(this));
    // this.node.on('peerset', this._handlePeerSet.bind(this));

    // ## Raw Connections
    this.node.on('connection', this._handleConnection.bind(this));
    this.node.on('connections:open', this._handleConnectionOpen.bind(this));
    this.node.on('connections:close', this._handleConnectionClose.bind(this));
    this.node.on('connection:error', this._handleConnectionError.bind(this));

    // ## Peer Events
    this.node.on('peer', this._handlePeer.bind(this));
    this.node.on('peer:candidate', this._handlePeerCandidate.bind(this));
    this.node.on('session:update', this._handleSessionUpdate.bind(this));

    // ## Document Exchange
    this.node.on('DocumentPublish', this._handlePeerDocumentPublish.bind(this));
    this.node.on('DocumentRequest', this._handlePeerDocumentRequest.bind(this));
    this.node.on('documentRequestPending', this._handlePeerDocumentRequestPending.bind(this));
    this.node.on('inventoryResponse', this._handlePeerInventoryResponse.bind(this));
    this.node.on('file', this._handlePeerFileReceive.bind(this));
    this.node.on('documentReceived', this._handlePeerDocumentReceived.bind(this));
    this.node.on('documentBlobRejected', this._handlePeerDocumentBlobRejected.bind(this));
    this.node.on('documentCiphertextReceived', this._handlePeerDocumentCiphertextReceived.bind(this));
    this.node.on('documentAwaitingKey', this._handlePeerDocumentAwaitingKey.bind(this));
    this.node.on('documentOpened', this._handlePeerDocumentOpened.bind(this));

    // ## Anchor handlers
    // ### Bitcoin
    if (this.settings.bitcoin && this.settings.bitcoin.enable) {
      if (!this.bitcoin) {
        throw new Error('Bitcoin service is not initialized. Check your settings and environment.');
      }
      this.bitcoin.on('debug', this._handleBitcoinDebug.bind(this));
      this.bitcoin.on('ready', this._handleBitcoinReady.bind(this));
      this.bitcoin.on('error', this._handleBitcoinError.bind(this));
      this.bitcoin.on('warning', this._handleBitcoinWarning.bind(this));
      this.bitcoin.on('message', this._handleBitcoinMessage.bind(this));
      this.bitcoin.on('log', this._handleBitcoinLog.bind(this));
      this.bitcoin.on('commit', this._handleBitcoinCommit.bind(this));
      this.bitcoin.on('sync', this._handleBitcoinSync.bind(this));
      this.bitcoin.on('block', this._handleBitcoinBlock.bind(this));
      this.bitcoin.on('transaction', this._handleBitcoinTransaction.bind(this));
      if (this.wallet && typeof this.wallet.trust === 'function') {
        this.wallet.trust(this.bitcoin);
        this.wallet.on('walletTransaction', this._handleWalletTransaction.bind(this));
        this.wallet.on('htlcClaim', this._handleWalletHtlcClaim.bind(this));
        this.wallet.on('htlcFunding', this._handleWalletHtlcFunding.bind(this));
        this.wallet.on('htlcRefund', this._handleWalletHtlcRefund.bind(this));
      }
    }

    // #### Lightning
    if (this.settings.lightning && this.settings.lightning.enable) {
      this.lightning.on('debug', this._handleLightningDebug.bind(this));
      this.lightning.on('ready', this._handleLightningReady.bind(this));
      this.lightning.on('error', this._handleLightningError.bind(this));
      this.lightning.on('warning', this._handleLightningWarning.bind(this));
      this.lightning.on('message', this._handleLightningMessage.bind(this));
      this.lightning.on('log', this._handleLightningLog.bind(this));
      this.lightning.on('commit', this._handleLightningCommit.bind(this));
      this.lightning.on('sync', this._handleLightningSync.bind(this));
      // this.lightning.on('transaction', this._handleLightningTransaction.bind(this));
    }

    // this.on('debug', this._appendDebug.bind(this));

    // const events = this.trust(this.lightning);

    // ## Start all services
    for (const [name, _service] of Object.entries(this.services)) {
      // Skip when service name not found in settings
      if (!this.settings.services.includes(name)) continue;
      // Anchor services are started below with explicit ordering.
      if (name === 'bitcoin' || name === 'lightning') continue;
      this._appendDebug(`Service "${name}" is enabled.  Starting...`);
      this.trust(this.services[name], name);

      try {
        await this.services[name].start();
        this._appendDebug(`The service named "${name}" has started!`);
      } catch (exception) {
        this._appendError(`The service named "${name}" could not start:\n${exception}`);
      }
    }

    // ## Track state changes
    this.observer = monitor.observe(this._state.content);

    // Bind remaining internals
    // TODO: enable
    // this.on('changes', this._handleChanges.bind(this));

    // ## Start P2P node FIRST (so peer connections happen immediately)
    if (this.settings.peering) {
      if (this.settings.debug) {
        this._appendDebug(`[FABRIC:CLI] About to start node with peers: ${JSON.stringify(this.node.settings.peers)}`);
        this._appendDebug(`[FABRIC:CLI] About to start node with networking: ${this.node.settings.networking}`);
      }
      this._appendDebug('[FABRIC:CLI] Starting P2P node...');
      await this.node.start();
      this._appendDebug('[FABRIC:CLI] P2P node started');
    }

    // ## Start Anchor Services (asynchronously so the TUI remains responsive)
    let bitcoinStartPromise = null;

    // Start Bitcoin service first
    if (this.settings.bitcoin && this.settings.bitcoin.enable) {
      this._appendDebug('[FABRIC:CLI] Starting Bitcoin service (async)...');
      bitcoinStartPromise = this.bitcoin.start().then(() => {
        this._appendDebug('[FABRIC:CLI] Bitcoin service started');
        return true;
      }).catch((exception) => {
        this._appendError(`[FABRIC:CLI] Bitcoin service failed to start: ${exception.message || exception}`);
        throw exception;
      });
    }

    // Start Lightning service only after Bitcoin startup settles.
    if (this.settings.lightning && this.settings.lightning.enable) {
      const startLightning = async () => {
        if (bitcoinStartPromise) {
          try {
            await bitcoinStartPromise;
          } catch {
            this._appendError('[FABRIC:CLI] Skipping Lightning startup because Bitcoin did not start successfully');
            return;
          }
        }

        // If Bitcoin is in degraded mode (no reachable RPC), Lightning cannot start.
        if (this.bitcoin && this.bitcoin._rpcReady === false) {
          this._appendWarning('[FABRIC:CLI] Skipping Lightning startup because Bitcoin RPC is not reachable');
          return;
        }

        // Refresh Lightning's Bitcoin RPC settings from the started Bitcoin service.
        // Bitcoin startup may normalize or auto-detect host/port/auth at runtime.
        if (this.bitcoin && this.lightning) {
          this.lightning.settings.network = this.bitcoin.settings.network;
          this.lightning.settings.bitcoin = merge({}, this.lightning.settings.bitcoin || {}, {
            host: this.bitcoin.settings.host,
            rpcport: this.bitcoin.settings.rpcport,
            datadir: this.bitcoin.settings.datadir,
            rpcuser: this.bitcoin.settings.rpcuser || this.bitcoin.settings.username,
            rpcpassword: this.bitcoin.settings.rpcpassword || this.bitcoin.settings.password
          });
        }

        this._appendDebug('[FABRIC:CLI] Starting Lightning service (async)...');
        try {
          await this.lightning.start();
          this._appendDebug('[FABRIC:CLI] Lightning service started');
        } catch (exception) {
          this._appendError(`[FABRIC:CLI] Lightning service failed to start: ${exception.message || exception}`);
        }
      };

      startLightning();
    }

    // ## Attach Heartbeat
    this._heart = setInterval(this.tick.bind(this), this.settings.interval);

    // ## Emit Ready
    this.status = 'READY';
    this.emit('ready');

    // Chainable
    return this;
  }

  /**
   * Managed child processes this stop waits on.
   * @returns {Array<Object>}
   * @private
   */
  _shutdownSubprocesses () {
    const steps = [];
    const lightning = this.lightning;
    const bitcoin = this.bitcoin;
    if (this.settings && this.settings.lightning && this.settings.lightning.enable &&
        lightning && lightning.settings && lightning.settings.managed && lightning._child) {
      steps.push({ name: 'Lightning', state: 'waiting' });
    }
    if (this.settings && this.settings.bitcoin && this.settings.bitcoin.enable &&
        bitcoin && bitcoin._nodeProcess) {
      steps.push({ name: 'Bitcoin', state: 'waiting' });
    }
    return steps;
  }

  /**
   * Lines for the quit modal.
   * @param {Array<Object>} steps
   * @returns {Array<string>}
   * @private
   */
  _shutdownModalLines (steps) {
    const lines = ['Waiting for subprocesses to stop.', ''];
    for (const step of steps) lines.push(`  ${step.name.padEnd(10)} ${step.state}`);
    return lines;
  }

  _renderShutdownModal (steps) {
    if (!this.settings || !this.settings.render || !this.screen || !steps || !steps.length) return;
    const content = this._shutdownModalLines(steps).join('\n');
    if (!this.elements) this.elements = {};
    let box = this.elements.shutdown;
    if (!box) {
      if (typeof this.screen.append !== 'function') {
        if (typeof this.screen.render === 'function') this.screen.render();
        return;
      }
      box = blessed.box({
        parent: this.screen,
        top: 'center',
        left: 'center',
        width: 46,
        height: 'shrink',
        padding: { left: 1, right: 1 },
        border: { type: 'line' },
        label: ' Stopping ',
        content,
        tags: false,
        style: {
          border: { fg: 'cyan' },
          bg: 'black',
          fg: 'white'
        }
      });
      this.elements.shutdown = box;
    } else if (typeof box.setContent === 'function') {
      box.setContent(content);
    }
    if (typeof box.setFront === 'function') box.setFront();
    if (typeof this.screen.render === 'function') this.screen.render();
  }

  /**
   * Disconnect all interfaces and exit the process.
   */
  async stop () {
    if (this._stopping) return;
    this._stopping = true;

    // Clear all reconnection timers
    for (const address in this.reconnectTimers) {
      clearTimeout(this.reconnectTimers[address]);
    }

    this.reconnectTimers = {};
    this.reconnectAttempts = {};

    // Clear any in-progress sync operations
    this.syncInProgress = {
      chain: false,
      balance: false,
      contracts: false,
      unspent: false
    };

    if (this._heart) {
      clearInterval(this._heart);
      this._heart = null;
    }

    // Stop anchors before tearing down the peer node to avoid orphaned managed daemons.
    const steps = this._shutdownSubprocesses();
    const paint = () => this._renderShutdownModal(steps);
    const mark = (name, state) => {
      const step = steps.find((item) => item.name === name);
      if (!step) return;
      step.state = state;
      paint();
    };
    paint();

    if (this.settings.lightning && this.settings.lightning.enable && this.lightning && typeof this.lightning.stop === 'function') {
      mark('Lightning', 'stopping');
      try {
        await this.lightning.stop();
        mark('Lightning', 'stopped');
      } catch (exception) {
        mark('Lightning', 'failed');
        this._appendError(`[FABRIC:CLI] Lightning stop error: ${exception.message || exception}`);
      }
    }

    if (this.settings.bitcoin && this.settings.bitcoin.enable && this.bitcoin && typeof this.bitcoin.stop === 'function') {
      mark('Bitcoin', 'stopping');
      try {
        await this.bitcoin.stop();
        mark('Bitcoin', 'stopped');
      } catch (exception) {
        mark('Bitcoin', 'failed');
        this._appendError(`[FABRIC:CLI] Bitcoin stop error: ${exception.message || exception}`);
      }
    }

    try {
      await this.node.stop();
    } catch (exception) {
      this._stopping = false;
      throw exception;
    }
    this._restoreConsoleBridge();
    return process.exit(0);
  }

  _installConsoleBridge () {
    if (!this.settings.render) return;
    if (this._originalConsole) return;

    this._originalConsole = {
      log: console.log.bind(console),
      info: console.info.bind(console),
      warn: console.warn.bind(console),
      error: console.error.bind(console),
      debug: console.debug.bind(console),
      trace: console.trace.bind(console)
    };

    const bridge = (level) => (...args) => {
      try {
        const message = args.map((arg) => {
          if (arg instanceof Error) return arg.stack || arg.message;
          if (typeof arg === 'object') {
            try { return JSON.stringify(arg); } catch (_) { return String(arg); }
          }
          return String(arg);
        }).join(' ');

        // Route all console output through the TUI log.
        this._appendMessage(`{yellow-fg}[${level.toUpperCase()}]{/yellow-fg} ${message}`);
      } catch (e) {
        // Last-resort fallback if bridge formatting fails.
        if (this._originalConsole) this._originalConsole.error('[FABRIC:CLI] console bridge failed:', e);
      }
    };

    console.log = bridge('log');
    console.info = bridge('info');
    console.warn = bridge('warn');
    console.error = bridge('error');
    console.debug = bridge('debug');
    console.trace = bridge('trace');
  }

  _restoreConsoleBridge () {
    if (!this._originalConsole) return;

    console.log = this._originalConsole.log;
    console.info = this._originalConsole.info;
    console.warn = this._originalConsole.warn;
    console.error = this._originalConsole.error;
    console.debug = this._originalConsole.debug;
    console.trace = this._originalConsole.trace;
    this._originalConsole = null;
  }

  get (path = '') {
    let result = null;

    try {
      result = pointer.get(this._state.content, path);
    } catch (exception) {
      this._appendError(`Could not retrieve path "${path}": ${exception}`);
    }

    return result;
  }

  set (path, value) {
    if (!path) return this._appendError('Must provide a path.');
    if (!value) return this._appendError('Must provide a value.');

    try {
      pointer.set(this._state, path, value);
    } catch (exception) {
      this._appendError(`Could not set path "${path}": ${exception}`);
    }

    this.commit();

    return this.get(path);
  }

  commit () {
    ++this.clock;

    this['@parent'] = this.id;
    this['@preimage'] = this.toString();
    this['@constructor'] = this.constructor;

    let changes = null;

    if (this.observer) {
      changes = monitor.generate(this.observer);
    }

    this['@id'] = this.id;

    if (changes && changes.length) {
      // this._appendMessage(`Changes: ${JSON.stringify(changes, null, '  ')}`);

      this.emit('changes', changes);
      // this.emit('state', this['@state']);
      this.emit('message', {
        '@type': 'Transaction',
        '@data': {
          'changes': changes,
          'state': changes
        }
      });
    }

    return this;
  }

  trust (source, name = this.constructor.name) {
    if (!(source instanceof EventEmitter)) throw new Error('Source is not an EventEmitter.');
    const self = this;

    return {
      _handleTrustedError: source.on('error', async function handleTrustedError (error) {
        self._appendMessage(`[SOURCE:${name.toUpperCase()}] ${error}`);
      }),
      _handleTrustedLog: source.on('log', async function handleTrustedLog (log) {
        self._appendMessage(`[SOURCE:${name.toUpperCase()}] ${log}`);
      }),
      _handleTrustedDebug: source.on('debug', async function handleTrustedDebug (log) {
        self._appendDebug(`[SOURCE:${name.toUpperCase()}] ${log}`);
      }),
      _handleTrustedReady: source.on('ready', async function handleTrustedReady (ready) {
        self._appendMessage(`[SOURCE:${name.toUpperCase()}] Ready! ${ready}`);
      })
    };
  }

  async _appendMessage (msg) {
    const message = `[${(new Date()).toISOString()}] ${msg}`;
    if (this.settings.render && this.elements['messages']) {
      this.elements['messages'].log(message);
      if (this.screen) this.screen.render();
    } else {
      // When not rendering, send output through stdout once so callers can capture it.
      // Avoid duplicating blessed output here to keep the TUI stable.
       
      console.log(message);
    }
  }

  async _appendDebug (msg) {
    const verbosity = Number(this.settings.verbosity);
    if (!this.settings.debug && !(Number.isFinite(verbosity) && verbosity >= 4)) return;
    this._appendMessage(`{green-fg}${msg}{/green-fg}`);
  }

  /**
   * Load enabled CLI contracts and register their slash-commands.
   * @param {Object} [opts]
   * @param {boolean} [opts.reset] drop previously registered commands before loading
   */
  _loadCliContracts (opts = {}) {
    if (opts.reset) {
      this.commands = {};
      this._commandOwners = new Map();
    }
    const resolved = resolveEnabledContracts(this.settings);
    this.cliContracts = new Map();
    for (const contract of resolved) {
      this.cliContracts.set(contract.id, contract);
      if (!contract.enabled) continue;
      this._registerContractCommands(contract);
    }
  }

  /**
   * @param {object} contract
   */
  _registerContractCommands (contract) {
    if (!contract || !contract.commands) return;
    for (const cmd of Object.keys(contract.commands)) {
      const methodName = contract.commands[cmd];
      const method = this[methodName];
      if (typeof method !== 'function') {
        if (this.settings.debug) {
           
          console.warn(`[FABRIC:CLI] Missing handler ${methodName} for /${cmd} (${contract.id})`);
        }
        continue;
      }
      this._registerCommand(cmd, method);
      this._commandOwners.set(cmd, contract.id);
    }
  }

  /**
   * @param {object} contract
   */
  _unregisterContractCommands (contract) {
    if (!contract || !contract.commands) return;
    for (const cmd of Object.keys(contract.commands)) {
      if (this._commandOwners.get(cmd) === contract.id) {
        delete this.commands[cmd];
        this._commandOwners.delete(cmd);
      }
    }
  }

  /**
   * Persist CLI contract enable override into settings.
   * @param {string} id
   * @param {boolean} enabled
   */
  _setCliContractEnabled (id, enabled) {
    if (!this.settings.cliContracts || typeof this.settings.cliContracts !== 'object') {
      this.settings.cliContracts = {};
    }
    this.settings.cliContracts[id] = !!enabled;
    if (Array.isArray(this.settings.cliContractsDisabled)) {
      this.settings.cliContractsDisabled = this.settings.cliContractsDisabled.filter((x) => x !== id);
      if (!enabled) this.settings.cliContractsDisabled.push(id);
    }
  }

  /**
   * Format shell-pack lines for /contracts.
   * @returns {string[]}
   */
  _formatShellContractLines () {
    const lines = [];
    for (const contract of this.cliContracts.values()) {
      const cmds = Object.keys(contract.commands || {}).sort().join(', ');
      lines.push(
        `  ${contract.enabled ? 'on ' : 'off'}  ${contract.id}` +
        (contract.required ? ' (required)' : '') +
        ` — ${contract.title}` +
        (contract.description ? `\n       ${contract.description}` : '') +
        `\n       cmds: ${cmds || '(none)'}`
      );
    }
    return lines;
  }

  /**
   * Live document-exchange / HTLC purchase sessions as contracts.
   * @returns {Promise<string[]>}
   */
  async _formatSessionContractLines () {
    const tip = await this.documentExchange.bitcoinTipHeight();
    const rows = listRefundCandidates(this.purchaseSessions, tip, { filter: 'all' });
    const openish = [];
    for (const session of this.purchaseSessions.values()) {
      if (!session) continue;
      if (session.status === 'complete' || session.status === 'refunded') continue;
      if (rows.some((r) => r.settlementId === session.settlementId)) continue;
      openish.push(session);
    }
    const lines = [];
    for (const r of rows) {
      lines.push(
        `  [${r.bucket}] document-exchange  settlement=${r.settlementId}` +
        ` doc=${r.documentId} status=${r.status} amount=${r.amountSats}sats` +
        (r.refundLocktimeHeight != null ? ` htlcLock=${r.refundLocktimeHeight}` : '')
      );
    }
    for (const s of openish) {
      lines.push(
        `  [open] document-exchange  settlement=${s.settlementId}` +
        ` doc=${s.documentId} status=${s.status} amount=${s.amountSats}sats`
      );
    }
    if (!lines.length) {
      lines.push('  (none — use /buy for a document-exchange / HTLC session)');
    }
    return lines;
  }

  /**
   * /contracts — Fabric contracts (interfaces, shell packs, sessions, runtime).
   * Usage: /contracts [list|interfaces|shell|sessions|enable|disable|runtime]
   */
  async _handleContractsCommand (params) {
    const sub = params[1] ? String(params[1]).toLowerCase() : null;
    const id = params[2] ? String(params[2]).trim() : null;

    if (sub === 'interfaces' || sub === 'kinds') {
      return this._appendMessage(
        `{bold}Contract interfaces{/bold} (capabilities — not exclusive kinds)\n` +
        `  payment/escrow     — HTLCs, offer escrow\n` +
        `  document-exchange  — purchase sessions, sealed sales, blob plans\n` +
        `  crowdfund          — threshold / federation funding\n` +
        `  program            — Fabric Program + Machine execution\n` +
        `  proposal           — ContractProposal (Merkle + JSON Patch + PSBT)\n` +
        `  cli.shell          — local TUI command packs\n` +
        `Hub registry holds published contracts; Hub publishes first on the public network.\n` +
        `See docs/CONTRACTS.md`
      );
    }

    if (sub === 'shell') {
      return this._appendMessage(
        `{bold}Shell packs{/bold} (interface cli.shell)\n` +
        `${this._formatShellContractLines().join('\n')}\n` +
        `Use /contracts enable <id> or /contracts disable <id>.`
      );
    }

    if (sub === 'sessions') {
      const lines = await this._formatSessionContractLines();
      return this._appendMessage(
        `{bold}Document-exchange / HTLC sessions{/bold}\n` +
        `${lines.join('\n')}\n` +
        `Refunds: /refunds · settle: /refund <settlementId>`
      );
    }

    if (!sub || sub === 'list') {
      const shell = this._formatShellContractLines();
      const sessions = await this._formatSessionContractLines();
      const runtimeKeys = Object.keys(this.contracts || {});
      return this._appendMessage(
        `{bold}Contracts{/bold}\n` +
        `Agreements beyond the base peer protocol. A contract may implement many\n` +
        `interfaces; Hub registry published set starts with the Hub contract.\n` +
        `See docs/CONTRACTS.md · /contracts interfaces\n\n` +
        `{bold}Document-exchange / HTLC{/bold}\n${sessions.join('\n')}\n\n` +
        `{bold}Shell packs{/bold} (cli.shell)\n${shell.join('\n')}\n\n` +
        `{bold}Runtime store{/bold} (${runtimeKeys.length} keys) — /contracts runtime\n` +
        `Enable/disable shell: /contracts enable|disable <id>`
      );
    }

    if (sub === 'runtime' || sub === 'store') {
      return this._appendMessage(
        '{bold}Runtime contract store{/bold}: ' + JSON.stringify(this.contracts, null, '  ')
      );
    }

    if ((sub === 'enable' || sub === 'disable') && !id) {
      return this._appendError(`Usage: /contracts ${sub} <shellPackId>`);
    }

    if (sub === 'enable' || sub === 'disable') {
      const catalog = findCliContract(id) || this.cliContracts.get(id);
      if (!catalog) {
        return this._appendError(
          `Unknown shell pack "${id}". Known: ${CLI_CONTRACTS.map((c) => c.id).join(', ')}`
        );
      }
      if (sub === 'disable' && catalog.required) {
        return this._appendError(`Shell pack "${catalog.id}" is required and cannot be disabled.`);
      }
      const enable = sub === 'enable';
      this._setCliContractEnabled(catalog.id, enable);
      const contract = Object.assign({}, catalog, { enabled: enable });
      this.cliContracts.set(contract.id, contract);
      if (enable) this._registerContractCommands(contract);
      else this._unregisterContractCommands(contract);
      return this._appendMessage(
        `Shell pack ${contract.id} ${enable ? 'enabled' : 'disabled'} (interfaces: ${(contract.interfaces || ['cli.shell']).join(', ')}).`
      );
    }

    return this._appendError(
      'Usage: /contracts [list|interfaces|shell|sessions|enable <id>|disable <id>|runtime]'
    );
  }

  async _appendWarning (msg) {
    this._appendMessage(`{yellow-fg}${msg}{/yellow-fg}`);
  }

  async _appendError (msg) {
    this._appendMessage(`{red-fg}${msg}{/red-fg}`);
  }

  async _handleActorSet (actorset) {
    this._appendDebug(`[ACTORSET] ${JSON.stringify(actorset, null, '  ')}`);
  }

  async _handleContractSet (contractset) {
    this._appendDebug(`[CONTRACTSET] ${JSON.stringify(contractset, null, '  ')}`);
    this.contracts = contractset;
    this.commit();
  }

  async _handlePeerState (state) {
    // this._appendDebug(`[STATE] ${JSON.stringify(state, null, '  ')}`);
    this.fs.publish('STATE', JSON.stringify(state, null, '  '));
  }

  async _handleSourceLog (msg) {
    this._appendMessage(msg);
  }

  async _handleSourceDebug (msg) {
    this._appendDebug(msg);
  }

  async _handleSourceError (msg) {
    this._appendError(msg);
  }

  async _handleSourceWarning (msg) {
    this._appendWarning(msg);
  }

  async _handleChanges (changes) {
    this._appendMessage(`New Changes: ${JSON.stringify(changes, null, '  ')}`);
  }

  async _handleAcceptRequest (params) {
    if (!params || !params[1]) {
      this._appendMessage(`You must provide a contract parameter.`);
      return false;
    }

    const contract = this.contracts[params[1]];
    this._appendMessage(`{bold}Accepting{/bold}: ${params[1]} ${JSON.stringify(contract)}`);
    // TODO: sign
    return false;
  }

  async _handleCreateRequest (params) {
    this._appendMessage(`{bold}Creating{/bold}: ${params[1]}`);
    const now = (new Date()).toISOString();
    const template = {
      created: now,
      main: JSON.stringify(async function main () { return {}; })
    };

    const entity = new Actor(template);
    this.contracts[entity.id] = entity;

    if (params[1]) this.aliases[params[1]] = entity.id;

    this._appendDebug(`Created: ${entity.id}`);
    return false;
  }

  async _handleContractsRequest (params) {
    // Legacy alias — surfaces are contracts now.
    return this._handleContractsCommand(params || ['contracts']);
  }

  async _handleSubscribeRequest (params) {
    this._appendMessage('{bold}Subscribing{/bold}: ' + JSON.stringify(params[1], null, '  '));
    return false;
  }

  async _handleDeployRequest (params) {
    this._appendMessage(`{bold}Deploying{/bold}: ${params[1]}`);
    return false;
  }

  async _handleStateRequest (_params) {
    const value = await this.get(``);
    this._appendMessage('{bold}Current State{/bold}: ' + JSON.stringify(value, null, ' '));
    return false;
  }

  async _handleGetRequest (params) {
    if (!params[1]) return this._appendError(`Must provide a document name.`);
    const value = await this.get(`/${params[1]}`);
    this._appendMessage('Value: ' + JSON.stringify(value, null, ' '));
    return false;
  }

  async _handleSetRequest (params) {
    if (!params[1]) return this._appendError(`Must provide a document name.`);
    if (!params[2]) return this._appendError(`Must provide a document.`);
    const result = await this.set(`/${params[1]}`, params[2]);
    this._appendMessage('Result: ' + JSON.stringify(result, null, ' '));
    return false;
  }

  async _handleFundRequest (params) {
    if (!params[1]) return this._appendError(`Must provide a channel ID.`);
    if (!params[2]) return this._appendError(`Must provide a funding amount.`);
    this._fundChannel(params[1], params[2]);
  }

  async _handleChannelRequest (_params) {
    const state = await this.lightning._syncOracleChannels();
    this._appendMessage(`{bold}Channels:{/bold} ${JSON.stringify(state.channels, null, '  ')}`);
  }

  async _fundChannel (id, amount) {
    this._appendMessage(`Funding channel ${id} with ${amount} BTC...`);
    // TODO: create payment channel (@fabric/core/types/channel)
  }

  /**
   * Creates a token for the target signer with a provided role and some optional data.
   * @param {Array} params Parameters array.
   */
  async _handleGrantCommand (params) {
    const target = params[1];
    const role = params[2];
    const extra = params[3];

    this._appendMessage(`Creating token with role "${role}" for target: ${target}${(extra) ? ' (extra: ' + extra + ')' : ''}`);
  }

  async _handleJoinRequest (params) {
    if (!params[1]) return this._appendError(`You must specify a sidechain.`);
  }

  /** @deprecated Prefer `this.documentExchange.syncDocumentToPeer` */
  _syncDocumentToPeer (documentId, content, rateSats = null) {
    return this.documentExchange.syncDocumentToPeer(documentId, content, rateSats);
  }

  /** @deprecated Prefer `this.documentExchange.formatLocalInventory` */
  _formatLocalInventory () {
    return this.documentExchange.formatLocalInventory();
  }

  async _handleInventoryRequest (params) {
    const peerRef = params[1];
    const mode = String(params[2] || '').toLowerCase();
    const offerBtc = mode === 'btc' || mode === '--btc' || mode === 'offerbtc';
    if (peerRef) {
      this._inventoryRequestStartedAt = Date.now();
      this._inventoryRequestPeer = peerRef;
    }
    const result = this.documentExchange.requestInventory(peerRef || null, { offerBtc });
    if (!result.ok) return this._appendError(result.error);
    this._appendMessage(result.message);
    if (result.data && result.data.local && result.data.pendingCount > 0) {
      this._appendMessage(`{bold}Pending inbound requests{/bold}: ${result.data.pendingCount} (see /pending)`);
    }
  }

  /** @deprecated Prefer `this.documentExchange.buyerRefundPubkeyHex` */
  _buyerRefundPubkeyHex () {
    return this.documentExchange.buyerRefundPubkeyHex();
  }

  /** @deprecated Prefer `this.documentExchange.buyerPrivateKey32` */
  _buyerPrivateKey32 () {
    return this.documentExchange.buyerPrivateKey32();
  }

  /** @deprecated Prefer `this.documentExchange.fetchRawTxHex` */
  async _fetchRawTxHex (txid) {
    return this.documentExchange.fetchRawTxHex(txid);
  }

  /** @deprecated Prefer `this.documentExchange.bitcoinTipHeight` */
  async _bitcoinTipHeight () {
    return this.documentExchange.bitcoinTipHeight();
  }

  _peerScoreForAddress (address) {
    try {
      const registry = (this.node && this.node._state && this.node._state.peers) || {};
      for (const id of Object.keys(registry)) {
        const e = registry[id];
        if (e && (e.address === address || id === address)) return Number(e.score) || 0;
      }
    } catch (_) { /* ignore */ }
    return 0;
  }

  /**
   * Apply a headless {@link CliDocumentExchange} result to the Blessed log.
   * @param {Object} result
   * @param {boolean} result.ok `false` logs `error`; `true` logs `message` when one is set
   */
  _applyExchangeResult (result) {
    if (!result) return;
    if (!result.ok) return this._appendError(result.error || 'document exchange failed');
    if (result.message) this._appendMessage(result.message);
  }

  async _handleImportCommand (params) {
    const result = this.documentExchange.importFile(params[1]);
    if (!result.ok) return this._appendError(result.error);
    if (result.data && result.data.documentId && result.data.content) {
      this._state.content.documents[result.data.documentId] = result.data.content.toString('hex');
    }
    this._appendMessage(result.message);
  }

  async _handlePublishCommand (params) {
    this._applyExchangeResult(this.documentExchange.publish(params[1], params[2]));
  }

  async _handleRequestCommand (params) {
    if (!params[1]) {
      return this._appendError(`Usage: /request <documentID> [peer] [maxSats] — ask a peer (or broadcast) for a document`);
    }
    const documentId = params[1];
    const peerOrRate = params[2];
    const directedPeer = (peerOrRate && !/^\d+$/.test(String(peerOrRate))) ? peerOrRate : null;
    const maxSatsArg = directedPeer ? params[3] : peerOrRate;
    const opts = {};
    if (maxSatsArg != null && /^\d+$/.test(String(maxSatsArg))) {
      opts.maxSats = Number(maxSatsArg);
    }
    const ok = this.node.requestDocument(documentId, directedPeer, opts);
    if (!ok) {
      return this._appendError(`Could not send DocumentRequest${directedPeer ? ` to ${directedPeer}` : ''}.`);
    }
    this._appendMessage(
      directedPeer
        ? `DocumentRequest for ${documentId} sent to ${directedPeer}${opts.maxSats != null ? ` (maxSats=${opts.maxSats})` : ''}. Seller must /approve.`
        : `DocumentRequest for ${documentId} broadcast${opts.maxSats != null ? ` (maxSats=${opts.maxSats})` : ''}. Seller must /approve (consent mode).`
    );
  }

  async _handleOffersCommand (params) {
    this._applyExchangeResult(this.documentExchange.listOffers(params[1] || null));
  }

  async _handleBuyCommand (params) {
    const amountArg = params[3] != null ? Number(params[3]) : null;
    this._applyExchangeResult(
      this.documentExchange.buy(params[1], params[2] || 'auto', amountArg)
    );
  }

  /** @deprecated Prefer `this.documentExchange.openBuySessionFromOffer` */
  _openBuySessionFromOffer (documentId, offer, amountArg) {
    return this.documentExchange.openBuySessionFromOffer(documentId, offer, amountArg);
  }

  /** @deprecated Prefer `this.documentExchange.registerSessionHtlcWatch` */
  _registerSessionHtlcWatch (session) {
    return this.documentExchange.registerSessionHtlcWatch(session);
  }

  async _handleConfirmCommand (params) {
    this._applyExchangeResult(await this.documentExchange.confirm(params[1], params[2]));
  }

  async _handleStorageCommitCommand (params) {
    this._applyExchangeResult(this.documentExchange.storageCommit(params));
  }

  async _handleStorageChallengeCommand (params) {
    this._applyExchangeResult(this.documentExchange.storageChallenge(params));
  }

  async _handleStorageRespondCommand (params) {
    this._applyExchangeResult(this.documentExchange.storageRespond(params));
  }

  async _handleStorageSweepCommand (params) {
    this._applyExchangeResult(this.documentExchange.storageSweep(params));
  }

  /**
   * Extract content key K from an on-chain HTLC claim witness and open sealed delivery.
   * Usage: /claimwatch <settlementId> [claimTxid]
   */
  async _handleClaimWatchCommand (params) {
    this._applyExchangeResult(
      await this.documentExchange.claimWatch(params[1], params[2] || null)
    );
  }

  /**
   * Refund HTLC after locktime if seller never claimed / never delivered openable content.
   * Usage: /refund <settlementId> [destinationAddress] [feeSats]
   */
  async _handleRefundCommand (params) {
    const feeSats = params[3] != null ? Number(params[3]) : null;
    this._applyExchangeResult(
      await this.documentExchange.refund(params[1], params[2] || null, feeSats)
    );
  }

  /**
   * List outstanding / failed / mature HTLC refund candidates.
   * Usage: /refunds [outstanding|mature|failed|pending|refunded|all]
   */
  async _handleRefundsCommand (params) {
    this._applyExchangeResult(await this.documentExchange.listRefunds(params[1] || 'outstanding'));
  }

  async _handleRelayFeesCommand (params) {
    if (!this.node) return this._appendError('Peer not ready.');
    if (params[1] == null) {
      return this._appendMessage(
        `Relay fees: sats=${this.node.settings.documentRelayFeeSats} bps=${this.node.settings.documentRelayFeeBps} ` +
        `minRemaining=${this.node.settings.documentRelayMinRemainingSats} maxHops=${this.node.settings.documentRelayMaxHops} ` +
        `private=${!!this.node.settings.relayPrivateDocumentRequests}`
      );
    }
    const v = String(params[1]);
    if (v.endsWith('bps') || v.includes('bps')) {
      const n = Number(String(v).replace(/bps/i, ''));
      if (!Number.isFinite(n)) return this._appendError('Usage: /relayfees <sats>|<bps>bps');
      this.node.settings.documentRelayFeeBps = Math.round(n);
      this.node.settings.documentRelayFeeSats = null;
    } else {
      const n = Number(v);
      if (!Number.isFinite(n)) return this._appendError('Usage: /relayfees <sats>|<bps>bps');
      this.node.settings.documentRelayFeeSats = Math.round(n);
    }
    this._appendMessage(`Relay fee policy updated: sats=${this.node.settings.documentRelayFeeSats} bps=${this.node.settings.documentRelayFeeBps}`);
  }

  async _handlePendingDocumentRequests (_params) {
    const rows = this.node ? this.node.listPendingDocumentRequests() : [];
    if (!rows.length) {
      this._appendMessage('No pending document requests.');
      return;
    }
    const lines = rows.map((r) => {
      return `  ${r.key}  doc=${r.documentId}  from=${r.peerAddress || '?'}  at=${new Date(r.created).toISOString()}`;
    });
    this._appendMessage(`{bold}Pending document requests{/bold}\n${lines.join('\n')}\nUse /approve <key> or /deny <key>`);
  }

  async _handleApproveCommand (params) {
    if (!params[1]) return this._appendError(`Usage: /approve <requestKey|documentID>`);
    const result = this.node.approveDocumentRequest(params[1]);
    if (!result.ok) return this._appendError(result.error || 'approve failed');
    this._appendMessage(`Approved ${result.documentId} → sent P2P_FILE_SEND to ${result.peerAddress}`);
  }

  async _handleDenyCommand (params) {
    if (!params[1]) return this._appendError(`Usage: /deny <requestKey|documentID>`);
    const result = this.node.denyDocumentRequest(params[1]);
    if (!result.ok) return this._appendError(result.error || 'deny failed');
    this._appendMessage(`Denied request for ${result.documentId} from ${result.peerAddress}`);
  }

  async _handleSendDocumentCommand (params) {
    // Prefer document push when first arg looks like a document id held locally;
    // otherwise fall through to wallet BTC send (/send <addr> <amount>).
    const maybeDoc = params[1];
    const maybePeer = params[2];
    if (maybeDoc && maybePeer && this.documents[maybeDoc]) {
      this._syncDocumentToPeer(maybeDoc, this.documents[maybeDoc]);
      const ok = this.node.sendDocumentFileToPeer(maybeDoc, maybePeer);
      if (!ok) {
        return this._appendError(`Could not send document ${maybeDoc} to ${maybePeer} (check /peers).`);
      }
      this._appendMessage(`Sent document ${maybeDoc} to ${maybePeer} via P2P_FILE_SEND.`);
      return;
    }
    return this._handleSendRequest(params);
  }

  async _handleBitcoinMessage (message) {
    switch (message['@type']) {
      case 'CollectionSnapshot':
        break;
      default:
        if (this.settings.debug || Number(this.settings.verbosity) >= 4) {
          this._appendDebug(`Bitcoin service emitted message: ${JSON.stringify(message)}`);
        }
        break;
    }
  }

  async _handleBitcoinLog (log) {
    this._appendDebug(`[SERVICES:BITCOIN] ${log}`);
  }

  async _handleBitcoinCommit (_commit) {
    // Quiet by default — commits are high-frequency.
  }

  async _handleBitcoinSync (sync) {
    if (sync && sync.best) {
      this._state.content.bitcoin.best = sync.best;
      this.commit();
    }
    if (this.settings.debug || Number(this.settings.verbosity) >= 4) {
      this._appendDebug(`Bitcoin service emitted sync: ${JSON.stringify(sync)}`);
    }
  }

  async _handleBitcoinBlock (_block) {
    // Wallet ingest is handled by `this.wallet.trust(this.bitcoin)`.
    this._syncChainDisplay();
    if (_block && _block.height != null) {
      await this._checkRefundMaturity(_block.height);
    }
  }

  async _handleBitcoinTransaction (transaction) {
    // Verbose/hex txs are ingested by wallet.trust; only surface balance-only tips here.
    if (transaction && transaction.balance && !transaction.txid && !transaction.hex) {
      this._appendMessage(`Bitcoin balance update: ${JSON.stringify(transaction.balance)}`);
    }
  }

  async _handleWalletTransaction (ev) {
    if (!ev || !ev.related) return;
    if (!this.settings.debug && Number(this.settings.verbosity) < 3) return;
    this._appendMessage(
      `Wallet tx ${ev.kind} ${ev.txid || '?'}` +
      (ev.matchedAddresses && ev.matchedAddresses.length
        ? ` addrs=${ev.matchedAddresses.slice(0, 3).join(',')}`
        : '') +
      (ev.settlementId ? ` settlement=${ev.settlementId}` : '')
    );
  }

  async _handleWalletHtlcFunding (ev) {
    if (!ev || !ev.settlementId) return;
    const session = findSession(this.purchaseSessions, ev.settlementId);
    if (!session) return;
    if (ev.txid && !session.txid) {
      session.txid = ev.txid;
      session.fundedTxHex = ev.hex || session.fundedTxHex;
    }
    if (session.status === 'open') {
      this._appendMessage(
        `HTLC funding seen for ${session.settlementId} (${ev.txid}). Use /confirm when ready.`
      );
    }
  }

  async _handleWalletHtlcClaim (ev) {
    if (!ev || !ev.preimageHex) return;
    const session = ev.settlementId
      ? findSession(this.purchaseSessions, ev.settlementId)
      : null;
    const documentId = (session && session.documentId) ||
      (ev.documentId) ||
      null;
    // Prefer settlement match; else try any awaiting_key session with this payment hash.
    let target = session;
    if (!target && ev.paymentHashHex) {
      for (const row of this.purchaseSessions.values()) {
        if (row && row.contentHashHex === ev.paymentHashHex &&
            (row.status === 'awaiting_key' || row.status === 'delivery_pending')) {
          target = row;
          break;
        }
      }
    }
    if (!target) {
      if (documentId && this.node) {
        const opened = this.node.openSealedDeliveryWithPreimage(documentId, ev.preimageHex);
        if (opened.ok) {
          this._appendMessage(`Opened ${documentId} from wallet claim watch (${ev.txid}).`);
        }
      }
      return;
    }
    if (target.status === 'complete') return;
    target.claimTxid = ev.txid || target.claimTxid;
    if (!this.node) return;
    const opened = this.node.openSealedDeliveryWithPreimage(target.documentId, ev.preimageHex);
    if (opened.ok) {
      target.status = 'complete';
      target.openedFrom = 'wallet_claim_watch';
      this._appendMessage(
        `Auto-opened ${target.documentId} from on-chain claim ${ev.txid} (wallet watch).`
      );
    } else if (opened.error && /no pending sealed delivery/i.test(opened.error)) {
      target.claimTxid = ev.txid;
      this._appendMessage(
        `Claim preimage stored for ${target.settlementId}; awaiting sealed ciphertext then retry open.`
      );
      target.pendingClaimPreimageHex = ev.preimageHex;
    } else {
      this._appendWarning(`Wallet claim open failed: ${opened.error}`);
    }
  }

  async _handleWalletHtlcRefund (ev) {
    if (!ev || !ev.settlementId) return;
    const session = findSession(this.purchaseSessions, ev.settlementId);
    if (!session || session.status === 'complete') return;
    session.status = 'refunded';
    session.refundTxid = ev.txid || session.refundTxid;
    this._appendMessage(`HTLC refund observed for ${session.settlementId}: ${ev.txid}`);
  }

  /**
   * When tip crosses a session refund locktime, nudge the operator (does not auto-broadcast).
   * @param {number} tipHeight
   */
  async _checkRefundMaturity (tipHeight) {
    const tip = Number(tipHeight);
    if (!Number.isFinite(tip)) return;
    for (const session of this.purchaseSessions.values()) {
      if (!session || session.status === 'complete' || session.status === 'refunded') continue;
      const lock = session.htlc && session.htlc.refundLocktimeHeight;
      if (!Number.isFinite(Number(lock))) continue;
      if (refundLocktimeMature(tip, lock) && !session.refundMatureNotified) {
        session.refundMatureNotified = true;
        this._appendMessage(
          `Refund locktime mature for ${session.settlementId} (tip=${tip} ≥ ${lock}). ` +
          `Use /refund ${session.settlementId} if the sale did not complete.`
        );
      }
    }
  }

  async _handleBitcoinDebug (...msg) {
    this._appendDebug(msg);
  }

  async _handleBitcoinError (...msg) {
    this._appendError(msg);
  }

  async _handleBitcoinWarning (...msg) {
    this._appendWarning(msg);
  }

  async _handleBitcoinReady (_bitcoin) {
    const height = this.bitcoin && Number(this.bitcoin.height);
    const where = Number.isFinite(height) ? ` at height ${height}` : '';
    this._appendMessage(`Bitcoin ready${where}`);
    try {
      await this._syncChainDisplay();
      await this._syncBalance();
    } catch (exception) {
      this._appendError(`Failed to update displays: ${exception.message}`);
    }
  }

  async _handleConnectionOpen (msg) {
    const address = (msg && (msg.address || msg.name)) || 'peer';

    if (this.reconnectTimers[address]) {
      clearTimeout(this.reconnectTimers[address]);
      delete this.reconnectTimers[address];
    }

    delete this.reconnectAttempts[address];

    let line = `Connected ${address}`;
    for (const id in this.peers) {
      const peer = this.peers[id];
      if (peer.address === address) {
        if (peer.status === 'disconnected') line = `Reconnected ${address}`;
        peer.status = 'connected';
        delete peer.disconnectedAt;
        break;
      }
    }
    this._appendMessage(line);

    await this._handleConnection(msg);

    this._syncConnectionList();
    this._syncPeerList();
  }

  async _handleConnectionClose (msg) {
    const address = (msg && (msg.address || msg.name)) || 'peer';
    if (!this._takeDialOutcome(address)) {
      let reason = null;
      if (this._pendingHandshakeTimeout) {
        this._pendingHandshakeTimeout = false;
        reason = 'handshake timeout';
      } else if (this._pendingDialReason) {
        reason = this._pendingDialReason;
        this._pendingDialReason = null;
      }
      const failed = reason === 'connection refused' || reason === 'timeout';
      const line = failed
        ? `Could not connect to ${address} (${reason})`
        : (reason ? `Disconnected ${address} (${reason})` : `Disconnected ${address}`);
      if (failed || reason) this._appendWarning(line);
      else this._appendMessage(line);
    }

    for (const id in this.peers) {
      const peer = this.peers[id];
      if (peer.address === msg.name) {
        peer.status = 'disconnected';
        peer.disconnectedAt = Date.now();
        this._scheduleReconnect(msg.name);
      }
    }

    for (const id in this.connections) {
      const connections = this.connections[id];
      if (connections.address === msg.address) {
        delete this.connections[id];
      }
    }

    this._syncPeerList();
    this._syncConnectionList();
  }

  async _handleConnectionError (msg) {
    this._appendWarning(`Node emitted "connection:error" event: ${JSON.stringify(msg)}`);
  }

  _scheduleReconnect (address) {
    // Clear any existing timer for this address
    if (this.reconnectTimers[address]) {
      clearTimeout(this.reconnectTimers[address]);
    }

    // Initialize or increment attempt counter
    if (!this.reconnectAttempts[address]) {
      this.reconnectAttempts[address] = 0;
    }
    this.reconnectAttempts[address]++;

    // Calculate backoff delay: 1s, 2s, 4s, 8s, 16s, 32s, 60s (max)
    const baseDelay = 1000; // 1 second
    const maxDelay = 60000; // 60 seconds
    const attempt = this.reconnectAttempts[address];
    const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), maxDelay);

    this._appendDebug(`Scheduling reconnection to ${address} in ${delay/1000}s (attempt ${attempt})`);

    this.reconnectTimers[address] = setTimeout(() => {
      this._attemptReconnect(address);
    }, delay);
  }

  _attemptReconnect (address) {
    this._appendDebug(`Attempting to reconnect to ${address}`);

    // Mark peer as connecting
    for (const id in this.peers) {
      const peer = this.peers[id];
      if (peer.address === address) {
        peer.status = 'connecting';
        break;
      }
    }

    // Update display
    this._syncPeerList();
    this.screen.render();

    // Attempt to connect
    try {
      this.node._connect(address);
    } catch (error) {
      this._appendError(`Failed to reconnect to ${address}: ${error}`);

      // Schedule another attempt
      this._scheduleReconnect(address);
    }
  }

  async _handleConnection (connection) {
    if (!connection.id) {
      // TODO: exit function here
      this._appendWarning('Peer did not send an ID.  Event received: ' + JSON.stringify(connection));
    }

    // TODO: use @fabric/core/types/channel
    const _channel = {
      id: Hash256.digest(`${this.node.id}:${connection.id}`),
      counterparty: connection.id
    };

    if (!this.connections[connection.id]) {
      this.connections[connection.id] = connection;
      this.emit('connection', connection);
    }

    /* if (!this.channels[_channel.id]) {
      this.channels[_channel.id] = _channel;
    } */

    this._syncConnectionList();
    this.screen.render();
  }

  async _handleLightningCommit (commit) {
    // this._appendDebug(`Lightning service emitted commit: ${JSON.stringify(commit)}`);
    const data = this.tableDataFor(Object.values(commit.object.state.channels), [
      'id',
      'channel_id',
      'funding_txid'
    ]);

    this.elements['channellist'].setData(data);
  }

  async _handleLightningDebug (...msg) {
    this._appendError(`[SERVICES:LIGHTNING] debug: ${msg}`);
  }

  async _handleLightningError (...msg) {
    this._appendError(`[SERVICES:LIGHTNING] error: ${msg}`);
  }

  async _handleLightningWarning (...msg) {
    this._appendWarning(`[SERVICES:LIGHTNING] warning: ${msg}`);
  }

  async _handleLightningLog (...msg) {
    this._appendMessage(`[SERVICES:LIGHTNING] log: ${msg}`);
  }

  async _handleLightningMessage (...msg) {
    this._appendMessage(`[SERVICES:LIGHTNING] message: ${msg}`);
  }

  async _handleLightningReady (lightning) {
    const node = lightning && (
      lightning.node ||
      (lightning.object && lightning.object.node)
    );
    const alias = node && node.alias != null ? String(node.alias).trim() : '';
    this._appendMessage(alias ? `Lightning ready (${alias})` : 'Lightning ready');
  }

  async _handleLightningSync (sync) {
    this._appendDebug(`[SERVICES:LIGHTNING] sync: ${JSON.stringify(sync, null, '  ')}`);
  }

  async _handlePeer (peer) {
    const self = this;
    // console.log('[SCRIPTS:CHAT]', 'Peer emitted by node:', peer);

    if (!peer.id) {
      self._appendMessage('Peer did not send an ID.  Event received: ' + JSON.stringify(peer));
      if (self.settings.debug) self._appendDebug(`[DEBUG] Skipping peer registration: missing id in peer object: ${JSON.stringify(peer)}`);
      return;
    }
    if (self.settings.debug) self._appendDebug(`[DEBUG] Registering peer with id: ${peer.id}`);

    // TODO: use @fabric/core/types/channel
    const channel = {
      id: Hash256.digest(`${self.node.id}:${peer.id}`),
      counterparty: peer.id
    };

    if (!self.peers[peer.id]) {
      // Mark new peers as connected by default
      peer.status = 'connected';
      self.peers[peer.id] = peer;
      self.emit('peer', peer);
    } else {
      // Update existing peer status to connected
      self.peers[peer.id].status = 'connected';
      delete self.peers[peer.id].disconnectedAt;
    }

    if (!self.channels[channel.id]) {
      self.channels[channel.id] = channel;
    }

    self._syncPeerList();
    self.screen.render();
  }

  async _handlePeerDocumentPublish (message) {
    const id = (message && message.documentId) || (message && message.parsed && message.parsed.id) || '';
    const hash = (message && message.purchaseContentHashHex) || '';
    const short = hash && hash.length > 16 ? `${hash.slice(0, 16)}…` : hash;
    const held = id && this.documents && Object.prototype.hasOwnProperty.call(this.documents, id);
    this._appendMessage(
      `Document publish: ${id || '(unknown)'} contentHash=${short || 'n/a'}${held ? ' [held locally]' : ''}`
    );
  }

  async _handlePeerDocumentRequest (message) {
    const id = (message && message.documentId) || '';
    const held = id && this.documents && Object.prototype.hasOwnProperty.call(this.documents, id);
    const pendingKey = message && message.pendingKey;
    if (pendingKey) {
      this._appendMessage(
        `Document request: ${id || '(unknown)'} from ${(message.origin && message.origin.name) || '?'} — pending ${pendingKey}. /approve ${pendingKey}`
      );
      return;
    }
    this._appendMessage(
      `Document request: ${id || '(unknown)'}${held ? ' [auto-fulfill or pending]' : ' [not held — relaying]'}`
    );
  }

  async _handlePeerDocumentRequestPending (row) {
    this._appendMessage(
      `Pending file request ${row.key}: doc=${row.documentId} from=${row.peerAddress}. /approve ${row.key} or /deny ${row.key}`
    );
  }

  async _handlePeerInventoryResponse (ev) {
    const origin = (ev && ev.origin && ev.origin.name) || 'peer';
    const obj = (ev && ev.message && ev.message.object) || {};
    const items = Array.isArray(obj.items) ? obj.items : [];
    this.remoteInventories[origin] = { at: Date.now(), items, kind: obj.kind || null };
    const latencyMs = this._inventoryRequestStartedAt
      ? Math.max(0, Date.now() - this._inventoryRequestStartedAt)
      : 0;
    this.offerBook.ingestInventoryResponse({
      origin,
      items,
      peerScore: this._peerScoreForAddress(origin),
      latencyMs
    });
    if (!items.length) {
      this._appendMessage(`Inventory from ${origin}: (empty)`);
      return;
    }
    const lines = items.slice(0, 50).map((it) => {
      const price = it.purchasePriceSats != null ? it.purchasePriceSats : it.rateSats;
      const priceStr = price != null ? `${price} sats` : 'free';
      const name = it.name || it.id || '?';
      const blobs = Array.isArray(it.blobs) ? ` blobs=${it.blobs.length}` : '';
      return `  ${it.id || '?'}  ${name}  ${priceStr}${blobs}`;
    });
    const more = items.length > 50 ? `\n  … +${items.length - 50} more` : '';
    this._appendMessage(
      `{bold}Inventory from ${origin}{/bold} (${items.length}, ${latencyMs}ms)\n${lines.join('\n')}${more}\nUse /offers [documentId]`
    );
  }

  async _handlePeerFileReceive (ev) {
    // Indexed frames are handled via documentReceived / documentBlobRejected / awaiting_key.
    if (ev && (ev.status === 'need_more' || ev.status === 'complete' ||
        ev.status === 'reject' || ev.status === 'awaiting_key')) {
      if (ev.status === 'need_more') {
        this._appendMessage(
          `Receiving ${ev.documentId}: blob ${ev.received}/${ev.total} verified…`
        );
      }
      return;
    }
    this._appendMessage('Received file frame (awaiting verification).');
  }

  async _handlePeerDocumentCiphertextReceived (ev) {
    if (!ev || !ev.documentId) return;
    for (const session of this.purchaseSessions.values()) {
      if (session && session.documentId === ev.documentId &&
          (session.status === 'delivery_pending' || session.status === 'confirmed')) {
        session.status = 'awaiting_key';
      }
      if (session && session.documentId === ev.documentId && session.pendingClaimPreimageHex && this.node) {
        const opened = this.node.openSealedDeliveryWithPreimage(
          session.documentId,
          session.pendingClaimPreimageHex
        );
        if (opened.ok) {
          session.status = 'complete';
          session.openedFrom = 'wallet_claim_watch';
          delete session.pendingClaimPreimageHex;
          this._appendMessage(
            `Opened ${session.documentId} with stored claim preimage after ciphertext arrived.`
          );
        }
      }
    }
    this._appendMessage(
      `Verified sealed ciphertext for ${ev.documentId} (${ev.buffer && ev.buffer.length} bytes). Awaiting content key…`
    );
  }

  async _handlePeerDocumentAwaitingKey (ev) {
    if (!ev || !ev.documentId) return;
    this._appendMessage(`Document ${ev.documentId} ciphertext complete — awaiting content-key reveal.`);
  }

  async _handlePeerDocumentOpened (ev) {
    if (!ev || !ev.documentId || !ev.buffer) return;
    for (const session of this.purchaseSessions.values()) {
      if (session && session.documentId === ev.documentId &&
          (session.status === 'awaiting_key' || session.status === 'delivery_pending')) {
        session.status = 'complete';
      }
    }
    await this._handlePeerDocumentReceived(Object.assign({}, ev, { opened: true }));
  }

  async _handlePeerDocumentReceived (ev) {
    if (!ev || !ev.documentId || !ev.buffer) return;
    if (!ev.verified) {
      return this._appendWarning(`Unverified document ${ev.documentId} ignored.`);
    }
    const name = ev.documentId;
    const buf = ev.buffer;
    this.documents[name] = buf;
    this._state.content.documents[name] = buf.toString('hex');
    this._syncDocumentToPeer(name, buf.toString('utf8'));
    const from = (ev.origin && ev.origin.name) || 'peer';
    this._appendMessage(
      `Verified document ${name} (${buf.length} bytes) from ${from}` +
      (ev.opened ? ' (opened with content key)' : '') +
      (ev.merkleRootHex ? ` merkle=${ev.merkleRootHex.slice(0, 16)}…` : '') +
      (ev.unindexed ? ' (single unindexed frame)' : '') +
      ' — stored in local inventory.'
    );
  }

  async _handlePeerDocumentBlobRejected (ev) {
    const id = (ev && ev.documentId) || '?';
    const err = (ev && ev.error) || 'rejected';
    for (const session of this.purchaseSessions.values()) {
      if (session && session.documentId === id && session.status !== 'complete') {
        session.status = 'fraud';
        session.error = err;
      }
    }
    this._appendError(`Rejected blob for ${id}: ${err}`);
  }

  async _handlePeerCandidate (peer) {
    const self = this;
    self._appendMessage('Local node emitted "peer:candidate" event: ' + JSON.stringify(peer));
    self.screen.render();
  }

  async _handleNodeReady (node) {
    if (this.settings.render && this.elements && this.elements['identityString']) {
      this.elements['identityString'].setContent(node.id);
      this.screen.render();
    }

    this.emit('identity', {
      id: node.id,
      pubkey: node.pubkey
    });
  }

  async _handlePeerDebug (message) {
    this._appendDebug(`[NODE] ${message}`);
  }

  async _handlePeerError (message) {
    this._appendError(`[NODE] ${message}`);
  }

  _noteDialOutcome (address) {
    if (!address) return;
    if (!this._dialOutcomes) this._dialOutcomes = new Set();
    this._dialOutcomes.add(String(address));
  }

  _hasDialOutcome (address) {
    return !!(address && this._dialOutcomes && this._dialOutcomes.has(String(address)));
  }

  _takeDialOutcome (address) {
    if (!this._hasDialOutcome(address)) return false;
    this._dialOutcomes.delete(String(address));
    return true;
  }

  _startupPeerLine (text) {
    const refused = text.match(/^Suppressing transient outbound socket error \(([^)]+)\) from _connect\(\) to (\S+)\.$/);
    if (refused) {
      const address = refused[2];
      if (this._hasDialOutcome(address)) return false;
      this._noteDialOutcome(address);
      const reason = refused[1] === 'ECONNREFUSED' ? 'connection refused' : refused[1];
      return `Could not connect to ${address} (${reason})`;
    }
    if (/^Suppressing transient/.test(text)) {
      const code = text.match(/\(([^)]+)\)/);
      this._pendingDialReason = code && code[1] === 'ECONNREFUSED' ? 'connection refused' : (code ? code[1] : 'error');
      return false;
    }

    const connectTimeout = text.match(/^Socket timeout: connect (\S+) after /);
    if (connectTimeout) {
      if (this._hasDialOutcome(connectTimeout[1])) return false;
      this._noteDialOutcome(connectTimeout[1]);
      return `Could not connect to ${connectTimeout[1]} (timeout)`;
    }
    if (/^Socket error:/.test(text) && /Socket timeout:/.test(text)) return false;

    const handshake = text.match(/^NOISE (?:decrypt|encrypt) error:.*noise_handshake_timeout \([^)]+\)(?: \((\S+)\))?$/);
    if (handshake) {
      const address = handshake[1];
      if (address) {
        if (this._hasDialOutcome(address)) return false;
        this._noteDialOutcome(address);
        return `Disconnected ${address} (handshake timeout)`;
      }
      this._pendingHandshakeTimeout = true;
      return false;
    }

    if (/^Networking enabled\./.test(text)) return false;
    return null;
  }

  async _handlePeerWarning (message) {
    const text = String(message);
    const line = this._startupPeerLine(text);
    if (line === false) return this._appendDebug(`[NODE] ${text}`);
    if (line) return this._appendWarning(line);
    return this._appendWarning(`[NODE] ${text}`);
  }

  async _handlePeerLog (message) {
    const text = String(message);
    const listen = text.match(/^Now listening on (\S+)/);
    if (listen) return this._appendMessage(`Listening on ${listen[1]}`);
    if (/^\[FABRIC:PEER\] Port \d+ was busy/.test(text)) return this._appendWarning(`[NODE] ${text}`);
    if (text === 'Peer stopping...' || text === 'Peer stopped!') return this._appendMessage(`[NODE] ${text}`);
    return this._appendDebug(`[NODE] ${text}`);
  }

  async _handlePeerChanges (changes) {
    // this._appendDebug(`[NODE] [CHANGES] ${JSON.stringify(changes)}`);
    this._applyChanges(changes);
    this.commit();
  }

  async _handlePeerCommit (_commit) {
    // this._appendDebug(`[NODE] [COMMIT] ${JSON.stringify(_commit)}`);
  }

  async _handlePeerChat (chat, meta = {}) {
    const text = chatTextOf(chat);
    if (!text.trim()) return;
    const actorId = chatActorIdOf(chat, {
      signer: meta && meta.signer,
      defaultActorId: this.node && this.node.id
    });
    const aliases = this._peerAliasByPubkey || {};
    const alias = (actorId && aliases[actorId]) || (meta && meta.signer && aliases[meta.signer]) || null;
    this._appendMessage(formatChatLogLine(actorId, alias, text, truncateMiddle));
  }

  async _handlePeerAlias (ev) {
    const alias = ev && ev.alias != null ? String(ev.alias).trim().slice(0, 64) : '';
    const signer = ev && ev.signer ? String(ev.signer) : '';
    if (!alias || !signer) return;
    this._peerAliasByPubkey = this._peerAliasByPubkey || {};
    this._peerAliasByPubkey[signer] = alias;
    const xonly = chatActorIdOf(null, { signer });
    if (xonly && xonly !== signer) this._peerAliasByPubkey[xonly] = alias;
  }

  async _handlePeerUPNP (upnp) {
    this._appendDebug(`[UPNP] ${JSON.stringify(upnp)}`);
  }

  async _handlePeerSet (peerset) {
    this._appendDebug(`[PEERSET] ${JSON.stringify(peerset, null, '  ')}`);
  }

  async _handlePeerMessage (message) {
    switch (message.type) {
      case 'ChatMessage': {
        const rawChat = messageDataToString(message.data);
        const prChat = tryParseWireJson(rawChat === '' ? '{}' : rawChat);
        if (!prChat.ok) {
          this._appendError(`Could not parse <ChatMessage> data: ${prChat.error.message}`);
          break;
        }
        const parsed = prChat.value;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this._appendError('Could not parse <ChatMessage> data: expected object');
          break;
        }
        const content = chatTextOf(parsed);
        const actorId = chatActorIdOf(parsed, { defaultActorId: this.node && this.node.id });
        const aliases = this._peerAliasByPubkey || {};
        const alias = (actorId && aliases[actorId]) || null;
        this._appendMessage(formatChatLogLine(actorId, alias, content, truncateMiddle));
        break;
      }
      case 'BlockCandidate':
        this._appendMessage(`Received Candidate Block from peer: <${message.type}> ${message.data}`);
        this.bitcoin.append(message.data);
        break;
      default:
        if (!message.type && !message.data) {
          this._appendMessage(`Local "message" event: ${message}`);
        } else {
          this._appendMessage(`Local "message" event: <${message.type}> ${message.data}`);
        }
        break;
    }
  }

  async _handleSessionUpdate (session) {
    this._appendMessage(`Local session update: ${JSON.stringify(session, null, '  ')}`);
  }

  async _handleSocketData (data) {
    this._appendMessage(`Local "socket:data" event: ${JSON.stringify(data)}`);
  }

  async _handlePromptEnterKey (_ch, _key) {
    this.elements['prompt'].historyIndex = this.history.length;
    this.elements['form'].submit();
    this.elements['prompt'].clearValue();
    this.elements['prompt'].readInput();
  }

  async _handlePromptUpKey (_ch, _key) {
    const index = this.elements['prompt'].historyIndex;
    if (index > 0) this.elements['prompt'].historyIndex--;
    this.elements['prompt'].setValue(this.history[index]);
    this.screen.render();
  }

  async _handlePromptDownKey (_ch, _key) {
    const index = ++this.elements['prompt'].historyIndex;

    if (index < this.history.length) {
      this.elements['prompt'].setValue(this.history[index]);
    } else {
      this.elements['prompt'].historyIndex = this.history.length - 1;
      this.elements['prompt'].setValue('');
    }

    this.screen.render();
  }

  async _handleGenerateRequest (params) {
    if (!params[1]) params[1] = 1;
    const count = params[1];
    const address = await this.bitcoin.getUnusedAddress();
    this._appendMessage(`Generating ${count} blocks to address: ${address}`);
    this.bitcoin.generateBlocks(count, address);
    return false;
  }

  async _handleUnspentRequest (_params) {
    await this._syncUnspent();
    this._appendMessage(`{bold}Unspent:{/bold} ${JSON.stringify(this._state.unspent, null, '  ')}`);
  }

  _bindKeys () {
    const self = this;

    // Exit
    self.screen.key(['C-c'], self.stop.bind(self));

    // Text Input
    self.screen.key(['i'], self.focusInput.bind(self));

    // TODO: debug with @melnx
    // self.elements['prompt'].on('blur', self.defocusInput.bind(self));

    self.elements['prompt'].key(['enter'], self._handlePromptEnterKey.bind(self));
    self.elements['prompt'].key(['up'], self._handlePromptUpKey.bind(self));
    self.elements['prompt'].key(['down'], self._handlePromptDownKey.bind(self));

    // Add ESC key binding to exit INSERT mode and set modeline to META
    self.elements['prompt'].key(['escape'], function () {
      self.defocusInput();
    });

    // Also handle blur event to reset modeline
    self.elements['prompt'].on('blur', function () {
      self.defocusInput();
    });

    return true;
  }

  _sendToAllServices (message) {
    for (const [name, service] of Object.entries(this.services)) {
      if (!this.settings.services.includes(name)) continue;
      if (!service || typeof service._send !== 'function') continue;
      try {
        const result = service._send(message);
        if (result && typeof result.then === 'function') {
          void result.catch((error) => {
            this._appendError(`Service "${name}" could not send message: ${error.message || error}`);
          });
        }
      } catch (error) {
        this._appendError(`Service "${name}" could not send message: ${error.message || error}`);
      }
    }
  }

  _handleFormSubmit (data) {
    const self = this;
    const content = data.input;

    if (!content) return self._appendMessage('No message provided.');
    if (content.length > MAX_CHAT_MESSAGE_LENGTH) return self._appendMessage(`Message exceeds maximum length (${MAX_CHAT_MESSAGE_LENGTH}).`);

    const raw = String(data.input || '');
    const tokens = raw.trim().split(/\s+/);
    const head = String(tokens[0] || '').replace(/^\//, '').toLowerCase();
    const sub = String(tokens[1] || '').toLowerCase();
    if (head === 'unlock') {
      self.history.push('/unlock ***');
    } else if (head === 'wallet' && sub === 'unlock') {
      self.history.push('/wallet unlock ***');
    } else {
      self.history.push(CLI.redactHistoryInput(data.input));
    }

    // Mesh shoutbox: first-class UTF-8 P2P_CHAT_MESSAGE.
    if (!self._processInput(data.input)) {
      const text = String(content);
      let message = Message.fromVector(['P2P_CHAT_MESSAGE', text]);
      message = message.signWithKey(this.key);

      self.setPane('messages');

      self._handlePeerChat({ text, type: 'P2P_CHAT_MESSAGE' }, {
        signer: self.node && self.node.id
      });

      self.node.relayFrom(self.node.id, message);

      self._sendToAllServices({ type: 'P2P_CHAT_MESSAGE', text });
    }

    self.elements['form'].reset();
    self.screen.render();
  }

  _handleQuitRequest () {
    this._appendMessage('Exiting...');
    this.stop();
    return false;
  }

  _handleAliasRequest (params) {
    if (!params) return false;
    if (!params[1]) {
      this._appendError('No alias provided.');
      return false;
    }

    this.node._announceAlias(params[1]);

    return false;
  }

  _handleClearRequest () {
    this.elements['messages'].setContent('');
    return false;
  }

  _handleFlushRequest () {
    this.flush();
    this._appendMessage('Fabric store flushed!');
    this.stop();
    return false;
  }

  _handlePeerListRequest (_params) {
    this._appendMessage('Peers: ' + JSON.stringify(this.peers, null, ' '));
    return false;
  }

  _handleConnectRequest (params) {
    if (!params[1]) return this._appendMessage('You must specify an address to connect to.');
    const address = params[1];
    this._appendMessage('Connect request: ' + JSON.stringify(params));
    this.node._connect(address);
    return false;
  }

  _handleDisconnectRequest (params) {
    if (!params[1]) return this._appendMessage('You must specify an peer to disconnect from.');
    const id = params[1];
    this._appendMessage('Disconnect request: ' + JSON.stringify(params));
    this.node._disconnect(id);
    return false;
  }

  _handleChainSyncRequest () {
    this._appendMessage(`Sync starting for chain...`);

    // TODO: test this on testnet / mainnet
    this.bitcoin.fullnode.startSync();

    const message = Message.fromVector(['ChainSyncRequest', JSON.stringify({
      tip: this.bitcoin.fullnode.chain.tip
    })]);
    this.node.relayFrom(this.node.id, message);

    return false;
  }

  async spend (to, amount) {
    let tx = null;

    try {
      tx = await this.bitcoin._makeRPCRequest('sendtoaddress', [to, amount]);
    } catch (exception) {
      this._appendError(`Could not create transaction: ${JSON.stringify(exception)}`);
    }

    return tx;
  }

  async _handleBitcoinRequest (params) {
    if (!params[1]) return this._appendError('You must specify a method.');
    try {
      const result = await this.bitcoin._makeRPCRequest(params[1], params.slice(2));
      this._appendMessage(`[BITCOIN] ${params[1]}(${params.slice(2)}) ${JSON.stringify(result)}`);
    } catch (exception) {
      this._appendError(`[BITCOIN] Could not handle request: ${JSON.stringify(exception)}`);
    }
  }

  async _handleLightningRequest (params) {
    if (!params[1]) return this._appendError('You must specify a method.');
    try {
      const result = await this.lightning._makeRPCRequest(params[1], params.slice(2));
      this._appendMessage(`[LIGHTNING] ${params[1]}(${params.slice(2)}) ${JSON.stringify(result)}`);
    } catch (exception) {
      this._appendError(`[LIGHTNING] Could not handle request: ${JSON.stringify(exception)}`);
    }
  }

  async _handleSyncUIRequest (_params) {
    this._appendMessage(`Manually syncing UI displays...`);
    await this._syncChainDisplay();
    await this._syncBalance();
    this._appendMessage(`UI sync complete.`);
  }

  async _handleListElementsRequest (_params) {
    if (this.elements) {
      const elementNames = Object.keys(this.elements);
      this._appendMessage(`Available UI elements: ${elementNames.join(', ')}`);
      this._appendMessage(`Total elements: ${elementNames.length}`);
    } else {
      this._appendMessage(`No elements object found`);
    }
  }

  async _handleTestRPCRequest (_params) {
    if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
      this._appendError(`Bitcoin service not available`);
      return;
    }

    this._appendMessage(`Testing Bitcoin RPC connectivity...`);

    // Test basic blockchain info
    try {
      const chainInfo = await this.bitcoin._makeRPCRequest('getblockchaininfo');
      this._appendMessage(`✓ getblockchaininfo: chain=${chainInfo.chain}, blocks=${chainInfo.blocks}`);
    } catch (error) {
      this._appendError(`✗ getblockchaininfo failed: ${error.message}`);
    }

    // Test block count
    try {
      const height = await this.bitcoin._makeRPCRequest('getblockcount');
      this._appendMessage(`✓ getblockcount: ${height}`);
    } catch (error) {
      this._appendError(`✗ getblockcount failed: ${error.message}`);
    }

    // Test wallet list
    try {
      const wallets = await this.bitcoin._makeRPCRequest('listwallets');
      this._appendMessage(`✓ listwallets: ${wallets.length} wallets (${wallets.join(', ')})`);

      if (wallets.length > 0) {
        // Test balance if wallet exists - use first loaded wallet
        try {
          const balance = await this.bitcoin._makeWalletRequest('getbalance', [], wallets[0]);
          this._appendMessage(`✓ getbalance: ${balance} BTC (wallet: ${wallets[0]})`);
        } catch (balanceError) {
          this._appendError(`✗ getbalance failed: ${balanceError.message}`);
        }
      } else {
        this._appendMessage(`ℹ No wallets loaded - balance calls will fail`);
      }
    } catch (error) {
      this._appendError(`✗ listwallets failed: ${error.message}`);
    }

    this._appendMessage(`RPC test complete.`);
  }

  async _handleCreateWalletRequest (params) {
    if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
      this._appendError(`Bitcoin service not available`);
      return;
    }

    const walletName = params[1] || 'fabric-wallet';
    this._appendMessage(`Creating wallet: ${walletName}...`);

    try {
      // Check if wallet already exists
      const existingWallets = await this.bitcoin._makeRPCRequest('listwallets');
      if (existingWallets.includes(walletName)) {
        this._appendMessage(`Wallet ${walletName} already exists and is loaded`);
        return;
      }

      // Create new wallet
      const result = await this.bitcoin._makeRPCRequest('createwallet', [walletName]);
      this._appendMessage(`✓ Created wallet: ${result.name}`);

      // Test the new wallet
      const balance = await this.bitcoin._makeWalletRequest('getbalance', [], walletName);
      this._appendMessage(`✓ New wallet balance: ${balance} BTC`);

      // Trigger UI update
      await this._syncBalance();

    } catch (error) {
      this._appendError(`Failed to create wallet: ${error.message}`);

      // Try to load existing wallet instead
      if (error.message && error.message.includes('already exists')) {
        try {
          await this.bitcoin._makeRPCRequest('loadwallet', [walletName]);
          this._appendMessage(`✓ Loaded existing wallet: ${walletName}`);
          await this._syncBalance();
        } catch (loadError) {
          this._appendError(`Could not load wallet: ${loadError.message}`);
        }
      }
    }
  }

  async _handleLoadWalletRequest (params) {
    if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
      this._appendError(`Bitcoin service not available`);
      return;
    }

    if (!params[1]) {
      this._appendError(`Usage: loadwallet <wallet_name>`);
      this._appendMessage(`Example: loadwallet my-wallet`);
      return;
    }

    const walletName = params[1];
    this._appendMessage(`Loading wallet: ${walletName}...`);

    try {
      // Check if wallet is already loaded
      const existingWallets = await this.bitcoin._makeRPCRequest('listwallets');
      if (existingWallets.includes(walletName)) {
        this._appendMessage(`Wallet ${walletName} is already loaded`);

        // Still test the balance and update UI
        try {
          const balance = await this.bitcoin._makeWalletRequest('getbalance', [], walletName);
          this._appendMessage(`Current balance: ${balance} BTC`);
          await this._syncBalance();
        } catch (balanceError) {
          this._appendError(`Could not get balance: ${balanceError.message}`);
        }
        return;
      }

      // Load the wallet
      const result = await this.bitcoin._makeRPCRequest('loadwallet', [walletName]);
      this._appendMessage(`✓ Loaded wallet: ${result.name}`);

      // Test the loaded wallet
      const balance = await this.bitcoin._makeWalletRequest('getbalance', [], walletName);
      this._appendMessage(`✓ Wallet balance: ${balance} BTC`);

      // Trigger UI update
      await this._syncBalance();
      this._appendMessage(`UI updated with wallet data`);

    } catch (error) {
      if (error.message && error.message.includes('not found')) {
        this._appendError(`Wallet '${walletName}' not found`);
        this._appendMessage(`Try: createwallet ${walletName}`);
      } else {
        this._appendError(`Failed to load wallet: ${error.message}`);
      }
    }
  }

  async _handleListWalletsRequest (_params) {
    if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
      this._appendError(`Bitcoin service not available`);
      return;
    }

    this._appendMessage(`Checking wallet status...`);

    try {
      // Get currently loaded wallets
      const loadedWallets = await this.bitcoin._makeRPCRequest('listwallets');

      if (loadedWallets.length > 0) {
        this._appendMessage(`✓ Loaded wallets (${loadedWallets.length}):`);
        loadedWallets.forEach(wallet => {
          this._appendMessage(`  • ${wallet}`);
        });
      } else {
        this._appendMessage(`ℹ No wallets currently loaded`);
      }

      // Try to get available wallets from disk
      try {
        const availableWallets = await this.bitcoin._makeRPCRequest('listwalletdir');
        if (availableWallets && availableWallets.wallets && availableWallets.wallets.length > 0) {
          this._appendMessage(`\nAvailable wallets on disk (${availableWallets.wallets.length}):`);
          availableWallets.wallets.forEach(walletInfo => {
            const name = walletInfo.name;
            const isLoaded = loadedWallets.includes(name);
            const status = isLoaded ? '(loaded)' : '(unloaded)';
            this._appendMessage(`  • ${name} ${status}`);
          });

          if (loadedWallets.length === 0) {
            this._appendMessage(`\nTo load a wallet: loadwallet <wallet_name>`);
            this._appendMessage(`To create a new wallet: createwallet <wallet_name>`);
          }
        }
      } catch (listDirError) {
        // listwalletdir might not be supported in older versions
        if (this.settings.debug) {
          this._appendMessage(`Note: Could not list wallet directory: ${listDirError.message}`);
        }
      }

      // Show current balance if any wallet is loaded
      if (loadedWallets.length > 0) {
        try {
          const balance = await this.bitcoin._makeWalletRequest('getbalance', [], loadedWallets[0]);
          this._appendMessage(`\nCurrent total balance: ${balance} BTC`);
        } catch (balanceError) {
          this._appendMessage(`\nCould not get balance: ${balanceError.message}`);
        }
      }

    } catch (error) {
      this._appendError(`Failed to list wallets: ${error.message}`);
    }
  }

  async _handleBitcoinHelpRequest (_params) {
    this._appendMessage(`{bold}Bitcoin Core Recovery Help{/bold}\n`);

    this._appendMessage(`{yellow-fg}If you're seeing Bitcoin Core errors:{/yellow-fg}`);
    this._appendMessage(`1. Stop Bitcoin Core: bitcoin-cli stop`);
    this._appendMessage(`2. Check disk space: df -h ~/Library/Application\\ Support/Bitcoin/`);
    this._appendMessage(`3. Check debug log: tail ~/Library/Application\\ Support/Bitcoin/debug.log`);

    this._appendMessage(`\n{yellow-fg}Recovery options (try in order):{/yellow-fg}`);
    this._appendMessage(`1. Reindex blockchain: bitcoind -reindex`);
    this._appendMessage(`2. Rebuild chainstate: bitcoind -reindex-chainstate`);
    this._appendMessage(`3. Fresh start: backup wallet, delete datadir, restart`);

    this._appendMessage(`\n{yellow-fg}Fabric commands:{/yellow-fg}`);
    this._appendMessage(`• testrpc - Test Bitcoin RPC connection`);
    this._appendMessage(`• listwallets - Show wallet status`);
    this._appendMessage(`• createwallet <name> - Create new wallet`);
    this._appendMessage(`• loadwallet <name> - Load existing wallet`);

    this._appendMessage(`\n{green-fg}Bitcoin Core is independent of Fabric.{/green-fg}`);
    this._appendMessage(`{green-fg}Fix Bitcoin Core first, then restart Fabric.{/green-fg}`);
  }

  async _handleBlockExplorerRequest (params) {
    if (!params[1]) {
      this._appendError('Usage: block <hash|height>');
      this._appendMessage('Example: block 0000000000000000000123456789abcdef...');
      this._appendMessage('Example: block 850000');
      return;
    }
    const arg = params[1];
    const hashOrHeight = /^\d+$/.test(arg) ? parseInt(arg, 10) : arg;
    if (!this.bitcoin || !this.bitcoin.getBlockInfo) {
      this._appendError('Bitcoin service or explorer not available');
      return;
    }
    try {
      this._appendMessage(`Fetching block ${hashOrHeight}...`);
      const info = await this.bitcoin.getBlockInfo(hashOrHeight);
      const ts = info.timestamp != null ? info.timestamp : info.time;
      const txCount = info.tx_count != null ? info.tx_count : (info.txcount != null ? info.txcount : (info.tx ? info.tx.length : null));
      const lines = [
        `{bold}Block{/bold}`,
        `  Hash: ${info.hash || info.id || 'N/A'}`,
        `  Height: ${info.height != null ? info.height : 'N/A'}`,
        `  Time: ${ts != null ? new Date(ts * 1000).toISOString() : 'N/A'}`,
        `  Tx count: ${txCount != null ? txCount : 'N/A'}`,
        `  Size: ${info.size != null ? `${info.size} bytes` : 'N/A'}`
      ];
      if (info.mediantime) lines.push(`  Median time: ${new Date(info.mediantime * 1000).toISOString()}`);
      if (info.difficulty) lines.push(`  Difficulty: ${info.difficulty}`);
      this._appendMessage(lines.join('\n'));
      this._updateBlockchainPanel(lines.join('\n'));
    } catch (e) {
      this._appendError(`Block lookup failed: ${e.message}`);
    }
  }

  async _handleTxExplorerRequest (params) {
    if (!params[1]) {
      this._appendError('Usage: tx <txid>');
      this._appendMessage('Example: tx 0000000000000000000123456789abcdef...');
      return;
    }
    const txid = params[1];
    if (!this.bitcoin || !this.bitcoin.getTransactionInfo) {
      this._appendError('Bitcoin service or explorer not available');
      return;
    }
    try {
      this._appendMessage(`Fetching transaction ${txid.substring(0, 16)}...`);
      const info = await this.bitcoin.getTransactionInfo(txid);
      const vinCount = info.vin ? info.vin.length : 0;
      const voutCount = info.vout ? info.vout.length : 0;
      const totalOut = info.vout ? info.vout.reduce((s, o) => s + (o.value || 0), 0) : 0;
      const lines = [
        `{bold}Transaction{/bold}`,
        `  Txid: ${info.txid || info.txid || 'N/A'}`,
        `  Size: ${info.size != null ? info.size : info.vsize || 'N/A'} bytes`,
        `  Confirmations: ${info.status ? (info.status.confirmed ? 'confirmed' : 'unconfirmed') : (info.confirmations != null ? info.confirmations : 'N/A')}`,
        `  Inputs: ${vinCount}, Outputs: ${voutCount}`,
        `  Total out: ${totalOut} BTC`
      ];
      if (info.block_hash || info.blockhash) lines.push(`  Block: ${info.block_hash || info.blockhash}`);
      this._appendMessage(lines.join('\n'));
      this._updateBlockchainPanel(lines.join('\n'));
    } catch (e) {
      this._appendError(`Transaction lookup failed: ${e.message}`);
    }
  }

  async _handleAddressExplorerRequest (params) {
    if (!params[1]) {
      this._appendError('Usage: address <address>');
      this._appendMessage('Example: address bc1q...');
      return;
    }
    const address = params[1];
    if (!this.bitcoin || !this.bitcoin.getAddressInfo) {
      this._appendError('Bitcoin service or explorer not available');
      return;
    }
    try {
      this._appendMessage(`Fetching address ${address.substring(0, 16)}...`);
      const info = await this.bitcoin.getAddressInfo(address);
      const chain = info.chain_stats || {};
      const mempool = info.mempool_stats || {};
      const funded = (chain.funded_txo_sum || 0) / 1e8;
      const spent = (chain.spent_txo_sum || 0) / 1e8;
      const balance = funded - spent;
      const txCount = chain.tx_count != null ? chain.tx_count : 0;
      const lines = [
        `{bold}Address{/bold}`,
        `  ${address}`,
        `  Balance: ${balance.toFixed(8)} BTC`,
        `  Tx count: ${txCount}`,
        `  Unconfirmed: ${mempool.tx_count != null ? mempool.tx_count : 0} txs`
      ];
      if (info.recent_txs && info.recent_txs.length > 0) {
        lines.push(`  Recent txs: ${info.recent_txs.slice(0, 5).map(t => t.txid ? t.txid.substring(0, 16) + '...' : 'N/A').join(', ')}`);
      }
      this._appendMessage(lines.join('\n'));
      this._updateBlockchainPanel(lines.join('\n'));
    } catch (e) {
      this._appendError(`Address lookup failed: ${e.message}`);
    }
  }

  _handleExplorerHelpRequest (_params) {
    this._appendMessage(`{bold}Blockchain Explorer{/bold}`);
    this._appendMessage(`  block <hash|height>  - Look up block by hash or height`);
    this._appendMessage(`  tx <txid>           - Look up transaction by txid`);
    this._appendMessage(`  address <addr>     - Look up address balance and history`);
    this._appendMessage(`  explorer            - Show this help`);
    this._appendMessage(`\nUses RPC when connected to bitcoind; hub.fabric.pub API as fallback.`);
    this._appendMessage(`SPV mode: FABRIC_BITCOIN_NODE=192.168.50.5 or bitcoin.spvNode in settings.`);
    this._appendMessage(`Explorer: FABRIC_EXPLORER_URL or bitcoin.explorerBaseUrl (optional HTTP fallback; unset = RPC only)`);
  }

  async _handleRotateRequest () {
    const account = await this.identity._nextAccount();
    this._appendMessage('Rotated to Account: ' + account.id);
    return false;
  }

  async _handleSendRequest (params) {
    if (!params[1]) return this._appendError('You must specify an address to send to.');
    if (!params[2]) return this._appendError('You must specify an amount to send.');

    const address = params[1];
    const amount = params[2];

    const tx = await this.spend(address, amount);
    this._appendMessage(`Transaction created: ${tx}`);

    return false;
  }

  async _handleBalanceRequest () {
    const balance = await this._getBalance();
    this._appendMessage(`{bold}Wallet Balance{/bold}: ${JSON.stringify(balance, null, '  ')}`);
    return false;
  }

  async _handleReceiveAddressRequest () {
    const address = await this.node.wallet.getUnusedAddress();
    this._appendMessage(`{bold}Receive address{/bold}: ${JSON.stringify(address.toString(), null, '  ')}`);
    return false;
  }

  _handleServiceCommand (params) {
    const list = Object.keys(this.services);

    switch (params[1]) {
      case 'list':
      default:
        this._appendMessage(`{bold}Available Services{/bold}: ${JSON.stringify(list, null, '  ')}`);
        break;
      case 'state':
        const state = this.services[params[2]].state;
        this._appendMessage(`{bold}${params[2]}{/bold}: ${JSON.stringify(state, null, '  ')}`);

        break;
    }
  }

  _handleIdentityRequest () {
    const env = this.operatorEnvironment || this.environment;
    const locked = !!(env && env.walletLocked);
    const pub = (env && env.walletPublic) || {};
    const lockSnap = env && env.lockSession && env.lockSession.snapshot();
    this._appendMessage(`Local Identity: ${JSON.stringify({
      id: (this.identity && this.identity.id) || pub.identity,
      pubkey: (this.identity && this.identity.pubkey) || pub.pubkey,
      xpub: pub.xpub || (this.wallet && this.wallet.xpub),
      locked,
      lockTimeoutMinutes: lockSnap && lockSnap.timeoutMinutes,
      address: this.node && this.node.server && this.node.server.address(),
      endpoint: this.identity ? `${this.identity.id}@${this.settings.host}:${this.settings.port}` : null
    }, null, '  ')}`);
  }

  _operatorEnv () {
    return this.operatorEnvironment || this.environment;
  }

  _touchLock () {
    const env = this._operatorEnv();
    if (env && env.lockSession && !env.lockSession.locked) env.lockSession.touch();
  }

  _handleUnlockRequest (params) {
    const env = this._operatorEnv();
    if (!env || typeof env.unlockWallet !== 'function') {
      this._appendError('No operator environment to unlock.');
      return false;
    }
    const password = (params.slice(1).join(' ') || this.settings.password || process.env.FABRIC_PASSWORD || '').trim();
    if (!password) {
      this._appendError('Usage: /unlock <password>');
      return false;
    }
    try {
      env.unlockWallet(password);
      if (env.wallet) {
        this.attachWallet(env.wallet);
        this.assumeIdentity(env.wallet.settings.key);
      }
      this._appendMessage('Wallet unlocked. Idle lock is armed. Use /lock to re-lock.');
      return true;
    } catch (exception) {
      this._appendError(exception.message || String(exception));
      return false;
    }
  }

  _handleLockRequest (params) {
    const env = this._operatorEnv();
    if (!env) {
      this._appendError('No operator environment to lock.');
      return false;
    }
    const sub = params[1];
    if (sub === 'timeout' || sub === 'idle') {
      if (params[2] == null) {
        const snap = env.lockSession && env.lockSession.snapshot();
        this._appendMessage(`Idle lock timeout: ${snap ? snap.timeoutMinutes : '?'} minutes (0 = off).`);
        return true;
      }
      const parsed = Number(params[2]);
      if (!Number.isFinite(parsed)) {
        this._appendError('Idle lock timeout must be a number of minutes (0 = off).');
        return false;
      }
      env.setLockTimeoutMinutes(parsed);
      this._appendMessage(`Idle lock timeout set to ${env.lockSession.timeoutMinutes} minutes.`);
      return true;
    }
    if (typeof env.lockWallet === 'function') env.lockWallet();
    this._appendMessage('Wallet locked. Public identity remains; /unlock <password> to sign.');
    return true;
  }

  _handleSettingsRequest () {
    // Settings hold the seed, xprv, passphrase, and RPC passwords: never print them.
    this._appendMessage(`Local Settings: ${stringifyRedacted(this.settings, '  ')}`);
  }

  _handleHelpRequest (params) {
    let text = '';

    switch (params[1]) {
      default:
        text = `{bold}Fabric CLI Help{/bold}\n` +
          `Agreements are {bold}contracts{/bold} with {bold}interfaces{/bold} (HTLC, sessions, programs, cli.shell, …).\n` +
          `Hub registry publishes the Hub contract first. Use /contracts.\n\n` +
          `{bold}Panels{/bold}: F1 Home | F2 Console | F3 Network | F4 Wallet | F5 Contracts | F6 Blockchain\n\n` +
          `{bold}Available Commands{/bold}:\n\n` +
          `${Object.keys(this.commands).sort().map((x) => `  ${x}`).join('\n')}\n\n` +
          `{bold}Usage{/bold}:\n` +
          `  Type any command with a forward slash, e.g. /help, /peers, /connect localhost:7777\n\n` +
          `{bold}Examples{/bold}:\n` +
          `  /help          - Show this help message\n` +
          `  /contracts     - List contracts (sessions, shell packs, interfaces)\n` +
          `  /peers         - List connected peers\n` +
          `  /connect <addr> - Connect to a peer\n` +
          `  /import <file> - Load a file into local document inventory\n` +
          `  /publish <id> <rateSats> - Gossip document (+ optional sat ask)\n` +
          `  /inventory [peer] [btc] - Local catalog, or request a peer's inventory\n` +
          `  /offers [id]   - Ranked sale offers (price/latency/score)\n` +
          `  /buy <id> [seller|auto] [sats] - Open L1 purchase session\n` +
          `  /confirm <settlementId> <txid> - Verify pay + request delivery\n` +
          `  /claimwatch <id> [claimTxid] - Open sealed doc from on-chain claim preimage\n` +
          `  /refunds [filter] - List outstanding / failed / mature refunds\n` +
          `  /refund <id> [addr] [feeSats] - Buyer refund after HTLC locktime\n` +
          `  /request <id> [peer] [maxSats] - Ask for a document (seller /approve)\n` +
          `  /pending /approve /deny - Consent inbound file requests\n` +
          `  /relayfees [sats|bps] - Private relay fee policy\n` +
          `  /send <id> <peer> - Push a held document (or /send <addr> <btc>)\n` +
          `  /identity      - Show your identity (lock status)\n` +
          `  /unlock <pw>   - Unlock the sealed wallet\n` +
          `  /lock          - Re-lock secrets now (/lock timeout <min>)\n` +
          `  /quit          - Exit the application`;
        break;
    }

    this._appendMessage(text);
  }

  _handleServiceMessage (msg) {
    this.emit('message', 'received message from service:', msg);
  }

  _processInput (input) {
    if (input.charAt(0) === '/') {
      const parts = commandTokens(input);

      if (this.commands[parts[0]]) {
        this.commands[parts[0]].apply(this, [ parts ]);
        this._touchLock();
        return true;
      }

      this._appendError('Unhandled command: ' + parts[0]);

      return true;
    }

    return false;
  }

  async _refreshBlockchainPanel () {
    if (!this.settings.render || !this.elements['blockchainBox'] || !this.elements['blockchainContent']) return;
    if (!this.bitcoin || !this.bitcoin.getBlockInfo) return;

    const header = this.elements['blockchainHeader'];
    const content = this.elements['blockchainContent'];
    const helpText = '\n{bold}Canonical record{/bold} - Use /block <height>, /tx <txid>, /address <addr>';

    try {
      let heightNum = null;
      let tip = 'loading...';
      if (this.bitcoin._rpcReady && this.bitcoin._makeRPCRequest) {
        try {
          heightNum = await this.bitcoin._makeRPCRequest('getblockcount');
          const info = await this.bitcoin._makeRPCRequest('getblockchaininfo');
          tip = (info.bestblockhash || '').substring(0, 24) + '...';
        } catch {
          tip = 'RPC unavailable';
        }
      }
      const heightStr = heightNum != null ? String(heightNum) : '--';
      if (header) header.setContent(`Height: ${heightStr}  |  Tip: ${tip}${helpText}`);

      if (heightNum == null || heightNum < 0) {
        content.setContent('{yellow-fg}Connect to a node (RPC or SPV) to browse the chain.{/yellow-fg}\n\nOr use /block <height> with Blockstream API fallback.');
      } else {
        const blockInfo = await this.bitcoin.getBlockInfo(heightNum);
        if (!blockInfo) {
          content.setContent('{yellow-fg}No block data.{/yellow-fg}');
        } else {
          const ts = blockInfo.timestamp != null ? blockInfo.timestamp : blockInfo.time;
          const txCount = blockInfo.tx_count != null ? blockInfo.tx_count : (blockInfo.tx ? blockInfo.tx.length : 0);
          const lines = [
            `{bold}Block ${blockInfo.height != null ? blockInfo.height : 'N/A'}{/bold}`,
            `Hash: ${blockInfo.hash || blockInfo.id || 'N/A'}`,
            `Time: ${ts != null ? new Date(ts * 1000).toISOString() : 'N/A'}`,
            `Transactions: ${txCount}`,
            `Size: ${blockInfo.size != null ? blockInfo.size + ' bytes' : 'N/A'}`,
            '',
            'Use /block <height> to view another block',
            'Use /tx <txid> to view a transaction',
            'Use /address <addr> to view an address'
          ];
          content.setContent(lines.join('\n'));
        }
      }
      if (this.screen) this.screen.render();
    } catch (e) {
      if (content) content.setContent(`{yellow-fg}${e.message || 'Could not load chain'}{/yellow-fg}\n\nUse /block <height>, /tx <txid>, /address <addr> to browse.`);
      if (this.screen) this.screen.render();
    }
  }

  _updateBlockchainPanel (text) {
    if (!this.settings.render || !this.elements['blockchainContent']) return;
    this.elements['blockchainContent'].setContent(text);
    if (this.screen) this.screen.render();
  }

  async _syncChainDisplay () {
    if (!this.settings.render) return this;

    // Prevent concurrent sync operations
    if (this.syncInProgress.chain) {
      if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Already in progress, skipping`);
      return this;
    }

    this.syncInProgress.chain = true;

    try {
      if (!this.settings.bitcoin.enable) {
        // Set default values when Bitcoin is not enabled
        if (this.elements) {
          if (this.elements['heightValue']) this.elements['heightValue'].setContent('N/A (Bitcoin disabled)');
          if (this.elements['chainTip']) this.elements['chainTip'].setContent('N/A (Bitcoin disabled)');
          if (this.elements['unconfirmedValue']) this.elements['unconfirmedValue'].setContent('0.00000000');
          if (this.elements['bondedValue']) this.elements['bondedValue'].setContent('0.00000000');
          if (this.elements['progressStatus']) this.elements['progressStatus'].setContent('N/A (Bitcoin disabled)');
          if (this.screen) this.screen.render();
        }
        return this;
      }

      // Check if Bitcoin service is ready
      if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
        if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Bitcoin service not ready yet`);
        if (this.elements) {
          if (this.elements['heightValue']) this.elements['heightValue'].setContent('loading...');
          if (this.elements['chainTip']) this.elements['chainTip'].setContent('loading...');
          if (this.elements['unconfirmedValue']) this.elements['unconfirmedValue'].setContent('syncing...');
          if (this.elements['bondedValue']) this.elements['bondedValue'].setContent('syncing...');
          if (this.elements['progressStatus']) this.elements['progressStatus'].setContent('syncing...');
          if (this.screen) this.screen.render();
        }
        return this;
      }

      if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Making RPC calls...`);

      // Update height immediately when available
      try {
        const height = await this.bitcoin._makeRPCRequest('getblockcount');
        if (this.elements && this.elements['heightValue']) {
          this.elements['heightValue'].setContent(`${height}`);
          if (this.elements['progressStatus']) {
            this.elements['progressStatus'].setContent(`synced to block ${height}`);
          }
          this.screen.render();
          if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Updated height to ${height}`);
        }

        // Small delay before next call
        await new Promise(resolve => setTimeout(resolve, 100));

        // Update chain tip when available
        const stats = await this.bitcoin._makeRPCRequest('getblockchaininfo');
        if (this.elements && this.elements['chainTip']) {
          this.elements['chainTip'].setContent(`${stats.bestblockhash}`);
          this.screen.render();
          if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Updated chain tip to ${stats.bestblockhash.substring(0, 16)}...`);
        }

        // Update unconfirmed and bonded values (currently static)
        const unconfirmed = 0.0;
        const bonded = 0.0;
        if (this.elements) {
          if (this.elements['unconfirmedValue']) {
            this.elements['unconfirmedValue'].setContent(`${unconfirmed.toFixed(8)}`);
          }
          if (this.elements['bondedValue']) {
            this.elements['bondedValue'].setContent(`${bonded.toFixed(8)}`);
          }
          this.screen.render();
        }

        if (this.settings.debug) this._appendMessage(`_syncChainDisplay: All elements updated`);
      } catch (rpcError) {
        // If any individual RPC call fails, just update what we can
        if (this.settings.debug) this._appendMessage(`_syncChainDisplay: Individual RPC call failed: ${rpcError.message}`);
        throw rpcError; // Re-throw to be caught by outer try-catch
      }
    } catch (exception) {
      if (this.settings.debug) this._appendError(`Could not sync chain: ${exception.message || exception}`);
      if (this.elements) {
        if (this.elements['heightValue']) this.elements['heightValue'].setContent('Error');
        if (this.elements['chainTip']) this.elements['chainTip'].setContent('Connection Error');
        if (this.elements['progressStatus']) this.elements['progressStatus'].setContent('RPC Error');
        if (this.screen) this.screen.render();
      }
    } finally {
      this.syncInProgress.chain = false;
    }
  }

  async _syncContracts () {
    if (this.settings.lightning.enable) await this._syncLightningChannels();
    return this;
  }

  async _syncBalance () {
    if (!this.settings.render) return this;

    // Prevent concurrent sync operations
    if (this.syncInProgress.balance) {
      if (this.settings.debug) this._appendMessage(`_syncBalance: Already in progress, skipping`);
      return this;
    }

    this.syncInProgress.balance = true;

    try {
      if (!this.settings.bitcoin.enable) {
        // Set default values when Bitcoin is not enabled
        if (this.elements) {
          if (this.elements['balance']) this.elements['balance'].setContent('0.00000000');
          if (this.elements.wallethelp) {
            this.elements.wallethelp.setContent(
              `  {bold}SPENDABLE{/bold}: 0.00000000 BTC\n` +
              `{bold}UNCONFIRMED{/bold}: 0.00000000 BTC\n` +
              `   {bold}IMMATURE{/bold}: 0.00000000 BTC\n` +
              `\n{yellow-fg}Bitcoin services disabled{/yellow-fg}`
            );
          }
          if (this.screen) this.screen.render();
        }
        return this;
      }

      // Check if Bitcoin service is ready
      if (!this.bitcoin || !this.bitcoin._makeRPCRequest) {
        if (this.elements) {
          if (this.elements['balance']) this.elements['balance'].setContent('Bitcoin error');
          if (this.elements.wallethelp) {
            this.elements.wallethelp.setContent(
              `{red-fg}Bitcoin Core error detected{/red-fg}\n` +
              `Check Bitcoin Core status\n` +
              `May need reindex: bitcoind -reindex`
            );
          }
          if (this.screen) this.screen.render();
        }
        return this;
      }

      // Check if any wallets are loaded first
      let hasWallet = false;
      let defaultWallet = null;
      try {
        const walletList = await this.bitcoin._makeRPCRequest('listwallets');
        hasWallet = walletList && walletList.length > 0;
        if (hasWallet) defaultWallet = walletList[0];
        if (this.settings.debug) this._appendMessage(`_syncBalance: Found ${walletList.length} loaded wallets`);
      } catch (walletListError) {
        if (this.settings.debug) this._appendMessage(`_syncBalance: Could not list wallets: ${walletListError.message}`);
      }

      if (!hasWallet) {
        // No wallet loaded - show zero balance
        this._state.balances.confirmed = 0;
        this._state.balances.trusted = 0;
        this._state.balances.immature = 0;
        this._state.balances.pending = 0;

        if (this.elements) {
          if (this.elements['balance']) {
            this.elements['balance'].setContent('0.00000000');
          }
          if (this.elements.wallethelp) {
            this.elements.wallethelp.setContent(
              `  {bold}SPENDABLE{/bold}: 0.00000000 BTC\n` +
              `{bold}UNCONFIRMED{/bold}: 0.00000000 BTC\n` +
              `   {bold}IMMATURE{/bold}: 0.00000000 BTC\n` +
              `\n{yellow-fg}No wallet loaded{/yellow-fg}`
            );
          }
          this.screen.render();
        }
        return this;
      }

      // Update balance immediately when available
      const balance = await this.bitcoin._makeWalletRequest('getbalance', [], defaultWallet);
      this._state.balances.confirmed = balance;
      this._state.balances.trusted = balance;

      // Update balance element immediately
      if (this.elements && this.elements['balance']) {
        this.elements['balance'].setContent(balance.toFixed(8));
        this.screen.render();
        if (this.settings.debug) this._appendMessage(`_syncBalance: Updated balance to ${balance.toFixed(8)} BTC from wallet: ${defaultWallet}`);
      }

      await new Promise(resolve => setTimeout(resolve, 100));

      // Try to get wallet info, but don't fail if no wallet is loaded
      let walletInfo = { immature_balance: 0, unconfirmed_balance: 0 };
      try {
        walletInfo = await this.bitcoin._makeWalletRequest('getwalletinfo', [], defaultWallet);
        this._state.balances.immature = walletInfo.immature_balance || 0;
        this._state.balances.pending = walletInfo.unconfirmed_balance || 0;

        // Update wallet help with complete information
        if (this.elements && this.elements.wallethelp) {
          this.elements.wallethelp.setContent(
            `  {bold}SPENDABLE{/bold}: ${balance.toFixed(8)} BTC\n` +
            `{bold}UNCONFIRMED{/bold}: ${this._state.balances.pending.toFixed(8)} BTC\n` +
            `   {bold}IMMATURE{/bold}: ${this._state.balances.immature.toFixed(8)} BTC\n`
          );
          this.screen.render();
          if (this.settings.debug) this._appendMessage(`_syncBalance: Updated wallet info with detailed balances`);
        }
      } catch {
        if (this.settings.debug) this._appendMessage(`_syncBalance: No wallet loaded or getwalletinfo failed, using defaults`);
        // Update with basic balance info only
        this._state.balances.immature = 0;
        this._state.balances.pending = 0;

        if (this.elements && this.elements.wallethelp) {
          this.elements.wallethelp.setContent(
            `  {bold}SPENDABLE{/bold}: ${balance.toFixed(8)} BTC\n` +
            `{bold}UNCONFIRMED{/bold}: 0.00000000 BTC\n` +
            `   {bold}IMMATURE{/bold}: 0.00000000 BTC\n`
          );
          this.screen.render();
        }
      }
    } catch (exception) {
      // Set error values when connection fails
      if (this.elements) {
        if (this.elements['balance']) this.elements['balance'].setContent('Error');
        if (this.elements.wallethelp) {
          this.elements.wallethelp.setContent(
            `{red-fg}Bitcoin RPC error{/red-fg}\n` +
            `${exception.message || 'Connection failed'}`
          );
        }
        if (this.screen) this.screen.render();
      }
      if (this.settings.debug) this._appendError(`Could not sync balance: ${exception.message || exception}`);
    } finally {
      this.syncInProgress.balance = false;
    }

    return this;
  }

  async _syncUnspent () {
    if (!this.settings.render) return this;

    try {
      const unspent = await this.bitcoin._listUnspent();
      const list = unspent.map((x) => {
        const map = {};

        for (const [key, value] of Object.entries(x)) {
          if ([

          ].includes(key)) continue;

          map[key] = value.toString();
        }

        return Object.values(map);
      });

      this._state.unspent = unspent;

      const headers = (unspent && unspent.length > 0) ? Object.keys(unspent[0]) : [];
      const data = headers.length ? [headers].concat(list) : [];

      if (this.elements && this.elements.outputlist && typeof this.elements.outputlist.setData === 'function') {
        this.elements.outputlist.setData(data);
      }

      this.commit();

      if (this.screen && typeof this.screen.render === 'function') this.screen.render();
    } catch {
      // if (this.settings.debug) this._appendError(`Could not sync balance: ${JSON.stringify(exception)}`);
    }
  }

  async _syncLightningChannels () {
    if (!this.settings.render) return this;
    if (!this.elements || !this.elements.contracthelp || typeof this.elements.contracthelp.setContent !== 'function') return this;
    this.elements.contracthelp.setContent(
      `   {bold}STATUS:{/bold} ${this.status}\n` +
      `{bold}LIGHTNING:{/bold} ${this.lightning.status}`);
    return this;
  }

  async _getBalance () {
    const result = await this.bitcoin._syncBalanceFromOracle();
    await this.lightning.sync();
    // this._appendDebug(`Lightning balances: ${JSON.stringify(this.lightning.balances)}`);
    const balance = result.data.content + this.lightning.balances.spendable;

    return balance;
  }

  _allConfigured () {
    if (
      this._isBitcoinConfigured() &&
      this._isLightningConfigured()
    ) {
      return true;
    } else {
      return false;
    }
  }

  _isBitcoinConfigured () {
    return (this.settings.bitcoin) ? true : false;
  }

  _isLightningConfigured () {
    return (this.settings.lightning) ? true : false;
  }

  _syncConnectionList () {
    this.elements['connections'].clearItems();

    for (const id in this.connections) {
      const connection = this.connections[id];

      let icon = '?';
      switch (connection.status) {
        default:
          icon = '…';
          break;
        case 'ready':
          icon = '✓';
          break;
      }

      const element = blessed.element({
        name: connection.id,
        content: `[${icon}] ${id}`
      });

      // TODO: use peer ID for managed list
      // self.elements['connections'].insertItem(0, element);
      this.elements['connections'].add(element.content);
    }
  }

  _syncPeerList () {
    if (!this.elements || !this.elements['peers']) return;

    this.elements['peers'].clearItems();

    for (const id in this.peers) {
      const peer = this.peers[id];

      // Determine status icon
      let icon = '✓'; // Default connected
      switch (peer.status) {
        case 'disconnected':
          icon = '~';
          break;
        case 'connecting':
          icon = '…';
          break;
        case 'connected':
        default:
          icon = '✓';
          break;
      }

      const element = blessed.element({
        name: peer.id,
        content: `[${icon}] ${peer.id}@${peer.address}`
      });

      // TODO: use peer ID for managed list
      // self.elements['peers'].insertItem(0, element);
      this.elements['peers'].add(element.content);
    }

    // Force screen render to update the display
    if (this.screen) {
      this.screen.render();
    }
  }

  _registerCommand (command, method) {
    this.commands[command] = method.bind(this);
  }

  _registerService (name, type) {
    const self = this;
    const settings = merge({}, this.settings, this.settings[name]);
    const service = new type(settings);

    if (this.services[name]) {
      return this._appendWarning(`Service already registered: ${name}`);
    }

    this.services[name] = service;

    this.services[name].on('error', function (msg) {
      self._appendError(`Service "${name}" emitted error: ${JSON.stringify(msg, null, '  ')}`);
    });

    this.services[name].on('warning', function (msg) {
      self._appendWarning(`Service warning from ${name}: ${JSON.stringify(msg, null, '  ')}`);
    });

    this.services[name].on('message', function (msg) {
      self._appendMessage(`Service message from ${name}: ${JSON.stringify(msg, null, '  ')}`);
      self.node.relayFrom(self.node.id, Message.fromVector(['ChatMessage', JSON.stringify(msg)]));
    });

    this.on('identity', async function _registerActor (identity) {
      if (!(self.settings.services && self.settings.services.includes(name))) return;

      try {
        const registration = await self.services[name]._registerActor(identity);
        const id = registration && registration.id != null
          ? String(registration.id)
          : (identity && identity.id != null ? String(identity.id) : '');
        self._appendDebug(`Registered actor on "${name}"${id ? `: ${id}` : ''}`);
      } catch (exception) {
        self._appendError(`Error from service "${name}" during _registerActor: ${exception}`);
      }
    });
  }

  focusInput () {
    this.mode = 'INSERT';
    if (this.elements['prompt']) this.elements['prompt'].clearValue();
    if (this.elements['prompt']) this.elements['prompt'].focus();
    if (this.elements.modeline) this.elements.modeline.setContent(' INSERT ');
    if (this.screen) this.screen.render();
  }

  defocusInput () {
    this.mode = 'META';
    if (this.elements['dummy']) this.elements['dummy'].focus();
    if (this.elements.modeline) this.elements.modeline.setContent('  META ');
    if (this.screen) this.screen.render();
  }

  setPane (name) {
    this.elements['home'].detach();
    // this.elements['logBox'].detach();
    this.elements['help'].detach();
    this.elements['contracts'].detach();
    this.elements['network'].detach();
    this.elements['walletBox'].detach();
    if (this.elements['blockchainBox']) this.elements['blockchainBox'].detach();

    switch (name) {
      default:
        break;
      case 'home':
        this.screen.append(this.elements['home']);
        break;
      case 'help':
        this.screen.append(this.elements['help']);
        break;
      case 'contracts':
        this.screen.append(this.elements['contracts']);
        break;
      case 'messages':
        // this.screen.append(this.elements['logBox'])
        break;
      case 'network':
        this.screen.append(this.elements['network']);
        break;
      case 'wallet':
        this.screen.append(this.elements['walletBox']);
        break;
      case 'blockchain':
        this.screen.append(this.elements['blockchainBox']);
        this._refreshBlockchainPanel();
        break;
    }
  }

  render () {
    if (!this.settings.render) return this;

    const self = this;

    self.screen = blessed.screen({
      smartCSR: true,
      input: this.settings.input,
      output: this.settings.output,
      terminal: this.settings.terminal,
      fullUnicode: this.settings.fullUnicode
    });

    // Add a hidden dummy element for focus management
    self.elements['dummy'] = blessed.box({
      parent: self.screen,
      width: 1,
      height: 1,
      top: 0,
      left: 0,
      hidden: true
    });

    self.elements.modeline = blessed.text({
      parent: self.screen,
      content: '  META ',
      bottom: 0,
      right: 0,
      width: 8,
      style: {
        bg: 'white',
        fg: 'black'
      }
    });

    self.elements['home'] = blessed.box({
      parent: self.screen,
      content: 'Fabric Command Line Interface\nVersion 0.0.1-dev (@martindale)',
      top: 6,
      bottom: 4,
      border: {
        type: 'line'
      },
      style: {
        border: {
          fg: 'white'
        }
      }
    });

    self.elements['help'] = blessed.box({
      parent: self.screen,
      label: '[ Help ]',
      content: 'Fabric Command Line Interface\nVersion 0.0.1-dev (@martindale)',
      border: {
        type: 'line'
      },
      top: 6,
      bottom: 4,
      width: '100%'
    });

    self.elements['contracts'] = blessed.box({
      parent: self.screen,
      label: '[ Contracts ]',
      border: {
        type: 'line'
      },
      top: 6,
      bottom: 4
    });

    self.elements['contracthelp'] = blessed.text({
      parent: self.elements.contracts,
      tags: true,
      top: 1,
      left: 2,
      right: 2
    });

    self.elements['lightningbook'] = blessed.box({
      parent: self.elements.contracts,
      label: '[ Lightning ]',
      border: {
        type: 'line'
      },
      top: 6,
      // height: 10
    });

    self.elements['channellist'] = blessed.table({
      parent: self.elements.lightningbook,
      data: [
        ['ID']
      ],
      width: '100%-2'
    });

    /*
    self.elements['contractbook'] = blessed.box({
      parent: self.elements.contracts,
      label: '[ Fabric ]',
      border: {
        type: 'line'
      },
      top: 16
    });

    self.elements['contractlist'] = blessed.table({
      parent: self.elements.contractbook,
      data: [
        ['ID', 'Status', 'Type', 'Bond', 'Confirmations', 'Last Modified', 'Link']
      ],
      width: '100%-2'
    });
    */

    self.elements['network'] = blessed.list({
      parent: self.screen,
      label: '{bold}[ Network ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 6,
      bottom: 4,
      width: '100%'
    });

    self.elements['connections'] = blessed.list({
      parent: this.elements['network'],
      top: 0,
      bottom: 0
    });

    self.elements['logBox'] = blessed.box({
      parent: self.screen,
      top: 6,
      bottom: 4,
      width: '100%'
    });

    self.elements['walletBox'] = blessed.box({
      parent: self.screen,
      label: '{bold}[ Wallet ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 6,
      bottom: 4,
      width: '100%'
    });

    self.elements['wallethelp'] = blessed.text({
      parent: self.elements.walletBox,
      tags: true,
      top: 1,
      left: 2,
      right: 2
    });

    self.elements['outputbook'] = blessed.box({
      parent: self.elements.walletBox,
      label: '[ Unspent Outputs ]',
      border: {
        type: 'line'
      },
      top: 16
    });

    self.elements['outputlist'] = blessed.table({
      parent: self.elements.outputbook,
      data: [
        ['syncing...']
      ],
      width: '100%-2',
      top: 0,
      bottom: 0
    });

    // Blockchain explorer panel - browse the canonical record
    self.elements['blockchainBox'] = blessed.box({
      parent: self.screen,
      label: '{bold}[ Blockchain ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 6,
      bottom: 4,
      width: '100%'
    });

    self.elements['blockchainHeader'] = blessed.text({
      parent: self.elements['blockchainBox'],
      tags: true,
      top: 1,
      left: 2,
      right: 2,
      height: 3,
      content: 'Height: --  |  Tip: loading...\n{bold}Canonical record{/bold} - Use /block <height>, /tx <txid>, /address <addr>'
    });

    self.elements['blockchainContent'] = blessed.box({
      parent: self.elements['blockchainBox'],
      tags: true,
      top: 4,
      left: 2,
      right: 2,
      bottom: 2,
      mouse: true,
      keys: true,
      vi: true,
      scrollable: true,
      alwaysScroll: true,
      scrollbar: {
        ch: ' ',
        style: {
          bg: 'blue',
          fg: 'white'
        }
      },
      content: 'Loading chain tip...'
    });

    self.elements['menu'] = blessed.listbar({
      parent: self.screen,
      top: '100%-1',
      left: 0,
      right: 8,
      style: {
        selected: {
          background: 'white',
          border: '1'
        }
      },
      commands: {
        'Home': {
          keys: ['f1'],
          callback: function () {
            this.setPane('home');
          }.bind(this)
        },
        'Console': {
          keys: ['f2'],
          callback: function () {
            this.setPane('messages');
            return true;
          }.bind(this)
        },
        'Network': {
          keys: ['f3'],
          callback: function () {
            this.setPane('network');
          }.bind(this)
        },
        'Wallet': {
          keys: ['f4'],
          callback: function () {
            this.setPane('wallet');
          }.bind(this)
        },
        'Contracts': {
          keys: ['f5'],
          callback: function () {
            this.setPane('contracts');
          }.bind(this)
        },
        'Blockchain': {
          keys: ['f6'],
          callback: function () {
            this.setPane('blockchain');
          }.bind(this)
        },
      }
    });

    // Remove Info block and move identity to FABRIC (formerly Status)
    self.elements['fabric'] = blessed.box({
      parent: self.screen,
      label: '{bold}[ FABRIC ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 0,
      height: 6,
      width: '100%'
    });

    self.elements['identity'] = blessed.box({
      parent: self.elements['fabric'],
      left: 1,
      top: 0
    });
    self.elements['identityLabel'] = blessed.text({
      parent: self.elements['identity'],
      content: 'IDENTITY:',
      top: 0,
      bold: true
    });
    self.elements['identityString'] = blessed.text({
      parent: self.elements['identity'],
      content: 'loading...',
      top: 0,
      left: 10
    });

    // Update all children of Status to use 'fabric' as parent
    // Replace all self.elements['status'] with self.elements['fabric'] below
    self.elements['wallet'] = blessed.box({
      parent: self.elements['fabric'],
      right: 1,
      width: 29,
      height: 4
    });

    self.elements['balance'] = blessed.text({
      parent: self.elements['wallet'],
      content: '0.00000000',
      top: 0,
      right: 4
    });

    self.elements['label'] = blessed.text({
      parent: self.elements['wallet'],
      content: 'BALANCE:',
      top: 0,
      right: 29,
      bold: true
    });

    self.elements['denomination'] = blessed.text({
      parent: self.elements['wallet'],
      content: 'BTC',
      top: 0,
      right: 0
    });

    self.elements['unconfirmed'] = blessed.box({
      parent: self.elements['fabric'],
      top: 1,
      left: 1
    });

    self.elements['unconfirmedLabel'] = blessed.text({
      parent: self.elements['unconfirmed'],
      content: 'UNCONFIRMED:',
      top: 0,
      right: 30,
      bold: true
    });

    self.elements['unconfirmedValue'] = blessed.text({
      parent: self.elements['unconfirmed'],
      content: 'syncing...',
      top: 0,
      right: 1
    });

    self.elements['bonded'] = blessed.box({
      parent: self.elements['fabric'],
      top: 2,
      left: 1
    });

    self.elements['bondedLabel'] = blessed.text({
      parent: self.elements['bonded'],
      content: 'BONDED:',
      top: 0,
      right: 30,
      bold: true
    });

    self.elements['bondedValue'] = blessed.text({
      parent: self.elements['bonded'],
      content: 'syncing...',
      top: 0,
      right: 1
    });

    self.elements['progress'] = blessed.box({
      parent: self.elements['fabric'],
      top: 3,
      left: 1
    });

    self.elements['progressLabel'] = blessed.text({
      parent: self.elements['progress'],
      content: 'SYNC:',
      top: 0,
      right: 30,
      bold: true
    });

    self.elements['progressStatus'] = blessed.text({
      parent: self.elements['progress'],
      content: 'syncing...',
      top: 0,
      right: 1
    });

    self.elements['chain'] = blessed.box({
      parent: self.elements['fabric'],
      top: 1,
      left: 1,
      width: 50
    });

    self.elements['chainLabel'] = blessed.text({
      parent: self.elements['chain'],
      content: 'CHAIN TIP:',
      bold: true
    });

    self.elements['chainTip'] = blessed.text({
      parent: self.elements['chain'],
      content: 'loading...',
      left: 11,
      width: 50
    });

    self.elements['height'] = blessed.box({
      parent: self.elements['fabric'],
      top: 2,
      left: 1,
      width: 62
    });

    self.elements['heightLabel'] = blessed.text({
      parent: self.elements['height'],
      content: 'CHAIN HEIGHT:',
      bold: true
    });

    self.elements['heightValue'] = blessed.text({
      parent: self.elements['height'],
      content: 'loading...',
      left: 14,
      width: 50
    });

    self.elements['mempool'] = blessed.box({
      parent: self.elements['fabric'],
      top: 3,
      left: 1,
      width: 29
    });

    self.elements['mempoolLabel'] = blessed.text({
      parent: self.elements['mempool'],
      content: 'MEMPOOL SIZE:',
      bold: true
    });

    self.elements['mempoolCount'] = blessed.text({
      parent: self.elements['mempool'],
      content: '0',
      left: 14
    });

    // MAIN LOG OUTPUT
    self.elements['messages'] = blessed.log({
      parent: this.screen,
      label: '{bold}[ Console ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      scrollbar: {
        style: {
          bg: 'white',
          fg: 'blue'
        }
      },
      top: 6, // directly below FABRIC block (height: 6)
      width: '80%',
      bottom: 4, // keep controls visible at the bottom
      mouse: true,
      tags: true
    });

    // Add message details pane
    self.elements['messageDetails'] = blessed.box({
      parent: self.screen,
      label: '{bold}[ Message Details ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 6,
      left: '80%+1',
      bottom: 4,
      width: '20%',
      hidden: false // Show by default
    });

    self.elements['messageContent'] = blessed.text({
      parent: self.elements['messageDetails'],
      tags: true,
      top: 1,
      left: 1,
      right: 1,
      bottom: 1,
      wrap: true
    });

    // Add click handler for messages
    self.elements['messages'].on('click', function (data) {
      // Get the visible messages from the log
      const messages = self.elements['messages'].getLines();
      // Calculate which message was clicked based on the y position
      const messageIndex = data.y - self.elements['messages'].top - 1;
      if (messageIndex >= 0 && messageIndex < messages.length) {
        const message = messages[messageIndex];
        self._showMessageDetails(message);
        // Ensure the details pane is visible
        self.elements['messageDetails'].show();
        self.screen.render();
      }
    });

    self.elements['peers'] = blessed.list({
      parent: self.screen,
      label: '{bold}[ Peers ]{/bold}',
      tags: true,
      border: {
        type: 'line'
      },
      top: 6,
      left: '80%+1',
      bottom: 4
    });

    self.elements['controls'] = blessed.box({
      parent: this.screen,
      label: '{bold}[ INPUT ]{/bold}',
      tags: true,
      bottom: 1,
      height: 3,
      border: {
        type: 'line'
      }
    });

    self.elements['form'] = blessed.form({
      parent: self.elements['controls'],
      bottom: 0,
      height: 1,
      left: 1
    });

    self.elements['prompt'] = blessed.textbox({
      parent: self.elements['form'],
      name: 'input',
      input: true,
      keys: true,
      inputOnFocus: true,
      value: INPUT_HINT,
      style: {
        fg: 'grey'
      }
    });

    // Set Index for Command History
    this.elements['prompt'].historyIndex = -1;

    // Render the screen.
    self.screen.render();
    self._bindKeys();

    // TODO: clean up workaround (from https://github.com/chjj/blessed/issues/109)
    self.elements['prompt'].oldFocus = self.elements['prompt'].focus;
    self.elements['prompt'].focus = function () {
      let oldListener = self.elements['prompt'].__listener;
      let oldBlur = self.elements['prompt'].__done;

      self.elements['prompt'].removeListener('keypress', self.elements['prompt'].__listener);
      self.elements['prompt'].removeListener('blur', self.elements['prompt'].__done);

      delete self.elements['prompt'].__listener;
      delete self.elements['prompt'].__done;

      self.elements['prompt'].screen.focusPop(self.elements['prompt']);

      self.elements['prompt'].addListener('keypress', oldListener);
      self.elements['prompt'].addListener('blur', oldBlur);

      self.elements['prompt'].oldFocus();
    };

    // focus when clicked
    self.elements['form'].on('click', function () {
      self.elements['prompt'].focus();
    });

    self.elements['form'].on('submit', self._handleFormSubmit.bind(self));
    // this.focusInput();

    this.elements['identityString'].setContent(this.identity.id);
    this.setPane('messages');

    setInterval(function () {
      // self._appendMessage('10 seconds have passed.');
      // self.bitcoin.generateBlock();
    }, 10000);

    // Enable mouse support
    self.screen.program.enableMouse();
  }

  tableDataFor (input = [], exclusions = []) {
    const keys = [];
    const entries = input.map((x) => {
      const map = {};

      for (const [key, value] of Object.entries(x)) {
        if (exclusions.includes(key)) continue;
        if (!keys.includes(key)) keys.push(key);
        map[key] = value.toString();
      }

      return Object.values(map);
    });

    return [ keys ].concat(entries);
  }

  _showMessageDetails (message) {
    // Parse the message content
    const timestamp = message.match(/\[(.*?)\]/)?.[1] || 'Unknown';
    const content = message.replace(/\[.*?\]\s*/, '').trim();

    // Format the details
    const details = [
      '{bold}Timestamp:{/bold} ' + timestamp,
      '{bold}Content:{/bold} ' + content,
      '{bold}Length:{/bold} ' + content.length + ' characters'
    ].join('\n\n');

    // Update the details pane
    this.elements['messageContent'].setContent(details);
    this.screen.render();
  }

  async _handleWalletCommand (params) {
    if (!params[1]) {
      this._appendMessage('Available wallet commands:');
      this._appendMessage('  wallet balance - Show current balance');
      this._appendMessage('  wallet send <address> <amount> - Send funds to address');
      this._appendMessage('  wallet receive - Generate a new receive address');
      this._appendMessage('  wallet unspent - List unspent outputs');
      this._appendMessage('  wallet status - Lock / unlock / timeout');
      this._appendMessage('  wallet unlock <password> - Unlock sealed wallet');
      this._appendMessage('  wallet lock - Re-lock secrets now');
      this._appendMessage('  wallet timeout [minutes] - Idle auto-lock (0 off)');
      return false;
    }

    switch (params[1]) {
      case 'balance':
        return this._handleBalanceRequest(params);
      case 'send':
        return this._handleSendRequest(params);
      case 'receive':
        return this._handleReceiveAddressRequest(params);
      case 'unspent':
        return this._handleUnspentRequest(params);
      case 'status':
        return this._handleIdentityRequest(params);
      case 'unlock':
        return this._handleUnlockRequest(params.slice(1));
      case 'lock':
        return this._handleLockRequest(['lock'].concat(params.slice(2)));
      case 'timeout':
        return this._handleLockRequest(['lock', 'timeout'].concat(params.slice(2)));
      default:
        this._appendError(`Unknown wallet command: ${params[1]}`);
        return false;
    }
  }

  async _checkLocalBitcoindOnline (settings) {
    // Try to connect to a local bitcoind using the provided settings
    const jayson = require('jayson/lib/client');
    return new Promise((resolve) => {
      try {
        const config = {
          host: settings.host || '127.0.0.1',
          port: settings.rpcport || 8332,
          timeout: 3000
        };
        if (settings.username && settings.password) {
          config.headers = {
            Authorization: `Basic ${Buffer.from(settings.username + ':' + settings.password, 'utf8').toString('base64')}`
          };
        }
        const rpc = settings.secure ? jayson.https(config) : jayson.http(config);
        rpc.request('getblockchaininfo', [], (err, response) => {
          if (err || !response || response.error) {
            resolve(false);
          } else {
            resolve(true);
          }
        });
      } catch {
        resolve(false);
      }
    });
  }
}

/**
 * History text for a submitted line. Private-key arguments on `/challenge`
 * and `/respond` are replaced so Up-arrow recall cannot restore them.
 * @param {string} raw
 * @returns {string}
 */
function commandTokens (raw) {
  const text = String(raw || '').trim();
  const body = text.charAt(0) === '/' ? text.substring(1) : text;
  return body.split(/\s+/).filter((part) => part.length > 0);
}

function redactHistoryInput (raw) {
  const text = String(raw || '');
  const slash = text.charAt(0) === '/' ? '/' : '';
  const tokens = commandTokens(text);
  const head = String(tokens[0] || '').replace(/^\//, '').toLowerCase();
  if (head === 'challenge' && tokens.length >= 4) {
    tokens[3] = '***';
    return slash + tokens.join(' ');
  }
  if (head === 'respond' && tokens.length >= 3) {
    tokens[2] = '***';
    return slash + tokens.join(' ');
  }
  return text;
}

CLI.redactHistoryInput = redactHistoryInput;

CLI.loadLocalSettings = loadLocalSettings;
CLI.oxfordJoin = oxfordJoin;

module.exports = CLI;

CLI.contracts = cliContracts;
