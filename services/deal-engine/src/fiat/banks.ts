import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import { isBtcDeal } from '../modes-guards';

/**
 * Partner banks (platform modes part C). Each fiat currency is held by one
 * bank; a fiat deal is stamped with its currency's bank at creation. A bank's
 * operators are the operators of the institution named by its code.
 */
export interface BankPartner {
  id: string; code: string; name: string; accountHolder: string; accountNumber: string;
  bic: string | null; bankName: string; active: boolean; createdAt: Date;
}

export interface FiatCurrencyRow { code: string; bankId: string; token: string | null }

/** The Issuer origin a bank's wires are booked under. */
export function bankOrigin(code: string): string {
  return ethers.id(`bank:${code}`);
}

/** May this session act for this bank (confirm arrivals, send wires, report custody)? */
export function mayActForBank(caller: { role?: string; institution?: string }, bank: { code: string; active: boolean }): boolean {
  return caller.role === 'OPERATOR' && bank.active && caller.institution === bank.code;
}

/** The codes a new fiat deal may be in: a token deployed and its bank active. */
export function offeredCurrencies(rows: FiatCurrencyRow[], banks: Array<{ id: string; active: boolean }>): string[] {
  const active = new Set(banks.filter((b) => b.active).map((b) => b.id));
  return rows.filter((r) => !!r.token && active.has(r.bankId)).map((r) => r.code).sort();
}

/**
 * Why a code may not be a fiat currency at all, or null: BTC is Bitcoin's (its
 * mBTC mirror is recorded as SECUREX_BTC_TOKEN, never as a fiat_currencies
 * row), so a fiat row named BTC would collide with it: a deal "in BTC" would
 * resolve to that row's token and bank, and a fiat mirror deployed for it
 * would be a second mBTC. Refused when listing, moving or removing, and by
 * the fiat token script.
 */
export function reservedCurrencyRefusal(code: string): string | null {
  return code === BTC.code
    ? `${code} is Bitcoin's (the mBTC mirror, SECUREX_BTC_TOKEN), not a fiat currency: it cannot be listed or held by a bank`
    : null;
}

/**
 * Why a listed currency may not be taken off the list, or null when it may.
 * Its mirror token is written once: removing and re-adding the currency would
 * forget it and let a second mirror be deployed, so a currency with a token
 * stays listed.
 */
export function currencyRemovalRefusal(code: string, c: { inUse: boolean; token: string | null }): string | null {
  if (c.token) return `${code} has its mirror token ${c.token}: a currency with a mirror token stays listed`;
  if (c.inUse) return `a deal that is not over is in ${code}: it can be removed once those deals are over`;
  return null;
}

/**
 * A fiat deal whose currency has no mirror token recorded: a deal created
 * before part C (no bank, funded in 'USDC'), or a currency listed without
 * one. Refused rather than run in the USDC mirror by default. So is a BTC
 * deal while no Bitcoin rail runs, or one that is not public.
 */
export class CurrencyTokenMissingError extends Error {
  /** Thrown out of a route, it is answered 409 with the message and this code (error-reply.ts): a refusal, not a 500. */
  readonly statusCode = 409;
  readonly code = 'CURRENCY_TOKEN_MISSING';
  constructor(readonly currency: string | null) {
    super(currency === BTC.code
      ? 'this BTC deal cannot settle on SecureX: only a public one does, while the Bitcoin rail of its network runs here'
      : currency
      ? `no mirror token is recorded for ${currency}: this fiat deal cannot settle on SecureX`
      : 'this fiat deal has no currency: it cannot settle on SecureX');
    this.name = 'CurrencyTokenMissingError';
  }
}

/**
 * null: the deployment's USDC mirror (a crypto deal in USD). A fiat deal: its
 * currency's token; a public BTC deal: the mBTC mirror of the Bitcoin rail
 * of its own chain, while it runs (`btcMirror`); or CurrencyTokenMissingError, never the USDC mirror.
 */
export async function dealTokenOf(
  deal: { rail?: string | null; currency?: string | null; privacy?: string | null; chain?: string | null },
  tokenOfCurrency: (code: string) => Promise<string | null>,
  btcMirror: (chain: string | null) => string | null = () => null,
): Promise<string | null> {
  if (isBtcDeal(deal)) {
    const mirror = deal.privacy === 'PUBLIC' ? btcMirror(deal.chain ?? null) : null;
    if (!mirror) throw new CurrencyTokenMissingError(BTC.code);
    return mirror;
  }
  if (deal.rail !== 'FIAT') return null;
  if (!deal.currency) throw new CurrencyTokenMissingError(null);
  const token = await tokenOfCurrency(deal.currency);
  if (!token) throw new CurrencyTokenMissingError(deal.currency);
  return token;
}
