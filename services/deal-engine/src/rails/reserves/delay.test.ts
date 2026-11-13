import { GUARDIAN_REMOVAL_DELAY, TESTNETS, guardianRemovalDelaySecs, vaultDelaySecs } from './delay';

test('defaults to a day', () => {
  expect(vaultDelaySecs('ethereum-sepolia', {})).toBe(86400);
  expect(vaultDelaySecs('ethereum-mainnet', {})).toBe(86400);
});

test('a short delay needs the explicit override, and only on a testnet', () => {
  expect(() => vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '300' })).toThrow(/below 24 h/);
  expect(vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toBe(300);
  expect(vaultDelaySecs('stellar-testnet', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toBe(300);
  expect(() => vaultDelaySecs('ethereum-mainnet', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toThrow(/below 24 h/);
  expect(() => vaultDelaySecs('stellar-pubnet', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toThrow(/below 24 h/);
});

test('the override is exactly "1"; anything else is not consent', () => {
  for (const v of ['true', 'yes', '0', '', ' 1']) {
    expect(() => vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: v })).toThrow(/below 24 h/);
  }
  expect(() => vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '86399' })).toThrow(/below 24 h/);
});

test('a longer delay is always fine', () => {
  expect(vaultDelaySecs('ethereum-mainnet', { RAILS_VAULT_DELAY_SECS: '172800' })).toBe(172800);
  expect(vaultDelaySecs('ethereum-mainnet', { RAILS_VAULT_DELAY_SECS: '86400' })).toBe(86400);
});

test('a value that is not a whole positive number of seconds is refused, even with the override', () => {
  for (const v of ['0', '-5', '300.5', 'abc', '', '1e400']) {
    expect(() => vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: v, RAILS_ALLOW_SHORT_DELAYS: '1' })).toThrow(/is not a delay/);
  }
});

test('the test networks are exactly the EVM test chains of the registry and Stellar testnet', () => {
  expect(TESTNETS).toEqual([
    'ethereum-sepolia', 'base-sepolia', 'arbitrum-sepolia', 'optimism-sepolia', 'avalanche-fuji', 'polygon-amoy', 'bnb-testnet',
    'stellar-testnet',
  ]);
});

describe('guardianRemovalDelaySecs', () => {
  const DAY = 86400;
  test('is 14 days unless overridden, on every network', () => {
    expect(GUARDIAN_REMOVAL_DELAY).toBe(1209600);
    for (const n of ['ethereum-sepolia', 'stellar-testnet', 'ethereum-mainnet', 'stellar-pubnet']) {
      expect(guardianRemovalDelaySecs(n, DAY, {})).toBe(1209600);
      expect(guardianRemovalDelaySecs(n, DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '' })).toBe(1209600);
    }
  });
  const SHORT = { RAILS_ALLOW_SHORT_DELAYS: '1' };
  test('takes GUARDIAN_REMOVAL_DELAY_SECS only on a test network', () => {
    expect(guardianRemovalDelaySecs('stellar-testnet', 300, { GUARDIAN_REMOVAL_DELAY_SECS: '900', ...SHORT })).toBe(900);
    expect(guardianRemovalDelaySecs('ethereum-sepolia', 300, { GUARDIAN_REMOVAL_DELAY_SECS: '900', ...SHORT })).toBe(900);
    for (const n of ['ethereum-mainnet', 'stellar-pubnet']) {
      expect(() => guardianRemovalDelaySecs(n, DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '2592000' })).toThrow(/only on a test network/);
      expect(() => guardianRemovalDelaySecs(n, DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '900', ...SHORT })).toThrow(/only on a test network/);
    }
  });
  test('below 14 days needs RAILS_ALLOW_SHORT_DELAYS=1, the same opt-in as a short vault delay', () => {
    expect(() => guardianRemovalDelaySecs('stellar-testnet', 300, { GUARDIAN_REMOVAL_DELAY_SECS: '900' })).toThrow(/below 14 days/);
    expect(() => guardianRemovalDelaySecs('ethereum-sepolia', DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '1209599' })).toThrow(/below 14 days/);
    for (const v of ['true', 'yes', '0', ' 1']) {
      expect(() => guardianRemovalDelaySecs('stellar-testnet', 300, { GUARDIAN_REMOVAL_DELAY_SECS: '900', RAILS_ALLOW_SHORT_DELAYS: v })).toThrow(/below 14 days/);
    }
    // 14 days or more on a test network needs no opt-in
    expect(guardianRemovalDelaySecs('ethereum-sepolia', DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '1209600' })).toBe(1209600);
    expect(guardianRemovalDelaySecs('ethereum-sepolia', DAY, { GUARDIAN_REMOVAL_DELAY_SECS: '2592000' })).toBe(2592000);
  });
  test('is never above 365 days, a typo caught before any transaction', () => {
    expect(guardianRemovalDelaySecs('stellar-testnet', DAY, { GUARDIAN_REMOVAL_DELAY_SECS: String(365 * DAY) })).toBe(365 * DAY);
    expect(() => guardianRemovalDelaySecs('stellar-testnet', DAY, { GUARDIAN_REMOVAL_DELAY_SECS: String(365 * DAY + 1) })).toThrow(/above 365 days/);
  });
  test('is never below three vault delays', () => {
    expect(() => guardianRemovalDelaySecs('stellar-testnet', 300, { GUARDIAN_REMOVAL_DELAY_SECS: '899', ...SHORT })).toThrow(/below three vault delays/);
    // the 14-day default too, for a vault delay above 4 2/3 days
    expect(() => guardianRemovalDelaySecs('ethereum-mainnet', 5 * DAY, {})).toThrow(/below three vault delays/);
  });
  test('a value that is not a whole positive number of seconds is refused', () => {
    for (const v of ['0', '-5', '900.5', 'abc', '1e400']) {
      expect(() => guardianRemovalDelaySecs('stellar-testnet', 60, { GUARDIAN_REMOVAL_DELAY_SECS: v })).toThrow(/is not a delay/);
    }
  });
});
