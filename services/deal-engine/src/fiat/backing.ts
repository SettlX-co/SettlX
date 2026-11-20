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

/**
 * A balance the bank reported, with what the account was expected to hold
 * when it was reported (two decimals, either sign): a report is compared with
 * the expected balance of its own moment, so money moving after it never
 * shows as a difference.
 */
export interface CustodyReport { balance: string; asOf: string; createdAt: Date; expected: string }

export interface BackingRow {
  bankId: string; bankCode: string; currency: string; token: string | null;
  /** At the token's full precision; null when the Issuer could not be read now. */
  tokensInCirculation: string | null;
  /** What the account should hold now, to the cent; null when the Issuer could not be read now. */
  expectedNow: string | null;
  /** Set when the Issuer could not be read now: the figures of now are missing, the last report is not. */
  unavailable?: true;
  reported: { balance: string; asOf: string; reportedAt: string; expected: string } | null;
  difference: string | null;          // reported balance − expected when reported, null without a report
}

/** Cents as a two-decimal figure, either sign. */
function signedText(c: bigint): string {
  return c < 0n ? `-${centsText(-c)}` : centsText(c);
}

/** A two-decimal figure, either sign, in cents ("-1.25" -> -125n). */
function signedCents(s: string): bigint {
  const t = String(s).trim();
  return t.startsWith('-') ? -moneyToBase(t.slice(1), 2) : moneyToBase(t, 2);
}

/** Base units at the token's full precision: 998000n, 6 -> "0.998000". */
function unitsText(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const one = 10n ** BigInt(decimals);
  const frac = decimals > 0 ? `.${(abs % one).toString().padStart(decimals, '0')}` : '';
  return `${neg ? '-' : ''}${abs / one}${frac}`;
}

/** The row with this report as its latest: the difference is the report's balance less what was expected when it was made. */
export function withReport(row: BackingRow, report: CustodyReport | null): BackingRow {
  if (!report) return { ...row, reported: null, difference: null };
  const balance = moneyToBase(report.balance, 2);
  const expected = signedCents(report.expected);
  return {
    ...row,
    reported: { balance: centsText(balance), asOf: report.asOf, reportedAt: new Date(report.createdAt).toISOString(), expected: signedText(expected) },
    difference: signedText(balance - expected),
  };
}

/**
 * One bank's and currency's line of the backing check, as the bank desk
 * shows it: the tokens in circulation (null when the Issuer could not be
 * read: the row is then marked unavailable), what the account should hold
 * now, the last report and its difference.
 */
export function backingRow(i: {
  bankId: string; bankCode: string; currency: string; token: string | null; decimals: number;
  tokensInCirculation: bigint | null; arrivals: CustodyArrival[]; orders: CustodyOrder[];
  report: CustodyReport | null;
}): BackingRow {
  const head = { bankId: i.bankId, bankCode: i.bankCode, currency: i.currency, token: i.token };
  if (i.tokensInCirculation === null) {
    return withReport({ ...head, tokensInCirculation: null, expectedNow: null, unavailable: true, reported: null, difference: null }, i.report);
  }
  // Whole cents by construction (each arrival's amount, each order's net),
  // cut toward zero all the same.
  const expected = expectedCustody(i.tokensInCirculation, i.arrivals, i.orders) / centUnit(i.decimals);
  return withReport({
    ...head, tokensInCirculation: unitsText(i.tokensInCirculation, i.decimals), expectedNow: signedText(expected),
    reported: null, difference: null,
  }, i.report);
}
