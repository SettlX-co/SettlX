import { ethers } from 'ethers';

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
