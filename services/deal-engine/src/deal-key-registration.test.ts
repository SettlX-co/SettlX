import { dealKeyRegistrationRefusal } from './deal-key-registration';

const deal = { buyerId: 'u-buyer', sellerId: 'u-seller' };
const buyer = { role: 'CUSTOMER', userId: 'u-buyer' };
const seller = { role: 'CUSTOMER', userId: 'u-seller' };

describe('dealKeyRegistrationRefusal', () => {
  it('lets the buyer and the seller register their key on their deal (the web and e2e flows)', () => {
    expect(dealKeyRegistrationRefusal({ caller: buyer, deal, addressTaken: false })).toBeNull();
    expect(dealKeyRegistrationRefusal({ caller: seller, deal, addressTaken: false })).toBeNull();
  });

  it('refuses anyone who is not a party of the deal', () => {
    expect(dealKeyRegistrationRefusal({ caller: { role: 'CUSTOMER', userId: 'u-other' }, deal, addressTaken: false }))
      .toMatchObject({ status: 403 });
    expect(dealKeyRegistrationRefusal({ caller: { role: 'OPERATOR', userId: 'u-buyer' }, deal, addressTaken: false }))
      .toMatchObject({ status: 403 });
  });

  it('answers not found for a deal that does not exist', () => {
    expect(dealKeyRegistrationRefusal({ caller: buyer, deal: null, addressTaken: false })).toMatchObject({ status: 404 });
  });

  it('refuses an address that is already another deal key', () => {
    expect(dealKeyRegistrationRefusal({ caller: seller, deal, addressTaken: true })).toMatchObject({ status: 409 });
  });

  it('says the address is already another key: of another deal or of the other party', () => {
    expect(dealKeyRegistrationRefusal({ caller: seller, deal, addressTaken: true })?.error)
      .toContain('already another key (another deal or the other party)');
  });

  it("refuses replacing one's own key with another address once the deal has an escrow", () => {
    const r = dealKeyRegistrationRefusal({ caller: buyer, deal, addressTaken: false, replacesKeyAfterEscrow: true });
    expect(r).toMatchObject({ status: 409 });
    expect(r?.error).toContain('cannot be replaced');
  });

  it('still lets the same key be registered again, and a key be replaced before there is an escrow', () => {
    expect(dealKeyRegistrationRefusal({ caller: buyer, deal, addressTaken: false, replacesKeyAfterEscrow: false })).toBeNull();
  });
});
