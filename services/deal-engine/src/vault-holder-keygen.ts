/**
 * Generate the platform's vault-share keypair.
 *
 * ## What this key is, and what it is not
 *
 * It is a secp256k1 keypair used with ECIES to wrap ONE of the three Shamir
 * shares of a user's vault secret. It never signs a transaction and is not a
 * Stellar account — which is why `keys-inventory` lists its public half but
 * does not try to derive it with `Keypair.fromSecret`.
 *
 * The platform holds one share of three and cannot reconstruct a vault alone.
 * The other two are the user's exported share and their browser's device
 * share, and neither has ever been on this host.
 *
 * ## Generate once, then never again
 *
 * Every vault already created has a share wrapped to the CURRENT public key.
 * Replacing the key does not re-wrap them: it strands the platform's share of
 * every existing vault, silently, and the loss only surfaces when a user needs
 * recovery and discovers the platform's share cannot be opened. If
 * VAULT_HOLDER_PLATFORM_PUBKEY is already set, this refuses.
 *
 * Usage:
 *   pnpm --filter @settlx/deal-engine exec tsx src/vault-holder-keygen.ts
 */

import 'dotenv/config';
import { ethers } from 'ethers';

function main() {
  const existing = process.env.VAULT_HOLDER_PLATFORM_PUBKEY;
  if (existing && !process.argv.includes('--force')) {
    console.error(
      `\nVAULT_HOLDER_PLATFORM_PUBKEY is already set:\n\n  ${existing}\n\n` +
        'Every vault already created has a share wrapped to that key. A new one\n' +
        'does not re-wrap them — it strands the platform share of every existing\n' +
        'vault, and nobody finds out until a user needs recovery.\n\n' +
        'If this deployment genuinely has no vaults yet, check with:\n\n' +
        '  psql "$DATABASE_URL" -c "select count(*) from user_vaults;"\n\n' +
        'and pass --force once you have seen a zero.\n',
    );
    process.exit(1);
  }

  const w = ethers.Wallet.createRandom();
  console.log('\nPlatform vault-share keypair (secp256k1, for ECIES — NOT a Stellar account)\n');
  console.log('Add to services/deal-engine/.env:\n');
  console.log(`VAULT_HOLDER_PLATFORM_PUBKEY=${w.signingKey.compressedPublicKey}`);
  console.log(`VAULT_HOLDER_PLATFORM_PRIVKEY=${w.privateKey}`);
  console.log(
    '\nThe private half is read only by vault-recover, and only together with a\n' +
      'share the user supplies at that moment. Keep it with the other secrets;\n' +
      'losing it costs every user the platform half of their recovery.\n',
  );
}

main();
