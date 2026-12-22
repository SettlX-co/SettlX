import { ethers } from 'ethers';
import {
  bankOrigin, currencyRemovalRefusal, CurrencyTokenMissingError, dealTokenOf, mayActForBank, offeredCurrencies, reservedCurrencyRefusal,
} from './banks';

const delubac = { id: 'b1', code: 'DELUBAC', active: true };
it('a bank books its wires under its own origin', () => {
  expect(bankOrigin('DELUBAC')).toBe(ethers.id('bank:DELUBAC'));
  expect(bankOrigin('DELUBAC')).not.toBe(bankOrigin('OTHER'));
});
it("only the bank's own operators act for it, and only while it is active", () => {
  expect(mayActForBank({ role: 'OPERATOR', institution: 'DELUBAC' }, delubac)).toBe(true);
  expect(mayActForBank({ role: 'OPERATOR', institution: 'SETTLX' }, delubac)).toBe(false);
  expect(mayActForBank({ role: 'CUSTOMER', institution: 'DELUBAC' }, delubac)).toBe(false);
  expect(mayActForBank({ role: 'OPERATOR', institution: 'DELUBAC' }, { ...delubac, active: false })).toBe(false);
});
it('a currency is offered only with a token and an active bank', () => {
  const rows = [
    { code: 'EUR', bankId: 'b1', token: '0x0000000000000000000000000000000000000E0E' },
    { code: 'CHF', bankId: 'b1', token: null },
    { code: 'GBP', bankId: 'b2', token: '0x0000000000000000000000000000000000000B0B' },
  ];
  expect(offeredCurrencies(rows, [delubac, { id: 'b2', active: false }])).toEqual(['EUR']);
});
it('a currency leaves the list only with no mirror token and no deal that is not over in it', () => {
  expect(currencyRemovalRefusal('EUR', { inUse: false, token: null })).toBeNull();
  expect(currencyRemovalRefusal('EUR', { inUse: true, token: null })).toMatch(/deal that is not over is in EUR/);
  expect(currencyRemovalRefusal('EUR', { inUse: false, token: '0x0000000000000000000000000000000000000E0E' }))
    .toMatch(/mirror token stays listed/);
});

describe('dealTokenOf', () => {
  const EUR = '0x0000000000000000000000000000000000000E0E';
  it("a crypto deal is in the deployment's USDC mirror, without asking for a currency's token", async () => {
    const lookup = jest.fn();
    await expect(dealTokenOf({ rail: 'CRYPTO', currency: 'USDC' }, lookup)).resolves.toBeNull();
    await expect(dealTokenOf({}, lookup)).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
  it("a fiat deal is in its currency's mirror token", async () => {
    const lookup = jest.fn(async (c: string) => (c === 'EUR' ? EUR : null));
    await expect(dealTokenOf({ rail: 'FIAT', currency: 'EUR' }, lookup)).resolves.toBe(EUR);
    expect(lookup).toHaveBeenCalledWith('EUR');
  });
  it('a fiat deal whose currency has no token, or that has no currency, is refused', async () => {
    const none = async () => null;
    await expect(dealTokenOf({ rail: 'FIAT', currency: 'USDC' }, none)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(dealTokenOf({ rail: 'FIAT', currency: 'USDC' }, none)).rejects.toThrow(/USDC/);
    // Out of a route it is a 409 refusal, not a 500.
    expect(new CurrencyTokenMissingError('USDC')).toMatchObject({ statusCode: 409, code: 'CURRENCY_TOKEN_MISSING' });
    const lookup = jest.fn();
    const missing = dealTokenOf({ rail: 'FIAT', currency: null }, lookup);
    await expect(missing).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    expect(lookup).not.toHaveBeenCalled();
  });
  it('a public BTC deal is in the mBTC mirror while a Bitcoin rail runs, and refused otherwise, never in the USDC one', async () => {
    const MBTC = '0x' + 'b7'.repeat(20);
    const lookup = jest.fn(async () => EUR);
    const btc = { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-testnet' };
    const runs = (n: string | null) => (n === 'bitcoin-testnet' ? MBTC : null);
    await expect(dealTokenOf(btc, lookup, runs)).resolves.toBe(MBTC);
    // Only the rail of the deal's own network answers for it.
    await expect(dealTokenOf({ ...btc, chain: 'bitcoin-regtest' }, lookup, runs)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(dealTokenOf({ ...btc, chain: null }, lookup, runs)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(dealTokenOf(btc, lookup, () => null)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(dealTokenOf(btc, lookup)).rejects.toThrow(/BTC.*Bitcoin rail/);
    // No BTC deal is secure: one that says so has no token.
    await expect(dealTokenOf({ ...btc, privacy: 'SECURE' }, lookup, () => MBTC)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(dealTokenOf({ rail: 'CRYPTO', currency: 'BTC' }, lookup, () => MBTC)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    // A USD crypto deal stays in the USDC mirror with a Bitcoin rail running.
    await expect(dealTokenOf({ privacy: 'PUBLIC', rail: 'CRYPTO', currency: null }, lookup, () => MBTC)).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
});

it("BTC is Bitcoin's and never a fiat currency: listing, moving or removing it is refused; every ISO code is not", () => {
  expect(reservedCurrencyRefusal('BTC')).toMatch(/BTC is Bitcoin's .*SECUREX_BTC_TOKEN.*not a fiat currency/);
  for (const code of ['EUR', 'USD', 'CHF', 'GBP']) expect(reservedCurrencyRefusal(code)).toBeNull();
});
