import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import type { BitcoinAdapter } from './adapter';
import { bitcoinDepositProgress, type BitcoinDepositProgress } from './deposit-progress';
import { btcDecimal } from './fees';
import { bitcoinDeadlines, type BtcDepositFacts } from './funding-view';
import { ChainProofs, bitcoinPaymentView, bitcoinSweepView, type BitcoinPaymentView, type BitcoinSweepView, type Proofs } from './operator-view';
import { lastDepositTip, openSweepRow, paymentsByRef, paymentsOfDeposits, uncreditedPayments, unconfirmedPayouts } from './read-store';

/** What the routes send of the Bitcoin rail, read from its tables: the thin part between server.ts and the views. */

/** A deposit intent on a Bitcoin network, as deal.repository.ts reads it. */
export interface BitcoinIntentRow { id: string; network: string | null; accountRef: string; createdAt: Date; status: string; quotedNet: string }

/** A deal's Bitcoin deposits with what was seen on each, in the order given. */
export async function bitcoinDepositFacts(network: string, rows: BitcoinIntentRow[]): Promise<BtcDepositFacts[]> {
  const mine = rows.filter((r) => r.network === network);
  const seen = await paymentsOfDeposits(network, mine.map((r) => r.id));
  return mine.map((r) => ({
    id: r.id, network, address: r.accountRef, openedAt: new Date(r.createdAt), closed: r.status === 'EXPIRED',
    net: ethers.parseUnits(String(r.quotedNet), BTC.mirrorDecimals), payments: seen.get(r.id) ?? [],
  }));
}

export type BitcoinDepositView = BitcoinDepositProgress & { payBy: string; creditUntil: string };

/** One deposit's progress, and its deadlines. `adapter`: the network's rail, null when it does not run here. */
export async function bitcoinDepositView(row: BitcoinIntentRow, adapter: BitcoinAdapter | null): Promise<BitcoinDepositView> {
  const network = row.network!;
  const [[d], tip] = await Promise.all([bitcoinDepositFacts(network, [row]), lastDepositTip(network)]);
  const { payBy, creditUntil } = bitcoinDeadlines(d.openedAt);
  return {
    ...bitcoinDepositProgress({
      payments: d.payments, tip, need: adapter?.configured() ? adapter.railConfig().confirmations : null, openedAt: d.openedAt, closed: d.closed, now: new Date(),
    }),
    payBy: payBy.toISOString(), creditUntil: creditUntil.toISOString(),
  };
}

/** The chain's proofs, kept a minute for the life of the process. */
const proofs = new ChainProofs();
const proofsOf = (a: BitcoinAdapter): Proofs => proofs.on(a.network, a.railConfig().confirmations, () => a.chain());

type PayoutRow = { id: string; status: string; network: string; redemptionRef: string };

/** Each payout's Bitcoin payment by the payout's id; null for one nothing was planned for yet. */
export async function bitcoinPaymentsOf(rows: PayoutRow[], rails: BitcoinAdapter[]): Promise<Map<string, BitcoinPaymentView | null>> {
  const records = await paymentsByRef(rows.map((w) => w.redemptionRef));
  const asked = new Map(rails.map((a) => [a.network, proofsOf(a)]));
  return new Map(await Promise.all(rows.map(async (w) => {
    const r = records.get(w.redemptionRef);
    return [w.id, r ? await bitcoinPaymentView(r, w, asked.get(w.network) ?? null) : null] as const;
  })));
}

/** The payouts sent and not confirmed on a rail, with their payments. */
export async function bitcoinUnconfirmedOf(a: BitcoinAdapter) {
  const p = proofsOf(a);
  return Promise.all((await unconfirmedPayouts(a.network)).map(async ({ payment, withdrawal }) => ({
    withdrawal, payment: await bitcoinPaymentView(payment, withdrawal, p),
  })));
}

/** The most the operators' list of uncredited payments shows of a rail: anyone can send dust to an address. */
const UNCREDITED_SHOWN = 100;

/** The payments of a rail that came and are not credited, in BTC, each with its deal. */
export async function bitcoinUncreditedOf(network: string) {
  const { total, rows } = await uncreditedPayments(network, UNCREDITED_SHOWN);
  return { total, rows: rows.map(({ sats, seenAt, ...r }) => ({ ...r, network, amount: btcDecimal(sats), seenAt: seenAt.toISOString() })) };
}

/** The open sweep of a rail: none, or the one. */
export async function bitcoinSweepsOf(a: BitcoinAdapter): Promise<BitcoinSweepView[]> {
  const s = await openSweepRow(a.network);
  return s ? [await bitcoinSweepView(s, proofsOf(a))] : [];
}
