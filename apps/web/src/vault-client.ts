import { unwrapVault, type AnyWrappedVault, type VaultHolder } from '@settlx/shared';
import { reportUnauthorized } from './api';

/**
 * Talking to `/v1/vault`, and the one place a vault is created.
 *
 * The server stores ciphertext and shares; it cannot read either. Everything
 * that needs the passphrase happens here, in the tab, and the passphrase
 * itself never enters a request body.
 *
 * ## Why creating a vault needs the platform's public key
 *
 * The recovery shares are ECIES-wrapped to their holders: the user, this
 * browser, and the platform. Only the last of those is the server's to supply,
 * and the client has to know it before it can split anything. It is public, it
 * is served by the API, and wrapping to a wrong key produces a share that
 * holder can never open -- which is why the split refuses to proceed without
 * all three rather than splitting to whatever it was given.
 */

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

export interface StoredVault {
  /**
   * v1 is passphrase-wrapped, v2 is wrapped under a passkey's PRF output.
   * Both shapes are stored, so a client that assumed one would throw on the
   * other -- for a user whose vault is perfectly intact.
   */
  wrapped: AnyWrappedVault;
  commitments: [string, string, string];
  version: number;
  /** When the vault was first written. Sent by GET /v1/vault. */
  createdAt?: string;
  /** The user's own sealed recovery share; it opens only with their recovery code. The others stay on the server. */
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
    // A dead session here is a dead session everywhere. Without this the
    // error surfaced as this screen's own failure while the rest of the app
    // still believed it was signed in -- see `reportUnauthorized`.
    // Parsed once, for both purposes: the machine-readable code that decides
    // whether this is a dead session, and the human-readable message. Without
    // the second the screen printed the whole body -- `Could not load your
    // vault: {"error":"prove it","code":"STEP_UP_REQUIRED"}` -- which is a
    // developer's view of a failure shown to somebody who cannot act on it.
    let parsed: { error?: string; message?: string; code?: string } | undefined;
    try { parsed = JSON.parse(body); } catch { /* not JSON: use the body as-is */ }
    if (res.status === 401) reportUnauthorized(path, parsed?.code);
    const msg = parsed?.error ?? parsed?.message ?? body ?? '';
    throw Object.assign(
      new Error(msg || `${res.status} from ${path}`),
      { status: res.status, code: parsed?.code },
    );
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

/**
 * The holder keys the SERVER can supply — which is one, the platform's.
 *
 * The user's comes from the recovery code their browser is about to generate, and
 * the device's is generated and kept in this browser. Neither has ever been
 * seen here, and the server must not be the one to choose them: a server that
 * supplied two of the three holder keys could open the vault it helped create.
 */
export async function fetchHolderKeys(): Promise<{ platform: string; platformKem: string }> {
  const keys = await api<{ platform: string; platformKem?: string }>('/v1/vault/holders');
  // An engine without the ML-KEM key answers 503; one too old to send it is refused here rather than splitting to it.
  if (!keys.platformKem) throw new Error('the server sent no post-quantum recovery key: a vault cannot be created yet');
  return { platform: keys.platform, platformKem: keys.platformKem };
}

/**
 * Store a vault the passkey flow has already built.
 *
 * Separate from `createVault` because the passkey flow has to do the wrapping
 * and the splitting itself — the PRF ceremony sits in the middle of them — so
 * by the time it gets here there is nothing left to compute, only to POST.
 */
export async function storeVault(created: {
  wrapped: unknown;
  shares: Record<VaultHolder, string>;
  commitments: [string, string, string];
  accountAddress: string;
}): Promise<void> {
  // Named fields, never the object as given: the caller's object also carries the recovery code, which must not
  // leave this browser.
  const { wrapped, shares, commitments, accountAddress } = created;
  await api('/v1/vault', { method: 'POST', body: JSON.stringify({ wrapped, shares, commitments, accountAddress }) });
}

/**
 * Open the stored vault with a passphrase. Throws if it is the wrong one.
 *
 * LEGACY. Nothing in the UI calls this: vaults are wrapped under a passkey's
 * PRF output and there is no passphrase to offer. It remains because a v1 blob
 * written before that change can only be opened this way, and migrating one
 * needs exactly this function.
 */
export async function openVault(
  stored: StoredVault,
  passphrase: string,
): Promise<Uint8Array> {
  if (stored.wrapped.v !== 1) {
    throw new Error('this vault is wrapped under a passkey; there is no passphrase to try');
  }
  return unwrapVault(stored.wrapped, passphrase);
}
