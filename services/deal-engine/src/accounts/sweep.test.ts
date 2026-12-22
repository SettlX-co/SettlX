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
/** The logs answered are those of before the collection just made. */
const logsBehind = { on: false, reads: 0 };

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
  collectedFrom: async (_hw: unknown, from: string) => (logsBehind.on || logsBehind.reads-- > 0 ? [] : transfers.get(from) ?? []),
}));
jest.mock('./ledger', () => ({
  // Once per reference, as the ledger's unique key has it: the sweep offers every transfer again on every read.
  credit: async (e: { userId: string; kind: string; ref: string }) => (credits.some((c) => c.ref === e.ref) ? false : (credits.push(e), true)),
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
    if (credits.some((c) => c.ref === e.ref)) return { credited: false };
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

  it('keeps an address open while the collection it just made is not in the logs yet, and credits it on the next pass', async () => {
    balances.set('0xSecureSeller', 500n);
    const closed: string[] = [];
    const r = repo([{ ...key('sec', 'SECURE', '0xSecureSeller'), state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    logsBehind.on = true;
    try { await accountsTick(r, 6, () => {}); } finally { logsBehind.on = false; }
    expect(collected).toEqual([{ from: '0xSecureSeller', amount: 500n }]);
    expect([credits, closed]).toEqual([[], []]);
    await accountsTick(r, 6, () => {});
    expect(credits.map((c) => [c.userId, c.kind])).toEqual([['u-seller', 'DEAL_RETURN']]);
    expect(collected).toHaveLength(1);
    expect(closed).toEqual(['k-sec-u-seller']);
  });

  it('reads the logs again after the empty balance, just before closing, and credits what is in them (M1)', async () => {
    transfers.set('0xSecureSeller', [{ ref: '0xold:0', tx: '0xold', amount: 7n }]);
    const closed: string[] = [];
    const r = repo([{ ...key('sec', 'SECURE', '0xSecureSeller'), state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    logsBehind.reads = 1;
    await accountsTick(r, 6, () => {});
    logsBehind.reads = 0;
    expect(credits.map((c) => c.ref)).toEqual(['0xold:0']);
    expect(closed).toEqual(['k-sec-u-seller']);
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
  it("credits the trader's sale address as any seller's: what is there is the trader's alone (the escrow paid the supplier's share elsewhere)", async () => {
    const sale = { ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE' };
    balances.set('0xTraderSale', 200n);
    await accountsTick(repo([sale]), 6, () => {});
    expect(collected).toEqual([{ from: '0xTraderSale', amount: 200n }]);
    expect(credits.map((c) => [c.userId, c.kind])).toEqual([['u-seller', 'DEAL_RETURN']]);
    // The end buyer's loan is never repaid from the trader's money.
    expect(viaLoan).toEqual([]);
  });

  it("closes the trader's address once the sale is over and it is empty, as any seller's", async () => {
    const closed: string[] = [];
    const r = repo([{ ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE', state: 'CANCELLED' }]);
    r.closeDealKey = async (id: string) => { closed.push(id); };
    await accountsTick(r, 6, () => {});
    expect(closed).toEqual(['k-sale-u-seller']);
  });

  it("writes a conflict on the trader's address to the platform log, naming the sale, never to the sale's history", async () => {
    transfers.set('0xTraderSale', [{ ref: '0xts:0', tx: '0xts', amount: 9n }]);
    publicRefs.add('0xts:0');
    await accountsTick(repo([{ ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE' }]), 6, () => {});
    expect(credits).toEqual([]);
    expect(audits.map((a) => [a.dealId, a.type, a.payload.saleDealId])).toEqual([[null, 'DEAL_RETURN_CONFLICT', 'sale']]);
  });

  it("keeps the end buyer's own conflict on the sale", async () => {
    transfers.set('0xEndBuyer', [{ ref: '0xeb:0', tx: '0xeb', amount: 9n }]);
    publicRefs.add('0xeb:0');
    await accountsTick(repo([{ ...key('sale', 'SECURE', '0xEndBuyer', 'u-buyer'), b2b_role: 'SALE' }]), 6, () => {});
    expect(audits.map((a) => [a.dealId, a.type])).toEqual([['sale', 'DEAL_RETURN_CONFLICT']]);
  });
});
