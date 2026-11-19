/**
 * Erasing closed SecureX deals.
 *
 * A deal is erased once it is closed on the escrow (Settled or Refunded),
 * nothing is left on either party's deal address, no withdrawal is still
 * running, no wire the bank confirmed is still to be issued to it, nothing is
 * owed on its inspections or guaranty-fund top-ups, and a short grace period
 * has passed so the parties see the end.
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

/** What the eraser reads of a deal's inspection orders and guaranty-fund top-ups. */
export interface InspectionsAndTopUps {
  orders: Array<{ status: string; refundDue: string | null; refundPaidAt: Date | null }>;
  topUps: Array<{ status: string }>;
}

/** Where a top-up stands once nothing more will happen to it. */
const TOP_UP_SETTLED = ['DONE', 'FAILED', 'VOID'];
/** Where an inspection order stands once nothing more will happen to it, but a refund. */
const ORDER_ENDED = ['CLOSED', 'CANCELLED'];

/**
 * Why the deal must wait on its inspections or top-ups, or null. Erasing
 * deletes the orders and the top-ups (eraseDeal), and with them what is owed:
 * an order still to be inspected or reported, a cancellation's refund SettlX
 * has not paid, a top-up whose account debit is not yet settled or reversed.
 */
export function owedOnInspectionsOrTopUps(x: InspectionsAndTopUps): string | null {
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
  /** The deal's inspection orders and guaranty-fund top-ups (owedOnInspectionsOrTopUps). */
  inspectionsAndTopUps(dealId: string): Promise<InspectionsAndTopUps>;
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
      const owed = owedOnInspectionsOrTopUps(await d.inspectionsAndTopUps(c.id));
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
