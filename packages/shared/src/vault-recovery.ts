import type { WrappedVault } from './vault';

/**
 * Recovering a vault when the passphrase is gone.
 *
 * ## The shape
 *
 * The vault secret is split 2-of-3 with Shamir and each share is wrapped to
 * one holder's public key with ECIES — the same machinery a deal's content key
 * already uses (`splitAndWrap` in `@securex/core`). Two holders combine, the
 * vault secret comes back, the user sets a new passphrase, and **every deal
 * key is unchanged** because deal keys derive from the vault and not from the
 * passphrase.
 *
 * ## MPC is here and nowhere else
 *
 * This is the only place a threshold scheme appears in a counterparty's
 * everyday life. Signing a deal does not use it: that is a plain secp256k1
 * key derived from the vault, and a signature is produced in the browser in
 * microseconds. The 2-of-3 exists so a forgotten passphrase is survivable, not
 * so a signature needs three parties.
 *
 * ## What two shares are worth, said once more where it is implemented
 *
 * **Whoever assembles two shares holds every deal key of that user, for every
 * deal, past and future.** Not one signature, not one deal — the vault. If
 * both platform admins hold a share, two colluding admins have exactly that,
 * and they can take it silently and keep it forever.
 *
 * That is a product decision and it is not mitigated by anything in this file.
 * The mitigation, if wanted, is to give the third share to someone who is not
 * the platform — the counterparty, or an external agent — so no one
 * organisation can assemble two. It is a change to `holderPublicKeys`, not to
 * this code.
 *
 * ## Why this module holds no cryptography of its own
 *
 * The splitting, wrapping and combining all live in `@securex/core`, which is
 * the chain repo's `src/crypto/shares.ts` behind a package boundary. A second
 * implementation of a secret-sharing scheme is invisible until the day it
 * produces shares that will not recombine, and by then the user's vault is
 * unrecoverable. This file is types and sequencing.
 */

/**
 * The three holders of a user's vault shares.
 *
 * `user` is the user's recovery code (`recovery-code.ts`), shown once at vault
 * creation and kept out of band — paper, a password manager. Both of its keys
 * derive from the code and from nothing SettlX stores. It is the last resort,
 * needed only when the passkey and the device are both gone.
 *
 * `device` is generated per browser and held in that browser. It is what makes
 * the common case — passkey lost, laptop in hand — recoverable without the
 * user having kept anything.
 *
 * `platform` is SettlX's, in KMS, and it is ONE share. The previous split gave
 * the platform two of the three, which meant two colluding admins could
 * assemble any user's vault silently and hold every deal key that user would
 * ever have, past and future. That is now arithmetically impossible rather
 * than merely against policy.
 */
export type VaultHolder = 'user' | 'device' | 'platform';
export const VAULT_HOLDERS: readonly VaultHolder[] = ['user', 'device', 'platform'] as const;

/**
 * The prefix of a share sealed with ML-KEM-768 around its ECIES wrapping (`share-kem.ts`). Defined here, without the
 * post-quantum code, so `recoverVault` can tell a sealed share from a bare ECIES one and say what to do with it.
 */
export const SHARE_KEM_PREFIX = 'mlkem768.v1.';

/** What the server stores for one user. None of it is secret on its own. */
export interface VaultRecord {
  /** The passphrase-encrypted vault. Useless without the passphrase. */
  readonly wrapped: WrappedVault;
  /**
   * One ECIES-wrapped Shamir share per holder, base64; since 2026-12-14 sealed again with ML-KEM-768
   * (`SHARE_KEM_PREFIX`, `share-kem.ts`) so a quantum computer that breaks ECIES still opens nothing.
   *
   * Stored together deliberately: the protection is that a *reader* of this
   * record cannot decrypt any share without the corresponding private key,
   * which lives with the holder and never here. Splitting the storage would
   * be theatre — it is the keys that are apart, not the ciphertext.
   */
  readonly shares: Readonly<Record<VaultHolder, string>>;
  /**
   * keccak/SHA commitments to each share, so a holder returning a share can
   * be checked before anything is reconstructed.
   *
   * Without this, a holder that returns a corrupted share produces a vault
   * that is simply *wrong* — Shamir has no integrity of its own — and the
   * failure surfaces as "none of your deals exist", which is the worst
   * possible way to learn that a share was bad.
   */
  readonly commitments: readonly [string, string, string];
  readonly createdAt: string;
}

/**
 * `@securex/core`'s split has three NAMED slots, and the names are the deal
 * roles -- `buyer`, `seller`, `platform` -- because a deal's content key was
 * its first caller. The scheme underneath is just 2-of-3 over three positions.
 *
 * A vault has different holders, so the slots are mapped by POSITION, and the
 * order below is load-bearing: `commitments[i]` from the core corresponds to
 * `CORE_SLOTS[i]`, and therefore to `VAULT_HOLDERS[i]`. Reordering either list
 * without the other would check a holder's share against another holder's
 * commitment -- which fails, loudly, but for a reason that reads like
 * corruption rather than a typo.
 */
const CORE_SLOTS = ['buyer', 'seller', 'platform'] as const;

/** `user` -> `buyer`, `device` -> `seller`, `platform` -> `platform`. */
function coreSlotFor(holder: VaultHolder): string {
  const i = VAULT_HOLDERS.indexOf(holder);
  if (i < 0) throw new Error(`unknown vault holder ${holder}`);
  return CORE_SLOTS[i];
}

/**
 * The exact surface this module needs from `@securex/core`.
 *
 * Injected rather than imported so `@settlx/shared` stays free of the chain
 * repo at build time — it is consumed by a browser bundle, and the core
 * package is linked by path during development. The caller passes the real
 * module; there is no second implementation anywhere.
 */
export interface ShareCrypto {
  splitAndWrap(
    secret: Buffer,
    pubkeys: Record<string, string>,
  ): Promise<{ wrapped: Record<string, Buffer>; commitments: [string, string, string] }>;
  unwrapShare(privkeyHex: string, wrapped: Buffer): Buffer;
  combineShares(shares: Buffer[]): Promise<Buffer>;
  commitmentOf(share: Buffer): string;
}

const b64 = (b: Buffer) => b.toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64');

/**
 * Split a vault secret across the three holders.
 *
 * **Consumes the secret.** `splitAndWrap` wipes the buffer it is given, which
 * is why this takes a Buffer it may destroy rather than a view a caller still
 * holds. A caller that needs the vault afterwards must pass a copy — and if
 * it does not, the wipe is doing its job.
 */
export async function splitVault(
  core: ShareCrypto,
  vaultSecret: Buffer,
  holderPublicKeys: Record<VaultHolder, string>,
  now: () => Date = () => new Date(),
): Promise<Omit<VaultRecord, 'wrapped'>> {
  for (const h of VAULT_HOLDERS) {
    if (!holderPublicKeys[h]) throw new Error(`no public key for vault holder ${h}`);
  }
  const bySlot: Record<string, string> = {};
  for (const h of VAULT_HOLDERS) bySlot[coreSlotFor(h)] = holderPublicKeys[h];

  const { wrapped, commitments } = await core.splitAndWrap(vaultSecret, bySlot);
  return {
    shares: {
      user: b64(wrapped[coreSlotFor('user')]),
      device: b64(wrapped[coreSlotFor('device')]),
      platform: b64(wrapped[coreSlotFor('platform')]),
    },
    commitments,
    createdAt: now().toISOString(),
  };
}

export interface HeldShare {
  holder: VaultHolder;
  /** The holder's ECIES private key, which unwraps only their own share. */
  privateKeyHex: string;
}

/**
 * Reconstruct a vault secret from any two holders.
 *
 * Each share is checked against its commitment **before** combining. Shamir
 * carries no integrity of its own, so a corrupted or substituted share
 * silently reconstructs a different secret — and the user is told, in effect,
 * that none of their deals exist. Checking first turns that into "the device's
 * share did not match", which names the holder and is actionable.
 */
export async function recoverVault(
  core: ShareCrypto,
  record: Pick<VaultRecord, 'shares' | 'commitments'>,
  held: readonly HeldShare[],
): Promise<Buffer> {
  if (held.length < 2) {
    throw new Error(`recovery needs two holders, got ${held.length}. One share reveals nothing.`);
  }
  const seen = new Set(held.map((h) => h.holder));
  if (seen.size !== held.length) {
    // Two copies of one share are one share. Without this the combine below
    // would be handed duplicate points and produce a wrong secret rather than
    // an error -- the same silent failure the commitments exist to stop.
    throw new Error('the same holder was supplied twice; two DIFFERENT holders are required');
  }

  const shares: Buffer[] = [];
  for (const h of held) {
    const wrapped = record.shares[h.holder];
    if (!wrapped) throw new Error(`no stored share for holder ${h.holder}`);
    if (wrapped.startsWith(SHARE_KEM_PREFIX)) {
      throw new Error(
        `${h.holder}'s share is sealed with ML-KEM: open it with openShare (share-kem) and the holder's ML-KEM key ` +
          `first, then recover from the ECIES share inside.`,
      );
    }

    let share: Buffer;
    try {
      share = core.unwrapShare(h.privateKeyHex, unb64(wrapped));
    } catch {
      throw new Error(
        `could not unwrap ${h.holder}'s share with the key supplied. The share is ` +
          `wrapped to that holder's public key, so the wrong private key cannot open it.`,
      );
    }

    const index = VAULT_HOLDERS.indexOf(h.holder);
    if (core.commitmentOf(share) !== record.commitments[index]) {
      throw new Error(
        `${h.holder}'s share does not match the commitment recorded when the vault ` +
          `was split. Combining it would silently reconstruct the wrong secret.`,
      );
    }
    shares.push(share);
  }

  return core.combineShares(shares);
}
