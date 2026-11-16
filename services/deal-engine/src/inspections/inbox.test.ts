import { inboxItems, type InboxDeal } from './inbox';

const site = { country: 'SN' };
const window = { from: '2026-12-01', to: '2026-12-02' };

const deals: InboxDeal[] = [
  {
    id: 'd1', reference: 'SX-1', state: 'PROPOSED', buyerId: 'b1', sellerId: 's1', orders: [],
    milestones: [
      { seq: 1, inspectionRequired: true, inspectionSite: null, inspectionWindow: null },
      { seq: 2, inspectionRequired: false },
      { seq: 3, inspectionRequired: true, inspectionSite: site, inspectionWindow: window },
    ],
  },
  {
    id: 'd2', reference: 'SX-2', state: 'ACTIVE', buyerId: 'b1', sellerId: 's1', milestones: [],
    orders: [
      { id: 'o1', milestoneSeq: 1, status: 'QUOTED', verdict: null },
      { id: 'o2', milestoneSeq: 2, status: 'REPORTED', verdict: 'FAIL' },
      { id: 'o3', milestoneSeq: 3, status: 'SCHEDULED', verdict: null },
    ],
  },
];

describe('what waits on a buyer or a seller', () => {
  it("gives the seller the sites still to enter and the reports published", () => {
    expect(inboxItems('s1', deals)).toEqual([
      { dealId: 'd1', reference: 'SX-1', seq: 1, kind: 'SITE_MISSING', orderId: null, verdict: null },
      { dealId: 'd2', reference: 'SX-2', seq: 2, kind: 'REPORT_PUBLISHED', orderId: 'o2', verdict: 'FAIL' },
    ]);
  });

  it('gives the buyer the offers to choose and the reports published', () => {
    expect(inboxItems('b1', deals)).toEqual([
      { dealId: 'd2', reference: 'SX-2', seq: 1, kind: 'OFFERS_READY', orderId: 'o1', verdict: null },
      { dealId: 'd2', reference: 'SX-2', seq: 2, kind: 'REPORT_PUBLISHED', orderId: 'o2', verdict: 'FAIL' },
    ]);
  });

  it('gives nobody else anything, and no site to enter once the deal is agreed', () => {
    expect(inboxItems('x', deals)).toEqual([]);
    expect(inboxItems('s1', [{ ...deals[0], state: 'ACCEPTED' }])).toEqual([]);
  });
});
