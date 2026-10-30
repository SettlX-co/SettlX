import { dealFeeFor, FEE_DEFAULTS, validFeeBps } from './settings';

it('bounds', () => {
  for (const ok of [0, 1, 100, 1000]) expect(validFeeBps(ok)).toBe(true);
  for (const bad of [-1, 1001, 1.5, '100', NaN, null]) expect(validFeeBps(bad)).toBe(false);
});

it('a deal takes the fee of its privacy', () => {
  expect(dealFeeFor('SECURE', FEE_DEFAULTS)).toBe(200);
  expect(dealFeeFor('PUBLIC', FEE_DEFAULTS)).toBe(100);
  expect(dealFeeFor('PUBLIC', { dealFeeSecureBps: 250, dealFeePublicBps: 75 })).toBe(75);
});
