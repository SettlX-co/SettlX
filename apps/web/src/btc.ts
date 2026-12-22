/**
 * Amounts in BTC, by whole satoshis: nothing here goes through a float, which
 * loses digits a payment needs. The API sends them as decimal strings (six
 * decimals on SecureX, up to eight on Bitcoin); they are always written with a
 * point and never grouped, the form every Bitcoin wallet takes when pasted.
 */

const BTC_DECIMALS = 8;
/** SecureX counts BTC by 100 satoshis: a price has six decimals at most. */
const SATS_PER_UNIT = 100n;
const PRICE_DECIMALS = 6;
/** The least a common wallet agrees to send, in satoshis (the network's own floor is a few hundred). */
const LEAST_SENDABLE = 1_000n;

/** A decimal amount in satoshis; null when it is not one, or is finer than a satoshi. */
export function btcSats(v: string): bigint | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v.trim());
  if (!m) return null;
  const frac = (m[3] ?? '').replace(/0+$/, '');
  if (frac.length > BTC_DECIMALS) return null;
  const sats = BigInt(m[2] + frac.padEnd(BTC_DECIMALS, '0'));
  return m[1] ? -sats : sats;
}

/** Satoshis as BTC, trailing zeros trimmed. */
function btcOf(sats: bigint): string {
  const digits = (sats < 0n ? -sats : sats).toString().padStart(BTC_DECIMALS + 1, '0');
  const frac = digits.slice(-BTC_DECIMALS).replace(/0+$/, '');
  return `${sats < 0n ? '-' : ''}${digits.slice(0, -BTC_DECIMALS)}${frac ? `.${frac}` : ''}`;
}

/** An amount in BTC for the screen, without its currency. What is not an amount is returned as it came. */
export function fmtBtc(v: string): string {
  const sats = btcSats(v);
  return sats === null ? v : btcOf(sats);
}

/** Amounts in BTC added up. */
export function addBtc(amounts: string[]): string {
  return btcOf(amounts.reduce((s, a) => s + (btcSats(a) ?? 0n), 0n));
}

/** More than zero, read from the digits: for an amount in any currency. */
export function isPositive(v: string): boolean {
  return /[1-9]/.test(v) && !v.trim().startsWith('-');
}

/** What is wrong with a BTC price as typed, or null: the server takes digits and up to six decimals. */
export function btcAmountProblem(v: string): 'INVALID' | 'DECIMALS' | null {
  const m = /^\d+(?:\.(\d+))?$/.exec(v.trim());
  if (!m || !isPositive(v)) return 'INVALID';
  return (m[1] ?? '').length > PRICE_DECIMALS ? 'DECIMALS' : null;
}

/**
 * Each milestone's amount, by its number, as the escrow pays it: every share
 * rounded down to a unit and the last taking the rest. While a draft's
 * milestones do not add up to 100%, each shows its share.
 */
export function btcTranches(total: string, milestones: Array<{ seq: number; pct: number }>): Map<number, string> {
  const units = (btcSats(total) ?? 0n) / SATS_PER_UNIT;
  const sorted = [...milestones].sort((a, b) => a.seq - b.seq);
  const whole = sorted.reduce((s, m) => s + m.pct, 0) === 100;
  let left = units;
  return new Map(sorted.map((m, i) => {
    const share = whole && i === sorted.length - 1 ? left : (units * BigInt(m.pct)) / 100n;
    left -= share;
    return [m.seq, btcOf(share * SATS_PER_UNIT)];
  }));
}

/**
 * The two fees inside a Bitcoin payout's `fee`: SettlX's transfer fee (`bps`,
 * rounded down to a unit) and what is left, the miner fee quoted for it. Null
 * when the figures do not read as such a payout.
 */
export function btcPayoutParts(p: { gross: string; fee: string }, bps: number): { transferFee: string; minerFee: string } | null {
  const gross = btcSats(p.gross);
  const fee = btcSats(p.fee);
  if (gross === null || fee === null) return null;
  const transfer = ((gross / SATS_PER_UNIT) * BigInt(bps)) / 10_000n * SATS_PER_UNIT;
  return fee < transfer ? null : { transferFee: btcOf(transfer), minerFee: btcOf(fee - transfer) };
}

export interface BtcToPay {
  address: string;
  /** What to send, in BTC. */
  amount: string;
  /** The same in satoshis, digits only. */
  sats: string;
  /** The API's payment link, only when it says this very address and amount. */
  uri: string | null;
  /** A part has arrived already: this is what is left to send. */
  rest: boolean;
}

/**
 * What the buyer sends to a Bitcoin deposit address now: the amount asked, or
 * what is left of it once a part has arrived (never less than a wallet can
 * send). The link is the API's own, which is for the whole amount.
 */
export function btcToPay(d: { address: string; amount: string; received: string; paymentRequest?: string }): BtcToPay {
  const asked = btcSats(d.amount) ?? 0n;
  const received = btcSats(d.received) ?? 0n;
  const rest = received > 0n;
  const left = asked - received;
  const sats = !rest ? asked : left < LEAST_SENDABLE ? LEAST_SENDABLE : left;
  const amount = btcOf(sats);
  const uri = !rest && d.paymentRequest === `bitcoin:${d.address}?amount=${amount}` ? d.paymentRequest : null;
  return { address: d.address, amount, sats: sats.toString(), uri, rest };
}
