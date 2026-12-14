import {
  decodeKemPublicKey, encodeKemPublicKey, ML_KEM_768_CIPHERTEXT_BYTES, SHARE_KEM_PREFIX,
} from '@settlx/shared';

/**
 * The server's two checks for the ML-KEM layer on vault recovery shares (`@settlx/shared` share-kem.ts).
 *
 * The server never opens a share. It publishes the platform's ML-KEM-768 public key, from
 * `VAULT_HOLDER_PLATFORM_KEM_PUBKEY` (base64, `pnpm vault:holder:kem-pubkey` derives it from the seed in the key
 * manager), and refuses to store a share that lacks the layer.
 */

let cached: { env: string; result: { ok: true; key: string } | { ok: false; error: string } } | undefined;

/** The platform's ML-KEM-768 public key as served to clients, or why there is none. Checked once per value. */
export function platformKemPublicKey(): { ok: true; key: string } | { ok: false; error: string } {
  const env = (process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY ?? '').trim();
  if (cached?.env === env) return cached.result;
  let result: { ok: true; key: string } | { ok: false; error: string };
  if (!env) {
    result = {
      ok: false,
      error: "the platform's post-quantum recovery key is not configured on this deployment " +
        '(VAULT_HOLDER_PLATFORM_KEM_PUBKEY). Refusing to let a client create a vault whose shares a quantum ' +
        'computer could open.',
    };
  } else {
    try {
      result = { ok: true, key: encodeKemPublicKey(decodeKemPublicKey(env)) };
    } catch (e) {
      result = { ok: false, error: `VAULT_HOLDER_PLATFORM_KEM_PUBKEY is not a valid ML-KEM-768 public key: ${(e as Error).message}` };
    }
  }
  cached = { env, result };
  return result;
}

/**
 * Whether a stored share carries the ML-KEM layer in a plausible shape: the prefix, then base64 of at least the
 * ML-KEM ciphertext, the IV, the GCM tag and one byte. The server cannot check more without the holder's key.
 */
export function wellFormedSealedShare(share: unknown): boolean {
  if (typeof share !== 'string' || !share.startsWith(SHARE_KEM_PREFIX)) return false;
  const body = share.slice(SHARE_KEM_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) return false;
  return Buffer.from(body, 'base64').length >= ML_KEM_768_CIPHERTEXT_BYTES + 12 + 16 + 1;
}
