/**
 * Erasing closed SecureX deals.
 *
 * A deal is erased once it is closed on the escrow (Settled or Refunded),
 * nothing is left on either party's deal address, no withdrawal is still
 * running, no wire the bank confirmed is still to be issued to it, nothing is
 * owed on its inspections, guaranty-fund top-ups or back-to-back supplier
 * payouts, and a short grace period has passed so the parties see the end.
 * A back-to-back purchase has no escrow: b2b/eraser.ts erases it, on the
 * same guard. A deal loan does not block erasure once paid in: the loan and
 * its repayments are SettlX's receivable and stay, pointing at the blanked
 * deal row.
 *
 * On the chain first: SettlX's seat and one party attest they destroyed
 * their share -- two of three, so the escrow marks the deal Shredded -- and
 * the record is purged, which blanks its parties and amounts. The party's
 * attestation is the one they signed with their last withdrawal; without it
 * the deal waits. Then in SettlX's own database (`eraseDeal`).
 *
 * Every step is safe to repeat: an attestation already made, a purge already
 * done, are skipped by reading the escrow again.
 */

const ZERO = '0x0000000000000000000000000000000000000000';
const CLOSED = ['Settled', 'Refunded', 'Shredded'];

/**
 * The last line logged for each deal the eraser leaves, so a deal's reason is
 * said when it changes, not on every pass (one every 15 seconds would be
 * thousands of identical lines a day for one stuck deal). In memory: a
 * restart says each reason once more. Per deal, one line for why it waits,
 * and one for each attestation that was skipped, until it goes through.
 */
const toldWhy = new Map<string, Map<string, string>>();

/** What the erasers read of a deal's inspection orders, guaranty-fund top-ups, back-to-back pair and loans. */
export interface OwedBeforeErase {
  orders: Array<{ status: string; refundDue: string | null; refundPaidAt: Date | null }>;
  topUps: Array<{ status: string }>;
  /** The deal's back-to-back supplier payouts, from either side of the pair (b2b/): one still DUE is money owed. */
  supplierPayouts?: Array<{ status: string }>;
  /**
   * The deal's back-to-back links, every state, from either side (b2b/): `held` (base units) is collected money a
   * split still owes the supplier or the trader. A sale waits while any link of it is there: its purchase is erased
   * first and takes the link with it, so the purchase's compliance record still reads the pair (a sale erased first
   * would delete the link and the payout rows that record is taken from).
   */
  links?: Array<{ side: 'SALE' | 'PURCHASE'; state: string; held: string }>;
  /**
   * The trader's address on the pair's sale, its seller's deal key, is not closed yet: the deal's own if it is a
   * sale, its sale's if it is a purchase whose link is not cancelled. A collection from it may still be split, or
   * be collected and not yet split: the link, the payout rows and the trader's credit are still to come.
   */
  saleAddressOpen?: boolean;
  /** The deal's loans, every status (loans/): one ACCEPTED may be claimed and paid in at any moment. */
  loans?: Array<{ status: string }>;
}

/** Where a top-up stands once nothing more will happen to it. */
const TOP_UP_SETTLED = ['DONE', 'FAILED', 'VOID'];
/** Where an inspection order stands once nothing more will happen to it, but a refund. */
const ORDER_ENDED = ['CLOSED', 'CANCELLED'];

/**
 * Why the deal must wait on its inspections, top-ups or back-to-back supplier
 * payouts, or null. Erasing deletes the orders, the top-ups, the pair's link
 * and its payout rows (eraseDeal), and with them what is owed: an order still
 * to be inspected or reported, a cancellation's refund SettlX has not paid, a
 * top-up whose account debit is not yet settled or reversed, a supplier
 * payout not paid, money a split holds, a pair whose sale could still be
 * collected, a sale whose purchase is not erased yet. A loan accepted and not
 * paid in yet waits too: its disbursement needs the deal address erasing
 * deletes.
 */
export function owedBeforeErase(x: OwedBeforeErase): string | null {
  // A disbursement claimed between the eraser's look and the erase would lose track of its deal address (deal loans §4).
  if ((x.loans ?? []).some((l) => l.status === 'ACCEPTED')) return 'a loan on the deal is accepted and not paid in yet';
  if (x.supplierPayouts?.some((p) => p.status === 'DUE')) return 'a back-to-back supplier payout is still due';
  if (x.links?.some((l) => BigInt(l.held) > 0n)) return 'money is held on the back-to-back link for the supplier or the trader';
  if (x.saleAddressOpen) return "the back-to-back sale's trader address is still open";
  if (x.links?.some((l) => l.side === 'SALE')) return 'its back-to-back purchase is not erased yet';
  if (x.topUps.some((t) => !TOP_UP_SETTLED.includes(t.status))) return 'a guaranty-fund top-up is not settled';
  if (x.orders.some((o) => !ORDER_ENDED.includes(o.status))) return 'an inspection order is still open';
  if (x.orders.some((o) => o.status === 'CANCELLED' && o.refundDue !== null && Number(o.refundDue) > 0 && !o.refundPaidAt)) {
    return "a cancelled inspection's refund is not paid";
  }
  return null;
}

export interface OnChainDeal {
  state: string;
  buyer: string;
  seller: string;
}

export interface EraserDeps {
  /** `privacy` PUBLIC: a public deal keeps everything and is skipped before anything on chain. */
  candidates(): Promise<Array<{ id: string; closedAt: Date; privacy?: string | null }>>;
  readDeal(dealId: string): Promise<OnChainDeal>;
  balance(address: string): Promise<bigint>;
  pendingWithdrawals(dealId: string): Promise<number>;
  /**
   * Wires the bank confirmed for the deal whose tokens are not issued yet
   * (fiat_arrivals CONFIRMED, issued_at null): money owed to the buyer's
   * deal address that no balance shows yet.
   */
  unissuedArrivals(dealId: string): Promise<number>;
  /** The deal's inspection orders, guaranty-fund top-ups and back-to-back pair (owedBeforeErase). */
  owedBeforeErase(dealId: string): Promise<OwedBeforeErase>;
  /** A party's signed attestation, kept from their withdrawal. */
  partyAttestation(dealId: string): Promise<{ nonce: bigint; signature: string } | null>;
  /** SettlX's seat's attestation, signed now. */
  platformAttestation(dealId: string): Promise<{ nonce: bigint; signature: string }>;
  attest(dealId: string, nonce: bigint, signature: string): Promise<void>;
  purge(dealId: string): Promise<void>;
  erase(dealId: string): Promise<void>;
  graceMs: number;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

export async function eraseClosedDeals(d: EraserDeps): Promise<{ erased: number }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  let erased = 0;
  // Why each deal it leaves waits is said once, then again only when the
  // reason changes: a deal that never goes must not look like one the eraser
  // never saw. Reasons only, never an address, an amount or a signature.
  const tell = (id: string, line: string, detail?: unknown, about = 'why') => {
    const told = toldWhy.get(id) ?? new Map<string, string>();
    toldWhy.set(id, told);
    if (told.get(about) === line) return;
    told.set(about, line);
    if (detail === undefined) log(line); else log(line, detail);
  };
  const waits = (id: string, reason: string) => tell(id, `deal ${id}: not erased yet: ${reason}`);
  for (const c of await d.candidates()) {
    // Platform modes, part A: a public deal is never shredded, on chain or
    // here. Skipped first, and silently: it waits on nothing. eraseDeal
    // refuses it again as the last line.
    if (c.privacy === 'PUBLIC') continue;
    if (now() - c.closedAt.getTime() < d.graceMs) { waits(c.id, 'within the grace period'); continue; }
    try {
      let on = await d.readDeal(c.id);
      if (!CLOSED.includes(on.state)) { waits(c.id, 'not closed on the escrow'); continue; }
      if ((await d.pendingWithdrawals(c.id)) > 0) { waits(c.id, 'a withdrawal is still running'); continue; }
      // A confirmed wire not issued yet is money on its way to a deal
      // address: neither the escrow nor the deal's keys may go before it lands.
      if ((await d.unissuedArrivals(c.id)) > 0) { waits(c.id, 'a confirmed wire is not issued yet'); continue; }
      // Retried each pass: the deal goes once the order is closed, the refund recorded, the top-up settled.
      const owed = owedBeforeErase(await d.owedBeforeErase(c.id));
      if (owed) { waits(c.id, owed); continue; }
      if (on.buyer !== ZERO) {
        // Not purged yet: nothing may be left to withdraw.
        if ((await d.balance(on.buyer)) > 0n || (await d.balance(on.seller)) > 0n) { waits(c.id, 'money is left on a deal address'); continue; }
        if (on.state !== 'Shredded') {
          const party = await d.partyAttestation(c.id);
          if (!party) { tell(c.id, `deal ${c.id}: closed, waiting for a party's attestation to erase it`); continue; }
          const platform = await d.platformAttestation(c.id);
          for (const a of [platform, party]) {
            // Already attested is fine; re-reading the escrow decides.
            const about = `attestation ${a.nonce}`;
            try {
              await d.attest(c.id, a.nonce, a.signature);
              toldWhy.get(c.id)?.delete(about);
            } catch (e) { tell(c.id, `deal ${c.id}: attestation skipped`, String(e), about); }
          }
          on = await d.readDeal(c.id);
          if (on.state !== 'Shredded') {
            tell(c.id, `deal ${c.id}: attestations did not shred it; will retry`);
            continue;
          }
        }
        await d.purge(c.id);
      }
      await d.erase(c.id);
      toldWhy.delete(c.id);
      erased++;
      log(`deal ${c.id}: erased`);
    } catch (e) {
      log(`deal ${c.id}: erase failed, will retry`, String(e));
    }
  }
  return { erased };
}
