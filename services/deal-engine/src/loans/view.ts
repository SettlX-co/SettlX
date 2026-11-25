import { ethers } from 'ethers';
import { interestAtTerm, loanPosition } from './interest';
import type { DealLoan, LoanRepayment } from './types';

/** A loan as the buyer and SettlX see it: amounts in the token's display units, where it stands now. */
export function loanView(loan: DealLoan, repayments: LoanRepayment[], now: Date, decimals: number, seesNote: boolean) {
  const f = (v: bigint) => ethers.formatUnits(v, decimals);
  const pos = loanPosition(loan, repayments, now);
  return {
    id: loan.id, dealId: loan.dealId, borrowerId: loan.borrowerId, status: loan.status, currency: 'USDC',
    requestedAmount: f(loan.requestedAmount), principal: loan.principal == null ? null : f(loan.principal),
    aprBps: loan.aprBps, termDays: loan.termDays,
    interestAtTerm: loan.principal != null && loan.aprBps != null ? f(interestAtTerm(loan.principal, loan.aprBps, loan.termDays)) : null,
    requestedAt: loan.requestedAt, offeredAt: loan.offeredAt, acceptedAt: loan.acceptedAt, disbursedAt: loan.disbursedAt,
    dueAt: loan.dueAt, closedAt: loan.closedAt, disburseTx: loan.disburseTx,
    principalUnpaid: f(pos.principalUnpaid), interestUnpaid: f(pos.interestUnpaid), owed: f(pos.owed), interestPaid: f(pos.interestPaid),
    repayments: repayments.map((r) => ({
      id: r.id, amount: f(r.amount), interestPart: f(r.interestPart), principalPart: f(r.principalPart), excess: f(r.excess),
      source: r.source, transfer: r.transfer, tx: r.tx, createdAt: r.createdAt,
    })),
    note: seesNote ? loan.note : null,
  };
}
