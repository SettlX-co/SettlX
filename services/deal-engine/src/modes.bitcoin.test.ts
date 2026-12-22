import { p2pkh, p2tr, p2wpkh, utils, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { checkAccept, normaliseWallet, walletReceives, walletValidForChain, type Party } from './modes';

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
