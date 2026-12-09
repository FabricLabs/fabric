'use strict';

// Dependencies
const net = require('net');
const children = require('child_process');
const path = require('path');
const fs = require('fs');
const BN = require('bn.js');
const { mkdirp } = require('mkdirp');

// Fabric Types
const Actor = require('../types/actor');
const Key = require('../types/key');
const Service = require('../types/service');
const Machine = require('../types/machine');

// Contracts
const OP_TEST = require('../contracts/test');

// Operator directories stay absolute. The socket is one file name, so a
// setting cannot walk out of the data directory through path.join/resolve.
function absoluteDirectory (value) {
  const text = String(value == null ? '' : value);
  if (!text || text.includes('\0')) throw new Error('Lightning directory is invalid');
  const rooted = path.isAbsolute(text) ? text : `${process.cwd()}${path.sep}${text}`;
  const normalized = path.normalize(rooted);
  if (normalized.length > 1 && normalized.endsWith(path.sep)) return normalized.slice(0, -1);
  return normalized;
}

function socketInside (directory, name) {
  const base = absoluteDirectory(directory);
  const leaf = String(name == null ? '' : name);
  if (!/^[A-Za-z0-9._-]+$/.test(leaf)) throw new Error('Lightning socket name is invalid');
  return `${base}${path.sep}${leaf}`;
}

function redactSensitiveCommandArg (arg) {
  return String(arg).replace(
    /((?:--?rpcpassword|--?rpcuser|--?rpcauth|--bitcoin-rpcpassword|--bitcoin-rpcuser)=).*/i,
    '$1[REDACTED]'
  );
}

function shouldTreatLightningStderrAsError (line) {
  const text = String(line || '').trim().toLowerCase();
  if (!text) return false;
  return (
    text.includes('error') ||
    text.includes('fatal') ||
    text.includes('exception') ||
    text.includes('traceback')
  );
}

function appendLightningStderrChunk (service, chunk) {
  if (!service._lightningdStderrBuf) service._lightningdStderrBuf = '';
  service._lightningdStderrBuf += chunk.toString('utf8');
  const parts = service._lightningdStderrBuf.split(/\r?\n/);
  service._lightningdStderrBuf = parts.pop() || '';
  for (const raw of parts) {
    const line = raw.trim();
    if (!line) continue;
    if (shouldTreatLightningStderrAsError(line)) {
      service.emit('error', `[FABRIC:LIGHTNING] ${line}`);
      continue;
    }
    if (service.settings.debug) service.emit('debug', `[FABRIC:LIGHTNING] ${line}`);
  }
}

function flushLightningStderrBuffer (service) {
  if (!service._lightningdStderrBuf) return;
  const line = service._lightningdStderrBuf.trim();
  service._lightningdStderrBuf = '';
  if (!line) return;
  if (shouldTreatLightningStderrAsError(line)) {
    service.emit('error', `[FABRIC:LIGHTNING] ${line}`);
    return;
  }
  if (service.settings.debug) service.emit('debug', `[FABRIC:LIGHTNING] ${line}`);
}

/**
 * Manage a Lightning node (Core Lightning JSON-RPC over Unix socket).
 *
 * BOLT checklist: `docs/BOLT_COMPATIBILITY.md`. RPC map: `docs/LIGHTNING_COMPAT.md`.
 * @see Lightning.DOCS
 */
class Lightning extends Service {
  /**
   * Default TCP port lightningd listens on when {@link settings.port} is omitted (BOLT / common conventions).
   * @param {string} [network]
   * @returns {number}
   */
  static defaultListenPortForNetwork (network) {
    const n = String(network || 'mainnet').toLowerCase();
    if (n === 'testnet' || n === 'testnet4' || n === 'testnet5') return 19735;
    if (n === 'signet') return 39735;
    return 9735;
  }

  /**
   * Create an instance of the Lightning {@link Service}.
   * @param {Object} [settings] Settings.
   * @returns {Lightning}
   */
  constructor (settings = {}) {
    super(settings);

    // Increase max listeners to accommodate multiple services
    process.setMaxListeners(20);

    this.settings = Object.assign({
      authority: 'http://127.0.0.1:8181',
      datadir: './stores/lightning',
      host: '127.0.0.1',
      hostname: '127.0.0.1',
      port: null,
      socket: 'lightningd.sock',
      mode: 'socket',
      interval: 60000,
      managed: false,
      network: 'regtest',
      bitcoin: {
        rpcport: 18443,
        rpcuser: 'bitcoinrpc',
        rpcpassword: 'password',
        host: '127.0.0.1',
        datadir: './stores/bitcoin-regtest'
      }
    }, settings);

    if (this.settings.port == null || this.settings.port === '') {
      this.settings.port = Lightning.defaultListenPortForNetwork(this.settings.network);
    }

    // Accept both rpcuser/rpcpassword and username/password shapes.
    this.settings.bitcoin.rpcuser = this.settings.bitcoin.rpcuser || this.settings.bitcoin.username;
    this.settings.bitcoin.rpcpassword = this.settings.bitcoin.rpcpassword || this.settings.bitcoin.password;

    this.machine = new Machine(this.settings);
    /** Optional RPC client handle (e.g. REST/grpc); not used by Core Lightning socket `_makeRPCRequest`. */
    this.rpc = null;
    this.rest = null;
    this.status = 'disconnected';
    this.plugin = null;

    this._state = {
      content: {
        actors: {},
        balances: {
          spendable: 0,
          total: 0,
          confirmed: 0,
          unconfirmed: 0
        },
        channels: {},
        blockheight: null,
        node: {
          id: null,
          alias: null,
          color: null
        }
      },
      channels: {},
      invoices: {},
      peers: {},
      nodes: {}
    };

    // Store handler references for cleanup
    this._errorHandlers = {
      uncaughtException: null,
      unhandledRejection: null,
      SIGINT: null,
      SIGTERM: null,
      exit: null
    };

    return this;
  }

  _clnNetworkCliName () {
    const n = String(this.settings.network || 'regtest').toLowerCase();
    if (n === 'mainnet' || n === 'bitcoin' || n === 'main') return 'bitcoin';
    if (n === 'testnet4') return 'testnet4';
    if (n === 'testnet5') return 'testnet5';
    if (n === 'testnet' || n === 'test') return 'testnet';
    if (n === 'signet') return 'signet';
    return 'regtest';
  }

  _bitcoinCliNetworkFlag () {
    const network = String(this.settings.network || 'regtest').toLowerCase();
    switch (network) {
      case 'main':
      case 'bitcoin':
      case 'mainnet': return null;
      case 'test':
      case 'testnet': return '-testnet';
      case 'testnet4': return '-testnet4';
      case 'testnet5': return '-testnet5';
      case 'signet': return '-signet';
      case 'regtest':
      default:
        return '-regtest';
    }
  }

  /**
   * Peer settings for the document exchange `lightning` rail, backed by
   * this node: `lightningInvoice` (seller: an invoice locked to the
   * exchange preimage), `lightningPay` (buyer: pay the invoice in the signed
   * terms) and `lightningInvoiceStatus` (seller: is it paid?). Spread into
   * the Peer: `new Peer({ ...lightning.documentExchangeHooks() })`. No Fabric
   * channel is involved; funds move only on the Lightning Network.
   * @param {Object} [opts]
   * @param {number} [opts.payTimeoutMs=60000]
   * @returns {Object} `{ lightningInvoice, lightningPay, lightningInvoiceStatus }`
   */
  documentExchangeHooks (opts = {}) {
    return Lightning.documentExchangeHooks(this, opts);
  }

  /**
   * {@link Lightning#documentExchangeHooks} for any node with the same
   * methods (`createInvoice`, `pay`, optional `callRpc`).
   * @param {Object} node
   * @param {Object} [opts]
   * @param {number} [opts.payTimeoutMs=60000]
   * @returns {Object} `{ lightningInvoice, lightningPay, lightningInvoiceStatus }`
   */
  static documentExchangeHooks (node, opts = {}) {
    if (!node || typeof node.createInvoice !== 'function' || typeof node.pay !== 'function') {
      throw new Error('documentExchangeHooks needs a node with createInvoice and pay');
    }
    const payTimeoutMs = Number(opts.payTimeoutMs) > 0 ? Number(opts.payTimeoutMs) : 60000;
    return {
      async lightningInvoice (request) {
        const out = await node.createInvoice(request.amountMsat, request.label, request.description, {
          preimage: request.preimageHex,
          expiry: request.expirySeconds
        });
        if (!out || String(out.paymentHash || '').toLowerCase() !== request.paymentHashHex) {
          throw new Error('the node issued an invoice for another payment hash');
        }
        return { bolt11: out.bolt11 };
      },
      async lightningPay (request) {
        return node.pay(request.invoice, payTimeoutMs);
      },
      async lightningInvoiceStatus (request) {
        if (typeof node.callRpc !== 'function') return { paid: false };
        const out = await node.callRpc('listinvoices', { payment_hash: request.paymentHashHex });
        const row = out && Array.isArray(out.invoices) ? out.invoices[0] : null;
        if (!row || row.status !== 'paid') return { paid: false };
        const received = Number(row.amount_received_msat != null ? row.amount_received_msat : row.amount_msat);
        return { paid: received >= request.amountMsat };
      }
    };
  }

  static plugin (state) {
    const lightning = new Lightning(state);
    const plugin = new LightningPlugin(state);
    plugin.addMethod('test', OP_TEST.bind(lightning));
    // plugin.addMethod('init');
    return plugin;
  }

  get balances () {
    return this.state.balances;
  }

  commit () {
    const channels = (this.state && this.state.channels) || {};
    const commit = new Actor({
      type: 'Commit',
      state: { channels }
    });

    this.emit('commit', {
      id: commit.id,
      object: commit.toObject()
    });

    return commit;
  }

  restErrorHandler (error) {
    this.emit('error', `Got REST error: ${error}`);
  }

  // format: id@ip:port (CLN accepts this as single param)
  async connectTo (remote) {
    const [id, address] = remote.split('@');
    if (!id || !address) throw new Error(`Invalid remote format: ${remote}. Expected format: id@ip:port`);
    const result = await this._makeRPCRequest('connect', [remote]);
    if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Connected to remote node ${id} at ${address}`);
    this._state.peers[id] = {
      id: id,
      address: address,
      direction: result.direction,
      features: result.features,
      connected: true
    };
    return this;
  }

  /**
   * Creates a new Lightning channel.
   * @param {String} peer Public key of the peer to create a channel with.
   * @param {String} amount Amount in satoshis to fund the channel.
   * @param {Number|null} [pushMsat=null] Optional push amount in millisatoshis.
   * @param {Object} [options={}] Optional overrides (e.g. minconf for regtest).
   */
  async createChannel (peer, amount, pushMsat = null, options = {}) {
    const pushVal = pushMsat != null && Number.isFinite(Number(pushMsat)) ? Number(pushMsat) : null;
    const network = String(this.settings.network || 'bitcoin').toLowerCase();
    const useMinconfZero = network === 'regtest' || network === 'signet' || network === 'testnet';
    const params = {
      id: peer,
      amount: String(amount),
      ...(pushVal != null ? { push_msat: pushVal } : {}),
      ...(useMinconfZero ? { minconf: 0 } : {}),
      ...(options.minconf !== undefined ? { minconf: Number(options.minconf) } : {}),
      ...(Array.isArray(options.utxos) && options.utxos.length > 0 ? { utxos: options.utxos } : {}),
      ...(options.feerate !== undefined ? { feerate: options.feerate } : useMinconfZero ? { feerate: '253perkw' } : {})
    };
    const result = await this._makeRPCRequest('fundchannel', params);
    if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Created channel with peer ${peer} for amount ${amount}`);
    return result;
  }

  /**
   * Create a new Lightning invoice.
   * @param {String} amount Amount in millisatoshi (msat).
   * @param {String} [label]
   * @param {String} [description]
   * @param {Object} [options]
   * @param {String} [options.preimage] 32-byte hex preimage to lock the invoice to (swaps: the HTLC hash must match)
   * @param {Number} [options.expiry] seconds until the invoice expires
   */
  async createInvoice (amount, label = 'Generic Invoice', description = 'Generic description.', options = {}) {
    const opts = options || {};
    // JSON-RPC keyword params are the object itself; wrapped in an array it would be read as `amount_msat`.
    const params = (opts.preimage != null || opts.expiry != null)
      ? Object.assign(
          { amount_msat: amount, label, description },
          opts.preimage != null ? { preimage: String(opts.preimage) } : {},
          opts.expiry != null ? { expiry: Number(opts.expiry) } : {}
        )
      : [amount, label, description];
    const result = await this._makeRPCRequest('invoice', params);
    return {
      bolt11: result.bolt11,
      paymentHash: result.payment_hash,
      expiresAt: result.expires_at
    };
  }

  /**
   * Invoke any Core Lightning JSON-RPC method over the lightningd socket (escape hatch for methods without a typed wrapper).
   * Named `callRpc` so it does not shadow the `rpc` instance property.
   * @param {String} method RPC method name (e.g. `listpeers`).
   * @param {Array} [params=[]] Positional/object params as accepted by lightningd for that method.
   * @param {Number} [timeoutMs=30000] Optional timeout.
   * @returns {Promise<*>} RPC result.
   */
  async callRpc (method, params = [], timeoutMs = 30000) {
    return this._makeRPCRequest(method, params, timeoutMs);
  }

  /**
   * Decode a BOLT11 invoice or BOLT12 offer string (Core Lightning `decode`).
   * @param {String} boltString `lnbc...`, `lno1...`, etc.
   * @returns {Promise<Object>} Decoded fields.
   */
  async decodeLightning (boltString) {
    return this._makeRPCRequest('decode', [boltString]);
  }

  /**
   * Decode a BOLT11 invoice for payment fields (Core Lightning `decodepay`).
   * @param {String} bolt11
   * @returns {Promise<Object>} Decoded pay details.
   */
  async decodePay (bolt11) {
    return this._makeRPCRequest('decodepay', [bolt11]);
  }

  /**
   * Create a BOLT12 offer (requires `experimental-offers` / modern CLN). Pass-through to `offer`.
   * @param {Object} params Keyword args, e.g. `{ amount_msat, description, label, issuer, ... }`.
   * @returns {Promise<Object>} Offer result (includes `bolt12` / offer id per CLN version).
   */
  async createOffer (params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('createOffer requires a params object (e.g. { amount_msat, description })');
    }
    return this._makeRPCRequest('offer', [params]);
  }

  /**
   * Request a BOLT11 invoice from a BOLT12 offer (Core Lightning `fetchinvoice`).
   *
   * Call either:
   * - `fetchInvoice('lno1…')` or `fetchInvoice('lno1…', { amount_msat, quantity, payer_note, timeout, … })`
   * - **Recurrence** (when the offer is recurring): `recurrence_counter` (start at 0), `recurrence_start`, `recurrence_label` (stable label linking the series; required when counter is set). See Core Lightning **`fetchinvoice`** and [BOLT #12](https://github.com/lightning/bolts/blob/master/12-offer-encoding.md).
   * - `fetchInvoice({ offer: 'lno1…', amount_msat, … })` — single keyword object as accepted by CLN.
   *
   * @param {String|Object} offerOrParams Bolt12 offer string (`lno1…`), or one params object with an `offer` field.
   * @param {Object} [invoiceParams] When the first arg is a string, optional extra fields merged into the RPC (second positional group).
   * @returns {Promise<Object>} Invoice response (includes `invoice` bolt11 when successful).
   */
  async fetchInvoice (offerOrParams, invoiceParams = null) {
    if (offerOrParams != null && typeof offerOrParams === 'object' && !Array.isArray(offerOrParams) && typeof offerOrParams.offer === 'string') {
      if (invoiceParams != null && typeof invoiceParams === 'object' && !Array.isArray(invoiceParams)) {
        return this._makeRPCRequest('fetchinvoice', [Object.assign({}, offerOrParams, invoiceParams)]);
      }
      return this._makeRPCRequest('fetchinvoice', [offerOrParams]);
    }
    if (typeof offerOrParams !== 'string') {
      throw new Error('fetchInvoice requires offer string or params object with `offer`');
    }
    if (invoiceParams != null && typeof invoiceParams === 'object' && !Array.isArray(invoiceParams)) {
      return this._makeRPCRequest('fetchinvoice', [offerOrParams, invoiceParams]);
    }
    return this._makeRPCRequest('fetchinvoice', [offerOrParams]);
  }

  /**
   * Pay a BOLT11 invoice or BOLT12-fetched bolt11 string (Core Lightning `pay`).
   * @param {String|Object} invoiceOrParams Bolt11 string, or keyword object (e.g. `{ bolt11 }`, `{ bolt12 }` per CLN).
   * @param {Number} [timeoutMs=30000]
   * @returns {Promise<Object>} Payment result; `paymentPreimage` mirrors CLN `payment_preimage`.
   */
  async pay (invoiceOrParams, timeoutMs = 30000) {
    const result = await this._makeRPCRequest('pay', [invoiceOrParams], timeoutMs);
    if (result && typeof result === 'object' && result.payment_preimage != null && result.paymentPreimage == null) {
      return Object.assign({}, result, { paymentPreimage: result.payment_preimage });
    }
    return result;
  }

  /**
   * List offers created on this node (Core Lightning `listoffers`).
   * @param {String|Object|null} [filter] `offer_id` string, or `{ offer_id?, active_only? }`, or null for all.
   * @returns {Promise<Object>}
   */
  async listOffers (filter = null) {
    if (filter == null) return this._makeRPCRequest('listoffers', []);
    if (typeof filter === 'string') return this._makeRPCRequest('listoffers', [filter]);
    if (typeof filter === 'object' && !Array.isArray(filter)) {
      return this._makeRPCRequest('listoffers', [filter]);
    }
    throw new Error('listOffers expects offer_id string, filter object, or null');
  }

  /**
   * Disable a local offer by id (Core Lightning `disableoffer`).
   * @param {String} offerId
   * @returns {Promise<Object>}
   */
  async disableOffer (offerId) {
    return this._makeRPCRequest('disableoffer', [offerId]);
  }

  /**
   * Create a BOLT12 `invoice_request` (you request that someone else pay you via their offer flow). Returns `bolt12` (`lnr1…`). (Core Lightning `invoicerequest`, v22.11+.)
   * @param {Object} params `{ amount, description, issuer?, label?, absolute_expiry?, single_use? }` — see CLN docs for amount formats.
   * @returns {Promise<Object>}
   */
  async createInvoiceRequest (params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('createInvoiceRequest requires a params object (e.g. { amount, description })');
    }
    return this._makeRPCRequest('invoicerequest', [params]);
  }

  /**
   * List `invoice_request` records (Core Lightning `listinvoicerequests`).
   * @param {String|Object|null} [filter] `invreq_id` string, or `{ invreq_id?, active_only? }`, or null for all.
   * @returns {Promise<Object>}
   */
  async listInvoiceRequests (filter = null) {
    if (filter == null) return this._makeRPCRequest('listinvoicerequests', []);
    if (typeof filter === 'string') return this._makeRPCRequest('listinvoicerequests', [filter]);
    if (typeof filter === 'object' && !Array.isArray(filter)) {
      return this._makeRPCRequest('listinvoicerequests', [filter]);
    }
    throw new Error('listInvoiceRequests expects invreq_id string, filter object, or null');
  }

  /**
   * Disable an `invoice_request` so no further invoices are accepted (Core Lightning `disableinvoicerequest`).
   * @param {String} invreqId
   * @returns {Promise<Object>}
   */
  async disableInvoiceRequest (invreqId) {
    return this._makeRPCRequest('disableinvoicerequest', [invreqId]);
  }

  /**
   * Create and send a BOLT12 invoice to the issuer of an `invoice_request` (Core Lightning `sendinvoice`).
   * @param {Object} params `{ invreq, label, amount_msat?, timeout?, quantity? }` — `invreq` is the `lnr1…` string.
   * @returns {Promise<Object>}
   */
  async sendInvoice (params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('sendInvoice requires a params object (e.g. { invreq, label })');
    }
    return this._makeRPCRequest('sendinvoice', [params]);
  }

  /**
   * Route probe (Core Lightning `getroute`).
   * CLN order: `id`, `amount_msat`, `riskfactor`, `cltv`, `fromid`, `fuzzpercent`, `exclude`, `maxhops`
   * — the fourth **positional** is `cltv`, not `maxhops`. To set `maxhops` (or other tail fields) use the
   * `routeOptions` object so intermediate slots are sent as `null` where needed.
   * @param {String} destinationId Destination node id (pubkey).
   * @param {Number|String} amountMsat
   * @param {Number} [riskfactor=10]
   * @param {Number|Object|null} [cltvOrRouteOptions] Omitted: three-arg RPC. If a number: fourth positional (`cltv`).
   *   If an object: tail fields `cltv`, `fromid`, `fuzzpercent`, `exclude`, `maxhops` (each optional).
   * @returns {Promise<Object>}
   */
  async getRoute (destinationId, amountMsat, riskfactor = 10, cltvOrRouteOptions = null) {
    if (cltvOrRouteOptions != null && typeof cltvOrRouteOptions === 'object' && !Array.isArray(cltvOrRouteOptions)) {
      const o = cltvOrRouteOptions;
      return this._makeRPCRequest('getroute', [
        destinationId,
        amountMsat,
        riskfactor,
        o.cltv != null ? o.cltv : null,
        o.fromid != null ? o.fromid : null,
        o.fuzzpercent != null ? o.fuzzpercent : null,
        o.exclude != null ? o.exclude : null,
        o.maxhops != null ? o.maxhops : null
      ]);
    }
    const args = [destinationId, amountMsat, riskfactor];
    if (cltvOrRouteOptions != null) {
      args.push(cltvOrRouteOptions);
    }
    return this._makeRPCRequest('getroute', args);
  }

  /**
   * Computes the total liquidity of the Lightning node.
   * @returns {Object} Liquidity in BTC.
   */
  async computeLiquidity () {
    await this._syncChannels();
    const funds = await this._makeRPCRequest('listfunds', []);

    // Calculate outbound (our_amount_msat) and inbound (amount_msat - our_amount_msat)
    const outbound = funds.channels.reduce((acc, c) => {
      return acc.add(new BN(c.our_amount_msat));
    }, new BN(0));

    const inbound = funds.channels.reduce((acc, c) => {
      const total = new BN(c.amount_msat);
      const our = new BN(c.our_amount_msat);
      return acc.add(total.sub(our));
    }, new BN(0));

    // Convert msat to BTC (1 BTC = 100,000,000,000 msat)
    const SATS_PER_BTC = new BN('100000000');
    const MSATS_PER_BTC = SATS_PER_BTC.mul(new BN('1000'));

    // Convert msat to BTC with 16 decimal places
    // First multiply by 10^16 to preserve decimal places, then divide by MSATS_PER_BTC
    const DECIMAL_PLACES = new BN('10000000000000000'); // 10^16
    const outboundBTC = outbound.mul(DECIMAL_PLACES).div(MSATS_PER_BTC);
    const inboundBTC = inbound.mul(DECIMAL_PLACES).div(MSATS_PER_BTC);

    // Convert to string with proper decimal formatting
    const formatBTC = (value) => {
      const str = value.toString().padStart(17, '0'); // Ensure we have at least 16 decimal places
      const whole = str.slice(0, -16);
      const decimal = str.slice(-16);
      return `${whole}.${decimal}`;
    };

    return {
      outbound: formatBTC(outboundBTC),
      inbound: formatBTC(inboundBTC),
    };
  }

  async _waitForLightningD (maxAttempts = 10, initialDelay = 1000) {
    if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Waiting for lightningd to be ready...');
    let attempts = 0;
    let delay = initialDelay;

    while (attempts < maxAttempts) {
      try {
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Attempt ${attempts + 1}/${maxAttempts} to connect to lightningd...`);

        // Check if the RPC socket exists
        const socketPath = socketInside(this.settings.datadir, this.settings.socket);
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Checking for socket at: ${socketPath}`);

        if (!fs.existsSync(socketPath)) {
          throw new Error(`RPC socket not found at ${socketPath}`);
        }

        // Brief pause for lightningd to finish initializing after socket appears
        await new Promise(resolve => setTimeout(resolve, 500));

        // Check multiple RPC endpoints to ensure full readiness
        const checks = [
          this._makeRPCRequest('getinfo')
        ];

        // Wait for all checks to complete
        await Promise.all(checks);

        if (this.settings.debug) {
          this.emit('debug', '[FABRIC:LIGHTNING] Successfully connected to lightningd');
        }

        return true;
      } catch (error) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Connection attempt ${attempts + 1} failed: ${error.message}`);
        attempts++;

        // If we've exceeded max attempts, throw error
        if (attempts >= maxAttempts) {
          throw new Error(`Failed to connect to lightningd after ${maxAttempts} attempts: ${error.message}`);
        }

        // Wait before next attempt with exponential backoff
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Waiting ${delay}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 1.5, 10000); // Exponential backoff with max 10s delay
        continue; // Continue to next attempt
      }
    }

    // Should never reach here due to maxAttempts check in catch block
    throw new Error('Failed to connect to lightningd: Max attempts exceeded');
  }

  async createLocalNode () {
    if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Creating local Lightning node...');
    const datadir = absoluteDirectory(this.settings.datadir);
    const bitcoinDatadir = absoluteDirectory(this.settings.bitcoin.datadir);
    const socketPath = socketInside(datadir, this.settings.socket);

    // Ensure storage directory exists
    await mkdirp(datadir);

    // Configure Lightning node parameters
    const params = [
      `--addr=${this.settings.hostname}:${this.settings.port}`,
      `--network=${this._clnNetworkCliName()}`,
      `--lightning-dir=${datadir}`,
      `--rpc-file=${socketPath}`,
      `--bitcoin-datadir=${bitcoinDatadir}`,
      `--bitcoin-rpcuser=${this.settings.bitcoin.rpcuser}`,
      `--bitcoin-rpcpassword=${this.settings.bitcoin.rpcpassword}`,
      `--bitcoin-rpcconnect=${this.settings.bitcoin.host}`,
      `--bitcoin-rpcport=${this.settings.bitcoin.rpcport}`,
      '--log-level=debug',
      // Regtest fee estimates are unreliable; force 253 perkw (min) for all feerate types
      '--force-feerates=253'
    ];

    // Add plugin configurations if specified and supported
    // Note: Only add plugin configurations for known supported plugins
    // to avoid invalid command-line arguments on systems without certain plugins
    if (this.settings.plugins) {
      const supportedPlugins = ['experimental-offers', 'experimental-features'];
      Object.entries(this.settings.plugins).forEach(([plugin, config]) => {
        if (supportedPlugins.includes(plugin)) {
          Object.entries(config).forEach(([key, value]) => {
            params.push(`--${plugin}-${key}=${value}`);
          });
        } else {
          if (this.settings.debug) {
            if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Skipping unsupported plugin configuration: ${plugin}`);
          }
        }
      });
    }

    // Disable specific plugins if requested
    if (this.settings.disablePlugins && Array.isArray(this.settings.disablePlugins)) {
      this.settings.disablePlugins.forEach(plugin => {
        params.push(`--disable-plugin=${plugin}`);
        if (this.settings.debug) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Disabling plugin: ${plugin}`);
        }
      });
    }

    if (this.settings.debug) {
      const safeParams = params.map(redactSensitiveCommandArg);
      this.emit('debug', `[FABRIC:LIGHTNING] LightningD parameters: ${safeParams.join(' ')}`);
    }

    // Start lightningd
    if (this.settings.managed) {
      this._child = children.spawn('lightningd', params);

      this._child.stdout.on('data', (data) => {
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] ${data.toString('utf8').trim()}`);
      });

      this._lightningdStderrBuf = '';
      this._child.stderr.on('data', (data) => {
        appendLightningStderrChunk(this, data);
      });
      this._child.stderr.on('end', () => {
        flushLightningStderrBuffer(this);
      });
      this._child.stderr.on('close', () => {
        flushLightningStderrBuffer(this);
      });

      this._child.on('close', (code) => {
        flushLightningStderrBuffer(this);
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Lightning node exited with code ${code}`);
        this.emit('log', `[FABRIC:LIGHTNING] Lightning node exited with code ${code}`);
      });

      // Add cleanup handler
      const cleanup = async () => {
        const child = this._child;
        if (!child) return;

        try {
          if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Cleaning up Lightning node...');

          if (child.exitCode === null && !child.killed) {
            child.kill('SIGTERM');
          }

          await Promise.race([
            new Promise((resolve) => child.once('close', () => resolve())),
            new Promise((resolve) => setTimeout(resolve, 5000))
          ]);

          // Force terminate if graceful shutdown did not complete in time.
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore if process already exited between checks.
            }

            await Promise.race([
              new Promise((resolve) => child.once('close', () => resolve())),
              new Promise((resolve) => setTimeout(resolve, 3000))
            ]);
          }
        } catch (e) {
          this.emit('error', `[FABRIC:LIGHTNING] Error during cleanup: ${e.message || e}`);
        } finally {
          if (this._child === child) this._child = null;
        }
      };

      // Store and attach handlers with proper error attribution
      this._errorHandlers.SIGINT = cleanup;
      this._errorHandlers.SIGTERM = cleanup;
      this._errorHandlers.exit = cleanup;
      this._errorHandlers.uncaughtException = async (err) => {
        // Only handle errors from this service's child process
        if (err.source === 'lightning' || (this._child && err.pid === this._child.pid)) {
          this.emit('error', `[FABRIC:LIGHTNING] Uncaught exception from Lightning service: ${err.message || err}`);
          // await cleanup();
          // this.emit('error', err);
        }
      };
      this._errorHandlers.unhandledRejection = async (reason, _promise) => {
        // Only handle rejections from this service's operations
        if (reason.source === 'lightning' || (this._child && reason.pid === this._child.pid)) {
          this.emit('error', '[FABRIC:LIGHTNING] Unhandled rejection from Lightning service');
          // await cleanup();
          // this.emit('error', reason);
        }
      };

      // Attach the handlers
      process.on('SIGINT', this._errorHandlers.SIGINT);
      process.on('SIGTERM', this._errorHandlers.SIGTERM);
      process.on('exit', this._errorHandlers.exit);
      process.on('uncaughtException', this._errorHandlers.uncaughtException);
      process.on('unhandledRejection', this._errorHandlers.unhandledRejection);

      // Wait for lightningd to be ready
      await this._waitForLightningD();

      return this._child;
    } else {
      return null;
    }
  }

  async newDepositAddress () {
    const address = await this._makeRPCRequest('newaddr', ['p2tr']);
    return address.p2tr || address.bech32;
  }

  async start () {
    this.status = 'starting';

    // When managed, verify bitcoind is reachable before spawning lightningd.
    // When unmanaged (external socket), skip—the external lightningd has its own bitcoind.
    if (this.settings.managed && this.settings.bitcoin) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Waiting for Lightning to be ready...');
      try {
        const bitcoinCliArgs = [
          `-datadir=${this.settings.bitcoin.datadir}`,
          '-rpcclienttimeout=60',
          `-rpcconnect=${this.settings.bitcoin.host}`,
          `-rpcport=${this.settings.bitcoin.rpcport}`,
          `-rpcuser=${this.settings.bitcoin.rpcuser}`,
          '-stdinrpcpass',
          'getblockchaininfo'
        ];
        const networkFlag = this._bitcoinCliNetworkFlag();
        if (networkFlag) bitcoinCliArgs.unshift(networkFlag);
        const bitcoinCli = children.spawn('bitcoin-cli', bitcoinCliArgs);

      bitcoinCli.stdin.write(this.settings.bitcoin.rpcpassword + '\n');
      bitcoinCli.stdin.end();

      await new Promise((resolve, reject) => {
        let _output = '';
        bitcoinCli.stdout.on('data', (data) => {
          _output += data.toString();
        });
        bitcoinCli.stderr.on('data', (data) => {
          const line = data.toString();
          // Route Lightning CLI errors into the service error channel so the TUI can render them safely.
          this.emit('error', `[FABRIC:LIGHTNING] Lightning CLI error: ${line.trim()}`);
        });
        bitcoinCli.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Lightning CLI exited with code ${code}`));
          }
        });
      });

        if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Lightning is ready');
      } catch {
        const networkFlag = this._bitcoinCliNetworkFlag();
        const networkHint = networkFlag ? `${networkFlag} ` : '';
        throw new Error(`Could not connect to bitcoind using bitcoin-cli. Is lightningd running?\n\nMake sure you have bitcoind running and that bitcoin-cli is able to connect to bitcoind.\n\nYou can verify that your Bitcoin Core installation is ready for use by running:\n\n    $ bitcoin-cli ${networkHint}-datadir=${this.settings.bitcoin.datadir} -rpcclienttimeout=60 -rpcconnect=${this.settings.bitcoin.host} -rpcport=${this.settings.bitcoin.rpcport} -rpcuser=${this.settings.bitcoin.rpcuser} -stdinrpcpass echo 'hello world'`);
      }
    }

    await this.machine.start();

    if (this.settings.managed) {
      await this.createLocalNode();
    }

    await this.sync();

    this._heart = setInterval(this._heartbeat.bind(this), this.settings.interval);
    this.status = 'started';

    this.emit('ready', this.export());

    return this;
  }

  async listFunds () {
    try {
      const result = await this._makeRPCRequest('listfunds');
      return result;
    } catch (exception) {
      this.emit('error', `Could not list funds: ${exception}`);
      return null;
    }
  }

  async _heartbeat () {
    await this.sync();
    return this;
  }

  async _generateSmallestInvoice () {
    return await this._generateInvoice(1);
  }

  async _generateInvoice (amount, expiry = 120, description = 'nothing relevant') {
    let result = null;

    if (this.settings.mode === 'rest') {
      const key = new Key();
      const actor = new Actor({
        id: key.id,
        type: 'LightningInvoice',
        data: { amount, expiry }
      });

      const invoice = await this.rest._POST('/invoice/genInvoice', {
        label: actor.id,
        amount: amount,
        expiry: expiry,
        description: description
      });

      result = Object.assign({}, actor.state, {
        encoded: invoice.bolt11,
        expiry: invoice.expires_at,
        data: invoice
      });

      this._state.invoices[key.id] = result;
      await this.commit();
    }

    return result;
  }

  async _makeGRPCRequest (method, params = []) {
    return new Promise((resolve, reject) => {
      try {
        this.grpc.on('data', (data) => {
          try {
            const response = JSON.parse(data.toString('utf8'));
            if (response.result) {
              return resolve(response.result);
            } else if (response.error) {
              return reject(response.error);
            }
          } catch (exception) {
            this.emit('error', `Could not make RPC request: ${exception}\n${data.toString('utf8')}`);
          }
        });

        this.grpc.write(JSON.stringify({
          method: method,
          params: params,
          id: 0
        }), null, '  ');
      } catch (exception) {
        reject(exception);
      }
    });
  }

  /**
   * Make an RPC request through the Lightning UNIX socket.
   * @param {String} method Name of method to call.
   * @param {Array} [params] Array of parameters.
   * @param {Number} [timeoutMs] Optional timeout in ms; default 30000. Prevents hanging when lightningd is busy.
   * @returns {Object|String} Respond from the Lightning node.
   */
  async _makeRPCRequest (method, params = [], timeoutMs = 30000) {
    if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Making RPC request to method ${method}`);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (timeoutId) clearTimeout(timeoutId);
        try { client.destroy(); } catch {}
        fn(arg);
      };

      const socketPath = socketInside(this.settings.datadir, this.settings.socket);
      let client;
      const timeoutId = timeoutMs > 0 ? setTimeout(() => {
        finish(reject, new Error(`Lightning RPC timeout after ${timeoutMs}ms (${method})`));
      }, timeoutMs) : null;

      try {
        let buffer = '';
        client = net.createConnection({ path: socketPath });
        client.on('error', (err) => finish(reject, err));
        client.on('data', (data) => {
          buffer += data.toString('utf8');
          try {
            const response = JSON.parse(buffer);
            if (response.result !== undefined) return finish(resolve, response.result);
            if (response.error) return finish(reject, Object.assign(new Error(response.error.message || 'RPC error'), response.error));
          } catch {
            if (buffer.length > 2 * 1024 * 1024) finish(reject, new Error('Lightning RPC response too large'));
          }
        });

        // Format request according to JSON-RPC 2.0 spec
        const request = {
          jsonrpc: '2.0',
          id: 1,
          method: method,
          params: params
        };

        client.write(JSON.stringify(request) + '\n');
      } catch (exception) {
        finish(reject, exception);
      }
    });
  }

  async _syncChannels () {
    const channels = await this._makeRPCRequest('listchannels');
    if (!channels || !channels.channels) {
      this.emit('error', 'No channels found or error fetching channels');
      return this;
    }

    const synced = channels.channels.reduce((acc, channel) => {
      const actor = new Actor(channel);
      acc[actor.id] = actor.state;
      return acc;
    }, {});
    this._state.channels = synced;
    if (this._state.content) this._state.content.channels = synced;

    return this;
  }

  async _syncInfo () {
    try {
      const result = await this._makeRPCRequest('getinfo');
      this._state.content.node.id = result.id;
      this._state.content.node.alias = result.alias;
      this._state.content.node.color = result.color;
      this._state.content.blockheight = result.blockheight;
      this.commit();
    } catch (exception) {
      this.emit('error', `Could not sync node info: ${exception}`);
    }

    return this;
  }

  async _sync () {
    await this._syncChannels();
    await this._syncInfo();
    this.emit('sync', this.state);
    return this;
  }

  async sync () {
    return this._sync();
  }

  async stop () {
    this.status = 'stopping';
    if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Starting Lightning service shutdown...');

    // Remove custom error handlers
    if (this._errorHandlers) {
      Object.entries(this._errorHandlers).forEach(([event, handler]) => {
        if (handler) {
          process.removeListener(event, handler);
          this._errorHandlers[event] = null;
        }
      });
    }

    // Remove all other event listeners
    this.removeAllListeners();

    // Clear heartbeat interval
    if (this._heart) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Clearing heartbeat interval...');
      clearInterval(this._heart);
      this._heart = null;
    }

    // Stop the machine
    if (this.machine) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Stopping machine...');
      await this.machine.stop();
    }

    // Stop lightningd if it was started
    if (this.settings.managed && this._child) {
      if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Stopping lightningd...');

      try {
        // Try graceful shutdown first with a timeout
        if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Attempting graceful shutdown...');
        const gracefulShutdown = this._makeRPCRequest('stop');
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Graceful shutdown timeout')), 5000)
        );

        await Promise.race([gracefulShutdown, timeout]);
        if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Graceful shutdown successful');

        // Wait a bit for graceful shutdown
        if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Waiting for graceful shutdown to complete...');
        await new Promise(resolve => setTimeout(resolve, 2000));

        // Only force kill if process is still running
        if (this._child && !this._child.killed) {
          const exitCode = this._child.exitCode;
          if (exitCode === null) {
            if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Force killing lightningd...');
            this._child.kill('SIGKILL');
          } else {
            if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] lightningd already exited with code ${exitCode}`);
          }
        }

        if (this._child) {
          await Promise.race([
            new Promise((resolve) => this._child.once('close', () => resolve())),
            new Promise((resolve) => setTimeout(resolve, 5000))
          ]);
        }
      } catch (error) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Error during graceful shutdown: ${error.message}`);
        // Force kill if graceful shutdown fails and process is still running
        if (this._child && !this._child.killed) {
          const exitCode = this._child.exitCode;
          if (exitCode === null) {
            if (this.settings.debug) this.emit('debug', '[FABRIC:LIGHTNING] Force killing lightningd after failed graceful shutdown...');
            this._child.kill('SIGKILL');
          } else {
            if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] lightningd already exited with code ${exitCode}`);
          }
        }

        if (this._child) {
          await Promise.race([
            new Promise((resolve) => this._child.once('close', () => resolve())),
            new Promise((resolve) => setTimeout(resolve, 5000))
          ]);
        }
      }

      // Clean up socket file
      const socketPath = socketInside(this.settings.datadir, this.settings.socket);
      try {
        if (fs.existsSync(socketPath)) {
          if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Cleaning up socket file: ${socketPath}`);
          fs.unlinkSync(socketPath);
        }
      } catch (error) {
        if (this.settings.debug) this.emit('debug', `[FABRIC:LIGHTNING] Error cleaning up socket file: ${error.message}`);
      }
    }

    this.status = 'stopped';
    return this;
  }
}

/**
 * Core Lightning JSON-RPC method names invoked by this service (see docs/LIGHTNING_COMPAT.md).
 * @type {ReadonlyArray<string>}
 */
Lightning.CLN_RPC_METHODS = Object.freeze([
  'connect',
  'decode',
  'decodepay',
  'disableinvoicerequest',
  'disableoffer',
  'fetchinvoice',
  'fundchannel',
  'getinfo',
  'getroute',
  'invoice',
  'invoicerequest',
  'listchannels',
  'listfunds',
  'listinvoicerequests',
  'listoffers',
  'newaddr',
  'offer',
  'pay',
  'sendinvoice',
  'stop'
]);

/**
 * Paths to canonical Markdown docs (relative to the `@fabric/core` package root).
 * `fabricLightningMarkets` and `fabricLightningOffers` point at the same file (Fabric **markets** vs Lightning BOLT12 **offers**).
 * @type {Readonly<{ boltCompatibility: string, fabricLightningOffers: string, fabricLightningMarkets: string, fabricPaymentBech32: string, lightningCompat: string }>}
 */
Lightning.DOCS = Object.freeze({
  boltCompatibility: 'docs/BOLT_COMPATIBILITY.md',
  fabricLightningOffers: 'docs/FABRIC_LIGHTNING_OFFERS.md',
  fabricLightningMarkets: 'docs/FABRIC_LIGHTNING_OFFERS.md',
  fabricPaymentBech32: 'docs/FABRIC_PAYMENT_BECH32.md',
  lightningCompat: 'docs/LIGHTNING_COMPAT.md'
});

Lightning.redactSensitiveCommandArg = redactSensitiveCommandArg;

/** BOLT12 offer encoding uses HRP `lno` → strings begin with `lno1` (bech32m). */
const BOLT12_OFFER_PREFIX = 'lno1';

/** Invoice request (`invoice_request` in spec) — Core Lightning exposes `lnr1…` strings. */
const BOLT12_INVOICE_REQUEST_PREFIX = 'lnr1';

/**
 * Common BOLT11 invoice HRPs (first segment before `1`). Not exhaustive; unknown `ln…1` may still be BOLT11.
 * @type {ReadonlyArray<string>}
 */
const BOLT11_INVOICE_HRPS = Object.freeze([
  'lnbc', 'lntb', 'lnbcrt', 'lntbs', 'lnbs', 'lntbsc', 'lnsb', 'lnbsc', 'lntb4', 'lnbc4'
]);

/**
 * @typedef {'bolt12_offer'|'bolt12_invoice_request'|'bolt11_invoice'|'unknown'} Bolt12Class
 */

function normalizeBolt12ScanString (s) {
  let t = String(s ?? '').trim();
  if (!t) return '';
  t = t.replace(/\+\s*/g, '');
  return t;
}

/**
 * @param {string|null|undefined} s
 * @returns {boolean}
 */
function isBolt12OfferString (s) {
  const low = normalizeBolt12ScanString(s).toLowerCase();
  return low.startsWith(BOLT12_OFFER_PREFIX);
}

/**
 * @param {string|null|undefined} s
 * @returns {boolean}
 */
function isBolt12InvoiceRequestString (s) {
  const low = normalizeBolt12ScanString(s).toLowerCase();
  return low.startsWith(BOLT12_INVOICE_REQUEST_PREFIX);
}

/**
 * @param {string|null|undefined} s
 * @returns {boolean}
 */
function isLikelyBolt11InvoiceString (s) {
  const t = String(s || '').trim().toLowerCase();
  if (!t.includes('1')) return false;
  return BOLT11_INVOICE_HRPS.some((hrp) => t.startsWith(`${hrp}1`));
}

/**
 * Classify a Lightning-encoded string for routing to `fetchInvoice`, `sendInvoice`, `pay`, etc.
 * @param {string|null|undefined} s
 * @returns {Bolt12Class|'empty'}
 */
function classifyLightningEncodedString (s) {
  const t = normalizeBolt12ScanString(s);
  if (!t) return 'empty';
  const low = t.toLowerCase();
  if (low.startsWith(BOLT12_OFFER_PREFIX)) return 'bolt12_offer';
  if (low.startsWith(BOLT12_INVOICE_REQUEST_PREFIX)) return 'bolt12_invoice_request';
  if (isLikelyBolt11InvoiceString(low)) return 'bolt11_invoice';
  return 'unknown';
}

/**
 * How Fabric **markets** and related layers relate to Lightning (see `docs/FABRIC_LIGHTNING_OFFERS.md`).
 * @readonly
 * @enum {string}
 */
const FabricLightningOfferRole = Object.freeze({
  /** Fabric `Peer` `P2P_SESSION_OFFER` / peering — not a BOLT12 string. */
  fabric_peer_handshake: 'fabric_peer_handshake',
  /** Inventory `offerBtc` / document rate — market surface; may pair with a BOLT12 `bolt12` for LN pay. */
  fabric_document_commerce: 'fabric_document_commerce',
  /** BOLT12 `offer` / `lno1…` — Lightning payment offer (Core Lightning `offer` RPC). */
  lightning_bolt12_offer: 'lightning_bolt12_offer',
  /** BOLT12 `invoice_request` / `lnr1…` — payer-initiated flow (`invoicerequest` RPC). */
  lightning_bolt12_invoice_request: 'lightning_bolt12_invoice_request'
});

/**
 * Preferred name; same frozen object as {@link FabricLightningOfferRole}.
 * @type {Object}
 */
const FabricLightningMarketRole = FabricLightningOfferRole;

/**
 * BOLT #12 semantic helpers for interpreting **`Lightning#decodeLightning`** (`decode` RPC) JSON from Core Lightning.
 *
 * **BIP-340 signatures (BOLT #12 § Signature calculation):**
 * - **Offers** (`lno1…`) do **not** carry a signature TLV.
 * - **`invoice_request`** and **`invoice`** streams include **signature** (TLV type **240**…1000), keyed with
 *   `SIG("lightning" ‖ stream ‖ field, Merkle_root, key)` per the spec ([BOLT #12](https://github.com/lightning/bolts/blob/master/12-offer-encoding.md)).
 * - This module does **not** verify Schnorr signatures; use **`lightningd`** / **`decode`** and payment flows for that.
 *
 * **Recurrence:** TLVs such as `offer_recurrence_optional` / `_compulsory`, `invreq_recurrence_*`, `invoice_recurrence_basetime`
 * are summarized from flat **`decode`** objects when present.
 *
 * @see docs/LIGHTNING_COMPAT.md
 */

/**
 * TLV type numbers for BOLT #12 and Core Lightning `decode` fields (offer / invoice_request / invoice).
 * @readonly
 */
const CLN_BOLT12_TLV = Object.freeze({
  INVREQ_METADATA: 0,
  OFFER_CHAINS: 2,
  OFFER_METADATA: 4,
  OFFER_CURRENCY: 6,
  OFFER_AMOUNT: 8,
  OFFER_DESCRIPTION: 10,
  OFFER_FEATURES: 12,
  OFFER_ABSOLUTE_EXPIRY: 14,
  OFFER_PATHS: 16,
  OFFER_ISSUER: 18,
  OFFER_QUANTITY_MAX: 20,
  OFFER_ISSUER_ID: 22,
  OFFER_RECURRENCE_COMPULSORY: 24,
  OFFER_RECURRENCE_OPTIONAL: 25,
  OFFER_RECURRENCE_BASE: 26,
  OFFER_RECURRENCE_PAYWINDOW: 27,
  OFFER_RECURRENCE_LIMIT: 29,
  INVREQ_CHAIN: 80,
  INVREQ_AMOUNT: 82,
  INVREQ_FEATURES: 84,
  INVREQ_QUANTITY: 86,
  INVREQ_PAYER_ID: 88,
  INVREQ_PAYER_NOTE: 89,
  INVREQ_PATHS: 90,
  INVREQ_BIP353_NAME: 91,
  INVREQ_RECURRENCE_COUNTER: 92,
  INVREQ_RECURRENCE_START: 93,
  INVREQ_RECURRENCE_CANCEL: 94,
  SIGNATURE_MIN: 240,
  SIGNATURE_MAX: 1000,
  INVOICE_PATHS: 160,
  INVOICE_BLINDEDPAY: 162,
  INVOICE_CREATED_AT: 164,
  INVOICE_RELATIVE_EXPIRY: 166,
  INVOICE_PAYMENT_HASH: 168,
  INVOICE_AMOUNT: 170,
  INVOICE_FALLBACKS: 172,
  INVOICE_FEATURES: 174,
  INVOICE_NODE_ID: 176,
  INVOICE_RECURRENCE_BASETIME: 177
});

/** @deprecated Use {@link CLN_BOLT12_TLV} — name kept for existing imports. */
const BOLT12_TLV = CLN_BOLT12_TLV;

/**
 * Normalized kind for a value returned by **`decode`** / **`decodeLightning`**.
 * @readonly
 * @enum {string}
 */
const Bolt12StreamKind = Object.freeze({
  bolt12_offer: 'bolt12_offer',
  bolt12_invoice_request: 'bolt12_invoice_request',
  bolt12_invoice: 'bolt12_invoice',
  bolt11_invoice: 'bolt11_invoice',
  unknown: 'unknown'
});

/**
 * Classify **`decode`** result from Core Lightning using its **`type`** field (wording varies slightly by version).
 * @param {Object|null|undefined} decoded
 * @returns {string} A {@link Bolt12StreamKind} value.
 */
function classifyDecodedBolt12 (decoded) {
  if (!decoded || typeof decoded !== 'object') return Bolt12StreamKind.unknown;
  const t = decoded.type;
  if (typeof t !== 'string') return Bolt12StreamKind.unknown;
  const s = t.toLowerCase();
  if (s.includes('bolt12') && s.includes('offer') && !s.includes('invoice')) {
    return Bolt12StreamKind.bolt12_offer;
  }
  if (s.includes('invoice_request') || (s.includes('bolt12') && s.includes('invoice') && s.includes('request'))) {
    return Bolt12StreamKind.bolt12_invoice_request;
  }
  if (s.includes('bolt12') && s.includes('invoice') && !s.includes('request')) {
    return Bolt12StreamKind.bolt12_invoice;
  }
  if (s.includes('bolt11') || /^bitcoin\s*invoice/i.test(t)) {
    return Bolt12StreamKind.bolt11_invoice;
  }
  return Bolt12StreamKind.unknown;
}

/**
 * Whether BOLT #12 Merkle **BIP-340** signatures apply to this stream (not offers).
 * @param {string} kind A {@link Bolt12StreamKind} value.
 * @returns {boolean}
 */
function bip340SignatureApplies (kind) {
  return kind === Bolt12StreamKind.bolt12_invoice_request || kind === Bolt12StreamKind.bolt12_invoice;
}

/**
 * Collect recurrence-related fields from a flat **`decode`** object (snake_case keys as CLN tends to emit).
 * @param {Object|null|undefined} decoded
 * @returns {Object|null} Plain object copy, or `null` if nothing recurrence-related.
 */
function summarizeBolt12RecurrenceFromDecode (decoded) {
  if (!decoded || typeof decoded !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const out = {};

  const offerKeys = [
    'offer_recurrence',
    'offer_recurrence_compulsory',
    'offer_recurrence_optional',
    'offer_recurrence_base',
    'offer_recurrence_paywindow',
    'offer_recurrence_limit'
  ];
  for (const k of offerKeys) {
    if (decoded[k] != null) out[k] = decoded[k];
  }

  const invreqKeys = [
    'invreq_recurrence_counter',
    'invreq_recurrence_start',
    'invreq_recurrence_cancel'
  ];
  for (const k of invreqKeys) {
    if (decoded[k] != null) out[k] = decoded[k];
  }

  if (decoded.invoice_recurrence_basetime != null) {
    out.invoice_recurrence_basetime = decoded.invoice_recurrence_basetime;
  }

  return Object.keys(out).length ? out : null;
}

Lightning.Bolt12 = {
  BOLT12_OFFER_PREFIX,
  BOLT12_INVOICE_REQUEST_PREFIX,
  BOLT11_INVOICE_HRPS,
  FabricLightningMarketRole,
  FabricLightningOfferRole,
  classifyLightningEncodedString,
  isBolt12OfferString,
  isBolt12InvoiceRequestString,
  isLikelyBolt11InvoiceString,
  normalizeBolt12ScanString
};
Lightning.Bolt12Semantics = {
  BOLT12_TLV,
  CLN_BOLT12_TLV,
  Bolt12StreamKind,
  bip340SignatureApplies,
  classifyDecodedBolt12,
  summarizeBolt12RecurrenceFromDecode
};
Lightning.FabricPayment = require('../types/bech32').Payment;
/** BOLT11 codec ({@link Bech32}.Invoice): `decode`, `encode`. */
Lightning.Bolt11 = require('../types/bech32').Invoice;

module.exports = Lightning;
