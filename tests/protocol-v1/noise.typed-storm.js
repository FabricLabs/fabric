'use strict';

/**
 * Strict Protocol V1 — live TCP+NOISE storm of typed, signed Fabric Messages.
 * Extends chaosPeers: uses first-class opcodes (not only P2P_BASE_MESSAGE).
 */

const assert = require('assert');
const crypto = require('crypto');
const { describe, it, afterEach } = require('mocha');

const Message = require('../../types/message');
const Peer = require('../../types/peer');
const { fuzzPeerChaosIterations } = require('../fuzz/helpers');
const {
  NODEB,
  hubBaseSettings,
  memberBaseSettings,
  waitUntil,
  getFreePort
} = require('../helpers/peer');
const { BASE_V1_TYPES, defaultOkBody, signFrame, signUnknownOpcode } = require('./helpers');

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
