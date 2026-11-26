import { normaliseWallet, walletValidForChain, type BankAccountRef, type ModeCode } from '../modes';
import {
  PAIR_LOCKED, PURCHASE_DISPUTED, PURCHASE_MANAGED, PURCHASE_NOT_ACCEPTED, SALE_WITHDRAWAL_REFUSED, type B2bRefusal,
} from './refusals';

/** How the supplier is paid, fixed when they accept (spec §2 "Supplier acceptance"). */
export type SupplierChannel = 'ACCOUNT' | 'WALLET' | 'WIRE';
type Accepted = { ok: true; channel: SupplierChannel; stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string } };
type Refused = { ok: false; refusal: { code: ModeCode; message: string } };

/**
 * The supplier's payout channel. A purchase is private whatever the supplier's mode, so no mode match and no escrow
 * signature: only where the supplier is paid. A public supplier's wallet is on the public sale's own chain
 * (`requiredChain`), or, on a secure sale, on any chain this deployment runs.
 */
export function checkPurchaseAccept(i: {
  rail: string; currency: string | null; supplier: { userId: string; mode: 'PUBLIC' | 'SECURE' };
  requiredChain: string | null; availableChains: string[];
  account?: BankAccountRef; wallet?: string; chain?: string;
}): Accepted | Refused {
  if (i.rail === 'FIAT') {
    const a = i.account;
    if (!a || a.userId !== i.supplier.userId || a.currency !== i.currency) {
      return { ok: false, refusal: { code: 'BANK_ACCOUNT_REQUIRED', message: `a bank account in ${i.currency ?? 'the deal currency'} is needed to be paid` } };
    }
    if (!a.verified) return { ok: false, refusal: { code: 'BANK_ACCOUNT_UNVERIFIED', message: 'that bank account is not verified yet' } };
    return { ok: true, channel: 'WIRE', stamp: { sellerBankAccountId: a.id } };
  }
  if (i.supplier.mode === 'SECURE') return { ok: true, channel: 'ACCOUNT', stamp: {} };
  const chain = i.requiredChain ?? i.chain ?? '';
  const wallet = (i.wallet ?? '').trim();
  if (!i.availableChains.includes(chain) || !walletValidForChain(chain, wallet)) {
    return { ok: false, refusal: { code: 'WALLET_INVALID_FOR_CHAIN', message: `give a payout wallet on ${chain || 'one of the available chains'}` } };
  }
  return { ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: normaliseWallet(chain, wallet), chain } };
}

/** A public crypto sale pays out on its own chain only: a public supplier's wallet must be there. */
export function requiredChainOf(sale: { privacy: string; rail: string; chain: string | null }): string | null {
  return sale.privacy === 'PUBLIC' && sale.rail === 'CRYPTO' ? sale.chain : null;
}

/** The trader accepts a linked sale only once the supplier accepted the purchase (spec §2 "Activating the pair"). */
export function saleAcceptRefusal(link: { state: string } | null, purchaseState: string | null): B2bRefusal | null {
  if (!link || link.state !== 'LINKED') return null;
  return purchaseState === 'ACCEPTED' ? null : PURCHASE_NOT_ACCEPTED;
}

/**
 * The trader cancels the purchase alone only before accepting the sale: their activate signature on the sale
 * covers its fee with the back-to-back part, which a cancel would take back out.
 */
export function purchaseCancelRefusal(saleState: string): B2bRefusal | null {
  return saleState === 'DRAFT' || saleState === 'PROPOSED' ? null : PAIR_LOCKED;
}

/** A purchase deal has no escrow and follows its sale: the steps that need one, or edit its milestones, do not apply. */
export function managedRefusal(deal: { b2bRole?: string | null } | null | undefined): B2bRefusal | null {
  return deal?.b2bRole === 'PURCHASE' ? PURCHASE_MANAGED : null;
}

/** What a party does with their deal address on SecureX: register its key, deposit, give the return permit, withdraw. */
export type DealAddressStep = 'KEY' | 'DEPOSIT' | 'PERMIT' | 'WITHDRAW';

/**
 * The deal-address steps a pair refuses. A purchase holds no money and has no escrow: nothing is ever paid to its
 * addresses, so none of them is opened, funded or permitted, and its eraser reads no balance there. On a sale, the
 * trader's address holds only the trader's money (the escrow pays the supplier's share elsewhere), and is collected
 * by SettlX: never withdrawn by the trader, whatever the sale's privacy, so the trader's amounts never enter the
 * sale's history. The trader's key and return permit are what that collection needs; the end buyer's side is an
 * ordinary buyer's.
 */
export function dealAddressRefusal(
  deal: { b2bRole?: string | null } | null | undefined, party: 'BUYER' | 'SELLER' | null, step: DealAddressStep,
): B2bRefusal | null {
  if (deal?.b2bRole === 'PURCHASE') return PURCHASE_MANAGED;
  return step === 'WITHDRAW' && deal?.b2bRole === 'SALE' && party === 'SELLER' ? SALE_WITHDRAWAL_REFUSED : null;
}

/**
 * Where a buyer may dispute a milestone from. On a purchase the trader disputes what the supplier owes, e.g.
 * documents that do not comply, whether or not the supplier claimed the milestone; nothing is released on a
 * purchase but through its sale, so a released or paid one cannot be.
 */
export function disputableFrom(purchase: boolean): string[] {
  return purchase ? ['PENDING', 'CLAIMED', 'ACCEPTED'] : ['CLAIMED'];
}

/**
 * SettlX is not a signer of a sale release while the matching purchase milestone is disputed (spec §4 "Refunds and
 * disputes"). `signers`: who has approved so far, this caller included. The end buyer and the trader still release
 * together: the trader's signature says they accept.
 */
export function settlxReleaseRefusal(signers: string[], purchaseMilestoneState: string | null): B2bRefusal | null {
  return signers.includes('SETTLX') && purchaseMilestoneState === 'DISPUTED' ? PURCHASE_DISPUTED : null;
}
