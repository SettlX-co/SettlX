import {
  accountSalt, assertRegisteredKey, dealKeyFromVault, dealSalt, ed25519PublicKeyFromSeed, isKemSealed, mlKem768FromSeed,
  openShare, recoverVault, stellarSeedFromVault, toHex, userHolderKeysFromCode,
  type ShareCrypto, type VaultHolder, type VaultRecord,
} from '@settlx/shared';
import { ethers } from 'ethers';
import { parseSeed32 } from './vault-kem';

/**
 * The logic of `vault-recover.ts`, apart from its database and its console, so it can be tested with the real share
 * machinery: which keys each holder brings, opening the two shares, and proving the vault is this user's.
 */

/** One holder's keys for a recovery run: its secp256k1 private key and, for a sealed share, its ML-KEM secret key. */
export interface HolderKeys {
  readonly holder: VaultHolder;
  readonly privateKeyHex: string;
  readonly kemSecretKey?: Uint8Array;
}

/** A holder's 32-byte ML-KEM seed (hex, 0x optional) as its secret key, or undefined when none was given. */
export async function kemSecretKeyFromSeed(name: string, hex: string | undefined): Promise<Uint8Array | undefined> {
  if (!hex) return undefined;
  const seed = parseSeed32(name, hex);
  try {
    return (await mlKem768FromSeed(seed)).secretKey;
  } finally {
    seed.fill(0);
  }
}

/** `RECOVERY_PEER_HOLDER`: the holder other than the platform whose share this run uses. */
export function peerHolderOf(env: NodeJS.ProcessEnv): 'user' | 'device' {
  const holder = (env.RECOVERY_PEER_HOLDER ?? '').trim();
  if (holder !== 'user' && holder !== 'device') {
    throw new Error(
      `RECOVERY_PEER_HOLDER must be "user" or "device", got ${JSON.stringify(env.RECOVERY_PEER_HOLDER ?? '')}. ` +
        'The platform holds one share and cannot be both holders.',
    );
  }
  return holder;
}

/**
 * The second holder's keys, from what the user brought for this run.
 *
 * `user`: `RECOVERY_CODE`, the code the user wrote down at vault creation; both keys derive from it and the user id.
 * `device`: `RECOVERY_PEER_PRIVKEY` and `RECOVERY_PEER_KEM_SEED`, the browser's two stored holder keys.
 * The two shapes are not mixed: a raw key given for the user, or a code for the device, is refused rather than
 * silently ignored, since an operator who passes one believes it is being used.
 */
export async function peerHolderKeys(env: NodeJS.ProcessEnv, userId: string): Promise<HolderKeys> {
  const holder = peerHolderOf(env);
  if (holder === 'user') {
    if (env.RECOVERY_PEER_PRIVKEY || env.RECOVERY_PEER_KEM_SEED) {
      throw new Error(
        "the user holder's keys come from RECOVERY_CODE alone: unset RECOVERY_PEER_PRIVKEY and RECOVERY_PEER_KEM_SEED",
      );
    }
    const code = env.RECOVERY_CODE;
    if (!code) throw new Error('RECOVERY_PEER_HOLDER=user needs RECOVERY_CODE: the recovery code the user wrote down');
    const keys = await userHolderKeysFromCode(code, userId);
    try {
      const { secretKey } = await mlKem768FromSeed(keys.kemSeed);
      return { holder, privateKeyHex: toHex(keys.eciesPrivateKey), kemSecretKey: secretKey };
    } finally {
      keys.eciesPrivateKey.fill(0);
      keys.kemSeed.fill(0);
    }
  }
  if (env.RECOVERY_CODE) {
    throw new Error('RECOVERY_CODE opens the user holder\'s share, not the device\'s: set RECOVERY_PEER_HOLDER=user');
  }
  const privateKeyHex = env.RECOVERY_PEER_PRIVKEY;
  if (!privateKeyHex) throw new Error('RECOVERY_PEER_HOLDER=device needs RECOVERY_PEER_PRIVKEY');
  return {
    holder,
    privateKeyHex,
    kemSecretKey: await kemSecretKeyFromSeed('RECOVERY_PEER_KEM_SEED', env.RECOVERY_PEER_KEM_SEED),
  };
}

/**
 * The ECIES-wrapped share inside a stored one. A share sealed with ML-KEM-768 (every vault since 2026-12-14) needs the
 * holder's ML-KEM key as well; a share from before has no such layer and is returned as stored.
 */
async function eciesShareOf(stored: string, keys: HolderKeys, kemVar: string): Promise<string> {
  if (!isKemSealed(stored)) return stored;
  if (!keys.kemSecretKey) throw new Error(`${keys.holder}'s share is sealed with ML-KEM-768: ${kemVar} must be set`);
  return openShare(keys.holder, stored, keys.kemSecretKey);
}

/**
 * Reconstruct the vault secret from the platform's share and one other. Each share's ML-KEM layer comes off first;
 * `recoverVault` then unwraps the ECIES shares and checks each against its commitment before combining.
 */
export async function recoverStoredVault(
  core: ShareCrypto,
  record: Pick<VaultRecord, 'shares' | 'commitments'>,
  platform: HolderKeys,
  peer: HolderKeys,
): Promise<Buffer> {
  if (platform.holder !== 'platform') throw new Error('the first holder must be the platform');
  if (peer.holder === 'platform') throw new Error('the platform holds one share and cannot be both holders');
  const shares = { ...record.shares } as Record<VaultHolder, string>;
  shares.platform = await eciesShareOf(record.shares.platform, platform, 'VAULT_HOLDER_PLATFORM_KEM_SEED');
  shares[peer.holder] = await eciesShareOf(
    record.shares[peer.holder], peer, peer.holder === 'user' ? 'RECOVERY_CODE' : 'RECOVERY_PEER_KEM_SEED',
  );
  return recoverVault(core, { shares, commitments: record.commitments }, [
    { holder: 'platform', privateKeyHex: platform.privateKeyHex },
    { holder: peer.holder, privateKeyHex: peer.privateKeyHex },
  ]);
}

/** A signing key this user registered: `dealId` null for the account-level key. */
export interface RegisteredRow {
  readonly dealId: string | null;
  readonly publicKeyJwk: unknown;
}

export type VaultProof =
  /** At least one registered key derives from the secret: this is the user's vault. */
  | { readonly verdict: 'verified'; readonly matched: number; readonly checked: number }
  /** Keys were registered and none derives from the secret: the shares recombined into something else. */
  | { readonly verdict: 'mismatch'; readonly checked: number }
  /** Nothing registered to check against: the commitments are all the proof there is. */
  | { readonly verdict: 'unproven' };

/**
 * PROVE IT IS THE RIGHT VAULT, not merely a self-consistent one.
 *
 * Matching commitments show the two shares belong to the stored record. They do not show that the record is the one
 * this user's keys come from: a record replaced whole, shares and commitments together, recombines just as cleanly.
 * The registered signing keys do: each is the public half of a key the user's browser derived from their vault, the
 * account key at `accountSalt(userId)`, each deal's at `dealSalt(dealId)` (secp256k1 for SecureX, Ed25519 for
 * Stellar). Derive each from the recovered secret and compare. A wrong secret matches none of them, so one match
 * proves the vault; a key that does not match is reported but is not a failure on its own, since a key registered
 * before the vault existed (the passphrase bootstrap) never derived from it.
 *
 * This replaces the old check, which opened the user's share with the account key derived from the recovered vault.
 * The user's share is now opened by the recovery code, so no key derived from the vault opens it.
 */
export async function proveVault(secret: Uint8Array, userId: string, registered: readonly RegisteredRow[]): Promise<VaultProof> {
  let checked = 0;
  let matched = 0;
  for (const row of registered) {
    let key;
    try {
      key = assertRegisteredKey(row.publicKeyJwk);
    } catch {
      continue;
    }
    const salt = row.dealId ? dealSalt(row.dealId) : accountSalt(userId);
    checked++;
    if (key.crv === 'secp256k1') {
      const priv = await dealKeyFromVault(secret, salt);
      try {
        if (new ethers.Wallet(toHex(priv)).address.toLowerCase() === key.address.toLowerCase()) matched++;
      } finally {
        priv.fill(0);
      }
    } else {
      const seed = await stellarSeedFromVault(secret, salt);
      try {
        const pub = Buffer.from(await ed25519PublicKeyFromSeed(seed)).toString('hex');
        if (pub === key.publicKey.toLowerCase()) matched++;
      } finally {
        seed.fill(0);
      }
    }
  }
  if (checked === 0) return { verdict: 'unproven' };
  return matched > 0 ? { verdict: 'verified', matched, checked } : { verdict: 'mismatch', checked };
}
