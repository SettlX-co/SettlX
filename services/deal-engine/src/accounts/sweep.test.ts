/**
 * The account sweep (accounts/sweep.ts) against fakes: a public deal's deal
 * addresses are never collected into the hot wallet for an account, nor
 * credited as DEAL_RETURN (rails/public-payouts.ts pays them to the stamped
 * wallets instead); a secure deal is swept exactly as before.
 */
const collected: Array<{ from: string; amount: bigint }> = [];
const credits: Array<{ userId: string; kind: string; ref: string }> = [];
const transfers = new Map<string, Array<{ ref: string; tx: string; amount: bigint }>>();
const balances = new Map<string, bigint>();

jest.mock('../securex.service', () => ({
  securex: () => ({
    sx: {
      tokenBalance: async (a: string) => balances.get(a) ?? 0n,
      readDeal: async () => ({ state: 'Funded' }),
    },
  }),
}));
jest.mock('../securex/seats', () => ({ keyAddress: (jwk: any) => jwk?.address ?? null }));
jest.mock('./hot-wallet', () => ({
  hotWallet: () => ({ address: '0xHot' }),
  canCollect: async () => true,
  collect: async (_hw: unknown, from: string, amount: bigint) => {
    collected.push({ from, amount });
    balances.set(from, 0n);
    transfers.set(from, [...(transfers.get(from) ?? []), { ref: `0xc:${collected.length}`, tx: '0xc', amount }]);
    return '0xc';
  },
  collectedFrom: async (_hw: unknown, from: string) => transfers.get(from) ?? [],
}));
jest.mock('./ledger', () => ({
  credit: async (e: { userId: string; kind: string; ref: string }) => { credits.push(e); return true; },
}));
const viaLoan: Array<{ userId: string; kind: string; ref: string }> = [];
/** Refs whose loan was not seen on the deal address yet (loans/repay.ts: they wait); refs that repaid a loan, and how much. */
const loanWaits = new Set<string>();
const loanRepays = new Map<string, bigint>();
jest.mock('../loans/repay', () => ({
  creditReturnRepayingLoan: async (
    e: { userId: string; kind: string; ref: string; dealId: string }, _decimals: number,
    hooks: { delivered: string; audit: (tx: unknown, p: Record<string, unknown>) => Promise<void> },
  ) => {
    viaLoan.push({ ...e, seen: hooks.delivered } as typeof e);
    if (loanWaits.has(e.ref)) return { credited: false, waiting: true };
    credits.push(e);
    const amount = loanRepays.get(e.ref);
    if (!amount) return { credited: true };
    // As the real one: the audit is written in the repayment's own transaction.
    await hooks.audit('TX', { loanId: 'loan-1', dealId: e.dealId, source: 'DEAL_RETURN', amount: amount.toString(), ref: `loan:${e.ref}` });
    return { credited: true, repaid: { loanId: 'loan-1', amount, closes: false } };
  },
  // The real one reads the loan's own transfer to this address; here, the address it was asked about.
  loanDeliveredTo: (address: string) => address,
}));

import type { AccountSplitDeps } from '../b2b/account-split';
import { fakeSplitPort } from '../b2b/fake-port.fixture';
import { accountsTick } from './sweep';

function key(dealId: string, privacy: string, address: string, subject = 'u-seller') {
  return {
    id: `k-${dealId}-${subject}`, subject_id: subject, deal_id: dealId, public_key_jwk: { address },
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc', privacy,
  };
}

const audits: Array<{ dealId: string | null; type: string; payload: any; tx?: unknown }> = [];
const publicRefs = new Set<string>();
const pendingTopUps = new Set<string>();
function repo(keys: unknown[]) {
  return {
    uncreditedAccountDeposits: async () => [],
    failedUnburnedAccountWithdrawals: async () => [],
    openSecurexDealKeys: async () => keys,
    closeDealKey: async () => {},
    publicCollectRefsAmong: async (refs: string[]) => new Set(refs.filter((r) => publicRefs.has(r))),
    recordAudit: async (dealId: string | null, _a: string, type: string, payload: unknown) => { audits.push({ dealId, type, payload }); },
    recordAuditWithin: async (tx: unknown, dealId: string | null, _a: string, type: string, payload: unknown) => { audits.push({ dealId, type, payload, tx }); },
    hasPendingTopUp: async (dealId: string) => pendingTopUps.has(dealId),
  } as any;
}

beforeEach(() => {
  collected.length = 0; credits.length = 0; transfers.clear(); balances.clear(); audits.length = 0; publicRefs.clear(); pendingTopUps.clear();
  viaLoan.length = 0; loanWaits.clear(); loanRepays.clear();
});

describe('accountsTick', () => {
  it('never collects or credits a public deal address', async () => {
    balances.set('0xPublicSeller', 500n);
    transfers.set('0xPublicSeller', [{ ref: '0xold:0', tx: '0xold', amount: 7n }]);
    await accountsTick(repo([key('pub', 'PUBLIC', '0xPublicSeller')]), 6, () => {});
    expect(collected).toEqual([]);
    expect(credits).toEqual([]);
  });

  it('still collects a secure deal address and credits it to the party account', async () => {
    balances.set('0xSecureSeller', 500n);
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureSeller'), key('pub', 'PUBLIC', '0xPublicSeller')]), 6, () => {});
    expect(collected).toEqual([{ from: '0xSecureSeller', amount: 500n }]);
    expect(credits.map((c) => [c.userId, c.kind])).toEqual([['u-seller', 'DEAL_RETURN']]);
  });

  // The money on the address is the top-up's: collected, the top-up could not
  // land until it was brought again.
  it("leaves a buyer's deal address alone while a top-up of the deal is pending, and sweeps it after", async () => {
    balances.set('0xSecureBuyer', 500n);
    pendingTopUps.add('sec');
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]), 6, () => {});
    expect(collected).toEqual([]);
    pendingTopUps.clear();
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]), 6, () => {});
    expect(collected).toEqual([{ from: '0xSecureBuyer', amount: 500n }]);
  });

  it('asks again just before collecting, so a top-up that began meanwhile keeps its money', async () => {
    balances.set('0xSecureBuyer', 500n);
    const r = repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]);
    let asked = 0;
    r.hasPendingTopUp = async () => ++asked > 1;
    await accountsTick(r, 6, () => {});
    expect(asked).toBe(2);
    expect(collected).toEqual([]);
  });

  it('never sweeps a key that belongs to neither party of the deal', async () => {
    balances.set('0xStranger', 500n);
    transfers.set('0xStranger', [{ ref: '0xs:0', tx: '0xs', amount: 3n }]);
    await accountsTick(repo([key('sec', 'SECURE', '0xStranger', 'u-stranger')]), 6, () => {});
    expect(collected).toEqual([]);
    expect(credits).toEqual([]);
  });

  it('never credits a transfer already recorded as a public payout, and raises an alarm', async () => {
    transfers.set('0xShared', [{ ref: '0xp:0', tx: '0xp', amount: 9n }, { ref: '0xq:1', tx: '0xq', amount: 4n }]);
    publicRefs.add('0xp:0');
    await accountsTick(repo([key('sec2', 'SECURE', '0xShared')]), 6, () => {});
    expect(credits.map((c) => c.ref)).toEqual(['0xq:1']);
    expect(audits.map((a) => [a.type, a.payload.ref])).toEqual([['DEAL_RETURN_CONFLICT', '0xp:0']]);
  });

  it("credits the buyer's returns through the loan path, so a financed deal repays SettlX first; the seller's never", async () => {
    balances.set('0xSecureBuyer', 300n);
    balances.set('0xSecureSeller', 700n);
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer'), key('sec', 'SECURE', '0xSecureSeller')]), 6, () => {});
    expect(viaLoan.map((c) => c.userId)).toEqual(['u-buyer']);
    expect(credits.map((c) => c.userId).sort()).toEqual(['u-buyer', 'u-seller']);
  });

  it("checks the loan against the buyer's own deal address, and audits a repayment platform-level", async () => {
    transfers.set('0xSecureBuyer', [{ ref: '0xb:0', tx: '0xb', amount: 300n }]);
    loanRepays.set('0xb:0', 250n);
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]), 6, () => {});
    expect(viaLoan).toEqual([expect.objectContaining({ ref: '0xb:0', seen: '0xSecureBuyer' })]);
    expect(audits).toEqual([{ dealId: null, type: 'LOAN_REPAID', payload: { loanId: 'loan-1', dealId: 'sec', source: 'DEAL_RETURN', amount: '250', ref: 'loan:0xb:0' }, tx: 'TX' }]);
  });

  it("never credits, nor repays a loan from, a buyer's collection a public deal's loan already took: one address shared by two deals", async () => {
    // publicCollectRefsAmong counts a public buyer's collection that repaid a loan (deal.repository.ts).
    transfers.set('0xSharedBuyer', [{ ref: '0xl:0', tx: '0xl', amount: 300n }]);
    publicRefs.add('0xl:0');
    await accountsTick(repo([key('sec3', 'SECURE', '0xSharedBuyer', 'u-buyer')]), 6, () => {});
    expect(viaLoan).toEqual([]);
    expect(credits).toEqual([]);
    expect(audits.map((a) => [a.type, a.payload.ref])).toEqual([['DEAL_RETURN_CONFLICT', '0xl:0']]);
  });

  it("leaves a buyer's return uncredited, and the address open, while the deal's loan is not seen on it; credits it once it is", async () => {
    transfers.set('0xSecureBuyer', [{ ref: '0xw:0', tx: '0xw', amount: 300n }]);
    loanWaits.add('0xw:0');
    const closed: string[] = [];
    const logs: string[] = [];
    const r = repo([{ ...key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer'), state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    await accountsTick(r, 6, (m) => { logs.push(m); });
    expect(credits).toEqual([]);
    expect(closed).toEqual([]);
    expect(logs.some((m) => /loan/.test(m))).toBe(true);
    loanWaits.clear();
    await accountsTick(r, 6, () => {});
    expect(credits.map((c) => c.ref)).toEqual(['0xw:0']);
    expect(closed).toEqual(['k-sec-u-buyer']);
  });
});

describe('a secure back-to-back sale in the sweep', () => {
  // deals.b2b_role, set at link time, outlives the link row (the purchase's erasure deletes it).
  const linked = () => ({ ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE', b2b_link_id: 'l1' });
  const unlinked = () => ({ ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE', b2b_link_id: null });
  async function splitWorld(chainView?: () => Promise<{ balance: bigint; releasedToSeller: bigint; block: number }>) {
    const f = fakeSplitPort({
      linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
      supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
      sale: { total: 1_000n, milestones: [{ seq: 1, pct: 100, state: 'RELEASED' }] },
      due: [{ id: 'p1', seq: 1, amount: 800n }], held: 0n, splitRefs: [],
    });
    const deps: AccountSplitDeps = {
      port: f.port, sink: f.sink, decimals: 6, hotWalletAddress: '0xHot',
      collectedFrom: async (a) => (transfers.get(a) ?? []).map((t) => ({ ...t, block: 1 })),
      canCollect: async () => true,
      collect: async (from, amount) => {
        collected.push({ from, amount });
        balances.set(from, (balances.get(from) ?? 0n) - amount);
        transfers.set(from, [...(transfers.get(from) ?? []), { ref: '0xs:0', tx: '0xs', amount }]);
      },
      balance: async (a) => balances.get(a) ?? 0n,
      chainView: chainView ?? (async (a) => ({ balance: balances.get(a) ?? 0n, releasedToSeller: 1_000n, block: 10 })),
      releasedToSellerAt: async () => 1_000n,
      hotWalletSendPending: async () => false,
      divertAlarm: async () => {},
      releaseUnrecordedAlarm: async () => {},
      dealReturnRefsAmong: async () => new Set(),
      redemption: async () => null,
      completePurchase: async () => {},
      log: () => {},
    };
    return { f, deps };
  }

  it('is split through the back-to-back port, never credited whole to the trader', async () => {
    const { f, deps } = await splitWorld();
    balances.set('0xTraderSale', 1_000n);
    await accountsTick(repo([linked()]), 6, () => {}, undefined, deps);
    expect(collected).toEqual([{ from: '0xTraderSale', amount: 1_000n }]);
    expect(credits).toEqual([]);
    expect(f.credits.map((c) => [c.userId, c.kind, c.ref])).toEqual([['supplier', 'B2B_SUPPLIER', 'b2b:p1'], ['u-seller', 'DEAL_RETURN', '0xs:0']]);
  });

  it('is never credited the plain way, even with no split wiring', async () => {
    balances.set('0xTraderSale', 1_000n);
    transfers.set('0xTraderSale', [{ ref: '0xold:0', tx: '0xold', amount: 5n }]);
    await accountsTick(repo([unlinked()]), 6, () => {});
    expect(collected).toEqual([]);
    expect(credits).toEqual([]);
  });

  it('a sale whose link row is gone is never credited the plain way: its past split transfers are not paid to the trader again', async () => {
    const { f, deps } = await splitWorld();
    f.port.context = async () => null;
    balances.set('0xTraderSale', 0n);
    transfers.set('0xTraderSale', [{ ref: '0xsplit:0', tx: '0xsplit', amount: 800n }]);
    await accountsTick(repo([unlinked()]), 6, () => {}, undefined, deps);
    expect(collected).toEqual([]);
    expect(credits).toEqual([]);
    expect(f.credits).toEqual([]);
  });

  it("the end buyer's address of the same sale is still swept as before", async () => {
    const { deps } = await splitWorld();
    balances.set('0xEndBuyer', 50n);
    await accountsTick(repo([{ ...key('sale', 'SECURE', '0xEndBuyer', 'u-buyer'), b2b_role: 'SALE', b2b_link_id: 'l1', state: 'CANCELLED' }]), 6, () => {}, undefined, deps);
    expect(collected).toEqual([{ from: '0xEndBuyer', amount: 50n }]);
    expect(credits.map((c) => [c.userId, c.kind])).toEqual([['u-buyer', 'DEAL_RETURN']]);
  });

  it('keeps the address open, once the deal is over and it is empty, while a collected transfer still waits to be split', async () => {
    const { f, deps } = await splitWorld();
    // Collected at block 20, after a release the database has not recorded yet.
    deps.collectedFrom = async () => [{ ref: '0xlate:0', tx: '0xlate', amount: 800n, block: 20 }];
    deps.releasedToSellerAt = async () => 2_000n;
    const closed: string[] = [];
    const r = repo([{ ...linked(), state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    await accountsTick(r, 6, () => {}, undefined, deps);
    expect(f.credits).toEqual([]);
    expect(closed).toEqual([]);
  });

  it('keeps the address open when its chain read fails, even once the deal is over', async () => {
    const { deps } = await splitWorld(async () => { throw new Error('rpc down'); });
    const closed: string[] = [];
    const r = repo([{ ...linked(), state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    await accountsTick(r, 6, () => {}, undefined, deps);
    expect(collected).toEqual([]);
    expect(closed).toEqual([]);
  });
});
