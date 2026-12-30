'use strict';

// Dependencies
const merge = require('lodash.merge');

// Fabric Types
const Label = require('./label');
const Key = require('./key');
const Actor = require('./actor');

class Codec {
  /**
   * @param {Object} [settings]
   * @param {Key|Object} settings.key The {@link Key} (or Key settings) that
   *   encrypts values. Required unless `ephemeral: true`: a random key would
   *   make stored values unreadable after a restart.
   * @param {boolean} [settings.ephemeral=false] Allow a random, in-memory key.
   */
  constructor (settings = {}) {
    const { key: keyInput, ...rest } = settings || {};
    this.settings = merge({
      type: 'FabricCodec',
      version: 0,
      ephemeral: false,
      buffer: true
    }, this.settings, rest);

    if (keyInput instanceof Key) {
      this.key = keyInput;
    } else if (Codec.hasKeyMaterial(keyInput)) {
      this.key = new Key(keyInput);
    } else if (this.settings.ephemeral === true) {
      this.key = new Key();
    } else {
      throw new Error('[FABRIC:CODEC] A key (or seed / xprv / private key) is required; pass ephemeral: true for a throwaway in-memory key.');
    }
    if (!this.key.private) {
      throw new Error('[FABRIC:CODEC] The codec key has no private key.');
    }
    this._state = {
      actors: {},
      labels: {}
    };

    return this;
  }

  /**
   * True when `settings` name a private key to build a {@link Key} from.
   * @param {*} settings
   * @returns {boolean}
   */
  static hasKeyMaterial (settings) {
    if (!settings || typeof settings !== 'object') return false;
    return ['seed', 'mnemonic', 'xprv', 'private', 'wif'].some((name) => settings[name] != null && settings[name] !== '');
  }

  get type () {
    return this.settings.type;
  }

  get buffer () {
    return this.settings.buffer;
  }

  _registerActor (actor) {
    this._state.actors[actor.id] = actor;
    return this._state.actors[actor.id];
  }

  _registerLabel (label) {
    this._state.labels[label._id] = label;
    return this._state.labels[label._id];
  }

  encode (data) {
    if (typeof data !== 'string') data = JSON.stringify(data);
    const actor = new Actor(data);
    const label = new Label(`${this.key.pubkey}/${actor.id}`);
    const blob = this.key.encrypt(data);
    if (blob == null) {
      throw new Error('[FABRIC:CODEC] Encryption failed — private key unavailable or cipher error');
    }
    this._registerActor(actor);
    this._registerLabel(label);
    return blob;
  }

  decode (blob) {
    const actor = new Actor(blob);
    const label = new Label(`${this.key.pubkey}/${actor.id}`);
    const data = this.key.decrypt(blob);
    this._registerActor(actor);
    this._registerLabel(label);
    return data;
  }
}

module.exports = Codec;
