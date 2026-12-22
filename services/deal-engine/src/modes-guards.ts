/**
 * The small decisions the platform-modes routes in server.ts take before they
 * answer: reading a mode, rails or currency from a request, whether a deal or
 * an account is public, and whether a secure invitation is still waiting for
 * SettlX. Pure, so they are tested here rather than through a running server;
 * the refusal codes themselves stay in server.ts, next to the reply.
 * See docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md.
 */
import { BTC } from '@settlx/shared';
import type { Mode, Party, Rails } from './modes';

/** A row id as Postgres stores it. Anything else is looked up as nothing, never sent to a uuid column. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MODES: readonly Mode[] = ['PUBLIC', 'SECURE'];
const RAILS: readonly Rails[] = ['FIAT', 'CRYPTO', 'BOTH'];

/** `PUBLIC` or `SECURE`, in any case; anything else is null. */
export function parseMode(v: unknown): Mode | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().toUpperCase();
  return (MODES as readonly string[]).includes(m) ? (m as Mode) : null;
}

/** `FIAT`, `CRYPTO` or `BOTH`, in any case; anything else is null. */
export function parseRails(v: unknown): Rails | null {
  if (typeof v !== 'string') return null;
  const r = v.trim().toUpperCase();
  return (RAILS as readonly string[]).includes(r) ? (r as Rails) : null;
}

/**
 * An ISO 4217 code as the bank's list holds it: upper case. Absent or blank
 * is undefined, so a fiat deal without one is refused as a currency not
 * offered, never as "a bank account in undefined".
 */
export function normaliseCurrency(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const c = v.trim().toUpperCase();
  return c ? c : undefined;
}

/**
 * A crypto deal in BTC: its money is the mBTC mirror on SecureX and moves on
 * Bitcoin only (rails/runtime.ts dealRails). A crypto deal in USD is stamped
 * with no currency (null), so "not fiat" alone never means the USD mirror.
 */
export function isBtcDeal(deal: { rail?: string | null; currency?: string | null }): boolean {
  return deal.rail !== 'FIAT' && deal.currency === BTC.code;
}

/** The products that work in the USD token or in cents, and refuse a deal in BTC. Loans and back-to-back refuse it themselves. */
const NOT_IN_BTC = {
  // An offer is priced in cents and charged to the guaranty fund, which must come back to the buyer in one payable piece.
  INSPECTION: 'an inspection cannot be ordered or paid on a deal in BTC: its fee is taken from the guaranty fund, which a deal in BTC keeps whole',
  TOP_UP: 'the guaranty fund of a deal in BTC cannot be topped up',
} as const;

export function btcProductRefusal(
  deal: { rail?: string | null; currency?: string | null }, product: keyof typeof NOT_IN_BTC,
): { status: 409; code: 'CURRENCY_NOT_SUPPORTED'; error: string } | null {
  return isBtcDeal(deal) ? { status: 409, code: 'CURRENCY_NOT_SUPPORTED', error: NOT_IN_BTC[product] } : null;
}

/**
 * A public deal is funded on its rail: crypto (part B) on its own chain from
 * its own deposit, fiat (part C) from what its wires issued to the buyer's
 * deal address. A public deal with no rail stamped is not known to be either,
 * so it stays blocked.
 */
export function fundingBlocked(deal: { privacy?: string | null; rail?: string | null }): boolean {
  return deal.privacy === 'PUBLIC' && deal.rail !== 'CRYPTO' && deal.rail !== 'FIAT';
}

/**
 * A public deal's money goes through SecureX: its deposit is minted to the
 * buyer's deal address there and paid out from the hot wallet there. A public
 * deal settled anywhere else (a Stellar-settled deployment) has none of that,
 * so it is not funded. `settlesOn` is chain-wallets.ts `chainOf(deal)`.
 */
export function publicOffSecurex(deal: { privacy?: string | null }, settlesOn: string): boolean {
  return deal.privacy === 'PUBLIC' && settlesOn !== 'securex';
}

/**
 * The legacy operator lifecycle (POST /v1/deals/:id/escrow and /inspection)
 * provisions and funds an escrow outside the public deal's own path (its
 * deposit, its permits, its payouts): refused for every public deal, crypto
 * included.
 */
export function legacyLifecycleRefused(deal: { privacy?: string | null }): boolean {
  return deal.privacy === 'PUBLIC';
}

/** A public deal is funded on its own chain: a deposit on any other is refused. */
export function depositChainRefused(deal: { privacy?: string | null; chain?: string | null }, network: string): boolean {
  return deal.privacy === 'PUBLIC' && network !== deal.chain;
}

/**
 * A deposit is not opened on a deal that is over: its escrow is closed (a new deposit would read as the whole price still
 * missing), or its buyer's deal address was closed. The passes no longer read a closed address, so what a payment mints
 * there would stay there.
 */
export function depositClosedRefusal(onChain: string | null, keyClosedAt: Date | null): { status: 409; code: 'DEAL_CLOSED'; error: string } | null {
  if (!keyClosedAt && !['Settled', 'Refunded', 'Shredded'].includes(onChain ?? '')) return null;
  return { status: 409, code: 'DEAL_CLOSED', error: 'this deal is over: nothing more can be paid into it' };
}

/** The rails a deal may be funded through, among those of its currency (`available`): a public deal's own chain, or all of them. */
export function depositNetworksFor<N extends string>(deal: { privacy?: string | null; chain?: string | null }, available: readonly N[]): N[] {
  return deal.privacy === 'PUBLIC' ? available.filter((n) => n === deal.chain) : [...available];
}

/** Written as `code: '...'` so the error-code coverage test sees both. */
const PERMIT_REFUSAL = {
  SELLER: { code: 'PAYOUT_PERMIT_REQUIRED' },
  BUYER: { code: 'REFUND_PERMIT_REQUIRED' },
  B2B_SALE: { code: 'B2B_RETURN_PERMIT_REQUIRED' },
} as const;
export type PermitCode = (typeof PERMIT_REFUSAL)[keyof typeof PERMIT_REFUSAL]['code'];

/**
 * On a public deal, SettlX pays what the escrow releases to a party's deal
 * address on to that party's stamped wallet (crypto) or bank account (fiat,
 * by wire): the hot wallet must be allowed to collect from the address first
 * (the one-time permit, signed with the party's key vault). The seller gives
 * it when accepting (payout), the buyer when approving funding (refund).
 * The trader of a back-to-back sale, secure or public, gives it when
 * accepting too: SettlX's collection is the only way the trader's share
 * leaves the sale address, so the trader's amounts never enter the sale's
 * history, which the end buyer reads (spec 2026-11-26 D15).
 * `collectable` is whether the hot wallet already may. Null when nothing is
 * missing.
 */
export function permitRequired(
  deal: { privacy?: string | null; rail?: string | null; b2bRole?: string | null }, party: 'BUYER' | 'SELLER', collectable: boolean,
): PermitCode | null {
  if (collectable) return null;
  if (deal.privacy === 'PUBLIC') return PERMIT_REFUSAL[party].code;
  return party === 'SELLER' && deal.b2bRole === 'SALE' ? PERMIT_REFUSAL.B2B_SALE.code : null;
}

/**
 * Withdrawing from a deal address to a destination and rail of the party's
 * choosing is for secure deals. A public deal's money leaves only as its
 * payouts and refunds, to the stamped wallet on the deal's chain.
 */
export function dealWithdrawalRefused(deal: { privacy?: string | null }): boolean {
  return deal.privacy === 'PUBLIC';
}

/** Only a secure deal may be topped up from the buyer's SecureX account: a public user has none. */
export function accountMayFund(deal: { privacy?: string | null }): boolean {
  return deal.privacy !== 'PUBLIC';
}

/**
 * Does the account sweep collect what a deal paid to a party's deal address
 * and credit it to their account (DEAL_RETURN)? Only on a secure deal: a
 * public deal's payouts and refunds go to the party's stamped wallet on the
 * deal's chain (part B), never to an account.
 */
export function sweptToAccount(deal: { privacy?: string | null }): boolean {
  return deal.privacy !== 'PUBLIC';
}

/**
 * The buyer's deal address is short: does funding wait for a deposit? A
 * public deal always does (nothing else may fund it); a secure one only for
 * a deposit it opened (otherwise its account, or devnet test money, pays).
 */
export function mustWaitForDeposit(deal: { privacy?: string | null }, depositOpened: boolean, shortfall: bigint): boolean {
  return shortfall > 0n && (!accountMayFund(deal) || depositOpened);
}

/** A public user has no account balance: money moves deal in, deal out. */
export function accountRefused(customer: { mode?: string | null } | null): boolean {
  return customer?.mode === 'PUBLIC';
}

/**
 * What an invited seller who has not registered yet will be once they do:
 * an invitation opens a public, crypto account (the defaults), and SettlX
 * alone makes it secure.
 */
export const INVITED_SELLER: Party = { mode: 'PUBLIC', rails: 'CRYPTO' };

/**
 * A seller accepts a proposed deal, once. Accepting anything else would let
 * the payout account or wallet be rewritten after the deal was agreed.
 */
export function acceptRefusedInState(state: string): boolean {
  return state !== 'PROPOSED';
}

/**
 * Why SettlX may not make a secure user public yet, or null when it may.
 * A secure account's balance and its running secure deals live on the
 * secure path; a public user has neither, so both must be gone first.
 * Making a user secure is never blocked.
 */
export function modeChangeBlock(
  from: Mode, to: Mode,
  held: {
    balance: string; openSecureDeals: number;
    /** Deposits the watcher can still credit, and when the last of them stops being watched. */
    openDepositIntents?: number; depositsCreditableUntil?: Date | null;
    pendingWithdrawals?: number;
  },
): string | null {
  if (from !== 'SECURE' || to !== 'PUBLIC') return null;
  const reasons: string[] = [];
  if (/[1-9]/.test(held.balance)) reasons.push(`their SecureX account holds a balance of ${held.balance}: it must be withdrawn first`);
  if (held.openSecureDeals > 0) {
    reasons.push(`${held.openSecureDeals} secure deal${held.openSecureDeals === 1 ? ' is' : 's are'} not over yet`);
  }
  // Money on its way in or out lands on, or leaves from, the secure account a
  // public user does not have: it would be stranded.
  const deposits = held.openDepositIntents ?? 0;
  if (deposits > 0) {
    const until = held.depositsCreditableUntil
      ? ` until ${held.depositsCreditableUntil.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
    reasons.push(`${deposits} deposit${deposits === 1 ? '' : 's'} can still be credited to their SecureX account${until}`);
  }
  const withdrawals = held.pendingWithdrawals ?? 0;
  if (withdrawals > 0) {
    reasons.push(`${withdrawals} withdrawal${withdrawals === 1 ? ' is' : 's are'} not paid out yet`);
  }
  return reasons.length ? `this user cannot be made public while ${reasons.join(', and ')}` : null;
}

export interface InviteRef { invitedBy: string | null; forMode: string | null }

/**
 * A secure buyer invited this seller for secure dealing, and SettlX has not
 * made the seller secure yet. Both sides are told they are waiting for SettlX
 * rather than that their modes differ.
 */
export function secureInvitePending(invite: InviteRef | null | undefined, buyerId: string, sellerMode: Mode): boolean {
  return !!invite && invite.invitedBy === buyerId && invite.forMode === 'SECURE' && sellerMode !== 'SECURE';
}

/** A contact as /v1/contacts answers it: its mode (null when it has no account), and whether it waits for SettlX. */
export interface ContactView { userId?: string | null; mode: Mode | null; rails: Rails | null; pendingSecure: boolean }

/**
 * The contacts a customer may see. Which companies are secure is not
 * everyone's business: a customer sees only the contacts in their own mode,
 * and the sellers they invited for secure dealing that SettlX has not made
 * secure yet. A counterparty of one of their own deals in the other mode (a
 * mode changed since) stays, so the deal can still name it, but without its
 * mode or rails. Operators are not filtered (the route does not call this).
 */
export function contactsVisibleTo<T extends ContactView>(
  contacts: T[], viewerMode: Mode | null, counterparties: ReadonlySet<string> = new Set(),
): T[] {
  const out: T[] = [];
  for (const c of contacts) {
    if (c.pendingSecure || (viewerMode !== null && c.mode === viewerMode)) out.push(c);
    else if (c.userId && counterparties.has(c.userId)) out.push({ ...c, mode: null, rails: null, pendingSecure: false });
  }
  return out;
}

/**
 * When the operator saw the bank account (its `updatedAt`, as the page got
 * it). Verification approves exactly those details, so it is required.
 */
export function parseSeenAt(v: unknown): Date | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Why a bank account may not be verified yet, or null. SettlX compares the
 * holder with the owner's verified company name, so the KYC must be approved.
 */
export function verifyBlockedByKyc(kycStatus: string | null | undefined): string | null {
  if (kycStatus === 'APPROVED') return null;
  return `the owner's KYC is ${kycStatus ? `${kycStatus.toLowerCase()}, not approved` : 'not submitted'}: `
    + 'a bank account is verified only against an approved KYC';
}

export interface BankAccountInput {
  id?: string; holderName: string; accountNumber: string; bic?: string; bankName?: string;
  currency: string; label?: string;
}

const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
};

/**
 * A bank account as a user sends it. The currency is normalised here; whether
 * the bank offers it is the route's question (it reads the list).
 */
export function parseBankAccount(body: unknown): { ok: true; value: BankAccountInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const holderName = text(b.holderName, 200);
  const accountNumber = text(b.accountNumber, 64);
  const currency = normaliseCurrency(b.currency);
  if (!holderName) return { ok: false, error: 'holderName is required' };
  if (!accountNumber) return { ok: false, error: 'accountNumber is required' };
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return { ok: false, error: 'currency must be a three-letter ISO 4217 code' };
  const id = text(b.id, 64);
  if (id !== undefined && !UUID_RE.test(id)) return { ok: false, error: 'id must be a bank account id' };
  return {
    ok: true,
    value: {
      ...(id ? { id } : {}),
      holderName, accountNumber, currency,
      bic: text(b.bic, 34), bankName: text(b.bankName, 200), label: text(b.label, 100),
    },
  };
}
