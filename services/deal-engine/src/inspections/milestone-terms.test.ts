import { inspectionColumns, toMilestoneInspection } from './milestone-terms';

const site = { country: 'SN', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 770000000' };
const window = { from: '2026-12-01', to: '2026-12-05' };
const goods = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '' };

describe('the inspection columns the buyer writes on a milestone', () => {
  it('clears every column of a milestone that is not inspected', () => {
    for (const input of [undefined, null, false]) {
      expect(inspectionColumns(input, { inspectionRequired: true, inspectionSite: site, inspectionWindow: window })).toEqual({
        ok: true,
        value: {
          inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null, inspectionGoods: null,
          inspectionSite: null, inspectionWindow: null,
        },
      });
    }
  });

  it("keeps the seller's site and window when the buyer rewrites a milestone that stays inspected", () => {
    const r = inspectionColumns({ scopes: ['lab'], criteria: [{ name: 'Ash', limit: '≤ 2', unit: '%' }], goods },
      { inspectionRequired: true, inspectionSite: site, inspectionWindow: window });
    expect(r).toEqual({
      ok: true,
      value: {
        inspectionRequired: true, inspectionScopes: ['lab'],
        inspectionCriteria: [{ name: 'Ash', target: '', limit: '≤ 2', unit: '%' }],
        inspectionGoods: goods,
        inspectionSite: site, inspectionWindow: window,
      },
    });
  });

  it('starts a newly inspected milestone without a site', () => {
    const r = inspectionColumns({ scopes: ['quantity'], goods }, { inspectionRequired: false, inspectionSite: null, inspectionWindow: null });
    expect(r.ok && r.value.inspectionSite).toBeNull();
    expect(r.ok && r.value.inspectionWindow).toBeNull();
  });

  it('refuses terms the shared rule refuses, a missing quantity included', () => {
    expect(inspectionColumns({ scopes: [], goods }, null).ok).toBe(false);
    expect(inspectionColumns({ scopes: ['lab'] }, null).ok).toBe(false);
  });
});

describe('a milestone row as the order machine reads it', () => {
  it('takes the inspection fields and nothing else', () => {
    const at = new Date('2026-12-10T10:00:00Z');
    expect(toMilestoneInspection({
      id: 'm1', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['lab'],
      inspectionCriteria: [{ name: 'Ash', target: '', limit: '2', unit: '%' }], inspectionGoods: goods, inspectionWaivedAt: at, pct: 40,
    })).toEqual({
      id: 'm1', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['lab'],
      inspectionCriteria: [{ name: 'Ash', target: '', limit: '2', unit: '%' }], inspectionGoods: goods, inspectionWaivedAt: at,
    });
    expect(toMilestoneInspection({ id: 'm1', seq: 1, title: 'x' })).toEqual({
      id: 'm1', seq: 1, title: 'x', inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null,
      inspectionGoods: null, inspectionWaivedAt: null,
    });
  });
});
