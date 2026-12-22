import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCreate } from './modes';
import { loadWeb } from './web-module.fixture';

type Form = { fundingCurrency: string; payoutCurrency: string; totalAmount: string };
const { btcChains, btcOffered, btcCreateFields, pickFundingCurrency } = loadWeb<{
  btcChains: (p: { chainsByCurrency?: Record<string, string[]> } | null) => string[];
  btcOffered: (i: { mode?: string; rails?: string | null; sellerRails?: string | null; chains: string[] }) => boolean;
  btcCreateFields: (chain: string, wallet: string) => Record<string, string>;
  pickFundingCurrency: (form: Form, to: string) => Form;
}>('btc-deal.ts');

const CHAIN = 'bitcoin-testnet';
const WALLET = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';

describe('offering BTC as the currency of a deal', () => {
  const ok = { mode: 'PUBLIC', rails: 'CRYPTO', chains: [CHAIN] };

  it('needs a Bitcoin rail in the engine, a public account and crypto on both sides', () => {
    expect(btcOffered(ok)).toBe(true);
    expect(btcOffered({ ...ok, rails: 'BOTH', sellerRails: 'BOTH' })).toBe(true);
    expect(btcOffered({ ...ok, chains: [] })).toBe(false);
    expect(btcOffered({ ...ok, mode: 'SECURE' })).toBe(false);
    expect(btcOffered({ ...ok, mode: undefined })).toBe(false);
    expect(btcOffered({ ...ok, rails: 'FIAT' })).toBe(false);
    expect(btcOffered({ ...ok, sellerRails: 'FIAT' })).toBe(false);
  });

  it('reads the Bitcoin networks the engine runs, none from an engine that does not say', () => {
    expect(btcChains({ chainsByCurrency: { USD: ['ethereum-sepolia'], BTC: [CHAIN] } })).toEqual([CHAIN]);
    expect(btcChains({ chainsByCurrency: { USD: ['ethereum-sepolia'], BTC: [] } })).toEqual([]);
    expect(btcChains({})).toEqual([]);
    expect(btcChains(null)).toEqual([]);
  });
});

describe('changing the currency of the form', () => {
  it('never carries a dollar figure into BTC, or the reverse', () => {
    const usd = { fundingCurrency: 'EURC', payoutCurrency: 'USDC', totalAmount: '100.00' };
    const btc = pickFundingCurrency(usd, 'BTC');
    expect(btc).toEqual({ fundingCurrency: 'BTC', payoutCurrency: 'BTC', totalAmount: '' });
    expect(pickFundingCurrency({ ...btc, totalAmount: '0.05' }, 'USDC')).toEqual({ fundingCurrency: 'USDC', payoutCurrency: 'USDC', totalAmount: '' });
  });

  it('keeps the amount between two currencies worth a dollar or a euro, and when nothing changes', () => {
    const usd = { fundingCurrency: 'EURC', payoutCurrency: 'EURC', totalAmount: '250.00' };
    expect(pickFundingCurrency(usd, 'USDC')).toEqual({ ...usd, fundingCurrency: 'USDC' });
    const btc = { fundingCurrency: 'BTC', payoutCurrency: 'BTC', totalAmount: '0.05' };
    expect(pickFundingCurrency(btc, 'BTC')).toEqual(btc);
  });
});

describe('what the form sends for a BTC deal', () => {
  const party = { mode: 'PUBLIC', rails: 'CRYPTO' } as const;

  it('is a BTC deal to the engine', () => {
    const f = btcCreateFields(CHAIN, ` ${WALLET} `);
    const r = checkCreate({
      buyer: party, seller: party, offeredCurrencies: [], sellerCurrencies: [], availableChains: [CHAIN],
      rail: f.rail as 'CRYPTO', currency: f.currency, chain: f.chain, buyerRefundWallet: f.buyerRefundWallet,
    });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: CHAIN, buyerRefundWallet: WALLET } });
  });

  it('names no funding or payout currency: the engine takes only USDC and EURC there, and stamps BTC itself', () => {
    expect(Object.keys(btcCreateFields(CHAIN, WALLET)).sort()).toEqual(['buyerRefundWallet', 'chain', 'currency', 'rail']);
    expect(readFileSync(join(__dirname, 'server.ts'), 'utf8')).toContain("fundingCurrency: { type: 'string', enum: ['USDC', 'EURC'] }");
  });
});
