import { TERMINAL_DEAL_STATES } from '../deal.repository';
import { mayActForBank } from './banks';
import { canonicalBankRef, parseMoney } from './amounts';
import { SYSTEM_SENT, type AccountProblem, type WireStatus } from './payouts';

/**
 * The bank desk's rules (platform modes part C): who confirms an arrival,
 * what an arrival must say, when an unmatched wire may be marked returned,
 * and who marks a wire order sent or returned, when.
 * Pure, so the routes in server.ts only turn a verdict into a reply.
 *
 * Each code is written as `code: 'X'`: error-code-coverage.test.ts reads them
 * from this file.
 */

export type DeskRefusal = { status: number; code: string; error: string };

/** The bank reference already has an arrival: each arrival is confirmed once. */
export const ALREADY_CONFIRMED: DeskRefusal = {
  status: 409, code: 'ARRIVAL_ALREADY_CONFIRMED',
  error: 'an arrival with this bank reference is already recorded: each arrival is confirmed once',
};

/** The caller does not act for this bank: SettlX reads the desk, only the bank's own operators act on it. */
export function notThisBank(bank: { name: string }): DeskRefusal {
  return {
    status: 403, code: 'NOT_THIS_BANK',
    error: `only ${bank.name}'s own operators act on its wires`,
  };
}

/**
 * Why this caller may not confirm an arrival on this deal's expected wire, or
 * null. `closed` says the arrival could no longer reach the deal even though
 * its state is not over yet: the buyer's deal address is closed (`KEY`), so
 * nothing would refund what is issued to it, or the escrow is closed on
 * chain (`ESCROW`), so nothing more funds it.
 */
export function arrivalRefusal(i: {
  caller: { role?: string; institution?: string };
  bank: { code: string; active: boolean; name?: string };
  dealState: string;
  dealErased: boolean;
  closed?: 'KEY' | 'ESCROW' | null;
}): DeskRefusal | null {
  if (!mayActForBank(i.caller, i.bank)) return notThisBank({ name: i.bank.name ?? i.bank.code });
  if (i.dealErased || (TERMINAL_DEAL_STATES as readonly string[]).includes(i.dealState)) {
    return {
      status: 409, code: 'WIRE_NOT_EXPECTED',
      error: 'this deal is over: no wire is expected for it any more; record the wire as unmatched and return it',
    };
  }
  if (i.closed) {
    return {
      status: 409, code: 'WIRE_NOT_EXPECTED',
      error: i.closed === 'KEY'
        ? 'the buyer\'s deal address for this deal is closed: no wire is expected for it any more; record the wire as unmatched and return it'
        : 'this deal\'s escrow is closed: no wire is expected for it any more; record the wire as unmatched and return it',
    };
  }
  return null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BANK_REF_RE = /^[A-Za-z0-9 ._/-]{1,64}$/;

/** A calendar date written YYYY-MM-DD that exists (no 30 February). */
function realDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * What the bank's operator says arrived: the amount, the value date (not
 * after `today`, YYYY-MM-DD), the bank's own transaction reference (in its
 * canonical form) and an optional note.
 */
export function parseArrival(body: unknown, today: string):
  { ok: true; value: { amount: string; valueDate: string; bankRef: string; note?: string } } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const amount = parseMoney(b.amount);
  if (!amount) return { ok: false, error: 'amount: give the amount received, more than zero, with at most two decimals' };
  const valueDate = typeof b.valueDate === 'string' ? b.valueDate.trim() : '';
  if (!realDate(valueDate)) return { ok: false, error: 'value date: give the date the wire was credited, as YYYY-MM-DD' };
  if (valueDate > today) return { ok: false, error: 'value date: a wire cannot be credited after today' };
  // Canonical (fiat/amounts.ts): the unique (bank, reference) cannot be
  // passed twice by typing one transaction two ways.
  const bankRef = typeof b.bankRef === 'string' ? canonicalBankRef(b.bankRef) : '';
  if (!BANK_REF_RE.test(bankRef)) {
    return { ok: false, error: 'bank reference: give the bank\'s own transaction reference, 1 to 64 letters, digits, spaces or . _ / -' };
  }
  let note: string | undefined;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note !== 'string') return { ok: false, error: 'note: a note is text' };
    const n = b.note.trim();
    if (n.length > 300) return { ok: false, error: 'note: a note is at most 300 characters' };
    if (n) note = n;
  }
  return { ok: true, value: { amount, valueDate, bankRef, ...(note ? { note } : {}) } };
}

/** Why this arrival may not be marked returned, or null: only an unmatched wire goes back. */
export function unmatchedReturnRefusal(a: { status: string }): DeskRefusal | null {
  if (a.status === 'UNMATCHED') return null;
  return {
    status: 409, code: 'ARRIVAL_NOT_UNMATCHED',
    error: a.status === 'RETURNED'
      ? 'this wire is already marked returned'
      : 'this arrival was confirmed against a deal: only an unmatched wire is returned from here',
  };
}

type Caller = { role?: string; institution?: string };
type DeskBank = { code: string; name: string; active: boolean };

/**
 * Why this caller may not mark this wire order sent, or null. Only the
 * bank's own operators send its wires, only a queued order is sent, and never
 * to an account that cannot be paid now (the route holds the order first).
 */
export function sentRefusal(i: { caller: Caller; bank: DeskBank; order: { status: WireStatus }; problem: AccountProblem | null }): DeskRefusal | null {
  if (!mayActForBank(i.caller, i.bank)) return notThisBank(i.bank);
  if (i.order.status !== 'QUEUED') {
    return {
      status: 409, code: 'WIRE_ORDER_NOT_QUEUED',
      error: i.order.status === 'HELD'
        ? 'this wire order is held: it waits for its destination account to be verified again'
        : `this wire order is already ${i.order.status === 'SENT' ? 'sent' : 'returned'}: only a queued order is sent`,
    };
  }
  if (i.problem) {
    return {
      status: 409, code: 'WIRE_ORDER_NOT_QUEUED',
      error: 'the destination account changed and waits for SettlX to verify it again: do not send this wire',
    };
  }
  return null;
}

/**
 * Is this order on the bank desk? Every order but dust the system settled
 * itself (never wired, kept as fee: fiat/payouts.ts).
 */
export function deskShows(o: { sentBy: string | null }): boolean {
  return o.sentBy !== SYSTEM_SENT;
}

/**
 * Why this caller may not mark this wire order returned, or null: only a sent
 * order comes back, and never dust the system settled (it was never wired).
 */
export function returnedRefusal(i: { caller: Caller; bank: DeskBank; order: { status: WireStatus; sentBy?: string | null } }): DeskRefusal | null {
  if (!mayActForBank(i.caller, i.bank)) return notThisBank(i.bank);
  if (i.order.sentBy === SYSTEM_SENT) {
    return { status: 409, code: 'WIRE_ORDER_NOT_SENT', error: 'this order was never wired: its amount, under a cent, is kept as the fee' };
  }
  if (i.order.status !== 'SENT') {
    return {
      status: 409, code: 'WIRE_ORDER_NOT_SENT',
      error: i.order.status === 'RETURNED' || i.order.status === 'HELD'
        ? 'this wire order is already marked returned'
        : 'this wire order is not sent: only a sent wire comes back',
    };
  }
  return null;
}

/**
 * What the bank's operator says about a wire it sent: its own transaction
 * reference (canonical, as an arrival's) and the date it went out (not after
 * `today`, YYYY-MM-DD).
 */
export function parseSent(body: unknown, today: string):
  { ok: true; value: { bankRef: string; sentDate: string } } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const bankRef = typeof b.bankRef === 'string' ? canonicalBankRef(b.bankRef) : '';
  if (!BANK_REF_RE.test(bankRef)) {
    return { ok: false, error: 'bank reference: give the bank\'s own reference for the wire sent, 1 to 64 letters, digits, spaces or . _ / -' };
  }
  const sentDate = typeof b.sentDate === 'string' ? b.sentDate.trim() : '';
  if (!realDate(sentDate)) return { ok: false, error: 'date sent: give the date the wire went out, as YYYY-MM-DD' };
  if (sentDate > today) return { ok: false, error: 'date sent: a wire cannot be sent after today' };
  return { ok: true, value: { bankRef, sentDate } };
}

/**
 * What the bank's operator reports its custody account holds for a currency
 * (the backing check, fiat/backing.ts): the currency (three letters), the
 * balance to the cent, zero included, and the date it is as of (not after
 * `today`, YYYY-MM-DD).
 */
export function parseCustody(body: unknown, today: string):
  { ok: true; value: { currency: string; balance: string; asOf: string } } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const currency = typeof b.currency === 'string' ? b.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, error: 'currency: give the currency\'s three-letter code' };
  // An empty account is a balance: parseMoney refuses zero, so it is read here.
  const balance = parseMoney(b.balance)
    ?? (typeof b.balance === 'string' && /^0{1,15}(\.0{1,2})?$/.test(b.balance.trim()) ? '0.00' : null);
  if (!balance) return { ok: false, error: 'balance: give the account\'s balance, zero or more, with at most two decimals' };
  const asOf = typeof b.asOf === 'string' ? b.asOf.trim() : '';
  if (!realDate(asOf)) return { ok: false, error: 'as of: give the date the balance is as of, as YYYY-MM-DD' };
  if (asOf > today) return { ok: false, error: 'as of: a balance cannot be as of a date after today' };
  return { ok: true, value: { currency, balance, asOf } };
}

/**
 * The destination a wire went to, as the sent audit keeps it: holder, BIC,
 * currency and the account number masked to its last four characters.
 */
export function destinationSnapshot(a: { holderName: string; accountNumber: string; bic: string | null; currency: string }) {
  const compact = a.accountNumber.replace(/\s+/g, '');
  return { holderName: a.holderName, accountNumber: `**** ${compact.slice(-4)}`, bic: a.bic, currency: a.currency.toUpperCase() };
}

const CLOSED_ON_CHAIN = new Set(['Settled', 'Refunded', 'Shredded']);

/**
 * Can an arrival still reach its deal? `KEY`: the buyer's deal address is
 * closed (or there is none), so what would be issued to it is refunded by
 * nobody. `ESCROW`: the escrow is closed on chain. Null: it can.
 */
export function arrivalClosed(buyerKey: { closedAt: Date | null } | null, onChain: string | null): 'KEY' | 'ESCROW' | null {
  if (!buyerKey || buyerKey.closedAt) return 'KEY';
  if (onChain !== null && CLOSED_ON_CHAIN.has(onChain)) return 'ESCROW';
  return null;
}
