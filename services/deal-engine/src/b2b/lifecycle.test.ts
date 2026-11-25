import { checkPurchaseAccept, dealAddressRefusal, disputableFrom, managedRefusal,purchaseCancelRefusal, requiredChainOf, saleAcceptRefusal, settlxReleaseRefusal } from './lifecycle';

const ACCOUNT = { id: 'acc-1', userId: 'supplier', currency: 'EUR', verified: true };
const SECURE = { userId: 'supplier', mode: 'SECURE' as const };
const PUBLIC = { userId: 'supplier', mode: 'PUBLIC' as const };
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';

describe("the supplier's payout channel at acceptance", () => {
  it('fiat: a verified account of their own in the currency, paid by wire', () => {
    const r = checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: ACCOUNT });
    expect(r).toEqual({ ok: true, channel: 'WIRE', stamp: { sellerBankAccountId: 'acc-1' } });
    const code = (x: ReturnType<typeof checkPurchaseAccept>) => (x.ok ? null : x.refusal.code);
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [] }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, currency: 'USD' } }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, userId: 'other' } }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, verified: false } }))).toBe('BANK_ACCOUNT_UNVERIFIED');
  });

  it('fiat: never a wallet, whatever the supplier gives or their mode (a fiat sale pays only by wire)', () => {
    for (const supplier of [PUBLIC, SECURE]) {
      const r = checkPurchaseAccept({
        rail: 'FIAT', currency: 'EUR', supplier, requiredChain: null, availableChains: ['ethereum-sepolia'],
        account: ACCOUNT, wallet: EVM, chain: 'ethereum-sepolia',
      });
      expect(r).toEqual({ ok: true, channel: 'WIRE', stamp: { sellerBankAccountId: 'acc-1' } });
      const noAccount = checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier, requiredChain: null, availableChains: ['ethereum-sepolia'], wallet: EVM, chain: 'ethereum-sepolia' });
      expect(noAccount.ok ? null : noAccount.refusal.code).toBe('BANK_ACCOUNT_REQUIRED');
    }
  });

  it('crypto, secure supplier: their SecureX account, nothing more to give', () => {
    expect(checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: SECURE, requiredChain: null, availableChains: [] }))
      .toEqual({ ok: true, channel: 'ACCOUNT', stamp: {} });
  });

  it("crypto, public supplier of a public sale: a wallet on the sale's chain", () => {
    const r = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: 'ethereum-sepolia', availableChains: ['ethereum-sepolia', 'bnb-testnet'], wallet: EVM.toLowerCase(), chain: 'bnb-testnet' });
    expect(r).toEqual({ ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: EVM, chain: 'ethereum-sepolia' } });
  });

  it('crypto, public supplier of a secure sale: any available chain, and a wallet valid on it', () => {
    expect(checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], wallet: EVM, chain: 'bnb-testnet' }))
      .toEqual({ ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: EVM, chain: 'bnb-testnet' } });
    const bad = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], wallet: EVM, chain: 'polygon-amoy' });
    expect(bad.ok ? null : bad.refusal.code).toBe('WALLET_INVALID_FOR_CHAIN');
    const noWallet = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], chain: 'bnb-testnet' });
    expect(noWallet.ok ? null : noWallet.refusal.code).toBe('WALLET_INVALID_FOR_CHAIN');
  });

  it("the chain a public supplier must use: the sale's own on a public crypto sale, else theirs to pick", () => {
    expect(requiredChainOf({ privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'stellar-testnet' })).toBe('stellar-testnet');
    expect(requiredChainOf({ privacy: 'SECURE', rail: 'CRYPTO', chain: null })).toBeNull();
  });
});

describe('the pair before activation', () => {
  it('the trader accepts the sale only once the purchase is accepted', () => {
    expect(saleAcceptRefusal(null, null)).toBeNull();
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'PROPOSED')?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'DRAFT')?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'ACCEPTED')).toBeNull();
    // The locked re-check at accept: a purchase cancelled meanwhile, or gone, no longer lets the sale through.
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'CANCELLED')?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
    expect(saleAcceptRefusal({ state: 'LINKED' }, null)?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
  });

  it('the purchase is cancelled on its own only while the sale is DRAFT or PROPOSED', () => {
    expect(purchaseCancelRefusal('PROPOSED')).toBeNull();
    expect(purchaseCancelRefusal('DRAFT')).toBeNull();
    for (const s of ['ACCEPTED', 'ACTIVE', 'COMPLETED']) expect(purchaseCancelRefusal(s)?.code).toBe('B2B_PAIR_LOCKED');
  });

  it('a purchase deal refuses the steps that need an escrow or its own milestones', () => {
    expect(managedRefusal({ b2bRole: 'PURCHASE' })?.code).toBe('B2B_PURCHASE_MANAGED');
    expect(managedRefusal({ b2bRole: 'SALE' })).toBeNull();
    expect(managedRefusal({ b2bRole: null })).toBeNull();
  });
});

describe('the deal addresses of a pair', () => {
  it('a purchase holds no money: no deal key, deposit, return permit or withdrawal on it, for either party', () => {
    for (const step of ['KEY', 'DEPOSIT', 'PERMIT', 'WITHDRAW'] as const) {
      for (const party of ['BUYER', 'SELLER', null] as const) {
        expect(dealAddressRefusal({ b2bRole: 'PURCHASE' }, party, step)?.code).toBe('B2B_PURCHASE_MANAGED');
      }
    }
  });

  it("the trader never withdraws from a sale's address: it holds the supplier's money until the split collects it", () => {
    expect(dealAddressRefusal({ b2bRole: 'SALE' }, 'SELLER', 'WITHDRAW')).toEqual(expect.objectContaining({ status: 403, code: 'B2B_SALE_WITHDRAWAL_REFUSED' }));
    // Their key and their return permit are what the split needs; the end buyer is an ordinary buyer.
    for (const step of ['KEY', 'PERMIT', 'DEPOSIT'] as const) expect(dealAddressRefusal({ b2bRole: 'SALE' }, 'SELLER', step)).toBeNull();
    for (const step of ['KEY', 'PERMIT', 'DEPOSIT', 'WITHDRAW'] as const) expect(dealAddressRefusal({ b2bRole: 'SALE' }, 'BUYER', step)).toBeNull();
  });

  it('an ordinary deal is never refused here', () => {
    for (const step of ['KEY', 'DEPOSIT', 'PERMIT', 'WITHDRAW'] as const) {
      expect(dealAddressRefusal({ b2bRole: null }, 'SELLER', step)).toBeNull();
      expect(dealAddressRefusal({}, 'BUYER', step)).toBeNull();
    }
  });
});

describe('disputes on a purchase', () => {
  it('the trader disputes a purchase milestone before it is released, the supplier may never have claimed it', () => {
    expect(disputableFrom(true)).toEqual(['PENDING', 'CLAIMED', 'ACCEPTED']);
    expect(disputableFrom(false)).toEqual(['CLAIMED']);
  });
  it('SettlX does not sign a sale release while the matching purchase milestone is disputed; the parties still can', () => {
    expect(settlxReleaseRefusal(['SETTLX'], 'DISPUTED')?.code).toBe('B2B_PURCHASE_DISPUTED');
    expect(settlxReleaseRefusal(['BUYER', 'SETTLX'], 'DISPUTED')?.code).toBe('B2B_PURCHASE_DISPUTED');
    expect(settlxReleaseRefusal(['BUYER', 'SELLER'], 'DISPUTED')).toBeNull();
    expect(settlxReleaseRefusal(['SETTLX'], 'PENDING')).toBeNull();
    expect(settlxReleaseRefusal(['SETTLX'], null)).toBeNull();
  });
});
