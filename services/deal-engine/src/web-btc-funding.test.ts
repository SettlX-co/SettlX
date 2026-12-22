import { bitcoinDeadlines, bitcoinFunding, type BtcDepositFacts } from './rails/bitcoin/funding-view';
import type { SeenPayment } from './rails/bitcoin/deposit-progress';
import { btcDepositSats, btcDepositSplit } from './rails/bitcoin/fees';
import { loadWeb } from './web-module.fixture';

type Funding = ReturnType<typeof bitcoinFunding>;
type Marks = Record<string, number>;
const web = loadWeb<{
  btcScreen: (f: Funding, marks: Marks, now: number) => { show: 'none' | 'open' | 'new_address' | 'pay' | 'marked' | 'wait'; pay: Funding['pay']; follow: string | null; sentAt?: number };
  markSent: (marks: Marks, pay: NonNullable<Funding['pay']>, now: number) => Marks;
  unmark: (marks: Marks, pay: NonNullable<Funding['pay']>) => Marks;
  uncountedTotal: (u: { late: Array<{ amount: string }>; tooSmall: Array<{ amount: string }> } | null | undefined) => string | null;
  safeLink: (pay: NonNullable<Funding['pay']>) => string | null;
}>('btc-funding.ts');

const T0 = Date.parse('2026-12-01T00:00:00Z');
const HOUR = 3_600_000;
const NEED = 135_802n;
const dep = (payments: SeenPayment[] = [], over: Partial<BtcDepositFacts> = {}): BtcDepositFacts => ({
  id: 'd1', network: 'bitcoin-testnet', address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', openedAt: new Date(T0), closed: false, net: NEED, payments, ...over,
});
const paid = (sats: bigint, state: SeenPayment['state'] = 'PENDING', txid = 'a'): SeenPayment =>
  ({ txid: txid.repeat(64), vout: 0, sats, state, blockHeight: null, lastSeenTip: 1, firstSeenAt: new Date(T0 + HOUR) });
const engine = (deposits: BtcDepositFacts[], now: number, shortfall = NEED) => bitcoinFunding({ deposits, shortfall, now: new Date(now) });

// The buyer's screen, at any moment: exactly what to send, or nothing more to send, or a new address to get. Never two of them.
describe('what the buyer of a BTC deal is shown', () => {
  const now = T0 + 2 * HOUR;

  it('asks for the payment until the buyer says it left, then no more, on this browser and after it was closed', () => {
    const f = engine([dep()], now);
    expect(web.btcScreen(f, {}, now)).toEqual({ show: 'pay', pay: f.pay, follow: null });
    const marks = JSON.parse(JSON.stringify(web.markSent({}, f.pay!, now)));
    expect(web.btcScreen(f, marks, now + HOUR)).toEqual({ show: 'marked', pay: f.pay, follow: 'd1', sentAt: now });
    expect(web.btcScreen(f, web.unmark(marks, f.pay!), now).show).toBe('pay');
  });

  it('asks for nothing once the payment is seen, marked or not', () => {
    const f = engine([dep([paid(btcDepositSats(NEED))])], now);
    expect(web.btcScreen(f, {}, now)).toEqual({ show: 'wait', pay: null, follow: 'd1' });
    expect(web.btcScreen(f, web.markSent({}, engine([dep()], now).pay!, now), now)).toMatchObject({ show: 'wait', pay: null });
  });

  it('asks for the rest alone, takes the mark for it too, and the first mark does not hide it', () => {
    const first = engine([dep()], now).pay!;
    let marks = web.markSent({}, first, now);
    const half = engine([dep([paid(6_000_000n)])], now);
    expect(web.btcScreen(half, marks, now)).toMatchObject({ show: 'pay', follow: 'd1', pay: { rest: true } });
    expect(half.pay!.sats).not.toBe(first.sats);
    marks = web.markSent(marks, half.pay!, now + 1);
    expect(web.btcScreen(half, marks, now)).toMatchObject({ show: 'marked', sentAt: now + 1 });
    const both = engine([dep([paid(6_000_000n), paid(BigInt(half.pay!.sats), 'PENDING', 'b')])], now);
    expect(web.btcScreen(both, marks, now)).toMatchObject({ show: 'wait', pay: null });
    // Credited one after the other, it is never asked again.
    const left = NEED - btcDepositSplit(6_000_000n).net;
    expect(web.btcScreen(engine([dep([paid(6_000_000n, 'CREDITED'), paid(BigInt(half.pay!.sats), 'PENDING', 'b')])], now, left), marks, now).show).toBe('wait');
  });

  it('stops showing the address at its time limit, on a page left open too, and even to one who said it was sent', () => {
    const payBy = bitcoinDeadlines(new Date(T0)).payBy.getTime();
    const f = engine([dep()], payBy - 1);
    expect(web.btcScreen(f, {}, payBy - 1).show).toBe('pay');
    expect(web.btcScreen(f, {}, payBy)).toEqual({ show: 'new_address', pay: null, follow: null });
    expect(web.btcScreen(engine([dep()], payBy), {}, payBy)).toEqual({ show: 'new_address', pay: null, follow: null });
    // Said sent just before: followed, not asked to pay again, until the address counts nothing at all.
    const marks = web.markSent({}, f.pay!, payBy - HOUR);
    expect(web.btcScreen(f, marks, payBy)).toMatchObject({ show: 'marked', follow: 'd1' });
  });

  it('shows nothing to pay when the deal has what it needs, and the button when no address is open', () => {
    expect(web.btcScreen(engine([], now), {}, now)).toEqual({ show: 'open', pay: null, follow: null });
    expect(web.btcScreen(engine([dep()], now, 0n), {}, now)).toEqual({ show: 'none', pay: null, follow: null });
  });

  it('forgets marks older than any address', () => {
    const pay = engine([dep()], now).pay!;
    expect(Object.keys(web.markSent({ 'old:1': now - 40 * 24 * HOUR, 'recent:1': now - HOUR }, pay, now)).sort()).toEqual([`d1:${pay.sats}`, 'recent:1'].sort());
  });

  it('adds up what a cancellation does not give back, and tells nothing of it from not knowing', () => {
    const f = engine([dep([paid(90n, 'DUST'), paid(5_000_000n, 'EXPIRED_INTENT', 'b')])], now);
    expect(web.uncountedTotal(f)).toBe('0.0500009');
    expect(web.uncountedTotal(engine([dep([paid(6_000_000n, 'CREDITED')])], now))).toBe('0');
    expect(web.uncountedTotal(undefined)).toBeNull();
  });

  it('gives the payment link only when it says the address and the amount shown', () => {
    const pay = engine([dep()], now).pay!;
    expect(web.safeLink(pay)).toBe(pay.paymentRequest);
    expect(web.safeLink({ ...pay, paymentRequest: 'javascript:alert(1)' })).toBeNull();
    expect(web.safeLink({ ...pay, amount: '9' })).toBeNull();
  });
});
