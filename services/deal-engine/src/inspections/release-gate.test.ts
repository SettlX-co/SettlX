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

describe('who hears the release gate', () => {
  // server.ts cannot be loaded in a test (it starts the server), so its
  // routes are read, as error-code-coverage.test.ts reads them. The gate's
  // answer names a milestone's inspection outcome (failed, conditional,
  // outstanding): only a caller already resolved as an approver of the deal,
  // or as one of its parties, may hear it.
  const server = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.ts'), 'utf8') as string;
  const handler = (route: string, method = 'post') => {
    const start = server.indexOf(`app.${method}('${route}'`);
    expect(start).toBeGreaterThan(-1);
    const end = server.indexOf('\napp.', start + 1);
    return server.slice(start, end < 0 ? undefined : end);
  };

  it.each(['/v1/deals/:id/milestones/:seq/release/propose', '/v1/deals/:id/milestones/:seq/release/cosign'])(
    'answers on %s only after the caller is resolved as an approver', (route) => {
      const body = handler(route);
      const approver = body.indexOf('if (!approver) return;');
      const gate = body.indexOf('inspectionBlocksRelease(');
      expect(approver).toBeGreaterThan(-1);
      expect(gate).toBeGreaterThan(approver);
    },
  );

  it('answers on the sign route only after the caller is found to be the buyer or the seller', () => {
    const body = handler('/v1/deals/:id/securex/sign/:action', 'get');
    expect(body.indexOf('inspectionBlocksRelease(')).toBeGreaterThan(body.indexOf('if (!party) return reply.code(403)'));
  });
});
