'use strict';

/**
 * Issue a Passport challenge, sign an assertion, and verify it.
 * Run: node examples/passport.js
 *
 * No HTTP server. Doc: docs/PASSPORT.md
 */

const { generateMnemonic, importSeed, deriveAccount } = require('../types/key').Accounts;
const { createChallenge, signAssertion, verifyAssertion } = require('../types/passport');

const ORIGIN = 'https://example.com';

function fail (message) {
  console.error('[EXAMPLES:PASSPORT]', message);
  process.exitCode = 1;
  throw new Error(message);
}

function main () {
  const account = deriveAccount(importSeed(generateMnemonic()), { account: 0, network: 'regtest' });
  const challenge = createChallenge({ origin: ORIGIN, network: 'regtest' });
  const assertion = signAssertion({
    challenge: challenge.uri,
    origin: ORIGIN,
    signer: 'passport',
    network: 'regtest'
  }, account.identity.key);
  const verified = verifyAssertion(assertion.uri, {
    origin: ORIGIN,
    nonce: challenge.nonce,
    challengeHash: challenge.hash,
    network: challenge.network,
    allow: challenge.request,
    challengeExpiresAt: challenge.expiresAt
  });

  if (!verified.ok) fail(verified.error);
  if (verified.identity.pubkey !== account.identity.pubkey) fail('verified pubkey is not the signer');
  if (verified.signer !== 'passport') fail('signer label changed');

  console.log('[EXAMPLES:PASSPORT]', 'origin', ORIGIN);
  console.log('[EXAMPLES:PASSPORT]', 'identity', verified.identity.id);
  console.log('[EXAMPLES:PASSPORT]', 'verified', true);
}

main();
