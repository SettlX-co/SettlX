/**
 * The account sweep's credit-back of an account withdrawal refused before
 * anything was burned (accounts/sweep.ts): a Stellar or EVM row's gross goes
 * back to the USDC ledger as WITHDRAW_REVERSED, as before; a Bitcoin row's
 * (mBTC units) NEVER does, since that would turn bitcoin into dollars. It
 * stays FAILED, uncredited, and is raised for an operator, once per row.
 */
const credits: Array<{ userId: string; kind: string; ref: string; amount: string; network?: string }> = [];

jest.mock('../securex.service', () => ({ securex: () => ({ sx: {} }) }));
jest.mock('./hot-wallet', () => ({
  hotWallet: () => ({ address: '0xHot' }), canCollect: async () => true, collect: async () => '0x', collectedFrom: async () => [],
}));
jest.mock('./ledger', () => ({
  credit: async (e: { userId: string; kind: string; ref: string; amount: string }) => { credits.push(e); return true; },
}));

import { accountsTick } from './sweep';

const row = (id: string, network: string) => ({ id, userId: 'u-1', network, gross: '5000000', status: 'FAILED', burnTx: null, dealId: null });

function repo(rows: unknown[]) {
  return {
    uncreditedAccountDeposits: async () => [],
    failedUnburnedAccountWithdrawals: async () => rows,
    openSecurexDealKeys: async () => [],
  } as any;
}

beforeEach(() => { credits.length = 0; });

describe('accountsTick: a refused, never-burned account withdrawal', () => {
  it('credits a Stellar and an EVM row back to the account, as before', async () => {
    const r = await accountsTick(repo([row('w-s', 'stellar-testnet'), row('w-e', 'ethereum-sepolia')]), 6, () => undefined);
    expect(credits).toEqual([
      { userId: 'u-1', kind: 'WITHDRAW_REVERSED', amount: '5.0', ref: 'w-s', network: 'stellar-testnet' },
      { userId: 'u-1', kind: 'WITHDRAW_REVERSED', amount: '5.0', ref: 'w-e', network: 'ethereum-sepolia' },
    ]);
    expect(r.credited).toBe(2);
  });

  it('NEVER credits a Bitcoin row to the USDC ledger; it is raised for an operator, once per row', async () => {
    const logs: string[] = [];
    const rows = [row('w-b', 'bitcoin-testnet'), row('w-s', 'stellar-testnet')];
    await accountsTick(repo(rows), 6, (m) => { logs.push(m); });
    await accountsTick(repo(rows), 6, (m) => { logs.push(m); });
    expect(credits.map((c) => c.ref)).toEqual(['w-s', 'w-s']);
    const alarms = logs.filter((m) => /ALARM/.test(m));
    expect(alarms).toEqual([expect.stringMatching(/bitcoin-testnet .*BTC.*not credited.*USDC ledger/)]);
  });
});
