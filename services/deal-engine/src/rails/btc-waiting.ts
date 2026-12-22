import type { Payability } from './bitcoin/adapter';

type Party = 'SELLER' | 'BUYER';

/** Money of a BTC deal's party that no fault of theirs holds: too small for the miner fee of now, or no fee to be quoted now. */
export interface HeldAmount { party: Party; amount: bigint; reason: 'MINER_FEE' | 'NO_FEE_QUOTE' }

/**
 * What a public BTC deal owes its parties and has no payout row for (GET /v1/deals/:id/payouts), each amount with what it
 * waits on: still on the party's deal address, or collected into the hot wallet and not recorded (the fee rose in
 * between, rails/public-payouts.ts). `wallet` is only what the stamped wallet itself stops. What can be paid now is in
 * neither: the next pass queues it.
 */
export async function btcAmountsWaiting(
  parties: Array<{ party: Party; wallet: string; holder: string }>,
  d: {
    balance(holder: string): Promise<bigint>;
    /** Every collection from a deal address into the hot wallet, in the deal's token. */
    collected(holder: string): Promise<Array<{ ref: string; amount: bigint }>>;
    /** The collections that have their payout row. */
    recorded: Set<string>;
    payability(wallet: string, gross: bigint): Promise<Payability>;
  },
): Promise<{ wallet: Array<{ party: Party; amount: bigint }>; held: HeldAmount[] }> {
  const wallet: Array<{ party: Party; amount: bigint }> = [];
  const held: HeldAmount[] = [];
  for (const p of parties) {
    // The collections first: one made between the two reads is then on the address, or in neither for this answer, never in both.
    const unrecorded = (await d.collected(p.holder)).filter((t) => !d.recorded.has(t.ref)).map((t) => t.amount);
    for (const amount of [await d.balance(p.holder), ...unrecorded]) {
      if (amount <= 0n) continue;
      const why = await d.payability(p.wallet, amount);
      if (why === 'WALLET') wallet.push({ party: p.party, amount });
      else if (why !== 'PAYABLE') held.push({ party: p.party, amount, reason: why });
    }
  }
  return { wallet, held };
}
