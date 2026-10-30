import { TERMINAL_DEAL_STATES } from '../deal.repository';
import { mayActForBank } from './banks';
import { canonicalBankRef, parseMoney } from './amounts';

/**
 * The bank desk's rules (platform modes part C): who confirms an arrival,
 * what an arrival must say, and when an unmatched wire may be marked returned.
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

/** Why this caller may not confirm an arrival on this deal's expected wire, or null. */
export function arrivalRefusal(i: {
  caller: { role?: string; institution?: string };
  bank: { code: string; active: boolean; name?: string };
  dealState: string;
  dealErased: boolean;
}): DeskRefusal | null {
  if (!mayActForBank(i.caller, i.bank)) return notThisBank({ name: i.bank.name ?? i.bank.code });
  if (i.dealErased || (TERMINAL_DEAL_STATES as readonly string[]).includes(i.dealState)) {
    return {
      status: 409, code: 'WIRE_NOT_EXPECTED',
      error: 'this deal is over: no wire is expected for it any more; record the wire as unmatched and return it',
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
