import {
  parseMode, parseRails, normaliseCurrency, fundingBlocked, accountRefused,
  INVITED_SELLER, secureInvitePending, parseBankAccount, UUID_RE, modeChangeBlock, acceptRefusedInState,
  contactsVisibleTo, parseSeenAt, verifyBlockedByKyc,
  publicOffSecurex, depositChainRefused, depositClosedRefusal, btcProductRefusal, depositNetworksFor, permitRequired, accountMayFund, mustWaitForDeposit, sweptToAccount, dealWithdrawalRefused,
  legacyLifecycleRefused, isBtcDeal,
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
  it('a public deal is funded on its rail: crypto (part B) and fiat (part C)', () => {
    expect(fundingBlocked({ privacy: 'PUBLIC', rail: 'FIAT' })).toBe(false);
    expect(fundingBlocked({ privacy: 'PUBLIC', rail: 'CRYPTO' })).toBe(false);
    expect(fundingBlocked({ privacy: 'SECURE', rail: 'CRYPTO' })).toBe(false);
    // A row from before the stamp existed reads as secure (the migration's default).
    expect(fundingBlocked({})).toBe(false);
  });
  it('a public deal with no rail stamped is blocked: it is not known to be crypto or fiat', () => {
    expect(fundingBlocked({ privacy: 'PUBLIC' })).toBe(true);
    expect(fundingBlocked({ privacy: 'PUBLIC', rail: null })).toBe(true);
  });
});

describe('publicOffSecurex', () => {
  it('a public deal is funded through SecureX only', () => {
    expect(publicOffSecurex({ privacy: 'PUBLIC' }, 'stellar')).toBe(true);
    expect(publicOffSecurex({ privacy: 'PUBLIC' }, 'securex')).toBe(false);
    expect(publicOffSecurex({ privacy: 'SECURE' }, 'stellar')).toBe(false);
  });
});

describe("the chain lock on a public deal's deposits", () => {
  const pub = { privacy: 'PUBLIC', chain: 'ethereum-sepolia' };
  it('a public deal takes deposits on its own chain only', () => {
    expect(depositChainRefused(pub, 'ethereum-sepolia')).toBe(false);
    expect(depositChainRefused(pub, 'stellar-testnet')).toBe(true);
    // No chain stamped: nothing matches.
    expect(depositChainRefused({ privacy: 'PUBLIC', chain: null }, 'ethereum-sepolia')).toBe(true);
  });
  it('a secure deal takes deposits on any rail', () => {
    expect(depositChainRefused({ privacy: 'SECURE', chain: null }, 'stellar-testnet')).toBe(false);
  });
  it("the deposits view lists only the deal's chain for a public deal", () => {
    const rails = ['ethereum-sepolia', 'stellar-testnet'];
    expect(depositNetworksFor(pub, rails)).toEqual(['ethereum-sepolia']);
    expect(depositNetworksFor({ privacy: 'PUBLIC', chain: 'bnb-mainnet' }, rails)).toEqual([]);
    expect(depositNetworksFor({ privacy: 'SECURE' }, rails)).toEqual(rails);
  });
});

describe('isBtcDeal', () => {
  it("is a crypto deal stamped BTC: a USD one holds no currency, and a fiat deal's is its bank's", () => {
    expect(isBtcDeal({ rail: 'CRYPTO', currency: 'BTC' })).toBe(true);
    for (const d of [{ rail: 'CRYPTO', currency: null }, { rail: 'CRYPTO' }, {}, { rail: 'FIAT', currency: 'EUR' }, { rail: 'FIAT', currency: 'BTC' }]) {
      expect(isBtcDeal(d)).toBe(false);
    }
  });
});

describe('permitRequired', () => {
  const pubCrypto = { privacy: 'PUBLIC', rail: 'CRYPTO' };
  it('on a public crypto deal the seller needs a payout permit and the buyer a refund permit', () => {
    expect(permitRequired(pubCrypto, 'SELLER', false)).toBe('PAYOUT_PERMIT_REQUIRED');
    expect(permitRequired(pubCrypto, 'BUYER', false)).toBe('REFUND_PERMIT_REQUIRED');
  });
  it('once the hot wallet may collect from the deal address, nothing more is needed', () => {
    expect(permitRequired(pubCrypto, 'SELLER', true)).toBeNull();
    expect(permitRequired(pubCrypto, 'BUYER', true)).toBeNull();
  });
  it('a secure deal needs neither', () => {
    expect(permitRequired({ privacy: 'SECURE', rail: 'CRYPTO' }, 'SELLER', false)).toBeNull();
    expect(permitRequired({ privacy: 'SECURE', rail: 'FIAT' }, 'BUYER', false)).toBeNull();
  });
  it('a public fiat deal needs both, as a public crypto deal does', () => {
    const pubFiat = { privacy: 'PUBLIC', rail: 'FIAT' };
    expect(permitRequired(pubFiat, 'SELLER', false)).toBe('PAYOUT_PERMIT_REQUIRED');
    expect(permitRequired(pubFiat, 'BUYER', false)).toBe('REFUND_PERMIT_REQUIRED');
    expect(permitRequired(pubFiat, 'SELLER', true)).toBeNull();
    expect(permitRequired(pubFiat, 'BUYER', true)).toBeNull();
  });
  it("the trader of a back-to-back sale needs a return permit, whatever the sale's privacy: SettlX collects that address", () => {
    const secureSale = { privacy: 'SECURE', rail: 'CRYPTO', b2bRole: 'SALE' };
    expect(permitRequired(secureSale, 'SELLER', false)).toBe('B2B_RETURN_PERMIT_REQUIRED');
    expect(permitRequired(secureSale, 'SELLER', true)).toBeNull();
    // The end buyer of a secure sale is an ordinary secure buyer.
    expect(permitRequired(secureSale, 'BUYER', false)).toBeNull();
    // A public sale's trader gives the payout permit every public seller gives.
    expect(permitRequired({ privacy: 'PUBLIC', rail: 'CRYPTO', b2bRole: 'SALE' }, 'SELLER', false)).toBe('PAYOUT_PERMIT_REQUIRED');
    expect(permitRequired({ privacy: 'SECURE', rail: 'CRYPTO', b2bRole: 'PURCHASE' }, 'SELLER', false)).toBeNull();
  });
});

describe('dealWithdrawalRefused', () => {
  it("a public party cannot withdraw from a deal address: payouts go only to the stamped wallet, on the deal's chain", () => {
    expect(dealWithdrawalRefused({ privacy: 'PUBLIC' })).toBe(true);
    expect(dealWithdrawalRefused({ privacy: 'SECURE' })).toBe(false);
    expect(dealWithdrawalRefused({})).toBe(false);
  });
});

describe('funding from an account', () => {
  it("a secure deal may be topped up from the buyer's account, a public one never", () => {
    expect(accountMayFund({ privacy: 'SECURE' })).toBe(true);
    expect(accountMayFund({})).toBe(true);
    expect(accountMayFund({ privacy: 'PUBLIC' })).toBe(false);
  });
  it('a public deal waits for its deposit whenever it is short, opened or not', () => {
    expect(mustWaitForDeposit({ privacy: 'PUBLIC' }, false, 1n)).toBe(true);
    expect(mustWaitForDeposit({ privacy: 'PUBLIC' }, true, 1n)).toBe(true);
    expect(mustWaitForDeposit({ privacy: 'PUBLIC' }, false, 0n)).toBe(false);
  });
  it("only a secure deal's returns are swept into an account", () => {
    expect(sweptToAccount({ privacy: 'SECURE' })).toBe(true);
    expect(sweptToAccount({})).toBe(true);
    expect(sweptToAccount({ privacy: 'PUBLIC' })).toBe(false);
  });
  it('a secure deal waits only for a deposit it opened', () => {
    expect(mustWaitForDeposit({ privacy: 'SECURE' }, true, 1n)).toBe(true);
    expect(mustWaitForDeposit({ privacy: 'SECURE' }, false, 1n)).toBe(false);
    expect(mustWaitForDeposit({ privacy: 'SECURE' }, true, 0n)).toBe(false);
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
    // Same shape as a Postgres uuid, nothing looser: 36 hyphens is not an id.
    expect(parseBankAccount({ ...good, id: '-'.repeat(36) }).ok).toBe(false);
    expect(parseBankAccount({ ...good, id: 'abcdefab-cdef-abcd-efab-cdefabcdefab0' }).ok).toBe(false);
    expect(parseBankAccount(null).ok).toBe(false);
  });
});

describe('UUID_RE', () => {
  it('is a Postgres uuid, case-insensitive, and nothing else', () => {
    expect(UUID_RE.test('0B6F3C8E-9d7a-4a51-8f3e-2c1d0e9b8a7f')).toBe(true);
    expect(UUID_RE.test('0b6f3c8e9d7a4a518f3e2c1d0e9b8a7f')).toBe(false);
    expect(UUID_RE.test(' 0b6f3c8e-9d7a-4a51-8f3e-2c1d0e9b8a7f')).toBe(false);
  });
});

describe('acceptRefusedInState', () => {
  it('only a proposed deal can be accepted', () => {
    expect(acceptRefusedInState('PROPOSED')).toBe(false);
    for (const s of ['DRAFT', 'ACCEPTED', 'ACTIVE', 'COMPLETED', 'CANCELLED']) expect(acceptRefusedInState(s)).toBe(true);
  });
});

describe('modeChangeBlock', () => {
  const clear = { balance: '0', openSecureDeals: 0 };
  it('secure to public waits for an empty account', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, balance: '12.5' })).toMatch(/balance/);
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, balance: '0.000001' })).toMatch(/balance/);
  });
  it('and for every secure deal to be over', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openSecureDeals: 2 })).toMatch(/2 secure deals/);
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openSecureDeals: 1 })).toMatch(/1 secure deal /);
  });
  it('names both reasons when both hold', () => {
    const why = modeChangeBlock('SECURE', 'PUBLIC', { balance: '3', openSecureDeals: 1 })!;
    expect(why).toMatch(/balance/);
    expect(why).toMatch(/secure deal/);
  });
  it('lets an empty secure user with no running secure deal go public', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', clear)).toBeNull();
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, balance: '0.000000' })).toBeNull();
  });
  it('waits for an open deposit: its payment would credit a secure account a public user does not have', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openDepositIntents: 1 })).toMatch(/1 deposit can still be credited/);
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openDepositIntents: 2 })).toMatch(/2 deposits can still be credited/);
  });
  it('names the date a deposit can no longer be credited, when the block lifts', () => {
    const until = new Date('2026-11-29T14:03:27.000Z');
    const why = modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openDepositIntents: 2, depositsCreditableUntil: until })!;
    expect(why).toMatch(/2 deposits can still be credited/);
    expect(why).toMatch(/until 2026-11-29 14:03 UTC/);
  });
  it('and for every withdrawal to be paid out', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, pendingWithdrawals: 1 })).toMatch(/1 withdrawal is not paid out yet/);
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, pendingWithdrawals: 3 })).toMatch(/3 withdrawals are not paid out yet/);
  });
  it('names every reason that holds', () => {
    const why = modeChangeBlock('SECURE', 'PUBLIC', { balance: '1', openSecureDeals: 1, openDepositIntents: 1, pendingWithdrawals: 1 })!;
    for (const w of [/balance/, /secure deal/, /deposit/, /withdrawal/]) expect(why).toMatch(w);
  });
  it('lets go once nothing is open or pending', () => {
    expect(modeChangeBlock('SECURE', 'PUBLIC', { ...clear, openDepositIntents: 0, pendingWithdrawals: 0 })).toBeNull();
  });
  it('never blocks going secure, or staying put', () => {
    expect(modeChangeBlock('PUBLIC', 'SECURE', { balance: '5', openSecureDeals: 3 })).toBeNull();
    expect(modeChangeBlock('SECURE', 'SECURE', { balance: '5', openSecureDeals: 3 })).toBeNull();
    expect(modeChangeBlock('PUBLIC', 'SECURE', { ...clear, openDepositIntents: 2, pendingWithdrawals: 2 })).toBeNull();
  });
});

describe('contactsVisibleTo', () => {
  const c = (userId: string, mode: 'PUBLIC' | 'SECURE' | null, pendingSecure = false) =>
    ({ userId, name: userId, mode, rails: mode ? ('CRYPTO' as const) : null, pendingSecure });
  const book = [
    c('pub1', 'PUBLIC'), c('sec1', 'SECURE'), c('pub2', 'PUBLIC'), c('sec2', 'SECURE'),
    c('invitee', 'PUBLIC', true), c('directory-only', null),
  ];
  it('a public customer sees public contacts only, never which companies are secure', () => {
    const seen = contactsVisibleTo(book, 'PUBLIC').map((x) => x.userId);
    expect(seen).toEqual(['pub1', 'pub2', 'invitee']);
    expect(contactsVisibleTo(book, 'PUBLIC').some((x) => x.mode === 'SECURE')).toBe(false);
  });
  it('a secure customer sees secure contacts, and their own invitees waiting for SettlX', () => {
    expect(contactsVisibleTo(book, 'SECURE').map((x) => x.userId)).toEqual(['sec1', 'sec2', 'invitee']);
  });
  it('a contact with no account (no mode) is shown to no customer', () => {
    expect(contactsVisibleTo(book, 'PUBLIC').map((x) => x.userId)).not.toContain('directory-only');
    expect(contactsVisibleTo(book, 'SECURE').map((x) => x.userId)).not.toContain('directory-only');
  });
  it('a customer whose mode is unknown sees only what they invited', () => {
    expect(contactsVisibleTo(book, null).map((x) => x.userId)).toEqual(['invitee']);
  });
  it('a counterparty of their own deal in the other mode keeps its name, without its mode or rails', () => {
    const seen = contactsVisibleTo(book, 'PUBLIC', new Set(['sec2']));
    const sec2 = seen.find((x) => x.userId === 'sec2');
    expect(sec2).toEqual({ userId: 'sec2', name: 'sec2', mode: null, rails: null, pendingSecure: false });
    expect(seen.map((x) => x.userId)).not.toContain('sec1');
  });
  it('a counterparty in the same mode is shown as it is', () => {
    expect(contactsVisibleTo(book, 'SECURE', new Set(['sec1'])).find((x) => x.userId === 'sec1')?.mode).toBe('SECURE');
  });
});

describe('parseSeenAt', () => {
  it('reads the updatedAt the page was given', () => {
    expect(parseSeenAt('2026-10-30T12:00:00.123Z')?.toISOString()).toBe('2026-10-30T12:00:00.123Z');
  });
  it('refuses anything else: verification approves exactly what was seen', () => {
    for (const v of [undefined, null, '', '  ', 'yesterday', 1730289600000, {}]) expect(parseSeenAt(v)).toBeNull();
  });
});

describe('verifyBlockedByKyc', () => {
  it('allows verification against an approved KYC only', () => {
    expect(verifyBlockedByKyc('APPROVED')).toBeNull();
  });
  it('names the KYC state that blocks it', () => {
    expect(verifyBlockedByKyc('PENDING')).toMatch(/KYC is pending, not approved/);
    expect(verifyBlockedByKyc('REJECTED')).toMatch(/KYC is rejected, not approved/);
    expect(verifyBlockedByKyc(null)).toMatch(/KYC is not submitted/);
    expect(verifyBlockedByKyc(undefined)).toMatch(/approved KYC/);
  });
});

describe('legacyLifecycleRefused', () => {
  it('refuses the legacy escrow and inspection routes for every public deal, crypto included', () => {
    expect(legacyLifecycleRefused({ privacy: 'PUBLIC' })).toBe(true);
    expect(legacyLifecycleRefused({ privacy: 'SECURE' })).toBe(false);
    expect(legacyLifecycleRefused({ privacy: null })).toBe(false);
  });
});

describe('a deposit on a deal that is over', () => {
  it('is refused once the escrow is closed or the buyer address was, and not before', () => {
    for (const on of ['Settled', 'Refunded', 'Shredded']) expect(depositClosedRefusal(on, null)).toMatchObject({ status: 409, code: 'DEAL_CLOSED' });
    expect(depositClosedRefusal(null, new Date())).toMatchObject({ code: 'DEAL_CLOSED' });
    expect(depositClosedRefusal('Active', new Date())).toMatchObject({ code: 'DEAL_CLOSED' });
    for (const on of [null, 'None', 'Created', 'Funded', 'Active', 'Disputed']) expect(depositClosedRefusal(on, null)).toBeNull();
  });
});

describe('the products a deal in BTC refuses', () => {
  it('names the product, and refuses no other deal', () => {
    const btc = { rail: 'CRYPTO', currency: 'BTC' };
    expect(btcProductRefusal(btc, 'INSPECTION')).toMatchObject({ status: 409, code: 'CURRENCY_NOT_SUPPORTED', error: expect.stringMatching(/inspection.*BTC/) });
    expect(btcProductRefusal(btc, 'TOP_UP')).toMatchObject({ code: 'CURRENCY_NOT_SUPPORTED', error: expect.stringMatching(/guaranty fund.*BTC.*topped up/) });
    for (const d of [{ rail: 'CRYPTO', currency: null }, { rail: 'FIAT', currency: 'EUR' }, {}]) {
      for (const p of ['INSPECTION', 'TOP_UP'] as const) expect(btcProductRefusal(d, p)).toBeNull();
    }
  });
});
