'use strict';

const assert = require('assert');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const Channel = require('../types/channel');
const Key = require('../types/key');
const { signerFromPriv32 } = require('../types/htlc');
const {
  prepareSealedSale,
  advertiseSealedDocument,
  buildKeyRevealMessage,
  openSealedDelivery,
  requestMatchesPaymentHash,
  requestUnlocksContentKey,
  paymentHashHexFromKey,
  isSealedDocument,
  contentKeyStorePath,
  readContentKey,
  writeContentKey,
  sealPlaintext,
  openCiphertext,
  sealKeyForBuyer,
  openKeyForBuyer,
  privateChunkPayment,
  convergentKey,
  convergentIv,
  isConvergentKey,
  CONVERGENT_SCHEME
} = require('../types/document');

describe('functions/documentSealedExchange', function () {
  it('convergent sealing is deterministic per content and scope', function () {
    const plain = Buffer.from('the same chunk', 'utf8');
    const a = sealPlaintext(plain, { convergent: true });
    const b = sealPlaintext(plain, { convergent: true });
    assert.strictEqual(a.encryption.scheme, CONVERGENT_SCHEME);
    assert.ok(a.key.equals(b.key));
    assert.ok(a.ciphertext.equals(b.ciphertext));
    assert.ok(a.key.equals(convergentKey(plain)));
    assert.ok(a.iv.equals(convergentIv(a.key)));
    assert.ok(openCiphertext(a.ciphertext, a.key, a.iv).equals(plain));
    assert.ok(isConvergentKey(plain, a.key, { iv: a.iv }));
    assert.ok(!isConvergentKey(Buffer.from('another chunk'), a.key));

    const scoped = sealPlaintext(plain, { convergent: true, secret: 'community' });
    assert.ok(!scoped.key.equals(a.key));
    assert.ok(isConvergentKey(plain, scoped.key, { secret: 'community' }));
    assert.ok(!isConvergentKey(plain, scoped.key));
    assert.ok(!isConvergentKey(plain, scoped.key, { secret: 'other' }));

    const random = sealPlaintext(plain);
    assert.ok(!random.key.equals(sealPlaintext(plain).key));
    assert.ok(isSealedDocument({ encryption: a.encryption }));
  });

  it('prepareSealedSale + openSealedDelivery round-trip', function () {
    const plain = Buffer.from('atomic secret payload', 'utf8');
    const sale = prepareSealedSale(plain);
    assert.strictEqual(sale.paymentHashHex, paymentHashHexFromKey(sale.key));
    const opened = openSealedDelivery({
      keyHex: sale.keyHex,
      paymentHashHex: sale.paymentHashHex,
      iv: sale.encryption.iv,
      plaintextSha256: sale.plaintextSha256
    }, sale.ciphertext);
    assert.strictEqual(opened.ok, true);
    assert.ok(opened.plaintext.equals(plain));
  });

  it('rejects wrong key / withhold leaves ciphertext useless', function () {
    const sale = prepareSealedSale(Buffer.from('x'));
    const bad = openSealedDelivery({
      keyHex: '11'.repeat(32),
      paymentHashHex: sale.paymentHashHex,
      iv: sale.encryption.iv
    }, sale.ciphertext);
    assert.strictEqual(bad.ok, false);
  });

  it('requestUnlocksContentKey requires settlementVerified (hash echo is not enough)', function () {
    const sale = prepareSealedSale(Buffer.from('y'));
    assert.ok(requestMatchesPaymentHash({ contentHashHex: sale.paymentHashHex }, sale.paymentHashHex));
    assert.ok(!requestUnlocksContentKey({}, sale.paymentHashHex));
    assert.ok(!requestUnlocksContentKey({ contentHashHex: 'aa'.repeat(32) }, sale.paymentHashHex));
    // Public inventory hash alone must never unlock K.
    assert.ok(!requestUnlocksContentKey({ contentHashHex: sale.paymentHashHex }, sale.paymentHashHex));
    assert.ok(!requestUnlocksContentKey(
      { contentHashHex: sale.paymentHashHex },
      sale.paymentHashHex,
      { settlementVerified: false }
    ));
    assert.ok(requestUnlocksContentKey(
      { contentHashHex: sale.paymentHashHex },
      sale.paymentHashHex,
      { settlementVerified: true }
    ));
  });

  it('advertiseSealedDocument uses SHA256(K) as contentHash on item and every blob', function () {
    const sale = prepareSealedSale(Buffer.alloc(4000, 2));
    const adv = advertiseSealedDocument(sale, { documentId: 'd', rateSats: 50, chunkBytes: 1000 });
    assert.strictEqual(adv.sealed, true);
    assert.strictEqual(adv.contentHash, sale.paymentHashHex);
    assert.strictEqual(adv.contentHashHex, sale.paymentHashHex);
    assert.ok(adv.itemBlobs.length > 1);
    for (const b of adv.itemBlobs) {
      assert.strictEqual(b.contentHash, sale.paymentHashHex);
      assert.strictEqual(b.contentHashHex, sale.paymentHashHex);
    }
    const reveal = buildKeyRevealMessage({
      documentId: 'd',
      keyHex: sale.keyHex,
      paymentHashHex: sale.paymentHashHex,
      iv: sale.encryption.iv
    });
    assert.strictEqual(reveal.type, 'DocumentContentKeyReveal');
    assert.strictEqual(reveal.object.keyHex, sale.keyHex);
  });

  it('isWellFormedKeyReveal requires SHA256(key) === paymentHashHex', function () {
    const { isWellFormedKeyReveal, paymentHashHexFromKey } = require('../types/document');
    const keyHex = 'ab'.repeat(32);
    const paymentHashHex = paymentHashHexFromKey(keyHex);
    assert.strictEqual(isWellFormedKeyReveal({
      documentId: 'd',
      keyHex,
      paymentHashHex
    }), true);
    assert.strictEqual(isWellFormedKeyReveal({
      documentId: 'd',
      keyHex,
      paymentHashHex: '00'.repeat(32)
    }), false);
    assert.strictEqual(isWellFormedKeyReveal({
      documentId: 'd',
      keyHex: 'zz',
      paymentHashHex
    }), false);
    assert.strictEqual(isWellFormedKeyReveal(null), false);
  });

  it('openWithClaimPreimage opens using HTLC claim preimage', function () {
    const {
      openWithClaimPreimage
    } = require('../types/document');
    const plain = Buffer.from('claim-open', 'utf8');
    const sale = prepareSealedSale(plain);
    const opened = openWithClaimPreimage({
      ciphertext: sale.ciphertext,
      preimageHex: sale.keyHex,
      paymentHashHex: sale.paymentHashHex,
      iv: sale.encryption.iv,
      plaintextSha256: sale.plaintextSha256
    });
    assert.strictEqual(opened.ok, true);
    assert.ok(opened.plaintext.equals(plain));
    const bad = openWithClaimPreimage({
      ciphertext: sale.ciphertext,
      preimageHex: '22'.repeat(32),
      paymentHashHex: sale.paymentHashHex,
      iv: sale.encryption.iv
    });
    assert.strictEqual(bad.ok, false);
  });

  it('content-key store helpers round-trip JSON / hex / missing fs', async function () {
    const sale = prepareSealedSale(Buffer.from('k'));
    assert.ok(isSealedDocument({ encryption: sale.encryption }));
    assert.ok(!isSealedDocument(null));
    assert.ok(!isSealedDocument({}));
    assert.strictEqual(contentKeyStorePath('doc1'), 'documents/doc1.content-key');
    assert.strictEqual(readContentKey(null, 'doc1'), null);

    const mem = new Map();
    const fs = {
      readFile (p) { return mem.has(p) ? mem.get(p) : null; },
      async publish (p, data) {
        mem.set(p, typeof data === 'string' ? data : JSON.stringify(data));
      }
    };
    await writeContentKey(fs, 'doc1', sale.key);
    const fromJson = readContentKey(fs, 'doc1');
    assert.ok(fromJson.equals(sale.key));

    mem.set(contentKeyStorePath('doc-hex'), sale.keyHex);
    assert.ok(readContentKey(fs, 'doc-hex').equals(sale.key));

    mem.set(contentKeyStorePath('doc-buf'), Buffer.from(sale.keyHex, 'utf8'));
    assert.ok(readContentKey(fs, 'doc-buf').equals(sale.key));

    mem.set(contentKeyStorePath('doc-bad'), '{"keyHex":"zz"}');
    assert.strictEqual(readContentKey(fs, 'doc-bad'), null);
  });
});

function channelParty () {
  const key = new Key();
  const priv = Buffer.isBuffer(key.private) ? key.private : Buffer.from(key.private);
  const pub = Buffer.from(signerFromPriv32(priv).publicKey).toString('hex');
  const address = bitcoin.payments.p2wpkh({
    pubkey: Buffer.from(pub, 'hex'),
    network: bitcoin.networks.regtest
  }).address;
  return { priv, pub, address };
}

/** Open regtest channel. The funder (A) can transfer. */
function openChannel () {
  const a = channelParty();
  const b = channelParty();
  const capacity = 100000;
  const fee = 500;
  const toSelfDelay = 6;
  const fundingA = Channel.buildFunding({
    network: 'regtest',
    localPubkey: a.pub,
    remotePubkey: b.pub,
    expireAfter: 5000,
    capacitySats: capacity,
    toSelfDelay
  });
  const fundingB = Channel.buildFunding({
    network: 'regtest',
    localPubkey: b.pub,
    remotePubkey: a.pub,
    expireAfter: 5000,
    capacitySats: capacity,
    funder: 'remote',
    toSelfDelay
  });
  const tx = new bitcoin.Transaction();
  tx.addInput(crypto.randomBytes(32), 0);
  tx.addOutput(bitcoin.address.toOutputScript(fundingA.address, bitcoin.networks.regtest), BigInt(capacity));
  const fundedTxHex = tx.toHex();
  const anchors = 2 * Channel.DEFAULTS.anchorSats;
  const open = capacity - fee - anchors;
  const base = { tipHeight: () => 100, fundingConfirmed: true, feeSats: fee, fundedTxHex };
  const A = new Channel.Session(Object.assign({
    funding: fundingA,
    localPrivateKey: a.priv,
    localSats: open,
    remoteSats: 0,
    localAddress: a.address,
    remoteAddress: b.address
  }, base));
  const B = new Channel.Session(Object.assign({
    funding: fundingB,
    localPrivateKey: b.priv,
    localSats: 0,
    remoteSats: open,
    localAddress: b.address,
    remoteAddress: a.address,
    policy: { minToSelfDelay: 1 }
  }, base));
  Channel.exchange(A, B, A.open());
  assert.strictEqual(A.status, 'open');
  assert.strictEqual(B.status, 'open');
  return { A, B };
}

describe('private chunk payment', function () {
  const documentId = 'doc-private-chunk-9f3a';
  const plain = Buffer.from('chunk the buyer already holds', 'utf8');

  function sale () {
    const sealed = sealPlaintext(plain);
    return {
      plain,
      keyHex: sealed.key.toString('hex'),
      ciphertext: sealed.ciphertext,
      iv: sealed.encryption.iv,
      blobHashHex: sealed.contentSha256,
      merkleRootHex: crypto.randomBytes(32).toString('hex')
    };
  }

  it('the buyer recovers K and a third key cannot', function () {
    const seller = new Key();
    const buyer = new Key();
    const other = new Key();
    const chunk = sale();
    const pay = privateChunkPayment({
      amountSats: 40,
      keyHex: chunk.keyHex,
      documentId,
      merkleRootHex: chunk.merkleRootHex,
      blobIndex: 2,
      buyerPubkey: buyer.pubkey,
      sellerPrivateKey: seller.private
    });
    assert.strictEqual(pay.transfer.amountSats, 40);
    assert.strictEqual(pay.sealed.ref, pay.transfer.ref);
    assert.ok(!Object.prototype.hasOwnProperty.call(pay.sealed, 'documentId'));
    assert.ok(!Object.prototype.hasOwnProperty.call(pay.transfer, 'documentId'));
    const opened = openKeyForBuyer({
      sealed: pay.sealed,
      buyerPrivateKey: buyer.private,
      ciphertext: chunk.ciphertext,
      iv: chunk.iv,
      blobHashHex: chunk.blobHashHex
    });
    assert.strictEqual(opened.ok, true, opened.error);
    assert.strictEqual(opened.keyHex, chunk.keyHex);
    assert.strictEqual(opened.documentId, documentId);
    assert.strictEqual(opened.blobIndex, 2);
    assert.ok(opened.plaintext.equals(plain));
    const refused = openKeyForBuyer({
      sealed: pay.sealed,
      buyerPrivateKey: other.private,
      ciphertext: chunk.ciphertext,
      iv: chunk.iv,
      blobHashHex: chunk.blobHashHex
    });
    assert.strictEqual(refused.ok, false);
  });

  it('rebinding the package to a different ref fails authentication', function () {
    const seller = new Key();
    const buyer = new Key();
    const chunk = sale();
    const pay = privateChunkPayment({
      amountSats: 40,
      keyHex: chunk.keyHex,
      documentId,
      merkleRootHex: chunk.merkleRootHex,
      blobIndex: 0,
      buyerPubkey: buyer.pubkey,
      sellerPrivateKey: seller.private
    });
    const rebound = openKeyForBuyer({
      sealed: pay.sealed,
      ref: pay.transfer.ref + 'ff',
      buyerPrivateKey: buyer.private,
      ciphertext: chunk.ciphertext,
      iv: chunk.iv,
      blobHashHex: chunk.blobHashHex
    });
    assert.strictEqual(rebound.ok, false);
    const swapped = sealKeyForBuyer({
      keyHex: chunk.keyHex,
      documentId,
      merkleRootHex: chunk.merkleRootHex,
      blobIndex: 0,
      buyerPubkey: buyer.pubkey,
      sellerPrivateKey: seller.private,
      ref: 'not-the-transfer-ref'
    });
    const wrong = openKeyForBuyer({
      sealed: swapped,
      ref: pay.transfer.ref,
      buyerPrivateKey: buyer.private,
      ciphertext: chunk.ciphertext,
      iv: chunk.iv
    });
    assert.strictEqual(wrong.ok, false);
  });

  it('a channel transfer body carries the ref and the amount, not K or the document id', function () {
    const seller = new Key();
    const buyer = new Key();
    const chunk = sale();
    const pay = privateChunkPayment({
      amountSats: 40,
      keyHex: chunk.keyHex,
      documentId,
      merkleRootHex: chunk.merkleRootHex,
      blobIndex: 1,
      buyerPubkey: buyer.pubkey,
      sellerPrivateKey: seller.private
    });
    const { A } = openChannel();
    const body = A.transfer(pay.transfer);
    const encoded = JSON.stringify(body);
    assert.strictEqual(body.transfer.ref, pay.transfer.ref);
    assert.strictEqual(body.transfer.amountSats, 40);
    assert.ok(encoded.includes(pay.transfer.ref));
    assert.ok(!encoded.includes(chunk.keyHex));
    assert.ok(!encoded.includes(documentId));
    assert.ok(!encoded.includes(chunk.merkleRootHex));
  });
});
