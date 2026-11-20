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

import { accountsTick } from './sweep';

function key(dealId: string, privacy: string, address: string, subject = 'u-seller') {
  return {
    id: `k-${dealId}-${subject}`, subject_id: subject, deal_id: dealId, public_key_jwk: { address },
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc', privacy,
  };
}

const audits: Array<{ type: string; payload: any }> = [];
const publicRefs = new Set<string>();
const pendingTopUps = new Set<string>();
function repo(keys: unknown[]) {
  return {
    uncreditedAccountDeposits: async () => [],
    failedUnburnedAccountWithdrawals: async () => [],
    openSecurexDealKeys: async () => keys,
    closeDealKey: async () => {},
    publicCollectRefsAmong: async (refs: string[]) => new Set(refs.filter((r) => publicRefs.has(r))),
    recordAudit: async (_d: string, _a: string, type: string, payload: unknown) => { audits.push({ type, payload }); },
    hasPendingTopUp: async (dealId: string) => pendingTopUps.has(dealId),
  } as any;
}

beforeEach(() => { collected.length = 0; credits.length = 0; transfers.clear(); balances.clear(); audits.length = 0; publicRefs.clear(); pendingTopUps.clear(); });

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
});
