import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';
import { reserveNetworks } from './index';
import { atRiskLine, classifyStamped, describeExpected, expectedKeysFromEnv, isMovable, isSettlxCosigner, isSettlxPair } from './stamped-keys';

/** The stamped pair the engine is configured with (final review I-1). */
const evm = () => ethers.Wallet.createRandom().address;
const xlm = () => Keypair.random().publicKey();

describe('expectedKeysFromEnv', () => {
  it('reads each network\'s pair, the next pair with it, in each chain\'s address form', () => {
    const [co, cold, next, nextCold] = [evm(), evm(), evm(), evm()];
    expect(expectedKeysFromEnv('ethereum-sepolia', { RAILS_SEPOLIA_COSIGNER: co.toLowerCase(), RAILS_SEPOLIA_COLD: cold }))
      .toEqual({ cosigner: co, cold });
    expect(expectedKeysFromEnv('ethereum-sepolia', {
      RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold, RAILS_SEPOLIA_NEXT_COSIGNER: next, RAILS_SEPOLIA_NEXT_COLD: nextCold,
    })).toEqual({ cosigner: co, cold, nextCosigner: next, nextCold });
    const [sco, scold] = [xlm(), xlm()];
    expect(expectedKeysFromEnv('stellar-testnet', { RAILS_STELLAR_COSIGNER: sco, RAILS_STELLAR_COLD: scold })).toEqual({ cosigner: sco, cold: scold });
  });

  it('refuses a network whose pair is unset, and says why', () => {
    expect(() => expectedKeysFromEnv('ethereum-sepolia', {})).toThrow(
      'ethereum-sepolia: RAILS_SEPOLIA_COSIGNER and RAILS_SEPOLIA_COLD are required: the engine puts money only into vaults stamped with SettlX\'s own co-signer and cold key (runbook §5.6)');
    expect(() => expectedKeysFromEnv('stellar-testnet', { RAILS_STELLAR_COSIGNER: xlm(), RAILS_STELLAR_COLD: ' ' })).toThrow(/RAILS_STELLAR_COLD are required/);
  });

  it('refuses what is not an address of the chain, and the co-signer\'s own rules for the next pair', () => {
    const [co, cold] = [evm(), evm()];
    const e = (x: Record<string, string>) => () => expectedKeysFromEnv('ethereum-sepolia', { RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold, ...x });
    expect(e({ RAILS_SEPOLIA_COLD: 'nope' })).toThrow('RAILS_SEPOLIA_COLD is not an EVM address');
    expect(e({ RAILS_SEPOLIA_COLD: co })).toThrow('RAILS_SEPOLIA_COLD is RAILS_SEPOLIA_COSIGNER');
    expect(e({ RAILS_SEPOLIA_NEXT_COLD: evm() })).toThrow(/RAILS_SEPOLIA_NEXT_COLD needs RAILS_SEPOLIA_NEXT_COSIGNER/);
    expect(e({ RAILS_SEPOLIA_NEXT_COSIGNER: co })).toThrow('RAILS_SEPOLIA_NEXT_COSIGNER is RAILS_SEPOLIA_COSIGNER');
    expect(e({ RAILS_SEPOLIA_NEXT_COSIGNER: cold })).toThrow('RAILS_SEPOLIA_NEXT_COSIGNER is the cold key');
    const next = evm();
    expect(e({ RAILS_SEPOLIA_NEXT_COSIGNER: next, RAILS_SEPOLIA_NEXT_COLD: next })).toThrow('RAILS_SEPOLIA_NEXT_COLD is RAILS_SEPOLIA_NEXT_COSIGNER');
    expect(e({ RAILS_SEPOLIA_NEXT_COSIGNER: next, RAILS_SEPOLIA_NEXT_COLD: co })).toThrow('RAILS_SEPOLIA_NEXT_COLD is RAILS_SEPOLIA_COSIGNER');
    expect(() => expectedKeysFromEnv('stellar-testnet', { RAILS_STELLAR_COSIGNER: evm(), RAILS_STELLAR_COLD: xlm() })).toThrow('RAILS_STELLAR_COSIGNER is not a Stellar public key (G...)');
  });
});

describe('isSettlxPair', () => {
  const e = { cosigner: '0xCO', cold: '0xCOLD' };
  it('is the configured pair, in that order, whatever the case', () => {
    expect(isSettlxPair(e, '0xco', '0xcold')).toBe(true);
    expect(isSettlxPair(e, '0xCOLD', '0xCO')).toBe(false);
    expect(isSettlxPair(e, '0xA', '0xB')).toBe(false);
    expect(isSettlxPair(e, '0xCO', '0xB')).toBe(false);
    expect(isSettlxPair(e, '0xA', '0xCOLD')).toBe(false);
  });

  it('during a replacement, also the next co-signer with the cold key or the next cold key -- as the co-signer accepts', () => {
    const next = { ...e, nextCosigner: '0xN', nextCold: '0xNC' };
    expect(isSettlxPair(next, '0xN', '0xCOLD')).toBe(true);
    expect(isSettlxPair(next, '0xN', '0xNC')).toBe(true);
    expect(isSettlxPair(next, '0xCO', '0xNC')).toBe(false);
    expect(isSettlxPair(next, '0xN', '0xB')).toBe(false);
    expect(isSettlxPair({ ...e, nextCosigner: '0xN' }, '0xN', '0xNC')).toBe(false);
    expect(isSettlxCosigner(next, '0xn')).toBe(true);
    expect(isSettlxCosigner(next, '0xCO')).toBe(true);
    expect(isSettlxCosigner(next, '0xCOLD')).toBe(false);
    expect(describeExpected(next)).toBe('(0xCO, 0xCOLD), or (0xN, 0xCOLD or 0xNC) while the co-signer is replaced');
  });
});

describe('reserveNetworks: the rails refuse to start a network with vaults whose expected keys are unset', () => {
  it('needs the pair only where vaults run', () => {
    // Sepolia's rail is on in these: vaults run only on a rail that is (index.ts evmVaultsOn).
    const on = () => true;
    expect(reserveNetworks({}, on)).toEqual({ stellar: undefined, sepolia: undefined });
    expect(() => reserveNetworks({ RAILS_SEPOLIA_REGISTRY: evm(), RAILS_SEPOLIA_FACTORY: evm() }, on)).toThrow(/RAILS_SEPOLIA_COSIGNER and RAILS_SEPOLIA_COLD are required/);
    expect(() => reserveNetworks({ RAILS_STELLAR_REGISTRY: 'C...' }, on)).toThrow(/RAILS_STELLAR_COSIGNER and RAILS_STELLAR_COLD are required/);
    const [co, cold] = [evm(), evm()];
    expect(reserveNetworks({ RAILS_SEPOLIA_REGISTRY: evm(), RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold }, on))
      .toEqual({ stellar: undefined, sepolia: { cosigner: co, cold } });
  });
});

describe('classifyStamped and isMovable: the one reading of a vault\'s pair, shared by the runner and the reserve report', () => {
  const e = { cosigner: '0xCO', cold: '0xCOLD' };
  it('ours; foreign while owner 1 is still the co-signer; foreign-cosigner otherwise', () => {
    expect(classifyStamped(e, '0xco', '0xcold')).toBe('ours');
    expect(classifyStamped(e, '0xCO', '0xOLDCOLD')).toBe('foreign');
    expect(classifyStamped(e, '0xA', '0xCOLD')).toBe('foreign-cosigner');
    expect(classifyStamped(e, '0xA', '0xB')).toBe('foreign-cosigner');
    // During a replacement the next pair is ours too.
    expect(classifyStamped({ ...e, nextCosigner: '0xN' }, '0xN', '0xCOLD')).toBe('ours');
  });

  it('only a vault that is neither RETIRED nor QUARANTINED and carries SettlX\'s pair is movable', () => {
    for (const status of ['ANNOUNCED', 'ACTIVE', 'ROTATING']) {
      expect(isMovable(status, 'ours')).toBe(true);
      for (const pair of ['foreign', 'foreign-cosigner', 'unknown'] as const) expect(isMovable(status, pair)).toBe(false);
    }
    expect(isMovable('QUARANTINED', 'ours')).toBe(false);
    expect(isMovable('RETIRED', 'ours')).toBe(false);
  });

  it('the line names the network, the amount, the vaults and the runbook section', () => {
    expect(atRiskLine('n', '50.0', ['V1', 'V2'])).toBe(
      'reserves: n: 50.0 sits in vaults SettlX cannot move (V1, V2): it is not counted as held; unless the engine drains it into a vault of its own, it is a loss to make good (runbook §9.18)');
  });
});
