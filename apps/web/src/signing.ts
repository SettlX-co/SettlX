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
  pqSeedFromVault,
  accountSalt, dealKeyFromVault, dealSalt, signPayload as signWith, toHex,
  toRegisteredKey, stellarSeedFromVault, ed25519PublicKeyFromSeed,
  encodeEd25519PublicKey,
  type DealIdentity, type Ed25519RegisteredKey, type RegisteredKey,
} from '@settlx/shared';
// The post-quantum code (ML-DSA, the escrow client) is loaded on demand, only for a hybrid deal: it is large and
// would otherwise sit in the first-load bundle.
import type { PqKeyPair } from '@settlx/shared/pq';
import { api } from './api';
import { RPC_URL } from './securex-rpc';

/**
 * The vault secret, for as long as the tab is unlocked.
 *
 * Module-local rather than React state on purpose: state is serialised into
 * devtools, into error reports, and into whatever a future developer hands to
 * a logging hook. This is reachable only through the functions below.
 */
let vault: Uint8Array | null = null;

/**
 * Bumped by lock() and useVault(). A derivation captures it (and the vault) before its first await and checks both
 * after the last: one that started under another vault is thrown away, its secret zeroed and never cached, so a key
 * of vault A can never land in vault B's session (registrationFor would register it with a valid proof under B's
 * address).
 */
let epoch = 0;

/** Derived wallets by salt, so a second action on a deal is instant. */
const cache = new Map<string, { wallet: ethers.Wallet; identity: DealIdentity }>();

export class LockedError extends Error {
  constructor() {
    super('no vault is open: unlock before signing');
    this.name = 'LockedError';
  }
}

/** The escrow holds another post-quantum key or verifier for this deal than this browser's: nothing is signed. */
export class PqBindingError extends Error {
  constructor(message: string) { super(message); this.name = 'PqBindingError'; }
}

/** Post-quantum keys by deal, zeroed on lock() like the vault. */
const pqKeys = new Map<string, PqKeyPair>();
/** Whether each deal is hybrid, as the server said this session. */
const pqOfDeal = new Map<string, { scheme: 2 | null; verifier: string | null }>();

function clearPq(): void {
  for (const k of pqKeys.values()) k.secretKey.fill(0);
  pqKeys.clear();
  pqOfDeal.clear();
}

async function pqKeyFor(dealId: string): Promise<PqKeyPair> {
  const v = vault;
  if (v === null) throw new LockedError();
  const hit = pqKeys.get(dealId);
  if (hit) return hit;
  const at = epoch;
  const seed = await pqSeedFromVault(v, dealSalt(dealId));
  try {
    const { mlDsa65FromSeed } = await import('@settlx/shared/pq');
    if (epoch !== at || vault !== v) throw new LockedError();
    // A concurrent derivation for this deal, in this session, finished first: keep one key.
    const again = pqKeys.get(dealId);
    if (again) return again;
    const key = mlDsa65FromSeed(seed);
    pqKeys.set(dealId, key);
    return key;
  } finally {
    seed.fill(0);
  }
}

async function dealPq(dealId: string) {
  let pq = pqOfDeal.get(dealId);
  if (!pq) { pq = await api.securexPq(dealId); pqOfDeal.set(dealId, pq); }
  return pq;
}

/**
 * The own-seat check (spec item 5): before signing on a deal that exists on chain, the escrow must name the verifier
 * this build publishes and hold this browser's post-quantum key in its own seat. Skipped while the deal is not on
 * chain yet (the activation signed before the escrow exists): the engine checks the binding before funding then.
 * Read through the deployment's RPC proxy, so it catches a wrong registration or a bug, not a lying engine.
 * The on-chain id is keccak256 of the row's uuid, as the engine's chainDealId derives it.
 */
async function checkOwnSeat(dealId: string, domain: ethers.TypedDataDomain, myAddress: string, key: PqKeyPair) {
  // The build's pin, not the server's `verifier` field, is authoritative. No valid pin: this build cannot check, so it
  // does not sign (fail closed; a missing pin must not mean "accept any verifier").
  const pin = import.meta.env.VITE_SECUREX_PQ_VERIFIER as string | undefined;
  if (!pin || !ethers.isAddress(pin)) {
    throw new PqBindingError('this app build cannot check post-quantum deals; contact SettlX');
  }
  const [{ ESCROW_ABI, makeProvider }, { pqBindingProblem }] = await Promise.all([
    import('@settlx/securex'), import('@settlx/shared/pq'),
  ]);
  const provider = makeProvider(RPC_URL, Number(domain.chainId));
  try {
    const escrow = new ethers.Contract(String(domain.verifyingContract), ESCROW_ABI as unknown as string[], provider);
    const id = ethers.keccak256(ethers.toUtf8Bytes(dealId));
    const d = await escrow.getDeal(id);
    if (Number(d.state) === 0) return;
    const seat = d.buyer.toLowerCase() === myAddress.toLowerCase() ? 'BUYER'
      : d.seller.toLowerCase() === myAddress.toLowerCase() ? 'SELLER' : null;
    if (!seat) throw new PqBindingError('this deal on the escrow does not name your deal address');
    const [verifier, commitments] = await escrow.pqBindingOf(id);
    const problem = pqBindingProblem({
      binding: { verifier, commitments: [...commitments] as [string, string, string] }, seat,
      ownPqPublicKey: key.publicKey,
      expectedVerifier: pin,
    });
    if (problem) throw new PqBindingError(problem);
  } finally {
    provider.destroy();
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
  epoch++;
  if (vault) vault.fill(0);
  cache.clear();
  clearPq();
  vault = Uint8Array.from(secret);
}

/** Forget the vault and every key derived from it. */
export function lock(): void {
  epoch++;
  if (vault) vault.fill(0);
  vault = null;
  cache.clear();
  clearPq();
}

export function isUnlocked(): boolean {
  return vault !== null;
}

async function identityFor(salt: string) {
  const v = vault;
  if (v === null) throw new LockedError();
  const hit = cache.get(salt);
  if (hit) return hit;
  const at = epoch;

  // HKDF, not PBKDF2: the vault secret is 32 random bytes and cannot be
  // guessed, so iterating over it buys nothing and costs a few hundred
  // milliseconds per deal. This is effectively instant.
  const priv = await dealKeyFromVault(v, salt);
  let wallet: ethers.Wallet;
  try {
    // Derived under a vault that has since been locked or replaced: never cached, never answered.
    if (epoch !== at || vault !== v) throw new LockedError();
    wallet = new ethers.Wallet(toHex(priv));
  } finally {
    priv.fill(0);
  }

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
  const v = vault;
  if (v === null) throw new LockedError();
  const at = epoch;
  const seed = await stellarSeedFromVault(v, dealSalt(dealId));
  try {
    const raw = await ed25519PublicKeyFromSeed(seed);
    // As identityFor: an address of a vault since locked or replaced is never answered.
    if (epoch !== at || vault !== v) throw new LockedError();
    return {
      crv: 'ed25519',
      publicKey: toHex(raw).replace(/^0x/, ''),
      address: encodeEd25519PublicKey(raw),
    };
  } finally {
    seed.fill(0);
  }
}

/** The body for `POST /v1/signing-keys`: both keys, and the proof that this browser holds the post-quantum one. */
export async function registrationFor(dealId: string): Promise<{ publicKeyJwk: RegisteredKey; pqProof: string }> {
  const identity = await dealIdentity(dealId);
  const key = await pqKeyFor(dealId);
  const { signPqProof } = await import('@settlx/shared/pq');
  return { publicKeyJwk: toRegisteredKey(identity, key.publicKey), pqProof: signPqProof(key, dealId, identity.address) };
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
  // Both halves of a hybrid signature come from one vault: a vault switched or locked between the ECDSA key and the
  // post-quantum key would otherwise pair two vaults' keys in one signature.
  const v = vault;
  const at = epoch;
  const { wallet } = await identityFor(dealSalt(dealId));
  const payload = { domain, types, value };
  // A hybrid deal's escrow messages carry both halves; permits and everything else stay ECDSA. (Same test as
  // isEscrowPayload in shared/pq, inlined so the check does not load the post-quantum code.) A failed pq lookup
  // throws: there is no "legacy on 404" here.
  if (domain.name === 'DealEscrow' && (await dealPq(dealId)).scheme === 2) {
    const key = await pqKeyFor(dealId);
    await checkOwnSeat(dealId, domain, wallet.address, key);
    const { signHybrid } = await import('@settlx/shared/pq');
    if (epoch !== at || vault !== v) throw new LockedError();
    return signHybrid(wallet, payload as any, key);
  }
  return wallet.signTypedData(domain, types, value);
}

/**
 * ECDSA-only EIP-712 signing, never hybrid, with the same key derivation as `signTypedDataForDeal`.
 * For the devnet demo page (SecurexSettlement.tsx) ONLY, whose synthetic deal ids are not engine deals. It must not
 * be used for application deals: those go through `signTypedDataForDeal`.
 */
export async function signTypedDataLegacyForDeal(
  dealId: string,
  domain: ethers.TypedDataDomain,
  types: Record<string, Array<{ name: string; type: string }>>,
  value: Record<string, unknown>,
): Promise<string> {
  const { wallet } = await identityFor(dealSalt(dealId));
  return wallet.signTypedData(domain, types, value);
}

export type { DealIdentity, RegisteredKey };
