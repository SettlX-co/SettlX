import {
  parseMode, parseRails, normaliseCurrency, fundingBlocked, accountRefused,
  INVITED_SELLER, secureInvitePending, parseBankAccount,
} from './modes-guards';
import { checkCreate } from './modes';

describe('parseMode / parseRails', () => {
  it('reads the three rails in any case and refuses the rest', () => {
    expect(parseRails('fiat')).toBe('FIAT');
    expect(parseRails(' Both ')).toBe('BOTH');
    expect(parseRails('CRYPTO')).toBe('CRYPTO');
    expect(parseRails('SEPA')).toBeNull();
    expect(parseRails(undefined)).toBeNull();
    expect(parseRails(3)).toBeNull();
  });
  it('reads the two modes and refuses the rest', () => {
    expect(parseMode('secure')).toBe('SECURE');
    expect(parseMode('PUBLIC')).toBe('PUBLIC');
    expect(parseMode('PRIVATE')).toBeNull();
    expect(parseMode(null)).toBeNull();
  });
});

describe('normaliseCurrency', () => {
  it('upper-cases and trims', () => {
    expect(normaliseCurrency(' eur ')).toBe('EUR');
  });
  it('is undefined when absent or blank', () => {
    expect(normaliseCurrency(undefined)).toBeUndefined();
    expect(normaliseCurrency('  ')).toBeUndefined();
    expect(normaliseCurrency(978)).toBeUndefined();
  });
  it('a fiat deal without a currency is refused as not offered, never as "a bank account in undefined"', () => {
    const r = checkCreate({
      buyer: { mode: 'PUBLIC', rails: 'FIAT' }, seller: { mode: 'PUBLIC', rails: 'FIAT' }, rail: 'FIAT',
      currency: normaliseCurrency(undefined), offeredCurrencies: ['EUR'], sellerCurrencies: ['EUR'],
      availableChains: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.refusal.code).toBe('CURRENCY_NOT_OFFERED');
      expect(r.refusal.message).not.toMatch(/undefined|null/);
    }
  });
  it('a lower-case currency matches the bank\'s upper-case list once normalised', () => {
    const r = checkCreate({
      buyer: { mode: 'PUBLIC', rails: 'FIAT' }, seller: { mode: 'PUBLIC', rails: 'FIAT' }, rail: 'FIAT',
      currency: normaliseCurrency('eur'), offeredCurrencies: ['EUR'], sellerCurrencies: ['EUR'],
      buyerRefundAccount: { id: 'a1', userId: 'b', currency: 'EUR', verified: true },
      availableChains: [],
    });
    expect(r.ok).toBe(true);
  });
});

describe('fundingBlocked', () => {
  it('blocks a public deal only', () => {
    expect(fundingBlocked({ privacy: 'PUBLIC' })).toBe(true);
    expect(fundingBlocked({ privacy: 'SECURE' })).toBe(false);
    // A row from before the stamp existed reads as secure (the migration's default).
    expect(fundingBlocked({})).toBe(false);
  });
});

describe('accountRefused', () => {
  it('refuses a public customer and no one else', () => {
    expect(accountRefused({ mode: 'PUBLIC' })).toBe(true);
    expect(accountRefused({ mode: 'SECURE' })).toBe(false);
    // No customer row: the route's own customer check answers, not this one.
    expect(accountRefused(null)).toBe(false);
  });
});

describe('INVITED_SELLER', () => {
  it('is what an invitation opens: public, crypto', () => {
    expect(INVITED_SELLER).toEqual({ mode: 'PUBLIC', rails: 'CRYPTO' });
  });
});

describe('secureInvitePending', () => {
  const invite = { invitedBy: 'buyer-1', forMode: 'SECURE' };
  it('holds while the invited seller is not secure yet', () => {
    expect(secureInvitePending(invite, 'buyer-1', 'PUBLIC')).toBe(true);
  });
  it('lifts once SettlX makes the seller secure', () => {
    expect(secureInvitePending(invite, 'buyer-1', 'SECURE')).toBe(false);
  });
  it('is about this buyer\'s own invitation only', () => {
    expect(secureInvitePending(invite, 'buyer-2', 'PUBLIC')).toBe(false);
  });
  it('a public invitation waits for nothing', () => {
    expect(secureInvitePending({ invitedBy: 'buyer-1', forMode: 'PUBLIC' }, 'buyer-1', 'PUBLIC')).toBe(false);
    expect(secureInvitePending({ invitedBy: 'buyer-1', forMode: null }, 'buyer-1', 'PUBLIC')).toBe(false);
    expect(secureInvitePending(null, 'buyer-1', 'PUBLIC')).toBe(false);
  });
});

describe('parseBankAccount', () => {
  const good = { holderName: ' ACME SAS ', accountNumber: 'FR7630004000011234567890143', currency: 'eur', bic: 'BNPAFRPP' };
  it('takes a complete account and normalises it', () => {
    const r = parseBankAccount(good);
    expect(r).toEqual({ ok: true, value: {
      holderName: 'ACME SAS', accountNumber: 'FR7630004000011234567890143', currency: 'EUR',
      bic: 'BNPAFRPP', bankName: undefined, label: undefined,
    } });
  });
  it('keeps the id of an account being edited', () => {
    const id = '0b6f3c8e-9d7a-4a51-8f3e-2c1d0e9b8a7f';
    const r = parseBankAccount({ ...good, id });
    expect(r.ok && r.value.id).toBe(id);
  });
  it('refuses what is missing or malformed', () => {
    expect(parseBankAccount({ ...good, holderName: '' })).toEqual({ ok: false, error: 'holderName is required' });
    expect(parseBankAccount({ ...good, accountNumber: undefined })).toEqual({ ok: false, error: 'accountNumber is required' });
    expect(parseBankAccount({ ...good, currency: 'EURO' }).ok).toBe(false);
    expect(parseBankAccount({ ...good, currency: undefined }).ok).toBe(false);
    expect(parseBankAccount({ ...good, id: 'not-an-id' }).ok).toBe(false);
    expect(parseBankAccount(null).ok).toBe(false);
  });
});
