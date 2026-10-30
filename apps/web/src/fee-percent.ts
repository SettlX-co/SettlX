/**
 * A deal fee typed as a percentage ("1", "0.25", "1,5") in basis points, or
 * null when it is not a number the server will take: digits with at most two
 * decimals, within the server's bounds (`minBps`..`maxBps`, from GET
 * /v1/admin/fees).
 */
export function bpsOfPercent(percent: string, minBps: number, maxBps: number): number | null {
  const v = percent.trim().replace(',', '.');
  if (!/^\d+(\.\d{0,2})?$/.test(v)) return null;
  const bps = Math.round(Number(v) * 100);
  return bps >= minBps && bps <= maxBps ? bps : null;
}
