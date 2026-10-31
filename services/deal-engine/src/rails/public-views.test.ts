import {
  HELD_WALLET_ERROR, buyerStillFunding, dealDepositProgressRefusal, heldReasonOf, isWaitingForWallet, splitStuckAndHeld,
} from './public-views';

describe('the deal deposit progress is the buyer\'s', () => {
  it('refuses the seller and anyone else with 403, not the buyer', () => {
    expect(dealDepositProgressRefusal('SELLER')).toMatchObject({ status: 403 });
    expect(dealDepositProgressRefusal(null)).toMatchObject({ status: 403 });
    expect(dealDepositProgressRefusal('BUYER')).toBeNull();
  });
});

describe('the map separates held public payouts from stuck ones', () => {
  const rows = [{ id: 'a', status: 'STUCK' }, { id: 'b', status: 'HELD' }, { id: 'c', status: 'HELD' }, { id: 'd', status: 'STUCK' }];
  it('counts only STUCK as stuck, so a routine held payout does not turn the map red', () => {
    const { stuck, held } = splitStuckAndHeld(rows);
    expect(stuck.map((r) => r.id)).toEqual(['a', 'd']);
    expect(held.map((r) => r.id)).toEqual(['b', 'c']);
    expect(splitStuckAndHeld(rows.filter((r) => r.status === 'HELD')).stuck.length === 0).toBe(true);
  });
});

describe('why a payout is held', () => {
  it('says WALLET only for the wallet message the payer writes, PAYMENT for anything else, null when not held', () => {
    expect(heldReasonOf({ status: 'HELD', error: HELD_WALLET_ERROR })).toBe('WALLET');
    expect(heldReasonOf({ status: 'HELD', error: 'payout held after 3 attempt(s), retried every few minutes: boom' })).toBe('PAYMENT');
    expect(heldReasonOf({ status: 'HELD', error: null })).toBe('PAYMENT');
    expect(heldReasonOf({ status: 'BURNED', error: HELD_WALLET_ERROR })).toBeNull();
  });
});

describe('released money waiting for a wallet that cannot receive', () => {
  const base = { party: 'SELLER' as const, wallet: 'GABC', holds: true, receives: false as boolean | null, buyerStillFunding: false };
  it('is the seller\'s when the wallet is known not to receive', () => {
    expect(isWaitingForWallet(base)).toBe(true);
  });
  it('is nobody\'s when the wallet can receive, or cannot be told (Horizon down)', () => {
    expect(isWaitingForWallet({ ...base, receives: true })).toBe(false);
    expect(isWaitingForWallet({ ...base, receives: null })).toBe(false);
  });
  it('needs money on the address and a stamped wallet', () => {
    expect(isWaitingForWallet({ ...base, holds: false })).toBe(false);
    expect(isWaitingForWallet({ ...base, wallet: null })).toBe(false);
  });
  it('is not the buyer\'s while the deal is still being funded: that is the deposit', () => {
    expect(isWaitingForWallet({ ...base, party: 'BUYER', buyerStillFunding: true })).toBe(false);
    expect(isWaitingForWallet({ ...base, party: 'BUYER', buyerStillFunding: false })).toBe(true);
  });
  it('knows when the buyer is still funding', () => {
    expect(buyerStillFunding(null, 'ACCEPTED')).toBe(true);
    expect(buyerStillFunding('Created', 'ACCEPTED')).toBe(true);
    expect(buyerStillFunding('Active', 'ACTIVE')).toBe(false);
    expect(buyerStillFunding('Created', 'CANCELLED')).toBe(false);
  });
});
