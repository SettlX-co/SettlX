import { signRequest } from '@settlx/shared';
import { secretOrUndefined } from '../../secrets';

/**
 * The deal-engine's side of services/cosigner: one signed POST, one answer.
 *
 *   RAILS_COSIGNER_URL       where the co-signer listens (scheme, host, port)
 *   RAILS_COSIGNER_HMAC_KEY  the shared request key, hex, at least 32 bytes (a secret)
 *
 * Never retried here: a co-signer that signed and then failed to answer
 * would otherwise be asked again, and every signature it gives counts
 * against its own limits. The reserve pass plans again next time instead.
 */

/** The co-signer said no: its policy, not a fault. Carries its reason. */
export class CosignerRefused extends Error {}

const KEY = 'RAILS_COSIGNER_HMAC_KEY';

export async function cosignerPost<T>(path: string, body: object, env: Record<string, string | undefined> = process.env): Promise<T> {
  const base = env.RAILS_COSIGNER_URL;
  // The live key comes through the secrets provider (file, command or env); a test passes its own env.
  const key = env === process.env ? secretOrUndefined(KEY) : env[KEY];
  if (!base || !key) throw new Error('RAILS_COSIGNER_URL and RAILS_COSIGNER_HMAC_KEY are required');
  if (!/^([0-9a-fA-F]{2}){32,}$/.test(key)) throw new Error('RAILS_COSIGNER_HMAC_KEY must be at least 32 bytes of hex');
  // The MAC covers the request target exactly as the server receives it.
  const url = new URL(base.replace(/\/+$/, '') + path);
  const target = url.pathname + url.search;
  const s = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signRequest(Buffer.from(key, 'hex'), 'POST', target, s) },
    body: s,
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await r.json().catch(() => ({}))) as { error?: unknown };
  const why = typeof json?.error === 'string' ? json.error.slice(0, 200) : '';
  if (r.status === 403) throw new CosignerRefused(why || 'refused');
  if (!r.ok) throw new Error(`cosigner ${path}: HTTP ${r.status}${why ? `: ${why}` : ''}`);
  return json as T;
}
