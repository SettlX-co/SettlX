import { ALREADY_CONFIRMED, arrivalRefusal, notThisBank, parseArrival, unmatchedReturnRefusal } from './desk';
import { TERMINAL_DEAL_STATES } from '../deal.repository';

jest.mock('../db/client', () => ({ db: {}, schema: {} }));

const DELUBAC = { code: 'DELUBAC', name: 'Banque Delubac', active: true };
const delubacOperator = { role: 'OPERATOR', institution: 'DELUBAC' };

describe('who confirms an arrival', () => {
  it('is the bank\'s own operators only: SettlX and another institution are refused', () => {
    for (const caller of [{ role: 'OPERATOR', institution: 'SETTLX' }, { role: 'OPERATOR', institution: 'OTHERBANK' }, { role: 'CUSTOMER' }]) {
      const r = arrivalRefusal({ caller, bank: DELUBAC, dealState: 'ACCEPTED', dealErased: false });
      expect(r).toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
      expect(r!.error).toMatch(/Banque Delubac/);
    }
  });

  it('is refused for a bank that is no longer active', () => {
    expect(arrivalRefusal({ caller: delubacOperator, bank: { ...DELUBAC, active: false }, dealState: 'ACCEPTED', dealErased: false }))
      .toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
  });

  it('expects no wire for a deal that is over or erased', () => {
    for (const dealState of TERMINAL_DEAL_STATES) {
      expect(arrivalRefusal({ caller: delubacOperator, bank: DELUBAC, dealState, dealErased: false }))
        .toMatchObject({ status: 409, code: 'WIRE_NOT_EXPECTED' });
    }
    expect(arrivalRefusal({ caller: delubacOperator, bank: DELUBAC, dealState: 'ACTIVE', dealErased: true }))
      .toMatchObject({ status: 409, code: 'WIRE_NOT_EXPECTED' });
  });

  it('lets the bank confirm while the deal is accepted, active or disputed', () => {
    for (const dealState of ['ACCEPTED', 'ACTIVE', 'DISPUTED']) {
      expect(arrivalRefusal({ caller: delubacOperator, bank: DELUBAC, dealState, dealErased: false })).toBeNull();
    }
  });

  it('names the bank when it refuses', () => {
    expect(notThisBank({ name: 'Banque Delubac' })).toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
    expect(ALREADY_CONFIRMED).toMatchObject({ status: 409, code: 'ARRIVAL_ALREADY_CONFIRMED' });
  });
});

describe('reading an arrival', () => {
  const today = '2026-10-30';
  const good = { amount: '500', valueDate: '2026-10-29', bankRef: ' DLB/2026-10-29.0042 ' };

  it('reads amount, value date, bank reference and note', () => {
    expect(parseArrival({ ...good, note: ' first part ' }, today)).toEqual({
      ok: true, value: { amount: '500.00', valueDate: '2026-10-29', bankRef: 'DLB/2026-10-29.0042', note: 'first part' },
    });
    const noNote = parseArrival({ ...good, valueDate: today }, today);
    expect(noNote).toEqual({ ok: true, value: { amount: '500.00', valueDate: today, bankRef: 'DLB/2026-10-29.0042' } });
  });

  it('refuses each malformed field with its own sentence', () => {
    const errors = new Set<string>();
    for (const bad of [
      { ...good, amount: '1.234' },
      { ...good, amount: 500 },
      { ...good, valueDate: '29/10/2026' },
      { ...good, valueDate: '2026-02-30' },
      { ...good, valueDate: '2026-10-31' },
      { ...good, bankRef: '   ' },
      { ...good, bankRef: 'x'.repeat(65) },
      { ...good, bankRef: 'ref;DROP' },
      { ...good, note: 'n'.repeat(301) },
      { ...good, note: 12 },
    ]) {
      const r = parseArrival(bad, today);
      expect(r.ok).toBe(false);
      if (!r.ok) errors.add(r.error);
    }
    // amount; value date format; value date after today; reference; note too long; note not text
    expect(errors.size).toBe(6);
    expect(parseArrival(null, today).ok).toBe(false);
  });

  it('keeps the bank reference in one canonical form, so one bank transaction typed two ways is confirmed once', () => {
    const ref = (bankRef: string) => {
      const r = parseArrival({ ...good, bankRef }, today);
      return r.ok ? r.value.bankRef : null;
    };
    // Upper case, trimmed, inner runs of spaces collapsed to one.
    expect(ref('dlb-1')).toBe('DLB-1');
    expect(ref('DLB-1')).toBe('DLB-1');
    expect(ref(' DLB  1 ')).toBe('DLB 1');
    expect(ref('dlb 1')).toBe(ref('DLB  1'));
    // Punctuation is the bank's: a dash and a space are different references.
    expect(ref('DLB-1')).not.toBe(ref('DLB 1'));
  });

  it('accepts a 64-character reference and a 300-character note', () => {
    expect(parseArrival({ ...good, bankRef: 'A'.repeat(64), note: 'n'.repeat(300) }, today).ok).toBe(true);
  });
});

describe('returning an unmatched wire', () => {
  it('is only for a wire recorded as unmatched', () => {
    expect(unmatchedReturnRefusal({ status: 'UNMATCHED' })).toBeNull();
    expect(unmatchedReturnRefusal({ status: 'CONFIRMED' })).toMatchObject({ status: 409, code: 'ARRIVAL_NOT_UNMATCHED' });
    expect(unmatchedReturnRefusal({ status: 'RETURNED' })).toMatchObject({ status: 409, code: 'ARRIVAL_NOT_UNMATCHED' });
  });
});
