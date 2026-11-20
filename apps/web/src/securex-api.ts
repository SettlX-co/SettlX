/**
 * The SecureX relay, over the API.
 *
 * The platform holds `REGISTRAR_ROLE` and pays for the transactions; a
 * counterparty's browser holds only its own signing key. So creating,
 * activating and releasing all go through `deal-engine`, and the only thing
 * that crosses this boundary in the signing direction is a signature the
 * escrow will check on chain anyway.
 *
 * Funding is deliberately absent. `DealEscrow.fund` pulls with
 * `transferFrom(msg.sender, ...)`, so it must be sent by the account holding
 * the tokens -- the buyer's own client, with its own key. A relay for it
 * would mean the platform holding the buyer's funds first, which is the thing
 * the escrow exists to prevent.
 */

import { reportUnauthorized } from './api';

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // Same reason as vault-client.ts: this module has its own fetch wrapper,
    // so without this a dead session on a relay route never reached the
    // handler that falls the app back to Login.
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

export interface SecurexConfig { chainId: number; escrow: string; token: string }

/** Chain id and addresses. Enough to build typed data; no keys. */
export function securexConfig(): Promise<SecurexConfig> {
  return api<SecurexConfig>('/v1/securex/config');
}

export interface CreateDealBody {
  /**
   * No `dealId`. The server derives it from the database row it creates, so a
   * client cannot choose one -- and therefore cannot collide with another
   * tenant's deal or squat an id somebody else is about to use.
   */
  buyer: string; seller: string; platform: string;
  total: string; deadline: string; contentHash: string;
  commitments: [string, string, string];
  /** base64. Opaque to the platform, which is not a holder of the deal key. */
  content: string;
  /** What the Deals screen shows. Not what the escrow moves. */
  reference?: string;
  assetDescription?: string;
  displayAmount?: string;
}

export interface CreatedDeal {
  txHash: string;
  /** The chain id the server derived. Use this for activate and release. */
  dealId: string;
  /** The `deals` row, so the app's own screens can find it. */
  dealRowId: string;
  /**
   * The money, as the SERVER decided it, in token base units as strings.
   * `toFund` is `total + buffer` -- what `fund` will pull -- and the client
   * approves exactly that rather than recomputing ten per cent itself and
   * drifting from the escrow by a unit.
   */
  total: string;
  buffer: string;
  fee: string;
  toFund: string;
}

export function relayCreate(body: CreateDealBody): Promise<CreatedDeal> {
  return api('/v1/securex/deals', { method: 'POST', body: JSON.stringify(body) });
}

export function relayActivate(dealId: string, nonce: string, sigs: string[]): Promise<{ txHash: string }> {
  return api(`/v1/securex/deals/${dealId}/activate`, {
    method: 'POST', body: JSON.stringify({ nonce, sigs }),
  });
}

export function relayRelease(
  dealId: string, to: string, amount: string, nonce: string, sigs: string[],
): Promise<{ txHash: string }> {
  return api(`/v1/securex/deals/${dealId}/release`, {
    method: 'POST', body: JSON.stringify({ to, amount, nonce, sigs }),
  });
}

export interface DealView {
  buyer: string; seller: string; platform: string; token: string;
  total: string; released: string; deadline: string;
  state: string; contentHash: string;
}

export function readDeal(dealId: string): Promise<DealView> {
  return api<DealView>(`/v1/securex/deals/${dealId}`);
}
