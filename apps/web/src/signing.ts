/**
 * Per-deal signing keys, in the browser.
 *
 * ## What this replaces
 *
 * The previous version of this file derived **Ed25519** keys and **had no
 * importers at all** — nothing in `apps/web` ever called `deriveKeyPair`, so no
 * key was ever derived or registered by any client. That is why the curve could
 * change without a migration: there is nothing deployed to migrate.
 *
 * It also could not have worked as written. Two of its own comments contradict
 * each other about how to obtain the public key from a PKCS#8-imported private
 * key, and the surviving path imported the key as *extractable* purely to read
 * the public half back out — which makes the private scalar exportable from the
 * browser, the one thing the file's header promised it would not be.
 *
 * ## What it is now
 *
 * The same model: a keypair per `(user, deal)`, derived deterministically from
 * a passphrase plus `settlx:deal:<dealId>`, private half never leaving the
 * browser, only the public half registered. The curve is **secp256k1**, because
 * `DealEscrow.sol` recovers signers with `ECDSA.recover` and an Ed25519
 * signature cannot be recovered to an Ethereum address.
 *
 * The derivation itself lives in `@settlx/shared` so that `deal-engine`
 * verifies against exactly what this produces. In particular `canonical()` —
 * the bytes that get signed — must be one implementation, not two.
 *
 * ## The passphrase is not the login password
 *
 * Every deal key of a user follows from this one string, so the server must
 * never see it. `deal-engine` sees the login password on every sign-in; if the
 * two were the same secret, the platform could derive every key of every user
 * and the escrow's 2-of-3 would be decoration.
 *
 * `unlock()` is the only entry point, it is the only place the passphrase is
 * accepted, and it keeps it in a module-local variable that is cleared on
 * `lock()` and never written to `localStorage`, `sessionStorage`, a cookie, or
 * any request body. Nothing here can enforce that a user does not *type* their
 * login password into it; what it can enforce is that this module never sends
 * what it is given anywhere.
 *
 * MPC is not in this path. The 2-of-3 threshold scheme is how a forgotten
 * passphrase is recovered, not how a deal is signed.
 */

import {
  dealSalt,
  accountSalt,
  deriveDealIdentity,
  signPayload as signWith,
  toRegisteredKey,
  type DealIdentity,
  type RegisteredKey,
} from '@settlx/shared';
import type { ethers } from 'ethers';

/**
 * The passphrase, for as long as the tab is unlocked.
 *
 * Module-local and not React state on purpose: state gets serialised into
 * devtools, into error reports, and into whatever a future developer passes to
 * a logging hook. This is reachable only through the functions below.
 */
let passphrase: string | null = null;

/** Derived wallets, keyed by salt, so a second action on a deal is instant. */
const cache = new Map<string, { wallet: ethers.Wallet; identity: DealIdentity }>();

export class LockedError extends Error {
  constructor() {
    super('no passphrase: call unlock() before signing');
    this.name = 'LockedError';
  }
}

/** Provide the signing passphrase for this tab. Never sent anywhere. */
export function unlock(value: string): void {
  if (!value) throw new Error('an empty passphrase derives a key anyone else can derive');
  if (value !== passphrase) cache.clear();
  passphrase = value;
}

/** Forget the passphrase and every key derived from it. */
export function lock(): void {
  passphrase = null;
  cache.clear();
}

export function isUnlocked(): boolean {
  return passphrase !== null;
}

async function identityFor(salt: string) {
  if (passphrase === null) throw new LockedError();
  const hit = cache.get(salt);
  if (hit) return hit;
  // ~210k PBKDF2 iterations: a few hundred milliseconds, once per deal per
  // unlock. Callers should show that rather than appear to hang.
  const derived = await deriveDealIdentity(passphrase, salt);
  cache.set(salt, derived);
  return derived;
}

/** The identity for one deal — what gets registered, with no private half in it. */
export async function dealIdentity(dealId: string): Promise<DealIdentity> {
  return (await identityFor(dealSalt(dealId))).identity;
}

/** The identity not scoped to any deal. */
export async function userIdentity(userId: string): Promise<DealIdentity> {
  return (await identityFor(accountSalt(userId))).identity;
}

/** The body for `POST /v1/signing-keys`. */
export async function registrationFor(dealId: string): Promise<RegisteredKey> {
  return toRegisteredKey(await dealIdentity(dealId));
}

/**
 * The wallet for a deal, for the ONE transaction a counterparty sends itself.
 *
 * Everything a counterparty approves is typed data that the platform relays --
 * activation, release, disputes -- so no prompt, no gas, no funded account.
 * Funding is the exception and cannot be otherwise: `DealEscrow.fund` pulls
 * with `transferFrom(msg.sender, ...)`, so the transaction has to come from
 * the account that holds the tokens. The platform cannot relay it without
 * holding the buyer's funds, which is the thing the escrow exists to avoid.
 *
 * It still costs nothing and asks nothing: gas is zero and the key is already
 * derived, so the client submits it without the user seeing a wallet.
 *
 * Deliberately separate from `dealIdentity`, which has no private half at all.
 * A caller that wants to register a key gets something it cannot sign with;
 * a caller that needs to send must ask for this by name.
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
 * this document" prompt becomes a `Release`. See `@settlx/shared`'s
 * `deal-identity.ts` for why EIP-191's prefix is what keeps them apart.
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
