import { TESTNETS, vaultDelaySecs } from './delay';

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

test('the test networks are exactly Sepolia and Stellar testnet', () => {
  expect(TESTNETS).toEqual(['ethereum-sepolia', 'stellar-testnet']);
});
