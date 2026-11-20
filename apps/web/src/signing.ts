/**
 * Per-deal signing keys, in the browser.
 *
 * ## The shape
 *
 * One random **vault secret** per user. Every deal key derives from it by
 * HKDF; the passphrase only ever decrypts it. The server stores the encrypted
 * vault and never sees the passphrase.
 *
 * That indirection is what makes two things possible that a passphrase-derived
 * key cannot do. A passphrase can be **changed** without moving a single deal
 * key, so a user who suspects compromise has a move that does not abandon
 * their trades. And a forgotten passphrase is **recoverable**, because two of
 * three share-holders restore the vault secret rather than the passphrase —
 * which matters, since whoever recovered a passphrase would hold every key
 * the user will ever derive, including for deals that do not exist yet.
 *
 * ## What this replaced
 *
 * The original file derived Ed25519 keys and had **no importers at all**, so
 * no key of that shape was ever registered by any client and there was nothing
 * to migrate. It also imported the private key as *extractable* purely to read
 * the public half back out, which made the private scalar exportable from the
 * browser — the one thing its own header promised it would not be.
 *
 * The curve is secp256k1 because `DealEscrow` recovers signers with
 * `ECDSA.recover`, and an Ed25519 signature cannot be recovered to an
 * Ethereum address: a deal approved with one could be approved in the app and
 * never released on chain.
 *
 * ## The passphrase is not the login password
 *
 * `deal-engine` sees the login password on every sign-in. If the two were one
 * secret, the platform could open every user's vault and the escrow's 2-of-3
 * would be decoration. Nothing here can stop a user *typing* their login
 * password in; what it enforces is that this module never sends what it is
 * given anywhere. The passphrase lives in a module-local variable, is cleared
 * on `lock()`, and is never written to storage, a cookie, or a request body.
 *
 * ## MPC is recovery, not signing
 *
 * Signing a deal is a plain secp256k1 key, in this tab, in microseconds. The
 * 2-of-3 threshold scheme exists so a forgotten passphrase is survivable.
 */

import { ethers } from 'ethers';
import {
  accountSalt, dealKeyFromVault, dealSalt, signPayload as signWith, toHex,
  toRegisteredKey, stellarSeedFromVault, ed25519PublicKeyFromSeed,
  encodeEd25519PublicKey,
  type DealIdentity, type Ed25519RegisteredKey, type RegisteredKey,
} from '@settlx/shared';

/**
 * The vault secret, for as long as the tab is unlocked.
 *
 * Module-local rather than React state on purpose: state is serialised into
 * devtools, into error reports, and into whatever a future developer hands to
 * a logging hook. This is reachable only through the functions below.
 */
let vault: Uint8Array | null = null;

/** Derived wallets by salt, so a second action on a deal is instant. */
const cache = new Map<string, { wallet: ethers.Wallet; identity: DealIdentity }>();

export class LockedError extends Error {
  constructor() {
    super('no vault is open: unlock before signing');
    this.name = 'LockedError';
  }
}

/**
 * Hold an opened vault secret for this tab.
 *
 * Takes the secret rather than the passphrase because opening the vault needs
 * the stored blob, which is the caller's to fetch. Keeping the passphrase out
 * of this module entirely means there is nothing here to leak.
 */
export function useVault(secret: Uint8Array): void {
  if (secret.length !== 32) {
    throw new Error(`a vault secret is 32 bytes, got ${secret.length}`);
  }
  if (vault) vault.fill(0);
  cache.clear();
  vault = Uint8Array.from(secret);
}

/** Forget the vault and every key derived from it. */
export function lock(): void {
  if (vault) vault.fill(0);
  vault = null;
  cache.clear();
}

export function isUnlocked(): boolean {
  return vault !== null;
}

async function identityFor(salt: string) {
  if (vault === null) throw new LockedError();
  const hit = cache.get(salt);
  if (hit) return hit;

  // HKDF, not PBKDF2: the vault secret is 32 random bytes and cannot be
  // guessed, so iterating over it buys nothing and costs a few hundred
  // milliseconds per deal. This is effectively instant.
  const priv = await dealKeyFromVault(vault, salt);
  const wallet = new ethers.Wallet(toHex(priv));
  priv.fill(0);

  const derived = {
    wallet,
    identity: {
      address: wallet.address,
      publicKey: wallet.signingKey.compressedPublicKey,
      salt,
    } as DealIdentity,
  };
  cache.set(salt, derived);
  return derived;
}

/** The identity for one deal — registrable, with no private half in it. */
export async function dealIdentity(dealId: string): Promise<DealIdentity> {
  return (await identityFor(dealSalt(dealId))).identity;
}

/** The identity not scoped to any deal. */
export async function userIdentity(userId: string): Promise<DealIdentity> {
  return (await identityFor(accountSalt(userId))).identity;
}

/**
 * The account-level key, as a vault-recovery holder.
 *
 * The user's own recovery share is wrapped to this public key, and unwrapped
 * with its private half. That is circular only at first glance: recovery is
 * for when the PASSPHRASE is lost, and this key comes from the vault, so the
 * user's share is exported at vault creation and kept by them — on paper, in
 * a password manager, wherever — not re-derived at recovery time.
 */
export async function recoveryHolderKey(userId: string): Promise<{ publicKey: string; privateKey: string }> {
  const { wallet } = await identityFor(accountSalt(userId));
  return { publicKey: wallet.signingKey.compressedPublicKey, privateKey: wallet.privateKey };
}

/**
 * The Stellar address for one deal, from the same vault.
 *
 * Deliberately separate from `dealIdentity` rather than a field on it. The
 * curves are not interchangeable — DealEscrow recovers a secp256k1 signer with
 * `ECDSA.recover`, Stellar verifies Ed25519 — and one "identity" carrying both
 * is an invitation to register the wrong one for the chain being settled on,
 * which is approvable in the app and unreleasable on chain.
 *
 * Not cached: a Stellar seed is cheap to derive and caching it would keep a
 * second copy of signing material alive for the life of the tab, next to the
 * vault it already has to hold.
 */
export async function stellarIdentity(dealId: string): Promise<Ed25519RegisteredKey> {
  if (vault === null) throw new LockedError();
  const seed = await stellarSeedFromVault(vault, dealSalt(dealId));
  try {
    const raw = await ed25519PublicKeyFromSeed(seed);
    return {
      crv: 'ed25519',
      publicKey: toHex(raw).replace(/^0x/, ''),
      address: encodeEd25519PublicKey(raw),
    };
  } finally {
    seed.fill(0);
  }
}

/** The body for `POST /v1/signing-keys`. */
export async function registrationFor(dealId: string): Promise<RegisteredKey> {
  return toRegisteredKey(await dealIdentity(dealId));
}

/**
 * The wallet for a deal, for the ONE transaction a counterparty sends itself.
 *
 * Everything a counterparty approves is typed data the platform relays. Funding
 * is the exception and cannot be otherwise: `DealEscrow.fund` pulls with
 * `transferFrom(msg.sender, ...)`, so it must come from the account holding
 * the tokens, and the platform cannot relay it without holding the buyer's
 * funds — the thing the escrow exists to avoid. Gas is zero and the key is
 * already derived, so the client submits it without the user seeing a wallet.
 *
 * Separate from `dealIdentity`, which has no private half: a caller that only
 * needs to register a key gets something it cannot sign with.
 */
export async function dealWallet(dealId: string): Promise<ethers.Wallet> {
  return (await identityFor(dealSalt(dealId))).wallet;
}

/** Sign an application payload with a deal's key. EIP-191, canonical JSON. */
export async function signForDeal(dealId: string, payload: unknown): Promise<string> {
  const { wallet } = await identityFor(dealSalt(dealId));
  return signWith(wallet, payload);
}

/**
 * Sign EIP-712 typed data with a deal's key — the escrow surface.
 *
 * Separate from `signForDeal` because the two are different signing surfaces
 * with different domain separation, and collapsing them is how an "approve
 * this document" prompt becomes a `Release`. EIP-191's prefix is what keeps
 * them apart; see `deal-identity.ts` in `@settlx/shared`.
 */
export async function signTypedDataForDeal(
  dealId: string,
  domain: ethers.TypedDataDomain,
  types: Record<string, Array<{ name: string; type: string }>>,
  value: Record<string, unknown>,
): Promise<string> {
  const { wallet } = await identityFor(dealSalt(dealId));
  return wallet.signTypedData(domain, types, value);
}

export type { DealIdentity, RegisteredKey };
