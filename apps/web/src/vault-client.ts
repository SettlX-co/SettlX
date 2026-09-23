import {
  newVaultSecret, rewrapVault, splitVault, unwrapVault, wrapVault,
  type VaultHolder, type WrappedVault,
} from '@settlx/shared';

/**
 * Talking to `/v1/vault`, and the one place a vault is created.
 *
 * The server stores ciphertext and shares; it cannot read either. Everything
 * that needs the passphrase happens here, in the tab, and the passphrase
 * itself never enters a request body.
 *
 * ## Why creating a vault needs the platform's public keys
 *
 * The recovery shares are ECIES-wrapped to their holders, and two of the
 * three holders are platform admins. So the client has to know those public
 * keys before it can split anything. They are public, they are served by the
 * API, and wrapping to a wrong key produces a share that holder can never
 * open -- which is why `createVault` refuses to proceed without all three
 * rather than splitting to whatever it was given.
 */

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

export interface StoredVault {
  wrapped: WrappedVault;
  commitments: [string, string, string];
  version: number;
  /** When the vault was first written. Sent by GET /v1/vault. */
  createdAt?: string;
  /** The user's own recovery share. The admins' stay on the server. */
  share: string | null;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw Object.assign(new Error(body || `${res.status} from ${path}`), { status: res.status });
  }
  return res.json() as Promise<T>;
}

/** The stored vault, or null when the user has never set a passphrase. */
export async function fetchVault(): Promise<StoredVault | null> {
  try {
    return await api<StoredVault>('/v1/vault');
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

/** Public keys of the three recovery holders, from the platform. */
/**
 * The holder keys the SERVER can supply — which is one, the platform's.
 *
 * The user's comes from the account key their browser is about to derive, and
 * the device's is generated and kept in this browser. Neither has ever been
 * seen here, and the server must not be the one to choose them: a server that
 * supplied two of the three holder keys could open the vault it helped create.
 */
export async function fetchHolderKeys(): Promise<{ platform: string }> {
  return api<{ platform: string }>('/v1/vault/holders');
}

/**
 * Create this user's vault: generate a secret, wrap it under the passphrase,
 * split it three ways, and store all of it.
 *
 * Happens exactly once per user, ever. `POST /v1/vault` refuses a second one,
 * because a replacement vault silently orphans every deal key derived from
 * the first -- every address already registered, every deal already on chain.
 */
export async function createVault(
  passphrase: string,
  core: Parameters<typeof splitVault>[0],
  holderKeys: Record<VaultHolder, string>,
  secret: Uint8Array = newVaultSecret(),
): Promise<Uint8Array> {
  if (secret.length !== 32) throw new Error(`a vault secret is 32 bytes, got ${secret.length}`);

  const wrapped = await wrapVault(secret, passphrase);

  // `splitVault` WIPES the buffer it is handed -- the core zeroes secret
  // material rather than leaving copies for the garbage collector. So it gets
  // a copy, and the caller keeps theirs. Passing `secret` directly here would
  // return a vault of zeroes, and the failure would surface as every derived
  // address being the same wrong one.
  const split = await splitVault(core, Buffer.from(secret), holderKeys);

  await api('/v1/vault', {
    method: 'POST',
    body: JSON.stringify({ wrapped, shares: split.shares, commitments: split.commitments }),
  });
  return secret;
}

/** Open the stored vault with a passphrase. Throws if it is the wrong one. */
export async function openVault(
  stored: StoredVault,
  passphrase: string,
): Promise<Uint8Array> {
  return unwrapVault(stored.wrapped, passphrase);
}

/**
 * Change the passphrase without touching a single deal key.
 *
 * Only the wrapping is replaced. The vault secret is unchanged, so the shares
 * still protect the right thing and every address the user has registered
 * still derives -- which is the whole reason the vault exists.
 */
export async function changePassphrase(
  stored: StoredVault,
  oldPassphrase: string,
  newPassphrase: string,
): Promise<WrappedVault> {
  const rewrapped = await rewrapVault(stored.wrapped, oldPassphrase, newPassphrase);
  await api('/v1/vault/passphrase', {
    method: 'PUT',
    body: JSON.stringify({ wrapped: rewrapped }),
  });
  return rewrapped;
}
