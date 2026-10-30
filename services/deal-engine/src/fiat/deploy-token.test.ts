import { tokenArgs } from './deploy-token';
it('names the mirror after its currency, with the USDC mirror decimals', () => {
  expect(tokenArgs(['EUR'], 6)).toEqual({ code: 'EUR', name: 'Mirror EUR', symbol: 'mEUR', decimals: 6 });
  expect(tokenArgs([' eur '], 6).code).toBe('EUR');
});
it('refuses anything that is not an ISO 4217 code', () => {
  expect(() => tokenArgs([], 6)).toThrow(/usage/);
  expect(() => tokenArgs(['EURO'], 6)).toThrow(/ISO 4217/);
});
