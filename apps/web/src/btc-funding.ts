import type { BitcoinFunding, BitcoinUncredited } from './api';
import { addBtc } from './btc';

/**
 * What the buyer of a deal in BTC is shown. The server works out the step from
 * every deposit of the deal and every payment it has seen (rails/bitcoin/
 * funding-view.ts); what it cannot know is a payment that left the buyer's
 * wallet and that Bitcoin does not show yet. The buyer says so, and the mark is
 * kept in this browser, per address and amount: the address is not shown again,
 * so the same payment is not made twice, and the rest of a payment made in
 * parts has a mark of its own.
 */
export type SentMarks = Record<string, number>;
type Pay = NonNullable<BitcoinFunding['pay']>;

const keyOf = (pay: Pay) => `${pay.depositId}:${pay.sats}`;
/** Longer than any address is watched for a payment in time. */
const KEEP_MS = 31 * 86_400_000;

export interface BtcScreen {
  /** `none`: the deal has what it needs. `marked`: the buyer said this payment left. `wait`: seen, nothing more to send. */
  show: 'none' | 'open' | 'new_address' | 'pay' | 'marked' | 'wait';
  pay: Pay | null;
  /** The deposit to follow live: one with a payment on its way, or whose first payment was said to have left. */
  follow: string | null;
  /** When the buyer said it left. */
  sentAt?: number;
}

export function btcScreen(f: BitcoinFunding, marks: SentMarks, now: number): BtcScreen {
  if (f.step !== 'pay' || !f.pay) return { show: f.step === 'funded' ? 'none' : f.step === 'pay' ? 'open' : f.step, pay: null, follow: f.following };
  const sentAt = marks[keyOf(f.pay)];
  if (sentAt !== undefined) return { show: 'marked', pay: f.pay, follow: f.following ?? (f.pay.rest ? null : f.pay.depositId), sentAt };
  // On a page left open the answer can be older than the limit it names.
  if (now >= Date.parse(f.pay.payBy)) return { show: 'new_address', pay: null, follow: f.following };
  return { show: 'pay', pay: f.pay, follow: f.following };
}

export function markSent(marks: SentMarks, pay: Pay, now: number): SentMarks {
  const kept = Object.fromEntries(Object.entries(marks).filter(([, at]) => now - at < KEEP_MS));
  return { ...kept, [keyOf(pay)]: now };
}

export function unmark(marks: SentMarks, pay: Pay): SentMarks {
  const { [keyOf(pay)]: _gone, ...rest } = marks;
  return rest;
}

/** What of the bitcoin sent for a deal neither counts nor comes back by itself, in BTC; null when that is not known. */
export function uncountedTotal(u: BitcoinUncredited | null | undefined): string | null {
  return u ? addBtc([...u.late, ...u.tooSmall].map((p) => p.amount)) : null;
}

/** The server's payment link, only when it says the very address and amount on the screen. */
export function safeLink(pay: Pay): string | null {
  return pay.paymentRequest === `bitcoin:${pay.address}?amount=${pay.amount}` ? pay.paymentRequest : null;
}
