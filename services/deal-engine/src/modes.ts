/**
 * Who may deal with whom, and on what.
 *
 * A user is public or secure (set by a SettlX operator) and deals in fiat,
 * crypto or both (set by themselves). A deal is stamped at creation with its
 * privacy and its one rail, and that stamp, not the users' later settings,
 * drives everything downstream. Pure: the routes in server.ts feed it what
 * they read and turn a refusal into an HTTP answer.
 * See docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md.
 */
import { StrKey } from '@stellar/stellar-sdk';
import { ethers } from 'ethers';
import { BTC, bitcoinNetwork, isEvmNetwork } from '@settlx/shared';
import { validateBitcoinAddress } from './rails/bitcoin/address';

export type Mode = 'PUBLIC' | 'SECURE';
export type Rails = 'FIAT' | 'CRYPTO' | 'BOTH';
export type Rail = 'FIAT' | 'CRYPTO';
export type ModeCode =
  | 'MODE_MISMATCH' | 'RAIL_NOT_SHARED' | 'RAIL_NOT_ALLOWED_SECURE' | 'CURRENCY_NOT_OFFERED'
  | 'CURRENCY_NOT_SUPPORTED' | 'CURRENCY_CHAIN_MISMATCH'
  | 'BANK_ACCOUNT_REQUIRED' | 'BANK_ACCOUNT_UNVERIFIED' | 'WALLET_INVALID_FOR_CHAIN' | 'WALLET_CANNOT_RECEIVE';
export type Refusal = { code: ModeCode; message: string };
export interface Party { mode: Mode; rails: Rails }
export interface BankAccountRef { id: string; userId: string; currency: string; verified: boolean }

const refuse = (code: ModeCode, message: string) => ({ ok: false as const, refusal: { code, message } });

/** A secure user deals in crypto only. */
export function railsAllowed(mode: Mode, rails: Rails): boolean {
  return mode === 'PUBLIC' || rails === 'CRYPTO';
}

export function railsOf(rails: Rails): Rail[] {
  return rails === 'BOTH' ? ['FIAT', 'CRYPTO'] : [rails];
}

export function sharedRails(a: Party, b: Party): Rail[] {
  const theirs = railsOf(b.rails);
  return railsOf(a.rails).filter((r) => theirs.includes(r));
}

/** Every chain of the EVM registry; the ethereum- and bnb- prefixes stay for chains named before it. */
const isEvmChain = (chain: string) => isEvmNetwork(chain) || chain.startsWith('ethereum-') || chain.startsWith('bnb-');

/**
 * The address format of a rails Network. An unknown chain has no valid address.
 * EVM: a 0x address that ethers accepts, so a mixed-case one must carry its
 * checksum (all lower or all upper case carries none and is accepted), and
 * never the zero address, which no one can spend from. Bitcoin: an address of
 * that very network (rails/bitcoin/address.ts), so a testnet one is refused on
 * regtest and the reverse; only a base58 test address cannot be told apart.
 */
export function walletValidForChain(chain: string, address: string): boolean {
  if (isEvmChain(chain)) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !ethers.isAddress(address)) return false;
    return ethers.getAddress(address) !== ethers.ZeroAddress;
  }
  if (chain.startsWith('stellar-')) return StrKey.isValidEd25519PublicKey(address);
  if (bitcoinNetwork(chain)) return validateBitcoinAddress(chain, address) === null;
  return false;
}

/**
 * The form a valid wallet is stored in: EVM checksummed, Stellar as given,
 * Bitcoin bech32 in lower case (an all upper-case one, as a QR code carries
 * it, is the same address), base58 as given (its case is part of it).
 */
export function normaliseWallet(chain: string, address: string): string {
  if (bitcoinNetwork(chain)) return /^(bcrt|bc|tb)1/i.test(address) ? address.toLowerCase() : address;
  return isEvmChain(chain) ? ethers.getAddress(address) : address;
}

/**
 * Whether a valid wallet can be paid on its chain, or the refusal. A Stellar
 * account must exist and hold a USDC trustline (`trusts`, the rail's
 * `trustsAsset`, injected so this is tested without Horizon); an EVM address
 * can always receive. A Bitcoin one is refused for what the rail says
 * (`bitcoinRefusal`: SettlX's own treasury or deposit addresses, an amount
 * under the dust limit of its type); with no rail to ask, this throws.
 */
export async function walletReceives(
  chain: string, address: string, trusts: (address: string) => Promise<boolean>,
  bitcoinRefusal?: (address: string) => Promise<string | null>,
): Promise<Refusal | null> {
  if (bitcoinNetwork(chain)) {
    if (!bitcoinRefusal) throw new Error('no Bitcoin rail to ask whether this wallet can be paid');
    const why = await bitcoinRefusal(address);
    return why ? { code: 'WALLET_CANNOT_RECEIVE', message: `this Bitcoin wallet cannot be paid: ${why}` } : null;
  }
  if (!chain.startsWith('stellar-')) return null;
  if (await trusts(address)) return null;
  return {
    code: 'WALLET_CANNOT_RECEIVE',
    message: 'this Stellar account cannot receive USDC yet: create it and add the USDC trustline',
  };
}

/** What to say of a wallet that is not one of `chain`: on Bitcoin, what is wrong with it (a test and a real network's addresses look alike). */
function walletWanted(what: 'refund' | 'payout', chain: string, wallet: string): string {
  const why = wallet && bitcoinNetwork(chain) ? validateBitcoinAddress(chain, wallet) : null;
  return `give a ${what} wallet on ${chain}${why ? `: ${why}` : ''}`;
}

export interface CreateInput {
  buyer: Party; seller: Party;
  rail?: Rail;
  /** A fiat deal's currency; BTC for a crypto deal in BTC. A crypto deal in anything else is in USD, and is stamped with none. */
  currency?: string; offeredCurrencies: string[]; sellerCurrencies: string[];
  buyerRefundAccount?: BankAccountRef;
  /** `availableChains`: the rails this deployment runs in the deal's currency (rails/runtime.ts dealRails). */
  chain?: string; availableChains: string[]; buyerRefundWallet?: string;
}
export type CreateStamp = {
  privacy: Mode; rail: Rail;
  currency?: string; buyerBankAccountId?: string;
  chain?: string; buyerRefundWallet?: string;
};

export function checkCreate(i: CreateInput): { ok: true; stamp: CreateStamp } | { ok: false; refusal: Refusal } {
  if (i.buyer.mode !== i.seller.mode) return refuse('MODE_MISMATCH', 'buyer and seller must both be public or both be secure');
  const privacy = i.buyer.mode;
  const btc = i.currency === BTC.code;
  if (privacy === 'SECURE') {
    if (i.rail === 'FIAT') return refuse('RAIL_NOT_ALLOWED_SECURE', 'secure deals are in crypto only');
    // Paid from an account, and accounts hold US dollars only.
    if (btc) return refuse('CURRENCY_NOT_SUPPORTED', 'a secure deal cannot be in BTC yet: only a public one can');
    return { ok: true, stamp: { privacy, rail: 'CRYPTO' } };
  }
  const shared = sharedRails(i.buyer, i.seller);
  const rail = i.rail ?? (shared.length === 1 ? shared[0] : undefined);
  if (!rail || !shared.includes(rail)) {
    return refuse('RAIL_NOT_SHARED', shared.length ? 'choose fiat or crypto' : 'buyer and seller have no rail in common');
  }
  if (rail === 'FIAT') {
    if (btc) return refuse('CURRENCY_NOT_SUPPORTED', 'a deal in BTC is paid in Bitcoin, never by bank wire: choose crypto');
    const currency = i.currency ?? '';
    if (!i.offeredCurrencies.includes(currency) || !i.sellerCurrencies.includes(currency)) {
      return refuse('CURRENCY_NOT_OFFERED', 'that currency is not offered by the bank or not held by the seller');
    }
    const a = i.buyerRefundAccount;
    if (!a || a.currency !== currency) return refuse('BANK_ACCOUNT_REQUIRED', `a bank account in ${currency} is needed for refunds`);
    if (!a.verified) return refuse('BANK_ACCOUNT_UNVERIFIED', 'that bank account is not verified yet');
    return { ok: true, stamp: { privacy, rail, currency, buyerBankAccountId: a.id } };
  }
  const chain = i.chain ?? '';
  const wallet = i.buyerRefundWallet ?? '';
  if (btc && !i.availableChains.some((c) => bitcoinNetwork(c))) {
    return refuse('CURRENCY_NOT_SUPPORTED', 'deals in BTC are not available on this deployment');
  }
  // A deal's rails come from its currency, whatever list the caller gave: BTC on Bitcoin only, USD never there.
  if (chain && btc !== !!bitcoinNetwork(chain)) {
    return refuse('CURRENCY_CHAIN_MISMATCH', btc ? `a deal in BTC is paid on Bitcoin, not on ${chain}` : `a deal in USD cannot be paid on ${chain}`);
  }
  if (!i.availableChains.includes(chain)) return refuse('WALLET_INVALID_FOR_CHAIN', 'give a refund wallet on one of the available chains');
  if (!walletValidForChain(chain, wallet)) return refuse('WALLET_INVALID_FOR_CHAIN', walletWanted('refund', chain, wallet));
  return {
    ok: true,
    stamp: { privacy, rail, ...(btc ? { currency: BTC.code } : {}), chain, buyerRefundWallet: normaliseWallet(chain, wallet) },
  };
}

export interface AcceptInput {
  deal: { privacy: Mode; rail: Rail; currency?: string | null; chain?: string | null };
  buyer: Party; seller: Party; sellerUserId: string;
  sellerPayoutAccount?: BankAccountRef; sellerPayoutWallet?: string;
}
export type AcceptStamp = { sellerBankAccountId?: string; sellerPayoutWallet?: string };

export function checkAccept(i: AcceptInput): { ok: true; stamp: AcceptStamp } | { ok: false; refusal: Refusal } {
  if (i.buyer.mode !== i.deal.privacy || i.seller.mode !== i.deal.privacy) {
    return refuse('MODE_MISMATCH', 'your account mode changed: contact SettlX');
  }
  if (i.deal.privacy === 'SECURE') return { ok: true, stamp: {} };
  if (i.deal.rail === 'FIAT') {
    const a = i.sellerPayoutAccount;
    if (!a || a.userId !== i.sellerUserId || a.currency !== i.deal.currency) {
      return refuse('BANK_ACCOUNT_REQUIRED', `a bank account in ${i.deal.currency ?? 'the deal currency'} is needed to be paid`);
    }
    if (!a.verified) return refuse('BANK_ACCOUNT_UNVERIFIED', 'that bank account is not verified yet');
    return { ok: true, stamp: { sellerBankAccountId: a.id } };
  }
  const wallet = i.sellerPayoutWallet ?? '';
  if (!i.deal.chain || !walletValidForChain(i.deal.chain, wallet)) {
    return refuse('WALLET_INVALID_FOR_CHAIN', i.deal.chain ? walletWanted('payout', i.deal.chain, wallet) : 'this deal has no chain to be paid on');
  }
  return { ok: true, stamp: { sellerPayoutWallet: normaliseWallet(i.deal.chain, wallet) } };
}
