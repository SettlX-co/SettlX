import { supplierRedemption, supplierWriter, type TxSink } from './writers';
import type { SupplierPayContext } from './supplier-pay';

function sink() {
  const credits: any[] = [], withdrawals: any[] = [], wires: any[] = [];
  const s: TxSink = {
    credit: async (_tx, e) => { credits.push(e); return true; },
    insertWithdrawal: async (_tx, row) => { withdrawals.push(row); return `w-${withdrawals.length}`; },
    insertWireOrder: async (_tx, row) => { wires.push(row); return `o-${wires.length}`; },
  };
  return { s, credits, withdrawals, wires };
}

const SUPPLIER: SupplierPayContext = {
  linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
  supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
  escrowDealId: '0xd', due: [],
};
const ROW = { id: 'p1', seq: 1, amount: 500_000_000n, releaseTx: '0xrel' };
const REF = 'carveout:0xd:101';
const ENV = { decimals: 6, hotWallet: '0xHot', nowMs: 1_800_000_000_000, redemption: null, wireProblem: null, collectRef: REF };
const tx = {} as any;

describe("the supplier's money, by channel", () => {
  it('ACCOUNT: a B2B_SUPPLIER credit to their account, on the purchase deal', async () => {
    const k = sink();
    expect(await supplierWriter(SUPPLIER, ENV, k.s)(tx, ROW)).toBe('b2b:p1');
    expect(k.credits).toEqual([{ userId: 'supplier', kind: 'B2B_SUPPLIER', amount: '500.0', ref: 'b2b:p1', dealId: 'purchase', tx: null }]);
  });

  it("WALLET: a B2B_SUPPLIER withdrawal from the hot wallet to their wallet, less 0.2%, under the carve-out's reference", async () => {
    const k = sink();
    const ctx = { ...SUPPLIER, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    const env = { ...ENV, redemption: { redemptionRef: '0xred', payoutNonce: '7' } };
    expect(await supplierWriter(ctx, env, k.s)(tx, ROW)).toBe('w-1');
    expect(k.withdrawals[0]).toMatchObject({
      dealId: 'purchase', userId: 'supplier', party: 'SUPPLIER', holder: '0xHot', network: 'bnb-testnet', destination: '0xSupplier',
      gross: '500000000', fee: '1000000', net: '499000000', redemptionRef: '0xred', payoutNonce: '7', permitSignature: '0x',
      purpose: 'B2B_SUPPLIER', milestoneSeq: 1, collectRef: REF,
    });
  });

  it('WALLET without its redemption throws, so the payment rolls back and runs again next pass', async () => {
    const ctx = { ...SUPPLIER, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    await expect(supplierWriter(ctx, ENV, sink().s)(tx, ROW)).rejects.toThrow('redemption');
  });

  it('WIRE: a PAYOUT wire order of party SUPPLIER to their account, held when the account cannot be paid', async () => {
    const ctx = { ...SUPPLIER, channel: 'WIRE' as const, supplierBankAccountId: 'acc-s', currency: 'EUR', bankId: 'bank-1' };
    const k = sink();
    await supplierWriter(ctx, ENV, k.s)(tx, ROW);
    expect(k.wires[0]).toMatchObject({
      dealId: 'purchase', bankId: 'bank-1', currency: 'EUR', party: 'SUPPLIER', userId: 'supplier', bankAccountId: 'acc-s',
      purpose: 'PAYOUT', milestoneSeq: 1, gross: '500000000', fee: '1000000', net: '499000000', status: 'QUEUED', heldReason: null,
      collectRef: REF, collectTx: REF,
    });
    const held = sink();
    await supplierWriter(ctx, { ...ENV, wireProblem: 'UNVERIFIED' }, held.s)(tx, ROW);
    expect(held.wires[0]).toMatchObject({ status: 'HELD', heldReason: 'ACCOUNT' });
  });

  // The sale's release transaction is the same hash the end buyer sees on their sale's milestone: on the supplier's
  // statement or wire order it would tie the two deals together (final review M1). The carve-out reference names it.
  it('names no sale transaction on what the supplier can read: the carve-out reference stands for it', async () => {
    for (const ctx of [SUPPLIER, { ...SUPPLIER, channel: 'WIRE' as const, supplierBankAccountId: 'acc-s', currency: 'EUR', bankId: 'bank-1' }]) {
      const k = sink();
      await supplierWriter(ctx, ENV, k.s)(tx, ROW);
      expect(JSON.stringify([k.credits, k.wires])).not.toContain('0xrel');
    }
  });

  it('a row without its release transaction is refused: no payment is written against no release', async () => {
    const k = sink();
    await expect(supplierWriter(SUPPLIER, ENV, k.s)(tx, { ...ROW, releaseTx: null })).rejects.toThrow('release transaction');
    expect(k.credits).toEqual([]);
  });
});

describe('supplierRedemption', () => {
  it("asks the supplier's chain, and never a Bitcoin network: the share is in USD and a payout there burns mBTC", async () => {
    const asked: string[] = [];
    const redemption = async (network: string) => { asked.push(network); return { redemptionRef: '0xr', payoutNonce: null }; };
    const on = (supplierChain: string) => supplierRedemption({ ...SUPPLIER, channel: 'WALLET', supplierChain, supplierWallet: 'w' } as any, ROW, 'ref', redemption);
    expect(await on('ethereum-sepolia')).toEqual({ redemptionRef: '0xr', payoutNonce: null });
    for (const n of ['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest']) expect(await on(n)).toBeNull();
    expect(asked).toEqual(['ethereum-sepolia']);
  });
});
