import { signRequest } from '@settlx/shared';
import { secretOrUndefined } from '../../secrets';

/**
 * The deal-engine's side of services/cosigner: one signed POST, one answer.
 *
 *   RAILS_COSIGNER_URL         where the co-signer listens: an origin only (scheme, host, port)
 *   RAILS_COSIGNER_HMAC_KEY    the shared request key, hex, at least 32 bytes (a secret)
 *   RAILS_COSIGNER_TIMEOUT_MS  how long to wait for an answer (default COSIGNER_TIMEOUT_MS)
 *
 * Never retried here: a co-signer that signed and then failed to answer
 * would otherwise be asked again, and every signature it gives counts
 * against its own limits. The reserve pass plans again next time instead.
 * A Sepolia signature that did come back is stored with its move before it
 * is broadcast and re-broadcast from there (runner.ts), never asked for
 * twice; one lost with its answer (a timeout after the co-signer signed)
 * stays counted until spent (runbook §9.3).
 */

/** The co-signer said no: its policy, not a fault. Carries its reason. */
export class CosignerRefused extends Error {}

const KEY = 'RAILS_COSIGNER_HMAC_KEY';

/**
 * Longer than the co-signer can take: its chain reads time out at 15 s each
 * (services/cosigner RPC_TIMEOUT_MS) and a Stellar request makes up to four.
 * Giving up earlier would abandon a signature it was about to give.
 */
export const COSIGNER_TIMEOUT_MS = 75_000;

/** The co-signer's origin. The MAC covers the path the server sees, so a path prefix here could never verify. */
function originOf(base: string): string {
  let u: URL | null = null;
  try { u = new URL(base); } catch { /* reported below */ }
  if (!u || !/^https?:$/.test(u.protocol) || u.pathname !== '/' || u.search || u.hash || base.includes('?') || base.includes('#')) {
    throw new Error('RAILS_COSIGNER_URL must be an origin only, like https://cosigner.internal:8443 (no path, query or fragment)');
  }
  return u.origin;
}

function timeoutOf(raw: string | undefined): number {
  if (raw === undefined) return COSIGNER_TIMEOUT_MS;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0) throw new Error(`RAILS_COSIGNER_TIMEOUT_MS=${raw} is not a number of milliseconds`);
  return ms;
}

export async function cosignerPost<T>(path: string, body: object, env: Record<string, string | undefined> = process.env): Promise<T> {
  const base = env.RAILS_COSIGNER_URL;
  // The live key comes through the secrets provider (file, command or env); a test passes its own env.
  const key = env === process.env ? secretOrUndefined(KEY) : env[KEY];
  if (!base || !key) throw new Error('RAILS_COSIGNER_URL and RAILS_COSIGNER_HMAC_KEY are required');
  if (!/^([0-9a-fA-F]{2}){32,}$/.test(key)) throw new Error('RAILS_COSIGNER_HMAC_KEY must be at least 32 bytes of hex');
  const url = new URL(path, originOf(base));
  const timeout = timeoutOf(env.RAILS_COSIGNER_TIMEOUT_MS);
  // The MAC covers the request target exactly as the server receives it.
  const target = url.pathname + url.search;
  const s = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signRequest(Buffer.from(key, 'hex'), 'POST', target, s) },
    body: s,
    signal: AbortSignal.timeout(timeout),
  });
  const json = (await r.json().catch(() => ({}))) as { error?: unknown };
  const why = typeof json?.error === 'string' ? json.error.slice(0, 200) : '';
  if (r.status === 403) throw new CosignerRefused(why || 'refused');
  if (!r.ok) throw new Error(`cosigner ${path}: HTTP ${r.status}${why ? `: ${why}` : ''}`);
  return json as T;
}
