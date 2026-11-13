import { ethers } from 'ethers';
import { tokenUnits } from '@settlx/shared';
import { PLATFORM_SECRETS } from '../../secrets';
import type { EvmRail } from '../evm';
import { cosignPath, evmReserveDriver, type EvmVaultDeps } from './evm-vaults';
import { evmReserveKeys } from './index';

const EXPECTED = { cosigner: '0xCO', cold: '0xCOLD' };

function fakeRail(network: string, balance = 0n) {
  const calls: string[] = [];
  const rail = {
    network, chainId: 84532n,
    operator: { reset: () => calls.push('reset') },
    escrow: { target: '0xescrow', sweepTo: async (v: string, a: bigint) => { calls.push(`sweepTo ${v} ${a}`); return { hash: '0xs', wait: async () => ({ status: 1 }) }; } },
    payout: {
      target: '0xpayout', getAddress: async () => '0xpayout',
      park: async (v: string, a: bigint) => { calls.push(`park ${v} ${a}`); return { hash: '0xp', wait: async () => ({ status: 1 }) }; },
    },
    token: { balanceOf: async () => balance },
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

  it('is unchanged on a 6-decimal token when no units are given', async () => {
    const { rail, calls } = fakeRail('ethereum-sepolia', 123n);
    const d = evmReserveDriver(rail, deps, EXPECTED);
    await d.park('0xV', 7n);
    expect(calls).toEqual(['park 0xV 7']);
    expect(await d.hotBalance()).toBe(123n);
  });
});

describe('which EVM chains run their reserves in vaults', () => {
  const evm = () => ethers.Wallet.createRandom().address;
  it("is each chain with both its factory and registry set, with that chain's stamped pair", () => {
    expect(evmReserveKeys({}).size).toBe(0);
    const [co, cold] = [evm(), evm()];
    const keys = evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm(), RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold });
    expect([...keys.entries()]).toEqual([['ethereum-sepolia', { cosigner: co, cold }]]);
    expect(() => evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm() })).toThrow(/RAILS_SEPOLIA_COSIGNER and RAILS_SEPOLIA_COLD are required/);
  });
});

describe('the platform secrets', () => {
  it("list each EVM chain's operator key and deposit seed where Sepolia's were, Sepolia's governance key with them", () => {
    const at = PLATFORM_SECRETS.indexOf('RAILS_STELLAR_DEPOSIT_SEED');
    expect(PLATFORM_SECRETS.slice(at + 1, at + 4)).toEqual(['RAILS_SEPOLIA_KEY', 'RAILS_SEPOLIA_GOVERNANCE_KEY', 'RAILS_SEPOLIA_DEPOSIT_SEED']);
    expect(PLATFORM_SECRETS[PLATFORM_SECRETS.length - 1]).toBe('S3_SECRET_ACCESS_KEY');
  });
});
