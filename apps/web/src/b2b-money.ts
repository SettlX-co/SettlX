/**
 * The purchase form's arithmetic, in whole cents: amounts are money with at most two decimals (the server's own
 * pattern), so the margin a trader sees as they type is exact, never a float. The server checks again in base units.
 */
const MONEY = /^\d+(\.\d{1,2})?$/;

export function cents(v: string): bigint | null {
  const s = v.trim();
  if (!MONEY.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
}

export function centsText(c: bigint): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

/**
 * Each sale milestone's tranche, as the escrow splits the total: its percentage rounded down, the last one the rest.
 * Null when a percentage is not a whole number, so the preview is unavailable rather than a throw. It is an estimate:
 * the server rounds in base units and decides.
 */
export function saleTranchesCents(total: string, ms: Array<{ seq: number; pct: number }>): Map<number, bigint> | null {
  if (!ms.every((m) => Number.isInteger(m.pct))) return null;
  const t = cents(String(total).replace(/(\.\d{2})\d+$/, '$1')) ?? 0n;
  const sorted = [...ms].sort((a, b) => a.seq - b.seq);
  const out = new Map<number, bigint>();
  let used = 0n;
  sorted.forEach((m, i) => {
    const share = i < sorted.length - 1 ? (t * BigInt(m.pct)) / 100n : t - used;
    used += share;
    out.set(m.seq, share);
  });
  return out;
}
