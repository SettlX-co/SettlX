import { splitLinkedSaleAccount, type AccountSplitDeps } from './account-split';
import { fakeSplitPort } from './fake-port';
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

/**
 * The sale's deal address and the hot wallet: `bal` is what the address holds now, `releasedToSeller` what the
 * escrow paid it. The chain view reads both at one block; `arrives` lands money after that read (a release that
 * comes in meanwhile).
 */
function world(ctx: SplitContext, balance: bigint, releasedToSeller: bigint, earlier: Array<{ ref: string; tx: string; amount: bigint }> = []) {
  const f = fakeSplitPort(ctx);
  let bal = balance;
  const transfers = [...earlier];
  const collects: bigint[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const completed: string[] = [];
  const chain = { releasedToSeller, fail: null as string | null, arrives: 0n };
  const context = f.port.context;
  f.port.context = async (id, dec) => { calls.push('context'); return context(id, dec); };
  const deps: AccountSplitDeps = {
    port: f.port, sink: f.sink, decimals: 6, hotWalletAddress: '0xHot',
    collectedFrom: async () => transfers,
    canCollect: async () => true,
    collect: async (_a, amount) => {
      calls.push('collect');
      collects.push(amount); bal -= amount;
      transfers.push({ ref: `0xc${transfers.length + 1}:0`, tx: `0xc${transfers.length + 1}`, amount });
    },
    balance: async () => bal,
    chainView: async () => {
      calls.push('chain');
      if (chain.fail) throw new Error(chain.fail);
      const view = { balance: bal, releasedToSeller: chain.releasedToSeller };
      bal += chain.arrives;
      return view;
    },
    dealReturnRefsAmong: async (refs) => new Set(refs.filter((r) => f.credits.some((c) => c.kind === 'DEAL_RETURN' && c.ref === r))),
    redemption: async () => ({ redemptionRef: '0xred', payoutNonce: null }),
    completePurchase: async (id) => { completed.push(id); },
    log: (m) => { logs.push(m); },
    now: () => 1_800_000_000_000,
  };
  return { deps, f, collects, calls, logs, completed, chain, bal: () => bal };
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
    expect(r).toEqual({ credited: 2, collected: 1, balance: 0n });
  });

  it('collects nothing while the chain released more to the seller than the database recorded', async () => {
    const w = world(CTX, 1_000_000_000n, 1_000_000_000n);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.f.credits).toEqual([]);
  });

  it('splits a transfer collected before a crash, without collecting again', async () => {
    const w = world(CTX, 0n, 600_000_000n, [{ ref: '0xold:0', tx: '0xold', amount: 600_000_000n }]);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.f.credits.map((c) => c.kind)).toEqual(['B2B_SUPPLIER', 'DEAL_RETURN']);
    // A second pass changes nothing.
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.f.credits).toHaveLength(2);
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
    // Without the held 400, a balance of 100 could not cover P1 and nothing would be collected.
    const w = world({ ...CTX, held: 400_000_000n }, 100_000_000n, 600_000_000n);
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

  it('reads the chain before the database it decides on', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    const collectAt = w.calls.indexOf('collect');
    const decidedOn = w.calls.lastIndexOf('context', collectAt);
    expect(w.calls.indexOf('chain')).toBeGreaterThanOrEqual(0);
    expect(w.calls.indexOf('chain')).toBeLessThan(decidedOn);
  });

  it('fails closed: a chain read that fails or does not add up collects nothing, says so once, and leaves the balance unknown', async () => {
    const w = world(CTX, 600_000_000n, 0n);
    w.chain.fail = 'released to the seller reads above what the escrow released';
    const r = await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([]);
    expect(r.balance).toBeNull();
    expect(w.logs.filter((m) => /chain read/.test(m))).toHaveLength(1);
    // Once it reads again, the sale is collected and a later failure is said again.
    w.chain.fail = null;
    w.chain.releasedToSeller = 600_000_000n;
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.collects).toEqual([600_000_000n]);
    w.chain.fail = 'rpc down';
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.logs.filter((m) => /chain read/.test(m))).toHaveLength(2);
  });

  it('still splits what was collected before, while the chain cannot be read', async () => {
    const w = world(CTX, 0n, 0n, [{ ref: '0xold:0', tx: '0xold', amount: 600_000_000n }]);
    w.chain.fail = 'rpc down';
    await splitLinkedSaleAccount(w.deps, SALE, ADDR);
    expect(w.f.credits.map((c) => c.kind)).toEqual(['B2B_SUPPLIER', 'DEAL_RETURN']);
  });

  it('a sale with no escrow yet is not collected', async () => {
    const w = world(CTX, 600_000_000n, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, { ...SALE, escrowDealId: null }, ADDR);
    expect(w.collects).toEqual([]);
    expect(w.calls).not.toContain('chain');
    expect(r.balance).toBe(600_000_000n);
  });

  it('completes the purchase of a COMPLETED sale with no DUE row left, every pass, and survives its failure', async () => {
    const w = world({ ...CTX, due: [] }, 0n, 600_000_000n);
    await splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR);
    expect(w.completed).toEqual(['sale']);
    w.deps.completePurchase = async () => { throw new Error('db down'); };
    await expect(splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR)).resolves.toBeDefined();
    expect(w.logs.some((m) => /purchase/.test(m))).toBe(true);
  });

  it('does not try to complete the purchase while a DUE row is unpaid, or while the sale runs', async () => {
    const w = world(CTX, 0n, 600_000_000n);
    await splitLinkedSaleAccount(w.deps, { ...SALE, state: 'COMPLETED' }, ADDR);
    const v = world({ ...CTX, due: [] }, 0n, 600_000_000n);
    await splitLinkedSaleAccount(v.deps, SALE, ADDR);
    expect([...w.completed, ...v.completed]).toEqual([]);
  });
});
