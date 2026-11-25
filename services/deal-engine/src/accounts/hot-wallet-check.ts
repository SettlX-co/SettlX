/**
 * The global map's "hot wallet equals accounts" check (server.ts). The USDC mirror's hot wallet holds every
 * account's balance (accounts/ledger.ts), plus money in it that is no account's: public payouts collected and not
 * burned yet (rails/public-payouts.ts) with back-to-back suppliers' wallet payouts (b2b/writers.ts), and sale
 * money a back-to-back split held on its link because a supplier row was left unpaid (b2b/split.ts;
 * deal.repository.ts b2bHeldInHotWallet), and deal loan repayments taken from an account or a collection and not
 * moved to the lender wallet yet (loans/transfers.ts; loans/store.ts loanTransfersInFlight), and what was collected
 * from a financed deal's buyer and waits, recorded nowhere, on a loan not seen delivered (loans/waiting.ts).
 * `difference` is what the wallet holds beyond all of that: negative is a shortfall.
 */
export function hotWalletAgainstAccounts(i: {
  inHot: bigint; accounts: bigint; publicInFlight: bigint; b2bHeld: bigint; loansInFlight: bigint; loanReturnsWaiting: bigint;
}): { equal: boolean; difference: bigint } {
  const difference = i.inHot - i.accounts - i.publicInFlight - i.b2bHeld - i.loansInFlight - i.loanReturnsWaiting;
  return { equal: difference === 0n, difference };
}
