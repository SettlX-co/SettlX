import { centUnit, centsText, moneyToBase } from './amounts';

/**
 * The backing check (platform modes part C, spec section 4): per bank and
 * currency, the tokens in circulation under the bank's origin on the Issuer,
 * what the bank's custody account should therefore hold, the balance the
 * bank's operator last reported, and the difference.
 *
 * Every token of a currency's mirror issued under a bank's origin was issued
 * against money at that bank: an arrival's amount less 0.2%, or a returned
 * wire order issued again. Every one burned under it left the bank as a wire
 * order's net (or stayed as its fee). So the custody account holds the
 * tokens in circulation plus what the bank keeps beyond them, which the
 * database tells: the fees, arrivals not issued yet, unmatched wires not
 * returned, and wire orders whose burn is done but whose net has not left
 * (a dust order, never wired) or came back.
 */

/** An arrival as the backing check reads it; amounts in the token's base units. */
export interface CustodyArrival { status: 'CONFIRMED' | 'UNMATCHED' | 'RETURNED'; amount: bigint; issued: bigint | null; issuedAt: Date | null }

/** A wire order as the backing check reads it; amounts in the token's base units. */
export interface CustodyOrder { status: 'QUEUED' | 'SENT' | 'RETURNED' | 'HELD'; gross: bigint; net: bigint; burnedAt: Date | null; reissuedAt: Date | null }

/**
 * What the bank's custody account should hold for one currency: the tokens in
 * circulation under its origin, plus what it holds beyond them.
 */
export function expectedCustody(backing: bigint, arrivals: CustodyArrival[], orders: CustodyOrder[]): bigint {
  let out = backing;
  for (const a of arrivals) {
    if (a.status === 'UNMATCHED') out += a.amount;
    if (a.status === 'CONFIRMED') out += a.issuedAt ? a.amount - (a.issued ?? 0n) : a.amount;
  }
  for (const o of orders) {
    // Sent: its net left the account (nothing, for dust kept as fee).
    if (o.status === 'SENT') out -= o.net;
    // Burned and not issued back yet: the backing is short of its gross. A
    // sent order is never issued back (a re-issue left from an earlier
    // attempt is that attempt's); a returned one is, once, after its burn.
    // Returned before its burn, neither has happened: its tokens are still
    // in the hot wallet, in the backing.
    if (o.burnedAt && (o.status === 'SENT' || (o.status === 'RETURNED' && !o.reissuedAt))) out += o.gross;
  }
  return out;
}

export interface BackingRow {
  bankId: string; bankCode: string; currency: string; token: string | null;
  tokensInCirculation: string; expectedCustody: string;
  reported: { balance: string; asOf: string; reportedAt: string } | null;
  difference: string | null;          // reported − expected, null without a report
}

/**
 * One bank's and currency's line of the backing check, as the bank desk
 * shows it: two-decimal figures, and the difference as the reported balance
 * less the expected one (null until the bank reports).
 */
export function backingRow(i: {
  bankId: string; bankCode: string; currency: string; token: string | null; decimals: number;
  tokensInCirculation: bigint; arrivals: CustodyArrival[]; orders: CustodyOrder[];
  report: { balance: string; asOf: string; createdAt: Date } | null;
}): BackingRow {
  const cent = centUnit(i.decimals);
  // Whole cents, cut toward zero: the expected figure is whole cents by
  // construction (each arrival's amount, each order's net); the tokens in
  // circulation are not (an arrival issues its amount less 0.2%).
  const cents = (units: bigint) => units / cent;
  const signed = (c: bigint) => (c < 0n ? `-${centsText(-c)}` : centsText(c));
  const expected = cents(expectedCustody(i.tokensInCirculation, i.arrivals, i.orders));
  const reported = i.report ? moneyToBase(i.report.balance, 2) : null;
  return {
    bankId: i.bankId, bankCode: i.bankCode, currency: i.currency, token: i.token,
    tokensInCirculation: signed(cents(i.tokensInCirculation)),
    expectedCustody: signed(expected),
    reported: i.report
      ? { balance: centsText(reported!), asOf: i.report.asOf, reportedAt: new Date(i.report.createdAt).toISOString() }
      : null,
    difference: reported === null ? null : signed(reported - expected),
  };
}
