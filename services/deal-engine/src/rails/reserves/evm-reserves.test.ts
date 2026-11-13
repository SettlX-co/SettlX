import { ethers } from 'ethers';
import { EVM_CHAINS, tokenUnits } from '@settlx/shared';
import { PLATFORM_SECRETS } from '../../secrets';
import { evmRail, type EvmRail } from '../evm';
import { cosignPath, evmReserveDriver, type EvmVaultDeps } from './evm-vaults';
import { evmReserveKeys, evmVaultsOn, reserveDrivers } from './index';

const EXPECTED = { cosigner: '0xCO', cold: '0xCOLD' };

function fakeRail(network: string, balance = 0n, decimals = 6n) {
  const calls: string[] = [];
  const rail = {
    network, chainId: 84532n,
    operator: { reset: () => calls.push('reset') },
    escrow: { target: '0xescrow', sweepTo: async (v: string, a: bigint) => { calls.push(`sweepTo ${v} ${a}`); return { hash: '0xs', wait: async () => ({ status: 1 }) }; } },
    payout: {
      target: '0xpayout', getAddress: async () => '0xpayout',
      park: async (v: string, a: bigint) => { calls.push(`park ${v} ${a}`); return { hash: '0xp', wait: async () => ({ status: 1 }) }; },
    },
    token: { balanceOf: async () => balance, decimals: async () => { calls.push('decimals'); return decimals; } },
  } as unknown as EvmRail;
  return { rail, calls };
}
const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as unknown as EvmVaultDeps;

describe('the reserve driver of any EVM chain', () => {
  it('names its own network, and asks the co-signer on that network', () => {
    expect(evmReserveDriver(fakeRail('base-sepolia').rail, deps, EXPECTED).network).toBe('base-sepolia');
    expect(cosignPath('ethereum-sepolia')).toBe('/v1/sepolia/transfer-signature');
    expect(cosignPath('base-sepolia')).toBe('/v1/evm/base-sepolia/transfer-signature');
  });

  it('works in mirror units and moves token units on an 18-decimal token', async () => {
    const { rail, calls } = fakeRail('base-sepolia', 7n * 10n ** 18n + 5n);
    const d = evmReserveDriver(rail, deps, EXPECTED, { units: async () => tokenUnits(18) });
    await d.park('0xV', 7_000_000n);
    await d.sweep('0xV', 1n);
    expect(calls).toEqual([`park 0xV ${7n * 10n ** 18n}`, `sweepTo 0xV ${10n ** 12n}`]);
    expect(await d.hotBalance()).toBe(7_000_000n);
    expect(await d.inflowBalance()).toBe(7_000_000n);
    expect(await d.vaultBalance('0xV')).toBe(7_000_000n);
  });

  it("reads the token's own decimals when no units are given: unchanged on a 6-decimal token, exact on an 18-decimal one", async () => {
    const six = fakeRail('ethereum-sepolia', 123n);
    const d6 = evmReserveDriver(six.rail, deps, EXPECTED);
    await d6.park('0xV', 7n);
    expect(six.calls).toEqual(['decimals', 'park 0xV 7']);
    expect(await d6.hotBalance()).toBe(123n);
    const eighteen = fakeRail('bnb-testnet', 7n * 10n ** 18n, 18n);
    const d18 = evmReserveDriver(eighteen.rail, deps, EXPECTED);
    await d18.park('0xV', 7n);
    expect(eighteen.calls).toEqual(['decimals', `park 0xV ${7n * 10n ** 12n}`]);
    expect(await d18.hotBalance()).toBe(7_000_000n);
  });
});

describe('a vault move on an 18-decimal token', () => {
  /** One vault: every transferId, propose, execute and cancel it is asked, with the token amounts it was given. */
  function vault() {
    const asked: string[] = [];
    let readyAt = 0n;
    const transferId = (to: string, amount: bigint, salt: string) =>
      ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, amount, salt]));
    const v = {
      transferId: async (to: string, amount: bigint, salt: string) => { asked.push(`transferId ${amount}`); return transferId(to, amount, salt); },
      pending: async () => ({ readyAt }),
      spent: async () => false,
      propose: async (to: string, amount: bigint, salt: string) => {
        asked.push(`propose ${amount} ${transferId(to, amount, salt)}`); readyAt = 5_000n;
        return { hash: '0xp', wait: async () => ({ status: 1 }) };
      },
      execute: async (id: string) => { asked.push(`execute ${id}`); return { hash: '0xe', wait: async () => ({ status: 1 }) }; },
      cancel: async (id: string) => { asked.push(`cancel ${id}`); return { hash: '0xc', wait: async () => ({ status: 1 }) }; },
    };
    return { asked, v };
  }

  it('proposes, finds, executes and cancels the same token amount and the same transfer id', async () => {
    const { asked, v } = vault();
    const cosigned: string[] = [];
    const d = evmReserveDriver(fakeRail('bnb-testnet').rail, {
      ...deps, vaultAt: () => v as any,
      cosign: async (b) => { cosigned.push(b.amount); return { signature: '0xcosig' }; },
    } as EvmVaultDeps, EXPECTED, { units: async () => tokenUnits(18) });
    const row = { id: 'v', address: ethers.Wallet.createRandom().address, status: 'ACTIVE' as const, activeAt: new Date(0), replaces: null };
    const to = ethers.Wallet.createRandom().address;
    const ref = ethers.hexlify(ethers.randomBytes(32));
    const move = { id: 'm', fromVault: 'v', toAddress: to, toVault: null, amount: 1_500_000n, reason: 'REFILL' as const,
      status: 'PROPOSED' as const, readyAt: new Date(0), ref, signed: null };
    await d.proposeMove(row, ethers.Wallet.createRandom().privateKey, to, 1_500_000n, ref, 'REFILL');
    expect(await d.findProposal(row, move as any)).toEqual({ state: 'pending', readyAt: new Date(5_000_000) });
    await d.executeMove(row, move as any);
    await d.cancelMove(row, ethers.Wallet.createRandom().privateKey, move as any);
    const tokens = 1_500_000n * 10n ** 12n;
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, tokens, ref]));
    expect(cosigned).toEqual([tokens.toString()]);
    expect(asked).toEqual([
      `transferId ${tokens}`, `propose ${tokens} ${id}`, // propose
      `transferId ${tokens}`, // find
      `transferId ${tokens}`, `execute ${id}`, // execute
      `transferId ${tokens}`, `cancel ${id}`, // cancel
    ]);
  });
});

describe("the reserve drivers this deployment builds", () => {
  const BASE = EVM_CHAINS.find((c) => c.network === 'base-sepolia')!;
  const vars = {
    RAILS_BASE_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_BASE_SEPOLIA_RPC: 'http://127.0.0.1:1',
    RAILS_BASE_SEPOLIA_ESCROW: ethers.Wallet.createRandom().address, RAILS_BASE_SEPOLIA_PAYOUT: ethers.Wallet.createRandom().address,
    RAILS_BASE_SEPOLIA_TOKEN: ethers.Wallet.createRandom().address,
    RAILS_BASE_SEPOLIA_FACTORY: ethers.Wallet.createRandom().address, RAILS_BASE_SEPOLIA_REGISTRY: ethers.Wallet.createRandom().address,
    RAILS_BASE_SEPOLIA_COSIGNER: ethers.Wallet.createRandom().address, RAILS_BASE_SEPOLIA_COLD: ethers.Wallet.createRandom().address,
  };
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; } });
  afterAll(() => { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it("convert with each rail's own token decimals", async () => {
    const rail = evmRail(BASE.network)!;
    rail.token = { decimals: async () => 18n, balanceOf: async () => 7n * 10n ** 18n } as any;
    const d = reserveDrivers(6).find((x) => x.network === 'base-sepolia')!;
    expect(await d.hotBalance()).toBe(7_000_000n);
  });
});

describe('which EVM chains run their reserves in vaults', () => {
  const evm = () => ethers.Wallet.createRandom().address;
  const on = () => true;
  it("is each chain whose rail is on with both its factory and registry set, with that chain's stamped pair", () => {
    expect(evmReserveKeys({}, on).size).toBe(0);
    const [co, cold] = [evm(), evm()];
    const keys = evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm(), RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold }, on);
    expect([...keys.entries()]).toEqual([['ethereum-sepolia', { cosigner: co, cold }]]);
    expect(() => evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm() }, on)).toThrow(/RAILS_SEPOLIA_COSIGNER and RAILS_SEPOLIA_COLD are required/);
  });

  it('asks nothing of a chain whose rail is off, even with its factory and registry set', () => {
    const env = { RAILS_BASE_SEPOLIA_FACTORY: evm(), RAILS_BASE_SEPOLIA_REGISTRY: evm() };
    expect(evmReserveKeys(env, (n) => n !== 'base-sepolia').size).toBe(0);
    expect(() => evmReserveKeys(env, on)).toThrow(/RAILS_BASE_SEPOLIA_COSIGNER and RAILS_BASE_SEPOLIA_COLD are required/);
  });

  it('needs both the factory and the registry: with one alone the escrow is swept whole, as with neither', () => {
    const BASE = EVM_CHAINS.find((c) => c.network === 'base-sepolia')!;
    expect(evmVaultsOn(BASE, { RAILS_BASE_SEPOLIA_REGISTRY: evm() }, on)).toBe(false);
    expect(evmVaultsOn(BASE, { RAILS_BASE_SEPOLIA_FACTORY: evm() }, on)).toBe(false);
    expect(evmVaultsOn(BASE, { RAILS_BASE_SEPOLIA_FACTORY: evm(), RAILS_BASE_SEPOLIA_REGISTRY: evm() }, on)).toBe(true);
    expect(evmVaultsOn(BASE, { RAILS_BASE_SEPOLIA_FACTORY: evm(), RAILS_BASE_SEPOLIA_REGISTRY: evm() }, () => false)).toBe(false);
  });
});

describe('the platform secrets', () => {
  it("list each EVM chain's operator key and deposit seed where Sepolia's were, Sepolia's governance key with them", () => {
    const at = PLATFORM_SECRETS.indexOf('RAILS_STELLAR_DEPOSIT_SEED');
    expect(PLATFORM_SECRETS.slice(at + 1, at + 4)).toEqual(['RAILS_SEPOLIA_KEY', 'RAILS_SEPOLIA_GOVERNANCE_KEY', 'RAILS_SEPOLIA_DEPOSIT_SEED']);
    expect(PLATFORM_SECRETS[PLATFORM_SECRETS.length - 1]).toBe('S3_SECRET_ACCESS_KEY');
  });
});
