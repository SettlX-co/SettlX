import { decidingOrder, inspectionReleaseRefusal, siteRefusal } from './release-gate';

const inspected = { inspectionRequired: true, inspectionWaivedAt: null };
const order = (status: string, verdict: string | null = null, conditionalAcceptedAt: Date | null = null) =>
  ({ status, verdict, conditionalAcceptedAt }) as any;

describe('the release gate of an inspected milestone', () => {
  it('lets a milestone without inspection through', () => {
    expect(inspectionReleaseRefusal({ inspectionRequired: false, inspectionWaivedAt: null }, [])).toBeNull();
  });

  it('lets a waived inspection through, whatever its order says', () => {
    expect(inspectionReleaseRefusal({ inspectionRequired: true, inspectionWaivedAt: new Date() }, [order('REPORTED', 'FAIL')])).toBeNull();
  });

  it('holds a milestone with no order, or one not reported', () => {
    expect(inspectionReleaseRefusal(inspected, [])?.code).toBe('INSPECTION_OUTSTANDING');
    expect(inspectionReleaseRefusal(inspected, [order('SCHEDULED')])?.code).toBe('INSPECTION_OUTSTANDING');
  });

  it('lets a pass through, reported or closed', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'PASS')])).toBeNull();
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'PASS')])).toBeNull();
  });

  it('holds a conditional result until the buyer accepts it with reserve', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'CONDITIONAL')])?.code).toBe('INSPECTION_CONDITIONAL_OPEN');
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'CONDITIONAL', new Date())])).toBeNull();
  });

  it('holds a fail', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'FAIL')])?.code).toBe('INSPECTION_FAILED');
  });

  it('is decided by the latest order not cancelled: a re-inspection replaces a fail', () => {
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'FAIL'), order('REPORTED', 'PASS')])).toBeNull();
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'FAIL'), order('QUOTED')])?.code).toBe('INSPECTION_OUTSTANDING');
    expect(decidingOrder([order('REPORTED', 'FAIL'), order('CANCELLED')])?.verdict).toBe('FAIL');
    expect(decidingOrder([order('CANCELLED')])).toBeNull();
  });
});

describe("the seller's accept", () => {
  it('waits for a site and a window on every inspected milestone', () => {
    const site = { country: 'SN' };
    const window = { from: '2026-12-01', to: '2026-12-02' };
    expect(siteRefusal([{ inspectionRequired: false }])).toBeNull();
    expect(siteRefusal([{ inspectionRequired: true, inspectionSite: site, inspectionWindow: window }])).toBeNull();
    expect(siteRefusal([{ inspectionRequired: true, inspectionSite: site, inspectionWindow: window }, { inspectionRequired: true }])?.code)
      .toBe('INSPECTION_SITE_REQUIRED');
  });
});
