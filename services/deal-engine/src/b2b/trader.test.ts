import { partyAllows, traderChangeRefusal } from './trader';

describe('who passes a party check', () => {
  const buyer = { role: 'CUSTOMER', party: 'BUYER' };
  const seller = { role: 'CUSTOMER', party: 'SELLER' };
  it('a customer of that party, as before', () => {
    expect(partyAllows(buyer, 'BUYER', false)).toBe(true);
    expect(partyAllows(seller, 'SELLER', false)).toBe(true);
    expect(partyAllows(seller, 'BUYER', false)).toBe(false);
  });
  it('a trader on either side: buyer on a purchase, seller on a sale', () => {
    expect(partyAllows(seller, 'BUYER', true)).toBe(true);
    expect(partyAllows(buyer, 'SELLER', true)).toBe(true);
  });
  it('never an operator or a session without a role', () => {
    expect(partyAllows({ role: 'OPERATOR', party: 'BUYER' }, 'BUYER', true)).toBe(false);
    expect(partyAllows(null, 'BUYER', true)).toBe(false);
  });
});

describe('granting and revoking the trader status', () => {
  it('a grant needs approved KYC', () => {
    expect(traderChangeRefusal({ from: false, to: true, kycApproved: false, openPairs: 0 })?.code).toBe('TRADER_KYC_REQUIRED');
    expect(traderChangeRefusal({ from: false, to: true, kycApproved: true, openPairs: 0 })).toBeNull();
  });
  it('a revocation waits for every pair to be closed', () => {
    expect(traderChangeRefusal({ from: true, to: false, kycApproved: true, openPairs: 1 })?.code).toBe('TRADER_HAS_OPEN_PAIRS');
    expect(traderChangeRefusal({ from: true, to: false, kycApproved: false, openPairs: 0 })).toBeNull();
  });
  it('setting what it already is refuses nothing', () => {
    expect(traderChangeRefusal({ from: true, to: true, kycApproved: false, openPairs: 3 })).toBeNull();
  });
});
