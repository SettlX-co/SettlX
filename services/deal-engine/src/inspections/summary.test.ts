import type { InspectionScope } from '@settlx/shared';
import { NOT_HELD, outspectionRequest, quoteDeadline } from './summary';

const input = {
  deal: {
    reference: 'SX-2026-0042', productType: 'AGRI', assetDescription: '500 t raw cashew nuts, W320', hsCode: '080131',
    incoterm: 'FOB', originCountry: 'CI', destinationCountry: 'VN',
  },
  milestone: {
    seq: 2, title: 'Loading at Abidjan', description: 'Second shipment',
    scopes: ['quantity', 'lab', 'loading'] as InspectionScope[],
    criteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
    goods: { quantity: '500', unit: 't' as const, packing: 'bags' as const, packingDetail: '50 kg jute bags' },
    site: { country: 'CI', city: 'Abidjan', siteType: 'warehouse' as const, address: 'Zone portuaire, Mag. 12', contactName: 'K. Kouassi', contactPhone: '+225 07 00 00 00' },
    window: { from: '2026-12-10', to: '2026-12-14' },
  },
  today: '2026-11-20',
};

describe("the request laid out as Outspection's form", () => {
  it('gives the fields in the form\'s order', () => {
    expect(outspectionRequest(input).fields.map((f) => f.label)).toEqual([
      'Title', 'Product category', 'Total quantity and unit', 'Packing', 'Description',
      'What the inspector should look out for', 'Reporting format', 'Job type', 'Quote deadline',
      'Site', 'Window', 'Site contact',
    ]);
  });

  it('fills each from the deal and the milestone, the quantity and packing the buyer stated included', () => {
    const v = Object.fromEntries(outspectionRequest(input).fields.map((f) => [f.label, f.value]));
    expect(v.Title).toBe('SX-2026-0042 · milestone 2: Loading at Abidjan');
    expect(v['Product category']).toBe('Agricultural products (HS 080131)');
    expect(v['Total quantity and unit']).toBe('500 t');
    expect(v.Packing).toBe('Bags (50 kg jute bags)');
    expect(v.Description).toBe('500 t raw cashew nuts, W320. Second shipment. Incoterm FOB. From CI to VN');
    expect(v['What the inspector should look out for']).toBe('Moisture: limit ≤ 10 %; KOR: limit ≥ 47 lbs');
    expect(v['Reporting format']).toBe('PDF report with photos and the laboratory certificate, with a result for each criterion above');
    expect(v['Job type']).toBe('Quantity check, Laboratory analysis, Loading supervision');
    expect(v['Quote deadline']).toBe('2026-12-07');
    expect(v.Site).toBe('Warehouse, Zone portuaire, Mag. 12, Abidjan, CI');
    expect(v.Window).toBe('2026-12-10 to 2026-12-14');
    expect(v['Site contact']).toBe('K. Kouassi, +225 07 00 00 00');
  });

  it('names the packing alone without a detail, and says so when a milestone holds no quantity', () => {
    const plain = outspectionRequest({ ...input, milestone: { ...input.milestone, goods: { ...input.milestone.goods, packing: 'bulk', packingDetail: '' } } });
    expect(plain.fields.find((f) => f.label === 'Packing')?.value).toBe('Bulk');
    const none = outspectionRequest({ ...input, milestone: { ...input.milestone, goods: null } });
    expect(none.fields.find((f) => f.label === 'Total quantity and unit')?.value).toBe(NOT_HELD);
    expect(none.fields.find((f) => f.label === 'Packing')?.value).toBe(NOT_HELD);
  });

  it('copies as one field a line', () => {
    const r = outspectionRequest(input);
    expect(r.text.split('\n')).toHaveLength(r.fields.length);
    expect(r.text.split('\n')[0]).toBe('Title: SX-2026-0042 · milestone 2: Loading at Abidjan');
  });

  it('asks for quotes three days before the window opens, never before tomorrow', () => {
    expect(quoteDeadline('2026-11-20', { from: '2026-12-10', to: '2026-12-14' })).toBe('2026-12-07');
    expect(quoteDeadline('2026-11-20', { from: '2026-11-22', to: '2026-11-25' })).toBe('2026-11-21');
    expect(quoteDeadline('2026-11-20', null)).toBe('2026-11-21');
  });
});
