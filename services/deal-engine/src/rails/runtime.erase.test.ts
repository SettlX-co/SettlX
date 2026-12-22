// eraseTick's wiring (rails/runtime.ts): the escrow eraser for sales and plain deals, the purchase eraser for the
// purchases of back-to-back pairs (b2b/eraser.ts), each keeping the compliance record before it erases, and the
// repair that closes a refunded sale's purchase. Against a stand-in repository: no database, no chain.
const calls: string[] = [];
let complianceKept = true;
const snapshots: Record<string, any> = {};

jest.mock('../compliance/record', () => {
  const actual = jest.requireActual('../compliance/record');
  return {
    ...actual,
    complianceEnabled: () => true,
    // The real snapshot, taken from the stand-in repository as it stands when the deal is about to go.
    recordCompliance: async (repo: any, id: string) => {
      calls.push(`record ${id}`);
      if (!complianceKept) return false;
      snapshots[id] = await actual.complianceSnapshot(repo, id);
      return true;
    },
  };
});
jest.mock('../accounts/ledger', () => ({
  ...jest.requireActual('../accounts/ledger'),
  forgetDeal: async (id: string) => { calls.push(`forget ${id}`); },
}));
jest.mock('../securex.service', () => ({ securex: () => null }));
// The snapshot reads the deal's loans from the loan store: none on this pair.
jest.mock('../loans/store', () => {
  const actual = jest.requireActual('../loans/store');
  return { ...actual, loanStore: { ...actual.loanStore, allOfDeal: async () => [], repayments: async () => [] } };
});

import { eraseTick } from './runtime';
import type { DealRepository } from '../deal.repository';
import { NONCE } from '../securex/nonces';

const ZERO = '0x0000000000000000000000000000000000000000';
const LONG_AGO = new Date(Date.now() - 86_400_000);
const log = () => {};
/** The release nonces the escrow spent on s1 (by milestone), and every nonce read asked of it. */
const spent = new Set<number>();
const nonceReads: Array<[string, string, bigint]> = [];
// Already purged on chain: the escrow eraser goes straight to the erase.
const sx: any = {
  readDeal: async () => ({ state: 'Shredded', buyer: ZERO, seller: ZERO }),
  nonceUsed: async (escrowDealId: string, op: string, nonce: bigint) => {
    nonceReads.push([escrowDealId, op, nonce]);
    return [...spent].some((seq) => NONCE.release(seq) === nonce);
  },
};

/**
 * A closed sale s1 and its closed purchase p1, the supplier paid by wallet; `refunded` is a sale the refund left open,
 * `ended` a sale cancelled whose purchase its route left live.
 */
function pair(over: { refunded?: string[]; ended?: string[]; completed?: string[] } = {}) {
  const links = [{ id: 'l1', sale: 's1', purchase: 'p1', state: 'CLOSED' }];
  const erased: string[] = [];
  const deals: Record<string, any> = {
    s1: { id: 's1', state: 'COMPLETED', b2bRole: 'SALE', buyerId: 'end-buyer', sellerId: 'trader', totalAmount: '1000' },
    p1: { id: 'p1', state: 'COMPLETED', b2bRole: 'PURCHASE', buyerId: 'trader', sellerId: 'supplier', totalAmount: '850' },
  };
  const linkOf = (id: string) => links.find((l) => l.sale === id || l.purchase === id);
  const refunded = [...(over.refunded ?? [])];
  const ended = [...(over.ended ?? [])];
  const repo = {
    endedSalesWithLivePurchase: async () => [...ended],
    cancelPurchaseOfSale: async (id: string, actor: string) => {
      calls.push(`cancel purchase of ${id} by ${actor}`);
      if (!ended.includes(id)) return null;
      ended.splice(ended.indexOf(id), 1);
      return `p-of-${id}`;
    },
    recordAudit: async (dealId: string | null, _actor: string, type: string, payload: any) => { calls.push(`audit ${dealId} ${type} ${payload.saleDealId}->${payload.purchaseDealId}`); },
    refundedSalesWithActivePurchase: async () => [...refunded],
    completedSalesWithActivePurchase: async () => [...(over.completed ?? [])],
    completePurchaseOfSale: async (id: string) => { calls.push('complete purchase of ' + id); return true; },
    closePurchaseOnSaleRefund: async (id: string) => { calls.push(`close purchase of ${id}`); refunded.splice(refunded.indexOf(id), 1); return `p-of-${id}`; },
    closedUnerasedSecurexDeals: async () => (erased.includes('s1') ? [] : [{ id: 's1', state: 'COMPLETED', updatedAt: LONG_AGO, privacy: 'SECURE' }]),
    closedUnerasedPurchaseDeals: async () => (erased.includes('p1') ? [] : [{ id: 'p1', updatedAt: LONG_AGO }]),
    pendingWithdrawalCount: async () => 0,
    unissuedArrivalCount: async () => 0,
    unsentWireOrderCount: async () => 0,
    owedBeforeEraseOf: async (id: string) => {
      const l = linkOf(id);
      return {
        orders: [], topUps: [], supplierPayouts: l ? [{ status: 'PAID' }] : [],
        links: l ? [{ side: l.sale === id ? 'SALE' : 'PURCHASE', state: l.state }] : [],
      };
    },
    // s1's milestones 1 and 2 are not recorded as released (the test says which the escrow spent).
    saleReleasesOfPurchase: async (id: string) => (linkOf(id)?.purchase === id ? { escrowDealId: '0xs1', seqs: [1, 2] } : null),
    eraseDeal: async (id: string) => {
      calls.push(`erase ${id}`);
      erased.push(id);
      const i = links.findIndex((l) => l.sale === id || l.purchase === id);
      if (i >= 0) links.splice(i, 1);
    },
    b2bLinkRead: async (id: string) => {
      const l = linkOf(id);
      return l ? {
        link: { id: l.id, saleDealId: l.sale, purchaseDealId: l.purchase, traderId: 'trader', state: l.state, supplierChannel: 'WALLET' },
        sale: { id: 's1', state: 'COMPLETED', totalAmount: '1000', privacy: 'SECURE', rail: 'CRYPTO', chain: null, milestones: [] },
        purchase: { id: 'p1', state: 'COMPLETED', milestones: [] },
        payouts: [{ seq: 1, amount: '850', status: 'PAID', channel: 'WALLET', ref: 'w-1', paidAt: LONG_AGO }],
      } : null;
    },
    get: async (id: string) => deals[id],
    kycForUser: async () => null,
    dealDeposits: async () => [],
    depositCredits: async () => [],
    dealWithdrawals: async () => [],
    listMilestones: async () => [],
    getBankAccount: async () => null,
  };
  return { repo: repo as unknown as DealRepository, erased };
}

beforeEach(() => {
  calls.length = 0; complianceKept = true;
  for (const k of Object.keys(snapshots)) delete snapshots[k];
  spent.clear(); nonceReads.length = 0;
  process.env.SECUREX_ERASE = 'on';
});
afterAll(() => { delete process.env.SECUREX_ERASE; });

describe('erasing a back-to-back pair (eraseTick)', () => {
  it('keeps the purchase\'s compliance record first, then erases it, then forgets it in the ledger', async () => {
    const w = pair();
    await eraseTick(w.repo, sx, log);
    expect(calls).toEqual(['record p1', 'erase p1', 'forget p1']);
  });

  it("reads its sale's release nonces, and keeps the purchase while a release of its sale is on chain but not recorded", async () => {
    spent.add(2);
    const w = pair();
    await eraseTick(w.repo, sx, log);
    expect(w.erased).toEqual([]);
    expect(nonceReads).toEqual(expect.arrayContaining([['0xs1', 'Release', NONCE.release(1)], ['0xs1', 'Release', NONCE.release(2)]]));
    // No spent release nonce left on a milestone not recorded as released: the purchase goes.
    spent.clear();
    await eraseTick(w.repo, sx, log);
    expect(w.erased).toEqual(['p1']);
  });

  it('gives up on a release nonce read that hangs: the purchase waits and the pass ends', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const hung = { ...sx, nonceUsed: () => new Promise(() => {}) };
      const w = pair();
      let done = false;
      const pass = eraseTick(w.repo, hung, log).then(() => { done = true; });
      for (let i = 0; i < 30 && !done; i++) await jest.advanceTimersByTimeAsync(1_000);
      expect(done).toBe(true);
      await pass;
      expect(w.erased).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not erase the purchase when its compliance record cannot be kept', async () => {
    complianceKept = false;
    const w = pair();
    await eraseTick(w.repo, sx, log);
    expect(calls).toEqual(['record p1']);
    expect(w.erased).toEqual([]);
  });

  it('erases the sale last, so the purchase\'s compliance record still holds the pair', async () => {
    const w = pair();
    await eraseTick(w.repo, sx, log); // the sale waits on its purchase; the purchase goes, its link with it
    await eraseTick(w.repo, sx, log); // now the sale goes
    expect(w.erased).toEqual(['p1', 's1']);
    expect(snapshots.p1.backToBack).toMatchObject({
      role: 'PURCHASE', saleDealId: 's1', purchaseDealId: 'p1', traderId: 'trader', supplierChannel: 'WALLET',
      supplierPayouts: [{ seq: 1, amount: '850', channel: 'WALLET', status: 'PAID', ref: 'w-1' }],
    });
  });

  it('closes the purchase of a sale the refund left open, whether erasing is on or not', async () => {
    process.env.SECUREX_ERASE = 'off';
    const w = pair({ refunded: ['s9'] });
    await eraseTick(w.repo, sx, log);
    expect(calls).toEqual(['close purchase of s9']);
  });

  it('completes the purchase of a completed sale whose supplier was paid, whether erasing is on or not', async () => {
    process.env.SECUREX_ERASE = 'off';
    const w = pair({ completed: ['s7'] });
    await eraseTick(w.repo, sx, log);
    expect(calls).toEqual(['complete purchase of s7']);
  });

  it('cancels and unlinks the live purchase of a cancelled sale, records it on the platform log, and only once', async () => {
    process.env.SECUREX_ERASE = 'off';
    const w = pair({ ended: ['s8'] });
    await eraseTick(w.repo, sx, log);
    await eraseTick(w.repo, sx, log);
    expect(calls).toEqual(['cancel purchase of s8 by system', 'audit null B2B_UNLINKED s8->p-of-s8']);
  });
});

describe('a closed deal in BTC, were one ever a candidate', () => {
  it('waits, and is never taken for empty from its USD balance', async () => {
    const read: string[] = [];
    const w = pair();
    const deals = [
      { id: 'b1', state: 'COMPLETED', updatedAt: LONG_AGO, privacy: 'SECURE', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest' },
      { id: 'u1', state: 'COMPLETED', updatedAt: LONG_AGO, privacy: 'SECURE', rail: 'CRYPTO', currency: null, chain: null },
    ];
    const repo = Object.assign(w.repo, {
      closedUnerasedSecurexDeals: async () => deals, closedUnerasedPurchaseDeals: async () => [], partySignatures: async () => ({}),
    }) as DealRepository;
    const chain = { ...sx, readDeal: async () => ({ state: 'Settled', buyer: '0xb', seller: '0xs' }), tokenBalance: async (a: string) => { read.push(a); return 0n; } };
    const said: string[] = [];
    await eraseTick(repo, chain, (m, x) => { said.push(`${m} ${x ?? ''}`); });
    expect(calls).toEqual([]);
    // The USD deal's two addresses, and none for the BTC one.
    expect(read).toEqual(['0xb', '0xs']);
    expect(said.find((s) => s.startsWith('deal b1'))).toMatch(/erase failed, will retry.*BTC deal/);
    expect(said.find((s) => s.startsWith('deal u1'))).toMatch(/waiting for a party's attestation/);
  });
});
