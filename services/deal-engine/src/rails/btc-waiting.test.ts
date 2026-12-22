import type { Payability } from './bitcoin/adapter';
import { btcAmountsWaiting } from './btc-waiting';

const PARTIES = [{ party: 'SELLER' as const, wallet: 'ws', holder: 's' }, { party: 'BUYER' as const, wallet: 'wb', holder: 'b' }];
const waiting = (o: { balance?: Record<string, bigint>; collected?: Record<string, Array<[string, bigint]>>; recorded?: string[]; why?: (w: string, gross: bigint) => Payability }) =>
  btcAmountsWaiting(PARTIES, {
    balance: async (h) => o.balance?.[h] ?? 0n,
    collected: async (h) => (o.collected?.[h] ?? []).map(([ref, amount]) => ({ ref, amount })),
    recorded: new Set(o.recorded),
    payability: async (w, g) => (o.why ?? (() => 'PAYABLE' as const))(w, g),
  });

it('tells an amount the miner fee holds, on the deal address, apart from one the wallet stops', async () => {
  expect(await waiting({ balance: { s: 60n, b: 900n }, why: (w) => (w === 'ws' ? 'MINER_FEE' : 'WALLET') }))
    .toEqual({ wallet: [{ party: 'BUYER', amount: 900n }], held: [{ party: 'SELLER', amount: 60n, reason: 'MINER_FEE' }] });
});

it('shows what was collected and has no payout row, each amount on its own, and not what is recorded', async () => {
  expect(await waiting({
    balance: { s: 5n }, collected: { s: [['tx1:0', 60n], ['tx2:0', 70n]] }, recorded: ['tx1:0'], why: () => 'MINER_FEE',
  })).toEqual({ wallet: [], held: [{ party: 'SELLER', amount: 5n, reason: 'MINER_FEE' }, { party: 'SELLER', amount: 70n, reason: 'MINER_FEE' }] });
});

it('says no fee can be quoted when that is why, and says nothing of what the next pass pays, or of nothing', async () => {
  expect(await waiting({ balance: { s: 60n, b: 900n }, why: (w) => (w === 'ws' ? 'NO_FEE_QUOTE' : 'PAYABLE') }))
    .toEqual({ wallet: [], held: [{ party: 'SELLER', amount: 60n, reason: 'NO_FEE_QUOTE' }] });
  expect(await waiting({ why: () => 'WALLET' })).toEqual({ wallet: [], held: [] });
});
