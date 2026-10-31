import { dealKeyLocked, dealKeyRegistrationRefusal } from './deal-key-registration';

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

  it("refuses replacing one's own key with another address once it is locked", () => {
    const r = dealKeyRegistrationRefusal({ caller: buyer, deal, addressTaken: false, replacesLockedKey: true });
    expect(r).toMatchObject({ status: 409 });
    expect(r?.error).toContain('can no longer be replaced');
  });

  it('still lets the same key be registered again, and a key that is not locked be replaced', () => {
    expect(dealKeyRegistrationRefusal({ caller: buyer, deal, addressTaken: false, replacesLockedKey: false })).toBeNull();
  });
});

describe('dealKeyLocked: when a party key can no longer be replaced by another address', () => {
  const draft = { privacy: 'PUBLIC', state: 'PROPOSED', escrowContractId: null };
  it('is open before acceptance on a public deal with nothing on the address', () => {
    expect(dealKeyLocked(draft, false)).toBe(false);
    expect(dealKeyLocked({ ...draft, privacy: 'SECURE', state: 'ACCEPTED' }, false)).toBe(false);
  });
  it('locks a public deal from ACCEPTED on', () => {
    for (const state of ['ACCEPTED', 'ACTIVE', 'CANCELLED', 'COMPLETED']) expect(dealKeyLocked({ ...draft, state }, false)).toBe(true);
  });
  it('locks any deal once it has an escrow', () => {
    expect(dealKeyLocked({ ...draft, privacy: 'SECURE', escrowContractId: '0xabc' }, false)).toBe(true);
  });
  it('locks any deal once its current address holds money (a credited deposit, or a permit to collect)', () => {
    expect(dealKeyLocked({ ...draft, privacy: 'SECURE', state: 'ACCEPTED' }, true)).toBe(true);
    expect(dealKeyLocked(draft, true)).toBe(true);
  });
  it("locks the buyer's key once a fiat deal has an expected wire: its arrivals are issued to the address fixed when it opened", () => {
    // Whatever else the deal says: the wire names the address until the deal is over.
    expect(dealKeyLocked(draft, false, true)).toBe(true);
    expect(dealKeyLocked({ ...draft, privacy: 'SECURE', state: 'ACCEPTED' }, false, true)).toBe(true);
    // No wire expected: as before.
    expect(dealKeyLocked(draft, false, false)).toBe(false);
    expect(dealKeyLocked(draft, false)).toBe(false);
  });
});
