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
});
