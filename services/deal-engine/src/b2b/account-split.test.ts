import { splitLinkedSaleAccount, type AccountSplitDeps } from './account-split';
import { fakeSplitPort } from './fake-port.fixture';
import { RELEASE_UNRECORDED_PASSES } from './sale-split';
import type { SplitContext } from './split';

const P1 = { id: 'p1', seq: 1, amount: 500_000_000n };
const P2 = { id: 'p2', seq: 2, amount: 350_000_000n };
const CTX: SplitContext = {
  linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
  supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
  sale: { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }] },
  due: [P1], held: 0n, splitRefs: [],
};
const ADDR = '0xTraderSale';
const SALE = { dealId: 'sale', traderId: 'trader', escrowDealId: '0xchainsale', state: 'ACTIVE' };
type Transfer = { ref: string; tx: string; amount: bigint; block: number };

/**
 * The sale's deal address and the hot wallet: `bal` is what the address holds now, `releasedToSeller` what the
 * escrow paid it by the view's block (`releasedAt` by any other block). The chain view reads both at `block`;
 * `arrives` lands money after that read (a release that comes in meanwhile). A collect mines in the next block.
 */
function world(ctx: SplitContext, balance: bigint, releasedToSeller: bigint, earlier: Transfer[] = []) {
  const f = fakeSplitPort(ctx);
  let bal = balance;
  const transfers = [...earlier];
  const collects: bigint[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const completed: string[] = [];
  const alarms: Array<[string, bigint]> = [];
  const unrecorded: Array<[string, bigint, bigint]> = [];
  /** What the next alarm writes do: fail, or record. */
  const writes = { failDivert: false, failUnrecorded: false };
  const chain = {
    block: 100, releasedToSeller, releasedAt: null as ((block: number) => bigint) | null,
    fail: null as string | null, arrives: 0n, sendPending: false,
  };
  const context = f.port.context;
  f.port.context = async (id, dec) => { calls.push('context'); return context(id, dec); };
  const deps: AccountSplitDeps = {
    port: f.port, sink: f.sink, decimals: 6, hotWalletAddress: '0xHot',
    collectedFrom: async () => transfers,
    canCollect: async () => true,
    collect: async (_a, amount) => {
      calls.push('collect');
      collects.push(amount); bal -= amount;
      transfers.push({ ref: `0xc${transfers.length + 1}:0`, tx: `0xc${transfers.length + 1}`, amount, block: chain.block + 1 });
    },
    balance: async () => bal,
    chainView: async () => {
      calls.push('chain');
      if (chain.fail) throw new Error(chain.fail);
      const view = { balance: bal, releasedToSeller: chain.releasedToSeller, block: chain.block };
      bal += chain.arrives;
      return view;
    },
    releasedToSellerAt: async (_a, _id, block) => {
      calls.push(`at:${block}`);
      return chain.releasedAt ? chain.releasedAt(block) : chain.releasedToSeller;
    },
    hotWalletSendPending: async () => chain.sendPending,
    divertAlarm: async (id, missing) => {
      if (writes.failDivert) throw new Error('db down');
      alarms.push([id, missing]);
    },
    releaseUnrecordedAlarm: async (id, chainReleased, dbReleased) => {
      if (writes.failUnrecorded) throw new Error('db down');
      unrecorded.push([id, chainReleased, dbReleased]);
    },
    dealReturnRefsAmong: async (refs) => new Set(refs.filter((r) => f.credits.some((c) => c.kind === 'DEAL_RETURN' && c.ref === r))),
    redemption: async () => ({ redemptionRef: '0xred', payoutNonce: null }),
    completePurchase: async (id) => { completed.push(id); },
    log: (m) => { logs.push(m); },
    now: () => 1_800_000_000_000,
  };
  return { deps, f, collects, calls, logs, completed, alarms, unrecorded, writes, chain, transfers, bal: () => bal };
}

describe('the account sweep of a secure back-to-back sale', () => {
  it("collects the released tranche and pays the supplier's account first, the trader's account the rest", async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([600_000_000n]);
    expect(w.f.credits.map((c) => [c.userId, c.kind, c.amount, c.ref])).toEqual([
      ['supplier', 'B2B_SUPPLIER', '500.0', 'b2b:p1'],
      ['trader', 'DEAL_RETURN', '100.0', '0xc1:0'],
    ]);
    expect(r).toEqual({ credited: 2, collected: 1, balance: 0n, waiting: 0 });
    expect(w.alarms).toEqual([]);
  });

  it('reads the chain, then the database once, decides, collects, and guards the new transfer at its own block', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.calls).toEqual(['chain', 'context', 'collect', 'at:101']);
  });

  it('collects nothing while the chain released more to the seller than the database recorded', async () => {
    const w = world(CTX, 1_000_000_000n, 1_000_000_000n);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.f.credits).toEqual([]);
  });

  it('splits a transfer collected before a crash, without collecting again', async () => {
    const w = world(CTX, 0n, 600_000_000n, [{ ref: '0xold:0', tx: '0xold', amount: 600_000_000n, block: 50 }]);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.f.credits.map((c) => c.kind)).toEqual(['B2B_SUPPLIER', 'DEAL_RETURN']);
    // A second pass changes nothing.
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.f.credits).toHaveLength(2);
  });

  it("never splits a transfer another deal already holds (a public deal's payout, or its loan's repayment): it waits, alarmed, and the address stays open", async () => {
    const w = world(CTX, 0n, 600_000_000n, [{ ref: '0xheld:0', tx: '0xheld', amount: 600_000_000n, block: 50 }]);
    const asked: string[][] = [];
    w.deps.publicRefsAmong = async (refs) => { asked.push(refs); return new Set(refs.filter((r) => r === '0xheld:0')); };
    const out = await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(asked).toEqual([['0xheld:0']]);
    expect(w.f.credits).toEqual([]);
    expect(out.waiting).toBe(1);
    expect(w.logs.filter((m) => /ALARM.*another deal/.test(m))).toHaveLength(1);
  });

  it("leaves a collected transfer unsplit while the escrow had released more by its block than the database recorded, and splits it once the release's DUE row is there", async () => {
    // M1 (600) was collected and split earlier. A second collect, sent again after a receipt timeout, took M2's 400
    // at block 120, before M2's bookkeeping ran: by then the escrow had released 1000 to the seller, the database 600.
    const paidM1 = { ...CTX, due: [], splitRefs: ['0xm1:0'] };
    const w = world(paidM1, 0n, 1_000_000_000n, [
      { ref: '0xm1:0', tx: '0xm1', amount: 600_000_000n, block: 50 },
      { ref: '0xm2:0', tx: '0xm2', amount: 400_000_000n, block: 120 },
    ]);
    w.chain.block = 130;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.f.credits).toEqual([]);
    expect(w.logs.filter((m) => /waits/.test(m))).toHaveLength(1);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.logs.filter((m) => /waits/.test(m))).toHaveLength(1);
    // M2's release is recorded: RELEASED, and the supplier's row for it DUE.
    w.f.state.sale = { ...w.f.state.sale, milestones: w.f.state.sale.milestones.map((m) => ({ ...m, state: 'RELEASED' })) };
    w.f.state.due = [P2];
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.f.credits.map((c) => [c.userId, c.kind, c.amount])).toEqual([
      ['supplier', 'B2B_SUPPLIER', '350.0'],
      ['trader', 'DEAL_RETURN', '50.0'],
    ]);
  });

  it('reads the release count at a transfer block only when the view cannot vouch for it', async () => {
    const w = world(CTX, 0n, 600_000_000n, [{ ref: '0xold:0', tx: '0xold', amount: 600_000_000n, block: 50 }]);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.calls.filter((c) => c.startsWith('at:'))).toEqual([]);
  });

  it('does not collect again while a hot-wallet send is not mined yet, and says so once', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    w.chain.sendPending = true;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.logs.filter((m) => /not mined/.test(m))).toHaveLength(1);
    w.chain.sendPending = false;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([600_000_000n]);
  });

  it('does not collect on a view older than a transfer it already sees: that balance may be gone', async () => {
    const w = world(CTX, 0n, 600_000_000n, [{ ref: '0xlate:0', tx: '0xlate', amount: 600_000_000n, block: 101 }]);
    // At the view's block (100) the address still held the 600 the collect at 101 took.
    w.deps.chainView = async () => ({ balance: 600_000_000n, releasedToSeller: 600_000_000n, block: 100 });
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.alarms).toEqual([]);
  });

  it('a short balance: only the rows it covers are collected; the rest waits, and the trader gets nothing from it', async () => {
    const both = { ...CTX, due: [P1, P2], sale: { ...CTX.sale, milestones: CTX.sale.milestones.map((m) => ({ ...m, state: 'RELEASED' })) } };
    const w = world(both, 600_000_000n, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([500_000_000n]);
    expect(w.f.credits.map((c) => [c.kind, c.amount])).toEqual([['B2B_SUPPLIER', '500.0']]);
    expect(r.balance).toBe(100_000_000n);
  });

  it('counts what the link holds: held money and a small balance together pay the row, and the whole balance is collected', async () => {
    // Without the held 400 (from a transfer split earlier), a balance of 100 could not cover P1 and nothing would be collected.
    const w = world({ ...CTX, held: 400_000_000n, splitRefs: ['0xh:0'] }, 100_000_000n, 600_000_000n,
      [{ ref: '0xh:0', tx: '0xh', amount: 400_000_000n, block: 50 }]);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([100_000_000n]);
    expect(w.f.credits.map((c) => [c.userId, c.kind, c.amount])).toEqual([['supplier', 'B2B_SUPPLIER', '500.0']]);
    expect(w.f.state.held).toBe(0n);
  });

  it('collects exactly what it decided from the view, never what the address holds by the time it collects', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    w.chain.arrives = 400_000_000n;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([600_000_000n]);
    expect(w.bal()).toBe(400_000_000n);
  });

  it('fails closed: a chain read that fails or does not add up collects and splits nothing, says so once, and leaves the balance unknown', async () => {
    const w = world(CTX, 600_000_000n, 0n, [{ ref: '0xold:0', tx: '0xold', amount: 100_000_000n, block: 50 }]);
    w.chain.fail = 'released to the seller reads above what the escrow released';
    const r = await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.f.credits).toEqual([]);
    expect(r.balance).toBeNull();
    expect(w.logs.filter((m) => /chain read/.test(m))).toHaveLength(1);
    // Once it reads again, the earlier transfer is split, the sale collected, and a later failure is said again.
    w.chain.fail = null;
    w.chain.releasedToSeller = 600_000_000n;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([600_000_000n]);
    expect(w.f.credits.map((c) => [c.kind, c.amount])).toEqual([['B2B_SUPPLIER', '500.0'], ['DEAL_RETURN', '200.0']]);
    w.chain.fail = 'rpc down';
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.logs.filter((m) => /chain read/.test(m))).toHaveLength(2);
  });

  it('says a hold once while it lasts, whatever the balance does, and again when it comes back', async () => {
    const w = world(CTX, 1_000_000_000n, 1_000_000_000n);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    w.chain.arrives = 1n;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.logs.filter((m) => /released more/.test(m))).toHaveLength(1);
    // The hold clears (the collect itself waits on a send in flight), then comes back.
    w.chain.arrives = 0n;
    w.chain.releasedToSeller = 600_000_000n;
    w.chain.sendPending = true;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    w.chain.releasedToSeller = 1_000_000_000n;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.logs.filter((m) => /released more/.test(m))).toHaveLength(2);
  });

  it('raises an alarm once when released money left the address other than into the hot wallet', async () => {
    // 600 released to the seller; 100 collected earlier; 200 left on the address: 300 went elsewhere.
    const w = world({ ...CTX, splitRefs: ['0xa:0'] }, 200_000_000n, 600_000_000n, [{ ref: '0xa:0', tx: '0xa', amount: 100_000_000n, block: 50 }]);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.alarms).toEqual([['sale', 300_000_000n]]);
    expect(w.logs.filter((m) => /ALARM/.test(m))).toHaveLength(1);
  });

  it('a sale with no escrow yet is not collected', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, { ...SALE, escrowDealId: null }, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.calls).not.toContain('chain');
    expect(r.balance).toBe(600_000_000n);
  });

  it('a sale whose split context is gone is not collected, and says so once', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    w.f.port.context = async () => null;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.logs.filter((m) => /no split context/.test(m))).toHaveLength(1);
  });

  it('completes the purchase of a COMPLETED sale with no DUE row left, every pass, and survives its failure', async () => {
    const w = world({ ...CTX, due: [] }, 0n, 0n);
    await splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR);
    expect(w.completed).toEqual(['sale']);
    w.deps.completePurchase = async () => { throw new Error('db down'); };
    await expect(splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR)).resolves.toBeDefined();
    expect(w.logs.some((m) => /purchase/.test(m))).toBe(true);
  });

  it('still retries the completion while the chain cannot be read', async () => {
    const w = world({ ...CTX, due: [] }, 0n, 0n);
    w.chain.fail = 'rpc down';
    await splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR);
    expect(w.completed).toEqual(['sale']);
  });

  it('does not try to complete the purchase while a DUE row is unpaid, or while the sale runs', async () => {
    const w = world(CTX, 0n, 0n);
    await splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR);
    const v = world({ ...CTX, due: [] }, 0n, 0n);
    await splitLinkedSaleAccount(v.deps, SALE, ADDR);
    expect([...w.completed, ...v.completed]).toEqual([]);
  });
});

describe('a release the chain made and the database never recorded', () => {
  // The escrow released 1000 to the seller, the database recorded 600: M2's bookkeeping failed after its release on
  // chain, and nothing retries it, so the sale is held for good until an operator records it.
  const ahead = (dealId: string) => ({ sale: { ...SALE, dealId }, w: world(CTX, 1_000_000_000n, 1_000_000_000n) });
  const passes = async (w: ReturnType<typeof world>, sale: typeof SALE, n: number) => {
    for (let i = 0; i < n; i++) await splitLinkedSaleAccount(w.deps, sale, ADDR);
  };

  it(`raises the platform alarm once after ${RELEASE_UNRECORDED_PASSES} passes held, and logs an error`, async () => {
    const { sale, w } = ahead('sale-unrecorded-1');
    await passes(w, sale, RELEASE_UNRECORDED_PASSES);
    expect(w.unrecorded).toEqual([]);
    await passes(w, sale, 1);
    expect(w.unrecorded).toEqual([['sale-unrecorded-1', 1_000_000_000n, 600_000_000n]]);
    expect(w.logs.filter((m) => /^ERROR: .*not recorded/.test(m))).toHaveLength(1);
    await passes(w, sale, 5);
    expect(w.unrecorded).toHaveLength(1);
    expect(w.collects).toEqual([]);
  });

  it('writes the alarm again next pass when its write failed', async () => {
    const { sale, w } = ahead('sale-unrecorded-2');
    w.writes.failUnrecorded = true;
    await passes(w, sale, RELEASE_UNRECORDED_PASSES + 1);
    expect(w.unrecorded).toEqual([]);
    w.writes.failUnrecorded = false;
    await passes(w, sale, 1);
    expect(w.unrecorded).toHaveLength(1);
  });

  it('counts again from nothing once the database caught up', async () => {
    const { sale, w } = ahead('sale-unrecorded-3');
    await passes(w, sale, RELEASE_UNRECORDED_PASSES);
    // Recorded meanwhile (the operator's repair, or a late bookkeeping): the chain and the database agree.
    w.chain.releasedToSeller = 600_000_000n;
    w.chain.sendPending = true;
    await passes(w, sale, 1);
    w.chain.releasedToSeller = 1_000_000_000n;
    await passes(w, sale, RELEASE_UNRECORDED_PASSES);
    expect(w.unrecorded).toEqual([]);
  });
});

describe('the divert alarm', () => {
  it("keeps the sale's address open while its write fails, so that the next pass writes it", async () => {
    // 600 released, 0 on the address, nothing collected: 600 went elsewhere. A closed address would never be read again.
    const w = world({ ...CTX, splitRefs: [] }, 0n, 600_000_000n);
    w.writes.failDivert = true;
    const sale = { ...SALE, dealId: 'sale-divert-open' };
    const r = await splitLinkedSaleAccount(w.deps, sale, ADDR);
    expect(r.balance).toBe(0n);
    expect(r.waiting).toBeGreaterThan(0);
    w.writes.failDivert = false;
    const again = await splitLinkedSaleAccount(w.deps, sale, ADDR);
    expect(w.alarms).toEqual([['sale-divert-open', 600_000_000n]]);
    expect(again.waiting).toBe(0);
  });
});

describe('a sale with no split context', () => {
  it('says nothing before its pair is activated: a link without a channel yet is normal then', async () => {
    for (const state of ['PROPOSED', 'ACCEPTED', 'CANCELLED']) {
      const w = world(CTX, 0n, 0n);
      w.f.port.context = async () => null;
      await splitLinkedSaleAccount(w.deps, { ...SALE, dealId: `sale-ctx-${state}`, state }, ADDR);
      expect(w.logs.filter((m) => /no split context/.test(m))).toEqual([]);
    }
  });
});
