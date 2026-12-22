import { ethers } from 'ethers';
import { isBtcDeal } from '../modes-guards';
import { trancheOf } from '../securex/actions';
import {
  AMOUNT_FORMAT, MARGIN_NEGATIVE, MILESTONES_MISMATCH, SALE_CURRENCY, SALE_NOT_LINKABLE, SUPPLIER_CURRENCY, SUPPLIER_INVALID,
  TRADER_REQUIRED, type B2bRefusal,
} from './refusals';

/** Money as POST /v1/deals takes it: digits, at most two decimals, no sign or exponent. */
export const MONEY_RE = /^\d+(\.\d{1,2})?$/;
/**
 * The escrow takes the whole fee from the 10% guaranty fund at activation, and refuses to create a deal whose fee
 * is above its buffer (DealEscrow.create). A sale's base fee plus its back-to-back fee stays within it.
 */
export const B2B_FEE_CAP_BPS = 1000;

export interface SaleForPurchase {
  state: string; settlementChain: string | null; buyerId: string | null; sellerId: string | null;
  rail: string; currency: string | null; totalAmount: string; feeBps: number;
  /** A purchase deal is never a sale: its seller may be a trader too (spec §1: SettlX's own account is one). */
  b2bRole?: string | null;
  milestones: Array<{ seq: number; pct: number; title: string }>;
}
export interface SupplierForPurchase { userId: string; rails: 'FIAT' | 'CRYPTO' | 'BOTH'; currencies: string[] }
export interface PurchaseLine { seq: number; title: string; amount: string; base: bigint; pct: number }
type Lines = { ok: true; lines: PurchaseLine[]; total: string } | { ok: false; refusal: B2bRefusal };

/** Whole percentages for display only, adding up to 100 (largest remainder); every money figure reads tranche_amount. */
export function pctsFromAmounts(amounts: bigint[]): number[] {
  const total = amounts.reduce((s, a) => s + a, 0n);
  if (total === 0n) return amounts.map(() => 0);
  const floors = amounts.map((a) => Number((a * 100n) / total));
  const rest = amounts.map((a, i) => ({ i, r: (a * 100n) % total }));
  let left = 100 - floors.reduce((s, p) => s + p, 0);
  for (const { i } of rest.sort((x, y) => (y.r > x.r ? 1 : y.r < x.r ? -1 : x.i - y.i))) {
    if (left <= 0) break;
    floors[i]++;
    left--;
  }
  return floors;
}

/** The amounts, one per sale milestone, each above 0 and at most the sale's tranche for that seq (base units). */
export function checkAmounts(sale: SaleForPurchase, amounts: unknown, decimals: number): Lines {
  if (!Array.isArray(amounts)) return { ok: false, refusal: MILESTONES_MISMATCH };
  const want = new Map(sale.milestones.map((m) => [m.seq, m]));
  const seen = new Set<number>();
  for (const a of amounts) {
    const seq = Number((a as any)?.seq);
    if (!want.has(seq) || seen.has(seq)) return { ok: false, refusal: MILESTONES_MISMATCH };
    seen.add(seq);
  }
  if (seen.size !== want.size) return { ok: false, refusal: MILESTONES_MISMATCH };
  if (amounts.some((a) => typeof (a as any)?.amount !== 'string' || !MONEY_RE.test((a as any).amount))) {
    return { ok: false, refusal: AMOUNT_FORMAT };
  }
  const total = ethers.parseUnits(String(sale.totalAmount), decimals);
  const sorted = [...(amounts as Array<{ seq: number; amount: string }>)].sort((x, y) => Number(x.seq) - Number(y.seq));
  const bases = sorted.map((a) => ethers.parseUnits(a.amount, decimals));
  for (let i = 0; i < sorted.length; i++) {
    const tranche = trancheOf(sale, total, Number(sorted[i].seq));
    if (bases[i] <= 0n || bases[i] > tranche) return { ok: false, refusal: MARGIN_NEGATIVE };
  }
  const pcts = pctsFromAmounts(bases);
  const lines = sorted.map((a, i) => ({
    seq: Number(a.seq), title: want.get(Number(a.seq))!.title, amount: a.amount, base: bases[i], pct: pcts[i],
  }));
  // Two decimals, as the deal's own total is stored (numeric(20,2)).
  const sum = bases.reduce((s, b) => s + b, 0n);
  return { ok: true, lines, total: toCents(sum, decimals) };
}

/** A base-unit sum of amounts that each had at most two decimals, as money with exactly two. */
function toCents(v: bigint, decimals: number): string {
  const s = ethers.formatUnits(v, decimals);
  const [w, f = ''] = s.split('.');
  return `${w}.${(f + '00').slice(0, 2)}`;
}

/**
 * Whether the sale's seller may buy for it now from this supplier, with these amounts (spec §2, in its order).
 * `callerId` is the sale's seller (the route answers 404 to anyone else before asking this).
 */
export function checkPurchase(i: {
  sale: SaleForPurchase; hasLiveLink: boolean; callerIsTrader: boolean; callerId: string;
  supplier: SupplierForPurchase | null; amounts: unknown; decimals: number;
}): Lines {
  if (i.sale.state !== 'PROPOSED' || i.sale.settlementChain !== 'securex' || i.hasLiveLink || i.sale.b2bRole === 'PURCHASE') {
    return { ok: false, refusal: SALE_NOT_LINKABLE };
  }
  if (!i.callerIsTrader) return { ok: false, refusal: TRADER_REQUIRED };
  if (isBtcDeal(i.sale)) return { ok: false, refusal: SALE_CURRENCY };
  if (!i.supplier || i.supplier.userId === i.sale.buyerId || i.supplier.userId === i.callerId) return { ok: false, refusal: SUPPLIER_INVALID };
  const lines = checkAmounts(i.sale, i.amounts, i.decimals);
  if (!lines.ok) return lines;
  if (i.sale.rail === 'FIAT') {
    const fiat = i.supplier.rails === 'FIAT' || i.supplier.rails === 'BOTH';
    if (!fiat || !i.sale.currency || !i.supplier.currencies.includes(i.sale.currency)) return { ok: false, refusal: SUPPLIER_CURRENCY };
  }
  return lines;
}

/** The back-to-back fee a sale takes when linked: the setting, within what the guaranty fund leaves after the base fee. */
export function b2bFeeFor(settingBps: number, baseFeeBps: number): number {
  return Math.max(0, Math.min(settingBps, B2B_FEE_CAP_BPS - baseFeeBps));
}

/**
 * A sale's two fee lines for display: the base deal fee and the back-to-back fee, from the stored total by integer
 * arithmetic in seven-decimal units (the precision the fee columns were displayed in). Rounded down, as the escrow does.
 */
export function feeLines(totalAmount: string, feeBps: number, b2bFeeBps: number): { feeAmount: string; b2bFeeAmount: string } {
  const total = ethers.parseUnits(String(totalAmount), 7);
  const of = (bps: number) => ethers.formatUnits((total * BigInt(bps)) / 10_000n, 7);
  return { feeAmount: of(feeBps - b2bFeeBps), b2bFeeAmount: of(b2bFeeBps) };
}
