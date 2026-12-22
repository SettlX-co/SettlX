/**
 * A deal's amount as text, and the figures derived from it.
 *
 * deals.total_amount is a numeric with no scale of its own since migration
 * 0046, so what is written is what is read back: the form is fixed here, and
 * every write goes through canonicalDealAmount. USD and fiat keep exactly
 * the form the numeric(20,2) column gave them ("100" reads "100.00"): the
 * parties signed documents that carry it. BTC takes up to one mBTC unit
 * (6 decimals, 100 satoshis).
 *
 * The USD and fiat figures below are the floating-point expressions the
 * routes always used, kept as they are so no figure moves. A BTC figure is
 * worked out in whole units, as the escrow works it out (securex/actions.ts
 * amountsOf, trancheOf), so what is shown is what is paid.
 */
import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import { isBtcDeal } from './modes-guards';
import { trancheOf } from './securex/actions';

type InCurrency = { rail?: string | null; currency?: string | null };

/** The whole digits total_amount takes: numeric(20,2)'s, and the CHECK of migration 0046. */
const MAX_WHOLE_DIGITS = 18;

/** An amount a deal cannot be written with. Out of a route it is a 400 with the sentence. */
export class DealAmountError extends Error {
  readonly statusCode = 400;
}

/** The one form `raw` is stored in for a deal in this currency; throws DealAmountError rather than round. */
export function canonicalDealAmount(raw: string, deal: InCurrency): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!m) throw new DealAmountError('the amount must be a plain amount, like 1250.50');
  const btc = isBtcDeal(deal);
  const decimals = btc ? BTC.mirrorDecimals : 2;
  const [, w, f = ''] = m;
  if (f.length > decimals) throw new DealAmountError(`the amount takes at most ${decimals} decimals${btc ? ' in BTC' : ''}`);
  const whole = w.replace(/^0+(?=\d)/, '');
  if (whole.length > MAX_WHOLE_DIGITS) throw new DealAmountError('the amount is too large');
  return `${whole}.${(btc ? f.replace(/0+$/, '') : f).padEnd(2, '0')}`;
}

const units = (amount: string) => ethers.parseUnits(amount, BTC.mirrorDecimals);

/** mBTC units in the form a BTC deal amount is stored in. */
function btcText(v: bigint): string {
  const s = v.toString().padStart(BTC.mirrorDecimals + 1, '0');
  return canonicalDealAmount(`${s.slice(0, -BTC.mirrorDecimals)}.${s.slice(-BTC.mirrorDecimals)}`, { currency: BTC.code });
}

/** An amount with seven decimals, as the fee and fund columns hold it. */
function sevenDecimals(v: bigint): string {
  const s = v.toString().padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}

/** `bps` of a deal's total (its fee, its guaranty fund), with seven decimals. */
export function dealFee(total: string | number, bps: number, deal: InCurrency): string {
  if (!isBtcDeal(deal)) return ((Number(total) * bps) / 10_000).toFixed(7);
  return sevenDecimals(((units(String(total)) * BigInt(bps)) / 10_000n) * 10n);
}

/** Amounts of a deal added up, with seven decimals. */
export function dealSum(amounts: Array<string | number>, deal: InCurrency): string {
  if (!isBtcDeal(deal)) return amounts.reduce<number>((s, a) => s + Number(a), 0).toFixed(7);
  return sevenDecimals(amounts.reduce<bigint>((s, a) => s + ethers.parseUnits(String(a), 7), 0n));
}

/**
 * Each milestone's amount as the documents show it, by seq. For BTC, the
 * escrow's own split: every share rounded down to a unit and the last taking
 * the rest, so they add up to the total. While a draft's milestones do not
 * add up to 100% there is no rest to give, and each shows its share.
 */
export function trancheTexts(total: string | number, milestones: Array<{ seq: number; pct: number }>, deal: InCurrency): Map<number, string> {
  if (!isBtcDeal(deal)) return new Map(milestones.map((m) => [m.seq, ((m.pct / 100) * Number(total)).toFixed(2)]));
  const all = units(String(total));
  const whole = milestones.reduce((s, m) => s + m.pct, 0) === 100;
  return new Map(milestones.map((m) => [
    m.seq, btcText(whole ? trancheOf({ milestones: milestones.map((x) => ({ seq: x.seq, pct: x.pct })) }, all, m.seq) : (all * BigInt(m.pct)) / 100n),
  ]));
}

/** 110% of an invoiced amount: the insured value a document suggests (CIF/CIP convention). */
export function insuredSuggestion(amount: string, currency: string): string {
  if (currency !== BTC.code) return (Number(amount) * 1.1).toFixed(2);
  return btcText((units(amount) * 110n) / 100n);
}
