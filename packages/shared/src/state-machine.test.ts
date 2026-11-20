import { transition, DealContext } from './state-machine';
import { IllegalTransitionError } from './errors';

const fullCtx: DealContext = {
  buyerKycPassed: true, sellerKycPassed: true, sanctionsClear: true,
  partialRequired: false, escrowProvisioned: true, inspectionPassed: true,
  fullyFunded: true, docsConfirmed: true, multisigThresholdMet: true,
};

describe('deal state machine', () => {
  it('walks the happy path to RELEASED', () => {
    let s = transition('DRAFT', 'INVITE_PARTIES', fullCtx);
    s = transition(s, 'KYC_CLEARED', fullCtx);
    s = transition(s, 'PROVISION_ESCROW', fullCtx);
    s = transition(s, 'REQUEST_INSPECTION', fullCtx);
    s = transition(s, 'INSPECTION_PASS', fullCtx);
    s = transition(s, 'BALANCE_DEPOSIT', fullCtx);
    s = transition(s, 'CONDITIONS_MET', fullCtx);
    s = transition(s, 'RELEASE_SUBMITTED', fullCtx);
    expect(s).toBe('RELEASED');
  });

  it('blocks KYC_CLEARED if sanctions not clear', () => {
    const ctx = { ...fullCtx, sanctionsClear: false };
    const s = transition('DRAFT', 'INVITE_PARTIES', ctx);
    expect(() => transition(s, 'KYC_CLEARED', ctx)).toThrow(IllegalTransitionError);
  });

  it('cannot release without multisig threshold', () => {
    const ctx = { ...fullCtx, multisigThresholdMet: false };
    expect(() => transition('RELEASE_PENDING', 'RELEASE_SUBMITTED', ctx))
      .toThrow(IllegalTransitionError);
  });

  it('refuses transitions out of terminal state', () => {
    expect(() => transition('RELEASED', 'RAISE_DISPUTE', fullCtx))
      .toThrow(IllegalTransitionError);
  });

  it('routes a failed inspection to DISPUTED', () => {
    expect(transition('INSPECTION_PENDING', 'INSPECTION_FAIL', fullCtx)).toBe('DISPUTED');
  });

  it('allows timelock refund from FULLY_FUNDED', () => {
    expect(transition('FULLY_FUNDED', 'TIMELOCK_REFUND', fullCtx)).toBe('REFUNDED');
  });

  it('cancels an accepted deal whose escrow is not funded, and only then', () => {
    const unfunded = { ...fullCtx, escrowFunded: false } as DealContext;
    const funded = { ...fullCtx, escrowFunded: true } as DealContext;
    expect(transition('ACCEPTED', 'CANCEL', unfunded)).toBe('CANCELLED');
    expect(() => transition('ACCEPTED', 'CANCEL', funded)).toThrow(IllegalTransitionError);
    expect(() => transition('ACTIVE', 'CANCEL', unfunded)).toThrow(IllegalTransitionError);
  });

  it('keeps a cancelled deal terminal', () => {
    for (const e of ['FINALISE', 'SELLER_ACCEPT', 'CANCEL', 'SUBMIT_PROPOSAL'] as const) {
      expect(() => transition('CANCELLED', e, fullCtx)).toThrow(/terminal/);
    }
  });
});
