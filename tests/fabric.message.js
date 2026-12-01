'use strict';

const {
  MAGIC_BYTES,
  VERSION_NUMBER,
  HEADER_SIZE,
  MAX_MESSAGE_SIZE,
  OP_CYCLE,
  P2P_IDENT_REQUEST,
  P2P_IDENT_RESPONSE,
  P2P_ROOT,
  P2P_PING,
  P2P_PONG,
  P2P_INSTRUCTION,
  P2P_BASE_MESSAGE,
  P2P_STATE_ROOT,
  P2P_STATE_COMMITTMENT,
  P2P_STATE_CHANGE,
  P2P_TRANSACTION,
  P2P_CALL,
  P2P_MESSAGE_RECEIPT,
  P2P_GENERIC,
  P2P_START_CHAIN,
  P2P_SESSION_ACK,
  LIGHTNING_WARNING,
  LIGHTNING_INIT,
  LIGHTNING_ERROR,
  LIGHTNING_PING,
  LIGHTNING_PONG,
  LIGHTNING_OPEN_CHANNEL,
  LIGHTNING_ACCEPT_CHANNEL,
  LIGHTNING_UPDATE_ADD_HTLC
} = require('../constants');

const Message = require('../types/message');
const Key = require('../types/key');
const Hash256 = require('../types/hash256');
const assert = require('assert');
const fs = require('fs');
const {
  OUTPUT_PATH,
  CATALOG_BEGIN,
  CATALOG_END,
  collectCatalog,
  catalogBlock
} = Message.wireCatalog;

// Create a key with a private key for signing
const key = new Key({
  private: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
});

const example = {
  type: 'Call',
  data: {
    method: 'test',
    params: []
  }
};

describe('@fabric/core/types/message', function () {
  describe('Message', function () {
    it('is available from @fabric/core', function () {
      assert.strictEqual(Message instanceof Function, true);
    });

    it('caps a frame at the largest one Noise message carries', function () {
      const { MAX_FRAME_BYTES } = require('../constants');
      const NOISE_MESSAGE_SIZE = 65535; // noise-protocol-stream MESSAGE_SIZE
      const NOISE_MAC_BYTES = 16;
      assert.strictEqual(MAX_FRAME_BYTES, NOISE_MESSAGE_SIZE - NOISE_MAC_BYTES);
      assert.strictEqual(MAX_MESSAGE_SIZE, MAX_FRAME_BYTES - HEADER_SIZE);
      assert.strictEqual(Message.MAX_MESSAGE_SIZE, MAX_MESSAGE_SIZE);
    });

    it('toBuffer throws when a fromVector (JSON) frame exceeds MAX_FRAME_BYTES', function () {
      const { MAX_FRAME_BYTES } = require('../constants');
      const body = JSON.stringify({ blob: 'x'.repeat(MAX_MESSAGE_SIZE) });
      const msg = Message.fromVector(['GenericMessage', body]);
      assert.ok(msg.asRaw().length > MAX_FRAME_BYTES);
      assert.throws(() => msg.toBuffer(), (err) => err instanceof RangeError && /MAX_FRAME_BYTES/.test(err.message));
      assert.strictEqual(Message.MAX_FRAME_BYTES, MAX_FRAME_BYTES);
    });

    it('round-trips a body at exactly MAX_MESSAGE_SIZE', function () {
      // AMP bodies carry no inline length prefix — the body length lives in the
      // header `size` field — so a MAX_MESSAGE_SIZE-byte payload is the limit
      // exactly. Build it from bytes (not characters) so multi-byte UTF-8 cannot
      // make the test lie about the wire size.
      const payload = Buffer.alloc(MAX_MESSAGE_SIZE, 'x');
      assert.strictEqual(Buffer.byteLength(payload), MAX_MESSAGE_SIZE);
      const full = Message.fromVector(['P2P_BASE_MESSAGE', payload.toString('utf8')]);
      const buf = full.toBuffer();
      assert.strictEqual(buf.length, HEADER_SIZE + MAX_MESSAGE_SIZE);
      assert.strictEqual(Buffer.from(full.raw.size).readUInt32BE(0), MAX_MESSAGE_SIZE, 'header size field equals the body byte length');
      const parsed = Message.fromBuffer(buf);
      assert.strictEqual(parsed.raw.data.length, MAX_MESSAGE_SIZE);
      assert.ok(parsed.raw.data.equals(payload));
    });

    it('a multi-byte body is bounded by bytes, not characters', function () {
      const chars = Math.floor(MAX_MESSAGE_SIZE / 3); // '€' is 3 bytes in UTF-8
      const text = '€'.repeat(chars);
      const m = Message.fromVector(['P2P_BASE_MESSAGE', text]);
      assert.strictEqual(m.raw.data.length, Buffer.byteLength(text, 'utf8'));
      assert.ok(m.raw.data.length <= MAX_MESSAGE_SIZE);
    });

    it('can compose from a vector', async function prove () {
      const message = Message.fromVector(['Call', JSON.stringify(example.data)]);
      const literal = message.toObject();

      assert.ok(message);
      assert.ok(literal);
      assert.ok(literal.headers);

      assert.strictEqual(literal.headers.magic, MAGIC_BYTES);
      assert.strictEqual(literal.headers.version, VERSION_NUMBER);
      assert.strictEqual(literal.headers.type, P2P_CALL);
      assert.strictEqual(literal.headers.size, 29);
      assert.strictEqual(literal.headers.hash, 'd3595887441da0b0ac8bdb05c8b85b2e4fbad11c43dbbf4ce8b6ec27d7cd0646');
      assert.strictEqual(message.type, 'P2P_CALL');
    });

    it('chains parent to the previous signed Message.id (genesis is zeros)', function () {
      const genesis = Message.fromVector(['P2P_CHAT_MESSAGE', 'first']);
      assert.strictEqual(genesis.parent, Message.ZERO_PARENT);
      assert.ok(Message.isZeroParent(genesis.parent));
      genesis.signWithKey(key);

      const child = Message.fromVector(['P2P_CHAT_MESSAGE', 'second', genesis]);
      assert.strictEqual(child.parent, genesis.id);
      child.signWithKey(key);
      assert.ok(child.verifyWithKey(key));

      const restored = Message.fromBuffer(child.toBuffer());
      assert.strictEqual(restored.parent, genesis.id);
      assert.ok(restored.verifyWithKey(key));

      restored.parent = Message.ZERO_PARENT;
      assert.ok(!restored.verifyWithKey(key));
    });

    it('exposes wireType, friendlyType, and JSON-oriented toObject().type', function () {
      const m = Message.fromVector(['Call', JSON.stringify(example.data)]);
      assert.strictEqual(m.wireType, 'P2P_CALL');
      assert.strictEqual(m.type, 'P2P_CALL');
      assert.strictEqual(m.friendlyType, 'Call');
      const o = m.toObject();
      assert.strictEqual(o.type, 'Call');
      assert.strictEqual(o.wireType, 'P2P_CALL');
    });

    it('static helpers convert friendly ↔ wire', function () {
      assert.strictEqual(Message.wireTypeFromFriendly('ChatMessage'), 'CHAT_MESSAGE');
      assert.strictEqual(Message.friendlyTypeFromWire('CHAT_MESSAGE'), 'ChatMessage');
    });

    it('typeEquals / canonicalType* unify opcode, wire name, and friendly alias', function () {
      const { P2P_PEER_GOSSIP, P2P_PEERING_OFFER } = require('../constants');
      assert.strictEqual(Message.canonicalTypeName(P2P_PEER_GOSSIP), 'P2P_PEER_GOSSIP');
      assert.strictEqual(Message.canonicalTypeCode('P2P_PEER_GOSSIP'), P2P_PEER_GOSSIP);
      assert.strictEqual(Message.canonicalTypeCode('PeerGossip'), P2P_PEER_GOSSIP);
      assert.ok(Message.typeEquals(P2P_PEER_GOSSIP, 'P2P_PEER_GOSSIP'));
      assert.ok(Message.typeEquals('PeerGossip', P2P_PEER_GOSSIP));
      assert.ok(Message.typeEquals(P2P_PEERING_OFFER, 'P2P_PEERING_OFFER'));
      assert.ok(!Message.typeEquals(P2P_PEER_GOSSIP, P2P_PEERING_OFFER));
      // Unregistered Hub/WebRTC alias: exact string match only
      assert.ok(Message.typeEquals('webrtc-peer-gossip', 'webrtc-peer-gossip'));
      assert.ok(!Message.typeEquals('webrtc-peer-gossip', P2P_PEER_GOSSIP));
    });

    it('P2P_CHAT_MESSAGE is a first-class opcode (roundtrips distinct from CHAT_MESSAGE)', function () {
      const m = Message.fromVector(['P2P_CHAT_MESSAGE', 'hello world']);
      assert.strictEqual(m.type, 'P2P_CHAT_MESSAGE');
      const restored = Message.fromBuffer(m.toBuffer());
      assert.strictEqual(restored.type, 'P2P_CHAT_MESSAGE');
      assert.strictEqual(String(restored.data || restored.raw.data.toString('utf8')), 'hello world');
      // Not collapsed into P2P_BASE_MESSAGE, and distinct from legacy CHAT_MESSAGE.
      assert.notStrictEqual(restored.type, 'P2P_BASE_MESSAGE');
      assert.notStrictEqual(restored.type, 'CHAT_MESSAGE');
    });

    it('P2P_PEER_GOSSIP and P2P_PEERING_OFFER are first-class opcodes (not P2P_BASE_MESSAGE)', function () {
      const gossip = Message.fromVector(['P2P_PEER_GOSSIP', JSON.stringify({ host: '1.2.3.4', port: 9000 })]);
      assert.strictEqual(gossip.type, 'P2P_PEER_GOSSIP');
      assert.strictEqual(Message.fromBuffer(gossip.toBuffer()).type, 'P2P_PEER_GOSSIP');

      const offer = Message.fromVector(['PeeringOffer', JSON.stringify({
        host: '5.6.7.8', port: 7777, transport: 'fabric'
      })]);
      assert.strictEqual(offer.type, 'P2P_PEERING_OFFER');
      assert.strictEqual(Message.fromBuffer(offer.toBuffer()).type, 'P2P_PEERING_OFFER');
    });

    it('GenericMessage encodes as GENERIC_MESSAGE (15103), not P2P_BASE_MESSAGE', function () {
      const body = JSON.stringify({ type: 'Tombstone', object: { documentId: 'd1' } });
      const m = Message.fromVector(['GenericMessage', body]);
      assert.strictEqual(m.type, 'GENERIC_MESSAGE');
      assert.strictEqual(m.friendlyType, 'GenericMessage');
      const restored = Message.fromBuffer(m.toBuffer());
      assert.strictEqual(restored.type, 'GENERIC_MESSAGE');
      assert.notStrictEqual(restored.type, 'P2P_BASE_MESSAGE');
      const code = parseInt(restored.raw.type.toString('hex'), 16);
      assert.strictEqual(code, require('../constants').GENERIC_MESSAGE_TYPE);
    });

    it('P2P_CONTRACT_* names encode to canonical contract opcodes', function () {
      const cases = [
        ['P2P_CONTRACT_PUBLISH', 'CONTRACT_PUBLISH'],
        ['P2P_CONTRACT_MESSAGE', 'CONTRACT_MESSAGE'],
        ['P2P_CONTRACT_PROPOSAL', 'CONTRACT_PROPOSAL']
      ];
      for (const [alias, canonical] of cases) {
        const m = Message.fromVector([alias, JSON.stringify({ contract: 'x' })]);
        assert.strictEqual(m.type, canonical, `${alias} should encode as ${canonical}`);
        const restored = Message.fromBuffer(m.toBuffer());
        assert.strictEqual(restored.type, canonical);
        assert.notStrictEqual(restored.type, 'P2P_BASE_MESSAGE');
      }
    });

    it('can compose from an object literal', async function prove () {
      const message = new Message(example);
      const literal = message.toObject();

      assert.ok(message);
      assert.ok(literal);
      assert.ok(literal.headers);

      assert.strictEqual(literal.headers.magic, MAGIC_BYTES);
      assert.strictEqual(literal.headers.version, VERSION_NUMBER);
      assert.strictEqual(literal.headers.type, P2P_CALL);
      assert.strictEqual(literal.headers.size, 29);
      assert.strictEqual(literal.headers.hash, 'd3595887441da0b0ac8bdb05c8b85b2e4fbad11c43dbbf4ce8b6ec27d7cd0646');
      assert.strictEqual(message.type, 'P2P_CALL');
    });

    it('round-trips P2P_MESSAGE_RECEIPT with stable type code', function () {
      const payload = {
        '@type': 'Receipt',
        '@actor': 'deadbeef',
        '@data': { ok: true },
        '@version': 1
      };
      const message = Message.fromVector(['P2P_MESSAGE_RECEIPT', payload]);
      assert.strictEqual(message.type, 'P2P_MESSAGE_RECEIPT');

      const literal = message.toObject();
      assert.strictEqual(literal.headers.type, P2P_MESSAGE_RECEIPT);

      const buffer = message.toBuffer();
      const restored = Message.fromBuffer(buffer);
      assert.strictEqual(restored.type, 'P2P_MESSAGE_RECEIPT');
      const body = JSON.parse(restored.body);
      assert.strictEqual(body['@type'], 'Receipt');
      assert.strictEqual(body['@version'], 1);
      assert.strictEqual(body['@actor'], 'deadbeef');
    });

    it('fromRaw copies a Uint8Array view without sibling ArrayBuffer bytes', function () {
      const message = Message.fromVector(['Call', JSON.stringify(example.data)]);
      message.signWithKey(key);
      const raw = message.toBuffer();
      const pad = 24;
      const padded = Buffer.concat([Buffer.alloc(pad, 0xaa), raw, Buffer.alloc(pad, 0xbb)]);
      const view = new Uint8Array(padded.buffer, padded.byteOffset + pad, raw.length);
      const restored = Message.fromRaw(view);
      assert.ok(restored);
      assert.strictEqual(restored.type, message.type);
      assert.ok(restored.verifyWithKey(key));
      const hashOnWire = raw.subarray(80, 112).toString('hex');
      const hashAfter = Buffer.isBuffer(restored.raw.hash)
        ? restored.raw.hash.toString('hex')
        : restored.raw.hash;
      assert.strictEqual(hashAfter, hashOnWire);
      assert.ok(Buffer.from(restored.toBuffer()).equals(raw));

      const dv = new DataView(padded.buffer, padded.byteOffset + pad, raw.length);
      const fromView = Message.fromRaw(dv);
      assert.strictEqual(fromView.type, message.type);
      assert.ok(fromView.verifyWithKey(key));
    });

    it('fromBuffer keeps header hash bytes from wire (body integrity field)', function () {
      const message = Message.fromVector(['Call', JSON.stringify(example.data)]);
      message.signWithKey(key);
      const buf = message.toBuffer();
      const hashOnWire = buf.subarray(80, 112).toString('hex');
      const restored = Message.fromBuffer(buf);
      const hashAfterParse = Buffer.isBuffer(restored.raw.hash)
        ? restored.raw.hash.toString('hex')
        : restored.raw.hash;
      assert.strictEqual(hashAfterParse, hashOnWire);
      assert.strictEqual(Hash256.doubleDigest(restored.raw.data), hashOnWire);
    });

    it('public messages leave preimage zero; sensitive stays zero; explicit HTLC preimage overrides', function () {
      const bodyJson = JSON.stringify(example.data);

      const pub = Message.fromVector(['Call', bodyJson]);
      pub.signWithKey(key);
      assert.strictEqual(pub.preimage, null);
      const lit = pub.toObject();
      assert.strictEqual(lit.headers.preimage, null);
      // Body integrity remains on hash (double-SHA256), not preimage.
      assert.strictEqual(Hash256.doubleDigest(Buffer.from(bodyJson)), lit.headers.hash);

      const sens = new Message({
        type: 'Call',
        data: bodyJson,
        sensitive: true
      });
      sens.signWithKey(key);
      assert.strictEqual(sens.preimage, null);

      const secret = Buffer.alloc(32, 0xab);
      const priv = new Message({
        type: 'Call',
        data: bodyJson,
        preimage: secret
      });
      priv.signWithKey(key);
      assert.ok(priv.preimage);
      assert.strictEqual(priv.preimage.toString('hex'), secret.toString('hex'));
      const back = Message.fromBuffer(priv.toBuffer());
      assert.strictEqual(back.preimage.toString('hex'), secret.toString('hex'));
      assert.ok(back.verifyWithKey(key));

      // Setting body after an explicit preimage must not invent SHA256(body).
      const hop = Message.fromVector(['Call', bodyJson]);
      hop.preimage = secret;
      hop.data = JSON.stringify({ ...example.data, n: 2 });
      assert.strictEqual(hop.preimage.toString('hex'), secret.toString('hex'));
      hop.sensitive = true;
      assert.strictEqual(hop.preimage, null);
    });
  });

  describe('parseRawMessage()', function () {
    it('should parse a known header', async function () {
      const message = Message.fromVector(['ChatMessage', 'Hello, world!']);
      const format = {
        magic: Buffer.from('c0def33d', 'hex'),
        version: Buffer.from('00000001', 'hex'),
        parent: Buffer.alloc(32),
        author: Buffer.alloc(32),
        type: Buffer.from('00000067', 'hex'),
        size: Buffer.from('00000015', 'hex'),
        hash: Buffer.alloc(32),
        preimage: Buffer.alloc(32),
        signature: Buffer.alloc(64),
        data: Buffer.from('"Hello, world!"', 'utf8')
      };

      const known = Buffer.concat([
        format.magic,
        format.version,
        format.parent,
        format.author,
        format.type,
        format.size,
        format.hash,
        format.preimage,
        format.signature,
        format.data
      ]);

      const parsed = Message.parseRawMessage(known);

      assert.strictEqual(format.magic.toString('hex'), parsed.magic.toString('hex'));
      assert.strictEqual(format.version.toString('hex'), parsed.version.toString('hex'));
      assert.strictEqual(format.parent.toString('hex'), parsed.parent.toString('hex'));
      assert.strictEqual(format.author.toString('hex'), parsed.author.toString('hex'));
      assert.strictEqual(format.type.toString('hex'), parsed.type.toString('hex'));
      assert.strictEqual(format.size.toString('hex'), parsed.size.toString('hex'));
      assert.strictEqual(format.hash.toString('hex'), parsed.hash.toString('hex'));
      assert.strictEqual(format.preimage.toString('hex'), parsed.preimage.toString('hex'));
      assert.strictEqual(format.signature.toString('hex'), parsed.signature.toString('hex'));
      assert.strictEqual(format.data.toString('hex'), parsed.data.toString('hex'));
    });
  });

  describe('sign()', function () {
    it('can sign a message', async function prove () {
      const message = Message.fromVector(['Call', JSON.stringify(example.data)]);
      const literal = message.toObject();
      const signed = message.signWithKey(key);

      assert.ok(signed);
      assert.ok(message);
      assert.ok(literal);
      assert.ok(literal.headers);

      assert.strictEqual(literal.headers.magic, MAGIC_BYTES);
      assert.strictEqual(literal.headers.version, VERSION_NUMBER);
      assert.strictEqual(literal.headers.type, P2P_CALL);
      assert.strictEqual(literal.headers.size, 29);
      assert.strictEqual(literal.headers.hash, 'd3595887441da0b0ac8bdb05c8b85b2e4fbad11c43dbbf4ce8b6ec27d7cd0646');
      assert.strictEqual(message.type, 'P2P_CALL');
    });
  });

  describe('toBuffer()', function () {
    it('round-trips signed wire bytes through fromBuffer', function () {
      const m = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify({ type: 'probe', n: 1 })]);
      m.signWithKey(key);
      const buf = m.toBuffer();
      const restored = Message.fromBuffer(buf);
      assert.strictEqual(restored.type, m.type);
      assert.strictEqual(restored.data, m.data);
      assert.ok(restored.verifyWithKey(key));
    });

    it('should generate a restorable buffer', async function prove () {
      const data = JSON.stringify({
        actor: 'deadbeefbabe',
        object: {
          content: 'Hello, world!'
        },
        target: '/messages'
      });

      const message = Message.fromVector(['ChatMessage', data]);
      const buffer = message.toBuffer();
      const restored = Message.fromBuffer(buffer);

      assert.strictEqual(restored.data, data);
      assert.ok(message);
      assert.strictEqual(restored.id, message.id);
    });

    it('fromFields / toFields round-trips P2P_PING field body', function () {
      const m = Message.fromFields('P2P_PING', { nonce: '42' });
      assert.strictEqual(m.type, 'P2P_PING');
      assert.ok(Buffer.isBuffer(m.bodyBuffer));
      assert.deepStrictEqual(m.toFields(), { nonce: '42' });
      const restored = Message.fromBuffer(m.toBuffer());
      assert.deepStrictEqual(restored.toFields(), { nonce: '42' });
    });

    it('fromFields / toFields round-trips CONTRACT_PUBLISH and CONTRACT_MESSAGE', function () {
      const definition = JSON.stringify({ name: 'msg-fields', members: { signers: [], threshold: 1 } });
      const pub = Message.fromFields('CONTRACT_PUBLISH', { definition });
      assert.deepStrictEqual(pub.toFields(), { definition });
      assert.deepStrictEqual(Message.fromBuffer(pub.toBuffer()).toFields(), { definition });

      const payload = JSON.stringify({ type: 'GroupChange', object: { action: 'member.add' } });
      const cm = Message.fromFields('CONTRACT_MESSAGE', {
        contract: 'cc'.repeat(32),
        payload
      });
      assert.deepStrictEqual(cm.toFields(), {
        contract: 'cc'.repeat(32),
        payload,
        recipient: '',
        ref: '',
        slot: ''
      });
    });

    it('fromVector accepts an explicit parent hex as the third element', function () {
      const parentHex = 'ab'.repeat(32);
      const m = Message.fromVector(['P2P_CHAT_MESSAGE', 'hello', parentHex]);
      assert.strictEqual(m.parent, parentHex);
      assert.strictEqual(Message.fromBuffer(m.toBuffer()).parent, parentHex);
    });

    it('toVector round-trips non-zero parent through fromVector', function () {
      const genesis = Message.fromVector(['P2P_CHAT_MESSAGE', 'first']).signWithKey(key);
      const child = Message.fromVector(['P2P_CHAT_MESSAGE', 'second', genesis]).signWithKey(key);

      const childVec = child.toVector();
      assert.strictEqual(childVec.length, 3);
      assert.strictEqual(childVec[2], genesis.id);

      const restored = Message.fromVector(childVec);
      assert.strictEqual(restored.parent, genesis.id);
      assert.strictEqual(restored.type, child.type);
      assert.strictEqual(String(restored.data), 'second');

      const genesisVec = genesis.toVector();
      assert.strictEqual(genesisVec.length, 2);
      assert.strictEqual(Message.fromVector(genesisVec).parent, Message.ZERO_PARENT);
    });

    it('fromFields throws when no schema is registered', function () {
      assert.throws(() => Message.fromFields('GENERIC_MESSAGE', { x: 1 }), /no body schema/);
    });

    it('toFields returns null for truncated peer body bytes', function () {
      const m = Message.fromFields('P2P_PING', { nonce: '1710000000000' });
      const full = Buffer.from(m.raw.data);
      m.raw.data = full.subarray(0, Math.max(0, full.length - 1));
      m.raw.size.writeUInt32BE(m.raw.data.length);
      assert.strictEqual(m.toFields(), null);
    });
  });

  describe('verifyWithKey()', function () {
    it('returns false when verifying with a different key than signer', function () {
      const m = Message.fromVector(['Call', JSON.stringify(example.data)]);
      m.signWithKey(key);
      const other = new Key();
      assert.strictEqual(m.verifyWithKey(other), false);
    });

    it('throws when key lacks verify', function () {
      const m = Message.fromVector(['Call', JSON.stringify(example.data)]);
      m.signWithKey(key);
      assert.throws(() => m.verifyWithKey({}), /Key object must implement verify method/);
    });
  });

  describe('verify()', function () {
    it('can verify authorship', async function prove () {
      const message = Message.fromVector(['Generic', JSON.stringify(example.data)]);
      const literal = message.toObject();
      const signed = message.signWithKey(key);
      signed._setSigner(key);
      const verified = signed.verify();

      assert.ok(message);
      assert.ok(literal);
      assert.ok(literal.headers);
      assert.ok(verified);

      assert.strictEqual(literal.headers.magic, MAGIC_BYTES);
      assert.strictEqual(literal.headers.version, VERSION_NUMBER);
      // assert.strictEqual(literal.headers.type, P2P_CALL);
      assert.strictEqual(literal.headers.size, 29);
      assert.strictEqual(literal.headers.hash, 'd3595887441da0b0ac8bdb05c8b85b2e4fbad11c43dbbf4ce8b6ec27d7cd0646');
      assert.strictEqual(message.type, 'P2P_GENERIC');
    });
  });
});

describe('@fabric/core AMP opcode catalog', function () {
  it('every WIRE_TYPE_DECODE_ORDER opcode is unique', function () {
    const seen = Object.create(null);
    for (const pair of Message.WIRE_TYPE_DECODE_ORDER) {
      const code = pair[0];
      const name = pair[1];
      if (typeof code !== 'number' || !Number.isFinite(code)) continue;
      assert.strictEqual(seen[code], undefined, `duplicate opcode ${code}: ${seen[code]} and ${name}`);
      seen[code] = name;
      assert.strictEqual(Message.canonicalTypeName(code), name);
    }
  });

  it('Fabric low numbers are not Lightning AMP opcodes', function () {
    const fabric = [
      [P2P_IDENT_REQUEST, 'P2P_IDENT_REQUEST'],
      [P2P_IDENT_RESPONSE, 'P2P_IDENT_RESPONSE'],
      [P2P_PING, 'P2P_PING'],
      [P2P_PONG, 'P2P_PONG'],
      [P2P_INSTRUCTION, 'P2P_INSTRUCTION'],
      [P2P_START_CHAIN, 'P2P_START_CHAIN'],
      [P2P_GENERIC, 'P2P_GENERIC'],
      [P2P_STATE_COMMITTMENT, 'P2P_STATE_COMMITTMENT'],
      [P2P_SESSION_ACK, 'P2P_SESSION_ACK']
    ];
    for (const row of fabric) {
      assert.strictEqual(Message.canonicalTypeName(row[0]), row[1]);
      assert.ok(row[0] < 0x2000 || row[0] === P2P_SESSION_ACK);
    }
    assert.strictEqual(P2P_SESSION_ACK, 0x4200);
  });

  it('Lightning AMP types occupy 0x2000–0x2013 and round-trip by name', function () {
    const rows = [
      ['LightningInit', LIGHTNING_INIT, 'LIGHTNING_INIT'],
      ['LightningError', LIGHTNING_ERROR, 'LIGHTNING_ERROR'],
      ['OpenChannel', LIGHTNING_OPEN_CHANNEL, 'LIGHTNING_OPEN_CHANNEL'],
      ['AcceptChannel', LIGHTNING_ACCEPT_CHANNEL, 'LIGHTNING_ACCEPT_CHANNEL'],
      ['UpdateAddHTLC', LIGHTNING_UPDATE_ADD_HTLC, 'LIGHTNING_UPDATE_ADD_HTLC'],
      ['LightningWarning', LIGHTNING_WARNING, 'LIGHTNING_WARNING'],
      ['LightningPing', LIGHTNING_PING, 'LIGHTNING_PING'],
      ['LightningPong', LIGHTNING_PONG, 'LIGHTNING_PONG']
    ];
    for (const row of rows) {
      assert.ok(row[1] >= 0x2000 && row[1] <= 0x2013, row[0]);
      const msg = Message.fromVector([row[0], 'x']);
      assert.strictEqual(msg.type, row[2]);
      assert.strictEqual(Message.fromBuffer(msg.toBuffer()).type, row[2]);
      assert.strictEqual(Message.canonicalTypeName(row[1]), row[2]);
    }
  });

  it('PeerInstruction round-trips as P2P_INSTRUCTION, not OpenChannel', function () {
    const msg = Message.fromVector(['PeerInstruction', 'x']);
    assert.strictEqual(msg.type, 'P2P_INSTRUCTION');
    assert.strictEqual(Message.fromBuffer(msg.toBuffer()).type, 'P2P_INSTRUCTION');
    assert.notStrictEqual(P2P_INSTRUCTION, LIGHTNING_OPEN_CHANNEL);
    const open = Message.fromVector(['OpenChannel', 'x']);
    assert.strictEqual(open.type, 'LIGHTNING_OPEN_CHANNEL');
  });
});

describe('MESSAGES.md wire catalog', function () {
  it('matches live WIRE_TYPE_DECODE_ORDER', function () {
    const rows = collectCatalog();
    assert.strictEqual(rows.length, Message.WIRE_TYPE_DECODE_ORDER.length);
    for (let i = 0; i < rows.length; i++) {
      const pair = Message.WIRE_TYPE_DECODE_ORDER[i];
      assert.strictEqual(rows[i].opcode, pair[0], rows[i].name);
      assert.strictEqual(rows[i].name, pair[1]);
    }
    const seen = Object.create(null);
    for (const row of rows) {
      assert.strictEqual(seen[row.opcode], undefined, `duplicate opcode ${row.opcode}`);
      seen[row.opcode] = row.name;
    }
    const ping = rows.find((row) => row.name === 'P2P_PING');
    assert.ok(ping && ping.aliases.indexOf('Ping') !== -1);
    const instruction = rows.find((row) => row.name === 'P2P_INSTRUCTION');
    assert.ok(instruction && instruction.aliases.indexOf('PeerInstruction') !== -1);
    const publish = rows.find((row) => row.name === 'CONTRACT_PUBLISH');
    assert.ok(publish && publish.aliases.indexOf('P2P_CONTRACT_PUBLISH') !== -1);
    const actual = fs.readFileSync(OUTPUT_PATH, 'utf8');
    const start = actual.indexOf(CATALOG_BEGIN);
    const stop = actual.indexOf(CATALOG_END);
    assert.ok(start >= 0 && stop > start, 'MESSAGES.md catalog markers');
    assert.strictEqual(actual.slice(start, stop + CATALOG_END.length), catalogBlock(rows));
  });
});

describe('@fabric/core/types/message statics', function () {
  it('fromLegacyBody round-trips through tryParseLegacyBody', function () {
    const body = { host: 'hub.fabric.pub', port: 7777, gossipHop: 3, pubkey: 'ab'.repeat(33) };
    const message = Message.fromLegacyBody('P2P_PEER_GOSSIP', body).signWithKey(new Key());
    const parsed = Message.tryParseLegacyBody(Message.fromBuffer(message.toBuffer()));
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.encoding, 'fields');
    assert.deepStrictEqual(parsed.value, body);
    assert.throws(() => Message.fromLegacyBody('GenericMessage', {}), /fromLegacyBody: no field mapping/);
  });

  it('padDigits left-pads with zeros and never truncates', function () {
    assert.strictEqual(Message.padDigits('1', 8), '00000001');
    assert.strictEqual(Message.padDigits(255, 3), '255');
    assert.strictEqual(Message.padDigits('123456789', 8), '123456789');
  });

  it('HEADER_OFFSETS tile the header and match parseRawMessage', function () {
    const ranges = Object.values(Message.HEADER_OFFSETS);
    assert.strictEqual(ranges[0][0], 0);
    for (let i = 1; i < ranges.length; i++) assert.strictEqual(ranges[i][0], ranges[i - 1][1]);
    assert.strictEqual(ranges[ranges.length - 1][1], HEADER_SIZE);

    const key = new Key();
    const message = Message.fromVector(['P2P_CHAT_MESSAGE', 'hello']);
    message.parent = 'ab'.repeat(32);
    message.signWithKey(key);
    const buffer = message.toBuffer();
    const raw = Message.parseRawMessage(buffer);
    for (const [name, [start, end]] of Object.entries(Message.HEADER_OFFSETS)) {
      assert.ok(raw[name].equals(buffer.subarray(start, end)), name);
    }
    assert.ok(raw.data.equals(buffer.subarray(HEADER_SIZE)));
    assert.strictEqual(Message.fromBuffer(buffer).parent, 'ab'.repeat(32));
  });

  it('verifyFrameAuthor reports the signer of a frame', function () {
    const key = new Key();
    const message = Message.fromVector(['P2P_CHAT_MESSAGE', 'hello']).signWithKey(key);
    const frame = message.toBuffer();
    const result = Message.verifyFrameAuthor(frame.toString('hex'));
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.author, Buffer.from(key.pubkey, 'hex').subarray(1).toString('hex'));
    assert.strictEqual(result.parent, Message.ZERO_PARENT);

    const tampered = Buffer.from(frame);
    tampered[tampered.length - 1] ^= 1;
    assert.strictEqual(Message.verifyFrameAuthor(tampered).ok, false);
    assert.strictEqual(Message.verifyFrameAuthor('zz').ok, false);
  });
});


const { MAX_FRAME_BYTES } = require('../constants');
const {
  encodeFabricUri,
  decodeFabricUri,
  parseFabricUriBytes,
  isFabricUri
} = require('../types/message');

function signedChat (text = 'hello') {
  const key = new Key();
  const message = Message.fromVector(['P2P_CHAT_MESSAGE', text]);
  message.signWithKey(key);
  return { key, message };
}

describe('@fabric/core/functions/fabricUri', function () {
  it('round-trips a signed frame as base64url by default', function () {
    const { key, message } = signedChat();
    const uri = encodeFabricUri(message);
    assert.ok(uri.startsWith('fabric:'));
    assert.ok(!/[+/=]/.test(uri.slice(7)), 'base64url without padding');
    const decoded = decodeFabricUri(uri);
    assert.strictEqual(decoded.ok, true, decoded.error);
    assert.strictEqual(decoded.type, 'P2P_CHAT_MESSAGE');
    assert.strictEqual(decoded.encoding, 'base64url');
    assert.strictEqual(decoded.author, key.pubkey.slice(2));
    assert.strictEqual(decoded.signed, true);
    assert.ok(decoded.buffer.equals(message.toBuffer()));
    assert.strictEqual(decoded.message.body, 'hello');
  });

  it('encodes without the base64url Buffer encoding (browser polyfills lack it)', function () {
    const { message } = signedChat();
    const expected = 'fabric:' + message.toBuffer().toString('base64url');
    const toString = Buffer.prototype.toString;
    Buffer.prototype.toString = function (encoding, ...rest) {
      if (encoding === 'base64url') throw new TypeError('Unknown encoding: base64url');
      return toString.call(this, encoding, ...rest);
    };
    let uri;
    try {
      uri = encodeFabricUri(message);
    } finally {
      Buffer.prototype.toString = toString;
    }
    assert.strictEqual(uri, expected);
  });

  it('accepts hex, 0x hex, standard base64, and the legacy prefixes', function () {
    const { message } = signedChat();
    const buffer = message.toBuffer();
    const forms = [
      `fabric:${buffer.toString('hex')}`,
      `fabric:0x${buffer.toString('hex')}`,
      `fabric:${buffer.toString('base64')}`,
      `fabric:base64,${buffer.toString('base64')}`,
      `fabric:b64,${buffer.toString('base64url')}`,
      `fabric:hex,${buffer.toString('hex')}`,
      `FABRIC:${buffer.toString('base64url')}`,
      `fabric:${encodeURIComponent(buffer.toString('base64'))}`
    ];
    for (const form of forms) {
      const decoded = decodeFabricUri(form);
      assert.strictEqual(decoded.ok, true, `${form.slice(0, 20)}: ${decoded.error}`);
      assert.ok(decoded.buffer.equals(buffer));
    }
    assert.strictEqual(decodeFabricUri(encodeFabricUri(message, { encoding: 'hex' })).encoding, 'hex');
  });

  it('refuses hierarchical fabric:// URLs and other schemes', function () {
    assert.strictEqual(decodeFabricUri('fabric://login?sessionId=ab&hub=https://hub.fabric.pub').ok, false);
    assert.strictEqual(decodeFabricUri('https://example.com').ok, false);
    assert.strictEqual(decodeFabricUri('fabric:').ok, false);
    assert.strictEqual(isFabricUri('fabric://link?x=1'), false);
    assert.strictEqual(isFabricUri('fabric:abcd'), true);
  });

  it('refuses short frames, bad magic, and frames over the cap', function () {
    assert.match(decodeFabricUri(`fabric:${'00'.repeat(100)}`).error, /shorter/);
    assert.match(decodeFabricUri(`fabric:${'00'.repeat(300)}`).error, /magic/);
    const { message } = signedChat('x'.repeat(2000));
    assert.match(decodeFabricUri(encodeFabricUri(message), { maxBytes: 1024 }).error, /exceeds|too long/);
    assert.match(decodeFabricUri(encodeFabricUri(message), { maxBytes: 2100 }).error, /exceeds/);
    const tooLong = 'fabric:' + 'A'.repeat((MAX_FRAME_BYTES * 2) + 100);
    assert.match(parseFabricUriBytes(tooLong).error, /too long/);
  });

  it('refuses a tampered body, a broken size field, and a forged signature', function () {
    const { message } = signedChat('payload');
    const body = Buffer.from(message.toBuffer());
    body[body.length - 1] ^= 0x01;
    assert.match(decodeFabricUri(encodeFabricUri(body)).error, /hash/);

    const sized = Buffer.from(message.toBuffer());
    sized.writeUInt32BE(1, 76);
    assert.match(decodeFabricUri(encodeFabricUri(sized)).error, /size/);

    const forged = Buffer.from(message.toBuffer());
    forged[150] ^= 0x01;
    assert.match(decodeFabricUri(encodeFabricUri(forged)).error, /signature/);

    const otherAuthor = Buffer.from(message.toBuffer());
    Buffer.from(new Key().pubkey.slice(2), 'hex').copy(otherAuthor, 40);
    assert.strictEqual(decodeFabricUri(encodeFabricUri(otherAuthor)).ok, false);
  });

  it('refuses unsigned frames unless allowed', function () {
    const message = Message.fromVector(['P2P_CHAT_MESSAGE', 'unsigned']);
    const uri = encodeFabricUri(message);
    assert.match(decodeFabricUri(uri).error, /unsigned/);
    const decoded = decodeFabricUri(uri, { allowUnsigned: true });
    assert.strictEqual(decoded.ok, true);
    assert.strictEqual(decoded.author, null);
    assert.strictEqual(decoded.signed, false);
  });

  it('enforces allowedTypes by wire name, friendly name, or opcode', function () {
    const { message } = signedChat();
    const uri = encodeFabricUri(message);
    assert.strictEqual(decodeFabricUri(uri, { allowedTypes: ['P2P_CHAT_MESSAGE'] }).ok, true);
    assert.strictEqual(decodeFabricUri(uri, { allowedTypes: [0x68] }).ok, true);
    const ping = Message.fromVector(['P2P_PING', 'hi']);
    ping.signWithKey(new Key());
    assert.strictEqual(decodeFabricUri(encodeFabricUri(ping), { allowedTypes: ['Ping'] }).ok, true);
    assert.match(decodeFabricUri(uri, { allowedTypes: ['PassportAssertion'] }).error, /not allowed/);
  });

  it('refuses opcodes this build does not know', function () {
    const { message } = signedChat();
    const buffer = Buffer.from(message.toBuffer());
    buffer.writeUInt32BE(0x7ffffff0, 72);
    assert.match(decodeFabricUri(encodeFabricUri(buffer), { allowUnsigned: true }).error, /unknown message type/);
  });
});

// Moved from tests/protocol-v1/phase-b.typed-bodies.js.
{

/**
 * Strict Protocol V1 — Phase B typed field-layout bodies (registered schemas).
 * Peer accepts JSON (legacy) or field layouts via Message.tryParseMessageBody.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../types/message');
const { wrapOnionPath, xOnlyFromKey } = require('../functions/fabricOnion');
const {
  offlinePeer,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  wireConn,
  Key
} = require('./helpers/peer');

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
}

// Moved from tests/protocol-v1/matrix.delivery.js.
{

/**
 * Strict Protocol V1 — opcode × delivery-mode matrix.
 * Asserts meshDeliveryContext local-observe for foreign RELAY + peel on base types.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const {
  BASE_V1_TYPES,
  offlinePeer,
  signFrame,
  defaultOkBody,
  hostileBody,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key,
  NOISE_CLAIM
} = require('./helpers/peer');
const SIGNING_TAGS = require('../types/key').TAGS;
const Bech32 = require('../types/bech32');
const Hash256 = require('../types/hash256');

function buildSessionOfferBody (peer, authorKey, nonce) {
  // A session id must be its key's Fabric id, or the offer is refused.
  const sessionId = new Bech32({ hrp: 'id', content: Hash256.digest(Buffer.from(authorKey.pubkey, 'hex')) }).toString();
  const proof = peer._sessionKeyProofMessage(sessionId, authorKey.pubkey, authorKey.pubkey);
  return {
    type: 'P2P_SESSION_OFFER',
    actor: {
      id: sessionId,
      pubkey: authorKey.pubkey,
      parentPubkey: authorKey.pubkey,
      parentSignature: authorKey.signSchnorr(proof, SIGNING_TAGS.SESSION_KEY).toString('hex')
    },
    object: { challenge: nonce, noiseBinding: NOISE_CLAIM }
  };
}

describe('protocol-v1 delivery matrix', function () {
  this.timeout(60000);

  const modes = ['direct', 'foreignRelay', 'peel'];

  for (const type of BASE_V1_TYPES) {
    describe(type, function () {
      for (const mode of modes) {
        it(`${mode}: ok body respects delivery trust boundary`, function () {
          const authorKey = new Key();
          let peer;
          let destKey = null;
          if (mode === 'peel') {
            ({ peer, destKey } = peelReadyPeer());
          } else {
            peer = offlinePeer({
              constraints: { peers: { max: 32 } },
              peering: { maxCandidates: 16, maxRelaysPerOriginPerMinute: 30 },
              gossip: { maxRelaysPerOriginPerMinute: 30 },
              chat: { maxRelaysPerOriginPerMinute: 30 },
              serveLocalDocumentInventory: false,
              relayInventoryRequest: false
            });
          }

          const nonce = `${type}-${mode}`;
          let body;
          if (type === 'P2P_SESSION_OFFER') {
            body = buildSessionOfferBody(peer, authorKey, nonce);
          } else {
            body = defaultOkBody(type, {
              nonce,
              host: `203.0.113.${(BASE_V1_TYPES.indexOf(type) % 200) + 10}`,
              port: 17000 + BASE_V1_TYPES.indexOf(type)
            });
          }
          const inner = signFrame(authorKey, type, body);
          const originName = '127.0.0.1:17100';
          const other = '127.0.0.1:17101';

          const { before, after, edgeWrites } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode === 'foreignRelay' || mode === 'peel') {
            assertLocalObserve(before, after, {
              allowMesh: mode === 'foreignRelay'
            });
            if (mode === 'foreignRelay') {
              for (const bufs of Object.values(edgeWrites)) {
                assert.ok(bufs.length <= 1, `${type} foreignRelay must not amplify beyond outer`);
                if (bufs.length === 1) {
                  const Message = require('../types/message');
                  assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
                }
              }
            }
            if (type === 'P2P_PEERING_OFFER' || type === 'P2P_PEER_ANNOUNCE') {
              assert.strictEqual(after.candidates, before.candidates,
                `${type} ${mode} must not enqueue dial candidates`);
            }
            if (type === 'P2P_PEER_ALIAS') {
              assert.strictEqual(after.alias, null, 'peel/RELAY must not set connection alias');
            }
            if (type === 'P2P_SESSION_OFFER') {
              assert.strictEqual(after.addressMap, before.addressMap);
              assert.strictEqual(after.pin, before.pin);
            }
          } else {
            assert.strictEqual(after.banned, false);
            assert.strictEqual(after.destroyed, false);
            if (type === 'P2P_PEERING_OFFER' || type === 'P2P_PEER_ANNOUNCE') {
              assert.ok(after.candidates >= before.candidates,
                `${type} direct should be allowed to enqueue when under peer cap`);
            }
          }
        });

        it(`${mode}: hostile body must not cut last hop on envelope path`, function () {
          const authorKey = new Key();
          let peer;
          let destKey = null;
          if (mode === 'peel') {
            ({ peer, destKey } = peelReadyPeer({
              serveLocalDocumentInventory: true,
              relayInventoryRequest: true
            }));
          } else {
            peer = offlinePeer({
              constraints: { peers: { max: 32 } },
              serveLocalDocumentInventory: true,
              relayInventoryRequest: true,
              peering: { maxCandidates: 8 }
            });
          }

          const inner = signFrame(authorKey, type, hostileBody(type));
          const originName = '127.0.0.1:17200';
          const other = '127.0.0.1:17201';

          const { before, after, edgeWrites } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode !== 'direct') {
            assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
            void edgeWrites;
          } else if (type === 'P2P_SESSION_OFFER') {
            // Direct session-key violations hard-punish the attributable TCP peer — expected.
            assert.ok(after.banned || after.destroyed || after.score < before.score,
              'direct hostile SESSION_OFFER should punish attributable peer');
          } else {
            assert.strictEqual(after.banned, false, 'hostile well-formed body must not hard-ban');
            assert.strictEqual(after.destroyed, false);
          }
        });
      }
    });
  }

  it('matrix covers the curated BASE_V1_TYPES list', function () {
    assert.ok(BASE_V1_TYPES.length >= 8);
    assert.ok(BASE_V1_TYPES.includes('P2P_PEERING_OFFER'));
    assert.ok(BASE_V1_TYPES.includes('P2P_BASE_MESSAGE'));
  });
});
}

// Moved from tests/protocol-v1/matrix.extended.js.
{

/**
 * Strict Protocol V1 — extended opcode delivery matrix.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const {
  EXTENDED_V1_TYPES,
  offlinePeer,
  signFrame,
  defaultOkBody,
  hostileBody,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key,
  Message
} = require('./helpers/peer');

function makePeer (mode, authorKey, overrides = {}) {
  if (mode === 'peel') {
    return peelReadyPeer(Object.assign({
      autoFulfillDocumentRequests: false,
      constraints: { peers: { max: 32 } }
    }, overrides));
  }
  return {
    peer: offlinePeer(Object.assign({
      autoFulfillDocumentRequests: false,
      constraints: { peers: { max: 32 } }
    }, overrides)),
    destKey: null
  };
}

function okBodyFor (type, authorKey, nonce) {
  return defaultOkBody(type, {
    nonce,
    publisherPubkey: authorKey.pubkey,
    contractId: `ext-${nonce}`,
    documentId: `doc-${nonce}`,
    blockHash: 'bb'.repeat(32),
    height: 42
  });
}

describe('protocol-v1 extended delivery matrix', function () {
  this.timeout(60000);

  const modes = ['direct', 'foreignRelay', 'peel'];

  for (const type of EXTENDED_V1_TYPES) {
    describe(type, function () {
      for (const mode of modes) {
        it(`${mode}: ok body respects delivery trust boundary`, function () {
          const authorKey = new Key();
          const { peer, destKey } = makePeer(mode, authorKey);
          const originName = '127.0.0.1:17300';
          const other = '127.0.0.1:17301';
          const nonce = `${type}-${mode}`;
          const body = okBodyFor(type, authorKey, nonce);
          const inner = signFrame(authorKey, type, body);

          if (type === 'DocumentRequest') {
            peer._state.content.documents = peer._state.content.documents || {};
            peer._state.content.documents[body.document] = Buffer.from('held');
          }

          // Pre-wire origin with a known score.
          peer.connections[originName] = peer.connections[originName] || { _writeFabric () {}, destroyed: false };
          peer._addressToId[originName] = `peer-${originName}`;
          peer._state.peers[`peer-${originName}`] = {
            id: `peer-${originName}`,
            address: originName,
            score: 900,
            publicKey: authorKey.pubkey
          };

          const pendingBefore = typeof peer.listPendingDocumentRequests === 'function'
            ? peer.listPendingDocumentRequests().length
            : 0;

          const { before, after, edgeWrites } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode === 'foreignRelay' || mode === 'peel') {
            assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
            if (mode === 'foreignRelay') {
              for (const bufs of Object.values(edgeWrites)) {
                assert.ok(bufs.length <= 1, `${type} foreignRelay must not amplify beyond outer`);
                if (bufs.length === 1) {
                  assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
                }
              }
            }
            if (type === 'DocumentRequest') {
              const pendingAfter = peer.listPendingDocumentRequests().length;
              assert.strictEqual(pendingAfter, pendingBefore,
                'peel/RELAY must not queue DocumentRequest fulfill under last hop');
            }
          } else {
            assert.strictEqual(after.banned, false);
            assert.strictEqual(after.destroyed, false);
            if (type === 'DocumentRequest') {
              assert.ok(peer.listPendingDocumentRequests().length >= pendingBefore,
                'direct DocumentRequest may queue when doc held + autoFulfill off');
            }
          }
        });

        it(`${mode}: hostile body must not cut last hop on envelope path`, function () {
          const authorKey = new Key();
          const { peer, destKey } = makePeer(mode, authorKey);
          const originName = '127.0.0.1:17400';
          const other = '127.0.0.1:17401';
          const inner = signFrame(authorKey, type, hostileBody(type));

          const { before, after } = deliver({
            peer,
            inner,
            mode,
            authorKey,
            destKey,
            originName,
            otherEdges: [other]
          });

          if (mode !== 'direct') {
            assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
          } else {
            assert.strictEqual(after.banned, false,
              `${type} hostile well-formed body must not hard-ban on direct`);
            assert.strictEqual(after.destroyed, false);
          }
        });
      }
    });
  }

  it('extended list is non-empty and distinct from base', function () {
    assert.ok(EXTENDED_V1_TYPES.length >= 5);
    assert.ok(EXTENDED_V1_TYPES.includes('CONTRACT_PUBLISH'));
    assert.ok(EXTENDED_V1_TYPES.includes('DocumentRequest'));
  });
});
}

// Moved from tests/protocol-v1/integrity.delivery.js.
{

/**
 * Strict Protocol V1 — integrity failures (body-hash / bad-sig) × delivery mode.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../types/message');
const { wrapOnionPath, xOnlyFromKey } = require('../functions/fabricOnion');
const {
  offlinePeer,
  signFrame,
  corruptBodyHash,
  corruptSignature,
  deliver,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers/peer');

const {
  PEER_SCORE_BODY_HASH_MISMATCH_PENALTY: HASH_PENALTY,
  PEER_SCORE_INVALID_SIGNATURE_PENALTY: SIG_PENALTY
} = require('../constants');

describe('protocol-v1 integrity × delivery', function () {
  this.timeout(30000);

  const faults = [
    { name: 'body-hash', corrupt: corruptBodyHash },
    { name: 'bad-signature', corrupt: corruptSignature }
  ];

  for (const fault of faults) {
    describe(fault.name, function () {
      it('direct: hard-punishes attributable TCP peer', function () {
        const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
        const author = new Key();
        const originName = '127.0.0.1:17500';
        const good = signFrame(author, 'P2P_CHAT_MESSAGE', `integrity-${fault.name}`);
        const { before, after } = deliver({
          peer,
          inner: good,
          mode: 'direct',
          authorKey: author,
          originName,
          otherEdges: ['127.0.0.1:17501'],
          rawWire: fault.corrupt(good)
        });

        assert.strictEqual(after.banned, true, 'direct integrity fail must ban');
        const penalty = fault.name === 'body-hash' ? HASH_PENALTY : SIG_PENALTY;
        assert.strictEqual(
          after.score,
          Math.max(0, before.score - penalty),
          `${fault.name} must derank by ${penalty}`
        );
      });

      it('foreignRelay: corrupt inner does not ban honest forwarder', function () {
        const peer = offlinePeer({ peerScore: { banTtlMs: 60000 } });
        const attacker = new Key();
        const forwarder = new Key();
        const originName = '127.0.0.1:17510';
        const other = '127.0.0.1:17511';

        const goodInner = signFrame(attacker, 'P2P_CHAT_MESSAGE', `relay-inner-${fault.name}`);
        const badInnerBuf = fault.corrupt(goodInner);
        const outer = Message.fromVector(['P2P_RELAY', badInnerBuf]).signWithKey(attacker);

        const { before, after } = deliver({
          peer,
          inner: goodInner,
          mode: 'foreignRelay',
          authorKey: attacker,
          forwarderKey: forwarder,
          originName,
          otherEdges: [other],
          rawWire: outer.toBuffer()
        });

        assertLocalObserve(before, after, { allowMesh: true });
        assert.strictEqual(after.banned, false);
        assert.strictEqual(after.score, before.score);
      });

      it('peel: corrupt inner does not ban honest last hop', function () {
        const { peer, destKey } = peelReadyPeer({ peerScore: { banTtlMs: 60000 } });
        const author = new Key();
        const originName = '127.0.0.1:17520';
        const other = '127.0.0.1:17521';

        const goodInner = signFrame(author, 'P2P_CHAT_MESSAGE', `peel-inner-${fault.name}`);
        const badInner = Message.fromBuffer(fault.corrupt(goodInner));
        const outer = wrapOnionPath({
          path: [xOnlyFromKey(destKey)],
          payload: badInner,
          key: author
        });

        const { before, after } = deliver({
          peer,
          inner: goodInner,
          mode: 'peel',
          authorKey: author,
          destKey,
          originName,
          otherEdges: [other],
          rawWire: outer.toBuffer()
        });

        assertLocalObserve(before, after, { allowMesh: false });
        assert.strictEqual(after.banned, false);
        assert.strictEqual(after.score, before.score);
      });
    });
  }
});
}

// Moved from tests/protocol-v1/unknown-and-base.js.
{

/**
 * Strict Protocol V1 — unknown opcodes + attacker-chosen P2P_BASE_MESSAGE types.
 */

const assert = require('assert');
const { describe, it } = require('mocha');
const Message = require('../types/message');
const {
  UNKNOWN_OPCODE,
  offlinePeer,
  wireConn,
  signFrame,
  signUnknownOpcode,
  deliver,
  snapshotSideEffects,
  assertLocalObserve,
  peelReadyPeer,
  Key
} = require('./helpers/peer');

describe('protocol-v1 unknown + BASE_MESSAGE policy', function () {
  it('unregistered opcode decodes as UNKNOWN_MESSAGE (not P2P_BASE_MESSAGE)', function () {
    const key = new Key();
    const msg = signUnknownOpcode(key, UNKNOWN_OPCODE, { x: 1 });
    const restored = Message.fromBuffer(msg.toBuffer());
    assert.strictEqual(restored.type, 'UNKNOWN_MESSAGE');
    assert.strictEqual(restored.wireType, 'UNKNOWN_MESSAGE');
    assert.notStrictEqual(restored.type, 'P2P_BASE_MESSAGE');
    assert.strictEqual(msg.toBuffer().readUInt32BE(72), UNKNOWN_OPCODE);
  });

  it('UNKNOWN_MESSAGE direct: no mesh relay, no score change, no candidates', function () {
    const peer = offlinePeer({ constraints: { peers: { max: 32 } } });
    const author = new Key();
    const origin = '127.0.0.1:18000';
    const other = '127.0.0.1:18001';
    const otherWrites = [];
    peer.connections[origin] = wireConn([]);
    peer.connections[other] = wireConn(otherWrites);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer.peers[other] = { publicKey: new Key().pubkey };
    peer._addressToId[origin] = 'unk-peer';
    peer._state.peers = {
      'unk-peer': { id: 'unk-peer', address: origin, score: 200, publicKey: author.pubkey }
    };

    const before = snapshotSideEffects(peer, origin, { [other]: otherWrites });
    const wire = signUnknownOpcode(author, UNKNOWN_OPCODE, {
      type: 'INVENTORY_REQUEST',
      object: { offerBtc: true }
    }).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);
    const after = snapshotSideEffects(peer, origin, { [other]: otherWrites });

    assert.strictEqual(after.score, 200);
    assert.strictEqual(after.banned, false);
    assert.strictEqual(after.candidates, before.candidates);
    assert.strictEqual(otherWrites.length, 0, 'UNKNOWN_MESSAGE must not mesh-relay');
  });

  for (const mode of ['foreignRelay', 'peel']) {
    it(`UNKNOWN_MESSAGE ${mode}: local-observe only`, function () {
      const author = new Key();
      let peer;
      let destKey = null;
      if (mode === 'peel') {
        ({ peer, destKey } = peelReadyPeer());
      } else {
        peer = offlinePeer({ constraints: { peers: { max: 32 } } });
      }
      const inner = signUnknownOpcode(author);
      const originName = '127.0.0.1:18010';
      const other = '127.0.0.1:18011';
      const { before, after, edgeWrites } = deliver({
        peer,
        inner,
        mode,
        authorKey: author,
        destKey,
        originName,
        otherEdges: [other]
      });
      assertLocalObserve(before, after, { allowMesh: mode === 'foreignRelay' });
      if (mode === 'foreignRelay') {
        for (const bufs of Object.values(edgeWrites)) {
          assert.ok(bufs.length <= 1, 'UNKNOWN foreignRelay must not amplify beyond outer');
          if (bufs.length === 1) {
            assert.strictEqual(Message.fromBuffer(bufs[0]).type, 'P2P_RELAY');
          }
        }
      }
    });
  }

  it('P2P_BASE_MESSAGE with attacker JSON type does not escalate to first-class mesh', function () {
    const peer = offlinePeer({
      constraints: { peers: { max: 32 } },
      peering: { maxCandidates: 8 },
      serveLocalDocumentInventory: false,
      relayInventoryRequest: true
    });
    const author = new Key();
    const origin = '127.0.0.1:18100';
    const other = '127.0.0.1:18101';
    const otherWrites = [];
    peer.connections[origin] = wireConn([]);
    peer.connections[other] = wireConn(otherWrites);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer.peers[other] = { publicKey: new Key().pubkey };

    const beforeCand = peer.candidates.length;
    // Attacker claims a peering offer via generic carrier — must not enqueue as offer.
    const body = {
      type: 'P2P_PEERING_OFFER',
      object: { transport: 'fabric', host: '203.0.113.99', port: 9999, peeringHop: 5 }
    };
    const wire = signFrame(author, 'P2P_BASE_MESSAGE', body).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);

    assert.strictEqual(peer.candidates.length, beforeCand,
      'BASE_MESSAGE must not enqueue peering candidates');
    assert.ok(!peer._candidateKeys.has('203.0.113.99:9999'));
  });

  it('P2P_BASE_MESSAGE escalate types remain observe/generic (no hard ban)', function () {
    const peer = offlinePeer({
      serveLocalDocumentInventory: true,
      relayInventoryRequest: true
    });
    const author = new Key();
    const origin = '127.0.0.1:18110';
    peer.connections[origin] = wireConn([]);
    peer.peers[origin] = { publicKey: author.pubkey };
    peer._addressToId[origin] = 'base-peer';
    peer._state.peers = {
      'base-peer': { id: 'base-peer', address: origin, score: 150, publicKey: author.pubkey }
    };

    const wire = signFrame(author, 'P2P_BASE_MESSAGE', {
      type: 'CONTRACT_MESSAGE',
      object: { op: 'withdraw', amount: 1e9 }
    }).toBuffer();
    peer._handleFabricMessage(wire, { name: origin }, null);

    assert.strictEqual(peer._isPeerBanned(origin), false);
    assert.strictEqual(peer._state.peers['base-peer'].score, 150);
  });
});
}

// Moved from tests/types.message.legacyBody.js.
{

const assert = require('assert');
const Actor = require('../types/actor');
const Key = require('../types/key');
const Message = require('../types/message');
const Peer = require('../types/peer');
const { GOSSIP_MAX_HOPS, PEERING_OFFER_MAX_HOPS } = require('../constants');
const sidechainState = require('../types/chain').sidechain;
const { createMemoryStore, parseContractMessageBody } = require('../types/contract').Journal.accumulate;
const { enqueueMessageBuffer } = require('../types/contract').Journal.queue;
const { createCollection, ingest } = require('../types/block').messages;
const { purchaseContentHashHex } = require('../types/document').publishEnvelope;
const { offlinePeerSettings } = require('./helpers/peer');

const OWNER = new Key({ private: '1111111111111111111111111111111111111111111111111111111111111111' });
const OWNER_PUB = String(OWNER.pubkey).toLowerCase();

/** Encode, frame, and parse back the way a receiving Peer would. */
function roundTrip (type, body) {
  const wire = Message.fromBuffer(Message.fromLegacyBody(type, body).signWithKey(OWNER).toBuffer());
  const parsed = Message.tryParseLegacyBody(wire);
  assert.strictEqual(parsed.ok, true, parsed.error);
  assert.strictEqual(parsed.encoding, 'fields');
  return parsed.value;
}

function jsonFrame (type, body) {
  return Message.fromVector([type, JSON.stringify(body)]).signWithKey(OWNER);
}

function fieldFrame (type, body) {
  return Message.fromLegacyBody(type, body).signWithKey(OWNER);
}

function definition () {
  return {
    name: 'FieldBodyApp',
    version: 1,
    parties: [OWNER_PUB],
    state: { label: 'fields' }
  };
}

describe('Message legacy bodies', function () {
  describe('round trips (legacy JSON → fields → legacy JSON)', function () {
    it('P2P_PING and P2P_PONG carry the nonce', function () {
      assert.deepStrictEqual(roundTrip('P2P_PING', { nonce: 'abc-1' }), { nonce: 'abc-1' });
      assert.deepStrictEqual(roundTrip('P2P_PONG', { nonce: 'abc-1' }), { nonce: 'abc-1' });
      assert.deepStrictEqual(roundTrip('Ping', { created: '2026-01-01T00:00:00.000Z' }),
        { nonce: '2026-01-01T00:00:00.000Z' });
    });

    it('P2P_PEER_ANNOUNCE', function () {
      assert.deepStrictEqual(
        roundTrip('P2P_PEER_ANNOUNCE', { host: 'hub.example', port: 7777, pubkey: OWNER_PUB, nonce: 'n1' }),
        { host: 'hub.example', port: 7777, pubkey: OWNER_PUB, nonce: 'n1' }
      );
      assert.deepStrictEqual(roundTrip('P2P_PEER_ANNOUNCE', { host: 'hub.example', port: '7777' }),
        { host: 'hub.example', port: 7777 });
    });

    it('keeps ports in the socket range and slots in the u32 range', function () {
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEER_ANNOUNCE', { host: 'h', port: 65535 }).port, 65535);
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEER_ANNOUNCE', { host: 'h', port: 65536 }).port, 0);
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEER_GOSSIP', { host: 'h', port: 70000 }).port, 0);
      assert.strictEqual(Message.decodeLegacyBody('P2P_PEER_ANNOUNCE', { host: 'h', port: 70000 }).port, 0);
      const offer = roundTrip('P2P_PEERING_OFFER', { transport: 'fabric', host: 'h', port: 70000, slots: 100000 });
      assert.strictEqual(offer.port, 0);
      assert.strictEqual(offer.slots, 100000);
      assert.deepStrictEqual(Message.canonicalPeeringObject({ host: 'h', port: 70000, slots: 100000 }),
        { host: 'h', port: 0, slots: 100000 });
    });

    it('P2P_PEER_GOSSIP keeps an explicit hop and flattens the envelope', function () {
      assert.deepStrictEqual(
        roundTrip('P2P_PEER_GOSSIP', {
          type: 'P2P_PEER_GOSSIP',
          object: { host: '10.0.0.2', port: 7777, gossipHop: 3, nonce: 'g1', pubkey: OWNER_PUB }
        }),
        { host: '10.0.0.2', port: 7777, gossipHop: 3, nonce: 'g1', pubkey: OWNER_PUB }
      );
    });

    it('P2P_PEERING_OFFER carries the appended optional fields', function () {
      assert.deepStrictEqual(
        roundTrip('P2P_PEERING_OFFER', {
          type: 'P2P_PEERING_OFFER',
          actor: { id: OWNER_PUB },
          object: {
            slots: 4,
            transport: 'fabric',
            host: 'relay.example',
            port: 7777,
            pubkey: OWNER_PUB,
            peering: `${OWNER_PUB}@relay.example:7777`,
            rendezvous: { hubs: ['hub.example:7777'] }
          }
        }),
        {
          transport: 'fabric',
          host: 'relay.example',
          port: 7777,
          peeringHop: PEERING_OFFER_MAX_HOPS,
          pubkey: OWNER_PUB,
          slots: 4,
          peering: `${OWNER_PUB}@relay.example:7777`
        }
      );
    });

    it('CONTRACT_PUBLISH returns the definition unchanged', function () {
      const def = definition();
      assert.deepStrictEqual(roundTrip('CONTRACT_PUBLISH', def), def);
    });

    it('CONTRACT_MESSAGE merges contract with the payload', function () {
      const body = {
        contract: 'ab'.repeat(32),
        type: 'GroupChat',
        actor: { id: OWNER_PUB },
        object: { body: 'hello', ts: '2026-01-01T00:00:00.000Z' }
      };
      const back = roundTrip('CONTRACT_MESSAGE', body);
      assert.deepStrictEqual(back, body);
      assert.deepStrictEqual(Object.keys(back), Object.keys(body), 'key order is kept');
    });

    it('CONTRACT_MESSAGE indexes recipient, ref, and slot without reading the payload', function () {
      const body = {
        contract: 'ab'.repeat(32),
        type: 'GroupChat',
        object: { body: 'hello', recipient: 'bob', ref: 'm1', slot: 'general' }
      };
      const msg = Message.fromLegacyBody('CONTRACT_MESSAGE', body);
      const fields = msg.toFields();
      assert.deepStrictEqual(Message.contractMessageIndex(msg), {
        recipient: 'bob',
        ref: 'm1',
        slot: 'general'
      });
      assert.strictEqual(JSON.parse(fields.payload).object.body, 'hello');
      assert.strictEqual(Message.contractMessageMatches(msg, { recipient: 'bob', ref: 'm1' }), true);
      assert.strictEqual(Message.contractMessageMatches(msg, { recipient: 'ada' }), false);

      const indexed = Message.fromFields('CONTRACT_MESSAGE', {
        contract: 'ab'.repeat(32),
        payload: 'not-json',
        recipient: 'bob'
      });
      assert.deepStrictEqual(Message.contractMessageIndex(indexed), { recipient: 'bob', ref: '', slot: '' });
      assert.strictEqual(Message.contractMessageMatches(indexed, { recipient: 'bob' }), true);

      const bare = Message.encodeBody(
        [{ name: 'contract', type: 'string' }, { name: 'payload', type: 'string' }],
        { contract: 'ab'.repeat(32), payload: '{"type":"GroupChat"}' }
      );
      const decoded = Message.decodeBody(Message.SCHEMA_CONTRACT_MESSAGE, bare);
      assert.strictEqual(decoded.recipient, '');
      assert.strictEqual(decoded.payload, '{"type":"GroupChat"}');

      const unindexed = Message.fromLegacyBody('CONTRACT_MESSAGE', {
        contract: 'ab'.repeat(32),
        type: 'GroupChat',
        object: { body: 'hello' }
      });
      assert.ok(unindexed.bodyBuffer.equals(Message.encodeBody(
        [{ name: 'contract', type: 'string' }, { name: 'payload', type: 'string' }],
        { contract: 'ab'.repeat(32), payload: JSON.stringify({ type: 'GroupChat', object: { body: 'hello' } }) }
      )));
      assert.throws(
        () => Message.fromLegacyBody('CONTRACT_MESSAGE', { contract: 'ab'.repeat(32), recipient: 'x'.repeat(257) }),
        /recipient exceeds 256/
      );
    });

    it('SIDECHAIN_STATE_PATCH', function () {
      const back = roundTrip('SIDECHAIN_STATE_PATCH', {
        basisClock: 7,
        basisDigest: 'cd'.repeat(32),
        patches: [{ op: 'add', path: '/x', value: { b: 1, a: 2 } }],
        federationWitness: { version: 1, signatures: { [OWNER_PUB]: 'ff'.repeat(64) } }
      });
      assert.deepStrictEqual(back, {
        type: 'SIDECHAIN_STATE_PATCH',
        version: 1,
        kind: 'SidechainStatePatch',
        basisClock: 7,
        basisDigest: 'cd'.repeat(32),
        patches: [{ op: 'add', path: '/x', value: { a: 2, b: 1 } }],
        federationWitness: { signatures: { [OWNER_PUB]: 'ff'.repeat(64) }, version: 1 }
      });
    });

    it('SIDECHAIN_STATE_PATCH builds registry patches from catalogCanonical', function () {
      const legacy = Message.decodeLegacyBody('SIDECHAIN_STATE_PATCH', {
        basisClock: 0,
        basisDigest: Buffer.alloc(32),
        catalogCanonical: '{"documents":{},"version":1}',
        patchesCanonical: ''
      });
      assert.strictEqual(legacy.basisDigest, '');
      assert.deepStrictEqual(legacy.patches, [
        { op: 'add', path: '/registry', value: { documents: {}, version: 1 } }
      ]);
    });
  });

  describe('encoding rules', function () {
    it('a missing hop encodes as the maximum, never 0', function () {
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEER_GOSSIP', { host: 'h', port: 1 }).gossipHop, GOSSIP_MAX_HOPS);
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEERING_OFFER', { host: 'h', port: 1 }).peeringHop, PEERING_OFFER_MAX_HOPS);
      assert.strictEqual(Message.encodeLegacyBody('P2P_PEER_GOSSIP', { host: 'h', port: 1, gossipHop: 0 }).gossipHop, 0);
    });

    it('rejects bodies it cannot represent', function () {
      assert.throws(() => Message.encodeLegacyBody('CONTRACT_MESSAGE', { type: 'GroupChat' }), /requires contract/);
      assert.throws(() => Message.encodeLegacyBody('CONTRACT_PUBLISH', 'nope'), /must be an object/);
      assert.throws(() => Message.encodeLegacyBody('SIDECHAIN_STATE_PATCH', { basisClock: 0, patches: [] }), /requires patches/);
      assert.throws(() => Message.encodeLegacyBody('P2P_CHAT_MESSAGE', {}), /no field mapping/);
      assert.throws(() => Message.fromLegacyBody('GenericMessage', {}), /no field mapping/);
    });

    it('unusable field bodies decode to null', function () {
      assert.strictEqual(Message.decodeLegacyBody('CONTRACT_PUBLISH', { definition: '[1]' }), null);
      assert.strictEqual(Message.decodeLegacyBody('CONTRACT_MESSAGE', { contract: '', payload: '{}' }), null);
      assert.strictEqual(Message.decodeLegacyBody('CONTRACT_MESSAGE', { contract: 'c', payload: 'x' }), null);
      assert.strictEqual(Message.decodeLegacyBody('P2P_CHAT_MESSAGE', {}), null);
    });

    it('a malformed patch list is rejected, not replaced by the catalog', function () {
      const fields = {
        basisClock: 0,
        basisDigest: Buffer.alloc(32),
        catalogCanonical: '{"documents":{},"version":1}'
      };
      assert.strictEqual(Message.decodeLegacyBody('SIDECHAIN_STATE_PATCH', Object.assign({ patchesCanonical: '{"op":"add"}' }, fields)), null);
      assert.strictEqual(Message.decodeLegacyBody('SIDECHAIN_STATE_PATCH', Object.assign({ patchesCanonical: 'not json' }, fields)), null);
      assert.ok(Message.decodeLegacyBody('SIDECHAIN_STATE_PATCH', Object.assign({ patchesCanonical: '[]' }, fields)));
    });

    it('tryParseLegacyBody reports an unusable field body as an Error', function () {
      const wire = Message.fromBuffer(Message.fromFields('CONTRACT_PUBLISH', { definition: '[1]' }).signWithKey(OWNER).toBuffer());
      const parsed = Message.tryParseLegacyBody(wire);
      assert.strictEqual(parsed.ok, false);
      assert.ok(parsed.error instanceof Error);
      assert.match(parsed.error.message, /unusable CONTRACT_PUBLISH field body/);
    });

    it('JSON bodies still parse through tryParseLegacyBody', function () {
      const parsed = Message.tryParseLegacyBody(Message.fromBuffer(jsonFrame('P2P_PING', { created: 'x' }).toBuffer()));
      assert.strictEqual(parsed.encoding, 'json');
      assert.deepStrictEqual(parsed.value, { created: 'x' });
    });

    it('a field publish yields the same contract id as the JSON publish', function () {
      const def = { zeta: 1, alpha: { y: 2, x: 1 }, parties: [OWNER_PUB] };
      const json = Message.tryParseLegacyBody(Message.fromBuffer(jsonFrame('CONTRACT_PUBLISH', def).toBuffer())).value;
      const fields = roundTrip('CONTRACT_PUBLISH', def);
      assert.strictEqual(new Actor(fields).id, new Actor(json).id);
      assert.strictEqual(new Actor(fields).id, new Actor(def).id);
    });
  });

  describe('dedup and registration keys ignore the encoding', function () {
    const peer = new Peer(offlinePeerSettings());

    it('gossip and offer payload keys', function () {
      const jsonGossip = { type: 'P2P_PEER_GOSSIP', object: { port: '7777', nonce: 'g', host: 'h', gossipHop: 2 } };
      const fieldGossip = { type: 'P2P_PEER_GOSSIP', object: roundTrip('P2P_PEER_GOSSIP', jsonGossip) };
      assert.strictEqual(peer._gossipPayloadDedupKey(jsonGossip), peer._gossipPayloadDedupKey(fieldGossip));

      const jsonOffer = { type: 'P2P_PEERING_OFFER', object: { host: 'h', port: 7777, transport: 'fabric', pubkey: '' } };
      const fieldOffer = { type: 'P2P_PEERING_OFFER', object: roundTrip('P2P_PEERING_OFFER', jsonOffer) };
      assert.strictEqual(peer._peeringOfferPayloadDedupKey(jsonOffer), peer._peeringOfferPayloadDedupKey(fieldOffer));
    });

    it('announce and publish registration keys', function () {
      const announce = { port: 7777, host: 'hub.example', pubkey: OWNER_PUB };
      assert.strictEqual(
        peer._logicalRegistrationKey('P2P_PEER_ANNOUNCE', announce),
        peer._logicalRegistrationKey('P2P_PEER_ANNOUNCE', roundTrip('P2P_PEER_ANNOUNCE', announce))
      );
      const def = definition();
      assert.strictEqual(
        peer._logicalRegistrationKey('CONTRACT_PUBLISH', def),
        peer._logicalRegistrationKey('CONTRACT_PUBLISH', roundTrip('CONTRACT_PUBLISH', def))
      );
    });

    it('a field gossip relayed twice emits once', function () {
      const receiver = new Peer(offlinePeerSettings());
      let seen = 0;
      receiver.on('peeringGossip', () => { seen += 1; });
      const body = { host: '10.1.1.1', port: 7777, nonce: 'once' };
      receiver._handleFabricMessage(fieldFrame('P2P_PEER_GOSSIP', body).toBuffer(), { name: 'a' });
      receiver._handleFabricMessage(fieldFrame('P2P_PEER_GOSSIP', Object.assign({ gossipHop: 1 }, body)).toBuffer(), { name: 'b' });
      assert.strictEqual(seen, 1);
    });
  });

  describe('Peer receive paths', function () {
    it('field offers reach peeringOffer with the legacy object', function () {
      const receiver = new Peer(offlinePeerSettings());
      let got = null;
      receiver.on('peeringOffer', (ev) => { got = ev; });
      receiver._handleFabricMessage(fieldFrame('P2P_PEERING_OFFER', {
        transport: 'webrtc', host: 'relay.example', port: 7777, pubkey: OWNER_PUB
      }).toBuffer(), { name: 'a' });
      assert.ok(got);
      assert.deepStrictEqual(got.message.object, {
        transport: 'webrtc', host: 'relay.example', port: 7777, peeringHop: PEERING_OFFER_MAX_HOPS, pubkey: OWNER_PUB
      });
    });

    it('a field publish registers the same contract as JSON', function () {
      const receiver = new Peer(offlinePeerSettings());
      const events = [];
      receiver.on('contract:publish', (ev) => events.push(ev));
      receiver._handleFabricMessage(fieldFrame('CONTRACT_PUBLISH', definition()).toBuffer(), { name: 'a' });
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].contract, new Actor(definition()).id);
      assert.deepStrictEqual(events[0].object, definition());
      assert.ok(receiver.contracts[new Actor(definition()).id]);
    });

    it('a field CONTRACT_MESSAGE emits the JSON event shape and applies its ops', function () {
      const id = new Actor(definition()).id;
      const body = { contract: id, type: 'ContractMessage', ops: [{ op: 'add', path: '/note', value: 'from-fields' }] };
      const receiver = new Peer(offlinePeerSettings());
      receiver._handleFabricMessage(fieldFrame('CONTRACT_PUBLISH', definition()).toBuffer(), { name: 'a' });
      let ev = null;
      receiver.on('contract:message', (e) => { ev = e; });
      receiver._handleFabricMessage(fieldFrame('CONTRACT_MESSAGE', body).toBuffer(), { name: 'a' });
      assert.ok(ev, 'contract:message emitted');
      assert.strictEqual(ev.contract, id);
      assert.strictEqual(ev.object.type, 'ContractMessage');
      assert.deepStrictEqual(ev.object.ops, body.ops);
      assert.strictEqual(receiver._state.content.contracts[id].note, 'from-fields');
    });

    it('a field sidechain patch passes the federation witness check', function () {
      const receiver = new Peer(offlinePeerSettings({
        distributed: { federation: { validators: [OWNER.pubkey], threshold: 1 } }
      }));
      let got = null;
      receiver.on('sidechain:patch', (ev) => { got = ev; });
      const proposal = { basisClock: 0, basisDigest: 'ee'.repeat(32), patches: [{ op: 'add', path: '/f', value: 1 }] };
      const msg = sidechainState.buildSignedSidechainPatchMessage({ proposal, signKey: OWNER });
      assert.strictEqual(Message.tryParseMessageBody(Message.fromBuffer(msg.toBuffer())).encoding, 'fields');
      receiver._handleFabricMessage(msg.toBuffer(), { name: 'a' });
      assert.ok(got);
      assert.strictEqual(got.proposal.basisDigest, proposal.basisDigest);
      assert.deepStrictEqual(got.proposal.patches, proposal.patches);
    });

    it('repeated pings and pongs are distinct frames', function () {
      const peer = new Peer(offlinePeerSettings());
      const socket = {};
      const pings = [];
      const realSetInterval = global.setInterval;
      let tick = null;
      global.setInterval = (fn) => { tick = fn; return 0; };
      try {
        peer._startFabricPingKeepalive(socket, { write: (buf) => pings.push(buf) });
      } finally {
        global.setInterval = realSetInterval;
      }
      tick();
      socket._fabricPingOutstanding = 0;
      tick();
      assert.strictEqual(pings.length, 2);
      const [a, b] = pings.map((buf) => Message.fromBuffer(buf));
      assert.notStrictEqual(a.id, b.id);
      assert.notStrictEqual(a.toFields().nonce, b.toFields().nonce);

      const pongs = [];
      peer.connections.addr = { _writeFabric: (buf) => pongs.push(Message.fromBuffer(buf)) };
      peer._handleFabricMessage(pings[0], { name: 'addr' });
      peer._handleFabricMessage(pings[1], { name: 'addr' });
      assert.strictEqual(pongs.length, 2);
      assert.strictEqual(pongs[0].type, 'P2P_PONG');
      assert.strictEqual(pongs[0].toFields().nonce, a.toFields().nonce);
      assert.strictEqual(pongs[1].toFields().nonce, b.toFields().nonce);
      assert.notStrictEqual(pongs[0].id, pongs[1].id);
    });
  });

  describe('session, inventory, and document layouts', function () {
    const HASH = 'ab'.repeat(32);
    const sender = new Peer(offlinePeerSettings());
    const claim = sender._buildSessionKeyExchangeClaim();
    const sessionOffer = {
      type: 'P2P_SESSION_OFFER',
      actor: Object.assign({ id: sender.identity.id }, claim),
      object: { challenge: '0011223344556677', maxFrameBytes: 1048576 }
    };
    const documentBody = {
      contentBase64: Buffer.from('hello fields').toString('base64'),
      id: HASH,
      mime: 'text/plain',
      name: 'hello.txt',
      revision: 1,
      sha256: HASH,
      size: 12
    };

    it('registers each layout under its opcode, wire name, and alias', function () {
      const names = [
        ['P2P_SESSION_OFFER', 'SessionOffer', Message.SCHEMA_P2P_SESSION_OFFER],
        ['P2P_SESSION_OPEN', 'SessionOpen', Message.SCHEMA_P2P_SESSION_OPEN],
        ['P2P_INVENTORY_REQUEST', 'InventoryRequest', Message.SCHEMA_P2P_INVENTORY_REQUEST],
        ['P2P_INVENTORY_RESPONSE', 'InventoryResponse', Message.SCHEMA_P2P_INVENTORY_RESPONSE],
        ['P2P_DOCUMENT_PUBLISH', 'DocumentPricingPublish', Message.SCHEMA_P2P_DOCUMENT_PUBLISH],
        ['DOCUMENT_PUBLISH', 'DocumentPublish', Message.SCHEMA_DOCUMENT_PUBLISH],
        ['DOCUMENT_REQUEST', 'DocumentRequest', Message.SCHEMA_DOCUMENT_REQUEST]
      ];
      for (const [name, alias, schema] of names) {
        assert.ok(Array.isArray(schema), name);
        assert.deepStrictEqual(Message.getBodySchema(name), schema.slice());
        assert.deepStrictEqual(Message.getBodySchema(alias), schema.slice());
        assert.deepStrictEqual(Message.getBodySchema(Message.canonicalTypeCode(name)), schema.slice());
        assert.ok(Message.LEGACY_BODY_TYPES.includes(name), name);
      }
      assert.strictEqual(Message.getBodySchema('P2P_SESSION_ACK'), null);
    });

    it('P2P_SESSION_OFFER and P2P_SESSION_OPEN', function () {
      assert.deepStrictEqual(roundTrip('P2P_SESSION_OFFER', sessionOffer), sessionOffer);
      const open = {
        type: 'P2P_SESSION_OPEN',
        actor: Object.assign({}, sessionOffer.actor, { parentXpub: null }),
        object: { initiator: 'a'.repeat(20), counterparty: 'b'.repeat(20), solution: '0011223344556677', maxFrameBytes: 65536 }
      };
      assert.deepStrictEqual(roundTrip('SessionOpen', open), open);
    });

    it('a session offer never carries the identity xpub', function () {
      assert.strictEqual(claim.parentXpub, null);
      assert.ok(!/[xt]pub[1-9A-HJ-NP-Za-km-z]{20,}/.test(JSON.stringify(sessionOffer)));
    });

    it('a field session offer passes the key-exchange check like JSON', function () {
      const receiver = new Peer(offlinePeerSettings());
      const fromJson = receiver._validateSessionKeyExchangeClaim(sessionOffer, claim.pubkey, 'a');
      const fromFields = receiver._validateSessionKeyExchangeClaim(roundTrip('P2P_SESSION_OFFER', sessionOffer), claim.pubkey, 'a');
      assert.ok(fromJson);
      assert.deepStrictEqual(fromFields, fromJson);
    });

    it('P2P_INVENTORY_REQUEST, flat and as a Hub envelope', function () {
      const offer = { offerBtc: true, maxSats: 0, buyerRefundPublicKey: '02' + HASH, blobHashHex: HASH };
      assert.deepStrictEqual(roundTrip('P2P_INVENTORY_REQUEST', offer), offer);
      const documents = { kind: 'documents', created: 1793376578453 };
      assert.deepStrictEqual(roundTrip('InventoryRequest', documents), documents);
      const hub = {
        type: 'FABRIC_DOCUMENT_OFFER',
        actor: { id: 'hub' },
        object: { kind: 'mainchain-blocks', created: 1, hashes: [HASH], inventoryRelayTtl: 6, htlcAmountSats: 2000 },
        target: '127.0.0.1:7777'
      };
      assert.deepStrictEqual(roundTrip('P2P_INVENTORY_REQUEST', hub), hub);
    });

    it('P2P_INVENTORY_RESPONSE keeps items and paging', function () {
      const page = {
        kind: 'documents',
        items: [{ id: HASH, blobs: [{ index: 0, hash: HASH }], purchasePriceSats: 716 }],
        created: 1793376578453,
        inventoryId: '0011223344556677',
        page: 1,
        pages: 3
      };
      const back = roundTrip('P2P_INVENTORY_RESPONSE', page);
      assert.deepStrictEqual(back, page);
      assert.deepStrictEqual(Object.keys(back.items[0]), Object.keys(page.items[0]), 'item key order is kept');
      const hub = { type: 'FABRIC_DOCUMENT_OFFER_RESPONSE', actor: { id: 'hub' }, object: { kind: 'documents', items: [], created: 2 }, target: 'buyer' };
      assert.deepStrictEqual(roundTrip('InventoryResponse', hub), hub);
    });

    it('DOCUMENT_REQUEST keeps zero, false, and unknown keys', function () {
      const body = {
        document: HASH,
        maxSats: 500,
        relayHop: 0,
        routeId: '0102030405060708',
        blobIndex: 0,
        batchEnd: 4,
        blobTotal: 9,
        quote: false,
        credit: true,
        creditRef: 'ref-1',
        contentHashHex: HASH,
        futureKey: { x: 1 }
      };
      assert.deepStrictEqual(roundTrip('DocumentRequest', body), body);
      assert.deepStrictEqual(roundTrip('DOCUMENT_REQUEST', { id: 'legacy-id' }), { id: 'legacy-id' });
    });

    it('values a field cannot hold exactly ride in extra', function () {
      const odd = { document: 'd', blobIndex: -1, relayHop: 300, maxSats: 1.5, contentHashHex: HASH.toUpperCase(), quote: 'yes', routeId: null };
      const fields = Message.encodeLegacyBody('DOCUMENT_REQUEST', odd);
      assert.deepStrictEqual(JSON.parse(fields.extra), { blobIndex: -1, relayHop: 300, maxSats: 1.5, contentHashHex: HASH.toUpperCase(), quote: 'yes', routeId: null });
      assert.deepStrictEqual(roundTrip('DOCUMENT_REQUEST', odd), odd);
      const loose = Object.assign({}, documentBody, { contentBase64: 'aGVsbG8', revision: '2' });
      assert.deepStrictEqual(roundTrip('DocumentPublish', loose), loose);
      assert.deepStrictEqual(roundTrip('DocumentPublish', Object.assign({}, documentBody, { contentBase64: null })),
        Object.assign({}, documentBody, { contentBase64: null }));
      assert.deepStrictEqual(roundTrip('P2P_INVENTORY_REQUEST', { offerBtc: true, maxSats: undefined }), { offerBtc: true });
    });

    it('DOCUMENT_PUBLISH carries the content as raw bytes and keeps the payment hash', function () {
      const back = roundTrip('DocumentPublish', documentBody);
      assert.deepStrictEqual(back, documentBody);
      assert.strictEqual(purchaseContentHashHex(HASH, back), purchaseContentHashHex(HASH, documentBody));
      const fields = Message.fromLegacyBody('DOCUMENT_PUBLISH', documentBody).toFields();
      assert.strictEqual(fields.content.toString('utf8'), 'hello fields');
    });

    it('P2P_DOCUMENT_PUBLISH', function () {
      const rate = {
        type: 'P2P_DOCUMENT_PUBLISH',
        object: { hash: HASH, rate: 1000, contentHash: HASH, contentHashHex: HASH, binding: 'envelope' }
      };
      assert.deepStrictEqual(roundTrip('DocumentPricingPublish', rate), rate);
    });

    it('rejects non-object bodies and decodes unusable fields to null', function () {
      assert.throws(() => Message.encodeLegacyBody('DOCUMENT_REQUEST', 'doc'), /must be an object/);
      assert.throws(() => Message.encodeLegacyBody('P2P_SESSION_OFFER', [1]), /must be an object/);
      assert.strictEqual(Message.decodeLegacyBody('DOCUMENT_REQUEST', { present: 0, extra: '[1]' }), null);
      assert.strictEqual(Message.decodeLegacyBody('DOCUMENT_REQUEST', { present: 0, extra: 'nope' }), null);
      assert.strictEqual(Message.decodeLegacyBody('DOCUMENT_REQUEST', { present: 1 << 8, quote: 2, extra: '' }), null);
      assert.strictEqual(Message.decodeLegacyBody('DOCUMENT_REQUEST', { present: 1 << 11, contentHash: Buffer.alloc(31), extra: '' }), null);
      assert.strictEqual(Message.decodeLegacyBody('P2P_SESSION_OFFER', { present: 1 << 1, actor: 'x', extra: '{"actor":"y"}' }), null);
      assert.deepStrictEqual(Message.decodeLegacyBody('DOCUMENT_REQUEST', { present: 0, extra: '' }), {});
    });

    it('dedup and registration keys ignore the encoding', function () {
      const peer = new Peer(offlinePeerSettings());
      assert.strictEqual(
        peer._logicalRegistrationKey('DOCUMENT_PUBLISH', roundTrip('DOCUMENT_PUBLISH', documentBody)),
        peer._logicalRegistrationKey('DOCUMENT_PUBLISH', documentBody)
      );
      const rate = { hash: HASH, rate: 1000, contentHash: HASH };
      assert.strictEqual(
        peer._logicalRegistrationKey('P2P_DOCUMENT_PUBLISH', roundTrip('P2P_DOCUMENT_PUBLISH', rate)),
        peer._logicalRegistrationKey('P2P_DOCUMENT_PUBLISH', rate)
      );
    });

    it('Peer emits document and inventory events for field frames', function () {
      const request = { document: HASH, blobIndex: 0, contentHashHex: HASH };
      const inventory = { kind: 'documents', created: 5 };
      const rate = { type: 'P2P_DOCUMENT_PUBLISH', object: { hash: HASH, rate: 1000, contentHash: HASH } };
      const receiver = new Peer(offlinePeerSettings());
      const got = {};
      receiver.on('documentRequest', (ev) => { got.request = ev.parsed; });
      receiver.on('documentPublish', (ev) => {
        if (ev.source === 'canonical') got.publish = [ev.parsed, ev.purchaseContentHashHex];
        else got.rate = [ev.documentId, ev.rateSats, ev.contentHash];
      });
      receiver.on('inventory', (ev) => { got.inventory = ev.message.object; });
      receiver._handleFabricMessage(fieldFrame('DocumentRequest', request).toBuffer(), { name: 'a' });
      receiver._handleFabricMessage(fieldFrame('DocumentPublish', documentBody).toBuffer(), { name: 'a' });
      receiver._handleFabricMessage(fieldFrame('P2P_DOCUMENT_PUBLISH', rate).toBuffer(), { name: 'a' });
      receiver._handleFabricMessage(fieldFrame('P2P_INVENTORY_REQUEST', inventory).toBuffer(), { name: 'a' });
      assert.deepStrictEqual(Object.keys(got).sort(), ['inventory', 'publish', 'rate', 'request']);
      assert.deepStrictEqual(got.request, request);
      assert.deepStrictEqual(got.inventory, inventory);
      assert.deepStrictEqual(got.rate.slice(0, 2), [HASH, 1000]);
    });
  });

  describe('Bitcoin, proposal and flush layouts', function () {
    const HASH = 'ab'.repeat(32);
    const tipBody = { tip: HASH, height: 812, supply: 1.25, network: 'regtest', at: '2026-11-03T00:00:00.000Z' };

    it('round-trips every key, odd values included', function () {
      assert.deepStrictEqual(roundTrip('BitcoinBlock', tipBody), tipBody);
      assert.deepStrictEqual(roundTrip('BitcoinBlock', { content: '00ff' }), { content: '00ff' });
      assert.deepStrictEqual(roundTrip('BitcoinBlock', { tip: 'abc' }), { tip: 'abc' });
      assert.deepStrictEqual(roundTrip('BitcoinTransaction', { content: '0102' }), { content: '0102' });
      assert.deepStrictEqual(roundTrip('BitcoinTransaction', { content: 'ABC' }), { content: 'ABC' });
      assert.deepStrictEqual(roundTrip('BitcoinBlockHash', { content: HASH }), { content: HASH });
      assert.deepStrictEqual(roundTrip('BitcoinTransactionHash', { content: HASH }), { content: HASH });
    });

    it('stores raw block and transaction bytes, not hex text', function () {
      const content = 'ab'.repeat(100);
      const m = Message.fromLegacyBody('BitcoinTransaction', { content });
      assert.ok(m.toBuffer().length < Message.fromVector(['BitcoinTransaction', JSON.stringify({ content })]).toBuffer().length - 90);
    });

    it('a field CONTRACT_PROPOSAL still verifies', function () {
      const { createContractProposalMessage, verifyContractProposalPayload } = require('../types/contract').proposal;
      const inner = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify({ type: 'X' })]).signWithKey(OWNER);
      const msg = createContractProposalMessage(OWNER, { messages: [inner], contractId: 'c1', psbtProposalBase64: 'AQID' });
      const parsed = Message.tryParseLegacyBody(Message.fromBuffer(msg.toBuffer()));
      assert.strictEqual(parsed.encoding, 'fields');
      assert.strictEqual(parsed.value.psbt.proposalBase64, 'AQID');
      assert.strictEqual(verifyContractProposalPayload(parsed.value).ok, true);
    });

    it('Peer reads field BitcoinBlock and CONTRACT_PROPOSAL frames', function () {
      const { createContractProposalMessage } = require('../types/contract').proposal;
      const inner = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify({ type: 'X' })]).signWithKey(OWNER);
      const fieldProposal = createContractProposalMessage(OWNER, { messages: [inner], contractId: 'c9' });
      const proposalBody = Message.tryParseLegacyBody(fieldProposal).value;
      const receiver = new Peer(offlinePeerSettings());
      const got = {};
      receiver.on('bitcoinBlock', (ev) => { got.block = ev.object; });
      receiver.on('contract:proposal', (ev) => { got.proposal = [ev.contract, ev.payload.chain.merkleRoot]; });
      for (const f of [fieldFrame('BitcoinBlock', tipBody), fieldProposal]) receiver._handleFabricMessage(f.toBuffer(), { name: 'a' });
      assert.deepStrictEqual(got.block, tipBody);
      assert.deepStrictEqual(got.proposal, ['c9', proposalBody.chain.merkleRoot]);
    });
  });

  describe('Phase 5: the wire requires fields', function () {
    it('a default Peer drops JSON bodies of field types and counts them', function () {
      const receiver = new Peer(offlinePeerSettings());
      const warnings = [];
      receiver.on('warning', (w) => warnings.push(String(w)));
      let blocks = 0;
      receiver.on('bitcoinBlock', () => { blocks++; });
      const tip = { tip: 'cd'.repeat(32), height: 1 };
      receiver._handleFabricMessage(jsonFrame('BitcoinBlock', tip).toBuffer(), { name: 'a' });
      assert.strictEqual(blocks, 0);
      assert.deepStrictEqual(receiver.jsonBodyCounts(), { BITCOIN_BLOCK: 1 });
      assert.ok(warnings.some((w) => w.includes('Dropped JSON body of BITCOIN_BLOCK')));
      receiver._handleFabricMessage(fieldFrame('BitcoinBlock', tip).toBuffer(), { name: 'a' });
      assert.strictEqual(blocks, 1);
    });

    it('types without a layout keep JSON bodies', function () {
      const receiver = new Peer(offlinePeerSettings());
      receiver._handleFabricMessage(jsonFrame('GenericMessage', { type: 'Example', object: {} }).toBuffer(), { name: 'a' });
      assert.deepStrictEqual(receiver.jsonBodyCounts(), {});
    });

    it('stored JSON frames still parse for replay', function () {
      const body = { contract: 'ab'.repeat(32), type: 'Example', object: { n: 1 } };
      const parsed = Message.tryParseLegacyBody(Message.fromBuffer(jsonFrame('CONTRACT_MESSAGE', body).toBuffer()));
      assert.strictEqual(parsed.encoding, 'json');
      assert.deepStrictEqual(parsed.value, body);
    });
  });

  describe('Phase 4: local records and deprecated opcodes', function () {
    it('fromFields refuses a schema name with no opcode', function () {
      const fields = { programHash: Buffer.alloc(32), runCommitment: Buffer.alloc(32), resultHint: '' };
      assert.throws(() => Message.fromFields('FabricProgramRun', fields), /no wire opcode/);
      const schema = Message.getBodySchema('FabricProgramRun');
      assert.deepStrictEqual(Message.decodeBody(schema, Message.encodeBody(schema, fields)).resultHint, '');
    });

    it('Peer counts deprecated opcodes and warns once per type', function () {
      const peer = new Peer(offlinePeerSettings());
      const warnings = [];
      peer.on('warning', (w) => warnings.push(String(w)));
      for (let i = 0; i < 3; i++) {
        const m = Message.fromVector(['P2P_STATE_ROOT', JSON.stringify({ n: i })]).signWithKey(OWNER);
        peer._handleFabricMessage(m.toBuffer(), { name: 'a' });
      }
      assert.deepStrictEqual(peer.deprecatedWireTypeCounts(), { P2P_STATE_ROOT: 3 });
      assert.strictEqual(warnings.filter((w) => w.includes('Deprecated wire type')).length, 1);
    });

    it('every deprecated name is a registered decode name', function () {
      const names = Object.values(new Message({}).codes);
      for (const t of Message.DEPRECATED_WIRE_TYPES) assert.ok(names.includes(t), t);
      assert.ok(!Message.DEPRECATED_WIRE_TYPES.includes('P2P_BASE_MESSAGE'));
      assert.ok(!Message.DEPRECATED_WIRE_TYPES.includes('P2P_CHAIN_SYNC_REQUEST'));
    });
  });

  describe('contract helpers accept field frames', function () {
    const id = new Actor(definition()).id;
    const frame = fieldFrame('CONTRACT_MESSAGE', { contract: id, type: 'GroupChat', object: { body: 'hi' } });

    it('parseContractMessageBody', function () {
      const parsed = parseContractMessageBody(Message.fromBuffer(frame.toBuffer()));
      assert.deepStrictEqual(parsed, { contract: id, type: 'GroupChat', object: { body: 'hi' } });
    });

    it('contractMessageQueue', function () {
      const result = enqueueMessageBuffer(createMemoryStore(), id, frame.toBuffer());
      assert.strictEqual(result.accepted, true, result.error);
    });

    it('fabricMessageCollection', function () {
      const result = ingest(createCollection(), frame.toBuffer());
      assert.strictEqual(result.accepted, true, result.error);
      assert.strictEqual(result.record.appType, 'GroupChat');
      assert.strictEqual(result.record.contract, id);
    });
  });
});
}
