import { EVM_CHAINS } from '@settlx/shared';
import { custodyVarsFor, evmCheckNetworks, EVM_TEST_CHAINS } from './custody-check';

const SEPOLIA = EVM_CHAINS.find((c) => c.network === 'ethereum-sepolia')!;

describe('custody:check over the EVM chains', () => {
  it("reads Sepolia under the names it always had", () => {
    expect(custodyVarsFor(SEPOLIA)).toEqual({
      admin: 'CUSTODY_ADMIN', registry: 'RAILS_SEPOLIA_REGISTRY', factory: 'RAILS_SEPOLIA_FACTORY',
      cosigner: 'RAILS_SEPOLIA_COSIGNER', cold: 'RAILS_SEPOLIA_COLD', hotCeiling: 'RAILS_SEPOLIA_HOT_CEILING',
    });
  });

  it("reads any other chain under its own prefix, its Safe in CUSTODY_<prefix>_ADMIN", () => {
    expect(custodyVarsFor({ ...SEPOLIA, network: 'base-sepolia', envPrefix: 'BASE_SEPOLIA' })).toEqual({
      admin: 'CUSTODY_BASE_SEPOLIA_ADMIN', registry: 'RAILS_BASE_SEPOLIA_REGISTRY', factory: 'RAILS_BASE_SEPOLIA_FACTORY',
      cosigner: 'RAILS_BASE_SEPOLIA_COSIGNER', cold: 'RAILS_BASE_SEPOLIA_COLD', hotCeiling: 'RAILS_BASE_SEPOLIA_HOT_CEILING',
    });
  });

  it('always checks Sepolia (reported as not configured when it is not), and another chain only once its rail is configured', () => {
    expect(evmCheckNetworks(() => false)).toEqual(['ethereum-sepolia']);
    expect(evmCheckNetworks(() => true)).toEqual(EVM_CHAINS.map((c) => c.network));
  });

  it('lets a rehearsal floor apply on every EVM test chain of the registry and the two local Hardhat chains', () => {
    for (const c of EVM_CHAINS) if (c.testnet) expect(EVM_TEST_CHAINS).toContain(BigInt(c.chainId));
    expect(EVM_TEST_CHAINS).toEqual(expect.arrayContaining([31337n, 31338n]));
    expect(EVM_TEST_CHAINS).not.toContain(1n);
  });
});
