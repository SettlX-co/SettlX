/**
 * Recover a user's vault from two holder shares.
 *
 * ## Why this is a command and not an endpoint
 *
 * Recovering a vault hands over every deal key that user will ever have. An
 * HTTP route that did it would be one authorisation bug away from doing it to
 * everyone, and it would put the platform's share within reach of whatever can
 * reach the API. A command an operator runs deliberately, on the host, with the
 * private key in that host's environment, is the shape that matches what it
 * does.
 *
 * ## The platform cannot run this alone, by design
 *
 * The platform holds ONE of the three shares. This tool therefore needs a
 * second one, and the only two that exist belong to the user: the recovery
 * code they wrote down at vault creation, or the key held by one of their browsers. Both
 * have to be handed over by the user during the recovery, which means this
 * command cannot be run against someone without their participation.
 *
 * That is a deliberate change. The previous split gave the platform two of the
 * three shares, so this same command was the platform silently reconstructing
 * any user's vault — every deal key they had or would ever have — with nothing
 * but host access.
 *
 * ## It prints nothing secret by default
 *
 * The recovered vault secret is the thing being protected, so it is NOT
 * printed unless `--reveal` is passed. The default output proves recovery
 * worked — the share commitments matched and the secret reconstructed — which
 * is what an operator verifying the mechanism needs, without putting a vault
 * secret into a terminal's scrollback and a shell's history.
 *
 * Usage, with the user's recovery code (passkey and browser both gone):
 *   ACCOUNT_EMAIL=someone@example.com RECOVERY_PEER_HOLDER=user RECOVERY_CODE=XXXX-XXXX-... \
 *     pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts [--reveal]
 *
 * or with the browser's holder keys (passkey lost, browser kept):
 *   ACCOUNT_EMAIL=someone@example.com \
 *   RECOVERY_PEER_HOLDER=device RECOVERY_PEER_PRIVKEY=0x... RECOVERY_PEER_KEM_SEED=0x... \
 *     pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts [--reveal]
 *
 * `VAULT_HOLDER_PLATFORM_PRIVKEY` and `VAULT_HOLDER_PLATFORM_KEM_SEED` come from the secret provider. The rest come
 * from the user, for this run only, in the environment and never in argv. Shares are sealed with ML-KEM-768 around
 * their ECIES wrapping (share-kem.ts), so each holder brings two keys: the device its secp256k1 private key and its
 * 32-byte ML-KEM seed, hex with or without 0x (the browser's `settlx.device-holder.v1` and
 * `settlx.device-holder-kem.v1`); the user both at once, as the recovery code shown at vault creation, from which
 * both derive under separate labels (`userHolderKeysFromCode`). A vault from before the ML-KEM layer needs no seed.
 */

import type { ShareCrypto, VaultHolder } from '@settlx/shared';
import { createHash } from 'crypto';
import { DealRepository } from './deal.repository';
import { blindIndex, keys } from './crypto';
import { db } from './db/client';
import * as schema from './db/schema';
import { eq } from 'drizzle-orm';
import { secretOrUndefined } from './secrets';
import { kemSecretKeyFromSeed, peerHolderKeys, peerHolderOf, proveVault, recoverStoredVault } from './vault-recover-core';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

async function main() {
  const email = req('ACCOUNT_EMAIL').trim().toLowerCase();
  const reveal = process.argv.includes('--reveal');

  // The platform's share, plus one the USER supplies for this run. One share
  // is not a partial recovery, it is no recovery at all, so refusing when
  // either is absent beats reporting a confusing Shamir failure.
  const privPlatform = secretOrUndefined('VAULT_HOLDER_PLATFORM_PRIVKEY');
  if (!privPlatform) throw new Error('VAULT_HOLDER_PLATFORM_PRIVKEY must be set');
  peerHolderOf(process.env); // before the database, so a typo costs nothing

  const bidx = await blindIndex(keys(), email, 'ci');
  const [customer] = await db.select().from(schema.customers)
    .where(eq(schema.customers.emailBidx, bidx)).limit(1);
  if (!customer) throw new Error(`no customer with email ${email}`);

  const repo = new DealRepository();
  const vault = await repo.getVault(customer.userId);
  if (!vault) throw new Error(`${email} has no vault: they have never set a signing passphrase`);

  // The user holder's keys derive from the recovery code AND the user id, so they are made only now.
  const peer = await peerHolderKeys(process.env, customer.userId);
  const platform = {
    holder: 'platform' as VaultHolder,
    privateKeyHex: privPlatform,
    kemSecretKey: await kemSecretKeyFromSeed(
      'VAULT_HOLDER_PLATFORM_KEM_SEED', secretOrUndefined('VAULT_HOLDER_PLATFORM_KEM_SEED'),
    ),
  };

  const core = require('@securex/core') as ShareCrypto;
  let secret: Buffer;
  try {
    secret = await recoverStoredVault(
      core,
      { shares: vault.shares as Record<VaultHolder, string>, commitments: vault.commitments as [string, string, string] },
      platform,
      peer,
    );
  } finally {
    platform.kemSecretKey?.fill(0);
    peer.kemSecretKey?.fill(0);
  }

  // Prove it is this user's vault, not merely a self-consistent pair of shares: the account address recorded at
  // creation and every key the user registered derive from their vault, so derive them from this secret and compare
  // (proveVault says why this replaces opening the user's share with a vault-derived key).
  const proof = await proveVault(
    new Uint8Array(secret), customer.userId, await repo.signingKeysOf(customer.userId), vault.accountAddress,
  );

  console.log(`recovered ${email}'s vault (version ${vault.version}) with the platform and ${peer.holder} shares`);
  console.log(`  both share commitments matched`);
  console.log(`  secret is ${secret.length} bytes`);
  if (proof.verdict === 'verified') {
    const what = [
      proof.recorded === 'match' ? 'the account address recorded with the vault' : null,
      proof.checked ? `${proof.matched} of the ${proof.checked} signing keys this user registered` : null,
    ].filter(Boolean).join(' and ');
    console.log(`  VERIFIED: ${what} derive from it,`);
    console.log('            so this is their vault and not merely a');
    console.log('            self-consistent pair of shares');
  } else if (proof.verdict === 'mismatch') {
    console.log(proof.recorded === 'mismatch'
      ? '  WARNING: the account address recorded with the vault does NOT derive from it.'
      : `  WARNING: none of the ${proof.checked} signing keys this user registered derives from it.`);
    console.log("           The shares recombined, but into something that is not");
    console.log('           this vault. Do not use this secret.');
  } else {
    console.log('  UNPROVEN: this vault predates its recorded account address and the');
    console.log('            user has registered no signing key, so there is nothing to');
    console.log('            check the secret against beyond the share commitments.');
  }
  // A fingerprint, not the secret: enough to confirm two runs recovered the
  // same vault, useless to anyone who sees the terminal afterwards.
  console.log(`  sha256 fingerprint ${createHash('sha256').update(secret).digest('hex').slice(0, 16)}…`);

  if (proof.verdict === 'mismatch') {
    // Not this user's vault: nothing to reveal, and a failing exit so a script around this stops here.
    secret.fill(0);
    process.exit(1);
  }

  if (reveal) {
    console.log('');
    console.log('!! the vault secret follows. Everything this user has ever signed');
    console.log('!! derives from it. Do not paste it anywhere.');
    console.log(`   ${secret.toString('hex')}`);
  } else {
    console.log('');
    console.log('Pass --reveal to print the secret itself.');
  }

  secret.fill(0);
  process.exit(0);
}

main().catch((e) => {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
});
