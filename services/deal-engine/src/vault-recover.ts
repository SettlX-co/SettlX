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
 * second one, and the only two that exist belong to the user: the key they
 * exported at vault creation, or the key held by one of their browsers. Both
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
 * Usage:
 *   ACCOUNT_EMAIL=someone@example.com \
 *   RECOVERY_PEER_HOLDER=user RECOVERY_PEER_PRIVKEY=0x... \
 *     pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts [--reveal]
 *
 * `VAULT_HOLDER_PLATFORM_PRIVKEY` comes from the host environment.
 * `RECOVERY_PEER_*` come from the user, for this run only.
 */

import { recoverVault, type ShareCrypto, type VaultHolder } from '@settlx/shared';
import { createHash } from 'crypto';
import { DealRepository } from './deal.repository';
import { blindIndex, keys } from './crypto';
import { db } from './db/client';
import * as schema from './db/schema';
import { eq } from 'drizzle-orm';
import { secretOrUndefined } from './secrets';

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
  const peerHolder = req('RECOVERY_PEER_HOLDER').trim() as VaultHolder;
  if (peerHolder !== 'user' && peerHolder !== 'device') {
    throw new Error(
      `RECOVERY_PEER_HOLDER must be "user" or "device", got ${JSON.stringify(peerHolder)}. ` +
        'The platform holds one share and cannot be both holders.',
    );
  }
  const privPeer = req('RECOVERY_PEER_PRIVKEY');

  const bidx = await blindIndex(keys(), email, 'ci');
  const [customer] = await db.select().from(schema.customers)
    .where(eq(schema.customers.emailBidx, bidx)).limit(1);
  if (!customer) throw new Error(`no customer with email ${email}`);

  const repo = new DealRepository();
  const vault = await repo.getVault(customer.userId);
  if (!vault) throw new Error(`${email} has no vault: they have never set a signing passphrase`);

  const core = require('@securex/core') as ShareCrypto;

  const secret = await recoverVault(
    core,
    {
      shares: vault.shares as Record<VaultHolder, string>,
      commitments: vault.commitments as [string, string, string],
    },
    [
      { holder: 'platform', privateKeyHex: privPlatform },
      { holder: peerHolder, privateKeyHex: privPeer },
    ],
  );

  // PROVE IT IS THE RIGHT VAULT, not merely a self-consistent one.
  //
  // Matching commitments show the two shares belong together. They do not, on
  // their own, show that the reconstructed secret is the one this user's keys
  // come from -- and "we recovered something" is a bad thing to report about
  // a vault.
  //
  // The user's own recovery share is ECIES-wrapped to the public key of their
  // ACCOUNT-level deal key, which derives from the vault secret. So: derive
  // that key from the recovered secret, and use it to open the user's share.
  // Only the real vault yields a private key that can, because ECIES will not
  // decrypt to any other.
  const { dealKeyFromVault, accountSalt, toHex } = await import('@settlx/shared');
  const { ethers } = await import('ethers');
  const accountKey = await dealKeyFromVault(new Uint8Array(secret), accountSalt(customer.userId));
  const selfWallet = new ethers.Wallet(toHex(accountKey));
  accountKey.fill(0);

  const userShare = (vault.shares as Record<string, string>).user;
  let provenByUserShare = false;
  try {
    core.unwrapShare(selfWallet.privateKey, Buffer.from(userShare, 'base64'));
    provenByUserShare = true;
  } catch {
    provenByUserShare = false;
  }

  console.log(`recovered ${email}'s vault (version ${vault.version})`);
  console.log(`  both share commitments matched`);
  console.log(`  secret is ${secret.length} bytes`);
  if (provenByUserShare) {
    console.log("  VERIFIED: the account key derived from it opens this user's own");
    console.log('            share, so this is their vault and not merely a');
    console.log('            self-consistent pair of shares');
  } else {
    console.log('  WARNING: the account key derived from it does NOT open this');
    console.log("           user's share. The shares recombined, but into something");
    console.log('           that is not this vault. Do not use this secret.');
  }
  // A fingerprint, not the secret: enough to confirm two runs recovered the
  // same vault, useless to anyone who sees the terminal afterwards.
  console.log(`  sha256 fingerprint ${createHash('sha256').update(secret).digest('hex').slice(0, 16)}…`);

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
