import { and, asc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../../db/client';
import type { BitcoinCreditState } from './deposits';
import type { SeenPayment } from './deposit-progress';
import type { BitcoinPaymentRecord } from './payments';
import { toPayment, toSweep } from './store';
import type { SweepRecord } from './sweep';

/** What the screens read of the Bitcoin rail's tables (deposit-progress.ts, funding-view.ts, operator-view.ts). Selects only: every write is store.ts's. */

/** The payments recorded for each deposit, oldest first. A deposit nothing was seen on is not in the map. */
export async function paymentsOfDeposits(network: string, depositIds: string[]): Promise<Map<string, SeenPayment[]>> {
  const out = new Map<string, SeenPayment[]>();
  if (!depositIds.length) return out;
  const c = schema.bitcoinDepositCredits;
  const rows = await db.select({
    depositId: c.depositId, txid: c.txid, vout: c.vout, sats: c.sats, state: c.state, blockHeight: c.blockHeight,
    lastSeenTip: c.lastSeenTip, firstSeenAt: c.createdAt,
  }).from(c).where(and(eq(c.network, network), inArray(c.depositId, depositIds))).orderBy(asc(c.createdAt), asc(c.txid), asc(c.vout));
  for (const { depositId, state, ...r } of rows) {
    out.set(depositId!, [...(out.get(depositId!) ?? []), { ...r, state: state as BitcoinCreditState }]);
  }
  return out;
}

/** The tip of the last deposit pass; null before the first. */
export async function lastDepositTip(network: string): Promise<number | null> {
  const [r] = await db.select({ block: schema.railCursors.block }).from(schema.railCursors)
    .where(eq(schema.railCursors.name, `bitcoin:${network}`)).limit(1);
  return r?.block ?? null;
}

/** The payment records of these redemption references, by reference. */
export async function paymentsByRef(refs: string[]): Promise<Map<string, BitcoinPaymentRecord>> {
  if (!refs.length) return new Map();
  const p = schema.bitcoinPayments;
  return new Map((await db.select().from(p).where(inArray(p.redemptionRef, refs))).map((r) => [r.redemptionRef, toPayment(r)]));
}

/**
 * Payouts taken as sent whose Bitcoin payment is not confirmed: signed or broadcast, off the chain after it confirmed, or given
 * up without its row having been moved. In none of the stuck or held rows, so an operator would not see them anywhere else.
 */
export async function unconfirmedPayouts(network: string) {
  const p = schema.bitcoinPayments;
  const w = schema.securexWithdrawals;
  const rows = await db.select({ payment: p, withdrawal: w }).from(p).innerJoin(w, eq(w.redemptionRef, p.redemptionRef))
    .where(and(
      eq(p.network, network), inArray(w.status, ['PAID', 'BURNED']),
      inArray(p.state, ['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY', 'ABANDONED_CONFLICTED']),
    )).orderBy(asc(p.createdAt));
  return rows.map((r) => ({ payment: toPayment(r.payment), withdrawal: r.withdrawal }));
}

/** The network's open sweep (one at most), and when it was planned. */
export async function openSweepRow(network: string): Promise<(SweepRecord & { createdAt: Date }) | null> {
  const s = schema.bitcoinSweeps;
  const [r] = await db.select().from(s).where(and(eq(s.network, network), inArray(s.state, ['PLANNED', 'BROADCAST']))).limit(1);
  return r ? { ...toSweep(r), createdAt: r.createdAt } : null;
}
