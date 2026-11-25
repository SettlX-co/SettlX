/**
 * Money collected into the hot wallet from a financed deal's buyer that waits
 * on its loan (loans/repay.ts): the loan's own transfer is not seen on the
 * buyer's deal address, so the collection is neither credited to an account
 * (secure) nor refunded or repaid (public). It is no account's money while it
 * waits: the bridge map's "hot wallet equals accounts" check counts it, and
 * says so (server.ts, accounts/hot-wallet-check.ts).
 */
export interface WaitingDeps {
  /** The open deal keys (repo.openSecurexDealKeys): a waiting buyer's address is never closed. */
  keys: ReadonlyArray<{ deal_id: string; subject_id: string; buyer_id: string | null; public_key_jwk: unknown }>;
  /** Deals whose loan is owed and not seen delivered (loans/store.ts dealsWithUndeliveredLoans). */
  undelivered: ReadonlySet<string>;
  addressOf(jwk: unknown): string | null;
  /** Every transfer from `address` into the hot wallet. */
  collectedFrom(address: string): Promise<Array<{ ref: string; amount: bigint }>>;
  /** Which refs are recorded: an account's DEAL_RETURN, a public payout row, or a loan repayment. */
  recordedAmong(refs: string[]): Promise<Set<string>>;
}

export async function returnsWaitingOnLoans(d: WaitingDeps): Promise<{ amount: bigint; transfers: number }> {
  let amount = 0n;
  let transfers = 0;
  const seen = new Set<string>();
  for (const k of d.keys) {
    if (!d.undelivered.has(k.deal_id) || k.subject_id !== k.buyer_id) continue;
    const address = d.addressOf(k.public_key_jwk);
    if (!address || seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    const collected = await d.collectedFrom(address);
    if (!collected.length) continue;
    const recorded = await d.recordedAmong(collected.map((t) => t.ref));
    for (const t of collected) {
      if (recorded.has(t.ref)) continue;
      amount += t.amount;
      transfers++;
    }
  }
  return { amount, transfers };
}
