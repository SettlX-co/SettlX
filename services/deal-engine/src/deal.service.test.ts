import { DealService, DealRecord } from './deal.service';
import { DealContext } from '@settlx/shared';

const fullCtx: DealContext = {
  buyerKycPassed: true, sellerKycPassed: true, sanctionsClear: true,
  partialRequired: false, escrowProvisioned: true, inspectionPassed: true,
  fullyFunded: true, docsConfirmed: true, multisigThresholdMet: true,
};

describe('DealService', () => {
  it('creates a deal in DRAFT', () => {
    const svc = new DealService();
    const d = svc.create('deal-1', fullCtx);
    expect(d.state).toBe('DRAFT');
  });

  it('drives a deal through to RELEASED', () => {
    const svc = new DealService();
    svc.create('deal-2', fullCtx);
    svc.apply('deal-2', 'INVITE_PARTIES');
    svc.apply('deal-2', 'KYC_CLEARED');
    svc.apply('deal-2', 'PROVISION_ESCROW');
    svc.apply('deal-2', 'REQUEST_INSPECTION');
    svc.apply('deal-2', 'INSPECTION_PASS');
    svc.apply('deal-2', 'BALANCE_DEPOSIT');
    svc.apply('deal-2', 'CONDITIONS_MET');
    const d: DealRecord = svc.apply('deal-2', 'RELEASE_SUBMITTED');
    expect(d.state).toBe('RELEASED');
  });

  it('rejects an illegal event for the current state', () => {
    const svc = new DealService();
    svc.create('deal-3', fullCtx);
    expect(() => svc.apply('deal-3', 'RELEASE_SUBMITTED')).toThrow();
  });
});
