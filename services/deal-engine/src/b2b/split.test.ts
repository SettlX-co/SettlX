import { allocate, collectDecision, releasedInDb, supplierCollectRef, type DueRow, type SaleShape } from './split';

const SALE: SaleShape = { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }] };
const P1: DueRow = { id: 'p1', seq: 1, amount: 500_000_000n };
const P2: DueRow = { id: 'p2', seq: 2, amount: 350_000_000n };

describe('what the database says was released', () => {
  it("is the sum of the RELEASED milestones' tranches, the last one taking the remainder", () => {
    expect(releasedInDb(SALE)).toBe(600_000_000n);
    const odd: SaleShape = { total: 1_000_000_001n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'RELEASED' }] };
    expect(releasedInDb(odd)).toBe(1_000_000_001n);
    expect(releasedInDb({ ...SALE, milestones: SALE.milestones.map((m) => ({ ...m, state: 'PENDING' })) })).toBe(0n);
  });
});

describe('splitting one collected transfer', () => {
  it('pays the supplier first, in seq order, and the trader the rest', () => {
    expect(allocate(600_000_000n, [P1])).toEqual({ paid: [P1], trader: 100_000_000n });
  });
  it('two releases bundled into one collection: both supplier rows, then the trader', () => {
    expect(allocate(1_000_000_000n, [P2, P1])).toEqual({ paid: [P1, P2], trader: 150_000_000n });
  });
  it('a row is paid in full or not at all, and the ones after it wait', () => {
    expect(allocate(400_000_000n, [P1, P2])).toEqual({ paid: [], trader: 400_000_000n });
    expect(allocate(500_000_000n, [P1, P2])).toEqual({ paid: [P1], trader: 0n });
  });
  it('nothing owed: all to the trader', () => {
    expect(allocate(7n, [])).toEqual({ paid: [], trader: 7n });
  });
});

describe('what a pass collects from a linked sale', () => {
  it('nothing while the chain released more than the database recorded (bookkeeping behind)', () => {
    expect(collectDecision({ balance: 1_000_000_000n, due: [P1], releasedOnChain: 1_000_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'CHAIN_AHEAD' });
  });
  it('the whole balance when it covers every DUE row', () => {
    expect(collectDecision({ balance: 600_000_000n, due: [P1], releasedOnChain: 600_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 600_000_000n, hold: null });
  });
  it("a short balance: only the rows it covers, the rest stays on the deal address, never handed to the trader", () => {
    expect(collectDecision({ balance: 600_000_000n, due: [P1, P2], releasedOnChain: 600_000_000n, releasedInDb: 1_000_000_000n }))
      .toEqual({ collect: 500_000_000n, hold: 'SHORT' });
    expect(collectDecision({ balance: 100n, due: [P1], releasedOnChain: 0n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'SHORT' });
  });
});

describe("a supplier row's collect reference", () => {
  it('derives from the collecting transfer, one per row', () => {
    expect(supplierCollectRef({ ref: '0xabc:3', tx: '0xabc', amount: 1n }, P1)).toBe('0xabc:3#b2b:p1');
  });
});
