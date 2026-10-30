import { backingRow, expectedCustody, withReport, type CustodyArrival, type CustodyOrder } from './backing';

const arr = (o: Partial<CustodyArrival>) => ({ status: 'CONFIRMED', amount: 500_000_000n, issued: 499_000_000n, issuedAt: new Date(), ...o }) as CustodyArrival;
const ord = (o: Partial<CustodyOrder>) => ({ status: 'QUEUED', gross: 600_000_000n, net: 598_800_000n, burnedAt: null, reissuedAt: null, ...o }) as CustodyOrder;

describe('what the custody account should hold (expectedCustody)', () => {
  it('an issued arrival: the tokens plus the fee kept', () => expect(expectedCustody(499_000_000n, [arr({})], [])).toBe(500_000_000n));

  it('an arrival not issued yet counts whole', () => expect(expectedCustody(0n, [arr({ issuedAt: null, issued: 499_000_000n })], [])).toBe(500_000_000n));

  it('an unmatched wire is in the account until returned', () => {
    expect(expectedCustody(0n, [arr({ status: 'UNMATCHED', issued: null, issuedAt: null })], [])).toBe(500_000_000n);
    expect(expectedCustody(0n, [arr({ status: 'RETURNED', issued: null, issuedAt: null })], [])).toBe(0n);
  });

  it('a queued or held order changes nothing (the tokens are in the hot wallet)', () =>
    expect(expectedCustody(600_000_000n, [], [ord({}), ord({ status: 'HELD', gross: 0n, net: 0n })])).toBe(600_000_000n));

  it('a sent order: the net left the account, the gross was burned', () => {
    expect(expectedCustody(0n, [], [ord({ status: 'SENT', burnedAt: new Date() })])).toBe(1_200_000n);           // 600 burned: 0 + 600 - 598.80
    expect(expectedCustody(600_000_000n, [], [ord({ status: 'SENT' })])).toBe(1_200_000n);                       // burn pending
  });

  it('a returned order: the net came back, the gross is issued again', () => {
    expect(expectedCustody(0n, [], [ord({ status: 'RETURNED', burnedAt: new Date() })])).toBe(600_000_000n);     // re-issue pending
    expect(expectedCustody(600_000_000n, [], [ord({ status: 'HELD', reissuedAt: new Date() })])).toBe(600_000_000n);
  });

  it('a wire returned before its burn: neither the burn nor the re-issue has happened, the tokens are still there', () =>
    expect(expectedCustody(600_000_000n, [], [ord({ status: 'RETURNED', burnedAt: null })])).toBe(600_000_000n));

  it('a wire sent again after a return: the earlier attempt\'s re-issue does not cancel this attempt\'s burn', () => {
    // Attempt 2 sent, burn pending: the re-issued tokens are still in the hot wallet.
    expect(expectedCustody(600_000_000n, [], [ord({ status: 'SENT', reissuedAt: new Date(), burnedAt: null })])).toBe(1_200_000n);
    // Attempt 2 burned: as any sent order.
    expect(expectedCustody(0n, [], [ord({ status: 'SENT', reissuedAt: new Date(), burnedAt: new Date() })])).toBe(1_200_000n);
  });

  it('dust is kept at the bank as fee, as the 0.2% is: the whole gross stays in the account, nothing is wired', () => {
    // 1.00 arrives, 0.998 is issued (0.002 fee kept). 0.99 is paid out: 0.98
    // wired (the 0.2% and the sub-cent rest kept as fee). The 0.008 left is
    // dust: recorded SENT by the system, net 0, burned, kept as fee.
    const arrival = arr({ amount: 1_000_000n, issued: 998_000n });
    const payout = ord({ status: 'SENT', gross: 990_000n, net: 980_000n, burnedAt: new Date() });
    const dust = (burnedAt: Date | null) => ord({ status: 'SENT', gross: 8_000n, net: 0n, burnedAt });
    // The bank received 1.00 and wired 0.98: it holds 0.02, the fees, before and after the dust is burned.
    expect(expectedCustody(8_000n, [arrival], [payout, dust(null)])).toBe(20_000n);
    expect(expectedCustody(0n, [arrival], [payout, dust(new Date())])).toBe(20_000n);
  });
});

describe('a backing row', () => {
  const base = {
    bankId: 'b1', bankCode: 'DELUBAC', currency: 'EUR', token: '0xT', decimals: 6,
    arrivals: [arr({ amount: 1_000_000n, issued: 998_000n })], orders: [] as CustodyOrder[],
  };
  const at = new Date('2026-10-31T08:00:00Z');
  const report = (balance: string, expected: string) => ({ balance, asOf: '2026-10-30', createdAt: at, expected });

  it('shows the tokens at the full precision of the token, the expected balance to the cent, and no difference without a report', () => {
    expect(backingRow({ ...base, tokensInCirculation: 998_000n, report: null })).toEqual({
      bankId: 'b1', bankCode: 'DELUBAC', currency: 'EUR', token: '0xT',
      tokensInCirculation: '0.998000', expectedNow: '1.00', reported: null, difference: null,
    });
  });

  it('gives the difference as the reported balance less what was expected when it was reported, either sign', () => {
    const row = backingRow({ ...base, tokensInCirculation: 998_000n, report: report('1.00', '1.00') });
    expect(row.reported).toEqual({ balance: '1.00', asOf: '2026-10-30', reportedAt: '2026-10-31T08:00:00.000Z', expected: '1.00' });
    expect(row.difference).toBe('0.00');
    expect(backingRow({ ...base, tokensInCirculation: 998_000n, report: report('0.75', '1.00') }).difference).toBe('-0.25');
    expect(backingRow({ ...base, tokensInCirculation: 998_000n, report: report('1234.5', '1.00') }).difference).toBe('1233.50');
    expect(backingRow({ ...base, tokensInCirculation: 998_000n, report: report('0.00', '-0.50') }).difference).toBe('0.50');
  });

  it('keeps the difference of a report as it was when money moves after it; the expected balance now moves', () => {
    const before = backingRow({ ...base, tokensInCirculation: 998_000n, report: report('1.00', '1.00') });
    expect(before).toMatchObject({ expectedNow: '1.00', difference: '0.00' });
    // 2.00 more arrive and are issued after the report.
    const after = backingRow({
      ...base, tokensInCirculation: 2_994_000n, arrivals: [...base.arrivals, arr({ amount: 2_000_000n, issued: 1_996_000n })],
      report: report('1.00', '1.00'),
    });
    expect(after).toMatchObject({ tokensInCirculation: '2.994000', expectedNow: '3.00', difference: '0.00' });
    expect(after.reported!.expected).toBe('1.00');
  });

  it('marks a row whose Issuer read failed unavailable, and still gives the last report and its difference', () => {
    expect(backingRow({ ...base, tokensInCirculation: null, report: report('0.90', '1.00') })).toEqual({
      bankId: 'b1', bankCode: 'DELUBAC', currency: 'EUR', token: '0xT',
      tokensInCirculation: null, expectedNow: null, unavailable: true,
      reported: { balance: '0.90', asOf: '2026-10-30', reportedAt: '2026-10-31T08:00:00.000Z', expected: '1.00' },
      difference: '-0.10',
    });
  });

  it('takes a new report in place of the last one', () => {
    const row = backingRow({ ...base, tokensInCirculation: 998_000n, report: report('5.00', '1.00') });
    const next = withReport(row, { balance: '1.01', asOf: '2026-10-31', createdAt: at, expected: '1.00' });
    expect(next).toMatchObject({ expectedNow: '1.00', difference: '0.01', reported: { balance: '1.01', asOf: '2026-10-31', expected: '1.00' } });
  });

  it('counts no tokens for a currency without a mirror token', () => {
    const row = backingRow({
      ...base, token: null, decimals: 2, tokensInCirculation: 0n,
      arrivals: [arr({ status: 'UNMATCHED', amount: 12_345n, issued: null, issuedAt: null })], report: null,
    });
    expect(row).toMatchObject({ token: null, tokensInCirculation: '0.00', expectedNow: '123.45' });
  });
});
