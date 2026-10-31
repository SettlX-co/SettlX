import { ethers } from 'ethers';
import {
  checkAccept, checkCreate, railsAllowed, sharedRails, walletValidForChain, normaliseWallet, walletReceives, type Party,
} from './modes';

const pub = (rails: Party['rails']): Party => ({ mode: 'PUBLIC', rails });
const sec: Party = { mode: 'SECURE', rails: 'CRYPTO' };
const EVM = '0x' + 'ab'.repeat(20);
const G = 'GAFRZFNJ4LFMU2OWYK7SJCWSTY6EQD3ZEBF56HCP6PNLUKSC4ITZUF3H';
const acct = (over: Partial<{ id: string; userId: string; currency: string; verified: boolean }> = {}) =>
  ({ id: 'acc-1', userId: 'buyer', currency: 'EUR', verified: true, ...over });
const base = { offeredCurrencies: ['EUR', 'USD'], sellerCurrencies: ['EUR'], availableChains: ['ethereum-sepolia', 'stellar-testnet'] };

describe('rails per mode', () => {
  it('a secure user deals in crypto only', () => {
    expect(railsAllowed('SECURE', 'CRYPTO')).toBe(true);
    expect(railsAllowed('SECURE', 'FIAT')).toBe(false);
    expect(railsAllowed('SECURE', 'BOTH')).toBe(false);
    expect(railsAllowed('PUBLIC', 'BOTH')).toBe(true);
  });
  it('shared rails are the intersection', () => {
    expect(sharedRails(pub('BOTH'), pub('FIAT'))).toEqual(['FIAT']);
    expect(sharedRails(pub('CRYPTO'), pub('FIAT'))).toEqual([]);
    expect(sharedRails(pub('BOTH'), pub('BOTH'))).toEqual(['FIAT', 'CRYPTO']);
  });
});

describe('wallet format per chain', () => {
  it('checks EVM and Stellar addresses', () => {
    expect(walletValidForChain('ethereum-sepolia', EVM)).toBe(true);
    expect(walletValidForChain('ethereum-sepolia', G)).toBe(false);
    expect(walletValidForChain('stellar-testnet', G)).toBe(true);
    expect(walletValidForChain('stellar-testnet', EVM)).toBe(false);
    expect(walletValidForChain('unknown-chain', EVM)).toBe(false);
  });
  it('EVM: a mixed-case address with a wrong checksum is refused', () => {
    const good = ethers.getAddress(EVM);
    // Flip the case of one letter: still hex, no longer the checksum.
    const i = [...good].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
    const bad = good.slice(0, i) + (good[i] === good[i].toUpperCase() ? good[i].toLowerCase() : good[i].toUpperCase()) + good.slice(i + 1);
    expect(bad).not.toBe(good);
    expect(walletValidForChain('ethereum-sepolia', good)).toBe(true);
    expect(walletValidForChain('ethereum-sepolia', bad)).toBe(false);
  });
  it('EVM: the zero address is refused, in any case', () => {
    expect(walletValidForChain('ethereum-sepolia', '0x0000000000000000000000000000000000000000')).toBe(false);
    expect(walletValidForChain('ethereum-sepolia', ethers.ZeroAddress)).toBe(false);
  });
  it('EVM: only a 0x address, never an ICAP or a bare one', () => {
    expect(walletValidForChain('ethereum-sepolia', EVM.slice(2))).toBe(false);
    expect(walletValidForChain('ethereum-sepolia', ethers.getIcapAddress(EVM))).toBe(false);
  });
  it('EVM: all lower case is accepted and normalised to the checksummed form', () => {
    expect(walletValidForChain('ethereum-sepolia', EVM)).toBe(true);
    expect(normaliseWallet('ethereum-sepolia', EVM)).toBe(ethers.getAddress(EVM));
    expect(normaliseWallet('ethereum-sepolia', EVM)).not.toBe(EVM);
  });
  it('Stellar: normalising leaves the key unchanged', () => {
    expect(normaliseWallet('stellar-testnet', G)).toBe(G);
  });
});

describe('walletReceives', () => {
  const trusts = (ok: boolean) => {
    const calls: string[] = [];
    return { calls, fn: async (a: string) => { calls.push(a); return ok; } };
  };
  it('a Stellar wallet without the account or the USDC trustline cannot receive', async () => {
    const t = trusts(false);
    expect(await walletReceives('stellar-testnet', G, t.fn)).toEqual(expect.objectContaining({ code: 'WALLET_CANNOT_RECEIVE' }));
    expect(t.calls).toEqual([G]);
  });
  it('a Stellar wallet that trusts USDC can', async () => {
    expect(await walletReceives('stellar-testnet', G, trusts(true).fn)).toBeNull();
  });
  it('an EVM wallet needs no trustline: Horizon is never asked', async () => {
    const t = trusts(false);
    expect(await walletReceives('ethereum-sepolia', EVM, t.fn)).toBeNull();
    expect(t.calls).toEqual([]);
  });
});

describe('checkCreate', () => {
  it('refuses parties in different modes', () => {
    const r = checkCreate({ ...base, buyer: pub('CRYPTO'), seller: sec, rail: 'CRYPTO' });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'MODE_MISMATCH' }) });
  });
  it('a secure deal is crypto, with no chain fixed', () => {
    const r = checkCreate({ ...base, buyer: sec, seller: sec });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'SECURE', rail: 'CRYPTO' } });
  });
  it('refuses fiat on a secure deal', () => {
    const r = checkCreate({ ...base, buyer: sec, seller: sec, rail: 'FIAT' });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_ALLOWED_SECURE' }) });
  });
  it('refuses a rail the parties do not share', () => {
    const r = checkCreate({ ...base, buyer: pub('CRYPTO'), seller: pub('FIAT') });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_SHARED' }) });
  });
  it('picks the one shared rail when none is given', () => {
    const r = checkCreate({ ...base, buyer: pub('BOTH'), seller: pub('CRYPTO'), chain: 'stellar-testnet', buyerRefundWallet: G });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'stellar-testnet', buyerRefundWallet: G } });
  });
  it('asks for a rail when two are shared and none is given', () => {
    const r = checkCreate({ ...base, buyer: pub('BOTH'), seller: pub('BOTH') });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_SHARED' }) });
  });
  it('fiat: the currency must be offered by the bank and held by the seller', () => {
    const fiat = { ...base, buyer: pub('FIAT'), seller: pub('FIAT'), rail: 'FIAT' as const, buyerRefundAccount: acct() };
    expect(checkCreate({ ...fiat, currency: 'GBP' })).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'CURRENCY_NOT_OFFERED' }) });
    expect(checkCreate({ ...fiat, currency: 'USD' })).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'CURRENCY_NOT_OFFERED' }) });
    expect(checkCreate({ ...fiat, currency: 'EUR' })).toEqual({
      ok: true, stamp: { privacy: 'PUBLIC', rail: 'FIAT', currency: 'EUR', buyerBankAccountId: 'acc-1' },
    });
  });
  it('fiat: the buyer needs a verified refund account in that currency', () => {
    const fiat = { ...base, buyer: pub('FIAT'), seller: pub('FIAT'), rail: 'FIAT' as const, currency: 'EUR' };
    expect(checkCreate(fiat)).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkCreate({ ...fiat, buyerRefundAccount: acct({ currency: 'USD' }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkCreate({ ...fiat, buyerRefundAccount: acct({ verified: false }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_UNVERIFIED' }) });
  });
  it('public crypto: an available chain and a refund wallet valid on it', () => {
    const c = { ...base, buyer: pub('CRYPTO'), seller: pub('CRYPTO'), rail: 'CRYPTO' as const };
    expect(checkCreate({ ...c, chain: 'bnb-mainnet', buyerRefundWallet: EVM }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    expect(checkCreate({ ...c, chain: 'ethereum-sepolia', buyerRefundWallet: G }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    // Stored checksummed, whatever case it came in.
    expect(checkCreate({ ...c, chain: 'ethereum-sepolia', buyerRefundWallet: EVM }))
      .toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia', buyerRefundWallet: ethers.getAddress(EVM) } });
    expect(checkCreate({ ...c, chain: 'ethereum-sepolia', buyerRefundWallet: ethers.ZeroAddress }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
  });
});

describe('checkAccept', () => {
  const fiatDeal = { privacy: 'PUBLIC' as const, rail: 'FIAT' as const, currency: 'EUR', chain: null };
  const cryptoDeal = { privacy: 'PUBLIC' as const, rail: 'CRYPTO' as const, currency: null, chain: 'stellar-testnet' };
  it('refuses when a party is no longer in the deal mode', () => {
    const r = checkAccept({ deal: cryptoDeal, buyer: pub('CRYPTO'), seller: sec, sellerUserId: 's', sellerPayoutWallet: G });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'MODE_MISMATCH' }) });
  });
  it('fiat: a verified seller account in the deal currency', () => {
    const a = { deal: fiatDeal, buyer: pub('FIAT'), seller: pub('FIAT'), sellerUserId: 's' };
    expect(checkAccept(a)).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 'other' }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 's', verified: false }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_UNVERIFIED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 's' }) }))
      .toEqual({ ok: true, stamp: { sellerBankAccountId: 'acc-1' } });
  });
  it('public crypto: a payout wallet valid on the deal chain', () => {
    const a = { deal: cryptoDeal, buyer: pub('CRYPTO'), seller: pub('CRYPTO'), sellerUserId: 's' };
    expect(checkAccept({ ...a, sellerPayoutWallet: EVM }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    expect(checkAccept({ ...a, sellerPayoutWallet: G })).toEqual({ ok: true, stamp: { sellerPayoutWallet: G } });
  });
  it('public crypto on Ethereum: the payout wallet is stored checksummed', () => {
    const a = { deal: { ...cryptoDeal, chain: 'ethereum-sepolia' }, buyer: pub('CRYPTO'), seller: pub('CRYPTO'), sellerUserId: 's' };
    expect(checkAccept({ ...a, sellerPayoutWallet: EVM })).toEqual({ ok: true, stamp: { sellerPayoutWallet: ethers.getAddress(EVM) } });
    expect(checkAccept({ ...a, sellerPayoutWallet: ethers.ZeroAddress }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
  });
  it('fiat without a currency on the deal never says "a bank account in null"', () => {
    const r = checkAccept({ deal: { ...fiatDeal, currency: null }, buyer: pub('FIAT'), seller: pub('FIAT'), sellerUserId: 's' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.message).not.toMatch(/null|undefined/);
  });
  it('secure: nothing extra', () => {
    expect(checkAccept({ deal: { privacy: 'SECURE', rail: 'CRYPTO' }, buyer: sec, seller: sec, sellerUserId: 's' }))
      .toEqual({ ok: true, stamp: {} });
  });
});
