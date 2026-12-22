import { BITCOIN_CREDIT_STATES, BITCOIN_CREDIT_WINDOW_DAYS } from './deposits';
import { bitcoinDepositProgress, depositProgressVisibleTo, type SeenPayment } from './deposit-progress';

const T0 = new Date('2026-12-01T10:00:00Z');
const later = (days: number) => new Date(T0.getTime() + days * 86_400_000);
const pay = (over: Partial<SeenPayment> = {}): SeenPayment => ({
  txid: 'aa'.repeat(32), vout: 0, sats: 13_607_400n, state: 'PENDING', blockHeight: null, lastSeenTip: 100, firstSeenAt: later(0.1), ...over,
});
const view = (payments: SeenPayment[], over: Partial<Parameters<typeof bitcoinDepositProgress>[0]> = {}) =>
  bitcoinDepositProgress({ payments, tip: 100, need: 3, openedAt: T0, closed: false, now: later(0.2), ...over });

describe("a Bitcoin deposit's progress, from what the deposit pass recorded", () => {
  it('waits while nothing was seen', () => {
    expect(view([])).toEqual({ seen: false, state: 'waiting', seenSats: '0', countedSats: '0', need: 3, payments: [], at: null });
  });

  it('is seen in the mempool with no confirmation, then counts them from the last tip a pass read', () => {
    const seen = view([pay()]);
    expect(seen).toMatchObject({ seen: true, state: 'seen', seenSats: '13607400', countedSats: '13607400' });
    expect(seen.payments).toEqual([{
      txid: 'aa'.repeat(32), vout: 0, sats: '13607400', state: 'seen', confirmations: 0, blockHeight: null, seenAt: later(0.1).toISOString(),
    }]);
    expect(view([pay({ blockHeight: 100 })])).toMatchObject({ state: 'confirming', payments: [{ confirmations: 1 }] });
    expect(view([pay({ blockHeight: 99 })])).toMatchObject({ payments: [{ confirmations: 2 }] });
    // The pass writes its tip last: a row it has just seen is not behind it.
    expect(view([pay({ blockHeight: 101, lastSeenTip: 102 })], { tip: 100 })).toMatchObject({ payments: [{ confirmations: 2 }] });
    expect(view([pay({ blockHeight: 100 })], { tip: null })).toMatchObject({ payments: [{ confirmations: 1 }] });
  });

  it('has a word for every state the pass writes', () => {
    const words = Object.fromEntries(BITCOIN_CREDIT_STATES.map((state) => [state, view([pay({ state, blockHeight: 90 })]).state]));
    expect(words).toEqual({
      PENDING: 'confirming', HELD: 'held', DUST: 'too_small', EXPIRED_INTENT: 'expired', MINTING: 'minting', CREDITED: 'credited',
      REORGED_AFTER_CREDIT: 'reorganised',
    });
  });

  it('shows no confirmation of a payment that left the chain after it was credited', () => {
    expect(view([pay({ state: 'REORGED_AFTER_CREDIT', blockHeight: 90 })]).payments[0].confirmations).toBe(0);
  });

  it('counts only what is or will be credited: not a payment too small, nor one that came too late', () => {
    const v = view([pay({ state: 'CREDITED', blockHeight: 50, sats: 5_000_000n }), pay({ vout: 1, state: 'DUST', sats: 90n, blockHeight: 60 })]);
    expect(v).toMatchObject({ seenSats: '5000090', countedSats: '5000000', state: 'credited' });
    expect(view([pay({ state: 'EXPIRED_INTENT', blockHeight: 60 })])).toMatchObject({ countedSats: '0', state: 'expired', seen: true });
  });

  it('with several payments, is at the one still on its way, and says which', () => {
    const v = view([pay({ state: 'CREDITED', blockHeight: 50 }), pay({ txid: 'bb'.repeat(32), blockHeight: 99 }), pay({ txid: 'cc'.repeat(32), blockHeight: null })]);
    expect(v.state).toBe('seen');
    expect(v.at).toBe(2);
    expect(view([pay({ state: 'CREDITED' }), pay({ vout: 1, state: 'HELD' })])).toMatchObject({ state: 'held', at: 1 });
  });

  it('expires an address nobody paid once the pass would no longer credit it, or its intent was closed', () => {
    expect(view([], { now: later(BITCOIN_CREDIT_WINDOW_DAYS - 0.01) }).state).toBe('waiting');
    expect(view([], { now: later(BITCOIN_CREDIT_WINDOW_DAYS + 0.01) })).toMatchObject({ state: 'expired', seen: false });
    expect(view([], { closed: true }).state).toBe('expired');
    // A payment seen in time is credited however late it is buried.
    expect(view([pay({ blockHeight: 100 })], { now: later(40) }).state).toBe('confirming');
  });

  it('says at once that a payment came too late, while it still confirms', () => {
    expect(view([pay({ blockHeight: 100, firstSeenAt: later(31) })], { now: later(31) })).toMatchObject({ state: 'expired', countedSats: '0', seen: true });
    expect(view([pay()], { closed: true })).toMatchObject({ state: 'expired', countedSats: '0' });
    expect(view([pay({ state: 'HELD', firstSeenAt: later(31) })]).state).toBe('held');
  });

  it('says how many confirmations it takes only when the rail runs here', () => {
    expect(view([pay()], { need: null }).need).toBeNull();
  });
});

describe('who follows a deposit of a deal', () => {
  it('is the buyer alone, and on Bitcoin both parties and an operator, never anyone else', () => {
    expect(depositProgressVisibleTo('BUYER', false, false)).toBe(true);
    expect(depositProgressVisibleTo('SELLER', false, false)).toBe(false);
    expect(depositProgressVisibleTo(null, true, false)).toBe(false);
    expect(depositProgressVisibleTo('BUYER', false, true)).toBe(true);
    expect(depositProgressVisibleTo('SELLER', false, true)).toBe(true);
    expect(depositProgressVisibleTo(null, true, true)).toBe(true);
    expect(depositProgressVisibleTo(null, false, true)).toBe(false);
  });
});
