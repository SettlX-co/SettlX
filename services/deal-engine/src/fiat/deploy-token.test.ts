import { tokenAdminKey, tokenArgs } from './deploy-token';
it('names the mirror after its currency, with the USDC mirror decimals', () => {
  expect(tokenArgs(['EUR'], 6)).toEqual({ code: 'EUR', name: 'Mirror EUR', symbol: 'mEUR', decimals: 6 });
  expect(tokenArgs([' eur '], 6).code).toBe('EUR');
});
it('refuses anything that is not an ISO 4217 code', () => {
  expect(() => tokenArgs([], 6)).toThrow(/usage/);
  expect(() => tokenArgs(['EURO'], 6)).toThrow(/ISO 4217/);
});
it("refuses BTC, whatever its case: it is Bitcoin's, and its mirror is deployed by btc:token", () => {
  for (const code of ['BTC', ' btc ']) expect(() => tokenArgs([code], 6)).toThrow(/BTC is Bitcoin's.*npm run btc:token/);
});
it('the registrar key stands in as token admin only on the devnet', () => {
  expect(tokenAdminKey({ SECUREX_CHAIN_ID: '90210', SECUREX_REGISTRAR_KEY: 'relay' })).toEqual({ key: 'relay', devnetFallback: true });
  expect(tokenAdminKey({ SECUREX_CHAIN_ID: '90210', SECUREX_TOKEN_ADMIN_KEY: 'cold', SECUREX_REGISTRAR_KEY: 'relay' }))
    .toEqual({ key: 'cold', devnetFallback: false });
  expect(tokenAdminKey({ SECUREX_CHAIN_ID: '777', SECUREX_TOKEN_ADMIN_KEY: 'cold', SECUREX_REGISTRAR_KEY: 'relay' }))
    .toEqual({ key: 'cold', devnetFallback: false });
  expect(() => tokenAdminKey({ SECUREX_CHAIN_ID: '777', SECUREX_REGISTRAR_KEY: 'relay' })).toThrow(/SECUREX_TOKEN_ADMIN_KEY/);
  expect(() => tokenAdminKey({ SECUREX_CHAIN_ID: '90210' })).toThrow(/SECUREX_TOKEN_ADMIN_KEY/);
});
