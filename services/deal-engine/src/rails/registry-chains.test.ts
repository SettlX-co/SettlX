import { ethers } from 'ethers';
import { EVM_CHAINS } from '@settlx/shared';
import { PLATFORM_SECRETS } from '../secrets';
import { railDescription } from './rail-of';
import { TESTNETS, vaultDelaySecs } from './reserves/delay';
import { cosignPath } from './reserves/evm-vaults';
import { networkOf } from './reserves/host-sign';
import { evmReserveKeys } from './reserves/index';
import { buildEvmPayload } from './reserves/manual-sign';
import { expectedKeysFromEnv, keyVars } from './reserves/stamped-keys';

const OTHERS = EVM_CHAINS.filter((c) => c.network !== 'ethereum-sepolia');
const evm = () => ethers.Wallet.createRandom().address;

describe('the six other testnets reach every part of the deal-engine that lists chains', () => {
  it('are six, each described from the registry', () => {
    expect(OTHERS.map((c) => c.network)).toEqual(['base-sepolia', 'arbitrum-sepolia', 'optimism-sepolia', 'avalanche-fuji', 'polygon-amoy', 'bnb-testnet']);
    for (const c of OTHERS) expect(railDescription(c.network, 18)).toMatchObject({ kind: 'evm', label: c.label, chainId: c.chainId, decimals: 18, testnet: true });
  });

  it('read their stamped pair under their own prefix, as EVM addresses', () => {
    for (const c of OTHERS) {
      expect(keyVars(c.network).cosigner).toBe(`RAILS_${c.envPrefix}_COSIGNER`);
      const [co, cold] = [evm(), evm()];
      expect(expectedKeysFromEnv(c.network, { [`RAILS_${c.envPrefix}_COSIGNER`]: co, [`RAILS_${c.envPrefix}_COLD`]: cold })).toMatchObject({ cosigner: co, cold });
      expect(() => expectedKeysFromEnv(c.network, { [`RAILS_${c.envPrefix}_COSIGNER`]: 'GABC', [`RAILS_${c.envPrefix}_COLD`]: cold }))
        .toThrow(`RAILS_${c.envPrefix}_COSIGNER is not an EVM address`);
    }
  });

  it('run vaults where their rail is on and their factory and registry are set, each with its own pair', () => {
    const [co, cold] = [evm(), evm()];
    const on = () => true;
    const keys = evmReserveKeys({ RAILS_BASE_SEPOLIA_FACTORY: evm(), RAILS_BASE_SEPOLIA_REGISTRY: evm(), RAILS_BASE_SEPOLIA_COSIGNER: co, RAILS_BASE_SEPOLIA_COLD: cold }, on);
    expect([...keys.keys()]).toEqual(['base-sepolia']);
    expect(() => evmReserveKeys({ RAILS_BNB_TESTNET_FACTORY: evm(), RAILS_BNB_TESTNET_REGISTRY: evm() }, on)).toThrow(/RAILS_BNB_TESTNET_COSIGNER and RAILS_BNB_TESTNET_COLD are required/);
  });

  it('are test networks: a short vault delay is allowed on each, with the opt-in', () => {
    for (const c of OTHERS) {
      expect(TESTNETS).toContain(c.network);
      expect(vaultDelaySecs(c.network, { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toBe(300);
    }
  });

  it("sign on their own co-signer route, and a host-signing payload names them by chain id", () => {
    for (const c of OTHERS) {
      expect(cosignPath(c.network)).toBe(`/v1/evm/${c.network}/transfer-signature`);
      expect(networkOf(buildEvmPayload({ kind: 'cancel', chainId: String(c.chainId), vault: evm(), id: ethers.id('x') }))).toBe(c.network);
    }
  });

  it("list each chain's operator key and deposit seed among the platform secrets, and no governance key", () => {
    for (const c of OTHERS) {
      expect(PLATFORM_SECRETS).toEqual(expect.arrayContaining([`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`]));
      expect(PLATFORM_SECRETS).not.toContain(`RAILS_${c.envPrefix}_GOVERNANCE_KEY`);
    }
  });
});
