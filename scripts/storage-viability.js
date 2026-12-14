'use strict';

/**
 * Theoretical minimum prices for storing and retrieving a file.
 *
 * Bitcoin figures are the consensus ceilings in Bitcoin Core (`script.h`):
 * a script element of 520 bytes, a script of 10,000 bytes, and 201 opcodes,
 * plus the 80-byte OP_RETURN payload relays have treated as standard.
 * Witness bytes are weight/4, so the same fee buys four times as many of
 * them. This report proposes Fabric object limits at that same factor of
 * four, then prices storage and retrieval against those limits and against
 * the chunk and HTLC floors this tree already ships.
 *
 * The chain cost of embedding bytes grows with the file. A Fabric settlement
 * does not: the bytes stay with the seller, and Bitcoin only sees the
 * payment. Retrieval from an embedding is free after that one fee. Retrieval
 * on Fabric is a second settlement.
 *
 *   node scripts/storage-viability.js
 *   node scripts/storage-viability.js --btc-usd=100000 --feerate=5
 */

const https = require('https');
const {
  DOCUMENT_CHUNK_BYTES,
  DOCUMENT_L1_BATCH_BLOBS,
  DOCUMENT_SEALED_PLAINTEXT_BYTES,
  HTLC_MINIMUM_SATS,
  MAX_MESSAGE_SIZE
} = require('../constants');

/** Consensus ceilings. Not policy, and not the tapscript push exception. */
const BITCOIN = Object.freeze({
  maxScriptElement: 520,
  maxScriptSize: 10000,
  maxOpsPerScript: 201,
  opReturnPayload: 80
});

/** Same factor as the witness weight discount. */
const LIMIT_FACTOR = 4;

const PROPOSED = Object.freeze({
  maxElement: BITCOIN.maxScriptElement * LIMIT_FACTOR,
  maxScript: BITCOIN.maxScriptSize * LIMIT_FACTOR,
  maxOps: BITCOIN.maxOpsPerScript * LIMIT_FACTOR,
  opReturnPayload: BITCOIN.opReturnPayload * LIMIT_FACTOR
});

/** Fee rates a buyer might actually meet, in sat/vB. */
const FEE_RATES = [1, 5, 10, 50];

/** One channel's funding transaction plus a cooperative close, in vB. */
const CHANNEL_OPEN_CLOSE_VBYTES = 450;

const FUTURE_MULTIPLES = [1, 2, 4, 10];

const SIZES = [
  ['OP_RETURN payload', BITCOIN.opReturnPayload],
  ['one script element', BITCOIN.maxScriptElement],
  ['4× element', PROPOSED.maxElement],
  ['one script', BITCOIN.maxScriptSize],
  ['Fabric chunk', DOCUMENT_CHUNK_BYTES],
  ['4× script', PROPOSED.maxScript],
  ['1 MiB', 1024 * 1024],
  ['100 MiB', 100 * 1024 * 1024],
  ['1 GiB', 1024 * 1024 * 1024]
];

function arg (name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function getJson (url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { accept: 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(8000, () => {
      req.destroy(new Error('price request timed out'));
    });
    req.on('error', reject);
  });
}

async function btcUsd () {
  const given = arg('btc-usd');
  if (given) {
    const usd = Number(given);
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('--btc-usd must be a positive number');
    return { usd, source: '--btc-usd' };
  }
  const body = await getJson('https://mempool.space/api/v1/prices');
  const usd = Number(body && (body.USD != null ? body.USD : body.usd));
  if (!Number.isFinite(usd) || usd <= 0) throw new Error('mempool.space returned no USD price');
  return { usd, source: 'mempool.space' };
}

function embedVbytes (bytes, witness) {
  const body = Math.max(0, Math.ceil(Number(bytes)));
  return witness ? Math.ceil(body / LIMIT_FACTOR) : body;
}

function embedSats (bytes, feerate, witness) {
  return embedVbytes(bytes, witness) * feerate;
}

function chunksFor (bytes) {
  return Math.max(1, Math.ceil(bytes / DOCUMENT_CHUNK_BYTES));
}

/** One-shot L1: one HTLC covers up to DOCUMENT_L1_BATCH_BLOBS chunks. */
function htlcSettlements (bytes) {
  const chunks = Math.max(1, Math.ceil(bytes / DOCUMENT_SEALED_PLAINTEXT_BYTES));
  return Math.max(1, Math.ceil(chunks / DOCUMENT_L1_BATCH_BLOBS));
}

function htlcSats (bytes) {
  return htlcSettlements(bytes) * HTLC_MINIMUM_SATS;
}

/** Off-chain transfer floor: one sat per chunk, no HTLC minimum. */
function channelTransferSats (bytes) {
  return chunksFor(bytes);
}

function channelLifeSats (feerate) {
  return CHANNEL_OPEN_CLOSE_VBYTES * feerate;
}

function usd (sats, btcUsdPrice) {
  return (sats / 1e8) * btcUsdPrice;
}

function money (sats, btcUsdPrice) {
  const dollars = usd(sats, btcUsdPrice);
  const d = dollars >= 100 ? dollars.toFixed(0) : dollars >= 1 ? dollars.toFixed(2) : dollars.toFixed(4);
  return `${sats.toLocaleString('en-US')} sat  $${d}`;
}

function bytesLabel (n) {
  if (n >= 1024 * 1024 * 1024) return `${n / (1024 * 1024 * 1024)} GiB`;
  if (n >= 1024 * 1024) return `${n / (1024 * 1024)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(n % 1024 === 0 ? 0 : 1)} KiB`;
  return `${n} B`;
}

function pad (s, n) {
  s = String(s);
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function line (cols, widths) {
  return cols.map((c, i) => pad(c, widths[i])).join('  ');
}

function printTable (headers, rows) {
  const widths = headers.map((h, i) => {
    return Math.max(h.length, ...rows.map((r) => String(r[i]).length));
  });
  console.log(line(headers, widths));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(line(row, widths));
}

function breakEvenBytes (feerate) {
  if (!(feerate > 0)) return Infinity;
  // Smallest witness byte count whose embed fee exceeds the HTLC minimum.
  // Compared through embedSats so a feerate that does not divide evenly
  // cannot land on a size that still costs exactly 716 sats.
  if (embedSats(1, feerate, true) > HTLC_MINIMUM_SATS) return 1;
  const max = Number.MAX_SAFE_INTEGER;
  let lo = 1;
  let hi = LIMIT_FACTOR;
  while (embedSats(hi, feerate, true) <= HTLC_MINIMUM_SATS) {
    if (hi >= max) return embedSats(max, feerate, true) > HTLC_MINIMUM_SATS ? max : Infinity;
    lo = hi;
    const next = hi * 2;
    hi = next > max ? max : next;
  }
  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (embedSats(mid, feerate, true) > HTLC_MINIMUM_SATS) hi = mid;
    else lo = mid;
  }
  return hi;
}

async function main () {
  const price = await btcUsd();
  const focusFee = Number(arg('feerate') || 5);
  if (!Number.isFinite(focusFee) || focusFee <= 0) throw new Error('--feerate must be a positive number');
  const now = new Date().toISOString().slice(0, 10);

  console.log('Fabric file storage and retrieval — theoretical minimums');
  console.log(`${now}  BTC/USD ${price.usd.toLocaleString('en-US')} (${price.source})`);
  console.log('');
  console.log('Bitcoin opcode ceilings, and a Fabric object at 4× (the witness discount).');
  printTable(
    ['Limit', 'Bitcoin opcodes', '4× proposal', 'This tree'],
    [
      ['script element', `${BITCOIN.maxScriptElement} B`, `${PROPOSED.maxElement} B`, 'chunk is larger'],
      ['whole script', `${BITCOIN.maxScriptSize} B`, `${PROPOSED.maxScript} B`, `chunk ${DOCUMENT_CHUNK_BYTES} B`],
      ['opcodes', String(BITCOIN.maxOpsPerScript), String(PROPOSED.maxOps), 'not a script'],
      ['OP_RETURN payload', `${BITCOIN.opReturnPayload} B`, `${PROPOSED.opReturnPayload} B`, 'hash only, off chain'],
      ['AMP body', '—', '—', `${MAX_MESSAGE_SIZE} B`],
      ['sealed plaintext', '—', '—', `${DOCUMENT_SEALED_PLAINTEXT_BYTES} B`]
    ]
  );

  console.log('');
  console.log('A 4× script is 40,000 bytes. One Fabric chunk is 32,768. One AMP body is 65,311.');
  console.log('Those three are the same order: one payment, one object, not a script full of pushes.');
  console.log('');
  console.log(`Store once, at ${focusFee} sat/vB. Witness embed counts bytes/4. Script embed counts every byte.`);
  console.log('Fabric HTLC is 716 sats per 128 chunks. A channel transfer is 1 sat per chunk, after the channel exists.');

  const headers = ['File', 'Witness embed', 'Script embed', 'Fabric HTLC', 'Channel xfer'];
  const rows = SIZES.map(([name, bytes]) => {
    const script = bytes > BITCOIN.maxScriptSize ? 'over script cap' : money(embedSats(bytes, focusFee, false), price.usd);
    return [
      `${name} (${bytesLabel(bytes)})`,
      money(embedSats(bytes, focusFee, true), price.usd),
      script,
      money(htlcSats(bytes), price.usd),
      money(channelTransferSats(bytes), price.usd)
    ];
  });
  printTable(headers, rows);

  console.log('');
  console.log('Round trip is store plus one paid retrieval. An embedding is retrieved for free.');
  printTable(
    ['File', 'Embed once (witness)', 'Fabric HTLC round trip', 'Channel round trip'],
    SIZES.filter(([, bytes]) => bytes <= 100 * 1024 * 1024).map(([name, bytes]) => [
      name,
      money(embedSats(bytes, focusFee, true), price.usd),
      money(htlcSats(bytes) * 2, price.usd),
      money(channelTransferSats(bytes) * 2, price.usd)
    ])
  );

  console.log('');
  console.log('Opening one channel and closing it is about 450 vB, paid once, then transfers are 1 sat.');
  printTable(
    ['Fee', 'Open + close', 'One HTLC', 'Witness bytes that cost one HTLC'],
    FEE_RATES.map((fee) => [
      `${fee} sat/vB`,
      money(channelLifeSats(fee), price.usd),
      money(HTLC_MINIMUM_SATS, price.usd),
      bytesLabel(breakEvenBytes(fee))
    ])
  );

  console.log('');
  console.log('The byte where Fabric wins does not move when the dollar price does. The dollar floor does.');
  const dollarRows = [];
  for (const mult of FUTURE_MULTIPLES) {
    const px = price.usd * mult;
    dollarRows.push([
      mult === 1 ? 'now' : `${mult}×`,
      `$${Math.round(px).toLocaleString('en-US')}`,
      money(HTLC_MINIMUM_SATS, px).split('  ')[1],
      money(1, px).split('  ')[1],
      money(embedSats(PROPOSED.maxScript, focusFee, true), px).split('  ')[1]
    ]);
  }
  printTable(
    ['When', 'BTC/USD', '716 sat HTLC', '1 sat transfer', `4× script witness @ ${focusFee} sat/vB`],
    dollarRows
  );

  const htlcDollar = usd(HTLC_MINIMUM_SATS, price.usd);
  const oneSatDollar = usd(1, price.usd);
  const fourScriptWitness = embedSats(PROPOSED.maxScript, focusFee, true);
  const chunkWitness = embedSats(DOCUMENT_CHUNK_BYTES, focusFee, true);

  console.log('');
  console.log('Where Fabric storage makes sense');
  const opReturnSats = embedSats(BITCOIN.opReturnPayload, focusFee, false);
  const opReturnLine = opReturnSats < HTLC_MINIMUM_SATS
    ? `an OP_RETURN is the cheaper public commitment (${opReturnSats} sats against a ${HTLC_MINIMUM_SATS} sat HTLC).`
    : opReturnSats === HTLC_MINIMUM_SATS
      ? `an OP_RETURN and a single HTLC each cost ${opReturnSats} sats.`
      : `an OP_RETURN costs ${opReturnSats} sats, more than a ${HTLC_MINIMUM_SATS} sat HTLC.`;
  console.log(`- At ${BITCOIN.opReturnPayload} bytes, ${opReturnLine}`);
  console.log(`- At or under ${BITCOIN.maxScriptElement} bytes, one opcode element still fits. Witness-embedding it at ${focusFee} sat/vB is ${money(embedSats(BITCOIN.maxScriptElement, focusFee, true), price.usd)}, against one HTLC at ${money(HTLC_MINIMUM_SATS, price.usd)}.`);
  console.log(`- Past about ${bytesLabel(breakEvenBytes(focusFee))} (witness fee exceeds 716 sats at ${focusFee} sat/vB), paying an HTLC to a seller is cheaper than writing the bytes into a witness. The seller keeps the file. The chain keeps the payment.`);
  console.log(`- A 4× script object (${bytesLabel(PROPOSED.maxScript)}) costs ${money(fourScriptWitness, price.usd)} to embed in a witness and ${money(htlcSats(PROPOSED.maxScript), price.usd)} as one Fabric HTLC. One chunk (${bytesLabel(DOCUMENT_CHUNK_BYTES)}) embeds at ${money(chunkWitness, price.usd)} and settles at ${money(htlcSats(DOCUMENT_CHUNK_BYTES), price.usd)}.`);
  console.log('- That is the range Fabric is for: one chunk up through many chunks, where every full node should not have to store the plaintext. A hash on chain is enough.');
  console.log(`- Paying the HTLC twice (store, then retrieve) is still ${money(htlcSats(PROPOSED.maxScript) * 2, price.usd)} for a 4× script object, against ${money(fourScriptWitness, price.usd)} to embed it once. Retrieval from the chain is free only because every node already has the bytes.`);
  console.log(`- A channel is the small-file path. Its open and close are ${money(channelLifeSats(focusFee), price.usd)} at ${focusFee} sat/vB. After that, a chunk is 1 sat (${money(1, price.usd)}). Use it when 716 sats (${money(HTLC_MINIMUM_SATS, price.usd)}) is too much for the file, and the channel will carry more than one of them.`);
  console.log(`- 716 sats is $${htlcDollar.toFixed(2)} today. It reaches $1 when BTC is about $${Math.round(1e8 / HTLC_MINIMUM_SATS).toLocaleString('en-US')}. One sat is $${oneSatDollar.toFixed(4)} today and reaches one cent at $1,000,000 per BTC. Above that, new HTLCs are a poor way to move a small file, and an open channel is the minimum that still makes sense.`);
}

main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
