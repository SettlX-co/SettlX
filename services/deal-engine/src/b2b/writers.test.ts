import { accountTraderWriter, publicTraderWriter, supplierWriter, wireTraderWriter, type TxSink } from './writers';
import type { SplitContext } from './split';

function sink() {
  const credits: any[] = [], withdrawals: any[] = [], wires: any[] = [];
  const s: TxSink = {
    credit: async (_tx, e) => { credits.push(e); return true; },
    hasEntry: async () => false,
    insertWithdrawal: async (_tx, row) => { withdrawals.push(row); return `w-${withdrawals.length}`; },
    withdrawalRecorded: async () => false,
    insertWireOrder: async (_tx, row) => { wires.push(row); return `o-${wires.length}`; },
    wireOrderRecorded: async () => false,
  };
  return { s, credits, withdrawals, wires };
}

const CTX: SplitContext = {
  linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
  supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
  sale: { total: 1_000_000_000n, milestones: [] }, due: [], held: 0n, splitRefs: [],
};
const T = { ref: '0xc:1', tx: '0xc', amount: 600_000_000n };
const ROW = { id: 'p1', seq: 1, amount: 500_000_000n };
const ENV = { decimals: 6, hotWallet: '0xHot', nowMs: 1_800_000_000_000, redemptions: new Map(), wireProblem: null };
const tx = {} as any;

describe("the supplier's money, by channel", () => {
  it('ACCOUNT: a B2B_SUPPLIER credit to their account, on the purchase deal', async () => {
    const k = sink();
    expect(await supplierWriter(CTX, T, ENV, k.s)(tx, ROW)).toBe('b2b:p1');
    expect(k.credits).toEqual([{ userId: 'supplier', kind: 'B2B_SUPPLIER', amount: '500.0', ref: 'b2b:p1', dealId: 'purchase', tx: '0xc' }]);
  });

  it('WALLET: a B2B_SUPPLIER withdrawal from the hot wallet to their wallet, less 0.2%, under its own collect reference', async () => {
    const k = sink();
    const ctx = { ...CTX, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    const env = { ...ENV, redemptions: new Map([['p1', { redemptionRef: '0xred', payoutNonce: '7' }]]) };
    expect(await supplierWriter(ctx, T, env, k.s)(tx, ROW)).toBe('w-1');
    expect(k.withdrawals[0]).toMatchObject({
      dealId: 'purchase', userId: 'supplier', party: 'SUPPLIER', holder: '0xHot', network: 'bnb-testnet', destination: '0xSupplier',
      gross: '500000000', fee: '1000000', net: '499000000', redemptionRef: '0xred', payoutNonce: '7', permitSignature: '0x',
      purpose: 'B2B_SUPPLIER', milestoneSeq: 1, collectRef: '0xc:1#b2b:p1',
    });
  });

  it('WALLET without its redemption throws, so the split rolls back and runs again next pass', async () => {
    const ctx = { ...CTX, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    await expect(supplierWriter(ctx, T, ENV, sink().s)(tx, ROW)).rejects.toThrow('redemption');
  });

  it('WIRE: a PAYOUT wire order of party SUPPLIER to their account, held when the account cannot be paid', async () => {
    const ctx = { ...CTX, channel: 'WIRE' as const, supplierBankAccountId: 'acc-s', currency: 'EUR', bankId: 'bank-1' };
    const k = sink();
    await supplierWriter(ctx, T, ENV, k.s)(tx, ROW);
    expect(k.wires[0]).toMatchObject({
      dealId: 'purchase', bankId: 'bank-1', currency: 'EUR', party: 'SUPPLIER', userId: 'supplier', bankAccountId: 'acc-s',
      purpose: 'PAYOUT', milestoneSeq: 1, gross: '500000000', fee: '1000000', net: '499000000', status: 'QUEUED', heldReason: null,
      collectRef: '0xc:1#b2b:p1', collectTx: '0xc',
    });
    const held = sink();
    await supplierWriter(ctx, T, { ...ENV, wireProblem: 'UNVERIFIED' }, held.s)(tx, ROW);
    expect(held.wires[0]).toMatchObject({ status: 'HELD', heldReason: 'ACCOUNT' });
  });
});

describe("the trader's part, by the sale's mode", () => {
  it('secure: a DEAL_RETURN credit under the collecting transfer', async () => {
    const k = sink();
    await accountTraderWriter({ traderId: 'trader', saleDealId: 'sale', t: T, decimals: 6 }, k.s).trader(tx, 100_000_000n);
    expect(k.credits).toEqual([{ userId: 'trader', kind: 'DEAL_RETURN', amount: '100.0', ref: '0xc:1', dealId: 'sale', tx: '0xc' }]);
  });

  it('secure: a DEAL_RETURN already recorded under the transfer throws, so the split rolls back instead of paying it twice', async () => {
    const k = sink();
    const taken: TxSink = { ...k.s, credit: async () => false };
    await expect(accountTraderWriter({ traderId: 'trader', saleDealId: 'sale', t: T, decimals: 6 }, taken).trader(tx, 100_000_000n))
      .rejects.toThrow('already recorded');
  });

  it('public crypto: a PUBLIC_PAYOUT to the stamped wallet; refused if the amount moved since its redemption', async () => {
    const k = sink();
    const w = publicTraderWriter({
      traderId: 'trader', saleDealId: 'sale', t: T, hotWallet: '0xHot', chain: 'bnb-testnet', wallet: '0xTrader', nowMs: ENV.nowMs,
      milestoneSeq: 1, redemption: { amount: 100_000_000n, value: { redemptionRef: '0xr2', payoutNonce: '8' } },
    }, k.s);
    await w.trader(tx, 100_000_000n);
    expect(k.withdrawals[0]).toMatchObject({ party: 'SELLER', purpose: 'PUBLIC_PAYOUT', destination: '0xTrader', gross: '100000000', collectRef: '0xc:1', redemptionRef: '0xr2' });
    await expect(w.trader(tx, 99n)).rejects.toThrow('changed');
  });

  it('public fiat: a PAYOUT wire order of party SELLER', async () => {
    const k = sink();
    await wireTraderWriter({
      traderId: 'trader', saleDealId: 'sale', t: T, bankId: 'bank-1', currency: 'EUR', bankAccountId: 'acc-t', decimals: 6, problem: null, milestoneSeq: 1,
    }, k.s).trader(tx, 100_000_000n);
    expect(k.wires[0]).toMatchObject({ dealId: 'sale', party: 'SELLER', userId: 'trader', bankAccountId: 'acc-t', purpose: 'PAYOUT', collectRef: '0xc:1', status: 'QUEUED' });
  });
});
