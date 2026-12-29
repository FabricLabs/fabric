/**
 * Signed Fabric session handshake for transports that bring their own
 * encryption instead of Noise, such as WebRTC data channels.
 *
 * It uses the frames the TCP {@link Peer} signs, `P2P_SESSION_OFFER` and
 * `P2P_SESSION_OPEN`, with the same rule: a session is bound to the transport
 * it arrived on. TCP binds to the Noise static keys; here both sides bind to
 * the DTLS certificate fingerprints they negotiated (the `a=fingerprint` lines
 * of the local and remote SDP). A handshake copied onto another connection,
 * for example by the signaling server, names the wrong fingerprints and is
 * refused.
 *
 * The exchange is symmetric, so neither side has to be the initiator:
 *
 * 1. When the channel opens, each side sends a signed `P2P_SESSION_OFFER`
 *    with a fresh challenge, its key, and the binding as it sees it.
 * 2. On a peer's offer, a side checks the signature, that the author is the
 *    key the offer names, the binding (mirrored), and the time, then answers
 *    with a signed `P2P_SESSION_OPEN` whose `solution` is the peer's challenge.
 * 3. On a peer's open, a side checks the same, and that the solution is its
 *    own challenge, which proves the peer is live on this channel.
 *
 * The session is established once both checks pass on both frames. From then
 * on the peer is known by its public key; callers should treat nothing else
 * on the channel as coming from that peer before this point.
 *
 * Transport neutral: no WebRTC, socket, or HTTP API here. Callers pass the
 * fingerprints and move the bytes.
 *
 * @fileoverview Channel-bound Fabric session handshake (WebRTC).
 * @module functions/channelSession
 */
'use strict';

const crypto = require('crypto');
const Message = require('../types/message');
const { MAX_FRAME_BYTES } = require('../constants');

/** Binding kind for WebRTC: DTLS certificate fingerprints from SDP. */
const CHANNEL_BINDING_DTLS = 'dtls';
/** Largest clock difference accepted on a handshake frame. */
const CHANNEL_SESSION_MAX_SKEW_MS = 5 * 60 * 1000;
/** Challenge bytes (hex is twice as long). */
const CHANNEL_SESSION_CHALLENGE_BYTES = 32;

/**
 * Hash algorithms SDP fingerprints may use, strongest first.
 * @private
 */
const FINGERPRINT_ALGORITHMS = ['sha-512', 'sha-384', 'sha-256'];

/**
 * The DTLS fingerprint an SDP announces, normalised to `<algorithm>:<hex>`
 * (lowercase, no colons). With several, the strongest algorithm wins, so
 * both sides pick the same one from the same SDP.
 * @param {string} sdp Session description text.
 * @returns {string|null}
 */
function sdpFingerprint (sdp) {
  const text = String(sdp || '');
  const found = new Map();
  const re = /^a=fingerprint:([A-Za-z0-9-]+)\s+([0-9A-Fa-f:]+)\s*$/gm;
  let match;
  while ((match = re.exec(text)) !== null) {
    const algorithm = match[1].toLowerCase();
    const hex = match[2].replace(/:/g, '').toLowerCase();
    if (!/^[0-9a-f]+$/.test(hex) || hex.length < 64) continue;
    if (!found.has(algorithm)) found.set(algorithm, hex);
  }
  for (const algorithm of FINGERPRINT_ALGORITHMS) {
    if (found.has(algorithm)) return `${algorithm}:${found.get(algorithm)}`;
  }
  return null;
}

/**
 * A normalised fingerprint, or null.
 * @private
 */
function normalizeFingerprint (value) {
  const text = scalarText(value).trim().toLowerCase();
  const m = /^([a-z0-9-]+):([0-9a-f]{64,128})$/.exec(text);
  return m && FINGERPRINT_ALGORITHMS.includes(m[1]) ? `${m[1]}:${m[2]}` : null;
}

/**
 * A remote field as text: strings as they are, finite numbers in decimal, anything else
 * (objects, arrays, booleans, null) as the empty string. Signed bodies are peer input, and
 * `String()` on an object with a hostile `toString` throws.
 * @private
 * @param {*} value
 * @returns {string}
 */
function scalarText (value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * A remote field as a finite number, or `NaN` for any other shape.
 * @private
 * @param {*} value
 * @returns {number}
 */
function scalarNumber (value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?[0-9]{1,16}$/.test(value.trim())) return Number(value);
  return NaN;
}

/**
 * A pubkey as x-only hex (from x-only or compressed hex), or null.
 * @param {*} value
 * @returns {string|null}
 */
function xOnlyHex (value) {
  const v = scalarText(value).trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(v)) return v;
  if (/^0[23][0-9a-f]{64}$/.test(v)) return v.slice(2);
  return null;
}

/**
 * Compressed pubkey hex of a core Key.
 * @private
 */
function keyPubkey (key) {
  const pub = key && (key.pubkey || key.public && key.public.encodeCompressed && key.public.encodeCompressed('hex'));
  const hex = typeof pub === 'string' ? pub.toLowerCase() : (Buffer.isBuffer(pub) ? pub.toString('hex') : '');
  if (!/^0[23][0-9a-f]{64}$/.test(hex)) throw new TypeError('channelSession: key needs a compressed pubkey');
  return hex;
}

/**
 * Read and check one handshake frame: signature, type, author ≡ `actor.pubkey`,
 * binding, and time. Pure.
 * @param {Buffer|Uint8Array} frame
 * @param {Object} expect
 * @param {string} expect.localFingerprint This side's fingerprint.
 * @param {string} expect.remoteFingerprint The peer's fingerprint.
 * @param {number} [expect.now]
 * @param {number} [expect.maxSkewMs]
 * @param {number} [expect.maxFrameBytes] Largest frame read (default `MAX_FRAME_BYTES`).
 * @returns {{ ok: true, type: string, author: string, pubkey: string, body: object }|{ ok: false, error: string }}
 */
function readSessionFrame (frame, expect) {
  const buffer = Buffer.isBuffer(frame) ? frame : Buffer.from(frame || []);
  // Size gate before any hashing: the direct `receive()` path does not pass through Peer's.
  const maxFrameBytes = Number.isFinite(expect.maxFrameBytes) ? expect.maxFrameBytes : MAX_FRAME_BYTES;
  if (buffer.length > maxFrameBytes) return { ok: false, error: 'session frame exceeds the frame limit' };
  const checked = Message.verifyFrameAuthor(buffer);
  if (!checked.ok) return { ok: false, error: checked.reason || 'frame signature invalid' };
  const type = Message.canonicalTypeName(checked.type);
  if (type !== 'P2P_SESSION_OFFER' && type !== 'P2P_SESSION_OPEN') {
    return { ok: false, error: `not a session frame (${type || checked.type})` };
  }
  let body;
  try {
    const parsed = Message.tryParseLegacyBody(Message.fromBuffer(Buffer.from(buffer)));
    if (!parsed.ok) return { ok: false, error: 'unreadable session body' };
    body = parsed.value;
  } catch (_) {
    return { ok: false, error: 'unreadable session body' };
  }
  const actor = body && body.actor;
  const object = body && body.object;
  if (!actor || !object || typeof object !== 'object') return { ok: false, error: 'session body has no actor or object' };
  if (typeof actor !== 'object') return { ok: false, error: 'session body has no actor or object' };
  const pubkey = scalarText(actor.pubkey).toLowerCase();
  if (xOnlyHex(pubkey) !== checked.author) return { ok: false, error: 'session frame is not signed by the key it names' };

  const binding = object.channelBinding;
  if (!binding || typeof binding !== 'object' || binding.kind !== CHANNEL_BINDING_DTLS) return { ok: false, error: 'session frame has no DTLS channel binding' };
  const theirLocal = normalizeFingerprint(binding.local);
  const theirRemote = normalizeFingerprint(binding.remote);
  if (!theirLocal || !theirRemote) return { ok: false, error: 'malformed DTLS channel binding' };
  if (theirLocal !== normalizeFingerprint(expect.remoteFingerprint) || theirRemote !== normalizeFingerprint(expect.localFingerprint)) {
    return { ok: false, error: 'DTLS channel binding does not match this connection (relayed handshake)' };
  }

  const at = scalarNumber(object.at);
  const now = Number.isFinite(expect.now) ? expect.now : Date.now();
  const skew = Number.isFinite(expect.maxSkewMs) ? expect.maxSkewMs : CHANNEL_SESSION_MAX_SKEW_MS;
  if (!Number.isFinite(at) || Math.abs(now - at) > skew) return { ok: false, error: 'session frame is too old or from the future' };

  return { ok: true, type, author: checked.author, pubkey, body };
}

/**
 * One side of a channel-bound session handshake.
 *
 * ```js
 * const session = new ChannelSession({ key, localFingerprint, remoteFingerprint });
 * channel.send(session.start());
 * channel.binaryType = 'arraybuffer';
 * channel.onmessage = (event) => {
 *   // RTCDataChannel hands over a MessageEvent; the frame is its `data`.
 *   const step = session.receive(new Uint8Array(event.data));
 *   for (const frame of step.send) channel.send(frame);
 *   if (step.error) channel.close();
 *   if (step.established) onPeer(session.remotePubkey);
 * };
 * ```
 */
class ChannelSession {
  /**
   * @param {Object} settings
   * @param {Object} settings.key Core `Key` with a private key (signs both frames).
   * @param {string} settings.localFingerprint This side's DTLS fingerprint ({@link sdpFingerprint} of the local SDP).
   * @param {string} settings.remoteFingerprint The peer's DTLS fingerprint (of the remote SDP).
   * @param {string} [settings.id] Actor id to announce (default: the x-only pubkey).
   * @param {Function} [settings.now] Clock (ms).
   * @param {number} [settings.maxSkewMs]
   * @param {number} [settings.maxFrameBytes]
   */
  constructor (settings = {}) {
    if (!settings.key) throw new TypeError('ChannelSession: key required');
    this.key = settings.key;
    this.pubkey = keyPubkey(settings.key);
    this.localFingerprint = normalizeFingerprint(settings.localFingerprint);
    this.remoteFingerprint = normalizeFingerprint(settings.remoteFingerprint);
    if (!this.localFingerprint || !this.remoteFingerprint) throw new TypeError('ChannelSession: both DTLS fingerprints required');
    this.id = settings.id || xOnlyHex(this.pubkey);
    this.now = typeof settings.now === 'function' ? settings.now : () => Date.now();
    this.maxSkewMs = Number.isFinite(settings.maxSkewMs) ? settings.maxSkewMs : CHANNEL_SESSION_MAX_SKEW_MS;
    this.maxFrameBytes = Number.isFinite(settings.maxFrameBytes) ? settings.maxFrameBytes : MAX_FRAME_BYTES;
    this.challenge = crypto.randomBytes(CHANNEL_SESSION_CHALLENGE_BYTES).toString('hex');
    this.remote = null;
    this.remoteOpened = false;
    this.failed = null;
  }

  /** @returns {boolean} Both of the peer's frames checked out. */
  get established () {
    return !this.failed && !!this.remote && this.remoteOpened;
  }

  /** @returns {string|null} The peer's compressed pubkey, once it sent a valid offer. */
  get remotePubkey () {
    return this.remote ? this.remote.pubkey : null;
  }

  /** @returns {string|null} The peer's x-only pubkey: its id on this channel. */
  get remoteId () {
    return this.remote ? xOnlyHex(this.remote.pubkey) : null;
  }

  _binding () {
    return { kind: CHANNEL_BINDING_DTLS, local: this.localFingerprint, remote: this.remoteFingerprint };
  }

  _actor () {
    return { id: this.id, pubkey: this.pubkey };
  }

  /** @returns {Buffer} This side's signed `P2P_SESSION_OFFER`. */
  start () {
    const body = {
      type: 'P2P_SESSION_OFFER',
      actor: this._actor(),
      object: {
        challenge: this.challenge,
        maxFrameBytes: this.maxFrameBytes,
        channelBinding: this._binding(),
        at: this.now()
      }
    };
    return Message.fromLegacyBody('P2P_SESSION_OFFER', body).signWithKey(this.key).toBuffer();
  }

  _fail (error) {
    this.failed = error;
    return { send: [], established: false, error };
  }

  /**
   * Take one frame from the peer.
   * @param {Buffer|Uint8Array} frame
   * @returns {{ send: Buffer[], established: boolean, error: string|null }}
   */
  receive (frame) {
    if (this.failed) return { send: [], established: false, error: this.failed };
    const read = readSessionFrame(frame, {
      localFingerprint: this.localFingerprint,
      remoteFingerprint: this.remoteFingerprint,
      now: this.now(),
      maxSkewMs: this.maxSkewMs,
      maxFrameBytes: this.maxFrameBytes
    });
    if (!read.ok) return this._fail(read.error);
    if (read.author === xOnlyHex(this.pubkey)) return this._fail('session frame from our own key');

    if (read.type === 'P2P_SESSION_OFFER') {
      if (this.remote) return this._fail('second session offer on one channel');
      const challenge = scalarText(read.body.object.challenge);
      if (!/^[0-9a-f]{32,128}$/.test(challenge)) return this._fail('session offer has no usable challenge');
      const remoteFrameBytes = scalarNumber(read.body.object.maxFrameBytes);
      this.remote = {
        // `remotePubkey` is a compressed key: an x-only one (even Y, BIP 340) gets its 02 prefix.
        pubkey: read.pubkey.length === 64 ? `02${read.pubkey}` : read.pubkey,
        id: scalarText(read.body.actor.id) || read.author,
        maxFrameBytes: Number.isSafeInteger(remoteFrameBytes) && remoteFrameBytes > 0 ? remoteFrameBytes : null
      };
      const open = {
        type: 'P2P_SESSION_OPEN',
        actor: this._actor(),
        object: {
          initiator: read.pubkey,
          counterparty: this.pubkey,
          solution: challenge,
          maxFrameBytes: this.maxFrameBytes,
          channelBinding: this._binding(),
          at: this.now()
        }
      };
      const reply = Message.fromLegacyBody('P2P_SESSION_OPEN', open).signWithKey(this.key).toBuffer();
      return { send: [reply], established: this.established, error: null };
    }

    // P2P_SESSION_OPEN: answers our offer.
    if (!this.remote) return this._fail('session open before the peer\'s offer');
    if (read.author !== xOnlyHex(this.remote.pubkey)) return this._fail('session open signed by another key than the offer');
    if (this.remoteOpened) return this._fail('second session open on one channel');
    if (scalarText(read.body.object.solution) !== this.challenge) return this._fail('session open does not answer our challenge');
    if (xOnlyHex(read.body.object.initiator) !== xOnlyHex(this.pubkey)) return this._fail('session open names another initiator');
    this.remoteOpened = true;
    return { send: [], established: this.established, error: null };
  }
}

/**
 * Whether a frame is one of the two handshake types (cheap header check).
 * @param {Buffer|Uint8Array} frame
 * @returns {boolean}
 */
function isSessionFrame (frame) {
  try {
    const buffer = Buffer.isBuffer(frame) ? frame : Buffer.from(frame || []);
    if (buffer.length < 76) return false;
    const type = Message.canonicalTypeName(buffer.readUInt32BE(72));
    return type === 'P2P_SESSION_OFFER' || type === 'P2P_SESSION_OPEN';
  } catch (_) {
    return false;
  }
}

module.exports = {
  CHANNEL_BINDING_DTLS,
  CHANNEL_SESSION_MAX_SKEW_MS,
  ChannelSession,
  isSessionFrame,
  readSessionFrame,
  sdpFingerprint,
  xOnlyHex
};
