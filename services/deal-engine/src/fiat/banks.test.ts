import { ethers } from 'ethers';
import { bankOrigin, mayActForBank, offeredCurrencies } from './banks';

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
