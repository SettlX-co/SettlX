import {
  accruedInterest, allocateRepayment, autoRepayment, interestAtTerm, interestOn, loanPosition, maxPrincipal, shortfallWithLoan,
} from './interest';
import { LoanRefused } from './refusals';

const DAY = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const loan = (over: Partial<{ principal: bigint | null; aprBps: number | null; disbursedAt: Date | null }> = {}) => ({
  principal: 1_000_000_000n, aprBps: 1200, disbursedAt: T0, ...over,
});
const rep = (days: number, interestPart: bigint, principalPart: bigint) => ({ createdAt: at(days), interestPart, principalPart });

describe('simple interest, actual/365, rounded down', () => {
  it('is the rate over a whole year', () => {
    expect(interestOn(1_000_000_000n, 1000, 365 * DAY)).toBe(100_000_000n);
  });
  it('rounds a part of a year down', () => {
    expect(interestOn(1_000_000_000n, 1000, 30 * DAY)).toBe(8_219_178n);
  });
  it('is nothing at a zero rate, on nothing, or over no time', () => {
    expect(interestOn(1_000_000_000n, 0, DAY)).toBe(0n);
    expect(interestOn(0n, 1200, DAY)).toBe(0n);
    expect(interestOn(1_000_000_000n, 1200, 0)).toBe(0n);
  });
  it('at term, for the offer', () => {
    expect(interestAtTerm(500_000_000n, 1200, 30)).toBe(4_931_506n);
  });
});

describe('what a loan owes', () => {
  it('owes nothing before it is disbursed', () => {
    expect(loanPosition(loan({ disbursedAt: null }), [], at(10)).owed).toBe(0n);
  });
  it('accrues on the principal from the disbursement', () => {
    const p = loanPosition(loan(), [], at(10));
    expect(p.interestUnpaid).toBe(3_287_671n);
    expect(p.owed).toBe(1_003_287_671n);
    expect(accruedInterest(loan(), [], at(10))).toBe(3_287_671n);
  });
  it('a repayment pays interest first, then principal, and interest runs on past the due date', () => {
    // Day 10: 500 repaid = 3.287671 of interest + 496.712329 of principal. Due at day 30; read at day 45.
    const p = loanPosition(loan(), [rep(10, 3_287_671n, 496_712_329n)], at(45));
    expect(p.principalUnpaid).toBe(503_287_671n);
    expect(p.interestUnpaid).toBe(5_791_255n);
    expect(p.owed).toBe(509_078_926n);
    expect(p.interestPaid).toBe(3_287_671n);
    expect(p.principalPaid).toBe(496_712_329n);
  });
  it('ignores a repayment recorded after the moment read', () => {
    expect(loanPosition(loan(), [rep(20, 1n, 1n)], at(10)).owed).toBe(1_003_287_671n);
  });
});

describe('allocating a repayment', () => {
  const pos = loanPosition(loan(), [], at(10));
  it('takes interest first', () => {
    expect(allocateRepayment(pos, 1_000_000n)).toEqual({ interestPart: 1_000_000n, principalPart: 0n, closes: false });
    expect(allocateRepayment(pos, 500_000_000n)).toEqual({ interestPart: 3_287_671n, principalPart: 496_712_329n, closes: false });
  });
  it('closes the loan when it pays exactly what is owed', () => {
    expect(allocateRepayment(pos, pos.owed).closes).toBe(true);
  });
  it('refuses more than is owed, and nothing at all', () => {
    expect(() => allocateRepayment(pos, pos.owed + 1n)).toThrow(LoanRefused);
    try { allocateRepayment(pos, pos.owed + 1n); } catch (e) { expect((e as LoanRefused).body.code).toBe('LOAN_OVERPAY'); }
    expect(() => allocateRepayment(pos, 0n)).toThrow(LoanRefused);
  });
  it('an automatic repayment takes the smaller of what returns and what is owed', () => {
    expect(autoRepayment(pos, 480_000_000n)).toEqual({ amount: 480_000_000n, interestPart: 3_287_671n, principalPart: 476_712_329n, closes: false });
    expect(autoRepayment(pos, 2_000_000_000n)?.amount).toBe(pos.owed);
    expect(autoRepayment(pos, 2_000_000_000n)?.closes).toBe(true);
    expect(autoRepayment(loanPosition(loan({ disbursedAt: null }), [], at(1)), 5n)).toBeNull();
    expect(autoRepayment(pos, 0n)).toBeNull();
  });
});

describe('what the buyer brings', () => {
  it('SettlX finances at most loanMaxPct of the price', () => {
    expect(maxPrincipal(1_000_000_000n, 8000)).toBe(800_000_000n);
    expect(maxPrincipal(1_000_000_001n, 8000)).toBe(800_000_000n);
  });
  it('an accepted principal is counted as coming', () => {
    expect(shortfallWithLoan(1_100_000_000n, 0n, 500_000_000n)).toBe(600_000_000n);
    expect(shortfallWithLoan(1_100_000_000n, 700_000_000n, 500_000_000n)).toBe(0n);
    expect(shortfallWithLoan(1_100_000_000n, 100_000_000n, 0n)).toBe(1_000_000_000n);
  });
});
