import { depositGross, depositNet } from '../fees';
import { BITCOIN_CREDIT_WINDOW_DAYS, type BitcoinCreditState } from './deposits';
import { btcDepositSplit } from './fees';
import { LEAST_SENDABLE_SATS, PAY_MARGIN_MS, bitcoinDeadlines, bitcoinFunding, bitcoinOnItsWay, bitcoinUncredited, fundingSeenBy, type BtcDepositFacts } from './funding-view';
import type { SeenPayment } from './deposit-progress';

const NET = 'bitcoin-testnet';
const ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const OLD = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7';
const DAY = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
/** What the deal needs, in mBTC units, and what is asked to land it. */
const NEED = 135_802n;
const ASKED = depositGross(NEED) * 100n;
const deposit = (over: Partial<BtcDepositFacts> = {}): BtcDepositFacts => ({
  id: 'd1', network: NET, address: ADDR, openedAt: T0, closed: false, net: depositNet(depositGross(NEED)), payments: [], ...over,
});
let n = 0;
const paid = (sats: bigint, state: BitcoinCreditState = 'PENDING', seen = at(1)): SeenPayment =>
  ({ txid: (++n).toString(16).padStart(64, '0'), vout: 0, sats, state, blockHeight: null, lastSeenTip: 1, firstSeenAt: seen });
const show = (deposits: BtcDepositFacts[], shortfall = NEED, now = at(2)) => bitcoinFunding({ deposits, shortfall, now });

describe('what the buyer of a BTC deal is to do now', () => {
  it('open an address, when there is none; nothing, when the deal has what it needs', () => {
    expect(show([])).toMatchObject({ step: 'open', pay: null, following: null, onItsWay: '0' });
    expect(show([deposit()], 0n)).toMatchObject({ step: 'funded', pay: null });
  });

  it('send exactly the amount asked, with the link that says it and the day it must be sent by', () => {
    expect(show([deposit()])).toEqual({
      step: 'pay', following: null, onItsWay: '0', late: [], tooSmall: [],
      pay: {
        depositId: 'd1', address: ADDR, sats: ASKED.toString(), amount: '0.136074', paymentRequest: `bitcoin:${ADDR}?amount=0.136074`, rest: false,
        payBy: at(BITCOIN_CREDIT_WINDOW_DAYS - 1).toISOString(), creditUntil: at(BITCOIN_CREDIT_WINDOW_DAYS).toISOString(),
      },
    });
    expect(PAY_MARGIN_MS).toBe(DAY);
  });

  it('nothing more, from the moment the payment is seen until it is credited', () => {
    for (const state of ['PENDING', 'HELD', 'MINTING'] as const) {
      expect(show([deposit({ payments: [paid(ASKED, state)] })])).toMatchObject({ step: 'wait', pay: null, following: 'd1', onItsWay: '0.136074' });
    }
  });

  it('only the rest, once a part is seen, and nothing once the rest is seen too', () => {
    const part = paid(10_000_000n);
    const v = show([deposit({ payments: [part] })]);
    expect(v).toMatchObject({ step: 'pay', following: 'd1', onItsWay: '0.1', pay: { rest: true, address: ADDR } });
    // The two together land what the deal needs, and one unit less would not.
    const net = (s: bigint) => btcDepositSplit(s).net;
    const rest = BigInt(v.pay!.sats);
    expect(net(10_000_000n) + net(rest)).toBeGreaterThanOrEqual(NEED);
    expect(net(10_000_000n) + net(rest - 100n)).toBeLessThan(NEED);
    expect(v.pay!.paymentRequest).toBe(`bitcoin:${ADDR}?amount=${v.pay!.amount}`);
    expect(show([deposit({ payments: [part, paid(rest)] })])).toMatchObject({ step: 'wait', pay: null });
    // The part credited: the shortfall is lower, the rest asked the same.
    expect(show([deposit({ payments: [{ ...part, state: 'CREDITED' }] })], NEED - net(10_000_000n)).pay!.sats).toBe(rest.toString());
  });

  it('never less than a wallet can send', () => {
    const v = show([deposit({ payments: [paid(ASKED - 200n)] })]);
    expect(v.pay).toMatchObject({ sats: LEAST_SENDABLE_SATS.toString(), amount: '0.00001', rest: true });
  });

  it('the whole amount again when what came was too small to count, and says so', () => {
    const dust = paid(90n, 'DUST');
    expect(show([deposit({ payments: [dust] })])).toMatchObject({
      step: 'pay', pay: { sats: ASKED.toString(), rest: false }, tooSmall: [{ txid: dust.txid, amount: '0.0000009' }],
    });
  });

  it('not to pay an address a day before its payments stop being credited, but to get a new one', () => {
    const { payBy } = bitcoinDeadlines(T0);
    expect(show([deposit()], NEED, new Date(payBy.getTime() - 1)).step).toBe('pay');
    expect(show([deposit()], NEED, payBy)).toMatchObject({ step: 'new_address', pay: null });
    expect(show([deposit({ closed: true })])).toMatchObject({ step: 'new_address' });
    // Part of it came: the rest does not go to that address either.
    expect(show([deposit({ payments: [paid(10_000_000n, 'CREDITED')] })], 35_802n, payBy)).toMatchObject({ step: 'new_address' });
    // And the new one is the one to pay.
    expect(show([deposit({ id: 'd2', openedAt: payBy }), deposit({ address: OLD })], NEED, payBy).pay).toMatchObject({ depositId: 'd2', address: ADDR });
  });

  it('nothing at the new address either, once a payment shows at the old one in time', () => {
    const now = at(29.6);
    const old = deposit({ address: OLD, payments: [paid(ASKED, 'PENDING', at(29.5))] });
    expect(show([deposit({ id: 'd2', openedAt: at(29.2) }), old], NEED, now)).toMatchObject({ step: 'wait', following: 'd1', pay: null });
    const half = deposit({ address: OLD, payments: [paid(ASKED / 200n * 100n, 'PENDING', at(29.5))] });
    const v = show([deposit({ id: 'd2', openedAt: at(29.2) }), half], NEED, now);
    expect(v).toMatchObject({ step: 'pay', following: 'd1', pay: { depositId: 'd2', rest: true } });
    expect(BigInt(v.pay!.sats)).toBeLessThan(ASKED);
  });

  it('does not count a payment that came too late as on its way, and names it', () => {
    for (const state of ['PENDING', 'EXPIRED_INTENT'] as const) {
      const p = paid(ASKED, state, at(30.5));
      const v = show([deposit({ id: 'd2', openedAt: at(29.5) }), deposit({ address: OLD, payments: [p] })], NEED, at(31));
      expect(v).toMatchObject({ step: 'pay', onItsWay: '0', pay: { depositId: 'd2', sats: ASKED.toString() } });
      expect(v.late).toEqual([{ txid: p.txid, amount: '0.136074' }]);
    }
  });

  it('asks a deposit opened for a part for its own part, then for another address', () => {
    const small = deposit({ net: 50_000n });
    expect(btcDepositSplit(BigInt(show([small]).pay!.sats)).net).toBe(50_000n);
    expect(show([{ ...small, payments: [paid(BigInt(show([small]).pay!.sats))] }])).toMatchObject({ step: 'open', following: 'd1' });
  });
});

describe('what came and will not be credited, whatever became of the deal', () => {
  it('names every late and too-small payment, on a credited deposit too, and nothing else', () => {
    const [ok, dust, late, pendingLate] = [paid(ASKED, 'CREDITED'), paid(90n, 'DUST'), paid(5_000_000n, 'EXPIRED_INTENT', at(31)), paid(6_000_000n, 'PENDING', at(31))];
    expect(bitcoinUncredited([deposit({ id: 'd2', payments: [ok, dust] }), deposit({ address: OLD, payments: [late, pendingLate] })])).toEqual({
      late: [{ txid: late.txid, amount: '0.05' }, { txid: pendingLate.txid, amount: '0.06' }], tooSmall: [{ txid: dust.txid, amount: '0.0000009' }],
    });
    expect(bitcoinUncredited([deposit({ payments: [ok, paid(1n, 'HELD'), paid(1n), paid(1n, 'REORGED_AFTER_CREDIT')] })])).toEqual({ late: [], tooSmall: [] });
  });
});

describe('what open deposits still bring, so what a new one may be opened for', () => {
  const now = at(2);
  const after = at(29.5);
  it('is all a live deposit asked, paid or not', () => {
    expect(bitcoinOnItsWay([deposit()], now)).toBe(deposit().net);
    expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n)] })], now)).toBe(deposit().net);
    expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n, 'CREDITED')] })], now)).toBe(deposit().net - btcDepositSplit(10_000_000n).net);
    expect(bitcoinOnItsWay([deposit({ payments: [paid(ASKED, 'CREDITED')] })], now)).toBe(0n);
  });
  it('is nothing for a lapsed one nothing was seen on, so the buyer may open another', () => {
    expect(bitcoinOnItsWay([deposit()], after)).toBe(0n);
    expect(bitcoinOnItsWay([deposit({ closed: true })], now)).toBe(0n);
    expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n, 'CREDITED')] })], after)).toBe(0n);
  });
  it('is only what was seen in time and is not credited yet, on a lapsed one', () => {
    const net = btcDepositSplit(10_000_000n).net;
    for (const state of ['PENDING', 'HELD', 'MINTING'] as const) {
      expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n, state, at(28))] })], after)).toBe(net);
    }
    for (const state of ['DUST', 'EXPIRED_INTENT'] as const) expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n, state)] })], after)).toBe(0n);
    expect(bitcoinOnItsWay([deposit({ payments: [paid(10_000_000n, 'PENDING', at(30.1))] })], at(30.2))).toBe(0n);
  });
  it('is more than asked when more is on its way', () => {
    expect(bitcoinOnItsWay([deposit({ payments: [paid(ASKED * 2n)] })], now)).toBe(btcDepositSplit(ASKED * 2n).net);
  });
});

describe('fundingSeenBy (B6)', () => {
  it('leaves what came too late or too small out for the seller, as /payouts does, and only for them', () => {
    const f = show([deposit({ payments: [paid(50n, 'DUST'), paid(9_000n, 'EXPIRED_INTENT', at(40))] })]);
    expect([f.late.length, f.tooSmall.length]).toEqual([1, 1]);
    expect(fundingSeenBy('SELLER', f)).toEqual({ ...f, late: [], tooSmall: [] });
    for (const who of ['BUYER', null]) expect(fundingSeenBy(who, f)).toEqual(f);
  });
});
