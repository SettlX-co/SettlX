import {
  inspectionSiteMissing, isIsoDate, nextInspectionActor, parseInspectionGoods, parseInspectionSite, parseInspectionTerms,
  parseInspectionWindow, rankOffers,
} from './inspections';

const goods = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '50 kg jute bags' };

describe('inspection terms the buyer sets on a milestone', () => {
  it('keeps the scopes once each, the criteria trimmed, and the quantity and packing to inspect', () => {
    const r = parseInspectionTerms({
      scopes: ['quantity', 'lab', 'quantity'],
      criteria: [{ name: ' Moisture ', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', limit: '≥ 47', unit: 'lbs' }],
      goods,
    });
    expect(r).toEqual({
      ok: true,
      value: {
        scopes: ['quantity', 'lab'],
        criteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
        goods,
      },
    });
  });

  it.each([
    [{ scopes: [], goods }, /at least one/],
    [{ scopes: ['taste'], goods }, /unknown inspection scope/],
    [{ scopes: ['lab'], criteria: [{ name: '', limit: '1' }], goods }, /needs a name/],
    [{ scopes: ['lab'], criteria: [{ name: 'Ash' }], goods }, /target or a limit/],
    [{ scopes: ['lab'], criteria: [{ name: 'Ash', limit: '1' }, { name: 'ash', limit: '2' }], goods }, /twice/],
    [{ scopes: ['lab'] }, /quantity/],
    [null, /object/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionTerms(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });
});

describe('the quantity and packing the buyer states', () => {
  it('takes a quantity above zero, a known unit and packing, and an optional packing detail', () => {
    expect(parseInspectionGoods({ quantity: ' 12.5 ', unit: 'containers', packing: 'containers' }))
      .toEqual({ ok: true, value: { quantity: '12.5', unit: 'containers', packing: 'containers', packingDetail: '' } });
    expect(parseInspectionGoods({ quantity: 20, unit: 'bags', packing: 'bulk', packingDetail: ' loose ' }))
      .toEqual({ ok: true, value: { quantity: '20', unit: 'bags', packing: 'bulk', packingDetail: 'loose' } });
  });

  it.each([
    [{ ...goods, quantity: '0' }, /quantity/],
    [{ ...goods, quantity: '-3' }, /quantity/],
    [{ ...goods, quantity: 'lots' }, /quantity/],
    [{ ...goods, unit: 'kg' }, /unit/],
    [{ ...goods, packing: 'crates' }, /packing/],
    [{ ...goods, packingDetail: 'x'.repeat(201) }, /packing detail/],
    [undefined, /quantity/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionGoods(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });
});

describe('the inspection site and window the seller gives', () => {
  const site = { country: 'sn', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 77 000 00 00' };

  it('accepts a full site and upper-cases the country', () => {
    expect(parseInspectionSite(site)).toEqual({ ok: true, value: { ...site, country: 'SN' } });
  });

  it.each([
    [{ ...site, country: 'Senegal' }, /alpha-2/],
    [{ ...site, siteType: 'ship' }, /site type/],
    [{ ...site, city: ' ' }, /city/],
    [{ ...site, contactPhone: 'call me' }, /phone/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionSite(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });

  it('takes a window of real dates that starts today or later and ends after it starts', () => {
    expect(parseInspectionWindow({ from: '2026-12-01', to: '2026-12-05' }, '2026-11-16'))
      .toEqual({ ok: true, value: { from: '2026-12-01', to: '2026-12-05' } });
    expect(parseInspectionWindow({ from: '2026-12-05', to: '2026-12-01' }, '2026-11-16').ok).toBe(false);
    expect(parseInspectionWindow({ from: '2026-11-15', to: '2026-12-01' }, '2026-11-16').ok).toBe(false);
    expect(parseInspectionWindow({ from: '2026-02-30', to: '2026-03-01' }, '2026-01-01').ok).toBe(false);
  });

  it('reads ISO dates only', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('28/02/2026')).toBe(false);
    expect(isIsoDate(20260228)).toBe(false);
  });

  it('says a site is missing only on an inspected milestone without site or window', () => {
    expect(inspectionSiteMissing({ inspectionRequired: false })).toBe(false);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: site, inspectionWindow: null })).toBe(true);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: null, inspectionWindow: { from: 'a', to: 'b' } })).toBe(true);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: site, inspectionWindow: { from: 'a', to: 'b' } })).toBe(false);
  });
});

describe('offers and who acts next', () => {
  it('ranks offers by price, then by the earliest proposed date, undated last', () => {
    const ranked = rankOffers([
      { id: 'a', price: '500.00', proposedDate: '2026-12-01' },
      { id: 'b', price: '450.00', proposedDate: null },
      { id: 'c', price: '450.00', proposedDate: '2026-12-03' },
    ]);
    expect(ranked.map((o) => o.id)).toEqual(['c', 'b', 'a']);
  });

  it.each([
    ['REQUESTED', null, null, 'OPERATOR'],
    ['QUOTING', null, null, 'OPERATOR'],
    ['QUOTED', null, null, 'BUYER'],
    ['ACCEPTED', null, null, 'OPERATOR'],
    ['SCHEDULED', null, null, 'OPERATOR'],
    ['REPORTED', 'PASS', null, null],
    ['REPORTED', 'CONDITIONAL', null, 'BUYER'],
    ['REPORTED', 'CONDITIONAL', '2026-12-10T10:00:00Z', null],
    ['REPORTED', 'FAIL', null, 'BUYER'],
    ['CLOSED', 'PASS', null, null],
    ['CANCELLED', null, null, null],
  ] as const)('%s %s (accepted with reserve: %s) waits on %s', (status, verdict, conditionalAcceptedAt, who) => {
    expect(nextInspectionActor({ status, verdict, conditionalAcceptedAt })).toBe(who);
  });

  it('keeps a cancelled order waiting on SettlX until a refund it owes the buyer is paid', () => {
    const cancelled = { status: 'CANCELLED' as const, verdict: null };
    expect(nextInspectionActor({ ...cancelled, refundDue: '300.00', refundPaidAt: null })).toBe('OPERATOR');
    expect(nextInspectionActor({ ...cancelled, refundDue: '300.00', refundPaidAt: '2026-12-01T10:00:00Z' })).toBeNull();
    expect(nextInspectionActor({ ...cancelled, refundDue: null })).toBeNull();
  });
});
