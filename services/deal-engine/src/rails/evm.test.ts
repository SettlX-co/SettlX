import { hkdfSync } from 'node:crypto';
import { ethers } from 'ethers';
import { EVM_CHAINS, TokenDecimalsRefused, type EvmChainEntry } from '@settlx/shared';
import {
  buildEvmRail, checkEvmTokens, checkMirrorDecimals, depositEvent, depositHkdfInfo, depositWallet, devnetDeposit, devnetMintTo,
  evmRedemptionRef, forwardReceived, maxPayoutOf, payEvmWithdrawal, payoutFloat, PROGRESS_WINDOWS, railVar, recentLogs, tokenUnitsOf,
  type EvmRail,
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

describe('the start-up checks of the EVM rails', () => {
  const log = () => {
    const lines: Array<[string, string]> = [];
    return { lines, info: (m: string) => { lines.push(['info', m]); }, warn: (m: string) => { lines.push(['warn', m]); } };
  };

  it('says each token decimals at info, a read that failed at warn, and leaves no timer behind', async () => {
    jest.useFakeTimers();
    try {
      const ok = fakeRail(18n).rail;
      const down = { ...fakeRail(6n).rail, network: 'polygon-amoy', token: { decimals: async () => { throw new Error('rpc down'); } } } as unknown as EvmRail;
      const l = log();
      await checkEvmTokens(l, [ok, down]);
      expect(l.lines).toEqual([
        ['info', 'base-sepolia: token has 18 decimals'],
        ['warn', "polygon-amoy: the token's decimals could not be read at start; read again on first use"],
      ]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a token with fewer than 6 decimals, naming the chain and its variable', async () => {
    const r = { ...fakeRail(2n).rail, chain: BASE, token: { ...fakeRail(2n).rail.token, target: '0xTOKEN' } } as unknown as EvmRail;
    await expect(checkEvmTokens(log(), [r])).rejects.toThrow(/^base-sepolia: RAILS_BASE_SEPOLIA_TOKEN 0xTOKEN: a token with 2 decimals/);
  });

  it('refuses a SecureX mirror token without the 6 decimals every conversion assumes; a read that fails is a warning', async () => {
    const l = log();
    await expect(checkMirrorDecimals(async () => 6, l)).resolves.toBeUndefined();
    await expect(checkMirrorDecimals(async () => 18, l)).rejects.toThrow('the SecureX mirror token has 18 decimals, not the 6 every EVM rail converts to: refused');
    await checkMirrorDecimals(async () => { throw new Error('securex down'); }, l);
    expect(l.lines).toEqual([['warn', "the SecureX mirror token's decimals could not be read at start; the EVM rails assume 6"]]);
  });
});

describe('depositEvent: a deposit looked up by its reference', () => {
  it("steps back from the head one scan window at a time, down to the rail's start block", async () => {
    const asked: Array<[number, number]> = [];
    const rail = {
      chain: { ...SEPOLIA, maxRange: 1000 }, startBlock: 1_500,
      provider: { getBlockNumber: async () => 4_200 },
      escrow: {
        filters: { Deposited: (ref: string) => ref },
        queryFilter: async (_f: unknown, from: number, to: number) => {
          asked.push([from, to]);
          return from <= 2_000 && 2_000 <= to
            ? [{ args: { accountRef: '0xacct', gross: 1_000n, fee: 2n, net: 998n } }] : [];
        },
      },
    } as unknown as EvmRail;
    expect(await depositEvent(rail, '0xref')).toEqual({ accountRef: '0xacct', gross: 1_000n, fee: 2n, net: 998n });
    expect(asked).toEqual([[3_201, 4_200], [2_201, 3_200], [1_500, 2_200]]);
    asked.length = 0;
    (rail as any).escrow.queryFilter = async (_f: unknown, from: number, to: number) => { asked.push([from, to]); return []; };
    expect(await depositEvent(rail, '0xref')).toBeNull();
    expect(asked.at(-1)).toEqual([1_500, 2_200]);
  });
});

describe('forwardReceived: a transfer to a receiving address, forwarded into the escrow', () => {
  /** A Base Sepolia rail whose receiving address holds `tokens` and `gas` wei; every top-up recorded. */
  function receiving(gas: bigint, tokens = 5_000_000n) {
    const sent: string[] = [];
    const rail = { ...build(BASE, { ...full('BASE_SEPOLIA'), RAILS_BASE_SEPOLIA_DEPOSIT_SEED: SEED })!, confirmations: 3 } as EvmRail;
    rail.provider = { getBlockNumber: async () => 100, getBalance: async () => gas } as any;
    rail.token = { balanceOf: async () => tokens, getAddress: async () => '0x' + '22'.repeat(20) } as any;
    rail.escrow = { getAddress: async () => '0x' + '33'.repeat(20) } as any;
    rail.operator = {
      sendTransaction: async (t: { value: bigint }) => { sent.push(`gas ${t.value}`); return { wait: async () => ({ status: 1 }) }; },
    } as any;
    return { rail, sent };
  }

  it("tops the address up with the chain's gas when it holds less than half of it, and not otherwise", async () => {
    // Base Sepolia's top-up is 0.0004 ETH: half of it is 0.0002.
    const half = ethers.parseEther('0.0002');
    const low = receiving(half - 1n);
    // The allowance read is the receiving address's own first call, on an RPC that is not there: it stops there.
    await expect(forwardReceived(low.rail, 'dep-1', '0xacct')).rejects.toThrow();
    expect(low.sent).toEqual([`gas ${ethers.parseEther('0.0004')}`]);
    const enough = receiving(half);
    await expect(forwardReceived(enough.rail, 'dep-1', '0xacct')).rejects.toThrow();
    expect(enough.sent).toEqual([]);
  });

  it('forwards nothing, and tops nothing up, while nothing confirmed is there', async () => {
    const empty = receiving(0n, 0n);
    expect(await forwardReceived(empty.rail, 'dep-1', '0xacct')).toBeNull();
    expect(empty.sent).toEqual([]);
  });
});

describe('devnetDeposit: a test deposit from the operator', () => {
  it('mints, approves and deposits exactly the token units the mirror amount stands for', async () => {
    const { rail, calls } = fakeRail(18n);
    const r = rail as any;
    r.token.approve = async (_s: unknown, v: bigint) => { calls.push(`approve ${v}`); return { hash: '0xa', wait: async () => ({ status: 1 }) }; };
    r.escrow = {
      getAddress: async () => '0xESCROW',
      deposit: async (v: bigint, ref: string) => { calls.push(`deposit ${v} ${ref}`); return { hash: '0xd', wait: async () => ({ status: 1 }) }; },
    };
    expect(await devnetDeposit(rail, 1_500_000n, '0xacct')).toBe('0xd');
    const tokens = 1_500_000n * 10n ** 12n;
    expect(calls.filter((c) => c !== 'decimals')).toEqual([`mint 0xOP ${tokens}`, `approve ${tokens}`, `deposit ${tokens} 0xacct`]);
  });

  it("refuses a rail whose token is not SettlX's own", async () => {
    const { rail } = fakeRail(6n);
    (rail as any).testToken = false;
    await expect(devnetDeposit(rail, 1n, '0xacct')).rejects.toThrow('this deployment cannot send test deposits');
  });
});
