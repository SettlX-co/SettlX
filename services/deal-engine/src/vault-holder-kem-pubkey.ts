/**
 * vault:holder:kem-pubkey: the platform's ML-KEM-768 recovery holder public key, for services/deal-engine/.env.
 *
 *   corepack pnpm --filter @settlx/deal-engine vault:holder:kem-pubkey
 *
 * Reads VAULT_HOLDER_PLATFORM_KEM_SEED through the secret provider (OpenBao on the devnet; made there by
 * `ops/openbao/remote new-seed HOST SHARE SHARE VAULT_HOLDER_PLATFORM_KEM_SEED`, never typed or printed) and prints
 * only `VAULT_HOLDER_PLATFORM_KEM_PUBKEY=<base64>`, the line the engine serves from /v1/vault/holders. The public key is
 * not secret. Every vault's platform share is sealed to it, so the seed must not be replaced while any vault exists:
 * that strands the platform share of every vault, as replacing VAULT_HOLDER_PLATFORM_PRIVKEY would.
 */
import 'dotenv/config';
import { encodeKemPublicKey, mlKem768FromSeed } from '@settlx/shared';
import { secretOrUndefined } from './secrets';
import { parseSeed32 } from './vault-kem';

async function main() {
  const hex = secretOrUndefined('VAULT_HOLDER_PLATFORM_KEM_SEED');
  if (!hex) throw new Error('VAULT_HOLDER_PLATFORM_KEM_SEED is not set in the secret provider');
  const seed = parseSeed32('VAULT_HOLDER_PLATFORM_KEM_SEED', hex);
  const { publicKey, secretKey } = await mlKem768FromSeed(seed);
  seed.fill(0);
  secretKey.fill(0);
  console.log(`VAULT_HOLDER_PLATFORM_KEM_PUBKEY=${encodeKemPublicKey(publicKey)}`);
}

main().catch((e) => {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
});
