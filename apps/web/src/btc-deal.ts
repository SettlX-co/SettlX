/**
 * A deal in BTC, as the creation form sees it: when BTC is offered, what
 * changing to it does to the form, and what the form then sends. A BTC deal is
 * public, on crypto, in BTC from end to end, on a Bitcoin network only.
 */

export const BTC_CODE = 'BTC';

/** Whether a deal is in BTC (a crypto deal in dollars has no `currency`). */
export function isBtcDeal(deal: { rail?: string | null; currency?: string | null }): boolean {
  return deal.rail !== 'FIAT' && deal.currency === BTC_CODE;
}

/** The Bitcoin networks this deployment settles deals on, as my profile says; none when no Bitcoin rail runs. */
export function btcChains(profile: { chainsByCurrency?: Partial<Record<string, string[]>> } | null): string[] {
  return profile?.chainsByCurrency?.[BTC_CODE] ?? [];
}

const onCrypto = (rails: string | null | undefined) => rails === 'CRYPTO' || rails === 'BOTH';

/** Whether BTC is on the list of currencies. `sellerRails` is left out until a seller is chosen. */
export function btcOffered({ mode, rails, sellerRails, chains }: {
  mode?: string; rails?: string | null; sellerRails?: string | null; chains: string[];
}): boolean {
  return mode === 'PUBLIC' && chains.length > 0 && onCrypto(rails) && (sellerRails === undefined || onCrypto(sellerRails));
}

/**
 * The form once its funding currency is `to`. An amount is never carried
 * between BTC and another currency: 100 dollars must not become 100 bitcoin.
 */
export function pickFundingCurrency<F extends { fundingCurrency: string; payoutCurrency: string; totalAmount: string }>(form: F, to: F['fundingCurrency']): F {
  if (to === form.fundingCurrency) return form;
  if (to === BTC_CODE) return { ...form, fundingCurrency: to, payoutCurrency: to, totalAmount: '' };
  if (form.fundingCurrency === BTC_CODE) return { ...form, fundingCurrency: to, payoutCurrency: 'USDC', totalAmount: '' };
  return { ...form, fundingCurrency: to };
}

/** What makes a new deal one in BTC. It names no funding or payout currency: the server stamps BTC on both. */
export function btcCreateFields(chain: string, refundWallet: string) {
  return { rail: 'CRYPTO' as const, currency: BTC_CODE, chain, buyerRefundWallet: refundWallet.trim() };
}
