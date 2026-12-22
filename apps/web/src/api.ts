import { isEd25519PublicKey } from '@settlx/shared';
import type {
  BitcoinNetwork, EvmNetwork, InspectionCriterion, InspectionFileKind, InspectionGoods, InspectionOfferStatus, InspectionOrderStatus,
  InspectionScope, InspectionSite, InspectionTerms, InspectionVerdict, InspectionWindow,
} from '@settlx/shared';
import { getAssertion, describeCeremonyError } from './webauthn';
import type { RegistrationOptionsJSON, AssertionOptionsJSON } from './webauthn';

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

export type Currency = 'USDC' | 'EURC';
/** What a deal is priced in: a public crypto deal may be in BTC. */
export type DealCurrency = Currency | 'BTC';

/** Platform modes: SettlX sets a user's mode; the user chooses their rails. */
export type Mode = 'PUBLIC' | 'SECURE';
export type Rails = 'FIAT' | 'CRYPTO' | 'BOTH';

/** A user's bank account, as the server sends it (dates are ISO strings). */
export interface BankAccount {
  id: string; userId: string; holderName: string; accountNumber: string;
  bic: string | null; bankName: string | null; currency: string; label: string | null;
  verifiedAt: string | null; verifiedBy: string | null; createdAt: string; updatedAt: string;
}
/** What a user sends to add a bank account, or to change one of theirs (`id`). */
export interface BankAccountInput {
  id?: string; holderName: string; accountNumber: string; bic?: string; bankName?: string;
  currency: string; label?: string;
}
export interface MyProfile {
  mode: Mode; rails: Rails; bankAccounts: BankAccount[];
  /** The chains a public crypto deal can settle on here, Ethereum first. Empty: no crypto deal can be made. */
  availableChains: string[];
  /** The same by the deal's currency: `USD` as above, `BTC` the Bitcoin networks. Empty BTC: no Bitcoin rail runs, no deal can be in it. */
  chainsByCurrency?: { USD?: string[]; BTC?: string[] };
  /** Invited by a secure buyer, and SettlX has not made this account secure yet. */
  pendingSecure?: boolean;
  /** What a deal I propose costs: the deal fee for my mode, and the transfer fee on every deposit and payout (basis points). */
  dealFeeBps?: number; transferFeeBps?: number;
  /** SettlX made this account a trader: it can buy for the sales proposed to it. */
  trader?: boolean;
}
/** The platform's fees (SettlX operators): the deal fees are settings, the transfer fee is fixed in the Ethereum contracts. */
export interface AdminFees {
  dealFeeSecureBps: number; dealFeePublicBps: number; b2bFeeBps: number;
  /** The server's bounds for a deal fee, in basis points. */
  minBps: number; maxBps: number;
  transferFeeBps: number; transferFeeFixed: boolean;
}
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps' | 'b2bFeeBps';
/** One person as a SettlX operator sees them. */
export interface AdminPerson {
  person: {
    userId: string; name: string | null; email: string | null; role: string | null;
    country: string | null; productTypes: string[]; createdAt: string | null;
  };
  /** Null when the person has no customer account (a directory entry only). */
  mode: Mode | null;
  rails: Rails | null;
  /** A trader is seller on its sales and buyer on their purchases (set only by SettlX). */
  trader: boolean;
  bankAccounts: BankAccount[];
  kycStatus: string | null;
  /** From the person's KYC submission: what a bank account's holder is compared with. */
  kycCompanyName: string | null;
  kycLegalName: string | null;
}

/**
 * The actions a step-up assertion can be bound to.
 *
 * Mirrors `parseStepUpOperation` on the server, which rejects anything it
 * does not recognise. The binding is the point: an assertion collected to
 * release one deal must not release another, or change a password.
 */
export type StepUpOperation =
  | { op: 'deal-release' | 'deal-refund' | 'deal-finalise' | 'deal-cancel'; dealId: string }
  | { op: 'milestone-release'; dealId: string; milestoneSeq: number }
  | { op: 'add-destination'; userId: string; address: string }
  | { op: 'withdraw'; userId: string; destination: string; currency: string; amount: string }
  | { op: 'bank-confirm'; requestId: string }
  | { op: 'change-password'; subjectId: string }
  | { op: 'remove-factor'; factorId: string }
  | { op: 'reserves-rotate'; network: string }
  | { op: 'compliance-read'; dealId: string }
  | { op: 'account-withdraw'; userId: string; legs: string }
  | { op: 'withdrawal-return'; withdrawalId: string }
  | { op: 'bitcoin-sweep-abandon'; sweepId: string }
  | { op: 'bitcoin-payment-abandon-unsigned' | 'bitcoin-payment-abandon-conflicted'; redemptionRef: string }
  | { op: 'fiat-arrival'; expectedId: string; bankRef: string; amount: string }
  | { op: 'wire-sent'; orderId: string; bankRef: string }
  | { op: 'wire-returned'; orderId: string }
  | { op: 'admin-trader'; userId: string; trader: string }
  | { op: 'b2b-resolve'; dealId: string; milestoneSeq: number }
  | { op: 'b2b-record-release'; dealId: string; milestoneSeq: number }
  | { op: 'loan-offer'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-decline'; loanId: string }
  | { op: 'loan-accept'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-repay'; loanId: string; amount: string }
  | { op: 'loan-write-off'; loanId: string };

// A 401 from most endpoints means the session cookie died (expired, or the
// server restarted) — every caller just did setErr(ex.message), so a stale
// session showed as a raw "unauthorized" on whatever page happened to poll
// or click next, with no path back to Login. session.tsx registers a
// handler here that clears the session so the app falls back to the login
// screen instead. Excluded: endpoints where a 401 is an expected, meaningful
// outcome rather than a dead session — wrong credentials, or the boot-time
// "am I logged in" check that is 401 for every signed-out visitor.
/**
 * Codes that make a 401 a CHALLENGE rather than a dead session.
 *
 * The path list below cannot express this: a step-up challenge arrives on
 * whichever money-moving route the user just invoked, and there are seven of
 * those with more to come. Answering one by clearing the session logs the
 * user out at the exact moment the server asked them to prove who they are
 * -- which is both the wrong outcome and the most alarming possible way to
 * present it.
 */
const CHALLENGE_CODES = new Set([
  'STEP_UP_REQUIRED',            // prove it with a passkey, then retry
  'STEP_UP_INVALID',             // that assertion did not verify
  'STEP_UP_ENROLLMENT_REQUIRED', // no passkey registered yet
  'REAUTH_REQUIRED',             // the change wants a factor
  'REAUTH_FAILED',               // that factor was wrong -- not a dead session
]);

const SESSION_EXPIRY_EXEMPT_PATHS = new Set([
  '/v1/auth/login', '/v1/auth/register', '/v1/auth/me', '/v1/auth/mfa/verify', '/v1/auth/logout',
  // Changing a password re-proves who is at the keyboard, so its 401s mean
  // "that factor was wrong", not "your session died". Without this, mistyping
  // your current password SIGNS YOU OUT — and on the forced-change screen
  // that is a loop nobody can leave, because the account cannot reach any
  // route except the one it just got thrown off.
  //
  // REAUTH_FAILED above covers this too, and covers the routes this list
  // cannot express -- removing a factor is a DELETE with the id in the path,
  // so no fixed string matches it. Kept here as well because a path is
  // cheaper to reason about than a code that might one day be dropped.
  '/v1/auth/password',
  // No session exists yet at either of these — a 401 is the assertion being
  // refused, and clearing a session that was never there would only fire a
  // spurious "your session expired" at someone in the middle of signing in.
  '/v1/auth/mfa/webauthn/login/begin', '/v1/auth/mfa/webauthn/login/complete',
]);
let onSessionExpired: (() => void) | null = null;
export function setSessionExpiredHandler(fn: (() => void) | null) {
  onSessionExpired = fn;
}

/**
 * Report a 401 that came from a client OTHER than `req` below.
 *
 * `vault-client.ts` and `securex-api.ts` each have their own `fetch` wrapper —
 * reasonably, since they speak to routes with their own shapes — and each
 * therefore missed the session handling that lives in `req`. A dead session
 * on `/v1/vault` raised an ordinary error that the screen rendered as its own
 * failure, so the Key vault screen sat on "Loading your vault…" indefinitely
 * while every other screen in the app had already fallen back to Login.
 *
 * Same rules as `req`: an exempt path or a challenge code is not a dead
 * session, and must not log anybody out.
 */
export function reportUnauthorized(path: string, code?: string) {
  if (SESSION_EXPIRY_EXEMPT_PATHS.has(path)) return;
  if (code && CHALLENGE_CODES.has(code)) return;
  onSessionExpired?.();
}

/**
 * Fired when the server refuses an operator action because this SESSION was
 * not established with a passkey (`MFA_ENFORCEMENT=on`).
 *
 * Global, like the expiry handler, because it can arrive on any operator
 * route and the answer is always the same one: sign in again with the
 * passkey. Left to each call site it would surface as a raw sentence on
 * whatever screen happened to be open, repeated on every click, with the
 * remedy -- sign out, sign back in differently -- never stated.
 */
let onWebauthnRequired: (() => void) | null = null;
export function setWebauthnRequiredHandler(fn: (() => void) | null) {
  onWebauthnRequired = fn;
}

/**
 * Fired when the server refuses an account, deposit or withdrawal call with
 * `ACCOUNT_SECURE_ONLY`: the signed-in customer is public and has no account
 * balance (platform modes). Global like the two above, because any screen
 * that still reaches an account route can get it, and the answer is always
 * the same: leave the screen, say why, land on the deals.
 */
let onAccountSecureOnly: (() => void) | null = null;
export function setAccountSecureOnlyHandler(fn: (() => void) | null) {
  onAccountSecureOnly = fn;
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      credentials: 'include', // <-- send/receive the settlx_session cookie
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // fetch() itself throws on a dropped connection/offline/CORS failure —
    // left uncaught, that surfaces as the raw "Failed to fetch" browser
    // string in whatever form's error line called this. Every caller in the
    // app just does setErr(ex.message), so this is the one place to make it
    // readable instead of fixing it in 30 places.
    throw new Error('Network error — check your connection and try again.');
  }
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // A non-JSON body (a proxy's HTML error page, an empty 502) shouldn't
    // surface as "Unexpected token < in JSON" — the status code is at least
    // an honest, readable summary of what happened.
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    if (res.status === 401
        && !SESSION_EXPIRY_EXEMPT_PATHS.has(path)
        && !CHALLENGE_CODES.has(data?.code)) {
      onSessionExpired?.();
    }
    if (res.status === 403 && data?.code === 'WEBAUTHN_REQUIRED') onWebauthnRequired?.();
    if (res.status === 403 && data?.code === 'ACCOUNT_SECURE_ONLY') onAccountSecureOnly?.();
    const msg = data?.error ?? data?.message ?? `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    (err as any).status = res.status; // expose status so callers can detect 401
    // The whole body, not just its message. Several routes answer a failure
    // with a machine-readable code and the data needed to recover from it --
    // `STEP_UP_REQUIRED` carries the operation to run the ceremony against,
    // and throwing it away would leave the client guessing at a canonical
    // action string the server will refuse.
    (err as any).body = data;
    throw err;
  }
  return data as T;
}

/**
 * Run a request that the server may demand a passkey for, and satisfy the
 * demand in place.
 *
 * Every route that MOVES MONEY -- the co-signature on a release, a refund, a
 * finalise, a milestone, a withdrawal, a new destination address, a bank
 * confirmation -- is behind `requireStepUp`. Under the default `grace`
 * enforcement that check SKIPS only while the account has no passkey. The
 * moment one is registered, all of them start answering 401
 * STEP_UP_REQUIRED, and a client that cannot run the ceremony has just lost
 * the ability to move money -- for exactly the users who took the security
 * advice.
 *
 * The retry is generic because the server echoes the operation back in that
 * 401. The client never builds the action string itself, so it cannot bind a
 * challenge to a description the verifier will not recognise -- and adding a
 * step-up route later needs no change here.
 */
async function withStepUp<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
  try {
    return await req<T>(method, path, body ?? {});
  } catch (e) {
    const err = e as { status?: number; body?: { code?: string; operation?: StepUpOperation } };
    if (err.status !== 401 || err.body?.code !== 'STEP_UP_REQUIRED' || !err.body.operation) throw e;

    const options = await req<AssertionOptionsJSON>(
      'POST', '/v1/auth/mfa/step-up/begin', { operation: err.body.operation });

    let challenge: string;
    let response: unknown;
    try {
      ({ challenge, response } = await getAssertion(options));
    } catch (ceremony) {
      // Translated HERE rather than at each of the seven call sites, which
      // all do `setErr(ex.message)`. Untouched, a cancelled prompt surfaces
      // as the DOM's own "The operation either timed out or was not
      // allowed" on a screen about releasing escrowed funds.
      throw new Error(describeCeremonyError(ceremony, 'confirmation'));
    }
    // Retried ONCE. A second failure is a real one -- a cancelled prompt, a
    // wrong device, an expired challenge -- and looping on it would turn a
    // declined ceremony into an unclosable dialog.
    return await req<T>(method, path, { ...(body ?? {}), stepUp: { challenge, response } });
  }
}

export type Institution = 'SETTLX' | 'DELUBAC';

export interface Session {
  /**
   * The subject id — an operator id or a customer id, as the server's own
   * claims call it. Needed client-side to name a step-up operation that is
   * about the account itself rather than a deal.
   */
  sub: string;
  role: Role;
  email: string;
  displayName?: string;
  // operator
  institution?: 'SETTLX' | 'DELUBAC';
  // customer
  userId?: string;
  party?: 'BUYER' | 'SELLER' | 'INSPECTOR';
  // Surfaced so the UI can nudge enrollment during the MFA grace period,
  // before it becomes mandatory.
  mfaEnrolled?: boolean;
  /**
   * This password was issued rather than chosen, and the SERVER is refusing
   * every route except the change until it is replaced. The UI reads this to
   * show the right screen; it is not what enforces anything.
   */
  pwdTemp?: boolean;
}

/** What `login()` returns when a password alone isn't enough to sign in. */
export interface MfaChallenge {
  mfaRequired: true;
  mfaToken: string;
  methods: string[];
}

export function isMfaChallenge(x: Session | MfaChallenge): x is MfaChallenge {
  return (x as MfaChallenge).mfaRequired === true;
}

export interface MfaFactor {
  id: string;
  kind: 'TOTP' | 'WEBAUTHN';
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MfaStatus {
  enforcement: 'off' | 'grace' | 'on';
  factors: MfaFactor[];
  recoveryCodesRemaining: number;
  meetsPolicy: boolean;
  sessionUsedWebAuthn: boolean;
  webAuthnConfigured: boolean;
}

/** A deal's one rail: funding and payout always use the same one. */
export type Rail = 'FIAT' | 'CRYPTO';

export interface AssistantAutofillResult {
  assetDescription: string;
  totalAmount: string;
  fundingCurrency: Currency;
  payoutCurrency: Currency;
  timelockWindowSecs: number;
  productType: string;
  destinationPort: string;
  lcMode: boolean;
  buyerCountry: string;
  governingLawCountry: string;
  incoterm: string;
  milestones: Array<{ title: string; pct: number }>;
}

type TypedMessage = { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> };

export type RailNetwork = 'stellar-testnet' | EvmNetwork | BitcoinNetwork;

export interface RailInfo {
  network: RailNetwork;
  /** What the screens branch on: never the network's name. */
  kind: 'evm' | 'stellar' | 'bitcoin';
  /** The chain's name, e.g. "Base Sepolia". */
  label: string;
  testnet: boolean;
  /** `{tx}` is replaced by a transaction hash. */
  explorerTx: string;
  asset: { code: string; issuer?: string; token?: string };
  devnet: boolean;
  /** EVM only. */
  chainId?: number; escrow?: string; decimals?: number;
  /** EVM only: the token is SettlX's own, so the devnet hands test tokens out. */
  testToken?: boolean;
}

export interface RailDeposit {
  id: string; network: RailNetwork; createdAt: string;
  /** Stellar: the account to pay. Sepolia: the reference to deposit with. Bitcoin: this deposit's own address. */
  address: string;
  /** Bitcoin only: the amount in satoshis, and the payment link (BIP-21) that carries the address and the amount. */
  sats?: string; paymentRequest?: string;
  /** EVM only: the deposit contract, the token, the chain. amountUnits is in 6-decimal mirror units. */
  escrow?: string; token?: string; chainId?: number; amountUnits: string;
  /** EVM only: the amount to send in the token's own base units, and the token's decimals. */
  tokenUnits?: string; tokenDecimals?: number;
  /** EVM only: how deep a payment must be before it is forwarded or credited (the rail's confirmations). */
  confirmations?: number;
  amount: string; fee: string; net: string; received: string; credited: string;
  status: 'AWAITING' | 'PARTLY_CREDITED' | 'CREDITED';
  payments: Array<{ gross: string; net: string; mintTx: string | null; swept: boolean }>;
  /** Ethereum: this deposit's own address, for a plain transfer from an exchange or any wallet. */
  receiveAddress?: string | null;
}

export interface DealFunding {
  /** Whether closed deals may be erased here (off: records are kept for the legal retention period). */
  eraseEnabled?: boolean;
  rails: RailInfo[];
  buyerAddress: string | null; needed: string; balance: string; shortfall: string;
  /** Still missing once every open deposit has fully arrived: what another rail may bring. */
  missing: string;
  depositFeeBps: number; deposits: RailDeposit[];
  /** A deal in BTC, to its parties and operators. */
  bitcoin?: BitcoinFunding;
}

export interface DealWithdrawals {
  address: string; balance: string; rails: RailInfo[]; withdrawFeeBps: number;
  /** What each rail can pay out to me right now: a rail nothing has fed shows 0. */
  availability: Array<{ network: RailNetwork; available: string; now: string }>;
  /** The split that takes my whole balance out through the rails that can pay it, or null. */
  proposal: Array<{ network: RailNetwork; amount: string; net: string }> | null;
  withdrawals: Array<{
    id: string; network: RailNetwork; destination: string; amount: string; fee: string; net: string;
    status: 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED'; burnTx: string | null; payTx: string | null; error: string | null; createdAt: string;
  }>;
}

export interface WithdrawalLeg { network: RailNetwork; destination: string; amount: string }

/** A company's SecureX account: a balance on the platform's books, the money in its SecureX hot wallet. */
export interface AccountEntry {
  id: string;
  kind: 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_TOPUP' | 'DEAL_TOPUP_REVERSED' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP' | 'B2B_SUPPLIER';
  amount: string; network: RailNetwork | null; tx: string | null; at: string;
  deal: { id: string; reference: string | null } | null;
}
export interface AccountWithdrawal {
  id: string; network: RailNetwork; destination: string; amount: string; fee: string; net: string;
  status: 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED' | 'STUCK' | 'RETURNED' | 'HELD'; burnTx: string | null; payTx: string | null; error: string | null; createdAt: string;
}
export interface SecurexAccount {
  balance: string; currency: string; rails: RailInfo[]; devnet: boolean;
  depositFeeBps: number; withdrawFeeBps: number;
  entries: AccountEntry[]; deposits: RailDeposit[]; withdrawals: AccountWithdrawal[];
}
/** What a public customer gets instead of an account: they have no balance. */
export interface PublicAccount { mode: 'PUBLIC'; balances: [] }
export function isSecurexAccount(a: SecurexAccount | PublicAccount): a is SecurexAccount {
  return !('mode' in a && a.mode === 'PUBLIC');
}
export interface DepositProgress {
  id: string; network: RailNetwork; openedAt: string; amount: string;
  /** Seen on its chain: when, which transaction, and which block (none on Stellar, nor on Bitcoin while it is in no block). */
  paid: { at: string | null; tx: string; block?: number } | null;
  /** Ethereum only: how deep the payment is, and how deep it must be. */
  confirmations: { have: number; need: number } | null;
  minted: { tx: string | null; at: string } | null;
  credited: { at: string } | null;
  /** Ethereum: paid with a wallet app into the deposit contract, or by a plain transfer to the receiving address. */
  via?: 'wallet' | 'address' | null;
  /** A plain transfer, once forwarded into the deposit contract. */
  forwarded?: { tx: string; block: number; confirmations: { have: number; need: number } } | null;
  blockSeconds: number; passSeconds: number;
  /** Bitcoin only: the deposit's state in a word, and every payment seen at its address. */
  bitcoin?: BitcoinDepositProgress;
}
export type BitcoinDepositState = 'waiting' | 'seen' | 'confirming' | 'minting' | 'credited' | 'held' | 'too_small' | 'expired' | 'reorganised';
export interface BitcoinDepositProgress {
  seen: boolean; state: BitcoinDepositState; seenSats: string; countedSats: string;
  /** Confirmations a payment takes; null while the rail is off. */
  need: number | null;
  payments: Array<{ txid: string; vout: number; sats: string; state: BitcoinDepositState; confirmations: number; blockHeight: number | null; seenAt: string }>;
  /** Which of `payments` the state is about. */
  at: number | null;
  payBy: string; creditUntil: string;
}
/** Bitcoin that came for a deal and is not credited: after its address's time limit, or too small. */
export interface BitcoinUncredited { late: Array<{ txid: string; amount: string }>; tooSmall: Array<{ txid: string; amount: string }> }
/** What the buyer of a deal in BTC is to do now, all its deposits together. */
export interface BitcoinFunding extends BitcoinUncredited {
  step: 'funded' | 'open' | 'pay' | 'wait' | 'new_address';
  pay: {
    depositId: string; address: string; sats: string; amount: string; paymentRequest: string;
    /** A part has come already: this is what is left. */
    rest: boolean;
    /** Not to be paid from `payBy`, a day before the address stops counting what it receives. */
    payBy: string; creditUntil: string;
  } | null;
  /** The deposit whose payment is on its way. */
  following: string | null;
  /** Seen and not counted yet, in BTC. */
  onItsWay: string;
}
export interface WithdrawalLatest {
  requestedAt: string | null; passSeconds: number;
  legs: Array<{
    id: string; network: RailNetwork; destination: string; amount: string; net: string;
    status: 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED' | 'STUCK' | 'RETURNED' | 'HELD';
    burnTx: string | null; payTx: string | null; error: string | null; attempts: number; updatedAt: string;
    paid: { block?: number; at: string | null; confirmations: { have: number; need: number } | null } | null;
    waitingForFunds: { refillReadyAt: string | null } | null;
    blockSeconds: number;
  }>;
}
export interface AccountAvailability {
  balance: string; withdrawFeeBps: number;
  availability: Array<{ network: RailNetwork; available: string; now: string }>;
  proposal: Array<{ network: RailNetwork; amount: string; net: string }> | null;
}
export interface BridgeMap {
  chains: Array<{
    /** BTC on a Bitcoin network, where every figure is in it: never to be added to the others. */
    currency?: 'BTC';
    /** Bitcoin only: what the treasury can pay out now, and the open sweep of its deposits (one at most). */
    free?: string; sweeps?: BitcoinSweep[];
    network: RailNetwork; inDepositAddresses: string; hot: string; inVaults: string; atRisk: string; held: string; owed: string; reserved?: string;
    /** The chain could not be read just now: its figures are not shown, and it pays nothing out until it can be. */
    unavailable?: boolean;
    mintedOnSecurex: string; covered: boolean; vaults: Array<{ address: string; status: string; balance: string; movable: boolean; unreadable: boolean }>;
    stuckPayouts: number; stuckAmount: string;
    /** Public deals' payouts held here until the party's wallet can receive: routine, not a fault. */
    heldPublicPayouts?: number;
  }>;
  securex: {
    minted: string; hotWallet: { address: string; balance: string }; companyAccounts: string;
    inEscrow: string; onDealAddresses: string; testMoney: string; publicPayoutsInHotWallet?: string;
    earlierOrigins: string; mintedOutsideIssuer: string;
    /** Where the BTC minted on SecureX is, in BTC; absent with no Bitcoin rail. */
    btc?: {
      token: string; minted: string; backed: string; earlierOrigins: string;
      hotWallet: string; publicPayoutsInHotWallet: string; inEscrow: string; onDealAddresses: string;
    };
    /** Deal addresses whose BTC could not be read: unknown, not zero. */
    btcDealAddressesUnread?: number;
  };
  checks: {
    everythingMintedIsBacked: boolean; noStuckPayouts: boolean; hotWalletEqualsAccounts: boolean; hotWalletMinusAccounts: string;
    /** Public deals' payouts held until a wallet can receive (counted apart from the stuck ones). */
    heldPublicPayouts?: number;
    /** In BTC, with a Bitcoin rail only: its minted total against the bitcoin behind it, and its hot wallet against the payouts to go out. */
    /** The mBTC mirror could not be read: no BTC figure or check is given. */
    btcUnread?: boolean;
    btcMintedIsBacked?: boolean; btcHotWalletEqualsPayouts?: boolean; btcHotWalletMinusPayouts?: string;
  };
}
export interface StuckPayout {
  id: string; network: RailNetwork; destination: string; amount: string; net: string;
  attempts: number; error: string | null; createdAt: string; updatedAt: string; fromAccount: boolean;
  /** What `amount` and `net` are in when not dollars: a Bitcoin payout, with its reference and its payment (null: none prepared yet). */
  currency?: 'BTC'; redemptionRef?: string; payment?: BitcoinPayment | null;
  /** STUCK (an operator retries or returns it), or HELD: a public deal's payout, retried every pass, never returned. */
  status: 'STUCK' | 'HELD';
  purpose: 'ACCOUNT' | 'PUBLIC_PAYOUT' | 'PUBLIC_REFUND'; party: string; milestoneSeq: number | null;
  deal: { id: string; reference: string | null } | null;
}
/** A public deal's payout to the seller's stamped wallet, or refund to the buyer's (GET /v1/deals/:id/payouts). */
export interface PublicPayout {
  id: string; purpose: 'PUBLIC_PAYOUT' | 'PUBLIC_REFUND'; party: 'SELLER' | 'BUYER'; milestoneSeq: number | null;
  /** Refunds only, best effort: what the buyer sent beyond the funding, the unused buffer, or a refund. */
  reason: 'OVERPAYMENT' | 'BUFFER' | 'REFUND' | null;
  network: RailNetwork; destination: string; gross: string; fee: string; net: string;
  status: 'REQUESTED' | 'BURNED' | 'PAID' | 'HELD'; payTx: string | null; error: string | null;
  /** HELD only: the wallet cannot receive, or the payment itself keeps failing. */
  heldReason?: 'WALLET' | 'PAYMENT' | null;
  createdAt: string; updatedAt: string;
}
/** A payout's payment on Bitcoin; `abandon` is the way out the server would accept now, `unchecked` that the chain could not be asked. */
export interface BitcoinPayment {
  state: 'PLANNED' | 'SIGNED' | 'BROADCAST' | 'CONFIRMED' | 'ABANDONED' | 'REORGED_AFTER_PAY' | 'ABANDONED_CONFLICTED';
  txid: string | null; createdAt: string; abandon: 'unsigned' | 'conflicted' | null; unchecked?: true;
}
export interface BitcoinSweep { id: string; state: 'PLANNED' | 'BROADCAST'; txid: string; amount: string; createdAt: string; abandon: boolean; unchecked?: true }
/** A payout taken as sent whose Bitcoin payment has not confirmed. */
export interface UnconfirmedPayout {
  id: string; status: 'PAID' | 'BURNED'; network: RailNetwork; destination: string; amount: string; net: string; currency: 'BTC';
  dealId: string | null; purpose: string; party: string; milestoneSeq: number | null; redemptionRef: string; payment: BitcoinPayment;
}
/** The same for SettlX, over every deal: the latest, and how many in all. */
export interface UncreditedPayments {
  total: number;
  rows: Array<{
    txid: string; vout: number; network: RailNetwork; amount: string; kind: 'late' | 'too_small'; seenAt: string;
    deal: { id: string; reference: string | null } | null;
  }>;
}
/** What giving up a Bitcoin sweep or payment answers when it was done; a refusal carries NOT_ABANDONED and the reason. */
export interface BitcoinAbandon { ok: true; abandoned: true; already?: boolean; reason: string; sweepId?: string; withdrawalId?: string }

export interface DealPayouts {
  network: RailNetwork | null; withdrawFeeBps: number; payouts: PublicPayout[];
  /**
   * Money released to a party that has no payout yet because their stamped
   * wallet cannot receive (a Stellar account with no USDC trustline): it
   * waits on their deal address, still theirs, until the wallet can be paid.
   */
  waitingForWallet?: Array<{ party: 'SELLER' | 'BUYER'; amount: string }>;
  /** What the amounts are in when not dollars: a deal in BTC. */
  currency?: 'BTC';
  /**
   * A deal in BTC only: money no wallet is at fault for, waiting for the
   * Bitcoin miner fee to fall (MINER_FEE) or to be known (NO_FEE_QUOTE).
   */
  heldAmounts?: Array<{ party: 'SELLER' | 'BUYER'; amount: string; reason: 'MINER_FEE' | 'NO_FEE_QUOTE' }>;
  /** A deal in BTC, to its buyer and operators, in every state: what came and is not credited, nor refunded by itself. */
  uncredited?: BitcoinUncredited;
}

export type ComplianceRead =
  | { state: 'none' }
  | { state: 'destroyed'; destroyedAt: string }
  | { state: 'kept'; version: number; updatedAt: string; retainUntil: string | null; record: Record<string, any> };

export interface ComplianceAccess { id: string; recordId: string; dealId: string; actor: string; reason: string; at: string }

export interface RailReserves {
  network: RailNetwork;
  /** A Bitcoin network's entry: in BTC, one treasury key and no vault. */
  currency?: 'BTC';
  /** Bitcoin only: the most the treasury may hold (null: no ceiling), and whether it could not be read now (every figure is then zero). */
  maxTreasury?: string | null; unavailable?: boolean;
  hot: { address: string; balance: string; target: string };
  inflow: string; vaultCap: string;
  vaults: Array<{ id: string; address: string; status: 'ANNOUNCED' | 'ACTIVE' | 'ROTATING' | 'RETIRED' | 'QUARANTINED'; balance: string; movable: boolean; unreadable: boolean; activeAt: string; createdAt: string; owners: string[] }>;
  moves: Array<{ id: string; toAddress: string; amount: string; reason: 'REFILL' | 'ROTATION' | 'SPREAD'; status: string; readyAt: string }>;
  /** `held` counts only vaults the engine can move; `atRisk` is what sits in the others, and `shortfall` what held lacks of backing + owed. */
  backing: string; owed: string; held: string; atRisk: string; shortfall: string; covered: boolean; reserved?: string;
}

/** What the escrow holds in BTC (null: it could not be read) and for how many active deals; absent with no Bitcoin rail and no deal in BTC. */
export interface BtcEscrow { escrowTvl: string | null; activeDealCount: number }

export interface WithdrawalBatchTerms {
  permit: TypedMessage; intents: TypedMessage[]; permitDeadline: string; destroy?: TypedMessage | null;
  legs: Array<WithdrawalLeg & { fee: string; net: string }>;
}

export interface WithdrawalTerms {
  permit: TypedMessage; intent: TypedMessage; permitDeadline: string; amount: string; fee: string; net: string;
  /** Once the deal is closed: the attestation that lets it be erased, signed with the withdrawal. */
  destroy?: TypedMessage | null;
}

// ---- Back-to-back deals (services/deal-engine/src/b2b/view.ts)
export type SaleStatus = 'WAITING' | 'RELEASED' | 'PAID' | 'REFUNDED';
export type B2bChannel = 'ACCOUNT' | 'WALLET' | 'WIRE';
/** Per milestone, money as the server prints it: what the sale pays, what the trader pays, the difference. */
export interface B2bMargin { seq: number; sale: string; purchase: string; margin: string }
export interface B2bPayout { seq: number; amount: string; status: 'DUE' | 'PAID'; channel: B2bChannel }
/** The trader's (and SettlX's) view of a sale's purchase. `margins` is null when the sale's percentages do not add up to 100. */
export interface B2bSaleView {
  side: 'SALE'; purchaseDealId: string; purchaseState: string; linkState: string;
  supplierChannel: B2bChannel | null; margins: B2bMargin[] | null; payouts: B2bPayout[];
}
/** A purchase as its supplier sees it; the trader and SettlX also get the sale's id, state and the margins. */
export interface B2bPurchaseView {
  side: 'PURCHASE'; covered: boolean; requiredChain: string | null; supplierChannel: B2bChannel | null;
  milestones: Array<{ seq: number; saleStatus: SaleStatus; inspectionOutcome: 'PASS' | 'FAIL' | 'CONDITIONAL' | null }>;
  payouts: B2bPayout[];
  saleDealId?: string; saleState?: string; margins?: B2bMargin[] | null;
}

export interface Deal {
  /** Set once a closed deal has been erased for good: nothing else about it remains. */
  erasedAt?: string | null;
  /** Which chain this deal settles on, fixed when it was created. */
  settlementChain?: 'stellar' | 'securex';
  id: string;
  reference: string;
  state: string;
  buyerId: string;
  sellerId: string;
  totalAmount: string;
  fundingCurrency: DealCurrency;
  payoutCurrency: DealCurrency;
  /** Stamped at creation from the parties' shared mode; never changes. Secure deals show a "Privé" badge. */
  privacy: Mode;
  /** The one rail the deal funds and pays on, stamped at creation. */
  rail: Rail;
  /** Fiat deals: the ISO 4217 currency. A deal in BTC: `BTC`. Any other crypto deal: none. */
  currency?: string | null;
  /** Public crypto deals: the rails network the money comes in and goes out on. */
  chain?: string | null;
  buyerBankAccountId?: string | null;
  sellerBankAccountId?: string | null;
  buyerRefundWallet?: string | null;
  sellerPayoutWallet?: string | null;
  bufferAmount?: string;
  bufferUsed?: string;
  feeBps: number;
  feeAmount?: string;
  /** A back-to-back sale: the part of feeBps that is the back-to-back fee, and its amount (`feeAmount` is then the base fee only). */
  b2bFeeBps?: number;
  b2bFeeAmount?: string;
  /** 'SALE' on a back-to-back sale, 'PURCHASE' on a purchase deal. */
  b2bRole?: 'SALE' | 'PURCHASE' | null;
  /** The end buyer is told their sale is back-to-back; the other side of the pair stays hidden from them. */
  backToBack?: boolean;
  b2b?: B2bSaleView | B2bPurchaseView;
  fundedAmount?: string;
  buyerTotalDue?: string;
  /** Deal loans: shown to the buyer and SettlX only. buyerTotalDue is then what the buyer brings. */
  dealTotalDue?: string;
  loanFinanced?: string;
  /**
   * Where the platform fee comes from, which decides what `buyerTotalDue` is
   * made of. `BUFFER_AT_COMPLETION`: the fee is paid out of the 10% guaranty
   * fund, so the buyer sends invoice + fund. `ADDED_AT_FUNDING`: a deal on the
   * older pooled buffer, where the fee was added on top.
   */
  feeSource?: 'BUFFER_AT_COMPLETION' | 'ADDED_AT_FUNDING';
  sellerPayout?: string;
  assetDescription?: string;
  productType?: string;
  destinationPort?: string;
  lcMode?: boolean;
  escrowContractId?: string;
  refundDeadline?: string;
  buyerCountry?: string;
  sellerCountry?: string;
  governingLawCountry?: string;
  incoterm?: string;
  hsCode?: string | null;
  originCountry?: string | null;
  destinationCountry?: string | null;
  createdAt?: string;
  proposedAt?: string | null;
  sellerAcceptedAt?: string | null;
  activatedAt?: string | null;
  completedAt?: string | null;
  /** Operators: the parties' verified names. */
  buyerName?: string | null;
  sellerName?: string | null;
  /** To the party who invited the other: their invitation, while it waits for them to register. */
  counterpartyInvite?: WaitingInvite;
}

export const INCOTERMS = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'] as const;
export type Incoterm = (typeof INCOTERMS)[number];

// Kept in sync with services/deal-engine/src/jurisdictions.ts — used to let the
// buyer declare their own country and preview the governing-law choice before
// submitting. The server resolves the seller's country independently from the
// seller's own contact record (never trusts this list for the seller side).
export const COUNTRIES: Array<{ code: string; en: string; fr: string }> = [
  { code: 'FR', en: 'France', fr: 'France' },
  { code: 'IN', en: 'India', fr: 'Inde' },
  { code: 'US', en: 'United States', fr: 'États-Unis' },
  { code: 'GB', en: 'United Kingdom', fr: 'Royaume-Uni' },
  { code: 'DE', en: 'Germany', fr: 'Allemagne' },
  { code: 'ES', en: 'Spain', fr: 'Espagne' },
  { code: 'IT', en: 'Italy', fr: 'Italie' },
  { code: 'NL', en: 'Netherlands', fr: 'Pays-Bas' },
  { code: 'BE', en: 'Belgium', fr: 'Belgique' },
  { code: 'CH', en: 'Switzerland', fr: 'Suisse' },
  { code: 'CN', en: 'China', fr: 'Chine' },
  { code: 'AE', en: 'United Arab Emirates', fr: 'Émirats arabes unis' },
  { code: 'SA', en: 'Saudi Arabia', fr: 'Arabie saoudite' },
  { code: 'ZA', en: 'South Africa', fr: 'Afrique du Sud' },
  { code: 'NG', en: 'Nigeria', fr: 'Nigeria' },
  { code: 'MA', en: 'Morocco', fr: 'Maroc' },
  { code: 'EG', en: 'Egypt', fr: 'Égypte' },
  { code: 'BR', en: 'Brazil', fr: 'Brésil' },
  { code: 'SG', en: 'Singapore', fr: 'Singapour' },
  { code: 'JP', en: 'Japan', fr: 'Japon' },
  { code: 'CA', en: 'Canada', fr: 'Canada' },
  { code: 'AU', en: 'Australia', fr: 'Australie' },
  { code: 'SN', en: 'Senegal', fr: 'Sénégal' },
  { code: 'CI', en: "Côte d'Ivoire", fr: "Côte d'Ivoire" },
  { code: 'ML', en: 'Mali', fr: 'Mali' },
  { code: 'BF', en: 'Burkina Faso', fr: 'Burkina Faso' },
  { code: 'CM', en: 'Cameroon', fr: 'Cameroun' },
  { code: 'GA', en: 'Gabon', fr: 'Gabon' },
  { code: 'CD', en: 'DR Congo', fr: 'RD Congo' },
];

export interface MissionPhoto { id: string; filename: string; sha256: string; size: number; at: string; lat?: number; lng?: number }
export interface Mission {
  id: string; dealId: string; milestoneId: string; controllerId: string;
  assignmentScore: number;
  status: 'ASSIGNED' | 'ACCEPTED' | 'SUBMITTED' | 'PAID' | 'DECLINED';
  lcVerified: boolean; deliveryNoteVerified: boolean; contentsMatch: boolean;
  notes?: string; photos: MissionPhoto[];
  buyerRating?: number; sellerRating?: number;
  feeAmount?: string; paidTxHash?: string;
  assignedAt: string; acceptedAt?: string; submittedAt?: string; paidAt?: string;
  declinedBy?: string[];
  controllerName?: string;
  deal?: {
    reference: string; state: string; assetDescription?: string;
    productType?: string; destinationPort?: string; lcMode?: boolean;
    totalAmount?: string; payoutCurrency?: string; privacy?: Mode;
  } | null;
  milestone?: { seq: number; title: string; pct: number; state: string } | null;
}
export interface ControllerProfile {
  userId: string; homePorts: string[]; zones: string[]; productTypes: string[];
  rating: string; trustScore: number; missionsCompleted: number; missionFee: string; status: string;
}

export interface Proposal {
  kind: 'RELEASE' | 'REFUND' | 'FINALISE';
  status: 'NONE' | 'PROPOSED' | 'EXECUTED' | 'CANCELLED';
  approvals: Array<{ approver: string; at: string; rationale?: string }>;
  threshold: number;
  signaturesCollected: number;
  txHash?: string;
  state?: string;
  sellerPayout?: string;
  refundedAmount?: string;
}

export interface InspectionResult {
  state: string;
  invoiceFunded: string;
  feeCollected: string;
  fundTxHash?: string;
  swapTxHash?: string;
  feeTxHash?: string;
  swapRate?: number;
  swapSourceMax?: string;
}

export interface BankDetails {
  beneficiary: string; iban: string; bic: string; bankName: string;
}
export interface BankTransferRequest {
  id: string; userId: string; reference: string; amount: string; currency: Currency;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED'; note?: string | null;
  reviewedBy?: string | null; reviewedAt?: string | null; reviewNote?: string | null;
  mintTxHash?: string | null; createdAt: string;
  /** Set on rows from the old deal path only, which are no longer confirmed: an account top-up has none. */
  dealId?: string | null;
  direction: 'DEPOSIT' | 'PAYOUT';
}

/*
 * Public fiat deals (platform modes part C). Bank amounts are two-decimal
 * strings (whole cents); token amounts are at the mirror token's precision.
 */

/** Why a party's stamped bank account cannot be paid now. */
export type BankAccountProblem = 'MISSING' | 'NOT_OWNER' | 'UNVERIFIED' | 'WRONG_CURRENCY';
export type WireOrderStatus = 'QUEUED' | 'SENT' | 'RETURNED' | 'HELD';
export type WireOrderReason = 'OVERPAYMENT' | 'BUFFER' | 'REFUND';
/** A wire order out of a deal, as the deal page shows it. */
export interface DealWireOrder {
  id: string; party: 'SELLER' | 'BUYER'; purpose: 'PAYOUT' | 'REFUND';
  /** A refund's: over-payment, unused buffer, or the refund itself. */
  reason: WireOrderReason | null;
  milestoneSeq: number | null;
  /** Token precision. */
  gross: string; fee: string;
  /** What the bank sends: whole cents. */
  net: string;
  status: WireOrderStatus;
  /** Why a HELD order waits: the account to be verified again, or the wire came back. */
  heldReason: 'ACCOUNT' | 'RETURNED' | null;
  bankRef: string | null; sentDate: string | null;
  /** Under a cent once 0.2% is taken: never wired, kept as fee. */
  keptAsFee: boolean;
  createdAt: string;
}
/** GET /v1/deals/:id/wire: where the buyer wires, what arrived, what goes out. */
export interface DealWire {
  currency: string;
  transferFeeBps: number;
  /** The bank's custody account the buyer wires to. */
  bank: { name: string; accountHolder: string; accountNumber: string; bic: string | null; bankName: string | null };
  /** The wire the buyer opened, or null before they have. */
  expected: { id: string; reference: string; amount: string; buyerSentAt: string | null; createdAt: string } | null;
  /** Token precision: what the deal needs, what arrived (issued), what is missing. */
  needed: string; received: string; missing: string;
  /** What is missing as a wire, in cents rounded up (the 0.2% included). */
  missingWire: string;
  arrivals: Array<{ id: string; amount: string; issued: string | null; valueDate: string; bankRef: string; issuedAt: string | null; createdAt: string }>;
  orders: DealWireOrder[];
  /** Money that waits for a party's bank account; each party sees only its own. */
  waitingForBankAccount: Array<{ party: 'SELLER' | 'BUYER'; problem: BankAccountProblem }>;
}
/** A wire order as the bank desk shows it. The destination is empty while its account cannot be paid. */
export interface DeskWireOrder {
  id: string; dealId: string; dealReference: string; bankCode: string; currency: string;
  party: 'SELLER' | 'BUYER'; purpose: 'PAYOUT' | 'REFUND'; reason: WireOrderReason | null;
  milestoneSeq: number | null;
  /** Whole cents; null when SecureX cannot be read now. */
  net: string | null;
  status: WireOrderStatus; heldReason: 'ACCOUNT' | 'RETURNED' | null;
  bankRef: string | null; sentDate: string | null;
  /** What the bank writes on the wire. */
  wireReference: string;
  destination: { holderName: string; accountNumber: string; bic: string | null; bankName: string | null };
  createdAt: string;
}
/** One bank's and currency's line of the backing check. */
export interface BackingRow {
  bankId: string; bankCode: string; currency: string; token: string | null;
  /** Token precision; null when SecureX cannot be read now. */
  tokensInCirculation: string | null;
  /** What the custody account should hold now, to the cent; null when SecureX cannot be read now. */
  expectedNow: string | null;
  unavailable?: true;
  /** The last report, with what the account was expected to hold when it was made. */
  reported: { balance: string; asOf: string; reportedAt: string; expected: string } | null;
  /** Reported balance less what was expected when reported; null without a report. */
  difference: string | null;
}
export interface DeskExpectedWire {
  id: string; dealId: string; dealReference: string; bankCode: string; currency: string;
  reference: string; amount: string; received: string; missing: string;
  buyerName: string; buyerSentAt: string | null; dealState: string; createdAt: string;
}
export interface DeskArrival {
  id: string; bankCode: string; dealReference: string | null; currency: string;
  amount: string; valueDate: string; bankRef: string;
  status: 'CONFIRMED' | 'UNMATCHED' | 'RETURNED'; issuedAt: string | null; note: string | null; createdAt: string;
}
/** GET /v1/bank/desk. `actsFor` is null for SettlX: it sees every bank and acts for none. */
export interface BankDesk {
  actsFor: { bankId: string; code: string; name: string } | null;
  expected: DeskExpectedWire[];
  arrivals: DeskArrival[];
  orders: DeskWireOrder[];
  backing: BackingRow[];
}
/** A listed currency as SettlX sees it. */
export interface AdminCurrency {
  code: string; bankId: string; bankCode: string | null; bankName: string | null;
  /** Its mirror token, or null until `npm run fiat:token -- <code>` deploys it. */
  token: string | null;
  /** A new deal may be in it: listed, its token deployed and its bank active. */
  offered: boolean;
}
export interface BankPartnerRef { id: string; code: string; name: string; active: boolean }

export interface Contact {
  id: string;
  userId: string;
  name: string;
  role: 'BUYER' | 'SELLER' | 'BOTH' | 'INSPECTOR';
  publicKey: string;
  country?: string;
  ratingSum: number;
  ratingCount: number;
  // Product categories this seller trades in (same codes as Deal.productType,
  // e.g. ["AGRI"]). Empty means unspecified — treat as matching any category,
  // not as matching none.
  productTypes: string[];
  /** The contact's platform mode, or null for a directory entry with no customer account. */
  mode?: Mode | null;
  rails?: Rails | null;
  /** False for an invited seller who has not registered yet. */
  registered?: false;
  /** Invited by me for secure dealing, and SettlX has not made them secure yet. */
  pendingSecure?: boolean;
  /** My own invitation of this person, still waiting for them to register (only on the inviter's own invitees). */
  invite?: WaitingInvite;
}

/**
 * An invitation still waiting for the invitee to register, as its inviter sees it (on the deal page as the deal's
 * `counterpartyInvite`, and on the contact). `resendAvailableAt` is set while a resend is left but not yet allowed.
 */
export interface WaitingInvite { status: 'PENDING' | 'EXPIRED'; resendsLeft: number; resendAvailableAt?: string }
export type InviteRole = 'SELLER' | 'BUYER';
/** What the counterparty picker's email lookup answers. A refusal is the 409 COUNTERPARTY_NOT_INVITABLE. */
export type CounterpartyLookup = { kind: 'contact'; contact: Contact } | { kind: 'invitable' };

export interface Person {
  userId: string; name: string; role: string; country?: string | null;
  publicKey: string; ratingSum: number; ratingCount: number;
  productTypes: string[];
  email: string | null; createdAt: string;
  mode: Mode | null;
}
export interface CreatedPerson {
  userId: string; email: string; publicKey: string; password: string;
}
export interface ImportResult {
  total: number; created: number; failed: number;
  results: Array<{ row: number; email?: string; status: 'created' | 'error'; password?: string; error?: string }>;
}

export interface Milestone {
  id: string; seq: number; title: string; description?: string;
  pct: number; state: string; trancheAmount?: string; txHash?: string;
  disputeReason?: string | null; disputedAt?: string | null; releasedAt?: string | null;
}

// ---- Inspections ordered through Outspection (services/deal-engine/src/inspections/routes.ts)
export interface InspectionOfferView {
  id: string; orderId: string; company: string; providerRef: string | null; price: string; currency: string;
  includes: string | null; excludes: string | null; proposedDate: string | null; accreditation: string | null;
  rating: string | null; validUntil: string | null; status: InspectionOfferStatus; createdAt: string;
}
export interface InspectionResultView {
  id: string; criterion: string; measured: string; limit: string | null; ok: boolean; comment: string | null;
}
export interface InspectionFileView {
  id: string; kind: InspectionFileKind; filename: string; sha256: string; version: number; uploadedBy: string; createdAt: string;
}
export interface InspectionOrderCore {
  id: string; dealId: string; milestoneSeq: number; provider: 'manual' | 'outspection'; externalRef: string | null;
  status: InspectionOrderStatus; acceptedOfferId: string | null; feeAmount: string | null; chargeSlot: number;
  chargeTx: string | null; chargeAttemptAt: string | null; scheduledFor: string | null; verdict: InspectionVerdict | null;
  conditionalAcceptedAt: string | null; cancellationFee: string | null; reinspectionOf: string | null;
  /** What a cancellation after acceptance left owing the buyer, and SettlX's payment of it. */
  refundDue: string | null; refundPaidAt: string | null; refundRef: string | null;
  createdAt: string; updatedAt: string;
  /** Whom the order waits on: SettlX's operator or the buyer; null when nobody. */
  nextActor: 'OPERATOR' | 'BUYER' | null;
}
export interface InspectionOrderView extends InspectionOrderCore {
  offers: InspectionOfferView[]; results: InspectionResultView[]; files: InspectionFileView[];
}
export interface InspectionMilestoneView {
  seq: number; title: string; state: string; scopes: InspectionScope[]; criteria: InspectionCriterion[];
  goods: InspectionGoods | null;
  site: InspectionSite | null; window: InspectionWindow | null; waivedAt: string | null; siteMissing: boolean;
}
export interface DealInspections { currency: string; milestones: InspectionMilestoneView[]; orders: InspectionOrderView[] }
export interface InspectionInboxItem {
  dealId: string; reference: string; seq: number; kind: 'SITE_MISSING' | 'OFFERS_READY' | 'REPORT_PUBLISHED';
  orderId: string | null; verdict: InspectionVerdict | null;
}
export interface InspectionQueueRow extends InspectionOrderCore { dealReference: string; milestoneTitle: string }
export interface InspectionOrderDetail {
  order: InspectionOrderView;
  /** A chain read found the live order's charge nonce spent paying someone else: SettlX can settle it (settleForeignInspectionCharge). Never the payee. */
  foreignPayee: boolean;
  deal: { id: string; reference: string; state: string; currency: string };
  milestone: InspectionMilestoneView;
  summary: { fields: Array<{ label: string; value: string }>; text: string };
}
export interface InspectionOfferInput {
  company: string; price: string; currency: string; providerRef: string | null; proposedDate: string | null;
  validUntil: string | null; accreditation: string | null; rating: string | null; includes: string | null; excludes: string | null;
}
// ---- The guaranty fund of a live SecureX deal, and the buyer's top-ups (server: /v1/deals/:id/securex/top-ups)
// VOID is terminal: the deal stopped accepting top-ups; what was taken and never delivered is back in the buyer's account.
export interface FundTopUp {
  id: string; seq: number; amount: string; status: 'SIGNED' | 'DONE' | 'UNCONFIRMED' | 'FAILED' | 'VOID';
  source: string | null; txHash: string | null; createdAt: string;
}
export interface FundTopUps { left: string | null; topUps: FundTopUp[] }

export type LoanStatus = 'REQUESTED' | 'OFFERED' | 'DECLINED' | 'ACCEPTED' | 'DISBURSED' | 'REPAID' | 'OVERDUE' | 'WRITTEN_OFF' | 'CANCELLED';
export interface LoanRepaymentView {
  id: string; amount: string; interestPart: string; principalPart: string; excess: string;
  source: 'ACCOUNT' | 'DEAL_RETURN' | 'DEPOSIT' | 'PUBLIC_RETURN'; transfer: string; tx: string | null; createdAt: string;
}
/** A SettlX loan on a deal (deal loans): amounts in the token's units. */
export interface LoanView {
  id: string; dealId: string; borrowerId: string; status: LoanStatus; currency: string;
  requestedAmount: string; principal: string | null; aprBps: number | null; termDays: number; interestAtTerm: string | null;
  requestedAt: string; offeredAt: string | null; acceptedAt: string | null; disbursedAt: string | null; dueAt: string | null;
  closedAt: string | null; disburseTx: string | null;
  principalUnpaid: string; interestUnpaid: string; owed: string; interestPaid: string;
  repayments: LoanRepaymentView[]; note: string | null;
}
/** A loan in SettlX's queue: the view plus the deal's reference and the borrower's name. */
export interface AdminLoanRow extends LoanView { dealReference: string | null; borrowerName: string | null }
export interface LendingOverview {
  enabled: boolean; devnet: boolean; lenderAddress: string | null; lenderBalance: string;
  outstandingPrincipal: string; interestEarned: string; acceptedPrincipal: string; depositExcess: string;
}
export type LendingKey = 'loanMaxPct' | 'loanMaxTermDays';
export interface LendingSettings { loanMaxPct: number; loanMaxTermDays: number; bounds: Record<LendingKey, { min: number; max: number }> }
export interface LoanDeposit {
  id: string; network: string | null; address: string; amount: string; fee: string; net: string; status: string;
  receiveAddress?: string | null; escrow?: string; credited?: string;
}
export interface DealFinancing {
  enabled: boolean; canRequest: boolean; maxAmount: string; maxPct: number; maxTermDays: number;
  networks: string[]; devnet: boolean; loan: LoanView | null; deposits: LoanDeposit[];
}
type SignablePayload = { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> };
export interface TopUpSignPayload {
  seq: number; retry: boolean; amount: string; decimals: number; permitDeadline: string | number; permit: SignablePayload; topUp: SignablePayload;
}
export interface DealDocument {
  id: string; filename: string; sha256: string; uploadedBy: string; uploadedAt: string;
}

export type OfficialDocType =
  | 'PURCHASE_CONTRACT' | 'LETTER_OF_CREDIT' | 'DEPOSIT_CERTIFICATE'
  | 'PROFORMA_INVOICE' | 'COMMERCIAL_INVOICE' | 'DELIVERY_NOTE' | 'PACKING_LIST'
  | 'CERTIFICATE_OF_ORIGIN' | 'INSURANCE_CERTIFICATE' | 'CONTRACT_AMENDMENT';

export interface Amendment {
  id: string; dealId: string; seq: number; description: string;
  proposedBy: 'BUYER' | 'SELLER'; status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED';
  createdAt: string; respondedAt?: string;
}

export interface DocumentTemplate {
  id: string; docType: OfficialDocType; countryCode: string | null; label: string;
  extraClauseText: string | null; extraFields: Array<{ label: string; value: string }>;
  referenceFilename: string | null; referenceSha256: string | null; referenceTextPreview: string | null;
  createdBy: string; updatedBy: string | null; createdAt: string; updatedAt: string;
}
export interface GeneratedDocument {
  id: string; docType: OfficialDocType; lang: 'en' | 'fr';
  filename: string; sha256: string; generatedBy: string; createdAt: string;
}

export type Role = 'OPERATOR' | 'CUSTOMER';

/** A file posted as multipart; the refusal comes back with its body, like req's. */
async function uploadFile<T>(path: string, file: File): Promise<T> {
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch(`${BASE}${path}`, { method: 'POST', credentials: 'include', body: fd });
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    const err = new Error(data?.error ?? `HTTP ${res.status}`);
    (err as any).status = res.status;
    (err as any).body = data;
    throw err;
  }
  return data as T;
}

/**
 * A stored document, for a SettlX reviewer. Returned as a Blob so it can be
 * shown from memory and dropped when the viewer closes: it is never written
 * to disk or to the browser cache (the server sends no-store too). Every call
 * is an audited viewing on the server.
 */
async function fetchDocument(path: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { credentials: 'include', cache: 'no-store' });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => undefined);
    if (res.status === 401) reportUnauthorized(path, data?.code);
    const err = new Error(data?.error ?? `HTTP ${res.status}`);
    (err as any).status = res.status;
    (err as any).body = data;
    throw err;
  }
  return res.blob();
}

export type CompanyDocumentKind = 'REGISTRY_EXTRACT' | 'ARTICLES' | 'OWNERSHIP';
export interface KybPersonInput {
  id?: string;
  isOwner: boolean; isDirector: boolean; sharePct: number | null;
  legalName: string; dateOfBirth: string; nationality: string;
  documentType: 'passport' | 'national_id'; documentNumber?: string;
}

export const api = {
  // auth
  login: (email: string, password: string) =>
    req<Session | MfaChallenge>('POST', '/v1/auth/login', { email, password }),
  // Second factor at login — either a TOTP code or a break-glass recovery
  // code, never both. Returns a full Session once satisfied.
  mfaVerify: (mfaToken: string, codeOrRecovery: { code: string } | { recoveryCode: string }) =>
    req<Session>('POST', '/v1/auth/mfa/verify', { mfaToken, ...codeOrRecovery }),
  mfaStatus: () => req<MfaStatus>('GET', '/v1/auth/mfa/status'),

  // The passkey half of the SECOND FACTOR AT LOGIN. Without these an account
  // whose only factor is a passkey reaches a screen asking for a six-digit
  // code it can never produce, and its recovery codes become the only way
  // back in -- which is a lockout with extra steps.
  mfaWebAuthnLoginBegin: (mfaToken: string) =>
    req<AssertionOptionsJSON>('POST', '/v1/auth/mfa/webauthn/login/begin', { mfaToken }),
  mfaWebAuthnLoginComplete: (mfaToken: string, challenge: string, response: unknown) =>
    req<Session>('POST', '/v1/auth/mfa/webauthn/login/complete', { mfaToken, challenge, response }),
  // Secret is round-tripped by the caller (begin → complete) rather than
  // stored server-side mid-enrollment — see mfa.ts: an unconfirmed factor
  // would be a lockout nobody can satisfy.
  mfaTotpBegin: () => req<{ secret: string; otpauthUrl: string }>('POST', '/v1/auth/mfa/totp/begin', {}),
  mfaTotpComplete: (secret: string, code: string, label?: string) =>
    req<{ enrolled: boolean; recoveryCodes: string[] }>('POST', '/v1/auth/mfa/totp/complete', { secret, code, label }),
  mfaRecoveryCodes: () => req<{ recoveryCodes: string[] }>('POST', '/v1/auth/mfa/recovery-codes', {}),
  /**
   * Remove a second factor, proving it with the current password OR a passkey.
   *
   * The server accepts either and requires one: stripping the victim's
   * passkey is how a stolen session makes itself durable, and the session
   * cookie alone is exactly what the thief has.
   */
  mfaRemoveFactor: (factorId: string, proof: {
    currentPassword?: string;
    stepUp?: { challenge: string; response: unknown };
  }) => req<{ removed: boolean; factorsRemaining: number }>(
    'DELETE', `/v1/auth/mfa/factors/${factorId}`, proof),

  // Passkeys. Same begin/complete shape as TOTP, and for the same reason:
  // the challenge is round-tripped by the caller so the server never holds a
  // half-finished enrollment.
  mfaWebAuthnRegisterBegin: () =>
    req<RegistrationOptionsJSON>('POST', '/v1/auth/mfa/webauthn/register/begin', {}),
  mfaWebAuthnRegisterComplete: (challenge: string, response: unknown, label?: string) =>
    req<{ enrolled: boolean; factorId: string; recoveryCodes?: string[] }>(
      'POST', '/v1/auth/mfa/webauthn/register/complete', { challenge, response, label }),

  /**
   * Begin a step-up assertion for one specific action.
   *
   * The operation is sent, not a free-text description: the server computes
   * the action string the challenge is bound to from the same function the
   * verifier uses, so an assertion collected for one action cannot satisfy
   * another.
   */
  mfaStepUpBegin: (operation: StepUpOperation) =>
    req<AssertionOptionsJSON>('POST', '/v1/auth/mfa/step-up/begin', { operation }),

  /**
   * Change your own password, proving it with ONE of two factors.
   *
   * The server accepts either and requires one — see the route. Sending
   * neither is a 401 carrying `code: 'REAUTH_REQUIRED'`, which is a prompt
   * to collect a factor rather than an error to display.
   */
  changePassword: (input: {
    newPassword: string;
    currentPassword?: string;
    stepUp?: { challenge: string; response: unknown };
  }) => req<{ ok: true }>('POST', '/v1/auth/password', input),
  // Returns a Session exactly as `login` does — the account is signed in on
  // creation, so the caller needs no second round trip.
  register: (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER'; rails: Rails }) =>
    req<Session>('POST', '/v1/auth/register', input),
  logout: () => req<{ ok: boolean }>('POST', '/v1/auth/logout'),
  me: () => req<Session>('GET', '/v1/auth/me'),

  // --- KYC ---
  kycMe: () => req<any>('GET', '/v1/kyc/me'),
  submitKyc: (input: {
    legalName: string; companyName: string; registrationNumber: string; companyCountry: string; lei?: string;
    dateOfBirth?: string; countryCode: string; documentType: string; documentNumber?: string;
  }) => req<{ status: string; tier: number }>('POST', '/v1/kyc', input),
  // --- KYB: the company's documents, owners and directors
  uploadCompanyDocument: (file: File, kind: CompanyDocumentKind) =>
    uploadFile<{ uploaded: boolean; kind: CompanyDocumentKind }>(`/v1/kyc/company-document?kind=${kind}`, file),
  saveKybPerson: (p: KybPersonInput) => req<{ id: string }>('POST', '/v1/kyc/people', p),
  deleteKybPerson: (id: string) => req<{ removed: boolean }>('DELETE', `/v1/kyc/people/${encodeURIComponent(id)}`),
  uploadKybPersonDocument: (id: string, file: File, side: 'front' | 'back' = 'front') =>
    uploadFile<{ uploaded: boolean }>(`/v1/kyc/people/${encodeURIComponent(id)}/document${side === 'back' ? '?side=back' : ''}`, file),
  declareOwners: (declared: boolean) => req<{ declared: boolean }>('POST', '/v1/kyc/owners-declaration', { declared }),
  /** For SettlX reviewers: audited viewings, like kycDocument. */
  kybCompanyDocument: (submissionId: string, kind: CompanyDocumentKind) =>
    fetchDocument(`/v1/kyc/${encodeURIComponent(submissionId)}/company-document?kind=${kind}`),
  kybPersonDocument: (personId: string, side: 'front' | 'back' = 'front') =>
    fetchDocument(`/v1/kyc/people/${encodeURIComponent(personId)}/document${side === 'back' ? '?side=back' : ''}`),
  recheckRegistry: (submissionId: string) => req<unknown>('POST', `/v1/kyc/${encodeURIComponent(submissionId)}/registry`),
  recheckKybPerson: (personId: string) => req<{ state: 'running' }>('POST', `/v1/kyc/people/${encodeURIComponent(personId)}/check`),
  pepStatus: () => req<{ enabled: boolean; ready: boolean; stale: boolean; fetchedAt: string | null; entries: number; lastError: string | null }>(
    'GET', '/v1/kyc/pep'),
  listKyc: (status?: string) =>
    req<any[]>('GET', `/v1/kyc${status ? `?status=${status}` : ''}`),
  decideKyc: (id: string, decision: 'APPROVE' | 'REJECT', note?: string) =>
    req<{ status: string; tier: number }>('POST', `/v1/kyc/${id}/decision`, { decision, note }),
  /** `side` is 'back' for the reverse of an ID card, where its MRZ is printed. */
  uploadKycDocument: (file: File, side: 'front' | 'back' = 'front') =>
    uploadFile<{ uploaded: boolean; sha256: string }>(`/v1/kyc/document${side === 'back' ? '?side=back' : ''}`, file),
  /** The applicant's ID scan or selfie, for a SettlX reviewer (see fetchDocument). */
  kycDocument: (submissionId: string, side: 'front' | 'back' | 'selfie' = 'front'): Promise<Blob> =>
    fetchDocument(`/v1/kyc/${encodeURIComponent(submissionId)}/document${side === 'front' ? '' : `?side=${side}`}`),
  // ---- SecureX: the parties' own signatures (see securex-sign.ts)
  /** Register the keys this browser derived for one deal; the post-quantum one with its proof of possession. */
  registerDealKey: (dealId: string, publicKeyJwk: unknown, pqProof?: string) =>
    req<{ id: string }>('POST', '/v1/signing-keys', { dealId, publicKeyJwk, ...(pqProof ? { pqProof } : {}) }),
  /** Whether a SecureX deal is hybrid (ML-DSA-65 as well as ECDSA), and the verifier it should name. */
  securexPq: (dealId: string) =>
    req<{ scheme: 2 | null; verifier: string | null }>('GET', `/v1/deals/${dealId}/securex/pq`),
  /** The exact message to sign for one step of a SecureX deal. */
  securexSignPayload: (dealId: string, action: string) =>
    req<{
      payload: { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> }; address: string; party: 'BUYER' | 'SELLER';
      /** Only for `rider`: the carve-out table the message hashes (payee, a release nonce and a base-unit amount per milestone, the token's decimals). */
      rider?: { payee: string; nonces: string[]; amounts: string[]; decimals: number };
    }>('GET', `/v1/deals/${dealId}/securex/sign/${action}`),
  // ---- Rails: real money onto a SecureX deal and back off it (RailsPanel.tsx)
  securexDeposits: (dealId: string) => req<DealFunding>('GET', `/v1/deals/${dealId}/securex/deposits`),
  openSecurexDeposit: (dealId: string, network: RailNetwork, amount?: string) =>
    req<RailDeposit>('POST', `/v1/deals/${dealId}/securex/deposits`, { network, amount }),
  /** Devnet only: the test asset's issuer pays the deposit, on Stellar testnet. */
  devnetPayDeposit: (dealId: string, depositId: string) =>
    req<{ txHash: string }>('POST', `/v1/deals/${dealId}/securex/deposits/${depositId}/devnet-pay`, {}),
  securexWithdrawals: (dealId: string) => req<DealWithdrawals>('GET', `/v1/deals/${dealId}/securex/withdrawals`),
  withdrawalSignPayload: (dealId: string, network: RailNetwork, amount: string, destination: string) =>
    req<WithdrawalTerms>('GET', `/v1/deals/${dealId}/securex/withdrawals/sign?network=${network}&amount=${encodeURIComponent(amount)}&destination=${encodeURIComponent(destination)}`),
  /** What to sign for a withdrawal of one or several legs. */
  withdrawalTerms: (dealId: string, legs: WithdrawalLeg[]) =>
    req<WithdrawalBatchTerms>('POST', `/v1/deals/${dealId}/securex/withdrawals/terms`, { legs }),
  requestWithdrawals: (dealId: string, body: { legs: WithdrawalLeg[]; permitDeadline: string; permitSignature: string; intentSignatures: string[]; destroySignature?: string }) =>
    req<{ ids: string[]; status: string }>('POST', `/v1/deals/${dealId}/securex/withdrawals`, body),
  requestWithdrawal: (dealId: string, body: { network: RailNetwork; amount: string; destination: string; permitDeadline: string; permitSignature: string; intentSignature: string; destroySignature?: string }) =>
    req<{ id: string; status: string }>('POST', `/v1/deals/${dealId}/securex/withdrawals`, body),
  /** Devnet only: a fresh Stellar testnet account that accepts the asset. */
  stellarTestAccount: () => req<{ account: string }>('POST', '/v1/rails/stellar/test-account', {}),
  /** The attestation that lets a closed deal be erased, to sign. */
  securexErasePayload: (dealId: string) => req<{ payload: TypedMessage }>('GET', `/v1/deals/${dealId}/securex/erase`),
  securexErase: (dealId: string, signature: string) => req<{ ok: boolean }>('POST', `/v1/deals/${dealId}/securex/erase`, { signature }),
  /** Operators: where each rail's reserves sit, and whether they cover what is owed. */
  railReserves: () => req<RailReserves[]>('GET', '/v1/rails/reserves'),
  /** Operators: replace a rail's vaults now (passkey). */
  rotateReserves: (network: string) => withStepUp<{ ok: boolean }>('POST', `/v1/rails/reserves/${network}/rotate`, {}),
  /** My own SecureX wallet's balance (the browser never reads the ledger itself). */
  securexMyBalance: () => req<Array<{ code: string; balance: string }>>('GET', '/v1/securex/my-balance'),
  /** My company's SecureX account: balance, movements, deposits and withdrawals. */
  account: () => req<SecurexAccount | PublicAccount>('GET', '/v1/account'),
  /** Bring money in: a deposit address on a chain, for the amount I will send. */
  openAccountDeposit: (network: RailNetwork, amount: string) => req<RailDeposit>('POST', '/v1/account/deposits', { network, amount }),
  /** The same tracker for a deposit made for a deal (the buyer of a public crypto deal). */
  dealDepositProgress: (dealId: string, depositId: string) =>
    req<DepositProgress>('GET', `/v1/deals/${dealId}/securex/deposits/${depositId}/progress`),
  depositProgress: (depositId: string) => req<DepositProgress>('GET', `/v1/account/deposits/${depositId}/progress`),
  accountDevnetTransfer: (depositId: string) => req<{ txHash: string }>('POST', `/v1/account/deposits/${depositId}/devnet-transfer`, {}),
  accountDevnetPay: (depositId: string) => req<{ txHash: string }>('POST', `/v1/account/deposits/${depositId}/devnet-pay`, {}),
  accountDevnetTopup: () => req<{ amount: string; txHash: string | null }>('POST', '/v1/account/devnet-topup', {}),
  accountWithdrawalLatest: () => req<WithdrawalLatest>('GET', '/v1/account/withdrawals/latest'),
  accountAvailability: () => req<AccountAvailability>('GET', '/v1/account/withdrawals'),
  /** Take money out, split over up to ten destinations on any chains (passkey). */
  accountWithdraw: (legs: WithdrawalLeg[]) => withStepUp<{ ids: string[]; status: string }>('POST', '/v1/account/withdrawals', { legs }),
  /** The one-time permit that returns what a deal pays me to my account. */
  /** `kind` says what the permit is for: a public crypto deal's PAYOUT (seller) or REFUND (buyer), else RETURN to my account. */
  returnPermit: (dealId: string) => req<{ needed: boolean; kind?: 'RETURN' | 'PAYOUT' | 'REFUND'; address?: string; deadline?: string; payload?: TypedMessage }>('GET', `/v1/deals/${dealId}/securex/return-permit`),
  sendReturnPermit: (dealId: string, signature: string, deadline: string) =>
    req<{ ok: boolean }>('POST', `/v1/deals/${dealId}/securex/return-permit`, { signature, deadline }),
  /** Operators: where every unit is across the bridges, and whether it reconciles. */
  bridgeMap: () => req<BridgeMap>('GET', '/v1/rails/map'),
  /** Operators: payouts that keep failing after their burn. */
  stuckPayouts: () => req<StuckPayout[]>('GET', '/v1/rails/withdrawals/stuck'),
  /** SettlX operators: Bitcoin payouts sent and not confirmed. */
  unconfirmedBitcoinPayouts: () => req<UnconfirmedPayout[]>('GET', '/v1/rails/bitcoin/unconfirmed'),
  /** SettlX operators: bitcoin that came too late or too small to be credited. */
  uncreditedBitcoin: () => req<UncreditedPayments>('GET', '/v1/rails/bitcoin/uncredited'),
  dealPayouts: (dealId: string) => req<DealPayouts>('GET', `/v1/deals/${dealId}/payouts`),
  retryPayout: (id: string) => req<{ ok: boolean }>('POST', `/v1/rails/withdrawals/${id}/retry`, {}),
  /** Give a stuck payout back to the account it came from (passkey). */
  returnPayout: (id: string) => withStepUp<{ ok: boolean; txHash: string | null }>('POST', `/v1/rails/withdrawals/${id}/return`, {}),
  /** SettlX operators, on the Bitcoin rail (passkey): give up a sweep the chain never saw, or a withdrawal's payment, unsigned or proven dead. */
  abandonBitcoinSweep: (sweepId: string) => withStepUp<BitcoinAbandon>('POST', `/v1/rails/bitcoin/sweeps/${sweepId}/abandon`, {}),
  abandonUnsignedBitcoinPayment: (redemptionRef: string) =>
    withStepUp<BitcoinAbandon>('POST', `/v1/rails/bitcoin/payments/${redemptionRef}/abandon-unsigned`, {}),
  abandonConflictedBitcoinPayment: (redemptionRef: string) =>
    withStepUp<BitcoinAbandon>('POST', `/v1/rails/bitcoin/payments/${redemptionRef}/abandon-conflicted`, {}),
  /** SettlX operators: open a deal's compliance record (reason + passkey; logged). */
  complianceRecord: (dealId: string, reason: string) => withStepUp<ComplianceRead>('POST', `/v1/compliance/deals/${dealId}`, { reason }),
  complianceAccess: (dealId?: string) => req<ComplianceAccess[]>('GET', `/v1/compliance/access${dealId ? `?dealId=${dealId}` : ''}`),
  /** An escrow record as SecureX holds it (see EscrowLookup). */
  securexEscrow: (escrowId: string) => req<{
    escrowId: string; state: string; purged: boolean; buyer: string; seller: string; platform: string;
    total: string; released: string; guarantyFund: string; fee: string; fundSpent: string;
  }>('GET', `/v1/securex/escrow/${escrowId}`),
  /** Devnet only: 5,000 test USDC for my own wallet, on a test chain whose token is SettlX's own. */
  testToken: (network: RailNetwork, address: string) =>
    req<{ txHash: string; amount: string }>('POST', `/v1/rails/${network}/test-token`, { address }),
  /** Opens a selfie check: the server picks the instructions and their order. */
  startLiveness: () => req<{ sessionId: string; challenges: Array<'straight' | 'turn_left' | 'turn_right'>; expiresAt: string }>(
    'POST', '/v1/kyc/liveness/start'),
  /** One photo per instruction, in order. The server decides; it says only whether to try again. */
  completeLiveness: async (sessionId: string, photos: Blob[]) => {
    const fd = new FormData();
    photos.forEach((p, i) => fd.append(`photo${i}`, p, `photo${i}.jpg`));
    let res: Response;
    try {
      res = await fetch(`${BASE}/v1/kyc/liveness/${encodeURIComponent(sessionId)}`, { method: 'POST', credentials: 'include', body: fd });
    } catch {
      throw new Error('Network error — check your connection and try again.');
    }
    const data = await res.json().catch(() => undefined);
    if (!res.ok) {
      if (res.status === 401) reportUnauthorized(`/v1/kyc/liveness/${sessionId}`, data?.code);
      const err = new Error(data?.error ?? `HTTP ${res.status}`);
      (err as any).status = res.status;
      (err as any).body = data;
      throw err;
    }
    return data as { passed: boolean; retry: 'no_face' | 'several_faces' | 'not_confirmed' | null };
  },
  /** Screens one application against the sanctions lists again, now. */
  screenKyc: (id: string) => req<unknown>('POST', `/v1/kyc/${id}/screen`),
  /** The sanctions lists in use and how old each one is. */
  sanctionsLists: () => req<{ ready: boolean; lists: Array<{ source: string; label: string; fetchedAt: string | null; entries: number; lastError: string | null }> }>(
    'GET', '/v1/kyc/sanctions/lists'),
  /** Re-runs the server's document check; the result lands on the queue row. */
  runKycCheck: (id: string) => req<{ state: 'running' }>('POST', `/v1/kyc/${id}/check`),
  eraseKyc: (id: string, reason: string) =>
    req<{ status: 'ERASED'; fileDeleted?: boolean }>('POST', `/v1/kyc/${id}/erase`, { reason }),

  // wallets
  provisionWallet: (userId: string) =>
    req<{ userId: string; publicKey: string }>('POST', '/v1/wallets/provision', { userId }),
  listDestinations: (userId: string) =>
    req<Array<{ address: string; label?: string; verified: boolean }>>('GET', `/v1/wallets/${userId}/destinations`),
  // Test currency only: the server refuses on any non-testnet network, so this
  // cannot mint something real regardless of what the UI does.
  demoMint: (userId: string, amount: string, currency: 'USDC' | 'EURC') =>
    req<{ minted: string; currency: string; txHash: string; explorer: string }>(
      'POST', `/v1/wallets/${userId}/demo-mint`, { amount, currency }),
  registerDestination: (userId: string, address: string, label?: string) =>
    withStepUp<{ userId: string; address: string }>('POST', `/v1/wallets/${userId}/destinations`, { address, label }),
  withdraw: (userId: string, destination: string, currency: Currency, amount: string) =>
    withStepUp<{ txHash: string; from: string; to: string; explorer: string }>('POST', `/v1/wallets/${userId}/withdraw`, { destination, currency, amount }),

  // bank transfers (manual-reconciliation funding rail)
  bankDetails: () => req<BankDetails>('GET', '/v1/transfers/bank/details'),
  requestBankTransfer: (b: { amount: string; currency: Currency; note?: string }) =>
    req<BankTransferRequest & { bankDetails: BankDetails }>('POST', '/v1/transfers/bank/request', b),
  myBankTransfers: () => req<BankTransferRequest[]>('GET', '/v1/transfers/bank/mine'),
  listBankTransfers: () => req<Array<BankTransferRequest & { requesterName: string }>>('GET', '/v1/transfers/bank'),
  confirmBankTransfer: (id: string, amount?: string, note?: string) =>
    withStepUp<BankTransferRequest & { explorer: string }>('POST', `/v1/transfers/bank/${id}/confirm`, { amount, note }),
  rejectBankTransfer: (id: string, reason?: string) =>
    req<BankTransferRequest>('POST', `/v1/transfers/bank/${id}/reject`, { reason }),

  // governance — approver now comes from the session, not the body
  proposeRelease: (id: string) =>
    req<Proposal>('POST', `/v1/deals/${id}/release/propose`, {}),
  cosignRelease: (id: string) =>
    withStepUp<Proposal>('POST', `/v1/deals/${id}/release/cosign`),
  // `signed` carries a party's SecureX signatures (securex-sign.ts); empty on Stellar.
  proposeRefund: (id: string, rationale?: string, signed: Record<string, unknown> = {}) =>
    req<Proposal>('POST', `/v1/deals/${id}/refund/propose`, { rationale, ...signed }),
  cosignRefund: (id: string, rationale?: string, signed: Record<string, unknown> = {}) =>
    withStepUp<Proposal>('POST', `/v1/deals/${id}/refund/cosign`, { rationale, ...signed }),
  proposal: (id: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE' = 'RELEASE') =>
  req<Proposal>('GET', `/v1/deals/${id}/proposal?kind=${kind}`),
  refundTimelock: (id: string) =>
    req<{ state: string; refundedAmount: string; txHash: string; explorer: string }>('POST', `/v1/deals/${id}/refund/timelock`),
  refundDeadlineStatus: (id: string) =>
    req<{ deadline: string | null; pastDeadline: boolean }>('GET', `/v1/deals/${id}/refund/deadline`),
  openProposals: () =>
    req<Array<{
      dealId: string; reference?: string; kind: 'RELEASE' | 'REFUND' | 'FINALISE'; state?: string; privacy?: Mode;
      totalAmount?: string; fundingCurrency?: string; payoutCurrency?: string;
      approvals: Array<{ approver: string; at: string }>; threshold: number; signaturesCollected: number;
    }>>('GET', '/v1/proposals'),
  contacts: () => req<Contact[]>('GET', '/v1/contacts'),
  setTerms: (id: string, b: { timelockWindowSecs?: number; inspectorId?: string; governingLawCountry?: string; incoterm?: Incoterm }) =>
    req<Deal>('POST', `/v1/deals/${id}/terms`, b),
  setMilestones: (id: string, ms: { seq: number; title: string; pct: number; inspection?: InspectionTerms | null }[]) =>
    req<{ ok: boolean }>('PUT', `/v1/deals/${id}/milestones`, { milestones: ms }),
  addDocument: (id: string, d: { filename: string; sha256: string }) =>
    req<{ ok: boolean }>('POST', `/v1/deals/${id}/documents`, d),

  // official documents (contract, LC, deposit certificate)
  generateDocument: (id: string, docType: OfficialDocType, lang: 'en' | 'fr', extra?: {
    milestoneSeq?: number; hsCode?: string; logisticsDetails?: string;
    originCountry?: string; tradeAgreement?: string;
    insurer?: string; policyNumber?: string; insuredValue?: string; coverageType?: string;
    amendmentId?: string;
  }) =>
    req<GeneratedDocument>('POST', `/v1/deals/${id}/documents/generate`, { docType, lang, ...extra }),
  listGeneratedDocuments: (id: string) =>
    req<GeneratedDocument[]>('GET', `/v1/deals/${id}/documents/generated`),

  // contract amendments
  proposeAmendment: (id: string, description: string) =>
    req<Amendment>('POST', `/v1/deals/${id}/amendments`, { description }),
  listAmendments: (id: string) =>
    req<Amendment[]>('GET', `/v1/deals/${id}/amendments`),
  acceptAmendment: (id: string, amendmentId: string) =>
    req<Amendment>('POST', `/v1/deals/${id}/amendments/${amendmentId}/accept`, {}),
  rejectAmendment: (id: string, amendmentId: string) =>
    req<Amendment>('POST', `/v1/deals/${id}/amendments/${amendmentId}/reject`, {}),

  // document templates (SettlX-maintained, per docType + optional country)
  listTemplates: () => req<DocumentTemplate[]>('GET', '/v1/document-templates'),
  getTemplate: (id: string) => req<DocumentTemplate>('GET', `/v1/document-templates/${id}`),
  saveTemplate: (b: {
    docType: OfficialDocType; countryCode?: string; label: string;
    extraClauseText?: string; extraFields?: Array<{ label: string; value: string }>;
  }) => req<DocumentTemplate>('POST', '/v1/document-templates', b),
  deleteTemplate: (id: string) => req<{ ok: boolean }>('DELETE', `/v1/document-templates/${id}`),
  uploadTemplateReferenceFile: async (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`${BASE}/v1/document-templates/${id}/reference-file`, {
      method: 'POST', credentials: 'include', body: fd,
    });
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    return data as { id: string; referenceFilename: string; referenceSha256: string; referenceTextPreview: string | null };
  },
  templateReferenceFileUrl: (id: string) => `${BASE}/v1/document-templates/${id}/reference-file`,
  previewTemplate: async (b: {
    docType: OfficialDocType; countryCode?: string; lang: 'en' | 'fr';
    extraClauseText?: string; extraFields?: Array<{ label: string; value: string }>;
  }): Promise<Blob> => {
    const res = await fetch(`${BASE}/v1/document-templates/preview`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => undefined);
      throw new Error(data?.error ?? `HTTP ${res.status}`);
    }
    return res.blob();
  },

  generatedDocumentUrl: (dealId: string, docId: string) =>
    `${BASE}/v1/deals/${dealId}/documents/generated/${docId}/download`,

  // --- Platform modes: my profile (rails, bank accounts) and the bank's currencies ---
  myProfile: () => req<MyProfile>('GET', '/v1/me/profile'),
  setMyRails: (rails: Rails) => req<MyProfile>('PUT', '/v1/me/rails', { rails }),
  /** Add a bank account, or change one of mine when `id` is given. A change clears its verification. */
  saveBankAccount: (input: BankAccountInput) => req<BankAccount>('POST', '/v1/me/bank-accounts', input),
  deleteBankAccount: (id: string) => req<void>('DELETE', `/v1/me/bank-accounts/${encodeURIComponent(id)}`),
  /** The currencies a new fiat deal may be in: listed, with a mirror token, at an active bank. */
  fiatCurrencies: () => req<string[]>('GET', '/v1/fiat-currencies'),
  /** Every listed currency: what a bank account may be in. */
  listedFiatCurrencies: () => req<string[]>('GET', '/v1/fiat-currencies?listed=1'),

  // --- Public fiat deals: the deal's wire (its parties and operators) ---
  dealWire: (dealId: string) => req<DealWire>('GET', `/v1/deals/${dealId}/wire`),
  /** The buyer opens the deal's expected wire. The refund permit may come with it, or be applied before. */
  openDealWire: (dealId: string, refundPermit?: { signature: string; deadline: string }) =>
    req<DealWire>('POST', `/v1/deals/${dealId}/wire`, refundPermit ? { refundPermit } : {}),
  wireSentByBuyer: (dealId: string) => req<DealWire>('POST', `/v1/deals/${dealId}/wire/sent`, {}),

  // --- The bank desk: a bank's operators act for their bank, SettlX only reads ---
  bankDesk: () => req<BankDesk>('GET', '/v1/bank/desk'),
  confirmArrival: (expectedId: string, b: { amount: string; valueDate: string; bankRef: string; note?: string }) =>
    withStepUp<DeskArrival>('POST', `/v1/bank/expected/${expectedId}/arrivals`, b),
  recordUnmatched: (b: { currency: string; amount: string; valueDate: string; bankRef: string; note?: string }) =>
    req<DeskArrival>('POST', '/v1/bank/arrivals/unmatched', b),
  arrivalReturned: (id: string) => req<DeskArrival>('POST', `/v1/bank/arrivals/${id}/returned`, {}),
  wireSent: (orderId: string, b: { bankRef: string; sentDate: string }) =>
    withStepUp<DeskWireOrder>('POST', `/v1/bank/wire-orders/${orderId}/sent`, b),
  wireReturned: (orderId: string) =>
    withStepUp<DeskWireOrder>('POST', `/v1/bank/wire-orders/${orderId}/returned`, {}),
  /** 503 with no code when SecureX cannot be read: nothing is recorded. */
  reportCustody: (b: { currency: string; balance: string; asOf: string }) =>
    req<{ backing: BackingRow[] }>('POST', '/v1/bank/custody', b),

  // admin — SettlX operator: one person's page, mode, bank-account checks, the bank's currencies
  adminPerson: (userId: string) => req<AdminPerson>('GET', `/v1/admin/people/${encodeURIComponent(userId)}`),
  setPersonMode: (userId: string, mode: Mode) =>
    req<AdminPerson>('PUT', `/v1/admin/people/${encodeURIComponent(userId)}/mode`, { mode }),
  /** SettlX: grant or revoke the trader status (step-up). TRADER_KYC_REQUIRED, TRADER_HAS_OPEN_PAIRS: 409. */
  setPersonTrader: (userId: string, trader: boolean) => withStepUp<AdminPerson>('PUT', `/v1/admin/people/${encodeURIComponent(userId)}/trader`, { trader }),
  /** SettlX: close a dispute on a purchase milestone (step-up); it goes back to its earlier state. */
  resolvePurchaseDispute: (dealId: string, seq: number) => withStepUp<{ seq: number; state: string }>('POST', `/v1/deals/${dealId}/milestones/${seq}/resolve`, {}),
  /** SettlX: record a sale release the escrow made whose bookkeeping failed (step-up), checked against the chain. */
  recordSaleRelease: (dealId: string, seq: number, txHash: string) =>
    withStepUp<{ seq: number; state: string }>('POST', `/v1/admin/deals/${dealId}/milestones/${seq}/record-release`, { txHash }),
  /**
   * Verify an account as the page showed it: `updatedAt` is the one the page
   * was given. Changed since: 409 BANK_ACCOUNT_CHANGED. Owner's KYC not
   * approved: 409 KYC_NOT_APPROVED.
   */
  verifyBankAccount: (id: string, updatedAt: string) =>
    req<BankAccount>('POST', `/v1/admin/bank-accounts/${encodeURIComponent(id)}/verify`, { updatedAt }),
  /** SettlX operators: the deal fees (basis points) and the fixed transfer fee. */
  adminFees: () => req<AdminFees>('GET', '/v1/admin/fees'),
  setAdminFee: (key: FeeKey, bps: number) => req<AdminFees>('PUT', '/v1/admin/fees', { key, bps }),
  /** Every listed currency with its bank and mirror token. */
  adminFiatCurrencies: () => req<AdminCurrency[]>('GET', '/v1/admin/fiat-currencies'),
  adminBanks: () => req<BankPartnerRef[]>('GET', '/v1/admin/banks'),
  /** The bank may be left out only when exactly one is active. */
  addFiatCurrency: (code: string, bankId?: string) =>
    req<AdminCurrency[]>('POST', '/v1/admin/fiat-currencies', bankId ? { code, bankId } : { code }),
  /** Move a currency to another bank: deals already made keep theirs. */
  setCurrencyBank: (code: string, bankId: string) =>
    req<AdminCurrency[]>('PUT', `/v1/admin/fiat-currencies/${encodeURIComponent(code)}/bank`, { bankId }),
  /** CURRENCY_IN_USE: it has a mirror token, or a live deal is in it. */
  removeFiatCurrency: (code: string) => req<AdminCurrency[]>('DELETE', `/v1/admin/fiat-currencies/${encodeURIComponent(code)}`),

  // admin — SettlX operator creates buyer/seller/inspector accounts
  listPeople: () => req<Person[]>('GET', '/v1/admin/people'),
  createPerson: (b: {
    email: string; name: string; party: 'BUYER' | 'SELLER' | 'INSPECTOR'; country?: string;
    homePorts?: string; zones?: string; productTypes?: string; missionFee?: string;
  }) => req<CreatedPerson>('POST', '/v1/admin/people', b),
  importPeopleCsv: async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`${BASE}/v1/admin/people/import`, { method: 'POST', credentials: 'include', body: fd });
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    return data as ImportResult;
  },
  /** Typing an email in the counterparty picker: COUNTERPARTY_NOT_INVITABLE (409) when it cannot be invited. */
  lookupCounterparty: (b: { email: string; role: InviteRole }) =>
    req<CounterpartyLookup>('POST', '/v1/counterparties/lookup', b),
  /**
   * Invite a SELLER (a buyer or a trader) or a BUYER (a trader only). No link: the invitation is emailed to the
   * invitee, now (`emailQueued`) or with the first deal naming them. devLink only when the engine captures mail (the
   * devnet). INVITE_RATE_LIMITED, ONLY_TRADERS_INVITE_BUYERS, COUNTERPARTY_NOT_INVITABLE, INVITE_RESEND_* on a re-invite.
   */
  inviteCounterparty: (b: { email: string; name: string; role: InviteRole; productTypes?: string[] }) =>
    req<{ userId: string; name: string; email: string; emailQueued: boolean; devLink?: string }>('POST', '/v1/counterparties/invite', b),
  /** A new link to the invitee by email, the old one void. INVITE_RESEND_TOO_SOON, INVITE_RESEND_LIMIT, INVITE_NOT_FOUND. */
  resendInvite: (userId: string) =>
    req<{ userId: string; emailQueued: boolean; expiresAt: string; resendsLeft: number; devLink?: string }>(
      'POST', `/v1/counterparties/invite/${encodeURIComponent(userId)}/resend`, {}),
  // The token goes in the body, never in a URL: a URL is logged by the servers it passes through.
  inviteInfo: (token: string) =>
    req<{ email: string; name: string; inviterName: string; role: InviteRole; dealRef?: string; cryptoOnly?: boolean }>(
      'POST', '/v1/counterparties/invite/view', { token }),
  /** The invitee sets a password and the rails and is signed in: the session as /v1/auth/register gives it, and the deal naming them. */
  acceptInvite: (b: { token: string; password: string; rails: Rails }) =>
    req<Session & { dealId?: string }>('POST', '/v1/counterparties/accept', b),
  // milestone & document reads
  getMilestones: (id: string) =>
    req<Milestone[]>('GET', `/v1/deals/${id}/milestones`),
  getDocuments: (id: string) =>
    req<DealDocument[]>('GET', `/v1/deals/${id}/documents`),

  // handshake
  submitDeal: (id: string) => req<Deal>('POST', `/v1/deals/${id}/submit`, {}),
  acceptDeal: (id: string, signed: Record<string, unknown> = {}) => req<Deal>('POST', `/v1/deals/${id}/accept`, signed),
  /** The trader signs the supplier's carve-out again on an accepted back-to-back sale not yet funded (signRider). */
  resignRider: (id: string, riderSignature: string) => req<{ ok: true }>('POST', `/v1/deals/${id}/rider`, { riderSignature }),
  /** A trader buys for a sale proposed to them: B2B_* refusals, TRADER_REQUIRED, CURRENCY_NOT_OFFERED (mode-refusal.ts b2bRefusal). */
  createPurchase: (saleId: string, b: { supplierId: string; assetDescription?: string; amounts: Array<{ seq: number; amount: string }> }) =>
    req<Deal>('POST', `/v1/deals/${saleId}/purchase`, b),
  /** New amounts for a purchase the supplier sent back to draft. */
  updatePurchase: (saleId: string, amounts: Array<{ seq: number; amount: string }>) => req<Deal>('PUT', `/v1/deals/${saleId}/purchase`, { amounts }),
  forwardDocument: (purchaseId: string, docId: string) => req<DealDocument>('POST', `/v1/deals/${purchaseId}/documents/${docId}/forward`, {}),
  /** The supplier accepts a purchase: no signature, only where they are paid. */
  acceptPurchase: (id: string, b: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string }) =>
    req<Deal>('POST', `/v1/deals/${id}/accept`, b),
  rejectDeal: (id: string) => req<Deal>('POST', `/v1/deals/${id}/reject`, {}),
  /**
   * Cancel a deal whose escrow is not funded yet: its buyer, or SettlX (with
   * a passkey). Refused with DEAL_NOT_CANCELLABLE once it is funded, and on
   * a public crypto deal with REFUND_PERMIT_REQUIRED until the buyer has
   * given the refund permit for what they deposited.
   */
  cancelDeal: (id: string) => withStepUp<Deal>('POST', `/v1/deals/${id}/cancel`, {}),

  // finalise governance (2-of-3)
  proposeFinalise: (id: string, signed: Record<string, unknown> = {}) =>
    req<Proposal>('POST', `/v1/deals/${id}/finalise/propose`, signed),
  cosignFinalise: (id: string, signed: Record<string, unknown> = {}) =>
    withStepUp<Proposal>('POST', `/v1/deals/${id}/finalise/cosign`, signed),
  // milestone lifecycle
  claimMilestone: (id: string, seq: number) =>
    req<{ ok: boolean; seq: number; state: string }>('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {}),
  acceptMilestone: (id: string, seq: number) =>
    req<{ ok: boolean; seq: number; state: string }>('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {}),
  disputeMilestone: (id: string, seq: number, reason: string) =>
    req<{ ok: boolean; seq: number; state: string }>('POST', `/v1/deals/${id}/milestones/${seq}/dispute`, { reason }),

  // milestone release governance (2-of-3)
  proposeMilestoneRelease: (id: string, seq: number, rationale?: string, signed: Record<string, unknown> = {}) =>
    req<Proposal>('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, { rationale, ...signed }),
  cosignMilestoneRelease: (id: string, seq: number, rationale?: string, signed: Record<string, unknown> = {}) =>
    withStepUp<Proposal>('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { rationale, ...signed }),
  milestoneProposal: (id: string, seq: number) =>
    req<Proposal>('GET', `/v1/deals/${id}/milestones/${seq}/proposal?kind=RELEASE`),

  // ---- Inspections: the parties' cards (DealDetail) and SettlX's console (Inspections.tsx)
  dealInspections: (dealId: string) => req<DealInspections>('GET', `/v1/deals/${dealId}/inspections`),
  setInspectionSite: (dealId: string, seq: number, site: InspectionSite, window: InspectionWindow) =>
    req<InspectionMilestoneView>('PUT', `/v1/deals/${dealId}/milestones/${seq}/inspection-site`, { site, window }),
  /** The guaranty-fund charge the buyer signs to accept an offer (securex-sign.ts signOfferFee). */
  inspectionOfferSignPayload: (dealId: string, orderId: string, offerId: string) =>
    req<{ payload: { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> }; address: string; price: string; decimals: number }>(
      'GET', `/v1/deals/${dealId}/inspections/orders/${orderId}/offers/${offerId}/sign`),
  acceptInspectionOffer: (dealId: string, orderId: string, offerId: string, signature: string) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/inspections/orders/${orderId}/offers/${offerId}/accept`, { signature }),
  acceptInspectionWithReserve: (dealId: string, orderId: string, note: string) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/inspections/orders/${orderId}/accept-with-reserve`, { note }),
  waiveInspection: (dealId: string, seq: number) =>
    req<{ ok: boolean }>('POST', `/v1/deals/${dealId}/milestones/${seq}/inspection/waive`, {}),
  reopenInspection: (dealId: string, seq: number) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/milestones/${seq}/inspection/reopen`, {}),
  /** A report, photo or certificate, held in memory as a Blob (see fetchDocument). */
  inspectionFile: (fileId: string): Promise<Blob> => fetchDocument(`/v1/inspections/files/${encodeURIComponent(fileId)}`),
  inspectionInbox: () => req<InspectionInboxItem[]>('GET', '/v1/inspections/inbox'),
  inspectionQueue: (all = false) => req<InspectionQueueRow[]>('GET', `/v1/inspections/queue${all ? '?all=1' : ''}`),
  inspectionOrder: (orderId: string) => req<InspectionOrderDetail>('GET', `/v1/inspections/orders/${orderId}`),
  markInspectionQuoting: (orderId: string, externalRef: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/quoting`, { externalRef }),
  addInspectionOffer: (orderId: string, offer: InspectionOfferInput) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/offers`, offer),
  scheduleInspection: (orderId: string, date: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/schedule`, { date }),
  uploadInspectionFile: (orderId: string, kind: InspectionFileKind, file: File) =>
    uploadFile<InspectionFileView>(`/v1/inspections/orders/${orderId}/files?kind=${kind}`, file),
  publishInspectionReport: (orderId: string, verdict: InspectionVerdict,
    results: Array<{ criterion: string; measured: string; ok: boolean; comment: string | null }>) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/report`, { verdict, results }),
  cancelInspection: (orderId: string, cancellationFee: string | null) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/cancel`, { cancellationFee }),
  closeInspection: (orderId: string) => req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/close`, {}),
  markInspectionRefundPaid: (orderId: string, reference: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/refund-paid`, { reference }),
  /** An accepted order whose fee charge was left unconfirmed: asks the chain again, never charges. */
  reconcileInspectionCharge: (orderId: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/reconcile-charge`, {}),
  /** An order whose charge nonce the parties spent paying someone else: cancelled owing nothing once the chain shows it. */
  settleForeignInspectionCharge: (orderId: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/settle-foreign-charge`, {}),
  /** SettlX: asks the chain about every guaranty-fund top-up left pending, across deals. */
  reconcileTopUps: () =>
    req<{ reconciled: Array<{ dealId: string; id: string; seq: number; outcome: string }> }>('POST', '/v1/admin/securex/top-ups/reconcile', {}),
  // ---- The guaranty fund (components/TopUpPanel.tsx)
  fundTopUps: (dealId: string) => req<FundTopUps>('GET', `/v1/deals/${dealId}/securex/top-ups`),
  topUpSignPayload: (dealId: string, amount: string) =>
    req<TopUpSignPayload>('GET', `/v1/deals/${dealId}/securex/top-ups/sign?amount=${encodeURIComponent(amount)}`),
  topUpFund: (dealId: string, body: { amount: string; seq: number; permitDeadline: number; permitSignature: string; topUpSignature: string }) =>
    req<{ txHash: string; seq: number; left: string | null }>('POST', `/v1/deals/${dealId}/securex/top-ups`, body),
  // ---- Deal loans: the buyer's Financing panel (repayLoan stays ABOVE repayLoanDeposit: the step-up coverage test takes the first line holding a route's segments)
  dealFinancing: (dealId: string) => req<DealFinancing>('GET', `/v1/deals/${dealId}/loan`),
  requestLoan: (dealId: string, amount: string, termDays: number) => req<LoanView>('POST', `/v1/deals/${dealId}/loan`, { amount, termDays }),
  acceptLoan: (dealId: string, terms: { principal: string; aprBps: number; termDays: number }) => withStepUp<LoanView>('POST', `/v1/deals/${dealId}/loan/accept`, terms),
  cancelLoan: (dealId: string) => req<LoanView>('POST', `/v1/deals/${dealId}/loan/cancel`, {}),
  repayLoan: (loanId: string, amount: string) => withStepUp<LoanView>('POST', `/v1/loans/${loanId}/repay`, { amount }),
  repayLoanDeposit: (loanId: string, network: string) => req<LoanDeposit>('POST', `/v1/loans/${loanId}/repay/deposit`, { network }),
  devnetPayLoanDeposit: (loanId: string, depositId: string) => req<{ txHash: string }>('POST', `/v1/loans/${loanId}/repay/deposit/${depositId}/devnet-pay`, {}),
  // ---- Deal loans: SettlX's decisions, with a passkey (the rest of the Lending page's calls come with it)
  // `note`: SettlX's own, never shown to the buyer unless the loan is declined.
  offerLoan: (loanId: string, b: { principal: string; aprBps: number; termDays: number; note?: string }) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/offer`, b),
  declineLoan: (loanId: string, note: string) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/decline`, { note }),
  writeOffLoan: (loanId: string, note: string) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/write-off`, { note }),
  adminLoans: (statuses: LoanStatus[]) => req<{ loans: AdminLoanRow[] }>('GET', `/v1/admin/loans?status=${statuses.join(',')}`),
  lendingOverview: () => req<LendingOverview>('GET', '/v1/admin/lending'),
  lendingSettings: () => req<LendingSettings>('GET', '/v1/admin/lending/settings'),
  setLendingSetting: (key: LendingKey, value: number) => req<LendingSettings>('PUT', '/v1/admin/lending/settings', { key, value }),
  devnetFundLender: (amount: string) => req<{ txHash: string; amount: string }>('POST', '/v1/admin/lending/devnet-fund', { amount }),

  // operator treasury overview: live escrow TVL + platform fee account balances
  treasuryOverview: () => req<{
    escrowTvl: { USDC: string; EURC: string };
    activeDealCount: number;
    feeAccount: { USDC: string; EURC: string };
    btc?: BtcEscrow;
  }>('GET', '/v1/treasury/overview'),

  // operator dashboard KPIs: deal volume, controller performance, disputes/SLA, treasury
  dashboardKpis: () => req<{
    volume: {
      /** `totalAmount` leaves out the deals in BTC, summed in `btcTotalAmount`. */
      byState: Array<{ state: string; count: number; totalAmount: string; btcTotalAmount?: string }>;
      avgSecsDraftToProposed: number | null;
      avgSecsProposedToAccepted: number | null;
      avgSecsAcceptedToActive: number | null;
      avgSecsActiveToCompleted: number | null;
    };
    controllers: {
      byStatus: Array<{ status: string; count: number }>;
      avgAcceptSecs: number | null;
      avgRating: number | null;
      avgTrustScore: number | null;
      controllerCount: number;
    };
    disputes: {
      totalMilestones: number;
      everDisputed: number;
      currentlyDisputed: number;
      staleDisputes: number;
      avgResolutionSecs: number | null;
    };
    treasury: {
      escrowTvl: { USDC: string; EURC: string };
      activeDealCount: number;
      feeAccount: { USDC: string; EURC: string };
      btc?: BtcEscrow;
    };
  }>('GET', '/v1/dashboard/kpis'),

  // consolidated per-deal transaction ledger (FINALISE/RELEASE/REFUND, per-milestone releases, controller payouts)
  listTransactions: (id: string) => req<Array<{
    type: string; label: string; amount?: string; currency?: string; txHash: string; at: string;
  }>>('GET', `/v1/deals/${id}/transactions`),

  // disputes (operator triage view, cross-deals)
  listDisputes: () => req<Array<{
    milestoneId: string; dealId: string; seq: number; title: string;
    disputeReason: string | null; disputedAt: string | null; trancheAmount: string | null;
    reference: string; buyerId: string; sellerId: string; totalAmount: string; fundingCurrency: string;
    privacy: Mode;
  }>>('GET', '/v1/disputes'),

  createDeal: (b: {
    sellerId: string; totalAmount: string;
    /** Left out of a deal in BTC: the server stamps BTC on both. */
    fundingCurrency?: Currency; payoutCurrency?: Currency;
    /** Public deals only: the rail (the server presets it when only one is shared) and what that rail needs. `currency` is a fiat deal's, or BTC. */
    rail?: Rail; currency?: string; buyerBankAccountId?: string;
    chain?: string; buyerRefundWallet?: string;
    assetDescription?: string;
    productType?: string;
    destinationPort?: string;
    lcMode?: boolean;
    buyerCountry: string;
    governingLawCountry?: string;
    incoterm?: Incoterm;
    hsCode: string; originCountry: string; destinationCountry: string;
  }) => req<Deal>('POST', '/v1/deals', b),

  // the retired in-house inspector flow: its missions stay readable, nothing writes to them any more
  missionsMine: () => req<Mission[]>('GET', '/v1/missions/mine'),
  controllerMe: () => req<ControllerProfile>('GET', '/v1/controllers/me'),
  missionPhotoUrl: (missionId: string, photoId: string) =>
    `${BASE}/v1/missions/${missionId}/photos/${photoId}`,
  dealMissions: (dealId: string) => req<Mission[]>('GET', `/v1/deals/${dealId}/missions`),
  listDeals: (opts?: { q?: string; state?: string; offset?: number; limit?: number; sort?: 'buyer' | 'seller' }) => {
    const params = new URLSearchParams();
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.q) params.set('q', opts.q);
    if (opts?.state) params.set('state', opts.state);
    if (opts?.offset) params.set('offset', String(opts.offset));
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return req<{ items: Deal[]; total: number }>('GET', `/v1/deals${qs ? `?${qs}` : ''}`);
  },
  getDeal: (id: string) => req<Deal>('GET', `/v1/deals/${id}`),
  compliance: (id: string) => req<Deal>('POST', `/v1/deals/${id}/compliance`),
  escrow: (id: string) => req<{ escrowContractId: string; refundDeadline: string; state: string }>('POST', `/v1/deals/${id}/escrow`),
  inspection: (id: string) => req<InspectionResult>('POST', `/v1/deals/${id}/inspection`),
  conditions: (id: string) => req<Deal>('POST', `/v1/deals/${id}/conditions`),
  audit: (id: string) => req<{ chainIntact: boolean; count: number; events: Array<{ eventType: string; actor: string; payload: any; thisHash: string; createdAt: string }> }>('GET', `/v1/deals/${id}/audit`),

  // assistant — advisory only, never mutates data itself (see server-side assistant.ts)
  assistantChat: (messages: Array<{ role: 'user' | 'assistant'; content: string }>) =>
    req<{ reply: string }>('POST', '/v1/assistant/chat', { messages }),
  assistantAutofill: (description: string) =>
    req<AssistantAutofillResult>('POST', '/v1/assistant/autofill', { description }),

  // Horizon balance (testnet, read-only) — leave credentials off; it's a third-party origin
  balance: async (publicKey: string) => {
    // Refused here rather than sent and failed.
    //
    // This used to take whatever address it was handed. On a SecureX
    // deployment that is an EVM address, Horizon cannot parse one, and every
    // render produced a 400 against a third-party origin — which looked in
    // the console like a broken wallet and was really a question put to the
    // wrong chain. `Wallet.tsx` chooses the reader; this is the boundary that
    // makes a mistake there impossible to send.
    if (!isEd25519PublicKey(publicKey)) return [];
    const res = await fetch(`https://horizon-testnet.stellar.org/accounts/${publicKey}`);
    if (!res.ok) return [];
    const j = await res.json();
    return (j.balances ?? [])
      .filter((b: any) => b.asset_type !== 'native')        // drop XLM (network gas)
      .map((b: any) => ({ code: b.asset_code, balance: b.balance }));
  },
};
