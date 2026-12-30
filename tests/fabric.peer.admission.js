'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const Peer = require('../types/peer');
const {
  PEER_MAX_INBOUND_CONNECTIONS,
  PEER_MAX_INBOUND_PER_IP
} = require('../constants');

function offlinePeer (extra = {}) {
  const peer = new Peer(Object.assign({ listen: false, networking: false, peersDb: null, upnp: false, peers: [] }, extra));
  peer.on('warning', () => {});
  return peer;
}

function fakeSocket (ip, port = 40000) {
  const socket = new EventEmitter();
  socket.remoteAddress = ip;
  socket.remotePort = port;
  return socket;
}

describe('@fabric/core/types/peer inbound admission', function () {
  describe('bans', function () {
    it('hold the IPv4 address, not the ephemeral source port', function () {
      const peer = offlinePeer();
      peer._banPeer('203.0.113.9:50123', 'test');
      assert.strictEqual(peer._isPeerBanned('203.0.113.9:50124'), true);
      assert.strictEqual(peer._isPeerBanned('203.0.113.10:50124'), false);
    });

    it('hold an IPv6 /64, and unwrap IPv4-mapped addresses', function () {
      const peer = offlinePeer();
      peer._banPeer('2001:db8:1:2:aaaa::5:4444', 'test');
      assert.strictEqual(peer._isPeerBanned('2001:db8:1:2:bbbb::9:5555'), true);
      assert.strictEqual(peer._isPeerBanned('[2001:db8:1:2::7]:7777'), true);
      assert.strictEqual(peer._isPeerBanned('2001:db8:1:3::1:5555'), false);
      peer._banPeer('::ffff:198.51.100.7:1000', 'test');
      assert.strictEqual(peer._isPeerBanned('198.51.100.7:2000'), true);
    });

    it('leave other loopback peers alone', function () {
      const peer = offlinePeer();
      peer._banPeer('127.0.0.1:9000', 'test');
      assert.strictEqual(peer._isPeerBanned('127.0.0.1:9000'), true);
      assert.strictEqual(peer._isPeerBanned('127.0.0.1:9001'), false);
    });

    it('refuse a banned IP at accept time from any source port', function () {
      const peer = offlinePeer();
      peer._banPeer('192.0.2.50:41000', 'test');
      const socket = fakeSocket('192.0.2.50', 42000);
      let destroyed = false;
      socket.destroy = () => { destroyed = true; };
      peer._NOISESocketHandler(socket);
      assert.strictEqual(destroyed, true);
    });
  });

  describe('caps', function () {
    it('defaults the server to the inbound maximum', function () {
      const peer = new Peer({ listen: true, port: 0, networking: false, peersDb: null, upnp: false, peers: [] });
      assert.strictEqual(peer.server.maxConnections, PEER_MAX_INBOUND_CONNECTIONS);
      const custom = new Peer({ listen: true, port: 0, networking: false, peersDb: null, upnp: false, peers: [], constraints: { inbound: { max: 12 } } });
      assert.strictEqual(custom.server.maxConnections, 12);
    });

    it('limits concurrent sockets per IP and frees a slot when one closes', function () {
      const peer = offlinePeer();
      const sockets = [];
      let admitted = 0;
      for (let i = 0; i < PEER_MAX_INBOUND_PER_IP + 3; i++) {
        const socket = fakeSocket('198.51.100.20', 40000 + i);
        sockets.push(socket);
        if (peer._admitInbound(socket)) admitted++;
      }
      assert.strictEqual(admitted, PEER_MAX_INBOUND_PER_IP);
      assert.strictEqual(peer._admitInbound(fakeSocket('198.51.100.21')), true, 'another IP is unaffected');
      sockets[0].emit('close');
      sockets[0].emit('close');
      assert.strictEqual(peer._admitInbound(fakeSocket('198.51.100.20')), true);
      assert.strictEqual(peer._admitInbound(fakeSocket('198.51.100.20')), false);
    });

    it('counts an IPv6 /64 as one source and exempts loopback', function () {
      const peer = offlinePeer({ constraints: { inbound: { perIp: 2 } } });
      assert.strictEqual(peer._admitInbound(fakeSocket('2001:db8:9:9::1')), true);
      assert.strictEqual(peer._admitInbound(fakeSocket('2001:db8:9:9::2')), true);
      assert.strictEqual(peer._admitInbound(fakeSocket('2001:db8:9:9:ffff::3')), false);
      for (let i = 0; i < 10; i++) assert.strictEqual(peer._admitInbound(fakeSocket('127.0.0.1')), true);
    });
  });

  describe('dial targets learned from the network', function () {
    const queued = (peer, host, origin) => {
      const before = peer.candidates.length;
      peer._enqueuePeeringCandidate(host, 7777, { origin, learned: true });
      return peer.candidates.length > before;
    };

    it('a public peer cannot point this node at internal addresses', function () {
      const peer = offlinePeer();
      const from = '203.0.113.5:7777';
      assert.strictEqual(queued(peer, '8.8.8.8', from), true);
      for (const host of ['127.0.0.1', '::1', 'localhost', '10.0.0.5', '172.16.1.1', '192.168.1.1', '100.64.0.1', 'fd00::1', '169.254.169.254', 'fe80::1', '0.0.0.0', '::', '224.0.0.1', '255.255.255.255']) {
        assert.strictEqual(queued(peer, host, from), false, host);
      }
    });

    it('a LAN or local peer may offer addresses on its own kind of network', function () {
      const peer = offlinePeer();
      assert.strictEqual(queued(peer, '127.0.0.2', '127.0.0.1:9000'), true);
      assert.strictEqual(queued(peer, '192.168.1.9', '192.168.1.2:7777'), true);
      assert.strictEqual(queued(peer, '10.1.2.3', '[::ffff:127.0.0.1]:9000'), true);
      assert.strictEqual(queued(peer, '127.0.0.3', '192.168.1.2:7777'), false, 'a LAN peer cannot reach this host\'s loopback');
      assert.strictEqual(queued(peer, '169.254.169.254', '10.0.0.2:7777'), false, 'link-local stays off without allowPrivate');
    });

    it('peering.allowPrivate lifts the private and link-local rules, never the unroutable one', function () {
      const peer = offlinePeer({ peering: { allowPrivate: true } });
      assert.strictEqual(queued(peer, '169.254.169.254', '203.0.113.5:1'), true);
      assert.strictEqual(queued(peer, '127.0.0.1', '203.0.113.5:1'), true);
      assert.strictEqual(queued(peer, '0.0.0.0', '203.0.113.5:1'), false);
    });

    it('resolves a hostname before dialing and refuses one that points inside', async function () {
      const dns = require('dns');
      const original = dns.lookup;
      const dialed = [];
      const peer = offlinePeer();
      peer._connect = (addr) => dialed.push(addr);
      try {
        dns.lookup = (host, opts, cb) => cb(null, host === 'inside.example' ? [{ address: '10.0.0.9', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
        peer._dialPeeringCandidate('inside.example:7777', 'inside.example', { origin: '203.0.113.5:7777' });
        peer._dialPeeringCandidate('outside.example:7777', 'outside.example', { origin: '203.0.113.5:7777' });
        peer._dialPeeringCandidate('198.51.100.1:7777', '198.51.100.1', { origin: '203.0.113.5:7777' });
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        dns.lookup = original;
      }
      assert.deepStrictEqual(dialed.sort(), ['198.51.100.1:7777', 'outside.example:7777']);
    });

    it('classifies every spelling of an IPv6 address the same way', function () {
      const peer = offlinePeer();
      const from = '203.0.113.5:7777';
      for (const host of ['::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:0:0:1', '0000::0001', '::ffff:a9fe:a9fe', '::ffff:c0a8:1', '::7f00:1', '64:ff9b::a00:1', '2002:c0a8:101::1', '0:0:0:0:0:0:0:0', 'FE80:0::1', '[::ffff:10.0.0.1]', 'fe80::1%eth0']) {
        assert.strictEqual(queued(peer, host, from), false, host);
      }
      assert.strictEqual(queued(peer, '2606:4700::1111', from), true);
      assert.strictEqual(queued(peer, '::ffff:8.8.4.4', from), true);
    });

    it('dials the address the lookup checked, not the name again', async function () {
      const dns = require('dns');
      const original = dns.lookup;
      const dialed = [];
      const peer = offlinePeer();
      peer._connect = (addr, opts) => dialed.push([addr, opts && opts.address]);
      try {
        dns.lookup = (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
        peer._dialPeeringCandidate('rebind.example:7777', 'rebind.example', { origin: '203.0.113.5:7777' });
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        dns.lookup = original;
      }
      assert.deepStrictEqual(dialed, [['rebind.example:7777', '93.184.216.34']]);
    });

    it('a queued learned candidate keeps its origin after other candidates leave the queue', function () {
      const peer = offlinePeer({ peering: { maxCandidates: 2 } });
      const dialed = [];
      peer._connect = (addr) => dialed.push(addr);
      // Queued before the filter could know better (e.g. a policy change):
      // provenance must still be checked at dial time.
      peer._enqueuePeeringCandidate('198.51.100.40', 7777, { origin: '203.0.113.5:7777', learned: true });
      peer.candidates[0].host = '10.0.0.40';
      peer._enqueuePeeringCandidate('198.51.100.41', 7777, { origin: '203.0.113.5:7777', learned: true });
      peer.candidates.splice(1, 1);
      peer._enqueuePeeringCandidate('198.51.100.42', 7777, { origin: '203.0.113.5:7777', learned: true });
      peer._fillPeerSlots();
      assert.ok(!dialed.some((a) => a.startsWith('10.0.0.40')), JSON.stringify(dialed));
    });

    it('a learned hostname is checked again on every later dial, including from the registry after a restart', async function () {
      const dns = require('dns');
      const net = require('net');
      const originalLookup = dns.lookup;
      const originalCreate = net.createConnection;
      const opened = [];
      let answer = '93.184.216.34';
      const settle = () => new Promise((resolve) => setImmediate(resolve));
      try {
        dns.lookup = (host, opts, cb) => cb(null, [{ address: answer, family: 4 }]);
        net.createConnection = (port, host) => {
          opened.push(`${host}:${port}`);
          const socket = new EventEmitter();
          socket.setTimeout = () => {};
          socket.unref = () => {};
          socket.setNoDelay = () => {};
          socket.setKeepAlive = () => {};
          socket.write = () => true;
          socket.end = () => {};
          socket.destroy = () => { setImmediate(() => socket.emit('close')); };
          setImmediate(() => socket.destroy());
          return socket;
        };
        const peer = offlinePeer();
        peer._scheduleReconnect = () => {};
        peer._dialPeeringCandidate('rebind.example:7777', 'rebind.example', { origin: '203.0.113.5:7777' });
        await settle();
        await settle();
        assert.deepStrictEqual(opened, ['93.184.216.34:7777'], 'first dial uses the checked address');
        const entry = Object.values(peer._state.peers).find((e) => e.address === 'rebind.example:7777');
        assert.ok(entry && entry.learned, 'the registry remembers the target was learned');

        // The name now points inside. A reconnect, or a new process loading
        // the same registry, must not dial it.
        answer = '169.254.169.254';
        peer._outboundDialTargets.clear();
        delete peer.connections['rebind.example:7777'];
        peer._connect('rebind.example:7777');
        const restarted = offlinePeer();
        restarted._state.peers = JSON.parse(JSON.stringify(peer._state.peers));
        restarted._connect('rebind.example:7777');
        await settle();
        assert.deepStrictEqual(opened, ['93.184.216.34:7777'], JSON.stringify(opened));

        // An operator may still choose the target; that clears the mark.
        answer = '93.184.216.34';
        restarted._connect('rebind.example:7777', { trusted: true });
        assert.strictEqual(restarted._learnedTargetOrigin('rebind.example:7777'), null);
      } finally {
        dns.lookup = originalLookup;
        net.createConnection = originalCreate;
      }
    });

    it('a local caller may queue any address; only network-learned candidates are filtered', function () {
      const peer = offlinePeer();
      peer._enqueuePeeringCandidate('127.0.0.1', 7777);
      peer._enqueuePeeringCandidate('10.0.0.5', 7777, { origin: '203.0.113.5:7777' });
      assert.deepStrictEqual(peer.candidates.map((c) => c.host), ['127.0.0.1', '10.0.0.5']);
      assert.strictEqual(queued(peer, '10.0.0.6', '203.0.113.5:7777'), false);
    });
  });

  describe('outbound slots', function () {
    it('dials no candidates once the peer table is full', function () {
      const peer = offlinePeer({ constraints: { peers: { max: 1 } } });
      const dialed = [];
      peer._connect = (addr) => dialed.push(addr);
      peer.connections['203.0.113.1:7777'] = {};
      peer.candidates.push({ host: '198.51.100.2', port: 7777 });
      peer._fillPeerSlots();
      assert.deepStrictEqual(dialed, []);
      delete peer.connections['203.0.113.1:7777'];
      peer._fillPeerSlots();
      assert.deepStrictEqual(dialed, ['198.51.100.2:7777']);
    });
  });
});
