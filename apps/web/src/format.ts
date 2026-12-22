import { fmtBtc } from './btc';

/**
 * Stellar asset balances come back from the API as fixed 7-decimal strings
 * (e.g. "18450.0000000") — every other amount in the app (deal totals,
 * invoices) is shown to 2 decimals, so a raw treasury balance was both
 * inconsistent AND long enough to overflow a 4-column KPI tile at text-3xl.
 */
export function fmtMoney(raw: string | number, maxDecimals = 2): string {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(n)) return String(raw);
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: maxDecimals });
}

/** An amount in its own currency: BTC by its digits (btc.ts), any other as `fmtMoney` shows it. */
export function fmtAmount(raw: string, currency: string | null | undefined, maxDecimals = 2): string {
  return currency === 'BTC' ? fmtBtc(raw) : fmtMoney(raw, maxDecimals);
}
