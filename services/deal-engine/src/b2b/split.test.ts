import { trancheOf } from '../securex/actions';
import { releasedToSeller } from './released';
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
    expect(allocate(600_000_000n, [P1])).toEqual({ paid: [P1], trader: 100_000_000n, held: 0n });
  });
  it('two releases bundled into one collection: both supplier rows, then the trader', () => {
    expect(allocate(1_000_000_000n, [P2, P1])).toEqual({ paid: [P1, P2], trader: 150_000_000n, held: 0n });
  });
  it('a row is paid in full or not at all; while one is left unpaid the trader gets nothing and the rest is held', () => {
    expect(allocate(400_000_000n, [P1, P2])).toEqual({ paid: [], trader: 0n, held: 400_000_000n });
    expect(allocate(500_000_000n, [P1, P2])).toEqual({ paid: [P1], trader: 0n, held: 0n });
    expect(allocate(600_000_000n, [P1, P2])).toEqual({ paid: [P1], trader: 0n, held: 100_000_000n });
  });
  it('nothing owed: all to the trader', () => {
    expect(allocate(7n, [])).toEqual({ paid: [], trader: 7n, held: 0n });
  });
});

describe('what a pass collects from a linked sale', () => {
  it('nothing while the chain released more than the database recorded (bookkeeping behind)', () => {
    expect(collectDecision({ balance: 1_000_000_000n, held: 0n, due: [P1], releasedOnChain: 1_000_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'CHAIN_AHEAD' });
  });
  it('the whole balance when it covers every DUE row', () => {
    expect(collectDecision({ balance: 600_000_000n, held: 0n, due: [P1], releasedOnChain: 600_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 600_000_000n, hold: null });
  });
  it('the whole balance when, with the money held on the link, it covers every DUE row', () => {
    expect(collectDecision({ balance: 600_000_000n, held: 400_000_000n, due: [P1, P2], releasedOnChain: 1_000_000_000n, releasedInDb: 1_000_000_000n }))
      .toEqual({ collect: 600_000_000n, hold: null });
  });
  it("a short balance: only the rows it covers, the rest stays on the deal address, never handed to the trader", () => {
    expect(collectDecision({ balance: 600_000_000n, held: 0n, due: [P1, P2], releasedOnChain: 600_000_000n, releasedInDb: 1_000_000_000n }))
      .toEqual({ collect: 500_000_000n, hold: 'SHORT' });
    expect(collectDecision({ balance: 100n, held: 0n, due: [P1], releasedOnChain: 0n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'SHORT' });
  });
  it('a short balance counts the money held: only what the covered rows still need', () => {
    expect(collectDecision({ balance: 200_000_000n, held: 400_000_000n, due: [P1, P2], releasedOnChain: 1_000_000_000n, releasedInDb: 1_000_000_000n }))
      .toEqual({ collect: 100_000_000n, hold: 'SHORT' });
  });
  it('a short balance whose covered rows the held money already pays: the whole balance, so a split runs and pays them', () => {
    const p0: DueRow = { id: 'p0', seq: 0, amount: 100_000_000n };
    const p2: DueRow = { id: 'p2', seq: 2, amount: 500_000_000n };
    expect(collectDecision({ balance: 150_000_000n, held: 400_000_000n, due: [p0, p2], releasedOnChain: 1n, releasedInDb: 1n }))
      .toEqual({ collect: 150_000_000n, hold: 'SHORT' });
  });
});

describe('a release out of seq order between a pass deciding and its split (review C1)', () => {
  it('holds the transfer on the link instead of paying the trader, and pays both rows from the next collection', () => {
    // Sale 1000: M1 60% (T1 600, supplier 500), M2 40% (T2 400, supplier 350). M2 is released first.
    const first = collectDecision({ balance: 400_000_000n, held: 0n, due: [P2], releasedOnChain: 400_000_000n, releasedInDb: 400_000_000n });
    expect(first).toEqual({ collect: 400_000_000n, hold: null });
    // M1 is released and recorded before the split reads the DUE rows.
    const split1 = allocate(first.collect + 0n, [P1, P2]);
    expect(split1).toEqual({ paid: [], trader: 0n, held: 400_000_000n });
    const second = collectDecision({ balance: 600_000_000n, held: split1.held, due: [P1, P2], releasedOnChain: 1_000_000_000n, releasedInDb: 1_000_000_000n });
    expect(second).toEqual({ collect: 600_000_000n, hold: null });
    expect(allocate(second.collect + split1.held, [P1, P2])).toEqual({ paid: [P1, P2], trader: 150_000_000n, held: 0n });
  });
});

/** A small seeded generator: the property runs the same sequences every time. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('conservation over any order of releases, records, collections and splits', () => {
  it('supplier paid + trader paid + held equals what was collected; the trader is never paid while a DUE row is unpaid; all is paid out in the end', () => {
    for (let run = 0; run < 400; run++) {
      const r = rng(run + 1);
      const int = (n: number) => Math.floor(r() * n);
      const n = 1 + int(4);
      const pcts = Array.from({ length: n }, () => 1);
      for (let i = 0; i < 100 - n; i++) pcts[int(n)]++;
      const total = BigInt(1_000 + int(10_000_000));
      const ms = pcts.map((pct, i) => ({ seq: i + 1, pct }));
      const tranche = ms.map((m) => trancheOf({ milestones: ms }, total, m.seq));
      const owed = tranche.map((t) => (t === 0n ? 0n : BigInt(Math.floor(r() * Number(t))) + 1n));
      const state = ms.map(() => 'PENDING');
      const onChain = new Set<number>();
      const recorded = new Set<number>();
      const paidRows = new Set<number>();
      let balance = 0n, held = 0n, collected = 0n, supplier = 0n, trader = 0n;
      const pending: bigint[] = [];
      const due = (): DueRow[] => [...recorded].filter((i) => !paidRows.has(i) && owed[i] > 0n)
        .map((i) => ({ id: `p${i}`, seq: i + 1, amount: owed[i] }));
      const releasedOnChain = () => [...onChain].reduce((s, i) => s + tranche[i], 0n);
      const sale = (): SaleShape => ({ total, milestones: ms.map((m, i) => ({ ...m, state: state[i] })) });
      const split = (amount: bigint) => {
        const plan = allocate(amount + held, due());
        for (const p of plan.paid) { paidRows.add(Number(p.id.slice(1))); supplier += p.amount; }
        // Never paid while a row the database owes is left unpaid.
        if (plan.trader > 0n) expect(due()).toEqual([]);
        trader += plan.trader;
        held = plan.held;
      };
      const pass = () => {
        const d = collectDecision({ balance, held, due: due(), releasedOnChain: releasedOnChain(), releasedInDb: releasedInDb(sale()) });
        if (d.collect > 0n) { balance -= d.collect; collected += d.collect; pending.push(d.collect); }
      };
      for (let step = 0; step < 60; step++) {
        const k = int(4);
        if (k === 0) {
          const open = ms.map((_m, i) => i).filter((i) => !onChain.has(i));
          if (open.length) { const i = open[int(open.length)]; onChain.add(i); balance += tranche[i]; }
        } else if (k === 1) {
          const behind = [...onChain].filter((i) => !recorded.has(i));
          if (behind.length) { const i = behind[int(behind.length)]; recorded.add(i); state[i] = 'RELEASED'; }
        } else if (k === 2) {
          pass();
        } else if (pending.length) {
          split(pending.shift()!);
        }
        expect(supplier + trader + held).toBe(collected - pending.reduce((s, x) => s + x, 0n));
      }
      // Everything released and recorded, then passes and splits until nothing moves.
      for (let i = 0; i < n; i++) { if (!onChain.has(i)) { onChain.add(i); balance += tranche[i]; } recorded.add(i); state[i] = 'RELEASED'; }
      for (let guard = 0; guard < 20 && (balance > 0n || pending.length); guard++) {
        while (pending.length) split(pending.shift()!);
        pass();
      }
      while (pending.length) split(pending.shift()!);
      expect(supplier + trader + held).toBe(collected);
      expect(balance).toBe(0n);
      expect(held).toBe(0n);
      expect(supplier).toBe(owed.reduce((s, x) => s + x, 0n));
      expect(trader).toBe(total - supplier);
    }
  });
});

describe("a supplier row's collect reference", () => {
  it('derives from the collecting transfer, one per row', () => {
    expect(supplierCollectRef({ ref: '0xabc:3', tx: '0xabc', amount: 1n }, P1)).toBe('0xabc:3#b2b:p1');
  });
});

describe('a refunded sale with a supplier row released before the refund', () => {
  it('fed what the escrow released to the seller, not its total, the pass collects and the split pays the row', () => {
    // M2 (400) released and recorded, then the sale refunded: the escrow reads released = 1000, the seller got 400.
    const sale: SaleShape = { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 60, state: 'REFUNDED' }, { seq: 2, pct: 40, state: 'RELEASED' }] };
    const toSeller = releasedToSeller([{ tx: '0xr2', index: 4, amount: 400_000_000n }], [{ tx: '0xr2', index: 5 }]);
    const d = collectDecision({ balance: 400_000_000n, held: 0n, due: [P2], releasedOnChain: toSeller, releasedInDb: releasedInDb(sale) });
    expect(d).toEqual({ collect: 400_000_000n, hold: null });
    expect(allocate(d.collect, [P2])).toEqual({ paid: [P2], trader: 50_000_000n, held: 0n });
    // The escrow's own `released` would have held it for good.
    expect(collectDecision({ balance: 400_000_000n, held: 0n, due: [P2], releasedOnChain: 1_000_000_000n, releasedInDb: releasedInDb(sale) }).hold).toBe('CHAIN_AHEAD');
  });
});
