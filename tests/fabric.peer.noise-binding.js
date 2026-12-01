'use strict';

const assert = require('assert');
const net = require('net');
const Peer = require('../types/peer');
const noise = require('../functions/noiseProtocolStream');

const NODEA = require('../settings/node-a');
const NODEB = require('../settings/node-b');

function getFreePort () {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function offline (extra = {}) {
  return Object.assign({ listen: false, port: 0, upnp: false, peers: [], networking: false, peersDb: null }, extra);
}

/**
 * A man in the middle that finishes its own Noise handshake with each side
 * and relays every decrypted frame unchanged to the other.
 */
function startRelayingMitm (listenPort, targetPort) {
  const sockets = [];
  const server = net.createServer((inbound) => {
    sockets.push(inbound);
    const legA = noise({ prologue: Buffer.from('FABRIC') });
    legA.encrypt.pipe(inbound).pipe(legA.decrypt);
    const outbound = net.connect(targetPort, '127.0.0.1');
    sockets.push(outbound);
    const legB = noise({ initiator: true, prologue: Buffer.from('FABRIC') });
    legB.encrypt.pipe(outbound).pipe(legB.decrypt);
    legA.decrypt.on('data', (frame) => legB.encrypt.write(frame));
    legB.decrypt.on('data', (frame) => legA.encrypt.write(frame));
    const swallow = () => {};
    for (const s of [inbound, outbound, legA.encrypt, legA.decrypt, legB.encrypt, legB.decrypt]) s.on('error', swallow);
  });
  return new Promise((resolve) => {
    server.listen(listenPort, '127.0.0.1', () => resolve({
      close: () => {
        for (const s of sockets) s.destroy();
        return new Promise((r) => server.close(() => r()));
      }
    }));
  });
}

describe('@fabric/core/types/peer Noise channel binding', function () {
  this.timeout(20000);
  const running = [];

  afterEach(async function () {
    while (running.length) {
      const p = running.pop();
      try { await p.stop(); } catch (_) {}
    }
  });

  it('binds a direct session to its Noise transport on both sides', async function () {
    const port = await getFreePort();
    const server = new Peer(Object.assign({}, NODEA, offline({ listen: true, port })));
    const client = new Peer(Object.assign({}, NODEB, offline({ networking: true, peers: [`${server.key.pubkey}@localhost:${port}`] })));
    running.push(server, client);
    const sessionOn = (peer) => new Promise((resolve) => peer.once('peer:session', resolve));
    const both = Promise.all([sessionOn(server), sessionOn(client)]);
    await server.start();
    await client.start();
    const [inbound, outbound] = await both;
    assert.strictEqual(inbound.id, client.identity.id);
    assert.strictEqual(outbound.id, server.identity.id);
  });

  it('refuses a session relayed by a man in the middle', async function () {
    const serverPort = await getFreePort();
    const mitmPort = await getFreePort();
    const server = new Peer(Object.assign({}, NODEA, offline({ listen: true, port: serverPort })));
    const client = new Peer(Object.assign({}, NODEB, offline({ networking: true, peers: [`${server.key.pubkey}@localhost:${mitmPort}`] })));
    running.push(server, client);
    const mitm = await startRelayingMitm(mitmPort, serverPort);

    let serverSession = null;
    let clientSession = null;
    server.on('peer:session', (s) => { serverSession = s; });
    client.on('peer:session', (s) => { clientSession = s; });
    const refused = new Promise((resolve) => {
      const onWarn = (w) => {
        if (/channel binding/i.test(String(w))) {
          server.removeListener('warning', onWarn);
          resolve(w);
        }
      };
      server.on('warning', onWarn);
      server.on('error', () => {});
    });
    server.on('error', () => {});
    client.on('error', () => {});
    client.on('warning', () => {});

    try {
      await server.start();
      await client.start();
      const winner = await Promise.race([
        refused.then(() => 'refused'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000))
      ]);
      // Give a wrongly accepted session a moment to surface.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.strictEqual(serverSession, null, 'server accepted a relayed session');
      assert.strictEqual(clientSession, null, 'client accepted a relayed session');
      assert.strictEqual(winner, 'refused');
    } finally {
      await mitm.close();
    }
  });

  describe('_checkSessionNoiseBinding', function () {
    const LOCAL = 'aa'.repeat(32);
    const REMOTE = 'bb'.repeat(32);
    const withConn = (peer, binding) => {
      peer.connections['1.2.3.4:7777'] = { _fabricNoiseBinding: binding, destroy () { this.destroyed = true; } };
      return peer.connections['1.2.3.4:7777'];
    };
    const offer = (noiseBinding) => ({ type: 'P2P_SESSION_OFFER', actor: {}, object: noiseBinding ? { noiseBinding } : {} });

    it('accepts the binding the remote saw (mirror of ours)', function () {
      const peer = new Peer(offline());
      withConn(peer, { local: LOCAL, remote: REMOTE });
      assert.strictEqual(peer._checkSessionNoiseBinding(offer({ local: REMOTE, remote: LOCAL }), '1.2.3.4:7777', 'P2P_SESSION_OFFER'), true);
    });

    it('punishes a binding for another transport', function () {
      const peer = new Peer(offline());
      withConn(peer, { local: LOCAL, remote: REMOTE });
      const reasons = [];
      peer._punishPeerForSessionKeyViolation = (_o, reason) => reasons.push(reason);
      assert.strictEqual(peer._checkSessionNoiseBinding(offer({ local: 'cc'.repeat(32), remote: LOCAL }), '1.2.3.4:7777', 'P2P_SESSION_OFFER'), false);
      assert.match(reasons[0], /does not match/);
    });

    it('punishes a session frame with no binding (no unbound sessions)', function () {
      const peer = new Peer(offline());
      withConn(peer, { local: LOCAL, remote: REMOTE });
      const reasons = [];
      peer._punishPeerForSessionKeyViolation = (_o, reason) => reasons.push(reason);
      assert.strictEqual(peer._checkSessionNoiseBinding(offer(null), '1.2.3.4:7777', 'P2P_SESSION_OFFER'), false);
      assert.match(reasons[0], /no Noise channel binding/);
    });

    it('punishes a malformed binding', function () {
      const peer = new Peer(offline());
      withConn(peer, { local: LOCAL, remote: REMOTE });
      const reasons = [];
      peer._punishPeerForSessionKeyViolation = (_o, reason) => reasons.push(reason);
      assert.strictEqual(peer._checkSessionNoiseBinding(offer({ local: 'zz', remote: LOCAL }), '1.2.3.4:7777', 'P2P_SESSION_OFFER'), false);
      assert.match(reasons[0], /malformed/);
    });

    it('refuses a binding when this transport has none to compare', function () {
      const peer = new Peer(offline());
      peer.on('warning', () => {});
      assert.strictEqual(peer._checkSessionNoiseBinding(offer({ local: REMOTE, remote: LOCAL }), 'nowhere', 'P2P_SESSION_OFFER'), false);
    });
  });
});
