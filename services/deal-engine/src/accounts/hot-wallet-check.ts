/**
 * The global map's "hot wallet equals accounts" check (server.ts). The USDC mirror's hot wallet holds every
 * account's balance (accounts/ledger.ts), plus money in it that is no account's: public payouts collected and not
 * burned yet (rails/public-payouts.ts) with back-to-back suppliers' wallet payouts (b2b/writers.ts), and sale
 * money a back-to-back split held on its link because a supplier row was left unpaid (b2b/split.ts;
 * deal.repository.ts b2bHeldInHotWallet). `difference` is what the wallet holds beyond all of that: negative is a
 * shortfall.
 */
export function hotWalletAgainstAccounts(i: { inHot: bigint; accounts: bigint; publicInFlight: bigint; b2bHeld: bigint })
  : { equal: boolean; difference: bigint } {
  const difference = i.inHot - i.accounts - i.publicInFlight - i.b2bHeld;
  return { equal: difference === 0n, difference };
}
