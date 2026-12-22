import { p2pkh, p2tr, p2wpkh, utils, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { checkAccept, checkCreate, normaliseWallet, walletReceives, walletValidForChain, type Party } from './modes';

/** The Bitcoin branch of the stamped-wallet rules: the address of the deal's own network, stored in one form, and never SettlX's own. */
const key = (n: number) => new Uint8Array(32).fill(n);
const REGTEST = { ...TEST_NETWORK, bech32: 'bcrt' };
const on = (net: typeof NETWORK) => ({
  wpkh: p2wpkh(pubECDSA(key(11)), net).address!, tr: p2tr(utils.pubSchnorr(key(12)), undefined, net).address!, pkh: p2pkh(pubECDSA(key(13)), net).address!,
});
const MAIN = on(NETWORK), TEST = on(TEST_NETWORK), REG = on(REGTEST);
const EVM = '0x' + 'ab'.repeat(20);
const G = 'GAFRZFNJ4LFMU2OWYK7SJCWSTY6EQD3ZEBF56HCP6PNLUKSC4ITZUF3H';

describe('a wallet on a Bitcoin network', () => {
  it('is an address of that network: SegWit, Taproot or base58', () => {
    for (const a of Object.values(TEST)) expect(walletValidForChain('bitcoin-testnet', a)).toBe(true);
    for (const a of Object.values(REG)) expect(walletValidForChain('bitcoin-regtest', a)).toBe(true);
  });
  it('a testnet address on a regtest deal is refused, and the reverse; mainnet on neither', () => {
    for (const a of [TEST.wpkh, TEST.tr]) expect(walletValidForChain('bitcoin-regtest', a)).toBe(false);
    for (const a of [REG.wpkh, REG.tr]) expect(walletValidForChain('bitcoin-testnet', a)).toBe(false);
    for (const a of Object.values(MAIN)) {
      expect(walletValidForChain('bitcoin-testnet', a)).toBe(false);
      expect(walletValidForChain('bitcoin-regtest', a)).toBe(false);
    }
  });
  it('is never an EVM or a Stellar one, and a Bitcoin address is a wallet on neither of those', () => {
    for (const a of [EVM, G, '']) expect(walletValidForChain('bitcoin-testnet', a)).toBe(false);
    expect(walletValidForChain('ethereum-sepolia', TEST.wpkh)).toBe(false);
    expect(walletValidForChain('stellar-testnet', TEST.wpkh)).toBe(false);
    // Not a Bitcoin network this platform knows.
    expect(walletValidForChain('bitcoin-signet', TEST.wpkh)).toBe(false);
  });
  it('an all upper-case bech32 address is valid and stored lower case; mixed case is refused; base58 is stored as given', () => {
    expect(walletValidForChain('bitcoin-testnet', TEST.wpkh.toUpperCase())).toBe(true);
    expect(normaliseWallet('bitcoin-testnet', TEST.wpkh.toUpperCase())).toBe(TEST.wpkh);
    expect(normaliseWallet('bitcoin-testnet', TEST.tr.toUpperCase())).toBe(TEST.tr);
    expect(walletValidForChain('bitcoin-testnet', TEST.wpkh.slice(0, -1) + TEST.wpkh.slice(-1).toUpperCase() + 'Q')).toBe(false);
    expect(normaliseWallet('bitcoin-testnet', TEST.pkh)).toBe(TEST.pkh);
  });
  it('the seller of a Bitcoin deal is paid to an address of the deal\'s network only', () => {
    const pub: Party = { mode: 'PUBLIC', rails: 'CRYPTO' };
    const accept = (sellerPayoutWallet: string) => checkAccept({
      deal: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest' }, buyer: pub, seller: pub, sellerUserId: 's', sellerPayoutWallet,
    });
    expect(accept(REG.tr.toUpperCase())).toEqual({ ok: true, stamp: { sellerPayoutWallet: REG.tr } });
    for (const a of [TEST.tr, MAIN.tr, EVM, G]) {
      expect(accept(a)).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    }
  });
});

describe('creating a deal in BTC', () => {
  const pub = (rails: Party['rails'] = 'CRYPTO'): Party => ({ mode: 'PUBLIC', rails });
  const sec: Party = { mode: 'SECURE', rails: 'CRYPTO' };
  const USD_CHAINS = ['ethereum-sepolia', 'stellar-testnet'];
  const btc = {
    buyer: pub(), seller: pub(), rail: 'CRYPTO' as const, currency: 'BTC', offeredCurrencies: ['EUR'], sellerCurrencies: ['EUR'],
    chain: 'bitcoin-testnet', availableChains: ['bitcoin-testnet'], buyerRefundWallet: TEST.tr,
  };
  const refused = (code: string) => ({ ok: false, refusal: expect.objectContaining({ code }) });

  it('is a public crypto deal on a Bitcoin network, stamped with its currency', () => {
    expect(checkCreate({ ...btc, buyerRefundWallet: TEST.tr.toUpperCase() })).toEqual({
      ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-testnet', buyerRefundWallet: TEST.tr },
    });
  });
  it('is refused as a secure deal, and by bank wire', () => {
    expect(checkCreate({ ...btc, buyer: sec, seller: sec, rail: undefined })).toEqual(refused('CURRENCY_NOT_SUPPORTED'));
    expect(checkCreate({ ...btc, buyer: pub('BOTH'), seller: pub('BOTH'), rail: 'FIAT' })).toEqual(refused('CURRENCY_NOT_SUPPORTED'));
  });
  it('is refused where no Bitcoin rail runs, even when the USD chains are what is offered', () => {
    expect(checkCreate({ ...btc, availableChains: [] })).toEqual(refused('CURRENCY_NOT_SUPPORTED'));
    expect(checkCreate({ ...btc, availableChains: USD_CHAINS })).toEqual(refused('CURRENCY_NOT_SUPPORTED'));
  });
  it('is refused on a USD chain, whatever the caller offers', () => {
    for (const availableChains of [['bitcoin-testnet'], ['bitcoin-testnet', ...USD_CHAINS]]) {
      expect(checkCreate({ ...btc, availableChains, chain: 'ethereum-sepolia', buyerRefundWallet: EVM })).toEqual(refused('CURRENCY_CHAIN_MISMATCH'));
      expect(checkCreate({ ...btc, availableChains, chain: 'stellar-testnet', buyerRefundWallet: G })).toEqual(refused('CURRENCY_CHAIN_MISMATCH'));
    }
  });
  it('is refused on a Bitcoin network not run here, with no network, and with a wallet of another network, saying why', () => {
    expect(checkCreate({ ...btc, chain: 'bitcoin-regtest', buyerRefundWallet: REG.tr })).toEqual(refused('WALLET_INVALID_FOR_CHAIN'));
    expect(checkCreate({ ...btc, chain: undefined })).toEqual(refused('WALLET_INVALID_FOR_CHAIN'));
    const r = checkCreate({ ...btc, buyerRefundWallet: REG.tr });
    expect(r).toEqual({ ok: false, refusal: { code: 'WALLET_INVALID_FOR_CHAIN', message: expect.stringContaining('not a Bitcoin Testnet3 address') } });
  });
  it('a USD deal is refused on a Bitcoin network, whatever the caller offers', () => {
    for (const availableChains of [USD_CHAINS, [...USD_CHAINS, 'bitcoin-testnet']]) {
      expect(checkCreate({ ...btc, currency: undefined, availableChains })).toEqual(refused('CURRENCY_CHAIN_MISMATCH'));
      expect(checkCreate({ ...btc, currency: 'USD', availableChains })).toEqual(refused('CURRENCY_CHAIN_MISMATCH'));
    }
  });
  it('a USD crypto deal is stamped with no currency, as before', () => {
    const r = checkCreate({ ...btc, currency: undefined, availableChains: USD_CHAINS, chain: 'stellar-testnet', buyerRefundWallet: G });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'stellar-testnet', buyerRefundWallet: G } });
  });
});

describe('walletReceives on a Bitcoin network', () => {
  const horizon = jest.fn(async () => true);
  it('asks the rail why it cannot pay the address, never Horizon', async () => {
    expect(await walletReceives('bitcoin-testnet', TEST.wpkh, horizon, async () => null)).toBeNull();
    const own = await walletReceives('bitcoin-testnet', TEST.wpkh, horizon, async (a) => `${a === TEST.wpkh ? 'that is the treasury' : ''}`);
    expect(own).toEqual({ code: 'WALLET_CANNOT_RECEIVE', message: expect.stringContaining('that is the treasury') });
    expect(horizon).not.toHaveBeenCalled();
  });
  it('without the rail to ask, it does not say the wallet can receive', async () => {
    await expect(walletReceives('bitcoin-testnet', TEST.wpkh, horizon)).rejects.toThrow(/Bitcoin/);
  });
});
