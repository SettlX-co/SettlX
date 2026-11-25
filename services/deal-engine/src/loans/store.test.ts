import { loanFromRow, repaymentFromRow } from './store';

describe('loan rows', () => {
  it('reads base units as bigint and keeps the dates', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const l = loanFromRow({
      id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: '500000000', principal: '400000000', aprBps: 1200, termDays: 30,
      status: 'OFFERED', requestedAt: at, offeredAt: at, offeredBy: 'op1', acceptedAt: null, disbursedAt: null, dueAt: null,
      closedAt: null, disburseTx: null, disburseNonce: null, deliveredAt: at, note: null, updatedAt: at,
    });
    expect(l).toMatchObject({ requestedAmount: 500_000_000n, principal: 400_000_000n, aprBps: 1200, status: 'OFFERED', offeredAt: at, deliveredAt: at });
    expect(loanFromRow({ ...({} as any), id: 'l2', requestedAmount: '1', principal: null, termDays: 5, status: 'REQUESTED' }).principal).toBeNull();
  });
  it('reads a repayment', () => {
    const at = new Date('2026-12-02T00:00:00Z');
    const r = repaymentFromRow({
      id: 'r1', loanId: 'l1', amount: '480000000', interestPart: '3287671', principalPart: '476712329', excess: '0',
      source: 'DEAL_RETURN', ref: 'loan:0xabc:1', transfer: 'QUEUED', tx: null, txNonce: null, claim: null, claimedAt: null, createdAt: at,
    });
    expect(r).toMatchObject({ amount: 480_000_000n, interestPart: 3_287_671n, principalPart: 476_712_329n, excess: 0n, transfer: 'QUEUED' });
  });
});
