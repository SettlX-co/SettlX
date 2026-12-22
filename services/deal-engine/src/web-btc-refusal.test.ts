import { BTC } from '@settlx/shared';
import { ethers } from 'ethers';
import { btcProductRefusal, depositClosedRefusal } from './modes-guards';
import { bitcoinMinimumPayout, payoutTooSmall, refundsTooSmall } from './rails/bitcoin/minimum';
import { LOCALES, loadWeb, translator } from './web-module.fixture';

type T = (key: string, opts?: Record<string, unknown>) => string;
const { modeRefusal } = loadWeb<{
  modeRefusal: (e: unknown, t: T, step: 'create' | 'accept', chain?: string | null) => { code: string; field: string; text: string } | null;
}>('mode-refusal.ts');

const CHAIN = 'bitcoin-testnet';
const WALLET = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const min = bitcoinMinimumPayout(CHAIN, WALLET, 12n);
const b = (v: bigint) => ethers.formatUnits(v, BTC.mirrorDecimals);
/** As the route sends a refusal: the sentence, the code and the figures side by side. */
const asError = (r: any) => {
  const { figures, status, ...body } = r ?? {};
  return { status, body: { ...body, ...(figures ?? {}) } };
};
const en = translator('en');

describe('an amount too small for Bitcoin, in the reader\'s language', () => {
  // The engine's own refusals, their figures beside the sentence.
  it.each(LOCALES)('keeps every figure the engine gives (%s)', async (l) => {
    const t = translator(l);
    const fund = await refundsTooSmall({ totalAmount: '0.0001', feeBps: 100 }, async () => min);
    const text = modeRefusal(asError(fund), t, 'create', CHAIN)!;
    expect(text.field).toBe('amount');
    const price = fund!.figures!.enoughPrice!;
    for (const figure of ['0.000009', b(min.gross), b(min.minerFee), price]) expect(text.text).toContain(`${figure} BTC`);
    expect(text.text).not.toContain('guaranty fund of this deal');
    for (const what of ['PRICE', 'TRANCHE', 'REFUND', 'DEPOSIT'] as const) {
      const r = modeRefusal(asError(await payoutTooSmall(5n, what, async () => min)), t, 'accept', CHAIN)!;
      for (const figure of ['0.000005', b(min.gross), b(min.minerFee)]) expect(r.text).toContain(`${figure} BTC`);
      expect(r.text).not.toContain('the least Bitcoin pays');
      expect(r.text).not.toMatch(/btc\.|\{\{/);
    }
  });

  it('says a different thing for each payment', async () => {
    const texts = await Promise.all((['PRICE', 'TRANCHE', 'REFUND', 'DEPOSIT'] as const).map(async (w) =>
      modeRefusal(asError(await payoutTooSmall(5n, w, async () => min)), en, 'accept', CHAIN)!.text));
    expect(new Set(texts).size).toBe(4);
  });

  it('never reads a figure out of the sentence: the fields alone, whatever it says', async () => {
    const r = asError(await payoutTooSmall(5n, 'TRANCHE', async () => min));
    r.body.error = 'the smallest payment of this deal is 9 BTC, and a payment to this wallet takes at least 8 BTC now: 7 BTC of miner fee';
    expect(modeRefusal(r, en, 'accept', CHAIN)!.text).toContain('0.000005 BTC');
    expect(modeRefusal(r, en, 'accept', CHAIN)!.text).not.toMatch(/[789] BTC/);
    const bare = modeRefusal(asError({ code: 'BTC_AMOUNT_TOO_SMALL', error: r.body.error }), en, 'accept', CHAIN)!.text;
    expect(bare).toBe(en('btc.refusal.tooSmall.OTHER', { detail: r.body.error }));
  });

  it('shows the engine\'s sentence with its figures when it is one the app does not know', () => {
    const r = modeRefusal(asError({ code: 'BTC_AMOUNT_TOO_SMALL', error: 'something new: 0.4 BTC' }), en, 'create', CHAIN)!;
    expect(r.text).toContain('something new: 0.4 BTC');
  });
});

describe('the other refusals of a BTC deal', () => {
  it('words each code without the engine\'s English', () => {
    for (const l of LOCALES) {
      const t = translator(l);
      for (const body of [
        btcProductRefusal({ rail: 'CRYPTO', currency: 'BTC' }, 'INSPECTION'), depositClosedRefusal('Settled', null),
        { code: 'CURRENCY_CHAIN_MISMATCH', error: 'server words' }, { code: 'CURRENCY_TOKEN_MISSING', error: 'server words' },
      ]) {
        const r = modeRefusal(asError(body), t, 'create', CHAIN)!;
        expect(r.text).not.toBe('');
        expect(r.text).not.toMatch(/btc\.|\{\{|server words/);
        expect(r.text).not.toBe(body!.error);
      }
    }
  });

  it('does not speak of a trustline to the owner of a Bitcoin wallet, and still does on the other chains', () => {
    const e = asError({ code: 'WALLET_CANNOT_RECEIVE', error: 'x' });
    expect(modeRefusal(e, en, 'create', CHAIN)!.text).not.toMatch(/USDC|Stellar|trustline/);
    expect(modeRefusal(e, en, 'create', CHAIN)!.field).toBe('wallet');
    expect(modeRefusal(e, en, 'create', 'stellar-testnet')!.text).toBe(en('modes.refusal.WALLET_CANNOT_RECEIVE'));
    expect(modeRefusal(e, en, 'create')!.text).toBe(en('modes.refusal.WALLET_CANNOT_RECEIVE'));
  });

  it('answers an unreachable Bitcoin in words, and leaves the other rails to their own handling', async () => {
    const e = asError(await payoutTooSmall(5n, 'PRICE', async () => { throw new Error('down'); }));
    expect(modeRefusal(e, en, 'create', CHAIN)!.text).toBe(en('btc.refusal.RAIL_UNAVAILABLE'));
    expect(modeRefusal(e, en, 'create', 'ethereum-sepolia')).toBeNull();
    expect(modeRefusal(e, en, 'create')).toBeNull();
  });

  it('says to try again only of what passes: a rail this deployment does not have (409) is left to its own sentence', () => {
    const body = { code: 'RAIL_UNAVAILABLE', error: 'no such rail here' };
    for (const status of [502, 503]) expect(modeRefusal({ status, body }, en, 'accept', CHAIN)!.text).toBe(en('btc.refusal.RAIL_UNAVAILABLE'));
    expect(modeRefusal({ status: 409, body }, en, 'accept', CHAIN)).toBeNull();
  });
});
