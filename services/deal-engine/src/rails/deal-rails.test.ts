// A deal's rails and its mirror token come from its currency (runtime.ts dealRails, securex/runtime.ts dealToken),
// read from the environment as the engine reads it: one Bitcoin rail and one USD rail, no chain and no database.
import { checkCreate, type Party } from '../modes';
import { depositNetworksFor } from '../modes-guards';
import type { DealRepository } from '../deal.repository';
import { dealToken } from '../securex/runtime';
import { bitcoinReceives, bitcoinWalletRefusal, btcMirrorOn, runningBtcMirror } from './rail-of';
import { availableRails, dealRails, runningRails } from './runtime';

const MBTC = '0x' + 'b7'.repeat(20);
const ENV = {
  RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
  RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32), SECUREX_BTC_TOKEN: MBTC,
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};
const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_') || k.startsWith('SECUREX_')) delete process.env[k];
  Object.assign(process.env, ENV);
});
afterAll(() => { process.env = saved; });

const btc = { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest' };
const usd = { privacy: 'PUBLIC', rail: 'CRYPTO', currency: null, chain: 'ethereum-sepolia' };
// Both would answer a token for BTC if they were asked: a BTC deal never reads the fiat list.
const repo = { fiatCurrency: async () => ({ token: '0x' + 'ee'.repeat(20) }) } as unknown as DealRepository;

describe("a deal's rails, by its currency", () => {
  it('are Bitcoin for a BTC deal and the USD rails for every other', () => {
    expect(runningRails()).toEqual(['ethereum-sepolia', 'bitcoin-regtest']);
    expect(availableRails()).toEqual(['ethereum-sepolia']);
    expect(dealRails(btc)).toEqual(['bitcoin-regtest']);
    for (const d of [usd, {}, { rail: 'CRYPTO', currency: 'USDC' }, { rail: 'FIAT', currency: 'EUR' }]) expect(dealRails(d)).toEqual(['ethereum-sepolia']);
  });

  it("a deposit is offered on the deal's own chain, and on nothing when that chain is not its currency's", () => {
    expect(depositNetworksFor(btc, dealRails(btc))).toEqual(['bitcoin-regtest']);
    expect(depositNetworksFor(usd, dealRails(usd))).toEqual(['ethereum-sepolia']);
    expect(depositNetworksFor({ ...btc, chain: 'ethereum-sepolia' }, dealRails(btc))).toEqual([]);
    expect(depositNetworksFor({ ...usd, chain: 'bitcoin-regtest' }, dealRails(usd))).toEqual([]);
    // A secure deal is in USD and takes any USD rail, never Bitcoin.
    expect(depositNetworksFor({ privacy: 'SECURE' }, dealRails({ rail: 'CRYPTO', currency: null }))).toEqual(['ethereum-sepolia']);
  });

  it('are what creation is checked against: with no Bitcoin rail a BTC deal is not available', () => {
    const pub: Party = { mode: 'PUBLIC', rails: 'CRYPTO' };
    const create = () => checkCreate({
      buyer: pub, seller: pub, rail: 'CRYPTO', currency: 'BTC', offeredCurrencies: [], sellerCurrencies: [],
      chain: 'bitcoin-regtest', availableChains: dealRails({ currency: 'BTC' }), buyerRefundWallet: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
    });
    expect(create()).toMatchObject({ ok: true, stamp: { currency: 'BTC', chain: 'bitcoin-regtest' } });
    delete process.env.RAILS_BITCOIN_NETWORK;
    expect(create()).toMatchObject({ ok: false, refusal: { code: 'CURRENCY_NOT_SUPPORTED' } });
  });
});

describe("a deal's mirror token, by its currency", () => {
  it('is mBTC for a BTC deal and the USDC mirror (null) for a USD crypto one', async () => {
    expect(btcMirrorOn('bitcoin-regtest')).toBe(MBTC);
    expect(btcMirrorOn('ethereum-sepolia')).toBeNull();
    expect(btcMirrorOn(null)).toBeNull();
    expect(await dealToken(repo, btc)).toBe(MBTC);
    expect(await dealToken(repo, usd)).toBeNull();
  });

  it('is refused for a BTC deal on another Bitcoin network than the one that runs', async () => {
    await expect(dealToken(repo, { ...btc, chain: 'bitcoin-testnet' })).rejects.toMatchObject({ name: 'CurrencyTokenMissingError' });
  });

  it('is refused for a BTC deal once no Bitcoin rail runs, though the mirror is still recorded', async () => {
    delete process.env.RAILS_BITCOIN_NETWORK;
    expect(process.env.SECUREX_BTC_TOKEN).toBe(MBTC);
    expect(dealRails(btc)).toEqual([]);
    await expect(dealToken(repo, btc)).rejects.toMatchObject({ name: 'CurrencyTokenMissingError', statusCode: 409 });
    expect(await dealToken(repo, usd)).toBeNull();
  });
});

it('a Bitcoin wallet is asked of the rail of its own network only: with none here it is never said to receive', async () => {
  expect(bitcoinReceives('bitcoin-regtest')).not.toBeNull();
  expect(bitcoinReceives('bitcoin-testnet')).toBeNull();
  expect(bitcoinReceives('ethereum-sepolia')).toBeNull();
  await expect(bitcoinWalletRefusal('bitcoin-testnet', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx')).rejects.toThrow('no bitcoin-testnet rail');
});

it('the overviews read mBTC in the mirror of whichever Bitcoin rail runs, and in none when none does', () => {
  expect(runningBtcMirror()).toBe(MBTC);
  delete process.env.RAILS_BITCOIN_NETWORK;
  expect(runningBtcMirror()).toBeNull();
});
