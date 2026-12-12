import { ethers } from 'ethers';
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';
import { payloadFor, type SecurexEnv } from '../securex/actions';
import { RiderPlanError, riderMismatchAlarm, riderPlanOf, type RiderPlanDeps } from './rider';

const seller = ethers.Wallet.createRandom();
const HOT = '0x' + 'ab'.repeat(20);
const env: SecurexEnv = { chainId: 90210n, escrow: '0x' + 'ee'.repeat(20), decimals: 6, platform: '0x' + '11'.repeat(20), permitPayload: async () => { throw new Error('unused'); } };
const sale = { id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', b2bRole: 'SALE', totalAmount: '1000.00', feeBps: 300 };
const lines = [{ seq: 1, trancheAmount: '500.00' }, { seq: 2, trancheAmount: '350.00' }];

async function signed(amounts = lines, payee = HOT) {
  const table = { payee: ethers.getAddress(payee), nonces: [101n, 102n], amounts: amounts.map((l) => ethers.parseUnits(String(l.trancheAmount), 6)) };
  const p = await payloadFor(env, { id: sale.id, totalAmount: sale.totalAmount, feeBps: sale.feeBps, milestones: [], buyer: null, seller: seller.address }, { kind: 'rider' }, { rider: table });
  return seller.signTypedData(p.domain, p.types as any, p.value);
}

function deps(over: Partial<RiderPlanDeps> = {}): RiderPlanDeps {
  return {
    liveLink: async () => ({ state: 'LINKED', purchaseDealId: 'purchase' }),
    purchaseMilestones: async () => lines,
    collectionAddress: () => HOT,
    env: async () => env,
    dueRowDecimals: async () => 6,
    signature: async () => signed(),
    sellerAddress: async () => seller.address,
    sellerPqKey: async () => null,
    hybrid: async () => false,
    ...over,
  };
}

describe("the rider a linked sale is funded with", () => {
  it('is the purchase table, the hot wallet and the trader\'s stored signature, checked again now', async () => {
    const plan = await riderPlanOf(deps(), sale);
    expect(plan).toMatchObject({ payee: ethers.getAddress(HOT), nonces: [101n, 102n], amounts: [500_000_000n, 350_000_000n] });
    expect(plan!.signature).toMatch(/^0x/);
  });

  it('is none for a deal that is not a linked sale, read without asking anything else', async () => {
    const asked: string[] = [];
    const watching = deps({ purchaseMilestones: async () => { asked.push('purchase'); return lines; }, signature: async () => { asked.push('signature'); return signed(); } });
    expect(await riderPlanOf(watching, { ...sale, b2bRole: null })).toBeNull();
    expect(await riderPlanOf(watching, { ...sale, b2bRole: 'PURCHASE' })).toBeNull();
    expect(await riderPlanOf({ ...watching, liveLink: async () => null }, sale)).toBeNull();
    expect(await riderPlanOf({ ...watching, liveLink: async () => ({ state: 'CANCELLED', purchaseDealId: 'p' }) }, sale)).toBeNull();
    expect(asked).toEqual([]);
  });

  it('refuses without a hot wallet, without the trader\'s signature, or with one over other amounts', async () => {
    await expect(riderPlanOf(deps({ collectionAddress: () => null }), sale)).rejects.toThrow(RiderPlanError);
    await expect(riderPlanOf(deps({ signature: async () => null }), sale)).rejects.toThrow(/signs the supplier.s carve-out again on the sale.s page/);
    const other = await signed([{ seq: 1, trancheAmount: '499.00' }, { seq: 2, trancheAmount: '350.00' }]);
    await expect(riderPlanOf(deps({ signature: async () => other }), sale)).rejects.toThrow(/signs the supplier.s carve-out again on the sale.s page/);
  });

  it('refuses a signature given for another collection address (the hot wallet rotated since acceptance)', async () => {
    const before = await signed(lines, '0x' + 'cd'.repeat(20));
    await expect(riderPlanOf(deps({ signature: async () => before }), sale)).rejects.toThrow(RiderPlanError);
  });

  it('refuses a signature by anyone but the sale\'s seller, and a seller with no key for the deal', async () => {
    const stranger = ethers.Wallet.createRandom();
    await expect(riderPlanOf(deps({ sellerAddress: async () => stranger.address }), sale)).rejects.toThrow(/signs the supplier.s carve-out again on the sale.s page/);
    await expect(riderPlanOf(deps({ sellerAddress: async () => null }), sale)).rejects.toThrow(RiderPlanError);
    await expect(riderPlanOf(deps({ signature: async () => '0xdead' }), sale)).rejects.toThrow(RiderPlanError);
  });

  it('refuses a table the escrow would refuse, or one in other decimals than the supplier rows, as a plan error', async () => {
    const e = await riderPlanOf(deps({ purchaseMilestones: async () => [{ seq: 1, trancheAmount: null }] }), sale).catch((x) => x);
    expect(e).toBeInstanceOf(RiderPlanError);
    expect(e.message).toMatch(/purchase milestone 1 has no amount/);
    await expect(riderPlanOf(deps({ dueRowDecimals: async () => 18 }), sale)).rejects.toThrow(RiderPlanError);
  });

  it('leaves any other failure as it is: a read that failed is not the trader\'s to repair', async () => {
    const boom = new Error('connect ECONNREFUSED http://10.0.0.5:8545');
    await expect(riderPlanOf(deps({ purchaseMilestones: async () => { throw boom; } }), sale)).rejects.toBe(boom);
    await expect(riderPlanOf(deps({ env: async () => { throw boom; } }), sale)).rejects.toBe(boom);
  });
});

// An operator sees a sale stuck on a rider mismatch on the platform log (dealId null: the sale's own history is its
// end buyer's), once per sale and reason however often the finalisation is retried, and with no amount or table hash.
describe('the rider of a hybrid sale', () => {
  const pq = mlDsa65FromSeed(new Uint8Array(32).fill(6));
  const pub = ethers.hexlify(pq.publicKey);
  const payloadOf = () => {
    const table = { payee: ethers.getAddress(HOT), nonces: [101n, 102n], amounts: lines.map((l) => ethers.parseUnits(String(l.trancheAmount), 6)) };
    return payloadFor(env, { id: sale.id, totalAmount: sale.totalAmount, feeBps: sale.feeBps, milestones: [], buyer: null, seller: seller.address }, { kind: 'rider' }, { rider: table });
  };

  it('takes the trader\'s hybrid signature, and refuses a bare ECDSA one', async () => {
    const p = await payloadOf();
    const hybridSig = await signHybrid(seller, p as any, pq);
    const plan = await riderPlanOf(deps({ hybrid: async () => true, sellerPqKey: async () => pub, signature: async () => hybridSig }), sale);
    expect(plan!.signature).toBe(hybridSig);
    const bare = await seller.signTypedData(p.domain, p.types as any, p.value);
    await expect(riderPlanOf(deps({ hybrid: async () => true, sellerPqKey: async () => pub, signature: async () => bare }), sale)).rejects.toThrow(RiderPlanError);
  });
});

describe('the rider mismatch alarm', () => {
  function repo(already: boolean) {
    const written: unknown[] = [];
    const asked: unknown[] = [];
    const r = {
      platformAuditHas: async (type: string, match: Record<string, string>) => { asked.push([type, match]); return already; },
      recordAudit: async (dealId: string | null, actor: string, type: string, payload: unknown) => { written.push([dealId, actor, type, payload]); },
    };
    return { r, written, asked };
  }

  it('is written on the platform log with the sale and the reason only', async () => {
    const w = repo(false);
    await riderMismatchAlarm(w.r)(sale.id, 'TABLE');
    expect(w.asked).toEqual([['B2B_CARVEOUT_MISMATCH', { saleDealId: sale.id, reason: 'TABLE' }]]);
    expect(w.written).toEqual([[null, 'system', 'B2B_CARVEOUT_MISMATCH', { saleDealId: sale.id, reason: 'TABLE' }]]);
  });

  it('is not written again for the same sale and reason', async () => {
    const w = repo(true);
    await riderMismatchAlarm(w.r)(sale.id, 'PAYEE');
    expect(w.written).toEqual([]);
  });
});
