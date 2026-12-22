import { BTC } from '@settlx/shared';
import { canonicalDealAmount, trancheTexts } from './deal-amount';
import { bitcoinPaymentRequest, btcDepositSplit } from './rails/bitcoin/fees';
import { bitcoinWithdrawalSplit } from './rails/bitcoin/payments';
import { ethers } from 'ethers';
import { loadWeb } from './web-module.fixture';

type Btc = {
  fmtBtc: (v: string) => string;
  btcSats: (v: string) => bigint | null;
  addBtc: (vs: string[]) => string;
  isPositive: (v: string) => boolean;
  btcAmountProblem: (v: string) => 'INVALID' | 'DECIMALS' | null;
  btcTranches: (total: string, ms: Array<{ seq: number; pct: number }>) => Map<number, string>;
  btcPayoutParts: (p: { gross: string; fee: string }, bps: number) => { transferFee: string; minerFee: string } | null;
  btcToPay: (d: { address: string; amount: string; received: string; sats?: string; paymentRequest?: string }) =>
    { address: string; amount: string; sats: string; uri: string | null; rest: boolean };
};
const { fmtBtc, btcSats, addBtc, isPositive, btcAmountProblem, btcTranches, btcPayoutParts, btcToPay } = loadWeb<Btc>('btc.ts');
const { fmtAmount, fmtMoney } = loadWeb<{ fmtAmount: (v: string, c?: string | null, d?: number) => string; fmtMoney: (v: string, d?: number) => string }>('format.ts');

describe('BTC amounts on screen', () => {
  it('shows up to 8 decimals with the trailing zeros trimmed', () => {
    expect(fmtBtc('0.120000')).toBe('0.12');
    expect(fmtBtc('0.00000001')).toBe('0.00000001');
    expect(fmtBtc('1.0000000')).toBe('1');
    expect(fmtBtc('0.0')).toBe('0');
    expect(fmtBtc('100.00')).toBe('100');
    expect(fmtBtc('-0.000100')).toBe('-0.0001');
  });

  it('keeps digits a float would lose', () => {
    expect(fmtBtc('20999999.97690001')).toBe('20999999.97690001');
    expect(fmtBtc('123456789012.123456')).toBe('123456789012.123456');
  });

  it('gives back what is not an amount rather than NaN', () => {
    expect(fmtBtc('')).toBe('');
    expect(fmtBtc('n/a')).toBe('n/a');
    expect(fmtBtc('0.123456789')).toBe('0.123456789');
  });

  it('counts satoshis', () => {
    expect(btcSats('0.0001')).toBe(10_000n);
    expect(btcSats('1')).toBe(100_000_000n);
    // The fee and fund columns carry seven decimals.
    expect(btcSats('0.0001230')).toBe(12_300n);
    expect(btcSats('1e-8')).toBeNull();
  });

  it('adds amounts without a float', () => {
    expect(addBtc(['0.1', '0.2'])).toBe('0.3');
    expect(addBtc(['0.000001', '20999999.976899'])).toBe('20999999.9769');
    expect(addBtc([])).toBe('0');
  });

  it('tells money from none', () => {
    expect(isPositive('0.0')).toBe(false);
    expect(isPositive('0.000001')).toBe(true);
    expect(isPositive('-0.1')).toBe(false);
  });

  it('formats by currency, and leaves every other currency as it was', () => {
    expect(fmtAmount('0.123400', 'BTC')).toBe('0.1234');
    for (const [v, d] of [['1234.5', 2], ['0.123456', 6], ['18450.0000000', 2]] as const) {
      expect(fmtAmount(v, 'USDC', d)).toBe(fmtMoney(v, d));
      expect(fmtAmount(v, null, d)).toBe(fmtMoney(v, d));
    }
  });
});

describe('the BTC price as it is typed', () => {
  it('takes what the engine takes and refuses what it refuses', () => {
    for (const v of ['0.05', '1', '0.000001', '1.234567', '12.']) {
      const taken = /^\d+(\.\d{1,6})?$/.test(v);
      if (taken) expect(() => canonicalDealAmount(v, { currency: BTC.code })).not.toThrow();
      expect(btcAmountProblem(v) === null).toBe(taken);
    }
    expect(btcAmountProblem('0.1234567')).toBe('DECIMALS');
    expect(btcAmountProblem('0')).toBe('INVALID');
    expect(btcAmountProblem('0.000000')).toBe('INVALID');
    expect(btcAmountProblem('-1')).toBe('INVALID');
    expect(btcAmountProblem('0,05')).toBe('INVALID');
    expect(btcAmountProblem('')).toBe('INVALID');
  });
});

describe('the milestones of a BTC deal', () => {
  it('shows each as the escrow splits it', () => {
    for (const total of ['0.123457', '1.00', '0.000101', '20999999.976901']) {
      for (const pcts of [[100], [30, 70], [33, 33, 34], [1, 98, 1]]) {
        const ms = pcts.map((pct, i) => ({ seq: i + 1, pct }));
        const engine = trancheTexts(total, ms, { currency: BTC.code });
        const web = btcTranches(total, ms);
        for (const m of ms) expect(web.get(m.seq)).toBe(fmtBtc(engine.get(m.seq)!));
      }
    }
  });

  it('shows a draft that does not add up to 100% by its shares', () => {
    const ms = [{ seq: 1, pct: 50 }, { seq: 2, pct: 20 }];
    expect([...btcTranches('0.01', ms).values()]).toEqual(['0.005', '0.002']);
  });
});

describe('what a BTC payout costs', () => {
  it('tells the miner fee from the transfer fee, as the engine quoted them', () => {
    const f = (v: bigint) => ethers.formatUnits(v, BTC.mirrorDecimals);
    for (const [gross, miner] of [[123_457n, 12n], [1_000_000n, 1n], [499n, 7n]] as const) {
      const s = bitcoinWithdrawalSplit(gross, miner);
      expect(btcPayoutParts({ gross: f(s.gross), fee: f(s.fee) }, 20)).toEqual({ transferFee: fmtBtc(f(s.platformFee)), minerFee: fmtBtc(f(s.minerFee)) });
    }
  });

  it('says nothing it cannot tell', () => {
    expect(btcPayoutParts({ gross: 'x', fee: '0' }, 20)).toBeNull();
    expect(btcPayoutParts({ gross: '1', fee: '0' }, 20)).toBeNull();
  });
});

describe('what the buyer is asked to send', () => {
  const address = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
  const asked = (amount: string) => bitcoinPaymentRequest('bitcoin-regtest', address, amount);

  it("is the API's own amount and link", () => {
    const d = { address, amount: '0.110221', received: '0.0', ...asked('0.110221') };
    expect(btcToPay(d)).toEqual({ address, amount: '0.110221', sats: '11022100', uri: `bitcoin:${address}?amount=0.110221`, rest: false });
  });

  it('gives no link that does not say the address and the amount shown', () => {
    const d = { address, amount: '0.110221', received: '0.0', ...asked('0.110221') };
    expect(btcToPay({ ...d, paymentRequest: undefined }).uri).toBeNull();
    expect(btcToPay({ ...d, paymentRequest: `bitcoin:${address}?amount=0.2` }).uri).toBeNull();
    expect(btcToPay({ ...d, paymentRequest: `javascript:alert(1)` }).uri).toBeNull();
    expect(btcToPay({ ...d, address: 'bcrt1other' }).uri).toBeNull();
  });

  it('is the rest once a part has arrived, which covers what is missing', () => {
    const d = { address, amount: '0.110221', received: '0.1', ...asked('0.110221') };
    expect(btcToPay(d)).toEqual({ address, amount: '0.010221', sats: '1022100', uri: null, rest: true });
    const net = (a: string) => btcDepositSplit(btcSats(a)!).net;
    for (const received of ['0.1', '0.050001', '0.000499', '0.110219']) {
      const { amount } = btcToPay({ ...d, received });
      expect(net(received) + net(amount)).toBeGreaterThanOrEqual(net(d.amount));
    }
  });

  it('never asks for less than a Bitcoin wallet can send', () => {
    const d = { address, amount: '0.110221', received: '0.11022', ...asked('0.110221') };
    expect(btcToPay(d)).toMatchObject({ amount: '0.00001', sats: '1000' });
  });
});
