import { payDueSuppliers, paySupplierRow, type DueRow, type SupplierPayContext, type SupplierPayDeps } from './supplier-pay';
import type { TxSink } from './writers';

const HOT = '0x' + 'ab'.repeat(20);
const ESCROW_DEAL = '0x' + '12'.repeat(32);

function world(channel: 'ACCOUNT' | 'WALLET' | 'WIRE', rows: DueRow[], onChain: Record<number, { used: boolean; carve: bigint }>) {
  const due = new Map(rows.map((r) => [r.id, { ...r }]));
  const paid: Array<{ id: string; ref: string; collectRef: string }> = [];
  const credits: any[] = [];
  const withdrawals: any[] = [];
  const orders: any[] = [];
  const alarms: Array<[string, number]> = [];
  const audits: any[] = [];
  const sink: TxSink = {
    credit: async (_tx, e) => { credits.push(e); return true; },
    hasEntry: async () => false,
    insertWithdrawal: async (_tx, row) => { if (withdrawals.some((w) => w.collectRef === row.collectRef)) return null; withdrawals.push(row); return `w${withdrawals.length}`; },
    withdrawalRecorded: async () => false,
    insertWireOrder: async (_tx, row) => { if (orders.some((o) => o.collectRef === row.collectRef)) return null; orders.push(row); return `o${orders.length}`; },
    wireOrderRecorded: async () => false,
  };
  const ctx = (): SupplierPayContext => ({
    linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel,
    supplierWallet: channel === 'WALLET' ? '0x52908400098527886E0F7030069857D2E4169EE7' : null,
    supplierChain: channel === 'WALLET' ? 'ethereum-sepolia' : null,
    supplierBankAccountId: channel === 'WIRE' ? 'ba1' : null, currency: channel === 'WIRE' ? 'EUR' : null, bankId: channel === 'WIRE' ? 'DELUBAC' : null,
    escrowDealId: ESCROW_DEAL, due: [...due.values()].sort((a, b) => a.seq - b.seq),
  });
  const d: SupplierPayDeps = {
    context: async () => (due.size ? ctx() : null),
    carveOut: async (_e, seq) => ({ payee: HOT, releaseNonceUsed: onChain[seq]?.used ?? false, carveOut: onChain[seq]?.carve ?? 0n }),
    collectionAddress: HOT, decimals: 6,
    redemption: async (_n, _dst, _g, ref) => ({ redemptionRef: `ref:${ref}`, payoutNonce: null }),
    wireProblem: async () => null,
    pay: async (_sale, row, collectRef, write) => {
      if (!due.has(row.id)) return false;
      const ref = await write({} as any);
      due.delete(row.id);
      paid.push({ id: row.id, ref, collectRef });
      return true;
    },
    salesWithDue: async () => (due.size ? ['sale'] : []),
    mismatchAlarm: async (sale, seq) => { alarms.push([sale, seq]); },
    paidAudit: async (c, row, ref) => { audits.push([c.saleDealId, row.seq, ref]); },
    log: () => {},
    now: () => 1_700_000_000_000,
    sink,
  };
  return { d, paid, credits, withdrawals, orders, alarms, audits };
}

const row = (id: string, seq: number, amount: bigint): DueRow => ({ id, seq, amount, releaseTx: `0xrel${seq}` });

describe("paying a supplier from the escrow's carve-out", () => {
  it('credits a secure supplier once the release paid the carve-out to the hot wallet', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n)], { 1: { used: true, carve: 500n } });
    expect(await paySupplierRow(w.d, 'sale', 1)).toBe('PAID');
    expect(w.credits).toEqual([expect.objectContaining({ userId: 'supplier', kind: 'B2B_SUPPLIER', ref: 'b2b:p1', dealId: 'purchase', tx: '0xrel1', amount: '0.0005' })]);
    expect(w.paid).toEqual([{ id: 'p1', ref: 'b2b:p1', collectRef: `carveout:${ESCROW_DEAL}:101` }]);
    expect(w.audits).toEqual([['sale', 1, 'b2b:p1']]);
  });

  it('queues a public supplier\'s wallet payout and a fiat supplier\'s wire, under the carve-out reference', async () => {
    const wal = world('WALLET', [row('p1', 1, 500n)], { 1: { used: true, carve: 500n } });
    await paySupplierRow(wal.d, 'sale', 1);
    expect(wal.withdrawals).toEqual([expect.objectContaining({
      dealId: 'purchase', party: 'SUPPLIER', purpose: 'B2B_SUPPLIER', gross: '500', holder: HOT,
      collectRef: `carveout:${ESCROW_DEAL}:101`, redemptionRef: `ref:carveout:${ESCROW_DEAL}:101`, milestoneSeq: 1,
    })]);
    const wire = world('WIRE', [row('p1', 1, 5_000_000n)], { 1: { used: true, carve: 5_000_000n } });
    await paySupplierRow(wire.d, 'sale', 1);
    expect(wire.orders).toEqual([expect.objectContaining({
      dealId: 'purchase', party: 'SUPPLIER', bankAccountId: 'ba1', currency: 'EUR', collectRef: `carveout:${ESCROW_DEAL}:101`, collectTx: '0xrel1', status: 'QUEUED',
    })]);
  });

  it('waits while the release nonce is unspent, and alarms once on a carve-out that differs from the row', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n), row('p2', 2, 300n)], { 1: { used: false, carve: 500n }, 2: { used: true, carve: 301n } });
    expect(await paySupplierRow(w.d, 'sale', 1)).toBe('NOT_RELEASED');
    expect(await paySupplierRow(w.d, 'sale', 2)).toBe('MISMATCH');
    expect(await paySupplierRow(w.d, 'sale', 2)).toBe('MISMATCH');
    expect(w.paid).toEqual([]);
    expect(w.alarms).toEqual([['sale', 2]]);
  });

  it('pays each carve-out exactly once, whatever the order and however many passes run', async () => {
    const amounts = [500n, 300n, 200n];
    const w = world('ACCOUNT', amounts.map((a, i) => row(`p${i + 1}`, i + 1, a)), { 1: { used: true, carve: 500n }, 2: { used: true, carve: 300n }, 3: { used: true, carve: 200n } });
    for (const seq of [3, 1, 3, 2, 1]) await paySupplierRow(w.d, 'sale', seq);
    await payDueSuppliers(w.d);
    await payDueSuppliers(w.d);
    expect(w.paid.map((p) => p.id).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(w.credits.reduce((s, c) => s + BigInt(Math.round(Number(c.amount) * 1e6)), 0n)).toBe(1000n);
  });

  it('pays in a pass every DUE row the chain shows released, and leaves the others', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n), row('p2', 2, 300n)], { 1: { used: true, carve: 500n }, 2: { used: false, carve: 300n } });
    expect(await payDueSuppliers(w.d)).toEqual({ paid: 1 });
    expect(w.paid.map((p) => p.id)).toEqual(['p1']);
  });

  it('pays nothing while the chain cannot be read, and the pass carries on to the next pass', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n)], { 1: { used: true, carve: 500n } });
    w.d.carveOut = async () => { throw new Error('rpc down'); };
    await expect(paySupplierRow(w.d, 'sale', 1)).rejects.toThrow('rpc down');
    expect(await payDueSuppliers(w.d)).toEqual({ paid: 0 });
    expect(w.paid).toEqual([]);
    expect(w.credits).toEqual([]);
  });

  it('pays nothing to a rider whose payee is not the hot wallet', async () => {
    const w = world('ACCOUNT', [row('p1', 3, 500n)], { 3: { used: true, carve: 500n } });
    w.d.carveOut = async () => ({ payee: '0x' + 'cd'.repeat(20), releaseNonceUsed: true, carveOut: 500n });
    expect(await paySupplierRow(w.d, 'sale', 3)).toBe('MISMATCH');
    expect(w.paid).toEqual([]);
    expect(w.alarms).toEqual([['sale', 3]]);
  });
});
