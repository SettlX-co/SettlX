import { hkdfSync } from 'node:crypto';
import { ethers } from 'ethers';
import { EVM_CHAINS, TokenDecimalsRefused, type EvmChainEntry } from '@settlx/shared';
import {
  buildEvmRail, depositHkdfInfo, depositWallet, devnetMintTo, evmRedemptionRef, maxPayoutOf, payEvmWithdrawal, payoutFloat,
  PROGRESS_WINDOWS, railVar, recentLogs, tokenUnitsOf, type EvmRail,
} from './evm';

const SEPOLIA = EVM_CHAINS.find((c) => c.network === 'ethereum-sepolia')!;
/** A second chain for these tests: not in the registry before Task 9. */
const BASE: EvmChainEntry = {
  ...SEPOLIA, network: 'base-sepolia', label: 'Base Sepolia', chainId: 84532, envPrefix: 'BASE_SEPOLIA', blockSeconds: 2, gasTopUp: '0.0004',
};
const KEY = '0x' + '11'.repeat(32);
const SEED = 'ab'.repeat(32);
const full = (p: string): Record<string, string | undefined> => ({
  [`RAILS_${p}_KEY`]: KEY, [`RAILS_${p}_RPC`]: 'http://127.0.0.1:1',
  [`RAILS_${p}_ESCROW`]: ethers.Wallet.createRandom().address, [`RAILS_${p}_PAYOUT`]: ethers.Wallet.createRandom().address,
  [`RAILS_${p}_TOKEN`]: ethers.Wallet.createRandom().address,
});
const build = (chain: EvmChainEntry, env: Record<string, string | undefined>) => buildEvmRail(chain, env, (n) => env[n]);

describe('an EVM rail from its registry entry and its environment', () => {
  it('is on only when KEY, RPC, ESCROW, PAYOUT and TOKEN are all set', () => {
    expect(build(SEPOLIA, full('SEPOLIA'))).not.toBeNull();
    for (const k of ['KEY', 'RPC', 'ESCROW', 'PAYOUT', 'TOKEN']) {
      expect(build(SEPOLIA, { ...full('SEPOLIA'), [`RAILS_SEPOLIA_${k}`]: undefined })).toBeNull();
    }
    // Another chain's variables never turn this one on.
    expect(build(BASE, full('SEPOLIA'))).toBeNull();
  });

  it('takes its chain id, network and defaults from its registry entry, and its overrides from its own variables', () => {
    const b = build(BASE, full('BASE_SEPOLIA'))!;
    expect([b.network, b.chainId, b.confirmations, b.startBlock, b.testToken, b.depositSeed]).toEqual(['base-sepolia', 84532n, 3, 0, false, null]);
    const s = build(SEPOLIA, { ...full('SEPOLIA'), RAILS_SEPOLIA_CONFIRMATIONS: '5', RAILS_SEPOLIA_START_BLOCK: '42', RAILS_SEPOLIA_TEST_TOKEN: '1' })!;
    expect([s.network, s.chainId, s.confirmations, s.startBlock, s.testToken]).toEqual(['ethereum-sepolia', 11155111n, 5, 42, true]);
    expect(railVar(BASE, 'REGISTRY')).toBe('RAILS_BASE_SEPOLIA_REGISTRY');
    expect(railVar(SEPOLIA, 'KEY')).toBe('RAILS_SEPOLIA_KEY');
  });

  it("keeps Sepolia's receiving addresses where they were, and gives every other chain its own", () => {
    expect(depositHkdfInfo('ethereum-sepolia')).toBe('settlx-sepolia-deposit');
    expect(depositHkdfInfo('base-sepolia')).toBe('settlx-base-sepolia-deposit');
    const s = build(SEPOLIA, { ...full('SEPOLIA'), RAILS_SEPOLIA_DEPOSIT_SEED: SEED })!;
    const before = new ethers.Wallet(ethers.hexlify(Buffer.from(hkdfSync('sha256', Buffer.from(SEED, 'hex'), 'settlx-sepolia-deposit', 'dep-1', 32))));
    expect(depositWallet(s, 'dep-1')!.address).toBe(before.address);
    const b = build(BASE, { ...full('BASE_SEPOLIA'), RAILS_BASE_SEPOLIA_DEPOSIT_SEED: SEED })!;
    expect(depositWallet(b, 'dep-1')!.address).not.toBe(before.address);
  });
});

/** A rail whose token has `decimals`, every call recorded. */
function fakeRail(decimals: bigint, balance = 0n) {
  const calls: string[] = [];
  const rail = {
    network: 'base-sepolia', testToken: true,
    operator: { reset: () => calls.push('reset'), getAddress: async () => '0xOP' },
    token: {
      decimals: async () => { calls.push('decimals'); return decimals; },
      balanceOf: async () => balance,
      mint: async (to: string, v: bigint) => { calls.push(`mint ${to} ${v}`); return { hash: '0xm', wait: async () => ({ status: 1 }) }; },
    },
    payout: {
      getAddress: async () => '0xPAYOUT',
      maxPayout: async () => 25_000n * 10n ** decimals,
      redemptionRef: async (to: string, gross: bigint, nonce: bigint) => { calls.push(`ref ${to} ${gross} ${nonce}`); return '0xref'; },
      paid: async () => false,
      payout: async (to: string, gross: bigint, nonce: bigint) => {
        calls.push(`payout ${to} ${gross} ${nonce}`);
        return { hash: '0xpaid', wait: async () => ({ status: 1 }) };
      },
    },
  } as unknown as EvmRail;
  return { rail, calls };
}

describe("amounts at the rail's edge", () => {
  it('pays out exactly on an 18-decimal token: mirror units times 10^12', async () => {
    const { rail, calls } = fakeRail(18n);
    expect(await payEvmWithdrawal(rail, '0xTO', 1_500_000n, 7n)).toBe('0xpaid');
    expect(calls).toContain(`payout 0xTO ${1_500_000n * 10n ** 12n} 7`);
    expect(await evmRedemptionRef(rail, '0xTO', 1_500_000n, 7n)).toBe('0xref');
    expect(calls).toContain(`ref 0xTO ${1_500_000n * 10n ** 12n} 7`);
    await devnetMintTo(rail, '0xW', 5_000_000_000n);
    expect(calls).toContain(`mint 0xW ${5_000n * 10n ** 18n}`);
  });

  it('reads what the payout holds, and the most it pays at once, in mirror units rounded down', async () => {
    expect(await payoutFloat(fakeRail(18n, 5n * 10n ** 18n + 999n).rail)).toBe(5_000_000n);
    expect(await maxPayoutOf(fakeRail(18n).rail)).toBe(25_000_000_000n);
    expect(await payoutFloat(fakeRail(6n, 1_234_567n).rail)).toBe(1_234_567n);
  });

  it('reads the decimals once per rail', async () => {
    const { rail, calls } = fakeRail(18n);
    await tokenUnitsOf(rail);
    await tokenUnitsOf(rail);
    await payoutFloat(rail);
    expect(calls.filter((c) => c === 'decimals')).toHaveLength(1);
  });

  it('refuses a token with fewer than 6 decimals, and pays nothing with it', async () => {
    const { rail, calls } = fakeRail(2n);
    await expect(tokenUnitsOf(rail)).rejects.toBeInstanceOf(TokenDecimalsRefused);
    await expect(payEvmWithdrawal(rail, '0xTO', 1n, 1n)).rejects.toBeInstanceOf(TokenDecimalsRefused);
    expect(calls.some((c) => c.startsWith('payout'))).toBe(false);
  });
});

describe('recentLogs: a progress read in windows the RPC accepts', () => {
  const contract = (hitAt: number | null) => {
    const asked: Array<[number, number]> = [];
    return {
      asked,
      c: {
        queryFilter: async (_f: unknown, from: number, to: number) => {
          asked.push([from, to]);
          return hitAt !== null && hitAt >= from && hitAt <= to ? [{ blockNumber: hitAt }] : [];
        },
      } as unknown as ethers.Contract,
    };
  };
  const rail = { chain: { ...SEPOLIA, maxRange: 1000 } } as unknown as EvmRail;

  it('reads one window when the range fits, as before', async () => {
    const k = contract(150);
    expect(await recentLogs(rail, k.c, 'Deposited', 100, 900)).toEqual([{ blockNumber: 150 }]);
    expect(k.asked).toEqual([[100, 900]]);
  });

  it('reads newest first, stops at the first window holding a log, and never reads more than PROGRESS_WINDOWS windows', async () => {
    const k = contract(2600);
    await recentLogs(rail, k.c, 'Deposited', 0, 4500);
    expect(k.asked).toEqual([[3501, 4500], [2501, 3500]]);
    const none = contract(null);
    expect(await recentLogs(rail, none.c, 'Deposited', 0, 100_000)).toEqual([]);
    expect(none.asked).toHaveLength(PROGRESS_WINDOWS);
  });
});
