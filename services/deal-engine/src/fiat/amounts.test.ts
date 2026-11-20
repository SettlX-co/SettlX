import { ethers } from 'ethers';
import {
  arrivalAmounts, arrivalDepositRef, baseToMoney, centUnit, centsText, fiatWireAmount, moneyToBase, parseMoney,
  wireOrderAmounts, wireRedemptionRef, wireReissueRef,
} from './amounts';
import { depositNet } from '../rails/fees';

it('asks the smallest wire, to the cent, whose issue covers what the deal needs', () => {
  expect(fiatWireAmount(1_100_000_000n, 6)).toBe('1102.21');
  expect(depositNet(1_102_210_000n)).toBeGreaterThanOrEqual(1_100_000_000n);
  expect(depositNet(1_102_200_000n)).toBeLessThan(1_100_000_000n);
  expect(fiatWireAmount(601_000_000n, 6)).toBe('602.21');
  expect(fiatWireAmount(0n, 6)).toBe('0.00');
});

it('an arrival issues its amount less 0.2%', () => {
  expect(arrivalAmounts('500.00', 6)).toEqual({ gross: 500_000_000n, issued: 499_000_000n, fee: 1_000_000n });
  expect(arrivalAmounts('602.21', 6).issued).toBe(601_005_580n);
});

it('a wire order sends whole cents, the remainder stays in its fee', () => {
  expect(wireOrderAmounts(600_000_000n, 6)).toEqual({ gross: 600_000_000n, net: 598_800_000n, fee: 1_200_000n });
  expect(wireOrderAmounts(123_456_789n, 6)).toEqual({ gross: 123_456_789n, net: 123_200_000n, fee: 256_789n });
});

it('reads bank amounts strictly', () => {
  expect(parseMoney('1234.5')).toBe('1234.50');
  expect(parseMoney(' 12 ')).toBe('12.00');
  for (const bad of ['0', '-1', '1.234', 'abc', '', null, 12]) expect(parseMoney(bad)).toBeNull();
  expect(centsText(110221n)).toBe('1102.21');
  expect(baseToMoney(598_800_000n, 6)).toBe('598.80');
  expect(() => baseToMoney(598_800_001n, 6)).toThrow(/cents/);
});

it('converts between cents and base units in the token\'s decimals', () => {
  expect(centUnit(6)).toBe(10_000n);
  expect(centUnit(2)).toBe(1n);
  expect(moneyToBase('1102.21', 6)).toBe(1_102_210_000n);
  expect(moneyToBase('0.05', 6)).toBe(50_000n);
  expect(centsText(5n)).toBe('0.05');
  expect(centsText(0n)).toBe('0.00');
});

it('names each arrival and each wire attempt by a reference of its own', () => {
  expect(arrivalDepositRef('a1')).toBe(ethers.id('settlx-fiat-arrival:a1'));
  expect(wireRedemptionRef('o1', 1)).toBe(ethers.id('settlx-wire:o1:1'));
  expect(wireReissueRef('o1', 1)).toBe(ethers.id('settlx-wire-returned:o1:1'));
  expect(wireRedemptionRef('o1', 2)).not.toBe(wireRedemptionRef('o1', 1));
});
