import { dealFeeFor, FEE_DEFAULTS, FEE_KEYS, relayFeeBps, validFeeBps } from './settings';
import { LENDING_BOUNDS, LENDING_DEFAULTS, validLendingSetting } from './settings';

it('bounds', () => {
  for (const ok of [0, 1, 100, 1000]) expect(validFeeBps(ok)).toBe(true);
  for (const bad of [-1, 1001, 1.5, '100', NaN, null]) expect(validFeeBps(bad)).toBe(false);
});

it('a deal takes the fee of its privacy', () => {
  expect(dealFeeFor('SECURE', FEE_DEFAULTS)).toBe(200);
  expect(dealFeeFor('PUBLIC', FEE_DEFAULTS)).toBe(100);
  expect(dealFeeFor('PUBLIC', { dealFeeSecureBps: 250, dealFeePublicBps: 75 })).toBe(75);
});

describe('relayFeeBps: the fee of a SecureX relay deal', () => {
  const customer = { role: 'CUSTOMER' };
  const settlx = { role: 'OPERATOR', institution: 'SETTLX' };
  const delubac = { role: 'OPERATOR', institution: 'DELUBAC' };
  it('is the secure setting when nothing is asked', () => {
    expect(relayFeeBps(undefined, customer, false, 200)).toBe(200);
    expect(relayFeeBps(null, settlx, true, 200)).toBe(200);
  });
  it('ignores a fee a customer (or the custodian) asks for on a real network', () => {
    expect(relayFeeBps(0, customer, false, 200)).toBe(200);
    expect(relayFeeBps(5, delubac, false, 200)).toBe(200);
  });
  it('honours the fee a SettlX operator asks for, or anyone on the devnet', () => {
    expect(relayFeeBps(50, settlx, false, 200)).toBe(50);
    expect(relayFeeBps(0, customer, true, 200)).toBe(0);
    // Still checked by the route afterwards: a bad value passes through to be refused.
    expect(relayFeeBps('x', settlx, false, 200)).toBe('x');
  });
});

describe('the back-to-back fee setting', () => {
  it('defaults to 1% and is one of the fee keys the admin panel edits', () => {
    expect(FEE_DEFAULTS.b2bFeeBps).toBe(100);
    expect(FEE_KEYS).toContain('b2bFeeBps');
  });
});

describe('lending settings', () => {
  it('defaults to 80% of the price for up to 365 days', () => {
    expect(LENDING_DEFAULTS).toEqual({ loanMaxPct: 8000, loanMaxTermDays: 365 });
  });
  it('bounds each one', () => {
    expect(LENDING_BOUNDS.loanMaxPct).toEqual({ min: 0, max: 10_000 });
    for (const ok of [0, 8000, 10_000]) expect(validLendingSetting('loanMaxPct', ok)).toBe(true);
    for (const bad of [-1, 10_001, 1.5, '8000']) expect(validLendingSetting('loanMaxPct', bad)).toBe(false);
    for (const ok of [1, 365, 3650]) expect(validLendingSetting('loanMaxTermDays', ok)).toBe(true);
    for (const bad of [0, 3651, 30.5]) expect(validLendingSetting('loanMaxTermDays', bad)).toBe(false);
  });
});
