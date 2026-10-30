import {
  ALREADY_CONFIRMED, arrivalClosed, arrivalRefusal, deskShows, destinationSnapshot, notThisBank, parseArrival, parseCustody, parseSent, returnedRefusal, sentRefusal, unmatchedReturnRefusal,
} from './desk';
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

describe('marking a wire order sent', () => {
  const queued = { status: 'QUEUED' as const };

  it("is the bank's own active operators only", () => {
    for (const caller of [{ role: 'OPERATOR', institution: 'SETTLX' }, { role: 'OPERATOR', institution: 'OTHERBANK' }, { role: 'CUSTOMER', institution: 'DELUBAC' }]) {
      expect(sentRefusal({ caller, bank: DELUBAC, order: queued, problem: null })).toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
    }
    expect(sentRefusal({ caller: delubacOperator, bank: { ...DELUBAC, active: false }, order: queued, problem: null }))
      .toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
    expect(sentRefusal({ caller: delubacOperator, bank: DELUBAC, order: queued, problem: null })).toBeNull();
  });

  it('is only for a queued order', () => {
    for (const status of ['SENT', 'RETURNED', 'HELD'] as const) {
      expect(sentRefusal({ caller: delubacOperator, bank: DELUBAC, order: { status }, problem: null }))
        .toMatchObject({ status: 409, code: 'WIRE_ORDER_NOT_QUEUED' });
    }
  });

  it('is refused while the destination account cannot be paid, saying it waits for SettlX to verify it again', () => {
    for (const problem of ['MISSING', 'NOT_OWNER', 'UNVERIFIED', 'WRONG_CURRENCY'] as const) {
      const r = sentRefusal({ caller: delubacOperator, bank: DELUBAC, order: queued, problem });
      expect(r).toMatchObject({ status: 409, code: 'WIRE_ORDER_NOT_QUEUED' });
      expect(r!.error).toMatch(/the destination account changed and waits for SettlX to verify it again/);
    }
    // Who asks comes first: SettlX is told it is not its bank, whatever the account.
    expect(sentRefusal({ caller: { role: 'OPERATOR', institution: 'SETTLX' }, bank: DELUBAC, order: queued, problem: 'UNVERIFIED' }))
      .toMatchObject({ code: 'NOT_THIS_BANK' });
  });
});

describe('marking a wire order returned', () => {
  it("is the bank's own operators only, for a sent order only", () => {
    expect(returnedRefusal({ caller: { role: 'OPERATOR', institution: 'SETTLX' }, bank: DELUBAC, order: { status: 'SENT' } }))
      .toMatchObject({ status: 403, code: 'NOT_THIS_BANK' });
    expect(returnedRefusal({ caller: delubacOperator, bank: DELUBAC, order: { status: 'SENT' } })).toBeNull();
    for (const status of ['QUEUED', 'RETURNED', 'HELD'] as const) {
      expect(returnedRefusal({ caller: delubacOperator, bank: DELUBAC, order: { status } }))
        .toMatchObject({ status: 409, code: 'WIRE_ORDER_NOT_SENT' });
    }
  });
});

describe('reading a wire sent', () => {
  const today = '2026-10-30';

  it('reads the bank reference, in its canonical form, and the date sent', () => {
    expect(parseSent({ bankRef: ' dlb  out-7 ', sentDate: '2026-10-30' }, today))
      .toEqual({ ok: true, value: { bankRef: 'DLB OUT-7', sentDate: '2026-10-30' } });
  });

  it('refuses a missing or malformed reference, a malformed date and a date after today', () => {
    for (const bad of [
      { bankRef: '  ', sentDate: today },
      { bankRef: 'x'.repeat(65), sentDate: today },
      { bankRef: 'ref;DROP', sentDate: today },
      { bankRef: 12, sentDate: today },
      { bankRef: 'DLB-1', sentDate: '30/10/2026' },
      { bankRef: 'DLB-1', sentDate: '2026-02-30' },
      { bankRef: 'DLB-1', sentDate: '2026-10-31' },
      { bankRef: 'DLB-1' },
      null,
    ]) expect(parseSent(bad, today).ok).toBe(false);
  });
});

describe('dust kept as fee', () => {
  it('never shows on the bank desk and is never marked returned', () => {
    expect(deskShows({ sentBy: 'SYSTEM' })).toBe(false);
    expect(deskShows({ sentBy: null })).toBe(true);
    expect(deskShows({ sentBy: '00000000-0000-0000-0000-000000000001' })).toBe(true);
    expect(returnedRefusal({ caller: delubacOperator, bank: DELUBAC, order: { status: 'SENT', sentBy: 'SYSTEM' } }))
      .toMatchObject({ status: 409, code: 'WIRE_ORDER_NOT_SENT' });
  });
});

describe('an arrival for a deal whose money can no longer reach the escrow', () => {
  it('is not expected once the buyer\'s deal address is closed, or the escrow is closed on chain', () => {
    for (const closed of ['KEY', 'ESCROW'] as const) {
      const r = arrivalRefusal({ caller: delubacOperator, bank: DELUBAC, dealState: 'ACTIVE', dealErased: false, closed });
      expect(r).toMatchObject({ status: 409, code: 'WIRE_NOT_EXPECTED' });
      expect(r!.error).toMatch(/unmatched/);
    }
    expect(arrivalRefusal({ caller: delubacOperator, bank: DELUBAC, dealState: 'ACTIVE', dealErased: false, closed: null })).toBeNull();
  });
});

describe('the destination a wire was sent to', () => {
  it('is kept with the account number masked to its last four characters', () => {
    expect(destinationSnapshot({ holderName: 'Seller SA', accountNumber: 'FR76 3000 4000 0112 3456 7890 143', bic: 'DELUFRP1XXX', currency: 'eur' }))
      .toEqual({ holderName: 'Seller SA', accountNumber: '**** 0143', bic: 'DELUFRP1XXX', currency: 'EUR' });
    expect(destinationSnapshot({ holderName: 'X', accountNumber: '12', bic: null, currency: 'CHF' }).accountNumber).toBe('**** 12');
  });
});

describe('whether an arrival can still reach its deal', () => {
  it('is closed when the buyer key is gone or closed, or the escrow is settled, refunded or shredded', () => {
    expect(arrivalClosed({ closedAt: null }, 'Funded')).toBeNull();
    expect(arrivalClosed({ closedAt: null }, null)).toBeNull();
    expect(arrivalClosed({ closedAt: null }, 'Created')).toBeNull();
    expect(arrivalClosed({ closedAt: new Date() }, 'Funded')).toBe('KEY');
    expect(arrivalClosed(null, 'Funded')).toBe('KEY');
    for (const s of ['Settled', 'Refunded', 'Shredded']) expect(arrivalClosed({ closedAt: null }, s)).toBe('ESCROW');
  });
});

describe('what the bank reports its custody account holds', () => {
  const today = '2026-10-31';
  const ok = (body: unknown) => {
    const r = parseCustody(body, today);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };

  it('is a currency, a balance to the cent and the date it is as of', () => {
    expect(ok({ currency: 'eur', balance: '1234.5', asOf: '2026-10-30' })).toEqual({ currency: 'EUR', balance: '1234.50', asOf: '2026-10-30' });
    expect(ok({ currency: ' CHF ', balance: ' 7 ', asOf: today })).toEqual({ currency: 'CHF', balance: '7.00', asOf: today });
  });

  it('may be zero: an empty account is a balance', () => {
    for (const balance of ['0', '0.0', '0.00', '000']) expect(ok({ currency: 'EUR', balance, asOf: today }).balance).toBe('0.00');
  });

  it('refuses a balance that is negative, a number, or finer than a cent', () => {
    for (const balance of ['-1', '1.234', 'abc', '', 12, null, undefined, '1e3']) {
      const r = parseCustody({ currency: 'EUR', balance, asOf: today }, today);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^balance/);
    }
  });

  it('refuses a date that is not a real date, or after today', () => {
    for (const asOf of ['2026-11-01', '2026-02-30', '31/10/2026', '', undefined]) {
      const r = parseCustody({ currency: 'EUR', balance: '1.00', asOf }, today);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^as of/);
    }
  });

  it('refuses a currency that is not three letters', () => {
    for (const currency of ['EU', 'EURO', 'E1R', '', 3, undefined]) {
      const r = parseCustody({ currency, balance: '1.00', asOf: today }, today);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^currency/);
    }
    expect(parseCustody(null, today).ok).toBe(false);
  });
});
