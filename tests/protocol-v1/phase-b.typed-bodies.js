'use strict';

/**
 * Strict Protocol V1 — Phase B typed field-layout bodies (registered schemas).
 * Peer accepts JSON (legacy) or field layouts via Message.tryParseMessageBody.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../../types/message');
const { wrapOnionPath, xOnlyFromKey } = require('../../functions/fabricOnion');
const {
  offlinePeer,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  wireConn,
  Key
} = require('./helpers');

describe('protocol-v1 phase-b typed bodies', function () {
  it('P2P_PING fromFields is parsed and answers P2P_PONG on direct', function () {
    const peer = offlinePeer({ constraints: { peers: { max: 32 } } });
    const author = new Key();
    const msg = Message.fromFields('P2P_PING', { nonce: 'phase-b-ping-1' }).signWithKey(author);
    assert.strictEqual(msg.toFields().nonce, 'phase-b-ping-1');
    assert.strictEqual(Message.tryParseMessageBody(msg).encoding, 'fields');

    const originName = '127.0.0.1:17600';
    const originWrites = [];
    peer.connections[originName] = wireConn(originWrites);
    peer.peers[originName] = { publicKey: author.pubkey };
    peer._addressToId[originName] = 'ping-peer';
    peer._state.peers = {
      'ping-peer': { id: 'ping-peer', address: originName, score: 200, publicKey: author.pubkey }
    };

    peer._handleFabricMessage(msg.toBuffer(), { name: originName }, null);
    assert.ok(originWrites.length >= 1, 'expected PONG write');
    assert.strictEqual(Message.fromBuffer(originWrites[0]).type, 'P2P_PONG');
  });

  it('P2P_PONG fromFields survives foreignRelay without cutting forwarder', function () {
    const peer = offlinePeer({ constraints: { peers: { max: 32 } } });
    const author = new Key();
    const msg = Message.fromFields('P2P_PONG', { nonce: 'phase-b-pong' }).signWithKey(author);
    const originName = '127.0.0.1:17610';
    const { before, after } = deliver({
      peer,
      inner: msg,
      mode: 'foreignRelay',
      authorKey: author,
      originName,
      otherEdges: ['127.0.0.1:17611']
    });
    assertLocalObserve(before, after, { allowMesh: true });
  });

  it('P2P_PEERING_OFFER fromFields enqueues candidate on direct', function () {
    const peer = offlinePeer({
      constraints: { peers: { max: 32 } },
      peering: { maxCandidates: 8 }
    });
    const author = new Key();
    const msg = Message.fromFields('P2P_PEERING_OFFER', {
      transport: 'fabric',
      host: '203.0.113.77',
      port: 17777,
      peeringHop: 5
    }).signWithKey(author);
    assert.strictEqual(Message.tryParseMessageBody(msg).encoding, 'fields');

    const { after } = deliver({
      peer,
      inner: msg,
      mode: 'direct',
      authorKey: author,
      originName: '127.0.0.1:17640',
      otherEdges: ['127.0.0.1:17641']
    });
    assert.ok(after.candidates >= 1);
    assert.ok(peer._candidateKeys.has('203.0.113.77:17777'));
  });

  it('P2P_PEER_GOSSIP fromFields relays on direct', function () {
    const peer = offlinePeer({
      gossip: { maxRelaysPerOriginPerMinute: 10 },
      constraints: { peers: { max: 32 } }
    });
    const author = new Key();
    const msg = Message.fromFields('P2P_PEER_GOSSIP', {
      host: '198.51.100.77',
      port: 7777,
      gossipHop: 5,
      nonce: 'fields-gossip'
    }).signWithKey(author);

    const originName = '127.0.0.1:17650';
    const other = '127.0.0.1:17651';
    const { edgeWrites, after } = deliver({
      peer,
      inner: msg,
      mode: 'direct',
      authorKey: author,
      originName,
      otherEdges: [other]
    });
    assert.strictEqual(after.banned, false);
    assert.ok(edgeWrites[other].length >= 1, 'expected gossip mesh relay');
  });

  it('P2P_PEER_ANNOUNCE fromFields round-trips', function () {
    const msg = Message.fromFields('P2P_PEER_ANNOUNCE', {
      host: '192.0.2.10',
      port: 7777
    }).signWithKey(new Key());
    const parsed = Message.tryParseMessageBody(msg);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.encoding, 'fields');
    assert.strictEqual(parsed.value.host, '192.0.2.10');
    assert.strictEqual(parsed.value.port, 7777);
  });

  it('P2P_FORWARD fromFields peels typed body to chat payload', function () {
    const { peer, destKey } = peelReadyPeer();
    const author = new Key();
    const originName = '127.0.0.1:17620';
    const other = '127.0.0.1:17621';
    peer.connections[originName] = wireConn([]);
    peer.connections[other] = wireConn([]);
    peer.peers[originName] = { publicKey: author.pubkey };

    const chat = Message.fromVector(['P2P_CHAT_MESSAGE', 'typed-forward-chat']).signWithKey(author);
    const outer = Message.fromFields('P2P_FORWARD', {
      nextPeer: xOnlyFromKey(destKey),
      ttl: 1,
      inner: chat.toBuffer()
    }).signWithKey(author);

    const chats = [];
    peer.on('chat', (body) => chats.push(body));
    peer._handleFabricMessage(outer.toBuffer(), { name: originName }, null);

    assert.strictEqual(chats.length, 1);
    assert.strictEqual(chats[0].text, 'typed-forward-chat');
  });

  it('registered schemas are listed for Phase B opcodes', function () {
    assert.ok(Message.getBodySchema('P2P_PING'));
    assert.ok(Message.getBodySchema('P2P_PONG'));
    assert.ok(Message.getBodySchema('P2P_FORWARD'));
    assert.ok(Message.getBodySchema('P2P_PEER_GOSSIP'));
    assert.ok(Message.getBodySchema('P2P_PEERING_OFFER'));
    assert.ok(Message.getBodySchema('P2P_PEER_ANNOUNCE'));
    assert.strictEqual(Message.getBodySchema('P2P_CHAT_MESSAGE'), null);
  });

  it('legacy JSON PING is dropped and counted; no pong', function () {
    const peer = offlinePeer();
    const author = new Key();
    const msg = Message.fromVector(['P2P_PING', JSON.stringify({ nonce: 'json-ping' })]).signWithKey(author);
    assert.strictEqual(Message.tryParseMessageBody(msg).encoding, 'json');
    const originName = '127.0.0.1:17660';
    const writes = [];
    peer.connections[originName] = wireConn(writes);
    peer.peers[originName] = { publicKey: author.pubkey };
    peer._handleFabricMessage(msg.toBuffer(), { name: originName }, null);
    assert.strictEqual(writes.length, 0);
    assert.deepStrictEqual(peer.jsonBodyCounts(), { P2P_PING: 1 });
  });

  it('wrapOnionPath + fromFields FORWARD agree on peel path', function () {
    const { peer, destKey } = peelReadyPeer();
    const author = new Key();
    const chat = Message.fromVector(['P2P_CHAT_MESSAGE', 'onion-fields']).signWithKey(author);
    const viaOnion = wrapOnionPath({
      path: [xOnlyFromKey(destKey)],
      payload: chat,
      key: author
    });
    const viaFields = Message.fromFields('P2P_FORWARD', {
      nextPeer: xOnlyFromKey(destKey),
      ttl: 1,
      inner: chat.toBuffer()
    }).signWithKey(author);

    assert.strictEqual(viaOnion.type, 'P2P_FORWARD');
    assert.strictEqual(viaFields.type, 'P2P_FORWARD');
    assert.deepStrictEqual(viaOnion.toFields().nextPeer, viaFields.toFields().nextPeer);
    assert.strictEqual(viaOnion.toFields().ttl, viaFields.toFields().ttl);

    const chats = [];
    peer.on('chat', (b) => chats.push(b));
    const origin = '127.0.0.1:17630';
    peer.connections[origin] = wireConn([]);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer._handleFabricMessage(viaFields.toBuffer(), { name: origin }, null);
    assert.strictEqual(chats.length, 1);
  });
});
