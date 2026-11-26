import { ethers } from 'ethers';
import { displayToBase, trancheOf } from '../securex/actions';
import { decidingOrder, type GateOrder } from '../inspections/release-gate';
import { feeLines } from './purchase';

/**
 * What each party sees of a pair (spec §3). The end buyer: that the sale is back-to-back and its two fee lines.
 * The supplier: their purchase, whether it is covered, and per milestone the sale's status and inspection outcome,
 * never a sale amount, name or id. The trader and SettlX: both deals, the margins, the supplier's payouts.
 */
export type Viewer = 'BUYER' | 'SELLER' | 'SETTLX' | 'OTHER';
export type SaleStatus = 'WAITING' | 'RELEASED' | 'PAID' | 'REFUNDED';

export interface LinkRead {
  link: { id: string; saleDealId: string; purchaseDealId: string; traderId: string; state: string; supplierChannel: string | null };
  sale: {
    id: string; state: string; totalAmount: string; privacy: string; rail: string; chain: string | null;
    milestones: Array<{ seq: number; pct: number; state: string }>;
  };
  purchase: { id: string; state: string; milestones: Array<{ seq: number; state: string; trancheAmount: string | null }> };
  /** `ref` and `paidAt` are for the compliance record (compliance/record.ts); no view returns them. */
  payouts: Array<{ seq: number; amount: string; status: string; channel: string; ref?: string | null; paidAt?: Date | null }>;
}

export function saleStatusOf(seq: number, read: LinkRead): SaleStatus {
  if (read.purchase.milestones.find((m) => m.seq === seq)?.state === 'REFUNDED') return 'REFUNDED';
  const payout = read.payouts.find((p) => p.seq === seq);
  if (payout?.status === 'PAID') return 'PAID';
  if (payout || read.sale.milestones.find((m) => m.seq === seq)?.state === 'RELEASED') return 'RELEASED';
  return 'WAITING';
}

/** The outcome per milestone of the inspection that governs its release (release-gate.ts decidingOrder), null when it has none. Orders oldest first. */
export function verdictsOf(orders: ReadonlyArray<GateOrder & { milestoneSeq: number }>): Map<number, string | null> {
  const out = new Map<number, string | null>();
  for (const seq of new Set(orders.map((o) => o.milestoneSeq))) {
    out.set(seq, decidingOrder(orders.filter((o) => o.milestoneSeq === seq))?.verdict ?? null);
  }
  return out;
}

/** Null when the sale's percentages do not add up to 100 (trancheOf throws): the trader's view degrades instead of failing. */
function margins(read: LinkRead, decimals: number) {
  try { return marginsOf(read, decimals); } catch { return null; }
}

function marginsOf(read: LinkRead, decimals: number) {
  const total = ethers.parseUnits(String(read.sale.totalAmount), decimals);
  return read.sale.milestones.map((m) => {
    const sale = trancheOf(read.sale, total, m.seq);
    const stored = read.purchase.milestones.find((p) => p.seq === m.seq)?.trancheAmount;
    const purchase = stored ? displayToBase(String(stored), decimals) : 0n;
    return { seq: m.seq, sale: ethers.formatUnits(sale, decimals), purchase: ethers.formatUnits(purchase, decimals), margin: ethers.formatUnits(sale - purchase, decimals) };
  });
}

const payoutsOf = (read: LinkRead, decimals: number) =>
  read.payouts.map((p) => ({ seq: p.seq, amount: ethers.formatUnits(BigInt(p.amount), decimals), status: p.status, channel: p.channel }));

export function b2bExtras(i: {
  deal: { id: string; b2bRole: string | null; totalAmount: string; feeBps: number; b2bFeeBps: number };
  viewer: Viewer; read: LinkRead | null; decimals: number; verdicts: Map<number, string | null>;
}): { fee: { feeAmount: string; b2bFeeAmount: string }; backToBack: boolean; b2b?: Record<string, unknown> } {
  const fee = feeLines(String(i.deal.totalAmount), Number(i.deal.feeBps), Number(i.deal.b2bFeeBps ?? 0));
  const backToBack = i.deal.b2bRole === 'SALE';
  const r = i.read;
  if (!r) return { fee, backToBack };
  const insider = i.viewer === 'SETTLX' || (i.deal.b2bRole === 'SALE' ? i.viewer === 'SELLER' : i.viewer === 'BUYER');
  if (i.deal.b2bRole === 'SALE') {
    if (!insider) return { fee, backToBack };
    return {
      fee, backToBack,
      b2b: {
        side: 'SALE', purchaseDealId: r.link.purchaseDealId, purchaseState: r.purchase.state, linkState: r.link.state,
        supplierChannel: r.link.supplierChannel, margins: margins(r, i.decimals), payouts: payoutsOf(r, i.decimals),
      },
    };
  }
  if (i.deal.b2bRole !== 'PURCHASE') return { fee, backToBack };
  const covered = r.sale.state === 'ACTIVE' || r.sale.state === 'COMPLETED';
  const requiredChain = r.sale.privacy === 'PUBLIC' && r.sale.rail === 'CRYPTO' ? r.sale.chain : null;
  const supplierPart = {
    side: 'PURCHASE', covered, requiredChain, supplierChannel: r.link.supplierChannel,
    milestones: r.purchase.milestones.map((m) => ({ seq: m.seq, saleStatus: saleStatusOf(m.seq, r), inspectionOutcome: i.verdicts.get(m.seq) ?? null })),
    payouts: payoutsOf(r, i.decimals),
  };
  if (!insider) return { fee, backToBack, ...(i.viewer === 'SELLER' ? { b2b: supplierPart } : {}) };
  return { fee, backToBack, b2b: { ...supplierPart, saleDealId: r.link.saleDealId, saleState: r.sale.state, margins: margins(r, i.decimals) } };
}

/** The trader's payouts on a back-to-back sale would tell the end buyer the supplier's price: hidden from them only. */
export function hidesSellerMoney(viewer: Viewer | null, b2bRole: string | null | undefined): boolean {
  return viewer === 'BUYER' && b2bRole === 'SALE';
}

/**
 * A deal row as `viewer` may read it (GET /v1/deals/:id, the deals list). The end buyer of a back-to-back sale is not
 * given where the trader is paid: on a public crypto sale they could watch that wallet on its public chain and read
 * the supplier's price from each payout, the tranche less the carve-out (final review I2). Everyone else, and every
 * other deal, is unchanged.
 */
export function dealForViewer<T extends { b2bRole?: string | null }>(deal: T, viewer: Viewer | null): T {
  if (!hidesSellerMoney(viewer, deal.b2bRole)) return deal;
  const { sellerPayoutWallet: _wallet, sellerBankAccountId: _account, ...rest } = deal as T & { sellerPayoutWallet?: unknown; sellerBankAccountId?: unknown };
  return rest as T;
}

/**
 * Where a money event about `party` is written. The seller of a back-to-back sale is the trader, and the trader's
 * amounts in the sale's history would tell its end buyer the supplier's price (tranche minus the trader's part): those
 * go to the platform log, naming the sale. Everything else stays on its deal (spec 2026-11-26 D16).
 */
export function moneyAuditTarget(dealId: string, b2bRole: string | null | undefined, party: string): { dealId: string | null; extra: { saleDealId?: string } } {
  return b2bRole === 'SALE' && party === 'SELLER' ? { dealId: null, extra: { saleDealId: dealId } } : { dealId, extra: {} };
}
