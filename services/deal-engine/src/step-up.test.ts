import { stepUpAction, parseStepUpOperation } from './step-up';

// The action string IS the control. If it is unstable the ceremony fails for
// legitimate users; if it omits a field the caller chooses, an assertion
// collected for one payment authorises another. Both failures are silent at the
// route, so they are pinned here.

describe('binding an action to what it authorises', () => {
  it('distinguishes two different deals', () => {
    expect(stepUpAction({ op: 'deal-release', dealId: 'a' }))
      .not.toBe(stepUpAction({ op: 'deal-release', dealId: 'b' }));
  });

  it('distinguishes a release from a refund on the same deal', () => {
    // Otherwise an operator authorising a payout to the seller would have
    // authorised sending the same money back to the buyer.
    expect(stepUpAction({ op: 'deal-release', dealId: 'a' }))
      .not.toBe(stepUpAction({ op: 'deal-refund', dealId: 'a' }));
  });

  it('distinguishes two milestones of one deal', () => {
    expect(stepUpAction({ op: 'milestone-release', dealId: 'a', milestoneSeq: 1 }))
      .not.toBe(stepUpAction({ op: 'milestone-release', dealId: 'a', milestoneSeq: 2 }));
  });

  it('binds a withdrawal to its amount, so a small one cannot authorise a large one', () => {
    const base = { op: 'withdraw' as const, userId: 'u', destination: 'GDEST', currency: 'USDC' };
    expect(stepUpAction({ ...base, amount: '10' }))
      .not.toBe(stepUpAction({ ...base, amount: '10000' }));
  });

  it('binds a withdrawal to its destination', () => {
    const base = { op: 'withdraw' as const, userId: 'u', currency: 'USDC', amount: '10' };
    expect(stepUpAction({ ...base, destination: 'GMINE' }))
      .not.toBe(stepUpAction({ ...base, destination: 'GATTACKER' }));
  });

  it('is stable across calls, so the issued challenge matches the enforced one', () => {
    const op = { op: 'withdraw' as const, userId: 'u', destination: 'G', currency: 'USDC', amount: '1' };
    expect(stepUpAction(op)).toBe(stepUpAction({ ...op }));
  });
});

describe('reconstructing an operation from request input', () => {
  it('rejects an unknown operation rather than binding to an empty action', () => {
    expect(parseStepUpOperation({ op: 'drain-treasury', dealId: 'a' })).toBeNull();
    expect(parseStepUpOperation(null)).toBeNull();
    expect(parseStepUpOperation('deal-release')).toBeNull();
  });

  it('rejects an operation missing a field the binding depends on', () => {
    expect(parseStepUpOperation({ op: 'deal-release' })).toBeNull();
    expect(parseStepUpOperation({ op: 'milestone-release', dealId: 'a' })).toBeNull();
    expect(parseStepUpOperation({ op: 'withdraw', userId: 'u', destination: 'G', currency: 'USDC' })).toBeNull();
  });

  // Reconstruction, not validation. `actionId` sorts and includes every key it
  // is handed, so an extra field riding along from the request body would
  // produce a challenge bound to a longer string than the enforcement side
  // computes.
  it('drops fields that are not part of the shape', () => {
    const smuggled = parseStepUpOperation({ op: 'deal-release', dealId: 'a', amount: '999999' });
    expect(smuggled).toEqual({ op: 'deal-release', dealId: 'a' });
    expect(stepUpAction(smuggled!)).toBe(stepUpAction({ op: 'deal-release', dealId: 'a' }));
  });

  it('normalises a numeric milestone sequence supplied as a string', () => {
    // Route params arrive as strings; the issuing side may send a number. Both
    // must reach the same action or every ceremony fails to consume.
    expect(stepUpAction(parseStepUpOperation({ op: 'milestone-release', dealId: 'a', milestoneSeq: '2' })!))
      .toBe(stepUpAction({ op: 'milestone-release', dealId: 'a', milestoneSeq: 2 }));
  });

  it('reads an operator recording a back-to-back release, bound to the sale and the milestone, apart from resolving a dispute', () => {
    const op = parseStepUpOperation({ op: 'b2b-record-release', dealId: 'a', milestoneSeq: '2', txHash: '0x1' });
    expect(op).toEqual({ op: 'b2b-record-release', dealId: 'a', milestoneSeq: 2 });
    expect(parseStepUpOperation({ op: 'b2b-record-release', dealId: 'a' })).toBeNull();
    expect(stepUpAction(op!)).not.toBe(stepUpAction({ op: 'b2b-resolve', dealId: 'a', milestoneSeq: 2 }));
    expect(stepUpAction(op!)).not.toBe(stepUpAction({ op: 'b2b-record-release', dealId: 'a', milestoneSeq: 1 }));
  });

  it('reads a deal cancel, bound to its deal, and tells it apart from a refund of the same deal', () => {
    expect(parseStepUpOperation({ op: 'deal-cancel', dealId: 'a', extra: 1 })).toEqual({ op: 'deal-cancel', dealId: 'a' });
    expect(parseStepUpOperation({ op: 'deal-cancel' })).toBeNull();
    expect(stepUpAction({ op: 'deal-cancel', dealId: 'a' })).not.toBe(stepUpAction({ op: 'deal-cancel', dealId: 'b' }));
    expect(stepUpAction({ op: 'deal-cancel', dealId: 'a' })).not.toBe(stepUpAction({ op: 'deal-refund', dealId: 'a' }));
  });

  it('rejects a non-numeric milestone sequence instead of binding to NaN', () => {
    expect(parseStepUpOperation({ op: 'milestone-release', dealId: 'a', milestoneSeq: 'two' })).toBeNull();
  });
});

describe('giving up a Bitcoin sweep or payment', () => {
  it('is bound to the sweep, or to the withdrawal and which of the two abandons it is', () => {
    expect(parseStepUpOperation({ op: 'bitcoin-sweep-abandon', sweepId: 's1', network: 'x' })).toEqual({ op: 'bitcoin-sweep-abandon', sweepId: 's1' });
    for (const op of ['bitcoin-payment-abandon-unsigned', 'bitcoin-payment-abandon-conflicted'] as const) {
      expect(parseStepUpOperation({ op, redemptionRef: '0xa', extra: 1 })).toEqual({ op, redemptionRef: '0xa' });
      expect(parseStepUpOperation({ op })).toBeNull();
      expect(stepUpAction({ op, redemptionRef: '0xa' })).not.toBe(stepUpAction({ op, redemptionRef: '0xb' }));
    }
    expect(parseStepUpOperation({ op: 'bitcoin-sweep-abandon' })).toBeNull();
    // A ceremony for the harmless one never gives up a signed payment.
    expect(stepUpAction({ op: 'bitcoin-payment-abandon-unsigned', redemptionRef: '0xa' }))
      .not.toBe(stepUpAction({ op: 'bitcoin-payment-abandon-conflicted', redemptionRef: '0xa' }));
  });
});

describe('the bank desk operations', () => {
  it('reads an arrival bound to its expected wire, bank reference and amount, and drops anything else', () => {
    const op = { op: 'fiat-arrival', expectedId: 'w1', bankRef: 'DLB-1', amount: '500.00' };
    expect(parseStepUpOperation({ ...op, dealId: 'd', recipient: '0xevil' })).toEqual(op);
    expect(parseStepUpOperation({ op: 'fiat-arrival', expectedId: 'w1', bankRef: 'DLB-1' })).toBeNull();
    expect(stepUpAction(parseStepUpOperation(op)!))
      .not.toBe(stepUpAction(parseStepUpOperation({ ...op, amount: '5000.00' })!));
    expect(stepUpAction(parseStepUpOperation(op)!))
      .not.toBe(stepUpAction(parseStepUpOperation({ ...op, bankRef: 'DLB-2' })!));
  });

  it('binds an arrival to its canonical bank reference, as the desk records it', () => {
    const op = { op: 'fiat-arrival', expectedId: 'w1', bankRef: 'DLB 1', amount: '500.00' };
    expect(parseStepUpOperation({ ...op, bankRef: ' dlb  1 ' })).toEqual(op);
    expect(stepUpAction(parseStepUpOperation({ ...op, bankRef: 'dlb 1' })!)).toBe(stepUpAction(op as any));
    expect(parseStepUpOperation({ ...op, bankRef: '   ' })).toBeNull();
  });

  it('reads a wire marked sent, bound to its order and bank reference', () => {
    const op = { op: 'wire-sent', orderId: 'o1', bankRef: 'DLB-OUT-1' };
    expect(parseStepUpOperation({ ...op, amount: '1' })).toEqual(op);
    expect(parseStepUpOperation({ op: 'wire-sent', orderId: 'o1' })).toBeNull();
  });

  it('binds a wire sent to its canonical bank reference, as the desk records it', () => {
    const op = { op: 'wire-sent', orderId: 'o1', bankRef: 'DLB OUT-1' };
    expect(parseStepUpOperation({ ...op, bankRef: ' dlb  out-1 ' })).toEqual(op);
    expect(stepUpAction(parseStepUpOperation({ ...op, bankRef: 'dlb out-1' })!)).toBe(stepUpAction(op as any));
    expect(stepUpAction(parseStepUpOperation({ ...op, bankRef: 'DLB-OUT-1' })!)).not.toBe(stepUpAction(op as any));
    expect(parseStepUpOperation({ ...op, bankRef: '   ' })).toBeNull();
  });

  it('reads a wire marked returned, bound to its order', () => {
    expect(parseStepUpOperation({ op: 'wire-returned', orderId: 'o1', bankRef: 'x' })).toEqual({ op: 'wire-returned', orderId: 'o1' });
    expect(parseStepUpOperation({ op: 'wire-returned' })).toBeNull();
    expect(stepUpAction({ op: 'wire-returned', orderId: 'o1' })).not.toBe(stepUpAction({ op: 'wire-sent', orderId: 'o1', bankRef: '' }));
  });
});

describe('the loan operations', () => {
  it('binds an offer and an acceptance to their terms, a repayment to its amount', () => {
    expect(parseStepUpOperation({ op: 'loan-offer', loanId: 'l1', principal: '400.0', aprBps: '1200', termDays: 30, extra: 1 }))
      .toEqual({ op: 'loan-offer', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(parseStepUpOperation({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 }))
      .toEqual({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(parseStepUpOperation({ op: 'loan-repay', loanId: 'l1', amount: '10.5' })).toEqual({ op: 'loan-repay', loanId: 'l1', amount: '10.5' });
    expect(parseStepUpOperation({ op: 'loan-decline', loanId: 'l1' })).toEqual({ op: 'loan-decline', loanId: 'l1' });
    expect(parseStepUpOperation({ op: 'loan-write-off', loanId: 'l1' })).toEqual({ op: 'loan-write-off', loanId: 'l1' });
    expect(stepUpAction({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 }))
      .not.toBe(stepUpAction({ op: 'loan-accept', loanId: 'l1', principal: '500.0', aprBps: 1200, termDays: 30 }));
  });
  it('refuses one missing its binding', () => {
    expect(parseStepUpOperation({ op: 'loan-repay', loanId: 'l1' })).toBeNull();
    expect(parseStepUpOperation({ op: 'loan-offer', loanId: 'l1', principal: '1' })).toBeNull();
  });
});
