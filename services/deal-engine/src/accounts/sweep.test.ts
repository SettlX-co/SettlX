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

function key(dealId: string, privacy: string, address: string) {
  return {
    id: `k-${dealId}`, subject_id: 'u-seller', deal_id: dealId, public_key_jwk: { address },
    state: 'ACTIVE', buyer_id: 'u-buyer', escrow_contract_id: 'esc', privacy,
  };
}

function repo(keys: unknown[]) {
  return {
    uncreditedAccountDeposits: async () => [],
    failedUnburnedAccountWithdrawals: async () => [],
    openSecurexDealKeys: async () => keys,
    closeDealKey: async () => {},
  } as any;
}

beforeEach(() => { collected.length = 0; credits.length = 0; transfers.clear(); balances.clear(); });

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
});
