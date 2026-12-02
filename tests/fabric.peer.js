'use strict';

// Dependencies
const crypto = require('crypto');
const Peer = require('../types/peer');
const Message = require('../types/message');
const Key = require('../types/key');
const Actor = require('../types/actor');
const assert = require('assert');
const net = require('net');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const SIGNING_TAGS = require('../types/key').TAGS;

// Noise statics a fake connection "saw", and the mirrored binding the remote
// signs into its session offer / open (Peer#_checkSessionNoiseBinding).
const NOISE_SEEN = Object.freeze({ local: '11'.repeat(32), remote: '22'.repeat(32) });
const NOISE_CLAIM = Object.freeze({ local: NOISE_SEEN.remote, remote: NOISE_SEEN.local });
const Bech32 = require('../types/bech32');
const Hash256 = require('../types/hash256');

/** Fabric id of a key, as a session offer must claim it. */
function fabricIdOf (key) {
  return new Bech32({ hrp: 'id', content: Hash256.digest(Buffer.from(key.pubkey, 'hex')) }).toString();
}

function sentBody (message) {
  const parsed = Message.tryParseLegacyBody(message);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error.message);
  assert.strictEqual(parsed.encoding, 'fields');
  return parsed.value;
}

// Node configs may be JSON (node-a.json) or JS; resolve accordingly
let NODEA, NODEB;
try {
  NODEA = require('../settings/node-a');
} catch (e) {
  NODEA = { key: {} };
}
try {
  NODEB = require('../settings/node-b');
} catch (e) {
  NODEB = { key: {} };
}

// Settings
const settings = {
  debug: process.env.DEBUG || false,
  // Avoid fixed ports in tests (can conflict with dev machines/CI).
  port: 0
};

async function getFreePort () {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      s.close(() => {
        if (!port) return reject(new Error('Could not allocate a free port'));
        resolve(port);
      });
    });
  });
}

describe('@fabric/core/types/peer', function () {
  this.timeout(30000);

  // Track all peers created during tests for cleanup
  const peers = [];

  // Cleanup hook to ensure all peers are stopped even if tests fail
  after(async function () {
    for (const peer of peers) {
      try {
        if (peer && typeof peer.stop === 'function') {
          await peer.stop();
        }
      } catch (error) {
        // Ignore cleanup errors to avoid masking test failures
        console.warn('[TEST:CLEANUP] Error stopping peer:', error.message);
      }
    }
    peers.length = 0; // Clear the array
  });

  describe('Peer', function () {
    it('is a constructor', function () {
      assert.equal(Peer instanceof Function, true);
    });

    it('can cleanly start and stop', async function () {
      const port = await getFreePort();
      const peer = new Peer({ ...settings, port, peers: [], upnp: false, networking: false, peersDb: null });
      peers.push(peer);

      await peer.start();
      await peer.stop();

      assert.ok(peer);
    });

    it('provides documentation', function () {
      const peer = new Peer({ listen: false, peersDb: null });
      assert.ok(peer.documentation);
      assert.strictEqual(peer.documentation.name, 'Fabric');
    });

    describe('commit and socket actor leaks', function () {
      it('does not alias caller Hub collections into observed peer content', function () {
        const collections = { documents: { leak: { id: 'leak', nested: { n: 1 } } } };
        const shared = { collections: collections, documents: { keep: 'x' } };
        const peer = new Peer({ listen: false, peersDb: null, state: shared });
        collections.documents.more = { id: 'more' };
        shared.documents.keep = 'mutated';
        assert.strictEqual(peer._state.content.documents.keep, 'x');
        assert.strictEqual(peer._state.content.collections.documents.leak.id, 'leak');
        assert.ok(!peer._state.content.collections.documents.more);
        collections.documents.leak.id = 'mutated-leak';
        collections.documents.leak.nested.n = 2;
        assert.strictEqual(peer._state.content.collections.documents.leak.id, 'leak');
        assert.strictEqual(peer._state.content.collections.documents.leak.nested.n, 1);
        assert.notStrictEqual(peer._state.content, shared);
      });

      it('unregisters ephemeral socket actors on disconnect', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const address = '127.0.0.1:59999';
        peer._registerActor({ name: address });
        const actorId = new Actor({ name: address }).id;
        assert.ok(peer.actors[actorId]);
        peer.connections[address] = { destroy () {} };
        peer._disconnect(address);
        assert.ok(!peer.actors[actorId]);
        assert.ok(!peer._actorsByName[address]);
      });

      it('does not commit on _writeFabric', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const commits = [];
        peer.on('commit', (c) => commits.push(c));
        peer._writeFabric(Buffer.from('hi'), null);
        assert.strictEqual(commits.length, 0);
      });
    });

    describe('getters', function () {
      it('exposes id from key.pubkey', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        assert.strictEqual(peer.id, peer.key.pubkey);
      });
      it('exposes pubkeyhash from key', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        assert.ok(peer.pubkeyhash);
      });
      it('exposes deprecated address from settings.interface or settings.address', function () {
        const peer = new Peer({ listen: false, peersDb: null, interface: '127.0.0.1' });
        assert.strictEqual(peer.address, '127.0.0.1');
      });
      it('exposes interface from settings', function () {
        const peer = new Peer({ listen: false, peersDb: null, interface: '0.0.0.0' });
        assert.strictEqual(peer.interface, '0.0.0.0');
      });
      it('exposes port from settings or 7777', function () {
        const peer = new Peer({ listen: false, peersDb: null, port: 9999 });
        assert.strictEqual(peer.port, 9999);
      });
      it('publicPeers returns empty when no connections', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const list = peer.publicPeers;
        assert.ok(Array.isArray(list));
      });
      it('knownPeers returns registry and connection overlay', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer._state.peers = { id1: { id: 'id1', address: '127.0.0.1:7777', score: 0 } };
        const list = peer.knownPeers;
        assert.ok(Array.isArray(list));
        assert.ok(list.length >= 1);
      });
    });

    describe('_resolveToAddress', function () {
      it('returns null for null or non-string', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        assert.strictEqual(peer._resolveToAddress(null), null);
        assert.strictEqual(peer._resolveToAddress(123), null);
      });
      it('returns address when connection exists by address', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.connections['127.0.0.1:9999'] = { _writeFabric: function () {} };
        assert.strictEqual(peer._resolveToAddress('127.0.0.1:9999'), '127.0.0.1:9999');
      });
      it('returns address when resolved via _addressToId', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.connections['127.0.0.1:9999'] = { _writeFabric: function () {} };
        peer._addressToId = { '127.0.0.1:9999': 'somePeerId' };
        assert.strictEqual(peer._resolveToAddress('somePeerId'), '127.0.0.1:9999');
      });
      it('returns address when resolved via _state.peers', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.connections['127.0.0.1:9999'] = { _writeFabric: function () {} };
        peer._state.peers = { someId: { id: 'someId', address: '127.0.0.1:9999' } };
        assert.strictEqual(peer._resolveToAddress('someId'), '127.0.0.1:9999');
      });
    });

    describe('beat', function () {
      it('emits beat and returns this', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('beat', (ev) => {
          assert.ok(ev.created);
          assert.ok(ev.initial);
          assert.ok(ev.state);
          assert.ok(!ev.state.collections);
          done();
        });
        const out = peer.beat();
        assert.strictEqual(out, peer);
      });
    });

    describe('broadcast', function () {
      it('sends message to all connections except origin', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const buf = Buffer.from('hello');
        let writtenA = false;
        let writtenB = false;
        peer.connections['a'] = { _writeFabric: (m) => { writtenA = true; } };
        peer.connections['b'] = { _writeFabric: (m) => { writtenB = true; } };
        peer.broadcast(buf, 'a');
        assert.strictEqual(writtenA, false);
        assert.strictEqual(writtenB, true);
      });

      it('returns the number of edges written', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const buf = Buffer.from('count');
        peer.connections['a'] = { _writeFabric: () => {} };
        peer.connections['b'] = { _writeFabric: () => {} };
        assert.strictEqual(peer.broadcast(buf, 'a'), 1);
        assert.strictEqual(peer.broadcast(buf), 2);
      });
    });

    describe('connectTo', function () {
      it('calls _connect and returns this', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null });
        let createdSocket = null;
        net.createConnection = function () {
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          const out = peer.connectTo('127.0.0.1:9');
          assert.strictEqual(out, peer);
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function') createdSocket.destroy();
          if (typeof peer._destroyFabric === 'function') {
            try { peer._destroyFabric(createdSocket || {}, '127.0.0.1:9'); } catch (_) { /* ignore */ }
          }
        }
      });
    });

    describe('relayFrom', function () {
      it('writes message to all connections except origin', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const msg = Message.fromLegacyBody('P2P_PONG', { created: new Date().toISOString() });
        let written = false;
        peer.connections['b'] = { _writeFabric: (m) => { written = true; } };
        peer.relayFrom('a', msg);
        assert.strictEqual(written, true);
      });
    });

    describe('subscribe', function () {
      it('is a no-op', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        assert.doesNotThrow(() => peer.subscribe('/some/path'));
      });
    });

    describe('_connect', function () {
      it('emits error when target is empty or not a string', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('error', (msg) => {
          assert.ok(/target must be a non-empty string/.test(msg));
          done();
        });
        peer._connect('');
        peer._connect(null);
        peer._connect(123);
      });
      it('skips when already connected to target', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.connections['127.0.0.1:9999'] = {};
        peer.once('debug', (msg) => {
          assert.ok(/Already connected/.test(msg));
          done();
        });
        peer._connect('127.0.0.1:9999');
      });

      it('skips overlapping outbound dials before connections[target] is set', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null });
        let created = 0;
        let createdSocket = null;
        net.createConnection = function () {
          created += 1;
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          peer._connect('127.0.0.1:9');
          peer._connect('127.0.0.1:9');
          assert.strictEqual(created, 1);
          assert.strictEqual(peer._outboundDialTargets.has('127.0.0.1:9'), true);
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function') createdSocket.destroy();
          if (typeof peer._destroyFabric === 'function') {
            try { peer._destroyFabric(createdSocket || {}, '127.0.0.1:9'); } catch (_) { /* ignore */ }
          }
        }
      });

      it('strips URL IPv6 brackets before dialing [::1]', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null });
        let createdHost = null;
        let createdPort = null;
        let createdSocket = null;
        net.createConnection = function (port, hostname) {
          createdPort = port;
          createdHost = hostname;
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          peer._connect('[::1]:9');
          assert.strictEqual(createdHost, '::1');
          assert.strictEqual(Number(createdPort), 9);
          assert.strictEqual(peer._outboundDialTargets.has('[::1]:9'), true);
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function') createdSocket.destroy();
          if (typeof peer._destroyFabric === 'function') {
            try { peer._destroyFabric(createdSocket || {}, '[::1]:9'); } catch (_) { /* ignore */ }
          }
        }
      });

      it('formats IPv6 peering candidates as [host]:port before retry and dial', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null, networking: false });
        peer.settings.constraints.peers.max = 8;
        let createdHost = null;
        let createdSocket = null;
        net.createConnection = function (port, hostname) {
          createdHost = hostname;
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          peer._enqueuePeeringCandidate('::1', 9);
          assert.ok(peer._candidateKeys.has('[::1]:9'));
          assert.ok(!peer._candidateKeys.has('::1:9'));
          peer._fillPeerSlots();
          assert.strictEqual(createdHost, '::1');
          assert.strictEqual(peer._outboundDialTargets.has('[::1]:9'), true);
          assert.ok(peer._candidateRetryAt.has('[::1]:9'));
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function') createdSocket.destroy();
          if (typeof peer._destroyFabric === 'function') {
            try { peer._destroyFabric(createdSocket || {}, '[::1]:9'); } catch (_) { /* ignore */ }
          }
        }
      });

      it('canonicalizes pubkey@host:port onto the same outbound dial slot', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null });
        let created = 0;
        let createdSocket = null;
        net.createConnection = function () {
          created += 1;
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          peer._connect('aa'.repeat(32) + '@127.0.0.1:9');
          peer._connect('127.0.0.1:9');
          assert.strictEqual(created, 1);
          assert.strictEqual(peer._outboundDialTargets.has('127.0.0.1:9'), true);
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function') createdSocket.destroy();
          if (typeof peer._destroyFabric === 'function') {
            try { peer._destroyFabric(createdSocket || {}, '127.0.0.1:9'); } catch (_) { /* ignore */ }
          }
        }
      });

      it('connect timeout destroys the outbound socket', function () {
        const originalCreateConnection = net.createConnection;
        const peer = new Peer({ listen: false, peersDb: null, connectTimeout: 50 });
        let createdSocket = null;
        net.createConnection = function () {
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.setTimeout = function () {};
          sock.unref = function () {};
          sock.destroy = function () {
            sock.destroyed = true;
            sock.emit('close');
          };
          createdSocket = sock;
          return sock;
        };
        try {
          peer._connect('192.0.2.8:9');
          assert.ok(createdSocket);
          assert.strictEqual(typeof createdSocket._destroyFabric, 'function');
          createdSocket.emit('timeout');
          assert.strictEqual(createdSocket.destroyed, true);
        } finally {
          net.createConnection = originalCreateConnection;
          if (createdSocket && typeof createdSocket.destroy === 'function' && !createdSocket.destroyed) {
            createdSocket.destroy();
          }
        }
      });

      it('emits derived key debug summaries for missing/short/long public keys', function () {
        const originalCreateConnection = net.createConnection;
        net.createConnection = function () {
          throw new Error('stop-after-debug');
        };

        const peer = new Peer({ listen: false, peersDb: null, debug: true });
        const seen = [];
        peer.on('debug', (msg) => {
          if (String(msg).includes('Local derived key')) seen.push(String(msg));
        });

        const cases = [
          null,
          { settings: {} },
          { settings: { public: 'abcd' } },
          { settings: { public: 'a'.repeat(66) } }
        ];

        try {
          for (const derived of cases) {
            peer.identity.key.derive = () => derived;
            try {
              peer._connect('127.0.0.1:9001');
            } catch (e) {
              assert.ok(/stop-after-debug/.test(e.message));
            }
          }
        } finally {
          net.createConnection = originalCreateConnection;
        }

        assert.ok(seen.some((m) => m.includes('(unavailable)')));
        assert.ok(seen.some((m) => m.includes('(no public key)')));
        assert.ok(seen.some((m) => m.includes('abcd')));
        assert.ok(seen.some((m) => m.includes('…')));
      });
    });

    describe('_disconnect', function () {
      it('returns false when no socket for address', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        assert.strictEqual(peer._disconnect('nonexistent'), false);
      });
      it('removes connection and emits connections:close', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const fakeSocket = { destroy: () => {}, _keepalive: null, heartbeat: null };
        peer.connections['addr'] = fakeSocket;
        peer.peers['addr'] = {};
        peer.once('connections:close', (ev) => {
          assert.strictEqual(ev.address, 'addr');
          assert.strictEqual(peer.connections['addr'], undefined);
          done();
        });
        assert.strictEqual(peer._disconnect('addr'), true);
      });
    });

    describe('_maintainConnection', function () {
      it('returns Error when connection does not exist', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const out = peer._maintainConnection('nonexistent');
        assert.ok(out instanceof Error);
        assert.ok(/does not exist/.test(out.message));
      });
    });

    describe('_updateLiveness', function () {
      it('returns Error and emits error when no connection', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('error', (msg) => {
          assert.ok(/No connection/.test(msg));
          done();
        });
        const out = peer._updateLiveness('nonexistent');
        assert.ok(out instanceof Error);
      });
      it('sets _lastMessage and returns this when connection exists', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.connections['addr'] = {};
        const out = peer._updateLiveness('addr');
        assert.strictEqual(out, peer);
        assert.ok(peer.connections['addr']._lastMessage);
      });
    });

    describe('_registerHandler', function () {
      it('registers handler and returns it', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const fn = function () { return 1; };
        const out = peer._registerHandler('testType', fn);
        assert.strictEqual(peer.handlers['testType'], out);
      });
      it('returns Error when handler already registered', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer._registerHandler('dup', function () {});
        const out = peer._registerHandler('dup', function () {});
        assert.ok(out instanceof Error);
        assert.ok(/already registered/.test(out.message));
      });
    });

    describe('_setState', async function () {
      it('returns Error when value is falsy', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const out = await peer._setState(null);
        assert.ok(out instanceof Error);
      });
      it('sets _state.content and returns state when value provided', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const value = { foo: 'bar' };
        const out = await peer._setState(value);
        assert.ok(peer._state.content && peer._state.content.foo === 'bar');
        assert.ok(out && out.foo === 'bar');
      });
    });

    describe('_requestStateFromAllPeers', function () {
      it('broadcasts StateRequest message', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let broadcasted = false;
        peer.broadcast = (msg) => { broadcasted = true; };
        return peer._requestStateFromAllPeers().then(() => {
          assert.strictEqual(broadcasted, true);
        });
      });
    });

    describe('_scheduleReconnect', function () {
      it('schedules _connect after delay', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const orig = peer._connect;
        peer._connect = (target) => {
          assert.strictEqual(target, '127.0.0.1:7777');
          done();
        };
        peer._scheduleReconnect('127.0.0.1:7777', 10);
      });
    });

    describe('_selectBestPeerCandidate', function () {
      it('returns first candidate when peers exist', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.peers = { a: { score: 1 }, b: { score: 2 } };
        const out = peer._selectBestPeerCandidate();
        assert.ok(Array.isArray(out) || out === null);
      });
    });

    describe('_announceAlias', function () {
      it('broadcasts P2P_PEER_ALIAS', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let broadcasted = false;
        peer.broadcast = (buf, origin) => { broadcasted = true; };
        peer._announceAlias('myalias', { name: 'origin' }, null);
        assert.strictEqual(broadcasted, true);
      });

      it('receives UTF-8 P2P_PEER_ALIAS and relays bit-identical', function () {
        const Message = require('../types/message');
        const Key = require('../types/key');
        const hub = new Peer({ listen: false, peersDb: null });
        const author = new Key();
        const origin = '127.0.0.1:7700';
        const relayWrites = [];
        hub.connections[origin] = { _writeFabric: () => {}, destroy: () => {} };
        hub.connections['127.0.0.1:7701'] = {
          _writeFabric: (buf) => relayWrites.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)),
          destroy: () => {}
        };
        hub.peers[origin] = { id: 'relay-peer', publicKey: hub.key.pubkey };

        const msg = Message.fromVector(['P2P_PEER_ALIAS', 'Neorion']);
        msg.signWithKey(author);
        const original = msg.toBuffer();

        let ev = null;
        hub.once('peerAlias', (e) => { ev = e; });
        hub._handleFabricMessage(original, { name: origin }, null);

        assert.ok(ev);
        assert.strictEqual(ev.alias, 'Neorion');
        assert.ok(relayWrites.length >= 1);
        assert.ok(relayWrites[0].equals(original));
      });
    });

    describe('_fillPeerSlots', function () {
      it('does nothing when constraints.peers.max is 0', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.candidates = [{ object: { host: '127.0.0.1', port: 9999 } }];
        peer._fillPeerSlots();
        assert.strictEqual(peer.candidates.length, 1);
      });

      it('does not immediately redial the same candidate', function () {
        const peer = new Peer({ listen: false, peersDb: null, networking: false });
        peer.settings.constraints.peers.max = 8;
        peer.settings.peering = { candidateRetryMs: 60000 };
        let dials = 0;
        peer._connect = () => { dials += 1; };
        peer._enqueuePeeringCandidate('192.0.2.77', 7778);
        peer._fillPeerSlots();
        peer._fillPeerSlots();
        assert.strictEqual(dials, 1);
        assert.strictEqual(peer.candidates.length, 1);
      });

      it('ignores non-positive candidateRetryMs and prunes expired retry timestamps', function () {
        const peer = new Peer({ listen: false, peersDb: null, networking: false });
        peer.settings.constraints.peers.max = 8;
        peer.settings.peering = { candidateRetryMs: -1, maxCandidates: 2 };
        let dials = 0;
        peer._connect = () => { dials += 1; };
        peer._candidateRetryAt = new Map();
        peer._candidateRetryAt.set('198.51.100.1:1', Date.now() - 10);
        peer._candidateRetryAt.set('keep-a:1', Date.now() + 60000);
        peer._candidateRetryAt.set('keep-b:1', Date.now() + 60000);
        peer._candidateRetryAt.set('keep-c:1', Date.now() + 60000);
        peer._enqueuePeeringCandidate('192.0.2.88', 7778);
        peer._fillPeerSlots();
        assert.strictEqual(dials, 1);
        assert.strictEqual(peer._candidateRetryAt.has('198.51.100.1:1'), false);
        assert.strictEqual(peer._candidateRetryAt.has('keep-a:1'), false);
        assert.ok(peer._candidateRetryAt.has('192.0.2.88:7778'));
        const until = peer._candidateRetryAt.get('192.0.2.88:7778');
        assert.ok(until > Date.now() + 1000, 'negative retry ms must not redial immediately');
      });

      it('Infinity candidateRetryMs falls back to the default cooldown', function () {
        const peer = new Peer({ listen: false, peersDb: null, networking: false });
        peer.settings.constraints.peers.max = 8;
        peer.settings.peering = { candidateRetryMs: Infinity };
        let dials = 0;
        peer._connect = () => { dials += 1; };
        peer._enqueuePeeringCandidate('192.0.2.89', 7778);
        peer._fillPeerSlots();
        peer._fillPeerSlots();
        assert.strictEqual(dials, 1);
      });
    });

    describe('_registerContract', function () {
      it('registers contract and emits contractset', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('contractset', (contracts) => {
          assert.ok(contracts[peer.contracts[Object.keys(peer.contracts)[0]].id]);
          done();
        });
        peer._registerContract({ id: 'c1', state: {} });
      });
    });

    describe('listen', function () {
      async function assertListenRejectsQuickly (peer, timeoutMs = 1500) {
        return Promise.race([
          peer.listen().then(() => {
            throw new Error('listen should reject');
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('listen timeout')), timeoutMs))
        ]);
      }

      it('start() rejects on non-EADDRINUSE listen failures', async function () {
        const peer = new Peer({
          ...settings,
          port: await getFreePort(),
          interface: '127.0.0.1',
          listen: true,
          peers: [],
          networking: false,
          peersDb: null
        });
        peers.push(peer);

        peer.listen = async function () {
          const err = new Error('synthetic listen failure');
          err.code = 'ECONNRESET';
          throw err;
        };

        let warningSeen = false;
        peer.on('warning', (msg) => {
          if (String(msg).includes('Could not listen')) warningSeen = true;
        });

        await assert.rejects(
          peer.start(),
          /Peer failed to listen: synthetic listen failure/
        );
        assert.strictEqual(warningSeen, true, 'expected warning on non-EADDRINUSE listen failure');
      });

      it('start() registers actor when listen is disabled', async function () {
        const port = await getFreePort();
        const peer = new Peer({
          ...settings,
          interface: '127.0.0.1',
          port,
          listen: false,
          peers: [],
          networking: false,
          peersDb: null
        });
        peers.push(peer);

        let actorName = null;
        const originalRegisterActor = peer._registerActor.bind(peer);
        peer._registerActor = function (actor) {
          actorName = actor && actor.name;
          return originalRegisterActor(actor);
        };

        await peer.start();
        assert.strictEqual(actorName, `127.0.0.1:${port}`);
      });

      it('start() retries with default attempts when listenPortAttempts is invalid', async function () {
        let port = null;
        for (let i = 0; i < 40 && port == null; i++) {
          const candidate = await getFreePort();
          const probe = net.createServer();
          try {
            await new Promise((resolve, reject) => {
              probe.once('error', reject);
              probe.listen(candidate + 1, '127.0.0.1', resolve);
            });
            await new Promise((resolve) => probe.close(resolve));
            port = candidate;
          } catch (_) {
            probe.close();
          }
        }
        assert.ok(port != null, 'could not find a free basePort with free basePort+1');

        const blocker = net.createServer();
        await new Promise((resolve, reject) => {
          blocker.once('error', reject);
          blocker.listen(port, '127.0.0.1', resolve);
        });

        const peer = new Peer({
          ...settings,
          port,
          interface: '127.0.0.1',
          listen: true,
          peers: [],
          networking: false,
          peersDb: null,
          listenPortAttempts: 0 // invalid -> should fall back to default (20)
        });
        peers.push(peer);

        try {
          await peer.start();
          assert.ok(
            peer.settings.port > port && peer.settings.port <= port + 19,
            `should leave busy basePort ${port}; got ${peer.settings.port}`
          );
        } finally {
          await peer.stop().catch(() => {});
          await new Promise((resolve) => blocker.close(resolve));
        }
      });

      it('rejects when port in use (EADDRINUSE)', async function () {
        const port = await getFreePort();
        const other = net.createServer();
        await new Promise((resolve) => other.listen(port, '127.0.0.1', resolve));
        const peer = new Peer({ ...settings, port, listen: true, peers: [], networking: false, peersDb: null });
        peers.push(peer);
        peer.on('error', () => {}); // Prevent unhandled error when Peer emits on EADDRINUSE
        try {
          await peer.listen();
          assert.fail('expected listen to reject');
        } catch (e) {
          assert.ok(e, 'listen should reject when port is in use');
        } finally {
          other.close();
        }
      });

      it('rejects on invalid listen interface instead of hanging', async function () {
        const peer = new Peer({
          ...settings,
          port: await getFreePort(),
          interface: '203.0.113.250',
          listen: true,
          peers: [],
          networking: false,
          peersDb: null
        });
        peers.push(peer);

        let rejected = false;
        try {
          await assertListenRejectsQuickly(peer);
        } catch (error) {
          rejected = true;
          assert.notStrictEqual(error.message, 'listen timeout', 'listen should reject quickly on startup socket errors');
        }

        assert.strictEqual(rejected, true, 'listen should reject on invalid interface');
      });

      it('emits exactly one startup error event for invalid interface when listener exists', async function () {
        const peer = new Peer({
          ...settings,
          port: await getFreePort(),
          interface: '203.0.113.251',
          listen: true,
          peers: [],
          networking: false,
          peersDb: null
        });
        peers.push(peer);

        let errorsSeen = 0;
        peer.on('error', () => { errorsSeen++; });

        try {
          await assertListenRejectsQuickly(peer);
          assert.fail('listen should reject');
        } catch (error) {
          assert.notStrictEqual(error.message, 'listen timeout', 'listen should reject quickly on startup socket errors');
        }

        assert.strictEqual(errorsSeen, 1, 'expected exactly one startup error event');
      });

      it('start() binds the next port when the configured port is in use', async function () {
        const maxAttempts = 20;
        // Prefer a base where base+1 is also free so the happy path is +1; if the
        // suite has occupied neighbors, still accept any successful bump within
        // listenPortAttempts (that is the production contract).
        let port = null;
        for (let i = 0; i < 40 && port == null; i++) {
          const candidate = await getFreePort();
          const probe = net.createServer();
          try {
            await new Promise((resolve, reject) => {
              probe.once('error', reject);
              probe.listen(candidate + 1, '127.0.0.1', resolve);
            });
            await new Promise((resolve) => probe.close(resolve));
            port = candidate;
          } catch (_) {
            probe.close();
          }
        }
        assert.ok(port != null, 'could not find a free basePort with free basePort+1');

        const blocker = net.createServer();
        await new Promise((resolve, reject) => {
          blocker.once('error', reject);
          blocker.listen(port, '127.0.0.1', resolve);
        });

        const peer = new Peer({
          ...settings,
          port,
          interface: '127.0.0.1',
          listen: true,
          peers: [],
          networking: false,
          peersDb: null,
          listenPortAttempts: maxAttempts
        });
        peers.push(peer);

        try {
          await peer.start();
          assert.ok(
            peer.settings.port > port && peer.settings.port <= port + maxAttempts - 1,
            `should leave busy basePort ${port}; got ${peer.settings.port}`
          );
          // With +1 probed free and listen() recreating the server after EADDRINUSE,
          // the common case is exact +1; allow a higher bump only if another test
          // raced onto +1 between probe and start().
          assert.ok(
            peer.listenAddress && String(peer.listenAddress).includes(`:${peer.settings.port}`),
            `listenAddress should include :${peer.settings.port}, got ${peer.listenAddress}`
          );
        } finally {
          await peer.stop().catch(() => {});
          await new Promise((resolve) => blocker.close(resolve));
        }
      });
    });

    describe('_handleFabricMessage', function () {
      it('ignores duplicate message (same hash)', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const content = { type: 'INVENTORY_REQUEST', object: {} };
        const msg = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(content)]);
        msg.signWithKey(peer.key);
        const buf = msg.toBuffer();
        peer._handleFabricMessage(buf, { name: 'o' });
        peer._handleFabricMessage(buf, { name: 'o' });
        assert.ok(peer.messages[crypto.createHash('sha256').update(buf).digest('hex')]);
      });
      it('drops on incorrect body hash (wire integrity)', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const msg = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify({ type: 'INVENTORY_REQUEST', object: {} })]);
        msg.signWithKey(peer.key);
        const buf = msg.toBuffer();
        const origFromBuffer = Message.fromBuffer;
        Message.fromBuffer = (b) => {
          const m = origFromBuffer(b);
          m.raw.hash = Buffer.alloc(32, 0);
          return m;
        };
        try {
          let warned = false;
          peer.once('warning', (w) => {
            if (/body hash mismatch/i.test(String(w))) warned = true;
          });
          peer._handleFabricMessage(buf, { name: 'o' });
          assert.ok(warned, 'expected warning when body hash does not match payload');
        } finally {
          Message.fromBuffer = origFromBuffer;
        }
      });
      it('emits warning when inbound signature does not match stored peer public key', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const expectedSigner = new Key();
        const other = new Key();
        peer.peers.o = { publicKey: expectedSigner.public.encodeCompressed('hex') };
        // Use a non-relay-as-is type so TCP peer pin still applies (inventory is mesh-relayable).
        const msg = Message.fromLegacyBody('P2P_DOCUMENT_PUBLISH', { id: 'x', content: 'y' });
        msg.signWithKey(other);
        let warned = false;
        let errored = false;
        peer.once('warning', (w) => {
          if (/Signer mismatch/.test(String(w))) warned = true;
        });
        peer.once('error', () => { errored = true; });
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
        assert.ok(warned);
        assert.ok(!errored);
      });
      it('emits debug for unhandled message type', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        // P2P_SESSION_ACK: registered, no handler, not deprecated (deprecated types warn instead).
        const msg = Message.fromVector(['P2P_SESSION_ACK', JSON.stringify({})]);
        msg.signWithKey(peer.key);
        const buf = msg.toBuffer();
        peer.once('debug', (m) => {
          assert.ok(/Unhandled message type/.test(m));
          done();
        });
        peer._handleFabricMessage(buf, { name: 'o' });
      });
      it('does not escalate INVENTORY_REQUEST from P2P_BASE_MESSAGE (generic carrier)', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.on('inventory', () => done(new Error('generic carrier must not emit inventory')));
        peer.on('warning', (w) => {
          if (/Ignoring INVENTORY_REQUEST via generic carrier/.test(String(w))) done();
        });
        const content = { type: 'INVENTORY_REQUEST', object: {}, message: {}, origin: {} };
        const msg = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(content)]);
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
      });
      it('does not escalate INVENTORY_REQUEST from outer GENERIC_MESSAGE (15103)', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.on('inventory', () => done(new Error('generic carrier must not emit inventory')));
        peer.on('warning', (w) => {
          if (/Ignoring INVENTORY_REQUEST via generic carrier/.test(String(w))) done();
        });
        const content = { type: 'INVENTORY_REQUEST', object: {}, message: {}, origin: {} };
        const msg = Message.fromVector(['GenericMessage', JSON.stringify(content)]);
        assert.strictEqual(msg.type, 'GENERIC_MESSAGE');
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
      });
      it('dispatches first-class P2P_INVENTORY_REQUEST to inventory', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('inventory', (ev) => {
          assert.strictEqual(ev.message.type, 'INVENTORY_REQUEST');
          done();
        });
        const msg = Message.fromLegacyBody('P2P_INVENTORY_REQUEST', { offerBtc: true });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
      });
      it('warns and skips _handleGenericMessage when GenericMessage JSON is not an object', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let warned = 0;
        let inventory = 0;
        peer.on('warning', (w) => {
          if (/Generic message body must be a JSON object/.test(String(w))) warned++;
        });
        peer.on('inventory', () => { inventory++; });
        for (const body of [ '[]', '"x"', 'null', '1', 'true' ]) {
          const msg = Message.fromVector(['P2P_BASE_MESSAGE', body]);
          msg.signWithKey(peer.key);
          peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
        }
        assert.strictEqual(warned, 5);
        assert.strictEqual(inventory, 0);
      });
      it('emits lightning for Lightning type with non-JSON body', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const msg = Message.fromVector(['LightningInit', 'x']);
        msg.signWithKey(peer.key);
        peer.once('lightning', (ev) => {
          assert.strictEqual(ev.type, 'LIGHTNING_INIT');
          assert.ok(ev.raw !== undefined);
          done();
        });
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
      });
      it('emits documentRequest and DocumentRequest for DOCUMENT_REQUEST', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let n = 0;
        peer.on('documentRequest', (ev) => {
          assert.strictEqual(ev.documentId, 'doc-wire-x');
          assert.strictEqual(ev.source, 'canonical');
          n++;
        });
        peer.on('DocumentRequest', (ev) => {
          assert.strictEqual(ev.documentId, 'doc-wire-x');
          n++;
        });
        peer.relayFrom = () => {};
        const msg = Message.fromLegacyBody('DocumentRequest', { document: 'doc-wire-x' });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' }, null);
        assert.strictEqual(n, 2);
      });
      it('DOCUMENT_REQUEST is relayed when document is not held locally', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let relayed = 0;
        peer.relayFrom = () => { relayed++; };
        const msg = Message.fromLegacyBody('DocumentRequest', { document: 'missing-doc' });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'requester:9' }, null);
        assert.strictEqual(relayed, 1);
      });
      it('DOCUMENT_REQUEST is answered with P2P_FILE_SEND when document is held', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          // Opt in: default is consent-queue (autoFulfillDocumentRequests: false).
          autoFulfillDocumentRequests: true
        });
        peer._state.content.documents = { 'doc-held': 'payload-bytes' };
        let written = null;
        peer.connections['requester:8'] = {
          _writeFabric: (buf) => { written = buf; }
        };
        let relayed = 0;
        peer.relayFrom = () => { relayed++; };
        const msg = Message.fromLegacyBody('DocumentRequest', { document: 'doc-held' });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'requester:8' }, null);
        assert.strictEqual(relayed, 0);
        assert.ok(written && written.length);
        const back = Message.fromBuffer(written);
        const body = Message.tryParseLegacyBody(back).value;
        assert.strictEqual(back.type, 'P2P_FILE_SEND');
        assert.strictEqual(body.name, 'doc-held');
        assert.strictEqual(Buffer.from(body.body, 'base64').toString('utf8'), 'payload-bytes');
        assert.strictEqual(body.blobIndex, 0);
        assert.strictEqual(body.blobTotal, 1);
        assert.ok(/^[0-9a-f]{64}$/.test(body.blobHashHex));
        assert.ok(/^[0-9a-f]{64}$/.test(body.merkleRootHex));
      });
      it('multi-blob P2P_FILE_SEND reassembles and rejects wrong bytes', function () {
        const seller = new Peer({ listen: false, peersDb: null, sealPricedDocuments: false });
        const buyer = new Peer({ listen: false, peersDb: null });
        const payload = Buffer.alloc(5000, 0x7a).toString('utf8');
        seller._state.content.documents = { 'doc-xl': payload };
        seller.settings.inventoryBlobChunkBytes = 1200;
        const frames = [];
        seller.connections['buyer:1'] = {
          _writeFabric: (buf) => {
            frames.push(buf);
            buyer._handleFabricMessage(buf, { name: 'seller:1' }, null);
          }
        };
        let received = null;
        let rejected = null;
        buyer.on('documentReceived', (ev) => { received = ev; });
        buyer.on('documentBlobRejected', (ev) => { rejected = ev; });
        assert.ok(seller._sendP2pFileSendToPeer('doc-xl', 'buyer:1'));
        assert.ok(frames.length > 1);
        assert.ok(received && received.verified);
        assert.strictEqual(received.buffer.toString('utf8'), payload);

        // Tamper one frame after the fact: direct ingest of wrong body.
        const badMsg = Message.fromLegacyBody('P2P_FILE_SEND', {
          name: 'doc-evil',
          body: Buffer.alloc(1200, 1).toString('base64'),
          blobIndex: 0,
          blobTotal: 2,
          blobHashHex: '11'.repeat(32),
          merkleRootHex: '22'.repeat(32)
        });
        badMsg.signWithKey(seller.key);
        buyer._handleFabricMessage(badMsg.toBuffer(), { name: 'seller:1' }, null);
        assert.ok(rejected && /hash mismatch|rejected/i.test(String(rejected.error || 'rejected')));
      });
      it('P2P_FILE_SEND of a document over MAX_DOCUMENT_BLOBS blobs warns and sends nothing', function () {
        const { MAX_DOCUMENT_BLOBS } = require('../constants');
        const seller = new Peer({ listen: false, peersDb: null, sealPricedDocuments: false });
        seller._state.content.documents = { 'doc-huge': 'x'.repeat(MAX_DOCUMENT_BLOBS + 1) };
        seller.settings.inventoryBlobChunkBytes = 1;
        const frames = [];
        const warnings = [];
        seller.connections['buyer:3'] = { _writeFabric: (buf) => frames.push(buf) };
        seller.on('warning', (w) => warnings.push(String(w)));
        assert.strictEqual(seller._sendP2pFileSendToPeer('doc-huge', 'buyer:3'), false);
        assert.strictEqual(frames.length, 0);
        assert.ok(warnings.some((w) => /Cannot send document doc-huge/.test(w)));
      });
      it('sealed priced doc: ciphertext without key; open only after settlement authorize', function () {
        const seller = new Peer({
          listen: false,
          peersDb: null,
          sealPricedDocuments: true,
          // Exercise settlement → DOCUMENT_REQUEST auto-fulfill path (off by default).
          autoFulfillDocumentRequests: true
        });
        const buyer = new Peer({ listen: false, peersDb: null });
        const secret = 'sealed-secret-' + 'Z'.repeat(3000);
        seller._publishDocument('doc-seal', secret, 250);
        const meta = seller._getDocumentSealedMeta('doc-seal');
        assert.ok(meta && meta.paymentHashHex);

        let opened = null;
        let cipher = null;
        buyer.on('documentCiphertextReceived', (ev) => { cipher = ev; });
        buyer.on('documentReceived', (ev) => { opened = ev; });

        seller.connections['buyer:2'] = {
          _writeFabric: (buf) => buyer._handleFabricMessage(buf, { name: 'seller:2' }, null)
        };

        // Unpaid request path: ciphertext only.
        assert.ok(seller._sendP2pFileSendToPeer('doc-seal', 'buyer:2', { revealKey: false }));
        assert.ok(cipher && cipher.verified);
        assert.strictEqual(opened, null);
        assert.ok(!buyer._state.content.documents['doc-seal']);

        // Explicit revealKey (seller-side after settlement) unlocks.
        assert.ok(seller._sendP2pFileSendToPeer('doc-seal', 'buyer:2', { revealKey: true }));
        assert.ok(opened && opened.opened && opened.verified);
        assert.strictEqual(opened.buffer.toString('utf8'), secret);

        // A refused write (closed stream, legacy frame cap) is not a send, and no key follows it.
        let revealed = 0;
        seller.on('documentContentKeyRevealed', () => { revealed += 1; });
        seller.connections['buyer:legacy'] = { _writeFabric: () => false };
        assert.strictEqual(seller._sendP2pFileSendToPeer('doc-seal', 'buyer:legacy', { revealKey: true }), false);
        assert.strictEqual(revealed, 0);

        // DocumentRequest echoing public paymentHash alone must not unlock.
        const buyer2 = new Peer({ listen: false, peersDb: null });
        let opened2 = null;
        buyer2.on('documentReceived', (ev) => { opened2 = ev; });
        seller.connections['buyer:3'] = {
          _writeFabric: (buf) => buyer2._handleFabricMessage(buf, { name: 'seller:3' }, null)
        };
        const echoReq = Message.fromLegacyBody('DocumentRequest', {
          document: 'doc-seal',
          contentHashHex: meta.paymentHashHex
        });
        echoReq.signWithKey(buyer2.key);
        seller._handleFabricMessage(echoReq.toBuffer(), { name: 'buyer:3' }, null);
        assert.strictEqual(opened2, null);

        // After authorizeDocumentKeyReveal, matching request unlocks via auto-fulfill.
        const buyer3 = new Peer({ listen: false, peersDb: null });
        let opened3 = null;
        buyer3.on('documentReceived', (ev) => { opened3 = ev; });
        seller.connections['buyer:4'] = {
          _writeFabric: (buf) => buyer3._handleFabricMessage(buf, { name: 'seller:4' }, null)
        };
        const auth = seller.authorizeDocumentKeyReveal({
          documentId: 'doc-seal',
          contentHashHex: meta.paymentHashHex,
          settlementId: 'test-settlement'
        });
        assert.ok(auth.ok, auth.error);
        const okReq = Message.fromLegacyBody('DocumentRequest', {
          document: 'doc-seal',
          contentHashHex: meta.paymentHashHex
        });
        okReq.signWithKey(buyer3.key);
        seller._handleFabricMessage(okReq.toBuffer(), { name: 'buyer:4' }, null);
        assert.ok(opened3 && opened3.opened);
        assert.strictEqual(opened3.buffer.toString('utf8'), secret);
      });
      it('junk DocumentContentKeyReveal cannot burn sealed open slot', function () {
        const {
          prepareSealedSale,
          buildKeyRevealMessage,
          KEY_REVEAL_TYPE
        } = require('../types/document');
        const buyer = new Peer({ listen: false, peersDb: null });
        const attacker = new Key();
        const seller = new Key();
        const sale = prepareSealedSale(Buffer.from('cooperative-secret', 'utf8'));
        const docId = 'doc-reveal-dos';
        buyer.pendingSealedDeliveries[docId] = {
          ciphertext: sale.ciphertext,
          merkleRootHex: 'aa'.repeat(32),
          paymentHashHex: sale.paymentHashHex,
          iv: sale.encryption.iv,
          plaintextSha256: sale.plaintextSha256,
          origin: { name: 'seller' },
          updated: Date.now()
        };

        let opened = null;
        let warned = 0;
        buyer.on('documentReceived', (ev) => { opened = ev; });
        buyer.on('warning', (msg) => {
          if (/DocumentContentKeyReveal rejected/i.test(String(msg))) warned++;
        });

        // Attacker echoes public paymentHash with a wrong key — must not claim the slot.
        const junkBody = {
          type: KEY_REVEAL_TYPE,
          object: {
            documentId: docId,
            keyHex: '00'.repeat(32),
            paymentHashHex: sale.paymentHashHex
          }
        };
        const junkMsg = Message.fromLegacyBody('DOCUMENT_KEY_REVEAL', junkBody).signWithKey(attacker);
        buyer._handleFabricMessage(junkMsg.toBuffer(), { name: 'attacker:1' }, null);
        assert.ok(warned >= 1);
        assert.strictEqual(opened, null);
        assert.ok(buyer.pendingSealedDeliveries[docId]);
        const logicKey = buyer._logicalRegistrationKey('DocumentContentKeyReveal', junkBody.object);
        assert.strictEqual(logicKey, null);

        // Seller's real reveal still opens.
        const good = buildKeyRevealMessage({
          documentId: docId,
          keyHex: sale.keyHex,
          paymentHashHex: sale.paymentHashHex,
          iv: sale.encryption.iv,
          plaintextSha256: sale.plaintextSha256
        });
        const goodMsg = Message.fromLegacyBody('DOCUMENT_KEY_REVEAL', good).signWithKey(seller);
        buyer._handleFabricMessage(goodMsg.toBuffer(), { name: 'seller:1' }, null);
        assert.ok(opened && opened.opened);
        assert.strictEqual(opened.buffer.toString('utf8'), 'cooperative-secret');
        assert.ok(!buyer.pendingSealedDeliveries[docId]);
      });
      it('DOCUMENT_REQUEST queues pending when autoFulfillDocumentRequests is false', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          autoFulfillDocumentRequests: false
        });
        peer._state.content.documents = { 'doc-consent': 'secret' };
        let written = null;
        let pending = null;
        peer.connections['buyer:1'] = {
          _writeFabric: (buf) => { written = buf; }
        };
        peer.on('documentRequestPending', (row) => { pending = row; });
        const msg = Message.fromLegacyBody('DocumentRequest', { document: 'doc-consent' });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'buyer:1' }, null);
        assert.strictEqual(written, null);
        assert.ok(pending && pending.key);
        assert.strictEqual(pending.documentId, 'doc-consent');
        assert.strictEqual(peer.listPendingDocumentRequests().length, 1);

        const approved = peer.approveDocumentRequest(pending.key);
        assert.strictEqual(approved.ok, true);
        assert.ok(written && written.length);
        const back = Message.fromBuffer(written);
        assert.strictEqual(back.type, 'P2P_FILE_SEND');
        assert.strictEqual(peer.listPendingDocumentRequests().length, 0);
      });
      it('denyDocumentRequest drops pending without sending file', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          autoFulfillDocumentRequests: false
        });
        peer._state.content.documents = { 'doc-deny': 'x' };
        let writes = 0;
        peer.connections['buyer:2'] = {
          _writeFabric: () => { writes++; }
        };
        const msg = Message.fromLegacyBody('DocumentRequest', { document: 'doc-deny' });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'buyer:2' }, null);
        const key = peer.listPendingDocumentRequests()[0].key;
        const denied = peer.denyDocumentRequest(key);
        assert.strictEqual(denied.ok, true);
        assert.strictEqual(writes, 0);
        assert.strictEqual(peer.listPendingDocumentRequests().length, 0);
      });
      it('requestPeerInventory writes P2P_INVENTORY_REQUEST', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let written = null;
        peer.connections['seller:7'] = {
          _writeFabric: (buf) => { written = buf; }
        };
        assert.strictEqual(peer.requestPeerInventory('seller:7', { kind: 'documents' }), true);
        const back = Message.fromBuffer(written);
        assert.strictEqual(back.type, 'P2P_INVENTORY_REQUEST');
        const body = sentBody(back);
        assert.strictEqual(body.kind, 'documents');
      });
      it('requestDocument directs DocumentRequest to one peer', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let written = null;
        peer.connections['seller:3'] = {
          _writeFabric: (buf) => { written = buf; }
        };
        assert.strictEqual(peer.requestDocument('abc', 'seller:3'), true);
        const back = Message.fromBuffer(written);
        assert.ok(back.type === 'DocumentRequest' || back.type === 'DOCUMENT_REQUEST');
        assert.strictEqual(sentBody(back).document, 'abc');
      });
      it('private relay rewrites budgeted DocumentRequest instead of bit-identical forward', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          relayPrivateDocumentRequests: true,
          documentRelayFeeSats: 10,
          documentRelayMaxHops: 4
        });
        let relayedIdentical = 0;
        let broadcastCalls = 0;
        peer.relayFrom = () => { relayedIdentical++; };
        peer.broadcast = () => { broadcastCalls++; };
        const outs = [];
        peer.connections['seller:next'] = {
          _writeFabric: (buf) => { outs.push(buf); }
        };
        peer.connections['buyer:1'] = {
          _writeFabric: () => { throw new Error('must not bounce rewrite to origin'); }
        };
        const msg = Message.fromLegacyBody('DocumentRequest', {
          document: 'missing-doc',
          maxSats: 100,
          relayHop: 3,
          routeId: 'aabbccdd'
        });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'buyer:1' }, null);
        assert.strictEqual(relayedIdentical, 0);
        assert.strictEqual(broadcastCalls, 0, 'private relay must not mesh-broadcast');
        assert.strictEqual(outs.length, 1);
        const body = sentBody(Message.fromBuffer(outs[0]));
        assert.strictEqual(body.document, 'missing-doc');
        assert.strictEqual(body.maxSats, 90);
        assert.strictEqual(body.relayHop, 2);
        assert.ok(body.routeId);
        assert.notStrictEqual(body.routeId, 'aabbccdd');
      });
      it('private relay honors nextPeer for a single directed hop', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          relayPrivateDocumentRequests: true,
          documentRelayFeeSats: 5,
          documentRelayMaxHops: 4
        });
        const outs = { a: 0, b: 0 };
        peer.connections['peer:a'] = { _writeFabric: () => { outs.a++; } };
        peer.connections['peer:b'] = { _writeFabric: () => { outs.b++; } };
        const msg = Message.fromLegacyBody('DocumentRequest', {
          document: 'missing-doc',
          maxSats: 50,
          relayHop: 2,
          nextPeer: 'peer:b'
        });
        msg.signWithKey(peer.key);
        peer._handleFabricMessage(msg.toBuffer(), { name: 'buyer:9' }, null);
        assert.strictEqual(outs.a, 0);
        assert.strictEqual(outs.b, 1);
      });
      it('authorizeDocumentKeyReveal requires settlementId or txid', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const missing = peer.authorizeDocumentKeyReveal({
          documentId: 'd1',
          contentHashHex: 'ab'.repeat(32)
        });
        assert.strictEqual(missing.ok, false);
        assert.match(missing.error, /settlementId or txid/);
        const ok = peer.authorizeDocumentKeyReveal({
          documentId: 'd1',
          contentHashHex: 'ab'.repeat(32),
          settlementId: 's1'
        });
        assert.strictEqual(ok.ok, true);
      });
      it('forceReveal is ignored unless allowForceDocumentKeyReveal is set', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          autoFulfillDocumentRequests: false,
          allowForceDocumentKeyReveal: false,
          sealPricedDocuments: true
        });
        peer._publishDocument('doc-force', 'secret-force', 50);
        const meta = peer._getDocumentSealedMeta('doc-force');
        assert.ok(meta && meta.paymentHashHex);
        const pending = peer._queuePendingDocumentRequest('doc-force', { name: 'buyer:f' }, {
          document: 'doc-force',
          contentHashHex: meta.paymentHashHex
        });
        peer.connections['buyer:f'] = { _writeFabric: () => {} };
        assert.strictEqual(
          peer._mayRevealDocumentContentKey('doc-force', meta.paymentHashHex, {
            contentHashHex: meta.paymentHashHex
          }, { forceReveal: true }),
          false
        );
        peer.settings.allowForceDocumentKeyReveal = true;
        assert.strictEqual(
          peer._mayRevealDocumentContentKey('doc-force', meta.paymentHashHex, {
            contentHashHex: meta.paymentHashHex
          }, { forceReveal: true }),
          true
        );
        assert.ok(pending.key);
      });
    });

    describe('_handleGenericMessage', function () {
      it('emits debug for unhandled generic type', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('debug', (m) => {
          assert.strictEqual(m, 'Unhandled Generic Message: UNKNOWN_TYPE');
          assert.ok(!String(m).includes('pad'), 'must not include generic body fields');
          done();
        });
        peer._handleGenericMessage({ type: 'UNKNOWN_TYPE', object: { pad: 'x'.repeat(2048) } }, { name: 'o' });
      });
      it('coerces numeric opcode 98 to P2P_PEERING_OFFER', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('peeringOffer', (ev) => {
          assert.strictEqual(ev.message.type, 'P2P_PEERING_OFFER');
          done();
        });
        peer._handleGenericMessage({
          type: 98,
          object: { host: '10.1.2.3', port: 7777, transport: 'fabric' }
        }, { name: '9.9.9.9:1' });
      });
      it('reads flat JSON peering offers (type 98 + host/port on the outer object)', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          constraints: { peers: { max: 32 } }
        });
        peer._handleGenericMessage({
          type: 98,
          host: '198.51.100.56',
          port: 7777,
          transport: 'fabric'
        }, { name: '9.9.9.9:2' });
        assert.ok(peer.candidates.some((c) => c.host === '198.51.100.56' && Number(c.port) === 7777));
      });
      it('derived-key debug summary uses Key.pubkey not settings.public', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const derived = peer.identity.key.derive("m/7777'/7778'/0'/0/0");
        assert.ok(derived.pubkey && derived.pubkey.length >= 66);
        assert.ok(derived.settings.public == null || derived.settings.public === '');
        const summary = Peer.debugDerivedPublicSummary(derived);
        assert.notStrictEqual(summary, '(no public key)');
        assert.ok(summary.includes('…') || summary.length <= 28);
      });
      it('emits warning on broken JSON body in Fabric message path', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const msg = Message.fromVector(['P2P_BASE_MESSAGE', 'not json']);
        msg.signWithKey(peer.key);
        peer.once('warning', (m) => {
          assert.ok(/Generic message parse failed/.test(m));
          done();
        });
        peer._handleFabricMessage(msg.toBuffer(), { name: 'o' });
      });
      it('emits inventory for INVENTORY_REQUEST', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('inventory', (ev) => {
          assert.ok(ev.message);
          assert.ok(ev.origin);
          done();
        });
        peer._handleGenericMessage({ type: 'INVENTORY_REQUEST', object: {}, message: {}, origin: {} }, { name: 'o' });
      });
      it('normalizes FABRIC_DOCUMENT_OFFER envelope to INVENTORY_REQUEST', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('inventory', (ev) => {
          assert.strictEqual(ev.message.type, 'INVENTORY_REQUEST');
          done();
        });
        peer._handleGenericMessage({ type: 'FABRIC_DOCUMENT_OFFER', object: {}, message: {}, origin: {} }, { name: 'o' });
      });
      it('normalizes FABRIC_DOCUMENT_OFFER_RESPONSE envelope to INVENTORY_RESPONSE', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('inventoryResponse', (ev) => {
          assert.strictEqual(ev.message.type, 'INVENTORY_RESPONSE');
          done();
        });
        peer._handleGenericMessage({ type: 'FABRIC_DOCUMENT_OFFER_RESPONSE', object: { kind: 'documents', items: [] } }, { name: 'o' });
      });
      it('serveLocalDocumentInventory sends INVENTORY_RESPONSE for offerBtc requests', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true });
        peer._state.content.documents = { doca: 'hello' };
        peer._state.content.documentRates = { doca: 1000 };
        let written = null;
        peer.connections['127.0.0.1:11'] = {
          _writeFabric: (b) => { written = b; }
        };
        peer._handleGenericMessage({
          type: 'INVENTORY_REQUEST',
          object: { offerBtc: true, maxSats: 500_000 }
        }, { name: '127.0.0.1:11' });
        assert.ok(written && written.length);
        const back = Message.fromBuffer(written);
        const inner = sentBody(back);
        assert.strictEqual(back.type, 'P2P_INVENTORY_RESPONSE');
        assert.strictEqual(inner.kind, 'documents');
        assert.strictEqual(inner.items.length, 1);
        assert.strictEqual(inner.items[0].id, 'doca');
        assert.strictEqual(inner.items[0].rateSats, 1000);
        assert.ok(/^[0-9a-f]{64}$/.test(inner.items[0].contentHash));
      });
      it('serveLocalDocumentInventory skips items above maxSats', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true });
        peer._state.content.documents = { cheap: 'a', pricey: 'b' };
        peer._state.content.documentRates = { cheap: 100, pricey: 999_999 };
        const items = [];
        peer.connections['127.0.0.1:12'] = {
          _writeFabric: (b) => {
            const inner = sentBody(Message.fromBuffer(b));
            items.push(...(inner.items || []));
          }
        };
        peer._handleGenericMessage({
          type: 'INVENTORY_REQUEST',
          object: { offerBtc: true, maxSats: 500 }
        }, { name: '127.0.0.1:12' });
        assert.strictEqual(items.length, 1);
        assert.strictEqual(items[0].id, 'cheap');
      });
      it('serveLocalDocumentInventory does not respond without offerBtc', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true });
        peer._state.content.documents = { x: 'y' };
        let writes = 0;
        peer.connections['127.0.0.1:13'] = {
          _writeFabric: () => { writes++; }
        };
        peer._handleGenericMessage({
          type: 'INVENTORY_REQUEST',
          object: {}
        }, { name: '127.0.0.1:13' });
        assert.strictEqual(writes, 0);
      });
      it('serveLocalDocumentInventory responds to Hub-style kind:documents catalog requests', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true });
        peer._state.content.documents = { catdoc: 'hello catalog' };
        let written = null;
        peer.connections['127.0.0.1:14'] = {
          _writeFabric: (b) => { written = b; }
        };
        peer._handleGenericMessage({
          type: 'INVENTORY_REQUEST',
          object: { kind: 'documents', created: Date.now() }
        }, { name: '127.0.0.1:14' });
        assert.ok(written && written.length);
        const back = Message.fromBuffer(written);
        const inner = sentBody(back);
        assert.strictEqual(inner.kind, 'documents');
        assert.strictEqual(inner.items.length, 1);
        assert.strictEqual(inner.items[0].id, 'catdoc');
        assert.strictEqual(inner.items[0].published, true);
      });
      it('serveLocalDocumentInventory leaves out documents the catalog marks unpublished', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true });
        peer._state.content.documents = { listed: 'for sale', bought: 'kept private' };
        peer._state.content.collections = {
          documents: { listed: { published: true, purchasePriceSats: 900 }, bought: { published: false } }
        };
        let written = null;
        peer.connections['127.0.0.1:15'] = { _writeFabric: (b) => { written = b; } };
        peer._handleGenericMessage({
          type: 'INVENTORY_REQUEST',
          object: { kind: 'documents', created: Date.now() }
        }, { name: '127.0.0.1:15' });
        const inner = sentBody(Message.fromBuffer(written));
        assert.deepStrictEqual(inner.items.map((item) => item.id), ['listed']);
      });
      it('relayInventoryRequest relays offerBtc INVENTORY_REQUEST when no local items', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true, relayInventoryRequest: true });
        peer._state.content.documents = {};
        let relayed = null;
        peer.relayFrom = function (_origin, message) { relayed = message; };
        const payload = { type: 'INVENTORY_REQUEST', object: { offerBtc: true, maxSats: 1e6 } };
        const wire = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(payload)]);
        wire.signWithKey(peer.key);
        const originalInner = wire.toBuffer();
        peer._handleGenericMessage(payload, { name: 'req:1' }, null, wire);
        assert.ok(relayed);
        // Forward original AMP bytes bit-identical (no hop re-sign / P2P_RELAY wrap).
        assert.ok(relayed.toBuffer().equals(originalInner));
        assert.strictEqual(relayed.type, 'P2P_BASE_MESSAGE');
      });
      it('relayInventoryRequest does not relay when local inventory responds', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true, relayInventoryRequest: true });
        peer._state.content.documents = { a: 'x' };
        peer._state.content.documentRates = { a: 1 };
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const payload = { type: 'INVENTORY_REQUEST', object: { offerBtc: true, maxSats: 1e6 } };
        const wire = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(payload)]);
        wire.signWithKey(peer.key);
        peer.connections['req:2'] = { _writeFabric: () => {} };
        peer._handleGenericMessage(payload, { name: 'req:2' }, null, wire);
        assert.strictEqual(relays, 0);
      });
      it('relayInventoryRequest does not relay INVENTORY_REQUEST without offerBtc', function () {
        const peer = new Peer({ listen: false, peersDb: null, serveLocalDocumentInventory: true, relayInventoryRequest: true });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const payload = { type: 'INVENTORY_REQUEST', object: { maxSats: 1 } };
        const wire = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(payload)]);
        wire.signWithKey(peer.key);
        peer._handleGenericMessage(payload, { name: 'req:3' }, null, wire);
        assert.strictEqual(relays, 0);
      });
      it('relayInventoryResponse relays INVENTORY_RESPONSE wire to other peers', function () {
        const peer = new Peer({ listen: false, peersDb: null, relayInventoryResponse: true });
        let relayed = null;
        peer.relayFrom = function (_origin, message) { relayed = message; };
        const payload = {
          type: 'INVENTORY_RESPONSE',
          object: { items: [{ id: 'd', rateSats: 0, contentHash: 'a'.repeat(64), network: 'bitcoin' }] }
        };
        const wire = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(payload)]);
        wire.signWithKey(peer.key);
        const originalInner = wire.toBuffer();
        peer._handleGenericMessage(payload, { name: 'from:peer' }, null, wire);
        assert.ok(relayed);
        assert.ok(relayed.toBuffer().equals(originalInner));
        assert.strictEqual(relayed.type, 'P2P_BASE_MESSAGE');
      });
      it('sendDocumentFileToPeer sends P2P_FILE_SEND when document is held', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer._state.content.documents = { d1: 'zz' };
        let written = null;
        peer.connections['p1'] = {
          _writeFabric: (b) => { written = b; }
        };
        assert.strictEqual(peer.sendDocumentFileToPeer('d1', 'p1'), true);
        const wire = Message.fromBuffer(written);
        const inner = Message.tryParseLegacyBody(wire).value;
        assert.strictEqual(wire.type, 'P2P_FILE_SEND');
        assert.strictEqual(inner.name, 'd1');
        assert.strictEqual(Buffer.from(inner.body, 'base64').toString('utf8'), 'zz');
      });
      it('_announceLocalDocumentsToPeer writes canonical + pricing buffers per document', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer._state.content.documents = { doc1: 'a', doc2: 'bb' };
        peer._state.content.documentRates = { doc1: 500, doc2: 0 };
        const writes = [];
        peer.connections['peerZ'] = {
          _writeFabric: (b) => writes.push(b)
        };
        peer._announceLocalDocumentsToPeer('peerZ');
        assert.strictEqual(writes.length, 3);
        assert.strictEqual(Message.fromBuffer(writes[0]).type, 'DOCUMENT_PUBLISH');
        assert.strictEqual(Message.fromBuffer(writes[1]).type, 'P2P_DOCUMENT_PUBLISH');
        assert.strictEqual(Message.fromBuffer(writes[2]).type, 'DOCUMENT_PUBLISH');
      });
      it('handles P2P_STATE_ANNOUNCE', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('debug', (m) => {
          assert.ok(/state_announce/.test(m));
          done();
        });
        peer._handleGenericMessage({ type: 'P2P_STATE_ANNOUNCE', object: { state: {} } }, { name: 'o' });
      });
      it('handles P2P_PEER_ANNOUNCE and pushes candidate', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('debug', () => done());
        peer._handleGenericMessage({ type: 'P2P_PEER_ANNOUNCE', object: { host: '127.0.0.1', port: 7777 } }, { name: 'o' });
        assert.ok(peer.candidates.length >= 1);
      });
      it('P2P_PEER_GOSSIP dedupes logical payload (no relay amplification)', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:1' };
        const body = { type: 'P2P_PEER_GOSSIP', object: { host: '1.2.3.4', port: 9000 } };
        const wire = Message.fromLegacyBody('P2P_PEER_GOSSIP', body.object).signWithKey(peer.key);
        peer._handleGenericMessage(body, origin, null, wire);
        peer._handleGenericMessage({ ...body, object: { ...body.object } }, origin, null, wire);
        assert.strictEqual(relays, 1);
      });
      it('P2P_PEER_GOSSIP does not relay when gossipHop is 0', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:2' };
        const object = { host: '5.6.7.8', port: 1, gossipHop: 0 };
        const wire = Message.fromLegacyBody('P2P_PEER_GOSSIP', object).signWithKey(peer.key);
        peer._handleGenericMessage({
          type: 'P2P_PEER_GOSSIP',
          object
        }, origin, null, wire);
        assert.strictEqual(relays, 0);
      });
      it('P2P_PEER_GOSSIP rate-limits relays per origin', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          gossip: { maxRelaysPerOriginPerMinute: 2 }
        });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:3' };
        for (let i = 0; i < 4; i++) {
          const object = { host: '9.8.7.6', port: 7000 + i };
          const wire = Message.fromLegacyBody('P2P_PEER_GOSSIP', object).signWithKey(peer.key);
          peer._handleGenericMessage({
            type: 'P2P_PEER_GOSSIP',
            object
          }, origin, null, wire);
        }
        assert.strictEqual(relays, 2);
      });
      it('P2P_PEERING_OFFER dedupes logical payload (no relay amplification)', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:4' };
        const body = {
          type: 'P2P_PEERING_OFFER',
          object: { host: '1.2.3.4', port: 9000, transport: 'fabric' }
        };
        const wire = Message.fromLegacyBody('P2P_PEERING_OFFER', body.object).signWithKey(peer.key);
        peer._handleGenericMessage(body, origin, null, wire);
        peer._handleGenericMessage({ ...body, object: { ...body.object } }, origin, null, wire);
        assert.strictEqual(relays, 1);
      });
      it('P2P_PEERING_OFFER does not relay when peeringHop is 0', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:5' };
        const object = { host: '5.6.7.8', port: 1, transport: 'fabric', peeringHop: 0 };
        const wire = Message.fromLegacyBody('P2P_PEERING_OFFER', object).signWithKey(peer.key);
        peer._handleGenericMessage({
          type: 'P2P_PEERING_OFFER',
          object
        }, origin, null, wire);
        assert.strictEqual(relays, 0);
      });
      it('P2P_PEERING_OFFER rate-limits relays per origin', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          peering: { maxRelaysPerOriginPerMinute: 2 }
        });
        let relays = 0;
        peer.relayFrom = function () { relays++; };
        const origin = { name: '127.0.0.1:6' };
        for (let i = 0; i < 4; i++) {
          const object = { host: '9.8.7.6', port: 7000 + i, transport: 'fabric' };
          const wire = Message.fromLegacyBody('P2P_PEERING_OFFER', object).signWithKey(peer.key);
          peer._handleGenericMessage({
            type: 'P2P_PEERING_OFFER',
            object
          }, origin, null, wire);
        }
        assert.strictEqual(relays, 2);
      });
      it('P2P_PEERING_OFFER caps and dedupes candidate queue', function () {
        const peer = new Peer({
          listen: false,
          peersDb: null,
          constraints: { peers: { max: 32 } },
          peering: { maxCandidates: 2 }
        });
        peer._handleGenericMessage({
          type: 'P2P_PEERING_OFFER',
          object: { host: '10.0.0.1', port: 1, transport: 'fabric' }
        }, { name: '127.0.0.1:7' });
        peer._handleGenericMessage({
          type: 'P2P_PEERING_OFFER',
          object: { host: '10.0.0.2', port: 2, transport: 'fabric' }
        }, { name: '127.0.0.1:8' });
        peer._handleGenericMessage({
          type: 'P2P_PEERING_OFFER',
          object: { host: '10.0.0.3', port: 3, transport: 'fabric' }
        }, { name: '127.0.0.1:9' });
        assert.strictEqual(peer.candidates.length, 2);
        assert.ok(peer.candidates.some((c) => c.host === '10.0.0.2'));
        assert.ok(peer.candidates.some((c) => c.host === '10.0.0.3'));
        peer._handleGenericMessage({
          type: 'P2P_PEERING_OFFER',
          object: { host: '10.0.0.2', port: 2, transport: 'fabric' }
        }, { name: '127.0.0.1:10' });
        assert.strictEqual(peer.candidates.length, 2);
      });
      it('emits file for P2P_FILE_SEND', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('file', (ev) => {
          assert.ok(ev.message);
          assert.strictEqual(ev.origin.name, 'o');
          done();
        });
        peer._handleGenericMessage({ type: 'P2P_FILE_SEND', object: {} }, { name: 'o' });
      });
      it('registers contract on CONTRACT_PUBLISH', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('contractset', () => done());
        peer._handleGenericMessage({ type: 'CONTRACT_PUBLISH', object: { id: 'c1', state: {} } }, { name: 'o' });
      });
      it('applies patch on CONTRACT_MESSAGE', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const publisher = new Key();
        const pub = String(publisher.pubkey).toLowerCase();
        peer._state.content.contracts = { c1: { value: 1 } };
        peer._mergeContractPatchAllowList('c1', { parties: [pub] }, pub);
        peer.once('commit', () => {
          assert.strictEqual(peer._state.content.contracts.c1.value, 2);
          done();
        });
        peer._handleGenericMessage({
          type: 'CONTRACT_MESSAGE',
          actor: { publicKey: pub },
          object: { contract: 'c1', ops: [{ op: 'replace', path: '/value', value: 2 }] }
        }, { name: 'o' });
      });
      it('rejects CONTRACT_MESSAGE ops from non-party signers', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const owner = new Key();
        const attacker = new Key();
        const ownerPub = String(owner.pubkey).toLowerCase();
        peer._state.content.contracts = { c1: { value: 1 } };
        peer._mergeContractPatchAllowList('c1', { parties: [ownerPub] }, ownerPub);
        peer.once('warning', (msg) => {
          assert.ok(String(msg).includes('allow-list'));
          assert.strictEqual(peer._state.content.contracts.c1.value, 1);
          done();
        });
        peer._handleGenericMessage({
          type: 'CONTRACT_MESSAGE',
          actor: { publicKey: String(attacker.pubkey).toLowerCase() },
          object: { contract: 'c1', ops: [{ op: 'replace', path: '/value', value: 99 }] }
        }, { name: 'o' });
      });
      it('CONTRACT_PUBLISH republish does not merge attacker into patch allow-list', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const owner = new Key();
        const attacker = new Key();
        const ownerPub = String(owner.pubkey).toLowerCase();
        const attackerPub = String(attacker.pubkey).toLowerCase();
        // Identical body required so Actor.id matches (content-addressed).
        const definition = {
          id: 'republish-contract',
          state: { value: 1 },
          parties: [ownerPub]
        };

        peer._registerContract(definition, ownerPub);
        const contractId = Object.keys(peer.contracts)[0];
        assert.ok(contractId);
        assert.ok(peer._signerMayPatchContract(contractId, ownerPub));
        assert.strictEqual(peer._signerMayPatchContract(contractId, attackerPub), false);

        // Replay identical body with attacker as wire signer only.
        assert.strictEqual(peer._registerContract(definition, attackerPub), true);

        assert.strictEqual(
          peer._signerMayPatchContract(contractId, attackerPub),
          false,
          'republish must not grant patch rights to a new wire signer'
        );
        assert.ok(peer._signerMayPatchContract(contractId, ownerPub));

        // CONTRACT_MESSAGE from attacker must still be rejected.
        let warned = false;
        peer.once('warning', (msg) => {
          warned = /allow-list/i.test(String(msg));
        });
        peer._handleGenericMessage({
          type: 'CONTRACT_MESSAGE',
          actor: { publicKey: attackerPub },
          object: {
            contract: contractId,
            ops: [{ op: 'replace', path: '/value', value: 99 }]
          }
        }, { name: 'attacker' });
        assert.ok(warned);
        assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
      });
      it('CONTRACT_PUBLISH Beacon/ARC members.signers rejects non-validator front-run', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const { beaconContractDefinition } = require('../types/beacon');
        const owner = new Key();
        const attacker = new Key();
        const ownerPub = String(owner.pubkey).toLowerCase();
        const attackerPub = String(attacker.pubkey).toLowerCase();
        const definition = beaconContractDefinition({
          validators: [ownerPub],
          threshold: 1,
          publisher: ownerPub
        });

        assert.strictEqual(peer._registerContract(definition, attackerPub), false);
        assert.strictEqual(Object.keys(peer.contracts).length, 0);
        assert.strictEqual(peer._registerContract(definition, ownerPub), true);
        const contractId = Object.keys(peer.contracts)[0];
        assert.ok(peer._signerMayPatchContract(contractId, ownerPub));
        assert.strictEqual(peer._signerMayPatchContract(contractId, attackerPub), false);
      });

      it('CONTRACT_PUBLISH front-run by non-party does not register or burn logical slot', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const Message = require('../types/message');
        const owner = new Key();
        const attacker = new Key();
        const ownerPub = String(owner.pubkey).toLowerCase();
        const attackerPub = String(attacker.pubkey).toLowerCase();
        const definition = {
          id: 'front-run-contract',
          state: { value: 1 },
          parties: [ownerPub]
        };

        // Attacker broadcasts identical body first — must be rejected.
        assert.strictEqual(peer._registerContract(definition, attackerPub), false);
        assert.strictEqual(Object.keys(peer.contracts).length, 0);

        const wireAttacker = Message.fromLegacyBody('CONTRACT_PUBLISH', definition)
          .signWithKey(attacker);
        let publishes = 0;
        peer.on('contract:publish', () => { publishes++; });
        peer._handleGenericMessage({
          type: 'CONTRACT_PUBLISH',
          actor: { publicKey: attackerPub },
          object: definition
        }, { name: 'attacker' }, null, wireAttacker);
        assert.strictEqual(publishes, 0);
        assert.strictEqual(Object.keys(peer.contracts).length, 0);

        // Victim still wins first registration (logical slot not burned).
        const wireOwner = Message.fromLegacyBody('CONTRACT_PUBLISH', definition)
          .signWithKey(owner);
        peer._handleGenericMessage({
          type: 'CONTRACT_PUBLISH',
          actor: { publicKey: ownerPub },
          object: definition
        }, { name: 'owner' }, null, wireOwner);
        assert.strictEqual(publishes, 1);
        const contractId = Object.keys(peer.contracts)[0];
        assert.ok(contractId);
        assert.ok(peer._signerMayPatchContract(contractId, ownerPub));
        assert.strictEqual(peer._signerMayPatchContract(contractId, attackerPub), false);

        // Wire signer alone (no parties) never grants patch rights.
        const orphan = { id: 'orphan-no-parties', state: { n: 0 } };
        assert.strictEqual(peer._registerContract(orphan, attackerPub), true);
        const orphanId = (new Actor(orphan)).id;
        assert.strictEqual(peer._signerMayPatchContract(orphanId, attackerPub), false);
      });
      it('CONTRACT_PUBLISH republish via generic handler keeps original allow-list', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const Key = require('../types/key');
        const owner = new Key();
        const attacker = new Key();
        const ownerPub = String(owner.pubkey).toLowerCase();
        const attackerPub = String(attacker.pubkey).toLowerCase();
        const definition = { id: 'republish-generic', state: { n: 0 }, parties: [ownerPub] };

        peer._handleGenericMessage({
          type: 'CONTRACT_PUBLISH',
          actor: { publicKey: ownerPub },
          object: definition
        }, { name: 'owner' });
        const contractId = Object.keys(peer.contracts)[0];
        const beforeSize = peer._contractPatchAllowList[contractId].size;

        peer._handleGenericMessage({
          type: 'CONTRACT_PUBLISH',
          actor: { publicKey: attackerPub },
          object: definition
        }, { name: 'attacker' });

        assert.strictEqual(peer._contractPatchAllowList[contractId].size, beforeSize);
        assert.strictEqual(peer._signerMayPatchContract(contractId, attackerPub), false);
        assert.ok(peer._signerMayPatchContract(contractId, ownerPub));
      });
    });

    describe('P2P handshake (SESSION_OFFER / SESSION_OPEN)', function () {
      it('on P2P_SESSION_OFFER from own Fabric key aborts without SESSION_OPEN', function () {
        const server = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9999';
        let replyBuffer = null;
        let selfEv = null;
        server.connections[connAddress] = {
          _writeFabric: (buf) => { replyBuffer = buf; },
          destroy: () => {}
        };
        server.on('peer:self', (ev) => { selfEv = ev; });

        const peerId = server.identity.id;
        const proof = server._sessionKeyProofMessage(peerId, server.key.pubkey, server.key.pubkey);
        const content = {
          type: 'P2P_SESSION_OFFER',
          actor: {
            id: peerId,
            pubkey: server.key.pubkey,
            parentPubkey: server.key.pubkey,
            parentSignature: server.key.signSchnorr(proof, SIGNING_TAGS.SESSION_KEY).toString('hex')
          },
          object: { challenge: 'selfloop' }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OFFER', content);
        msg.signWithKey(server.key);
        server._handleFabricMessage(msg.toBuffer(), { name: connAddress }, null);

        assert.strictEqual(replyBuffer, null, 'must not reply SESSION_OPEN to self');
        assert.ok(selfEv, 'emits peer:self');
        assert.strictEqual(selfEv.address, connAddress);
        assert.ok(!server.connections[connAddress], 'connection torn down');
        assert.ok(server._isSelfDialSuppressed(connAddress));
      });

      it('rejects malformed peering candidates and normalizes self-suppress to host:port', function () {
        const server = new Peer({ listen: false, peersDb: null });
        server._enqueuePeeringCandidate('', 7777);
        server._enqueuePeeringCandidate('127.0.0.1', NaN);
        server._enqueuePeeringCandidate('127.0.0.1', 0);
        server._enqueuePeeringCandidate('127.0.0.1', 70000);
        assert.strictEqual(server.candidates.length, 0);

        server._enqueuePeeringCandidate(' 127.0.0.1 ', 7777);
        assert.strictEqual(server.candidates.length, 1);
        assert.deepStrictEqual(server.candidates[0], { host: '127.0.0.1', port: 7777 });

        const ownHex = server._localFabricPubkeyHex();
        server._connect(`${ownHex}@192.0.2.10`);
        assert.ok(server._isSelfDialSuppressed('192.0.2.10:7777'));
        assert.ok(!server._isSelfDialSuppressed('192.0.2.10'));
      });

      it('does not self-suppress from an unverified advertised pubkey', function () {
        const server = new Peer({ listen: false, peersDb: null });
        const own = server._localFabricPubkeyHex();
        const attacker = new Key();
        server._enqueuePeeringCandidate('192.0.2.55', 7777, {
          pubkey: own,
          verifiedPubkey: attacker.pubkey
        });
        assert.strictEqual(server.candidates.length, 1);
        assert.ok(!server._isSelfDialSuppressed('192.0.2.55:7777'));

        server._enqueuePeeringCandidate('192.0.2.57', 7777, { pubkey: own });
        assert.ok(server.candidates.some((c) => c && c.host === '192.0.2.57'));
        assert.ok(!server._isSelfDialSuppressed('192.0.2.57:7777'));

        server._enqueuePeeringCandidate('192.0.2.56', 7777, {
          pubkey: own,
          verifiedPubkey: own
        });
        assert.ok(server._isSelfDialSuppressed('192.0.2.56:7777'));
        assert.ok(!server.candidates.some((c) => c && c.host === '192.0.2.56'));
      });

      it('_fillPeerSlots does not suppress from an advertised own pubkey', function () {
        const server = new Peer({ listen: false, peersDb: null, networking: false });
        const own = server._localFabricPubkeyHex();
        server.settings.constraints.peers.max = 8;
        server._enqueuePeeringCandidate('192.0.2.88', 7777, { pubkey: own });
        assert.strictEqual(server.candidates.length, 1);
        server._connect = () => {};
        server._fillPeerSlots();
        assert.ok(!server._isSelfDialSuppressed('192.0.2.88:7777'));
      });

      it('_fillPeerSlots suppresses when candidate.verifiedPubkey is our own', function () {
        const server = new Peer({ listen: false, peersDb: null, networking: false });
        const own = server._localFabricPubkeyHex();
        server.settings.constraints.peers.max = 8;
        server.candidates.push({
          host: '192.0.2.91',
          port: 7777,
          pubkey: own,
          verifiedPubkey: own
        });
        server._connect = () => {};
        server._fillPeerSlots();
        assert.ok(server._isSelfDialSuppressed('192.0.2.91:7777'));
      });

      it('_isTransientSocketError matches ECONNREFUSED without error.code', function () {
        const peer = new Peer({ listen: false, peersDb: null, networking: false });
        assert.strictEqual(peer._isTransientSocketError({ code: 'ECONNREFUSED' }), true);
        assert.strictEqual(peer._isTransientSocketError(new Error('connect ECONNREFUSED 65.21.231.149:7778')), true);
        assert.strictEqual(peer._isTransientSocketError(new Error('application protocol failure')), false);
      });

      it('records verifiedPubkey on queued third-party candidates', function () {
        const server = new Peer({ listen: false, peersDb: null });
        const attacker = new Key();
        server._enqueuePeeringCandidate('192.0.2.92', 7777, {
          pubkey: attacker.pubkey,
          verifiedPubkey: attacker.pubkey
        });
        assert.strictEqual(server.candidates.length, 1);
        assert.ok(/^[0-9a-f]{64}$/.test(server.candidates[0].verifiedPubkey));
        assert.ok(!server._isSelfDialSuppressed('192.0.2.92:7777'));
      });

      it('_verifyNOISE rejects when self-key normalization throws', function (done) {
        const server = new Peer({ listen: false, peersDb: null });
        const orig = server._isOwnFabricPubkey.bind(server);
        server._isOwnFabricPubkey = () => { throw new Error('boom'); };
        server._verifyNOISE(Buffer.alloc(32), Buffer.alloc(33, 1), Buffer.alloc(33, 2), (err, ok) => {
          server._isOwnFabricPubkey = orig;
          assert.ifError(err);
          assert.strictEqual(ok, false);
          done();
        });
      });

      it('on P2P_SESSION_OFFER registers peer, sets _addressToId, emits peer, and sends P2P_SESSION_OPEN via _writeFabric', function (done) {
        const server = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9999';
        const remoteKey = new Key();
        const remotePeerId = fabricIdOf(remoteKey);
        const remoteProof = server._sessionKeyProofMessage(remotePeerId, remoteKey.pubkey, remoteKey.pubkey);
        let replyBuffer = null;
        server.connections[connAddress] = {
          _fabricNoiseBinding: NOISE_SEEN,
          _writeFabric: (buf, socket) => { replyBuffer = buf; }
        };

        const content = {
          type: 'P2P_SESSION_OFFER',
          actor: {
            id: remotePeerId,
            pubkey: remoteKey.pubkey,
            parentPubkey: remoteKey.pubkey,
            parentSignature: remoteKey.signSchnorr(remoteProof, SIGNING_TAGS.SESSION_KEY).toString('hex')
          },
          object: { challenge: 'cafebabe', noiseBinding: NOISE_CLAIM }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OFFER', content);
        msg.signWithKey(remoteKey);
        const buf = msg.toBuffer();

        server.once('peer', (peer) => {
          assert.strictEqual(server._addressToId[connAddress], remotePeerId);
          assert.ok(server.peers[connAddress]);
          assert.ok(peer === server.peers[connAddress]);
          setImmediate(() => {
            assert.ok(Buffer.isBuffer(replyBuffer));
            const reply = Message.fromBuffer(replyBuffer);
            const replyContent = sentBody(reply);
            assert.strictEqual(replyContent.type, 'P2P_SESSION_OPEN');
            assert.strictEqual(replyContent.object.initiator, remotePeerId);
            assert.strictEqual(replyContent.object.counterparty, server.identity.id);
            assert.strictEqual(replyContent.object.solution, 'cafebabe');
            done();
          });
        });

        server._handleFabricMessage(buf, { name: connAddress }, null);
      });

      it('on P2P_SESSION_OFFER from same peerId at new address closes old connection and sends OPEN to new', function (done) {
        const server = new Peer({ listen: false, peersDb: null });
        const oldAddr = '127.0.0.1:8888';
        const newAddr = '127.0.0.1:9999';
        const remoteKey = new Key();
        const remotePeerId = fabricIdOf(remoteKey);
        const remoteProof = server._sessionKeyProofMessage(remotePeerId, remoteKey.pubkey, remoteKey.pubkey);
        let oldDestroyCalled = false;
        let replyBuffer = null;

        server.connections[oldAddr] = {
          _writeFabric: () => {},
          _keepalive: null,
          destroy: () => { oldDestroyCalled = true; }
        };
        server.peers[oldAddr] = { id: remotePeerId };
        server._addressToId = { [oldAddr]: remotePeerId };

        server.connections[newAddr] = {
          _fabricNoiseBinding: NOISE_SEEN,
          _writeFabric: (buf) => { replyBuffer = buf; }
        };

        const content = {
          type: 'P2P_SESSION_OFFER',
          actor: {
            id: remotePeerId,
            pubkey: remoteKey.pubkey,
            parentPubkey: remoteKey.pubkey,
            parentSignature: remoteKey.signSchnorr(remoteProof, SIGNING_TAGS.SESSION_KEY).toString('hex')
          },
          object: { challenge: 'challenge', noiseBinding: NOISE_CLAIM }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OFFER', content);
        msg.signWithKey(remoteKey);

        server.once('peer', () => {
          assert.strictEqual(oldDestroyCalled, true);
          assert.strictEqual(server.connections[oldAddr], undefined);
          assert.strictEqual(server._addressToId[newAddr], remotePeerId);
          setImmediate(() => {
            assert.ok(Buffer.isBuffer(replyBuffer), '_writeFabric should have been called with reply');
            done();
          });
        });

        server._handleFabricMessage(msg.toBuffer(), { name: newAddr }, null);
      });

      it('on P2P_SESSION_OPEN updates peers and _addressToId', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9999';
        const serverKey = new Key();
        const serverId = fabricIdOf(serverKey);
        const serverProof = peer._sessionKeyProofMessage(serverId, serverKey.pubkey, serverKey.pubkey);
        peer.connections[connAddress] = { _fabricNoiseBinding: NOISE_SEEN, _writeFabric: () => {} };

        const content = {
          type: 'P2P_SESSION_OPEN',
          actor: {
            id: serverId,
            pubkey: serverKey.pubkey,
            parentPubkey: serverKey.pubkey,
            parentSignature: serverKey.signSchnorr(serverProof, SIGNING_TAGS.SESSION_KEY).toString('hex')
          },
          object: {
            initiator: peer.identity.id,
            counterparty: serverId,
            solution: 'challenge',
            noiseBinding: NOISE_CLAIM
          }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OPEN', content);
        msg.signWithKey(peer.key);

        peer._handleGenericMessage(content, { name: connAddress }, null);

        assert.ok(peer.peers[connAddress]);
        assert.strictEqual(peer.peers[connAddress].id, serverId);
        assert.strictEqual(peer._addressToId[connAddress], serverId);
      });

      it('P2P_SESSION_OPEN via _handleFabricMessage updates peers and _addressToId', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9999';
        const serverKey = new Key();
        const serverId = fabricIdOf(serverKey);
        const serverProof = peer._sessionKeyProofMessage(serverId, serverKey.pubkey, serverKey.pubkey);
        peer.connections[connAddress] = { _fabricNoiseBinding: NOISE_SEEN, _writeFabric: () => {} };

        const content = {
          type: 'P2P_SESSION_OPEN',
          actor: {
            id: serverId,
            pubkey: serverKey.pubkey,
            parentPubkey: serverKey.pubkey,
            parentSignature: serverKey.signSchnorr(serverProof, SIGNING_TAGS.SESSION_KEY).toString('hex')
          },
          object: {
            initiator: peer.identity.id,
            counterparty: serverId,
            solution: 'challenge',
            noiseBinding: NOISE_CLAIM
          }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OPEN', content);
        msg.signWithKey(serverKey);

        peer._handleFabricMessage(msg.toBuffer(), { name: connAddress }, null);

        assert.strictEqual(peer.peers[connAddress].id, serverId);
        assert.strictEqual(peer._addressToId[connAddress], serverId);
      });

      it('refuses a session that claims another key\'s id, or names another counterparty', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9998';
        const victimId = fabricIdOf(new Key());
        const malloryKey = new Key();
        peer.connections[connAddress] = { _writeFabric: () => {} };
        const frame = (type, id, object) => {
          const proof = peer._sessionKeyProofMessage(id, malloryKey.pubkey, malloryKey.pubkey);
          const content = {
            type,
            actor: { id, pubkey: malloryKey.pubkey, parentPubkey: malloryKey.pubkey, parentSignature: malloryKey.signSchnorr(proof, SIGNING_TAGS.SESSION_KEY).toString('hex') },
            object
          };
          // Field layout: a JSON body of a session type is dropped before session validation.
          return Message.fromLegacyBody(type, content).signWithKey(malloryKey).toBuffer();
        };
        const sessions = [];
        const warnings = [];
        peer.on('peer:session', (s) => sessions.push(s));
        peer.on('warning', (w) => warnings.push(String(w)));
        peer._handleFabricMessage(frame('P2P_SESSION_OFFER', victimId, { challenge: 'cafebabe' }), { name: connAddress }, null);
        assert.ok(warnings.some((w) => /session-key:claimed id is not the parent key's id/.test(w)), `offer refused for its id: ${JSON.stringify(warnings)}`);
        // The refused offer banned that address; the OPEN arrives on another.
        const openAddress = '127.0.0.1:9997';
        peer.connections[openAddress] = { _writeFabric: () => {} };
        peer._handleFabricMessage(frame('P2P_SESSION_OPEN', fabricIdOf(malloryKey), { initiator: peer.identity.id, counterparty: victimId, solution: 'x' }), { name: openAddress }, null);
        assert.ok(warnings.some((w) => /session-key:counterparty is not the signer's id/.test(w)), `open refused for its counterparty: ${JSON.stringify(warnings)}`);
        assert.deepStrictEqual(sessions, []);
        assert.strictEqual(peer._addressToId[connAddress], undefined);
        assert.strictEqual(peer._addressToId[openAddress], undefined);
      });

      it('rejects and de-ranks P2P_SESSION_OFFER when key claim is unsigned', function () {
        const server = new Peer({ listen: false, peersDb: null });
        const connAddress = '127.0.0.1:9001';
        const remotePeerId = 'unsigned-offer-peer';
        const remoteKey = new Key();
        const warnings = [];
        server.on('warning', (w) => warnings.push(String(w)));
        server.connections[connAddress] = { _writeFabric: () => {} };
        server._state.peers = {
          [connAddress]: { id: connAddress, address: connAddress, score: 500 }
        };

        const content = {
          type: 'P2P_SESSION_OFFER',
          actor: {
            id: remotePeerId,
            pubkey: remoteKey.pubkey,
            parentPubkey: remoteKey.pubkey
            // parentSignature omitted on purpose (protocol violation)
          },
          object: { challenge: 'cafef00d' }
        };
        const msg = Message.fromLegacyBody('P2P_SESSION_OFFER', content);
        msg.signWithKey(remoteKey);
        server._handleFabricMessage(msg.toBuffer(), { name: connAddress }, null);

        assert.strictEqual(server._addressToId[connAddress], undefined);
        // Unified misbehavior path: session-key:* reason (was a dedicated "Session key violation" string).
        assert.ok(
          warnings.some((w) => /Misbehavior \(session-key:/i.test(w) || /session-key:missing/i.test(w)),
          `expected session-key misbehavior warning, got: ${JSON.stringify(warnings)}`
        );
        assert.ok((server._state.peers[connAddress] || {}).score < 500);
      });
    });

    describe('_writeFabric', function () {
      it('emits warning when stream closed or destroyed', function (done) {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.once('warning', (m) => {
          assert.ok(/closed or destroyed/.test(m));
          done();
        });
        const fakeStream = { encrypt: { writable: false, write: () => {} } };
        assert.strictEqual(peer._writeFabric(Buffer.from('x'), fakeStream), false);
      });

      it('returns false when encrypt.write throws EPIPE or ECONNRESET', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        const warnings = [];
        peer.on('warning', (m) => warnings.push(String(m)));
        const epipe = { encrypt: { writable: true, write () { const err = new Error('pipe'); err.code = 'EPIPE'; throw err; } } };
        assert.strictEqual(peer._writeFabric(Buffer.from('x'), epipe), false);
        const reset = { encrypt: { writable: true, write () { const err = new Error('reset'); err.code = 'ECONNRESET'; throw err; } } };
        assert.strictEqual(peer._writeFabric(Buffer.from('y'), reset), false);
        assert.ok(warnings.some((m) => /EPIPE/.test(m)));
        assert.ok(warnings.some((m) => /ECONNRESET/.test(m)));
      });

      it('returns true when encrypt.write accepts the frame', function () {
        const peer = new Peer({ listen: false, peersDb: null });
        let got = null;
        const fakeStream = {
          encrypt: {
            writable: true,
            write (buf) { got = buf; return true; }
          }
        };
        assert.strictEqual(peer._writeFabric(Buffer.from('ok'), fakeStream), true);
        assert.ok(Buffer.isBuffer(got));
      });
    });

    describe('stop', function () {
      it('handles server with address() null', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        await peer.stop();
        assert.strictEqual(peer._state.status, 'STOPPED');
      });
      it('rejects when server.close reports non-ERR_SERVER_NOT_RUNNING error', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.server.address = () => ({ address: '0.0.0.0', port: 7777 });
        peer.server.close = (cb) => cb(Object.assign(new Error('close failed'), { code: 'CUSTOM' }));
        await assert.rejects(() => peer.stop(), /close failed/);
      });
    });

    it('can receive a connection', function (done) {
      async function test () {
        const port = await getFreePort();
        const server = new Peer(Object.assign(
          { verbosity: 2 },
          NODEA,
          { listen: true, port, upnp: false, peers: [], networking: false, peersDb: null }
        ));
        const client = new Peer(Object.assign(
          { verbosity: 2 },
          NODEB,
          {
            listen: false,
            port: 0,
            upnp: false,
            peersDb: null,
            peers: [`${server.key.pubkey}@localhost:${port}`]
          }
        ));

        // Track peers for cleanup
        peers.push(server, client);

        async function handleClientMessage (msg) {
          console.log(`[TEST:SERVER] event "message" - <${typeof msg}>`, msg);
        }

        async function handleClientWarning (msg) {
          console.warn(`[TEST:SERVER] event "warning" - <${typeof msg}>`, msg);
        }

        async function handleClientError (msg) {
          console.error(`[TEST:SERVER] event "error" - <${typeof msg}>`, msg);
        }

        async function handleMessage (msg) {
          console.log(`[TEST:SERVER] event "message" - <${typeof msg}>`, msg);
        }

        async function handleWarning (msg) {
          console.warn(`[TEST:SERVER] event "warning" - <${typeof msg}>`, msg);
        }

        async function handleError (msg) {
          console.error(`[TEST:SERVER] event "error" - <${typeof msg}>`, msg);
        }

        if (settings.debug) {
          client.on('message', handleClientMessage);
          client.on('warning', handleClientWarning);
          client.on('error', handleClientError);
          server.on('message', handleMessage);
          server.on('warning', handleWarning);
          server.on('error', handleError);
        }

        server.on('peer', async function handlePeer (peer) {
          await client.stop();
          await server.stop();

          assert.ok(server);
          assert.ok(client);

          done();
        });

        await server.start();
        await client.start();
      }

      test();
    });

    it('emits peer:session on both sides of the handshake', async function () {
      this.timeout(20000);
      const port = await getFreePort();
      const server = new Peer(Object.assign(
        {},
        NODEA,
        { listen: true, port, upnp: false, peers: [], networking: false, peersDb: null }
      ));
      const client = new Peer(Object.assign(
        {},
        NODEB,
        {
          listen: false,
          port: 0,
          upnp: false,
          peersDb: null,
          peers: [`${server.key.pubkey}@localhost:${port}`]
        }
      ));
      peers.push(server, client);

      const sessionOn = (peer) => new Promise((resolve) => peer.once('peer:session', resolve));
      const serverSession = sessionOn(server);
      const clientSession = sessionOn(client);
      await server.start();
      await client.start();
      const [inbound, outbound] = await Promise.all([serverSession, clientSession]);
      // Close handlers drop `_addressToId` rows, so read them before stopping.
      const inboundId = server._addressToId[inbound.address];
      const outboundId = client._addressToId[outbound.address];
      await client.stop();
      await server.stop();

      assert.strictEqual(inbound.direction, 'inbound');
      assert.strictEqual(inbound.id, client.identity.id);
      assert.strictEqual(inboundId, client.identity.id);
      assert.ok(inbound.publicKey);
      assert.strictEqual(outbound.direction, 'outbound');
      assert.strictEqual(outbound.id, server.identity.id);
      assert.strictEqual(outboundId, server.identity.id);
      assert.ok(outbound.publicKey);
    });

    it('can recover a message', async function () {
      const port = await getFreePort();
      const peer = new Peer({ ...settings, port, peers: [], upnp: false, networking: false, peersDb: null });
      peers.push(peer);

      await peer.start();
      await peer.stop();

      assert.ok(peer);
    });

    describe('_loadPeerRegistry', function () {
      it('does nothing when peersDb is null', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        await peer._loadPeerRegistry();
        assert.ok(!peer._peersDb);
      });
      it('loads and migrates peer registry from db', async function () {
        const peer = new Peer({ listen: false, peersDb: null });
        peer.settings.peersDb = 'stores/test-peer-registry-load';
        peer._peersDb = {
          get: async (key) => key === 'peers' ? JSON.stringify({ '127.0.0.1:7777': { id: 'abc', address: '127.0.0.1:7777' } }) : null
        };
        await peer._loadPeerRegistry();
        assert.ok(peer._state.peers && (peer._state.peers.abc || peer._state.peers['127.0.0.1:7777']));
      });
    });

    describe('peer registry persistence guards', function () {
      it('skips scheduling registry save when stopping', async function () {
        const peer = new Peer({ ...settings, peersDb: 'stores/test-peers-guard-1', networking: false, listen: false });
        peer._state.status = 'STOPPING';
        peer._state.peers = { a: { id: 'a' } };

        let putCalls = 0;
        peer._peersDb = {
          status: 'open',
          put: async () => { putCalls++; }
        };

        peer._savePeerRegistry();
        await new Promise(resolve => setTimeout(resolve, 650));

        assert.strictEqual(putCalls, 0);
      });

      it('does not write when registry DB is not open', async function () {
        const peer = new Peer({ ...settings, peersDb: 'stores/test-peers-guard-2', networking: false, listen: false });
        peer._state.status = 'STARTED';
        peer._state.peers = { a: { id: 'a' } };

        let putCalls = 0;
        peer._peersDb = {
          status: 'closed',
          put: async () => { putCalls++; }
        };

        peer._savePeerRegistry();
        await new Promise(resolve => setTimeout(resolve, 650));

        assert.strictEqual(putCalls, 0);
      });

      it('suppresses transient "Database is not open" registry save errors', async function () {
        const peer = new Peer({ ...settings, peersDb: 'stores/test-peers-guard-3', networking: false, listen: false });
        peer._state.status = 'STARTED';
        peer._state.peers = { a: { id: 'a' } };

        const emittedErrors = [];
        peer.on('error', (msg) => emittedErrors.push(String(msg)));

        peer._peersDb = {
          status: 'open',
          put: async () => { throw new Error('Database is not open'); }
        };

        peer._savePeerRegistry();
        await new Promise(resolve => setTimeout(resolve, 650));

        assert.strictEqual(emittedErrors.length, 0);
      });
    });
  });
});

const {
  resolveFabricPeerInterface
} = require('../functions/fabricListenInterface');

describe('@fabric/core/functions/fabricListenInterface', function () {
  it('defaults to 0.0.0.0', function () {
    assert.strictEqual(resolveFabricPeerInterface({ env: {} }), '0.0.0.0');
  });

  it('prefers FABRIC_INTERFACE over FABRIC_PEER_INTERFACE and settings', function () {
    assert.strictEqual(resolveFabricPeerInterface({
      env: { FABRIC_INTERFACE: '65.21.231.149', FABRIC_PEER_INTERFACE: '1.2.3.4' },
      interface: '9.9.9.9'
    }), '65.21.231.149');
  });

  it('falls back to FABRIC_PEER_INTERFACE when FABRIC_INTERFACE is empty', function () {
    assert.strictEqual(resolveFabricPeerInterface({
      env: { FABRIC_INTERFACE: '  ', FABRIC_PEER_INTERFACE: '1.2.3.4' },
      interface: '9.9.9.9'
    }), '1.2.3.4');
  });

  it('falls back to settings.interface when env is unset', function () {
    assert.strictEqual(resolveFabricPeerInterface({
      env: {},
      interface: '65.21.231.149'
    }), '65.21.231.149');
  });

  it('accepts settings.host as an alias for interface', function () {
    assert.strictEqual(resolveFabricPeerInterface({
      env: {},
      host: '192.0.2.8'
    }), '192.0.2.8');
  });

  it('honours custom envKeys and explicit fallback', function () {
    assert.strictEqual(resolveFabricPeerInterface({
      env: { FABRIC_INTERFACE: '9.9.9.9', OTHER_BIND: '10.0.0.1' },
      envKeys: ['OTHER_BIND'],
      fallback: '127.0.0.1'
    }), '10.0.0.1');
    assert.strictEqual(resolveFabricPeerInterface({
      env: {},
      envKeys: ['OTHER_BIND'],
      fallback: '127.0.0.1'
    }), '127.0.0.1');
  });
});

const { individualPk, verifyAggregatedSchnorr } = require('../functions/musig2');
const { offlinePeerSettings } = require('./helpers/peer');

function makePeer (label, extra = {}) {
  const seed = new Key();
  const peer = new Peer(offlinePeerSettings({
    key: { mnemonic: seed.mnemonic },
    debug: false,
    musig2: Object.assign({ autoAccept: true }, extra.musig2 || {})
  }));
  return { peer, label, seed };
}

function wirePair (alice, bob) {
  const aliceAddr = '127.0.0.1:19101';
  const bobAddr = '127.0.0.1:19102';
  const aliceWrites = [];
  const bobWrites = [];
  alice.connections[bobAddr] = {
    _writeFabric (buf) { aliceWrites.push(Buffer.from(buf)); }
  };
  bob.connections[aliceAddr] = {
    _writeFabric (buf) { bobWrites.push(Buffer.from(buf)); }
  };
  alice.peers[bobAddr] = { id: bob.key.pubkey, publicKey: bob.key.pubkey };
  bob.peers[aliceAddr] = { id: alice.key.pubkey, publicKey: alice.key.pubkey };
  return { aliceAddr, bobAddr, aliceWrites, bobWrites };
}

function exchange (aliceWrites, bob, aliceAddr, bobWrites, alice, bobAddr, max = 20) {
  for (let i = 0; i < max; i++) {
    if (!aliceWrites.length && !bobWrites.length) return i;
    while (aliceWrites.length) {
      bob._handleFabricMessage(aliceWrites.shift(), { name: aliceAddr }, null);
    }
    while (bobWrites.length) {
      alice._handleFabricMessage(bobWrites.shift(), { name: bobAddr }, null);
    }
  }
  return max;
}

describe('@fabric/core Peer P2P_MUSIG_*', function () {
  it('defaults musig2.autoAccept to false', function () {
    const seed = new Key();
    const peer = new Peer(offlinePeerSettings({
      key: { mnemonic: seed.mnemonic },
      debug: false
    }));
    assert.strictEqual(peer.settings.musig2.autoAccept, false);
  });

  it('completes a directed 2-of-2 session', function () {
    const { peer: alice } = makePeer('alice');
    const { peer: bob } = makePeer('bob');
    const { aliceAddr, bobAddr, aliceWrites, bobWrites } = wirePair(alice, bob);
    const started = alice.startMusig2({
      dest: bob.key.pubkey,
      msg: Buffer.from('gooncitizen-musig2'),
      purpose: 'test'
    });
    assert.ok(started);
    assert.strictEqual(started.n, 2);
    exchange(aliceWrites, bob, aliceAddr, bobWrites, alice, bobAddr);
    const aDone = alice.getMusig2Session(started.sessionId);
    const bDone = bob.getMusig2Session(started.sessionId);
    assert.ok(aDone && aDone.signature, 'initiator missing aggregate signature');
    assert.ok(bDone && bDone.signature, 'co-signer missing aggregate signature');
    assert.strictEqual(aDone.signature, bDone.signature);
    const pubkeys = [
      individualPk(alice.key.private),
      individualPk(bob.key.private)
    ];
    const session = alice._musigGet(started.sessionId);
    assert.strictEqual(
      verifyAggregatedSchnorr(session.challenge, Buffer.from(aDone.signature, 'hex'), pubkeys),
      true
    );
  });

  it('ignores peel/relay-as-is START (no session)', function () {
    const { peer: bob } = makePeer('bob');
    const author = new Key();
    const sessionId = Buffer.alloc(32, 7);
    const body = {
      sessionId: sessionId.toString('hex'),
      msg: Buffer.from('nope').toString('hex'),
      pubkeys: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(bob.key.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(author.pubkey, 'hex')
      ]).toString('hex'),
      purpose: 'peel'
    };
    const inner = Message.fromVector(['P2P_MUSIG_START', JSON.stringify(body)]).signWithKey(author);
    bob._handleFabricMessage(inner.toBuffer(), { name: '127.0.0.1:1' }, null, {
      peeledForward: true
    });
    assert.strictEqual(bob._musigSessions.size, 0);
    const relayBody = Object.assign({}, body, {
      sessionId: Buffer.alloc(32, 8).toString('hex')
    });
    const relayInner = Message.fromVector(['P2P_MUSIG_START', JSON.stringify(relayBody)]).signWithKey(author);
    bob._handleFabricMessage(relayInner.toBuffer(), { name: '127.0.0.1:1' }, null, {
      relayedAsIs: true
    });
    assert.strictEqual(bob._musigSessions.size, 0);
  });

  it('rejects START whose AMP signer is not in the pubkey list', function () {
    const { peer: bob } = makePeer('bob');
    const alice = new Key();
    const rogue = new Key();
    const origin = '127.0.0.1:19103';
    bob.connections[origin] = { _writeFabric () {}, destroy () {} };
    bob.peers[origin] = { id: rogue.pubkey, publicKey: rogue.pubkey };
    const body = {
      sessionId: Buffer.alloc(32, 3).toString('hex'),
      msg: Buffer.from('rogue').toString('hex'),
      pubkeys: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(bob.key.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(alice.pubkey, 'hex')
      ]).toString('hex')
    };
    const frame = Message.fromVector(['P2P_MUSIG_START', JSON.stringify(body)]).signWithKey(rogue);
    bob._handleFabricMessage(frame.toBuffer(), { name: origin }, null);
    assert.strictEqual(bob._musigSessions.size, 0);
  });

  it('ignores P2P_MUSIG_START smuggled in a generic carrier', function () {
    const { peer: bob } = makePeer('bob');
    const alice = new Key();
    const origin = '127.0.0.1:19104';
    bob.connections[origin] = { _writeFabric () {}, destroy () {} };
    bob.peers[origin] = { id: alice.pubkey, publicKey: alice.pubkey };
    const inner = {
      type: 'P2P_MUSIG_START',
      sessionId: Buffer.alloc(32, 9).toString('hex'),
      msg: 'hi',
      pubkeys: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(bob.key.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(alice.pubkey, 'hex')
      ]).toString('hex')
    };
    const frame = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify(inner)]).signWithKey(alice);
    bob._handleFabricMessage(frame.toBuffer(), { name: origin }, null);
    assert.strictEqual(bob._musigSessions.size, 0);
  });

  it('does not auto-sign inbound START when musig2.autoAccept is off', function () {
    const { peer: bob } = makePeer('bob', { musig2: { autoAccept: false } });
    const alice = new Key();
    const origin = '127.0.0.1:19105';
    const writes = [];
    bob.connections[origin] = { _writeFabric (buf) { writes.push(buf); }, destroy () {} };
    bob.peers[origin] = { id: alice.pubkey, publicKey: alice.pubkey };
    const body = {
      sessionId: Buffer.alloc(32, 4).toString('hex'),
      msg: Buffer.from('oracle').toString('hex'),
      pubkeys: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(bob.key.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(alice.pubkey, 'hex'),
        Buffer.from(alice.pubkey, 'hex')
      ]).toString('hex')
    };
    const frame = Message.fromVector(['P2P_MUSIG_START', JSON.stringify(body)]).signWithKey(alice);
    bob._handleFabricMessage(frame.toBuffer(), { name: origin }, null);
    assert.strictEqual(bob._musigSessions.size, 0);
    assert.strictEqual(writes.length, 0);
  });

  it('initiator still completes when autoAccept is off and the co-signer has it on', function () {
    const { peer: alice } = makePeer('alice', { musig2: { autoAccept: false } });
    const { peer: bob } = makePeer('bob', { musig2: { autoAccept: true } });
    const { aliceAddr, bobAddr, aliceWrites, bobWrites } = wirePair(alice, bob);
    const started = alice.startMusig2({
      dest: bob.key.pubkey,
      msg: Buffer.from('initiator-no-auto'),
      purpose: 'test'
    });
    assert.ok(started);
    exchange(aliceWrites, bob, aliceAddr, bobWrites, alice, bobAddr);
    const aDone = alice.getMusig2Session(started.sessionId);
    const bDone = bob.getMusig2Session(started.sessionId);
    assert.ok(aDone && aDone.signature, 'initiator missing aggregate signature');
    assert.ok(bDone && bDone.signature, 'co-signer missing aggregate signature');
    assert.strictEqual(aDone.signature, bDone.signature);
  });

  it('clamps invalid musig2.maxSessions instead of looping', function () {
    this.timeout(2000);
    const { peer: alice } = makePeer('alice', { musig2: { maxSessions: -1 } });
    const dest = new Key();
    const origin = '127.0.0.1:19106';
    alice.connections[origin] = { _writeFabric () {}, destroy () {} };
    alice.peers[origin] = { id: dest.pubkey, publicKey: dest.pubkey };
    alice.startMusig2({ dest: dest.pubkey, msg: Buffer.from('one') });
    alice.startMusig2({ dest: dest.pubkey, msg: Buffer.from('two') });
    assert.ok(alice._musigSessions.size >= 1);
    assert.ok(alice._musigSessions.size <= 32);
  });

  it('evicts the oldest MuSig2 session at maxSessions', function () {
    const { peer: alice } = makePeer('alice', { musig2: { maxSessions: 1 } });
    const dest = new Key();
    const origin = '127.0.0.1:19107';
    alice.connections[origin] = { _writeFabric () {}, destroy () {} };
    alice.peers[origin] = { id: dest.pubkey, publicKey: dest.pubkey };
    const first = alice.startMusig2({ dest: dest.pubkey, msg: Buffer.from('keep-first') });
    const second = alice.startMusig2({ dest: dest.pubkey, msg: Buffer.from('keep-second') });
    assert.ok(first && second);
    assert.strictEqual(alice._musigSessions.size, 1);
    assert.strictEqual(alice.getMusig2Session(first.sessionId), null);
    assert.ok(alice.getMusig2Session(second.sessionId));
  });

  it('wipes stored MuSig2 sessions on stop', async function () {
    const { peer: alice } = makePeer('alice', { musig2: { autoAccept: false } });
    const dest = new Key();
    const origin = '127.0.0.1:19199';
    alice.connections[origin] = { _writeFabric () {} };
    alice.peers[origin] = { id: dest.pubkey, publicKey: dest.pubkey };
    alice.startMusig2({ dest: dest.pubkey, msg: Buffer.from('stop-wipe') });
    assert.strictEqual(alice._musigSessions.size, 1);
    const held = [...alice._musigSessions.values()][0].secnonce;
    assert.ok(Buffer.isBuffer(held));
    await alice.stop();
    assert.strictEqual(alice._musigSessions.size, 0);
    assert.ok(held.every((b) => b === 0));
  });

  it('rejects SEND_PROPOSAL unless AMP signer is the session initiator', function () {
    const { peer: alice } = makePeer('alice');
    const { peer: bob } = makePeer('bob');
    const { aliceAddr, bobAddr, aliceWrites, bobWrites } = wirePair(alice, bob);
    const started = alice.startMusig2({
      dest: bob.key.pubkey,
      msg: Buffer.from('proposal-role'),
      purpose: 'test'
    });
    assert.ok(started);
    exchange(aliceWrites, bob, aliceAddr, bobWrites, alice, bobAddr);
    const session = alice._musigGet(started.sessionId);
    assert.ok(session && session.aggnonce);
    const warnings = [];
    alice.on('warning', (m) => warnings.push(String(m)));
    const body = {
      sessionId: started.sessionId,
      aggnonce: Buffer.from(session.aggnonce).toString('hex')
    };
    const msg = Message.fromVector(['P2P_MUSIG_SEND_PROPOSAL', JSON.stringify(body)]).signWithKey(bob.key);
    alice._handleFabricMessage(msg.toBuffer(), { name: bobAddr }, null);
    assert.ok(
      warnings.some((w) => /SEND_PROPOSAL rejected: not-initiator/i.test(w)),
      `expected not-initiator warning, got: ${warnings.join(' | ')}`
    );
  });

  describe('NOISE handshake timeouts and teardown', function () {
    it('countNoiseHandshakeListeners reports shared bus counts and falls back cleanly', function () {
      const peer = new Peer({ listen: false, peersDb: null });
      const counts = peer.countNoiseHandshakeListeners();
      assert.ok(counts && typeof counts === 'object');
      for (const key of ['write', 'read', 'split']) {
        assert.ok(Number.isInteger(counts[key]), `count ${key} must be an integer`);
      }

      const noiseModule = require('../functions/noiseProtocolStream');
      const original = noiseModule.countHandshakeListeners;
      noiseModule.countHandshakeListeners = undefined;
      try {
        assert.deepStrictEqual(peer.countNoiseHandshakeListeners(), { write: 0, read: 0, split: 0 });
      } finally {
        noiseModule.countHandshakeListeners = original;
      }
    });

    it('_destroyFabric tears down a socket at most once', function () {
      const peer = new Peer({ listen: false, peersDb: null });
      const target = '127.0.0.1:48901';
      const sock = new EventEmitter();
      peer.connections[target] = sock;
      let closes = 0;
      peer.on('connections:close', () => closes++);
      peer._destroyFabric(sock, target);
      assert.strictEqual(sock._fabricDestroyed, true);
      assert.ok(!peer.connections[target]);
      peer._destroyFabric(sock, target);
      assert.strictEqual(closes, 1);
    });

    it('destroys the outbound socket when the NOISE handshake stalls', async function () {
      const originalCreateConnection = net.createConnection;
      const peer = new Peer({ listen: false, peersDb: null, handshakeTimeout: 25 });
      const warnings = [];
      peer.on('warning', (m) => warnings.push(String(m)));

      const sock = new PassThrough();
      sock.setTimeout = function () {};
      sock.unref = function () {};
      net.createConnection = function () { return sock; };
      try {
        peer._connect('127.0.0.1:48902');
        sock.emit('connect');
        // Connect-stage timeout listener is removed; handshake-stage listener is armed.
        sock.emit('timeout');
        assert.ok(
          warnings.some((w) => w.includes('NOISE handshake')),
          `expected handshake timeout warning, got: ${warnings.join(' | ')}`
        );
        assert.strictEqual(sock.destroyed, true);
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(!peer.connections['127.0.0.1:48902']);
      } finally {
        net.createConnection = originalCreateConnection;
        if (!sock.destroyed) sock.destroy();
      }
    });

    it('destroys inbound sockets that never complete the NOISE handshake', async function () {
      const peer = new Peer({ listen: false, peersDb: null, handshakeTimeout: 25 });
      const warnings = [];
      peer.on('warning', (m) => warnings.push(String(m)));

      const sock = new PassThrough();
      sock.remoteAddress = '127.0.0.1';
      sock.remotePort = 48903;
      sock.setTimeout = function () {};
      peer._NOISESocketHandler(sock);
      assert.ok(peer.connections['127.0.0.1:48903']);
      sock.emit('timeout');
      assert.ok(
        warnings.some((w) => w.includes('Inbound NOISE handshake timeout')),
        `expected inbound handshake timeout warning, got: ${warnings.join(' | ')}`
      );
      assert.strictEqual(sock.destroyed, true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(!peer.connections['127.0.0.1:48903']);
    });
  });
});

// Moved from tests/protocol-v1/noise.typed-storm.js.
{

/**
 * Strict Protocol V1 — live TCP+NOISE storm of typed, signed Fabric Messages.
 * Extends chaosPeers: uses first-class opcodes (not only P2P_BASE_MESSAGE).
 */

const assert = require('assert');
const crypto = require('crypto');
const { describe, it, afterEach } = require('mocha');

const Message = require('../types/message');
const Peer = require('../types/peer');
const { fuzzPeerChaosIterations } = require('./fuzz/helpers');
const {
  NODEB,
  hubBaseSettings,
  memberBaseSettings,
  waitUntil,
  getFreePort
} = require('./helpers/peer');
const { BASE_V1_TYPES, defaultOkBody, signFrame, signUnknownOpcode } = require('./helpers/peer');

function connectionKeys (peer) {
  return Object.keys(peer.connections || {});
}

function writeFabric (peer, label, buf) {
  const keys = connectionKeys(peer);
  assert.ok(keys.length >= 1, `${label}: expected an open Fabric connection`);
  const conn = peer.connections[keys[0]];
  assert.ok(conn && typeof conn._writeFabric === 'function', `${label}: missing _writeFabric`);
  conn._writeFabric(buf);
}

function typedBody (type, i) {
  return defaultOkBody(type, {
    nonce: `noise-${type}-${i}`,
    host: `203.0.113.${(i % 200) + 1}`,
    port: 20000 + (i % 1000)
  });
}

describe('protocol-v1 live NOISE typed storm', function () {
  this.timeout(180000);

  const peers = [];

  afterEach(async function () {
    for (const p of peers.splice(0)) {
      try {
        if (p && typeof p.stop === 'function') await p.stop();
      } catch (err) {
        console.warn('[PROTOCOL-V1:NOISE] cleanup stop:', err && err.message);
      }
    }
  });

  it('bidirectional typed opcode storm keeps session up and bounds candidates', async function () {
    const port = await getFreePort();
    const hub = new Peer(hubBaseSettings(port, {
      debug: false,
      reconnectToKnownPeers: false,
      peering: { maxCandidates: 16 },
      constraints: { peers: { max: 32 } }
    }));
    const client = new Peer(memberBaseSettings(hub, NODEB, {
      debug: false,
      reconnectToKnownPeers: false,
      peering: { maxCandidates: 16 }
    }));
    peers.push(hub, client);

    const hardErrors = [];
    const onHard = (name) => (err) => {
      const msg = err && (err.message || String(err));
      if (msg && /Attempted to write to a closed|ECONNRESET|EPIPE/i.test(msg)) return;
      hardErrors.push({ name, msg });
    };
    hub.on('error', onHard('hub'));
    client.on('error', onHard('client'));

    await hub.start();
    await client.start();

    await waitUntil(
      () => connectionKeys(hub).length >= 1 && connectionKeys(client).length >= 1,
      30000
    );

    const n = fuzzPeerChaosIterations(80);
    const types = BASE_V1_TYPES.filter((t) => t !== 'P2P_SESSION_OFFER');

    for (let i = 0; i < n; i++) {
      const sender = (i % 2 === 0) ? hub : client;
      const label = sender === hub ? 'hub' : 'client';
      const roll = crypto.randomInt(0, 10);
      let buf;
      if (roll === 0) {
        buf = signUnknownOpcode(sender.key, 0x00abcdef + (i % 16), { i }).toBuffer();
      } else {
        const type = types[i % types.length];
        buf = signFrame(sender.key, type, typedBody(type, i)).toBuffer();
      }
      writeFabric(sender, label, buf);
      if ((i & 7) === 7) await new Promise((r) => setImmediate(r));
    }

    assert.strictEqual(hardErrors.length, 0, `unexpected peer errors: ${JSON.stringify(hardErrors)}`);
    assert.ok(connectionKeys(hub).length >= 1, 'hub connection dropped during typed storm');
    assert.ok(connectionKeys(client).length >= 1, 'client connection dropped during typed storm');
    assert.ok(hub.candidates.length <= 16, 'hub candidates exceeded cap');
    assert.ok(client.candidates.length <= 16, 'client candidates exceeded cap');

    await hub.stop();
    await client.stop();
  });

  it('typed storm does not treat UNKNOWN_MESSAGE as P2P_BASE_MESSAGE on the wire', async function () {
    const port = await getFreePort();
    const hub = new Peer(hubBaseSettings(port, { debug: false, reconnectToKnownPeers: false }));
    const client = new Peer(memberBaseSettings(hub, NODEB, { debug: false, reconnectToKnownPeers: false }));
    peers.push(hub, client);

    await hub.start();
    await client.start();
    await waitUntil(
      () => connectionKeys(hub).length >= 1 && connectionKeys(client).length >= 1,
      30000
    );

    const unk = signUnknownOpcode(client.key, 0x00abcdef, { live: true });
    assert.strictEqual(Message.fromBuffer(unk.toBuffer()).type, 'UNKNOWN_MESSAGE');
    writeFabric(client, 'client', unk.toBuffer());
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(connectionKeys(hub).length >= 1);
    assert.ok(connectionKeys(client).length >= 1);

    await hub.stop();
    await client.stop();
  });
});
}

// Moved from tests/protocol-v1/collusion.mesh.js.
{

/**
 * Strict Protocol V1 — multi-peer collusion: amplify budgets, forwarder non-ban, candidate Sybil FIFO.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../types/message');
const {
  offlinePeer,
  wireConn,
  signFrame,
  defaultOkBody,
  Key
} = require('./helpers/peer');

describe('protocol-v1 collusion mesh', function () {
  it('independent origins cannot share gossip budgets to amplify past per-origin cap', function () {
    const peer = offlinePeer({
      gossip: { maxRelaysPerOriginPerMinute: 2 },
      constraints: { peers: { max: 32 } }
    });
    const sink = '127.0.0.1:19099';
    const sinkWrites = [];
    peer.connections[sink] = wireConn(sinkWrites);

    const origins = [];
    for (let i = 0; i < 3; i++) {
      const author = new Key();
      const name = `127.0.0.1:${19100 + i}`;
      peer.connections[name] = wireConn([]);
      peer.peers[name] = { publicKey: author.pubkey };
      origins.push({ name, author });
    }

    for (const { name, author } of origins) {
      for (let n = 0; n < 4; n++) {
        const body = defaultOkBody('P2P_PEER_GOSSIP', { nonce: `${name}-${n}` });
        const wire = signFrame(author, 'P2P_PEER_GOSSIP', body).toBuffer();
        peer._handleFabricMessage(wire, { name }, null);
      }
    }

    // 3 origins × 2 budget = 6 relays max to sink
    assert.ok(sinkWrites.length <= 6, `expected ≤6 gossip relays, got ${sinkWrites.length}`);
    assert.ok(sinkWrites.length >= 3, 'each origin should relay at least once');
  });

  it('foreign-signed RELAY with bad nested inner does not ban honest forwarder', function () {
    const peer = offlinePeer({
      peerScore: { maxRelayNestDepth: 1, banTtlMs: 60000 }
    });
    const attacker = new Key();
    const forwarder = new Key();
    const a = '127.0.0.1:19200';
    let destroyed = false;
    peer.connections[a] = {
      _writeFabric () {},
      destroy () { destroyed = true; }
    };
    peer.connections['127.0.0.1:19201'] = wireConn([]);
    peer._addressToId[a] = 'honest-fwd';
    peer._state.peers = {
      'honest-fwd': { id: 'honest-fwd', address: a, score: 220, publicKey: forwarder.pubkey }
    };
    peer.peers[a] = { publicKey: forwarder.pubkey };

    const leaf = signFrame(attacker, 'P2P_PING', { nest: true });
    const mid = Message.fromVector(['P2P_RELAY', leaf.toBuffer()]).signWithKey(attacker);
    const outer = Message.fromVector(['P2P_RELAY', mid.toBuffer()]).signWithKey(attacker);
    peer._handleFabricMessage(outer.toBuffer(), { name: a }, null);

    assert.strictEqual(destroyed, false);
    assert.strictEqual(peer._isPeerBanned(a), false);
    assert.strictEqual(peer._state.peers['honest-fwd'].score, 220);
  });

  it('candidate Sybil flood is FIFO-capped across announce + peering offer', function () {
    const peer = offlinePeer({
      peering: { maxCandidates: 3 },
      constraints: { peers: { max: 32 } }
    });

    for (let i = 0; i < 5; i++) {
      const author = new Key();
      const origin = `127.0.0.1:${19300 + i}`;
      peer.connections[origin] = wireConn([]);
      peer.peers[origin] = { publicKey: author.pubkey };
      const type = (i % 2 === 0) ? 'P2P_PEERING_OFFER' : 'P2P_PEER_ANNOUNCE';
      const body = type === 'P2P_PEERING_OFFER'
        ? { transport: 'fabric', host: `198.51.100.${i + 1}`, port: 7777, peeringHop: 5 }
        : { host: `198.51.100.${i + 1}`, port: 7777 };
      peer._handleFabricMessage(
        signFrame(author, type, body).toBuffer(),
        { name: origin },
        null
      );
    }

    assert.strictEqual(peer.candidates.length, 3);
    const hosts = peer.candidates.map((c) => c.host).sort();
    // Newest three of 198.51.100.1..5 → .3 .4 .5
    assert.deepStrictEqual(hosts, ['198.51.100.3', '198.51.100.4', '198.51.100.5']);
  });

  it('five-origin chat storm stays within per-origin relay budgets', function () {
    const peer = offlinePeer({
      chat: { maxRelaysPerOriginPerMinute: 2 },
      constraints: { peers: { max: 64 } }
    });
    const sink = '127.0.0.1:19499';
    const sinkWrites = [];
    peer.connections[sink] = wireConn(sinkWrites);

    let chats = 0;
    peer.on('chat', () => { chats++; });

    for (let i = 0; i < 5; i++) {
      const author = new Key();
      const name = `127.0.0.1:${19400 + i}`;
      peer.connections[name] = wireConn([]);
      peer.peers[name] = { publicKey: author.pubkey };
      for (let n = 0; n < 4; n++) {
        peer._handleFabricMessage(
          signFrame(author, 'P2P_CHAT_MESSAGE', `storm-${i}-${n}`).toBuffer(),
          { name },
          null
        );
      }
    }

    assert.strictEqual(chats, 20, 'all chats emit locally');
    assert.ok(sinkWrites.length <= 10, `expected ≤10 chat relays (5×2), got ${sinkWrites.length}`);
  });
});
}

// Moved from tests/protocol-v1/contract-ops.delivery.js.
{

/**
 * Strict Protocol V1 — CONTRACT_MESSAGE forbidden ops × delivery trust boundary.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../types/message');
const { PEER_SCORE_CONTRACT_OPS_FORBIDDEN_PENALTY } = require('../constants');
const {
  offlinePeer,
  signFrame,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers/peer');

function seedContractNamespace (peer, contractId, ownerKey) {
  const ownerPub = String(ownerKey.pubkey).toLowerCase();
  peer._state.content.contracts = peer._state.content.contracts || {};
  peer._state.content.contracts[contractId] = { value: 1 };
  peer._mergeContractPatchAllowList(contractId, {
    parties: [ownerPub]
  }, ownerPub);
}

function forbiddenOpsBody (contractId) {
  return {
    contract: contractId,
    ops: [{ op: 'replace', path: '/value', value: 99 }]
  };
}

describe('protocol-v1 CONTRACT_MESSAGE forbidden ops', function () {
  this.timeout(30000);

  it('direct: hard-punishes attributable TCP peer and does not apply ops', function () {
    const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-direct';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17700';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { after } = deliver({
      peer,
      inner,
      mode: 'direct',
      authorKey: attacker,
      originName,
      otherEdges: ['127.0.0.1:17701']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assert.strictEqual(after.banned, true);
    assert.ok(after.destroyed || after.banned);
    const reg = peer._state.peers[peer._addressToId[originName]];
    assert.ok(reg.score <= 200 - PEER_SCORE_CONTRACT_OPS_FORBIDDEN_PENALTY);
  });

  it('foreignRelay: does not ban honest forwarder or apply ops', function () {
    const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-relay';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17710';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { before, after, edgeWrites } = deliver({
      peer,
      inner,
      mode: 'foreignRelay',
      authorKey: attacker,
      originName,
      otherEdges: ['127.0.0.1:17711']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assertLocalObserve(before, after, { allowMesh: true });
    for (const bufs of Object.values(edgeWrites)) {
      if (bufs.length === 1) {
        assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
      }
    }
  });

  it('peel: does not ban honest last hop or apply ops', function () {
    const { peer, destKey } = peelReadyPeer({ peerScore: { banTtlMs: 60000 } });
    const owner = new Key();
    const attacker = new Key();
    const contractId = 'v1-ops-peel';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17720';
    const inner = signFrame(attacker, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { before, after } = deliver({
      peer,
      inner,
      mode: 'peel',
      authorKey: attacker,
      destKey,
      originName,
      otherEdges: ['127.0.0.1:17721']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 1);
    assert.strictEqual(emits, 0);
    assertLocalObserve(before, after, { allowMesh: false });
  });

  it('authorized party may patch on direct without ban', function () {
    const peer = offlinePeer();
    const owner = new Key();
    const contractId = 'v1-ops-ok';
    seedContractNamespace(peer, contractId, owner);

    const originName = '127.0.0.1:17730';
    const inner = signFrame(owner, 'CONTRACT_MESSAGE', forbiddenOpsBody(contractId));
    let emits = 0;
    peer.on('contract:message', () => { emits++; });

    const { after } = deliver({
      peer,
      inner,
      mode: 'direct',
      authorKey: owner,
      originName,
      otherEdges: ['127.0.0.1:17731']
    });

    assert.strictEqual(peer._state.content.contracts[contractId].value, 99);
    assert.strictEqual(emits, 1);
    assert.strictEqual(after.banned, false);
    assert.strictEqual(after.destroyed, false);
  });
});
}

// Moved from tests/protocol-v1/musig2.delivery.js.
{

const assert = require('assert');
const { describe, it } = require('mocha');
const {
  deliver,
  peelReadyPeer,
  signFrame,
  assertLocalObserve,
  Key
} = require('./helpers/peer');

describe('protocol-v1 P2P_MUSIG_* delivery', function () {
  it('peel and foreignRelay START do not create a session', function () {
    const { peer, destKey } = peelReadyPeer();
    const author = new Key();
    const body = {
      sessionId: Buffer.alloc(32, 1).toString('hex'),
      msg: Buffer.from('v1-musig').toString('hex'),
      pubkeys: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(destKey.pubkey, 'hex')
      ]).toString('hex'),
      pubnonce: Buffer.concat([
        Buffer.from(author.pubkey, 'hex'),
        Buffer.from(author.pubkey, 'hex')
      ]).toString('hex'),
      purpose: 'v1'
    };
    const inner = signFrame(author, 'P2P_MUSIG_START', body);
    for (const mode of ['peel', 'foreignRelay']) {
      const beforeSize = peer._musigSessions.size;
      const result = deliver({
        peer,
        inner,
        mode,
        authorKey: author,
        destKey,
        originName: `127.0.0.1:${mode === 'peel' ? 18001 : 18002}`
      });
      assert.strictEqual(peer._musigSessions.size, beforeSize, `${mode} must not open a session`);
      assertLocalObserve(result.before, result.after, {
        allowMesh: mode === 'foreignRelay'
      });
    }
  });
});
}

// Moved from tests/fabric.peer.wire.js.
{

const assert = require('assert');
const net = require('net');
const { PassThrough } = require('stream');

const Document = require('../types/document');
const Message = require('../types/message');
const Peer = require('../types/peer');
const {
  HEADER_SIZE,
  MAX_MESSAGE_SIZE,
  MAX_FRAME_BYTES,
  MAX_DOCUMENT_ID_LENGTH,
  INVENTORY_RESPONSE_PAGE_BYTES
} = require('../constants');
const { paginateInventoryItems } = require('../types/documentBook');
const {
  NODEB,
  offlinePeerSettings,
  hubBaseSettings,
  memberBaseSettings,
  waitUntil,
  getFreePort
} = require('./helpers/peer');
const crypto = require('crypto');
const WireReplayFilter = require('../types/peer').WireReplayFilter;
const { BITCOIN_L1_BLOCK_BYTES, BITCOIN_L1_BLOCK_INTERVAL_MS, MAX_PEERS } = require('../constants');
const { aggregatePeerBandwidth, peerBandwidthByteLength, peerBandwidthSnapshot, perPeerBandwidthBudgetBytes, recordPeerBandwidth } = require('../types/peer');

function offlinePeer (overrides = {}) {
  return new Peer(offlinePeerSettings(overrides));
}

function frameOfBodyBytes (bytes) {
  return Message.fromVector(['P2P_BASE_MESSAGE', 'x'.repeat(bytes)]).toBuffer();
}

function sealedLikeItem (id, blobCount) {
  const blobs = [];
  for (let i = 0; i < blobCount; i++) {
    blobs.push({ index: i, hash: i.toString(16).padStart(64, '0'), size: 24576, rateSats: 716 });
  }
  return {
    id,
    contentHash: 'ab'.repeat(32),
    rateSats: 716 * blobCount,
    blobTotal: blobCount,
    blobs,
    documentBlobIndex: { root: 'cd'.repeat(32), leavesInline: true, blobs: blobs.map((b) => b.hash) }
  };
}

function smallItems (count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({ id: `doc-${i}`, contentHash: 'ef'.repeat(32), rateSats: 1000 + i, note: 'n'.repeat(400) });
  }
  return items;
}

function parsePages (writes) {
  return writes.map((buf) => {
    const msg = Message.fromBuffer(buf);
    assert.strictEqual(msg.type, 'P2P_INVENTORY_RESPONSE');
    const parsed = Message.tryParseLegacyBody(msg);
    assert.ok(parsed.ok && parsed.encoding === 'fields');
    return parsed.value;
  });
}

function socketClosed (socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    const timer = setTimeout(() => reject(new Error(`socket still open after ${timeoutMs}ms`)), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('@fabric/core Peer wire limits', function () {
  this.timeout(60000);

  describe('DocumentBook.paginateInventoryItems', function () {
    it('packs small items into pages under the byte budget', function () {
      const items = smallItems(200);
      const { pages, skipped } = paginateInventoryItems(items, { pageBytes: 8192 });
      assert.strictEqual(skipped.length, 0);
      assert.ok(pages.length > 1);
      for (const page of pages) assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192);
      assert.deepStrictEqual(pages.flat(), items);
    });

    it('splits a many-blob item into blobsPartial slices that merge back', function () {
      const item = sealedLikeItem('sealed-installer', 400);
      const { pages, skipped } = paginateInventoryItems([item], { pageBytes: 4096 });
      assert.strictEqual(skipped.length, 0);
      assert.ok(pages.length > 1);
      const slices = pages.flat();
      for (const page of pages) assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
      for (const slice of slices) {
        assert.strictEqual(slice.id, item.id);
        assert.strictEqual(slice.blobsPartial, true);
        assert.strictEqual(slice.blobTotal, 400);
        assert.strictEqual(slice.documentBlobIndex.root, item.documentBlobIndex.root);
        assert.strictEqual(slice.documentBlobIndex.leavesInline, false);
      }
      assert.deepStrictEqual(slices.flatMap((s) => s.blobs), item.blobs);
    });

    it('skips an item that cannot fit even one blob per page', function () {
      const item = { id: 'huge', note: 'z'.repeat(5000) };
      const { pages, skipped } = paginateInventoryItems([item, { id: 'ok' }], { pageBytes: 1024 });
      assert.deepStrictEqual(skipped, [item]);
      assert.deepStrictEqual(pages, [[{ id: 'ok' }]]);
    });
  });

  describe('inventory response pagination', function () {
    function collect (peer, name, remoteCap) {
      const writes = [];
      const conn = { _writeFabric (buf) { writes.push(Buffer.from(buf)); return true; } };
      if (remoteCap) conn._fabricRemoteMaxFrameBytes = remoteCap;
      peer.connections[name] = conn;
      return writes;
    }

    // A peer may advertise a cap below ours; pages must fit either.
    for (const [label, cap] of [['full-size', MAX_FRAME_BYTES], ['small-cap', 4096]]) {
      it(`pages fit a ${label} peer's frame cap and merge to the original items`, function () {
        const peer = offlinePeer();
        const writes = collect(peer, '127.0.0.1:1', cap);
        // The sealed item is larger than one full-size page, so it must be sliced.
        const items = smallItems(150).concat([sealedLikeItem('sealed', 700)]);
        assert.strictEqual(peer._sendLocalInventoryDocumentsWireResponse('127.0.0.1:1', items), true);
        assert.ok(writes.length > 1);
        for (const buf of writes) assert.ok(buf.length <= cap, `${buf.length} > ${cap}`);
        const pages = parsePages(writes);
        const inventoryId = pages[0].inventoryId;
        assert.match(inventoryId, /^[0-9a-f]{16}$/);
        pages.forEach((page, i) => {
          assert.strictEqual(page.kind, 'documents');
          assert.strictEqual(page.inventoryId, inventoryId);
          assert.strictEqual(page.page, i + 1);
          assert.strictEqual(page.pages, pages.length);
        });
        const received = pages.flatMap((p) => p.items);
        const plain = received.filter((it) => !it.blobsPartial);
        assert.deepStrictEqual(plain, items.slice(0, 150));
        const slices = received.filter((it) => it.blobsPartial);
        assert.deepStrictEqual(slices.flatMap((s) => s.blobs), items[150].blobs);
      });
    }

    it('keeps the page budget inside INVENTORY_RESPONSE_PAGE_BYTES without a known remote cap', function () {
      const peer = offlinePeer();
      const writes = collect(peer, '127.0.0.1:2');
      peer._sendLocalInventoryDocumentsWireResponse('127.0.0.1:2', smallItems(400));
      for (const buf of writes) assert.ok(buf.length - HEADER_SIZE <= INVENTORY_RESPONSE_PAGE_BYTES + 256);
    });

    it('sends one empty page when allowEmpty is set', function () {
      const peer = offlinePeer();
      const writes = collect(peer, '127.0.0.1:3', 4096);
      assert.strictEqual(peer._sendLocalInventoryDocumentsWireResponse('127.0.0.1:3', [], { allowEmpty: true }), true);
      const pages = parsePages(writes);
      assert.strictEqual(pages.length, 1);
      assert.deepStrictEqual(pages[0].items, []);
      assert.strictEqual(pages[0].pages, 1);
    });
  });

  describe('frame-size negotiation', function () {
    function noisePair () {
      return { encrypt: new PassThrough(), decrypt: new PassThrough() };
    }

    it('treats a session without maxFrameBytes as a full-size peer', function () {
      const peer = offlinePeer();
      const stream = noisePair();
      peer.connections['127.0.0.1:9'] = { _noiseClient: stream };
      assert.strictEqual(peer._recordRemoteFrameCap('127.0.0.1:9', { challenge: 'x' }), MAX_FRAME_BYTES);
      assert.strictEqual(stream._fabricRemoteMaxFrameBytes, MAX_FRAME_BYTES);
      const sent = [];
      stream.encrypt.on('data', (chunk) => sent.push(chunk.length));
      assert.strictEqual(peer._writeFabric(frameOfBodyBytes(MAX_MESSAGE_SIZE), stream), true);
      assert.deepStrictEqual(sent, [MAX_FRAME_BYTES]);
    });

    it('a full-size frame fits one Noise transport message', function () {
      const { NOISE_MAX_MESSAGE_BYTES, NOISE_MAC_BYTES } = require('../constants');
      assert.ok(MAX_FRAME_BYTES + NOISE_MAC_BYTES <= NOISE_MAX_MESSAGE_BYTES);
      assert.strictEqual(frameOfBodyBytes(MAX_MESSAGE_SIZE).length, MAX_FRAME_BYTES);
    });

    it('refuses frames over a smaller cap the remote advertised', function () {
      const peer = offlinePeer();
      const stream = noisePair();
      peer.connections['127.0.0.1:11'] = { _noiseClient: stream };
      assert.strictEqual(peer._recordRemoteFrameCap('127.0.0.1:11', { maxFrameBytes: 4096 }), 4096);
      const warnings = [];
      peer.on('warning', (w) => warnings.push(String(w)));
      assert.strictEqual(peer._writeFabric(frameOfBodyBytes(4096 - HEADER_SIZE), stream), true);
      assert.strictEqual(peer._writeFabric(frameOfBodyBytes(4096 - HEADER_SIZE + 1), stream), false);
      assert.ok(warnings.some((w) => w.includes('over remote frame cap 4096')), warnings.join(' | '));
    });

    it('emits documentDeliveryRefused when a blob frame exceeds the cap a peer advertised', function () {
      const peer = offlinePeer();
      const writes = [];
      peer.connections['127.0.0.1:12'] = {
        _fabricRemoteMaxFrameBytes: 4096,
        _writeFabric (buf) { writes.push(buf); return true; }
      };
      peer._publishDocument('doc-cap', 'x'.repeat(20000), 0);
      writes.length = 0; // publishing announces the document; only the delivery counts here
      const refused = [];
      peer.on('documentDeliveryRefused', (ev) => refused.push(ev));
      peer.on('warning', () => {});
      assert.strictEqual(peer._sendP2pFileSendToPeer('doc-cap', '127.0.0.1:12'), false);
      assert.strictEqual(writes.length, 0);
      assert.ok(refused.length >= 1);
      assert.strictEqual(refused[0].documentId, 'doc-cap');
      assert.strictEqual(refused[0].remoteCap, 4096);
      assert.ok(refused[0].frameBytes > 4096);
    });

    it('refuses a many-blob document once per peer, not once per blob', function () {
      const peer = offlinePeer();
      const writes = [];
      peer.connections['127.0.0.1:13'] = {
        _fabricRemoteMaxFrameBytes: 4096,
        _writeFabric (buf) { writes.push(buf); return true; }
      };
      peer._state.content.documents = { 'doc-many': 'y'.repeat(4 * Document.CHUNK_BYTES) };
      const refused = [];
      const warnings = [];
      peer.on('documentDeliveryRefused', (ev) => refused.push(ev));
      peer.on('warning', (w) => warnings.push(String(w)));
      assert.strictEqual(peer._sendP2pFileSendToPeer('doc-many', '127.0.0.1:13'), false);
      assert.strictEqual(writes.length, 0);
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(warnings.filter((w) => w.includes('Not delivering doc-many')).length, 1);
    });

    it('refuses a sealed many-blob document once per peer', function () {
      const peer = offlinePeer();
      const writes = [];
      peer.connections['127.0.0.1:14'] = {
        _fabricRemoteMaxFrameBytes: 4096,
        _writeFabric (buf) { writes.push(buf); return true; }
      };
      const doc = Document.seal(Buffer.alloc(3 * Document.SEALED_CHUNK_BYTES, 5));
      assert.ok(doc.blobs.length > 1);
      const refused = [];
      peer.on('documentDeliveryRefused', (ev) => refused.push(ev));
      peer.on('warning', () => {});
      assert.strictEqual(peer._sendSealedBlobsToPeer(doc, 'doc-sealed', '127.0.0.1:14', { revealKey: true }), false);
      assert.strictEqual(writes.length, 0);
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0].documentId, 'doc-sealed');
    });

    it('clamps an advertised cap to MAX_FRAME_BYTES', function () {
      const peer = offlinePeer();
      const stream = noisePair();
      peer.connections['127.0.0.1:10'] = { _noiseHandler: stream };
      assert.strictEqual(peer._recordRemoteFrameCap('127.0.0.1:10', { maxFrameBytes: 10 * MAX_FRAME_BYTES }), MAX_FRAME_BYTES);
      assert.strictEqual(peer._recordRemoteFrameCap('127.0.0.1:10', { maxFrameBytes: 'big' }), MAX_FRAME_BYTES);
      assert.strictEqual(peer._recordRemoteFrameCap('127.0.0.1:10', { maxFrameBytes: 8192 }), 8192);
      assert.strictEqual(stream._fabricRemoteMaxFrameBytes, 8192);
    });

    it('advertises its own cap from maxMessageSize', function () {
      assert.strictEqual(offlinePeer()._localMaxFrameBytes(), MAX_FRAME_BYTES);
      assert.strictEqual(offlinePeer({ maxMessageSize: 1000 })._localMaxFrameBytes(), HEADER_SIZE + 1000);
      assert.strictEqual(offlinePeer({ maxMessageSize: 10 * MAX_MESSAGE_SIZE })._localMaxFrameBytes(), MAX_FRAME_BYTES);
    });
  });

  describe('document id cap', function () {
    const longId = 'd'.repeat(MAX_DOCUMENT_ID_LENGTH + 1);

    it('requestDocument refuses ids over MAX_DOCUMENT_ID_LENGTH', function () {
      const peer = offlinePeer();
      const writes = [];
      peer.connections['127.0.0.1:20'] = { _writeFabric (buf) { writes.push(buf); return true; } };
      assert.strictEqual(peer.requestDocument(longId, '127.0.0.1:20'), false);
      assert.strictEqual(writes.length, 0);
    });

    it('_publishDocument refuses ids over MAX_DOCUMENT_ID_LENGTH', function () {
      const peer = offlinePeer();
      assert.strictEqual(peer._publishDocument(longId, 'body'), false);
      assert.ok(!peer._state.content.documents || !peer._state.content.documents[longId]);
      peer._publishDocument('d'.repeat(MAX_DOCUMENT_ID_LENGTH), 'body');
      assert.strictEqual(peer._state.content.documents['d'.repeat(MAX_DOCUMENT_ID_LENGTH)], 'body');
    });

    it('ignores DOCUMENT_REQUEST for an over-long id', function () {
      const peer = offlinePeer({ autoFulfillDocumentRequests: true });
      peer._state.content.documents = { [longId]: 'x' };
      const warnings = [];
      peer.on('warning', (w) => warnings.push(String(w)));
      const writes = [];
      peer.connections['127.0.0.1:21'] = { _writeFabric (buf) { writes.push(buf); return true; } };
      peer._handleDocumentRequestWire({ data: JSON.stringify({ document: longId }) }, { name: '127.0.0.1:21' }, null);
      assert.ok(warnings.some((w) => w.includes('invalid document id')), warnings.join(' | '));
      assert.strictEqual(writes.length, 0);
    });
  });

  describe('live NOISE transport', function () {
    let hub = null;
    let member = null;

    afterEach(async function () {
      for (const peer of [member, hub]) {
        if (peer) await peer.stop().catch(() => {});
      }
      hub = null;
      member = null;
    });

    async function startHub (overrides = {}) {
      const port = await getFreePort();
      hub = new Peer(hubBaseSettings(port, overrides));
      hub.on('error', () => {});
      hub.on('warning', () => {});
      await hub.start();
      return port;
    }

    function dial (port) {
      return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
        socket.on('error', () => {});
        socket.once('error', reject);
      });
    }

    it('drops a raw client announcing a huge NOISE message without allocating it', async function () {
      const port = await startHub();
      const socket = await dial(port);
      const before = process.memoryUsage().arrayBuffers;
      // varint(0xFFFFFFFF): announces a 4 GiB handshake message.
      socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]));
      await socketClosed(socket, 5000);
      assert.ok(process.memoryUsage().arrayBuffers - before < 16 * 1024 * 1024);
    });

    it('enforces an absolute handshake deadline against a trickling client', async function () {
      const port = await startHub({ handshakeTimeout: 400 });
      const socket = await dial(port);
      // Announce a 1000-byte handshake message, then trickle bytes to keep the idle timer alive.
      socket.write(Buffer.from([0xe8, 0x07]));
      const drip = setInterval(() => {
        if (!socket.destroyed) socket.write(Buffer.from([0x00]));
      }, 100);
      const started = Date.now();
      try {
        await socketClosed(socket, 5000);
      } finally {
        clearInterval(drip);
      }
      assert.ok(Date.now() - started < 3000);
    });

    it('records MAX_FRAME_BYTES for both ends of a live session and carries a full frame', async function () {
      const port = await startHub();
      member = new Peer(memberBaseSettings(hub, NODEB));
      member.on('error', () => {});
      member.on('warning', () => {});
      await member.start();

      const capOf = (peer) => Object.values(peer.connections).map((c) => c && c._fabricRemoteMaxFrameBytes);
      await waitUntil(() => capOf(hub).includes(MAX_FRAME_BYTES) && capOf(member).includes(MAX_FRAME_BYTES), 20000);

      const arrived = [];
      const handle = hub._handleFabricMessage;
      hub._handleFabricMessage = function (buffer, ...rest) {
        if (Buffer.isBuffer(buffer)) arrived.push(buffer.length);
        return handle.call(this, buffer, ...rest);
      };
      const memberConn = Object.values(member.connections).find((c) => c && c._fabricRemoteMaxFrameBytes === MAX_FRAME_BYTES);
      const frame = Message.fromVector(['P2P_BASE_MESSAGE', 'q'.repeat(MAX_MESSAGE_SIZE)]).signWithKey(member.key).toBuffer();
      assert.strictEqual(frame.length, MAX_FRAME_BYTES);
      assert.notStrictEqual(memberConn._writeFabric(frame), false);
      await waitUntil(() => arrived.includes(MAX_FRAME_BYTES), 10000);
    });
  });
});

const h = (i) => crypto.createHash('sha256').update(String(i)).digest('hex');

describe('@fabric/core/functions/wireReplayFilter', function () {
  it('remembers hashes and does not report unseen ones', function () {
    const f = new WireReplayFilter({ capacity: 1000 });
    for (let i = 0; i < 1000; i++) f.add(h(i));
    for (let i = 0; i < 1000; i++) assert.ok(f.has(h(i)), `seen ${i}`);
    let fp = 0;
    for (let i = 1000; i < 11000; i++) if (f.has(h(i))) fp++;
    assert.ok(fp <= 2, `false positives ${fp}`);
  });

  it('keeps a flooded-out hash for a full generation after rotating on capacity', function () {
    const f = new WireReplayFilter({ capacity: 100 });
    f.add(h('victim'));
    for (let i = 0; i < 150; i++) f.add(h(i));
    assert.ok(f.has(h('victim')), 'still in the previous generation');
  });

  it('rotates and evicts on capacity', function () {
    const f = new WireReplayFilter({ capacity: 1, now: () => 0 });
    const victim = h('victim');
    const first = f._current;
    f.add(victim);
    assert.ok(f._test(first, f._positions(victim)), 'in the current generation');
    assert.ok(f.has(victim));
    assert.strictEqual(f._previous, first);
    assert.notStrictEqual(f._current, first);
    f.add(h('other'));
    assert.strictEqual(f._test(f._current, f._positions(victim)), false);
    assert.strictEqual(f.has(victim), false);
    assert.notStrictEqual(f._previous, first);
  });

  it('a repeated hash does not count toward rotation', function () {
    const f = new WireReplayFilter({ capacity: 2, now: () => 0 });
    f.add(h('victim'));
    for (let i = 0; i < 4; i++) f.add(h('repeat'));
    assert.ok(f.has(h('victim')));
    for (let i = 0; i < 4; i++) f.add(h('repeat'));
    assert.ok(f.has(h('victim')), 'still within two generations');
  });

  it('a saturating filter rotates on its fill and keeps admitting new frames', function () {
    const f = new WireReplayFilter({ capacity: 100, falsePositiveRate: 0.8, now: () => 0 });
    assert.strictEqual(f.falsePositiveRate, 0.5, 'the rate is capped');
    assert.ok(f.maxSetBits < f.bits);
    for (let i = 0; i < 5000; i++) {
      f.add(h(i));
      assert.ok(f._current.set <= f.maxSetBits + f.hashes, `generation fill ${f._current.set}`);
    }
    let seen = 0;
    for (let i = 5000; i < 6000; i++) if (f.has(h(i))) seen++;
    // Each generation calls at most about half of new frames seen.
    assert.ok(seen < 850, `new frames taken for replays: ${seen}`);
    for (let i = 4990; i < 5000; i++) assert.ok(f.has(h(i)), 'recent frames are still caught');
  });

  it('forgets after two windows', function () {
    let now = 0;
    const f = new WireReplayFilter({ capacity: 100, maxAgeMs: 1000, now: () => now });
    f.add(h('x'));
    now = 1500;
    assert.ok(f.has(h('x')), 'previous generation');
    now = 4000;
    assert.strictEqual(f.has(h('x')), false);
  });
});

describe('Peer wire replay filter', function () {
  const Peer = require('../types/peer');
  it('drops a frame replayed after the FIFO cache evicted it', function () {
    const peer = new Peer({ listen: false, gossip: { maxWireHashCache: 2 } });
    peer._rememberWireHash(h('old'));
    peer._rememberWireHash(h('a'));
    peer._rememberWireHash(h('b'));
    assert.strictEqual(peer.messages[h('old')], undefined, 'evicted from the FIFO cache');
    assert.ok(peer._wireReplayFilter.has(h('old')), 'still caught by the filter');
  });

  it('can be turned off', function () {
    const peer = new Peer({ listen: false, gossip: { replayFilter: false } });
    assert.strictEqual(peer._wireReplayFilter, null);
  });
});

describe('@fabric/core/functions/peerBandwidth', function () {
  it('splits the L1 1 MiB / 10 min window across MAX_PEERS', function () {
    assert.strictEqual(BITCOIN_L1_BLOCK_BYTES, 1024 * 1024);
    assert.strictEqual(BITCOIN_L1_BLOCK_INTERVAL_MS, 10 * 60 * 1000);
    assert.strictEqual(MAX_PEERS, 32);
    assert.strictEqual(perPeerBandwidthBudgetBytes(), 32768);
    assert.strictEqual(perPeerBandwidthBudgetBytes(1024, 4), 256);
    assert.strictEqual(perPeerBandwidthBudgetBytes(1024, 0.5), 1024);
    assert.strictEqual(aggregatePeerBandwidth([], { maxPeers: 0.5 }).maxPeers, 1);
  });

  it('counts Buffer and numeric lengths', function () {
    assert.strictEqual(peerBandwidthByteLength(Buffer.from('abcd')), 4);
    assert.strictEqual(peerBandwidthByteLength(12.9), 12);
    assert.strictEqual(peerBandwidthByteLength(null), 0);
  });

  it('rolls the window and snapshots budget share', function () {
    const t0 = 1_000_000;
    let slot = recordPeerBandwidth(null, 'in', 100, t0, 1000);
    slot = recordPeerBandwidth(slot, 'out', 50, t0 + 10, 1000);
    const snap = peerBandwidthSnapshot(slot, t0 + 10, {
      windowMs: 1000,
      budgetBytes: 200
    });
    assert.strictEqual(snap.bytesIn, 100);
    assert.strictEqual(snap.bytesOut, 50);
    assert.strictEqual(snap.windowBytes, 150);
    assert.strictEqual(snap.overBudget, false);
    slot = recordPeerBandwidth(slot, 'in', 100, t0 + 20, 1000);
    const hot = peerBandwidthSnapshot(slot, t0 + 20, { windowMs: 1000, budgetBytes: 200 });
    assert.strictEqual(hot.windowBytes, 250);
    assert.strictEqual(hot.overBudget, true);
    const rolled = recordPeerBandwidth(slot, 'out', 8, t0 + 2000, 1000);
    assert.strictEqual(rolled.bytesIn, 200);
    assert.strictEqual(rolled.windowBytesIn, 0);
    assert.strictEqual(rolled.windowBytesOut, 8);
  });

  it('aggregates node-wide usage against the L1 window', function () {
    const a = peerBandwidthSnapshot(
      recordPeerBandwidth(null, 'in', 10, 1, 600000),
      1,
      { windowMs: 600000, windowBytes: 100, maxPeers: 2 }
    );
    const b = peerBandwidthSnapshot(
      recordPeerBandwidth(null, 'out', 90, 1, 600000),
      1,
      { windowMs: 600000, windowBytes: 100, maxPeers: 2 }
    );
    const sum = aggregatePeerBandwidth([a, b], {
      windowMs: 600000,
      windowBytes: 100,
      maxPeers: 2
    });
    assert.strictEqual(sum.windowBytes, 100);
    assert.strictEqual(sum.peerBudgetBytes, 50);
    assert.strictEqual(sum.overBudget, false);
  });
});

describe('@fabric/core Peer bandwidth overlay', function () {
  it('knownPeers and bandwidthSummary include L1 budget fields', function () {
    const peer = new Peer({ listen: false, networking: false, peersDb: null, upnp: false, peers: [] });
    peer._recordPeerBandwidth('127.0.0.1:7777', 'in', 1024);
    peer._recordPeerBandwidth('127.0.0.1:7777', 'out', 2048);
    peer._state.peers = {
      id1: { id: 'id1', address: '127.0.0.1:7777', score: 1 }
    };
    const row = peer.knownPeers.find((p) => p.address === '127.0.0.1:7777');
    assert.ok(row);
    assert.strictEqual(row.bytesIn, 1024);
    assert.strictEqual(row.bytesOut, 2048);
    assert.strictEqual(row.windowBytes, 3072);
    assert.strictEqual(row.budgetBytes, 32768);
    assert.strictEqual(row.overBudget, false);
    const sum = peer.bandwidthSummary;
    assert.strictEqual(sum.peerBudgetBytes, 32768);
    assert.strictEqual(sum.windowBudgetBytes, 1024 * 1024);
    assert.strictEqual(sum.bytesIn, 1024);
    assert.strictEqual(sum.bytesOut, 2048);
    assert.strictEqual(sum.maxPeers, 32);
  });
});
}

// Moved from tests/peer.sidechainPatch.auth.js.
{

const assert = require('assert');
const Key = require('../types/key');
const Message = require('../types/message');
const Peer = require('../types/peer');
const sidechainState = require('../types/chain').sidechain;
const bfs = require('../types/beacon');
const { offlinePeerSettings } = require('./helpers/peer');

function legacyBody (msg) {
  return Message.tryParseLegacyBody(Message.fromBuffer(msg.toBuffer())).value;
}

describe('Peer SIDECHAIN_STATE_PATCH authorization', function () {
  it('fail-closes when no federation validators are configured', function () {
    const peer = new Peer(offlinePeerSettings());
    let emitted = false;
    peer.on('sidechain:patch', () => { emitted = true; });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: {
        type: sidechainState.SIDECHAIN_STATE_PATCH_TYPE,
        basisClock: 0,
        basisDigest: 'aa'.repeat(32),
        patches: [{ op: 'add', path: '/x', value: 1 }]
      }
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.strictEqual(emitted, false);
  });

  it('rejects malformed SIDECHAIN_STATE_PATCH bodies', function () {
    const key = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const peer = new Peer(offlinePeerSettings({
      distributed: { federation: { validators: [key.pubkey], threshold: 1 } }
    }));
    let emitted = false;
    peer.on('sidechain:patch', () => { emitted = true; });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: { not: 'a patch' }
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.strictEqual(emitted, false);
  });

  it('rejects missing or invalid federationWitness even when validators are set', function () {
    const key = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const peer = new Peer(offlinePeerSettings({
      distributed: { federation: { validators: [key.pubkey], threshold: 1 } }
    }));
    let emitted = false;
    peer.on('sidechain:patch', () => { emitted = true; });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: {
        type: sidechainState.SIDECHAIN_STATE_PATCH_TYPE,
        basisClock: 0,
        basisDigest: 'aa'.repeat(32),
        patches: [{ op: 'add', path: '/x', value: 1 }]
      }
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.strictEqual(emitted, false);

    const attacker = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const signed = sidechainState.buildSignedSidechainPatchMessage({
      proposal: {
        basisClock: 0,
        basisDigest: 'aa'.repeat(32),
        patches: [{ op: 'add', path: '/x', value: 1 }]
      },
      signKey: attacker
    });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: legacyBody(signed)
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.strictEqual(emitted, false);
  });

  it('emits sidechain:patch when federationWitness meets threshold', function () {
    const key = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const peer = new Peer(offlinePeerSettings({
      distributed: {
        federation: {
          validators: [key.pubkey],
          threshold: 1
        }
      }
    }));
    const proposal = {
      basisClock: 0,
      basisDigest: 'aa'.repeat(32),
      patches: [{ op: 'add', path: '/x', value: 1 }]
    };
    const signed = sidechainState.buildSignedSidechainPatchMessage({
      proposal,
      signKey: key
    });
    const body = legacyBody(signed);
    let got = null;
    peer.on('sidechain:patch', (ev) => { got = ev; });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: body
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.ok(got);
    assert.ok(got.proposal);
    assert.ok(got.federationWitness);
  });

  it('suppresses replay of the same patch under a differently signed envelope', function () {
    const key = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
    const key2 = new Key({ private: '2222222222222222222222222222222222222222222222222222222222222222' });
    const peer = new Peer(offlinePeerSettings({
      distributed: {
        federation: {
          validators: [key.pubkey, key2.pubkey],
          threshold: 1
        }
      }
    }));
    const proposal = {
      basisClock: 0,
      basisDigest: 'cc'.repeat(32),
      patches: [{ op: 'add', path: '/replay', value: 1 }]
    };
    const first = sidechainState.buildSignedSidechainPatchMessage({ proposal, signKey: key });
    const second = sidechainState.buildSignedSidechainPatchMessage({ proposal, signKey: key2 });
    let count = 0;
    peer.on('sidechain:patch', () => { count += 1; });
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: legacyBody(first)
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    peer._handleGenericMessage({
      type: 'SIDECHAIN_STATE_PATCH',
      object: legacyBody(second)
    }, { name: 'peer@127.0.0.1:7778' }, null, null, {});
    assert.strictEqual(count, 1);
  });

  it('honors FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS for patch authz', function () {
    const key = new Key({ private: '3333333333333333333333333333333333333333333333333333333333333333' });
    const prevV = process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
    const prevT = process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
    process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS = key.pubkey;
    process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD = '1';
    try {
      const peer = new Peer(offlinePeerSettings());
      const signed = sidechainState.buildSignedSidechainPatchMessage({
        proposal: {
          basisClock: 0,
          basisDigest: 'bb'.repeat(32),
          patches: [{ op: 'add', path: '/env', value: 1 }]
        },
        signKey: key
      });
      let got = null;
      peer.on('sidechain:patch', (ev) => { got = ev; });
      peer._handleGenericMessage({
        type: 'SIDECHAIN_STATE_PATCH',
        object: legacyBody(signed)
      }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
      assert.ok(got);
    } finally {
      if (prevV == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS = prevV;
      if (prevT == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD = prevT;
    }
  });

  it('reads FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD when validators come from settings', function () {
    const key = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const other = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const prevT = process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
    const prevV = process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
    delete process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
    process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD = '2';
    try {
      const peer = new Peer(Object.assign(offlinePeerSettings(), {
        distributed: {
          federation: {
            validators: [key.pubkey, other.pubkey],
            threshold: 1
          }
        }
      }));
      assert.strictEqual(peer._distributedFederationThresholdFromSettings(), 2);
    } finally {
      if (prevV == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS = prevV;
      if (prevT == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD = prevT;
    }
  });

  it('defaults the threshold to a strict majority when none is configured', function () {
    const prevT = process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
    const prevV = process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
    delete process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
    delete process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
    try {
      const validators = ['11', '22', '33'].map((b) => new Key({ private: b.repeat(32) }).pubkey);
      const peer = new Peer(Object.assign(offlinePeerSettings(), {
        distributed: { federation: { validators } }
      }));
      assert.strictEqual(peer._distributedFederationThresholdFromSettings(), 2);
    } finally {
      if (prevV == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_VALIDATORS = prevV;
      if (prevT == null) delete process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD;
      else process.env.FABRIC_DISTRIBUTED_FEDERATION_THRESHOLD = prevT;
    }
  });
});

function signedFederationCarrier (key, type, object) {
  const body = Object.assign({ type }, object);
  return Message.fromVector(['GenericMessage', JSON.stringify(body)]).signWithKey(key);
}

function carrierObject (wire) {
  const raw = wire && (wire.data != null ? wire.data : wire.raw && wire.raw.data);
  return JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
}

describe('Peer FederationSignRequest / FederationSignResponse', function () {
  it('ignores FederationSign* when no validators are configured', function () {
    const peer = new Peer(offlinePeerSettings());
    let req = null;
    let res = null;
    peer.on('federation:sign-request', (ev) => { req = ev; });
    peer.on('federation:sign-response', (ev) => { res = ev; });
    peer._handleGenericMessage({
      type: 'FederationSignRequest',
      object: { type: 'FederationSignRequest', commitmentDigest: 'aa', epoch: { clock: 1 } }
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    peer._handleGenericMessage({
      type: 'FederationSignResponse',
      object: { type: 'FederationSignResponse', commitmentDigest: 'aa', pubkey: 'bb', signature: 'cc' }
    }, { name: 'peer@127.0.0.1:7777' }, null, null, {});
    assert.strictEqual(req, null);
    assert.strictEqual(res, null);
  });

  it('rejects FederationSign* from non-validator AMP signers', function () {
    const validator = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const outsider = new Key({ private: '5555555555555555555555555555555555555555555555555555555555555555' });
    const peer = new Peer(offlinePeerSettings({
      distributed: { federation: { validators: [validator.pubkey], threshold: 1 } }
    }));
    const epoch = { clock: 2, height: 2, blockHash: 'ee'.repeat(32) };
    const digest = bfs.epochCommitmentDigestHex(epoch);
    let req = null;
    peer.on('federation:sign-request', (ev) => { req = ev; });
    const wire = signedFederationCarrier(outsider, 'FederationSignRequest', {
      commitmentDigest: digest,
      epoch,
      validators: [validator.pubkey],
      threshold: 1
    });
    peer._handleGenericMessage({
      type: 'FederationSignRequest',
      object: carrierObject(wire)
    }, { name: 'peer@127.0.0.1:7777' }, null, wire, {});
    assert.strictEqual(req, null);
  });

  it('emits federation:sign-request and federation:sign-response when validator-signed', function () {
    const key = new Key({ private: '4444444444444444444444444444444444444444444444444444444444444444' });
    const peer = new Peer(offlinePeerSettings({
      distributed: { federation: { validators: [key.pubkey], threshold: 1 } }
    }));
    const epoch = { clock: 2, height: 2, blockHash: 'ee'.repeat(32) };
    const digest = bfs.epochCommitmentDigestHex(epoch);
    let req = null;
    let res = null;
    let relayed = 0;
    peer.relayFrom = () => { relayed += 1; };
    peer.on('federation:sign-request', (ev) => { req = ev; });
    peer.on('federation:sign-response', (ev) => { res = ev; });

    const reqWire = signedFederationCarrier(key, 'FederationSignRequest', {
      commitmentDigest: digest,
      epoch,
      validators: [key.pubkey],
      threshold: 1
    });
    peer._handleGenericMessage({
      type: 'FederationSignRequest',
      object: carrierObject(reqWire)
    }, { name: 'peer@127.0.0.1:7777' }, null, reqWire, {});

    const resWire = signedFederationCarrier(key, 'FederationSignResponse', {
      commitmentDigest: digest,
      pubkey: key.pubkey,
      signature: 'ff'.repeat(32)
    });
    peer._handleGenericMessage({
      type: 'FederationSignResponse',
      object: carrierObject(resWire)
    }, { name: 'peer@127.0.0.1:7777' }, null, resWire, {});

    assert.ok(req && req.request);
    assert.ok(res && res.response);
    assert.strictEqual(req.request.threshold, 1);
    assert.strictEqual(res.response.pubkey, key.pubkey);
    assert.strictEqual(relayed, 0);
  });

  it('rejects FederationSignRequest when commitmentDigest mismatches epoch', function () {
    const key = new Key({ private: '6666666666666666666666666666666666666666666666666666666666666666' });
    const peer = new Peer(offlinePeerSettings({
      distributed: { federation: { validators: [key.pubkey], threshold: 1 } }
    }));
    const epoch = { clock: 3, height: 3, blockHash: '11'.repeat(32) };
    let req = null;
    peer.on('federation:sign-request', (ev) => { req = ev; });
    const wire = signedFederationCarrier(key, 'FederationSignRequest', {
      commitmentDigest: '00'.repeat(32),
      epoch,
      validators: [key.pubkey],
      threshold: 1
    });
    peer._handleGenericMessage({
      type: 'FederationSignRequest',
      object: carrierObject(wire)
    }, { name: 'peer@127.0.0.1:7777' }, null, wire, {});
    assert.strictEqual(req, null);
  });
});
}
