import 'dotenv/config';
import Fastify from 'fastify';
import { DealRepository, FundingClaimRefused } from './deal.repository';
import { PayoutNotReturnableError, returnStuckPayout } from './accounts/returns';
import { isPublicPurpose, publicWalletReceives } from './rails/public-payouts';
import { buyerStillFunding as stillFunding, dealDepositProgressRefusal, heldReasonOf, isWaitingForWallet, splitStuckAndHeld } from './rails/public-views';
import { dealKeyLocked, dealKeyRegistrationRefusal, dealPqRegistrationRefusal } from './deal-key-registration';
import { checkHybridSettings, pqVerifierSetting } from './securex/pq-deal';
import { cancelActor, cancelRefusal, finaliseUnderWay, permitBeforeCancel } from './deal-cancel';
import { recordMilestoneReleased, type MilestoneReleasedDeps } from './milestone-released';
import {
  hotWallet, hotWalletFor, hotBalance, ensureIssuerApproval, canCollect, collectedFrom, returnPermitPayload, applyReturnPermit,
} from './accounts/hot-wallet';
import { hotWalletAgainstAccounts } from './accounts/hot-wallet-check';
import { AccountShortError, balanceOf, credit, debit, entriesOf, hasEntry, totalBalances } from './accounts/ledger';
import { ReleaseOrchestrator } from './release.orchestrator';
import { verifyChain } from './audit';
import { BITCOIN_NETWORKS, BTC, DealContext, bitcoinNetwork, isEvmNetwork, verifyPqProof } from '@settlx/shared';
import { platformKemPublicKey, wellFormedSealedShare } from './vault-kem';
import { db, schema } from './db/client';
import { eq } from 'drizzle-orm';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import cookie from '@fastify/cookie';
import { keys, hashPassword, verifyPassword } from './crypto';
import { verifySignature, assertRegisteredKey } from './signing';
import { securex } from './securex.service';
import { activeChain, chainOf } from './chain-wallets';
import { checkApprovalSignature, type Approver } from './securex/approvals';
import { parseAction, payloadFor, displayToBase, chargeActionName, type SecurexAction } from './securex/actions';
import { securexEnv, securexClient, dealToken, dealKeyLookup, securexSettlement, securexReader, dealPqLive, dealPartyKey } from './securex/runtime';
import { ethers, keccak256, toUtf8Bytes } from 'ethers';
import { amountsOf, chainDealId, trancheOf } from './securex/actions';
import { NONCE } from './securex/nonces';
import { activateNonceRefusal, expectedRelease, releaseMismatch, releaseNonceSeq } from './securex/relay';
import { keyAddress, platformPqCommitments, platformPqKey, verifyEscrowSignature, verifyPartySignature } from './securex/seats';
import { stellarRail, depositKeypair, openDepositAccount, devnetPay, devnetReceiver, trustsAsset, receivesAsset, findByMemo } from './rails/stellar';
import { dealFeeFor, FEE_BPS_MAX, FEE_BPS_MIN, FEE_KEYS, relayFeeBps, validFeeBps, type FeeKey } from './settings';
import { DEPOSIT_FEE_BPS, WITHDRAW_FEE_BPS, depositGrossOn, depositNetOn, withdrawNet } from './rails/fees';
import { withdrawIntentPayload, signedBy } from './rails/withdraw-intent';
import { startCompliance, readCompliance, complianceAccessLog, complianceEnabled } from './compliance/record';
import { startMail } from './mail/runtime';
import { mailConfig } from './mail/sender';
import { LOGGER_OPTIONS, redactedNotFound } from './log-redact';
import { errorReply } from './error-reply';
import { dealDepositRail, pickRail } from './rails/deal-rail';
import { onDealAddresses } from './rails/deal-addresses';
import { mirrorDecimalsOn } from './rails/mirror-currency';
import { startRails, bitcoinGate, availableRails, dealRails, publicPayoutDeps, RAILS_EVERY_MS, runningRails, type Network } from './rails/runtime';
import { BitcoinAdapter } from './rails/bitcoin/adapter';
import { bitcoinMapEntry, bitcoinReserveReport, unavailableBitcoinReserve } from './rails/bitcoin/reserve';
import { bitcoinPaymentRequest } from './rails/bitcoin/fees';
import { acceptTooSmall, partDepositTooSmall, refundsTooSmall, type payoutTooSmall } from './rails/bitcoin/minimum';
import { reservesView } from './rails/reserves/view';
import { bitcoinPaymentStore, bitcoinSweepStore } from './rails/bitcoin/store';
import { btcOnSecurex } from './rails/bitcoin/on-securex';
import { bitcoinDepositFacts, bitcoinDepositView, bitcoinPaymentsOf, bitcoinSweepsOf, bitcoinUnconfirmedOf, bitcoinUncreditedOf, type BitcoinDepositView } from './rails/bitcoin/views';
import { bitcoinFunding, bitcoinOnItsWay, bitcoinUncredited, fundingSeenBy } from './rails/bitcoin/funding-view';
import { depositProgressVisibleTo } from './rails/bitcoin/deposit-progress';
import { platformFeesPaid } from './rails/bitcoin/read-store';
import { BITCOIN_PASS_LOCK_NAMESPACE, bitcoinAlarms } from './rails/bitcoin/tick';
import {
  abandonConflictedAsOperator, abandonSweepAsOperator, abandonUnsignedAsOperator, redemptionRefRefusal, sweepIdRefusal, type BitcoinOperatorDeps,
} from './rails/bitcoin/operator';
import { btcAmountsWaiting, type HeldAmount } from './rails/btc-waiting';
import { bitcoinMinimumsOn, bitcoinRailForOnePass, bitcoinWalletRefusal, blockSecondsOf, btcMirrorOn, hotBalanceOf, knownRail, maxPerWithdrawalOf, originOf, railBackingOf, railFor, railUnitsOf } from './rails/rail-of';
import { depositQuote, withdrawalAmounts, type DepositWant, type OpenedDeposit, type Redemption } from './rails/rail';
import { reserveDrivers, reservePolicy, reserveReport, reservesPass, sumByMovable, vaultHoldings, withPassLock } from './rails/reserves';
import { checkEvmTokens, checkMirrorDecimals, depositWallet, devnetMintTo, evmRail, evmRails, recentLogs, tokenUnitsOf } from './rails/evm';
import { backedByOrigins, freeOn, checkLegs, proposeSplit, railLimitsOf, readEachRail, unreadableRail, type RailLimits } from './rails/availability';
import { applyReserve, reservedByChain } from './rails/reserve';
import multipart from '@fastify/multipart';
import { openDealDocument, sealDealDocument } from './doc-crypto';
import { putBlob, getBlob, deleteBlob } from './blob-store';
import { sniffIdDocument, sealIdDocument, openIdDocument, storageRefOf, IdDocumentIntegrityError } from './kyc-document';
import { runDocumentCheck, type DocumentCheck, type KycRowForCheck } from './kyc/document-check';
import { readMrz, pdfPages } from './kyc/ocr';
import { SanctionsLists, REFRESH_EVERY_MS } from './kyc/sanctions/lists';
import { screenApplicant, screenPeps, type SanctionsCheck } from './kyc/sanctions/applicant';
import { PepStore, PEP_REFRESH_EVERY_MS } from './kyc/pep/store';
import { lookupCompany, type RegistryCheck } from './kyc/registry';
import { COMPANY_DOCUMENT_KINDS, MAX_PEOPLE, kybMissing, parsePerson, type CompanyDocumentKind } from './kyc/kyb';
import { pg } from './db/client';
import { findFaces, type FaceFound } from './kyc/face/engine';
import { LivenessSessions, judge } from './kyc/face/liveness';
import * as ctrl from './controller.service';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { generateDocumentPdf, buildPreviewContext, DocType, Lang } from './documents';
import { PDFParse } from 'pdf-parse';
import rateLimit from '@fastify/rate-limit';
import { chatWithAssistant, autofillDealForm } from './assistant';
import * as mfa from './mfa';
import { initSecrets, secretOrUndefined, secretProvider, BOOT_SECRETS } from './secrets';
import { stepUpAction, parseStepUpOperation, type StepUpOperation } from './step-up';
import { permittedApprover, custodianMayPerform, type ApproverIdentity } from './approvers';
import { checkCreate, checkAccept, normaliseWallet, railsAllowed, walletReceives, type Party } from './modes';
import { checkPartyPermit } from './party-permit';
import { offeredCurrencies, currencyRemovalRefusal, mayActForBank, bankOrigin, CurrencyTokenMissingError, reservedCurrencyRefusal } from './fiat/banks';
import { backingRow, withReport, type BackingRow } from './fiat/backing';
import { arrivalAmounts, baseToMoney, centsText, fiatWireAmount, moneyToBase } from './fiat/amounts';
import {
  ALREADY_CONFIRMED, arrivalClosed, arrivalRefusal, deskShows, destinationSnapshot, notThisBank, parseArrival, parseCustody, parseSent,
  returnedRefusal, sentRefusal, unmatchedReturnRefusal,
} from './fiat/desk';
import { issueConfirmedArrival, settleWireOrder } from './fiat/runtime';
import { SYSTEM_SENT, accountProblem, type AccountProblem, type WireStatus } from './fiat/payouts';
import type { WireOrder } from './deal.repository';
import {
  parseMode, parseRails, normaliseCurrency, fundingBlocked, accountRefused,
  publicOffSecurex, depositChainRefused, depositNetworksFor, permitRequired, accountMayFund, mustWaitForDeposit, dealWithdrawalRefused,
  INVITED_SELLER, secureInvitePending, parseBankAccount, UUID_RE, modeChangeBlock, acceptRefusedInState,
  legacyLifecycleRefused, isBtcDeal, btcProductRefusal, depositClosedRefusal,
  parseSeenAt, verifyBlockedByKyc,
} from './modes-guards';
import { registerInspectionRoutes } from './inspections/routes';
import { registerB2bRoutes } from './b2b/routes';
import { registerCounterpartyRoutes } from './counterparties/routes';
import { releaseTxRefusal } from './b2b/release-proof';
import { paySupplierRow } from './b2b/supplier-pay';
import { liveSupplierPayDeps } from './b2b/supplier-pay-live';
import { registerDealDocumentRoutes } from './deal-documents';
import { partyAllows, sidesOnDeal } from './b2b/trader';
import { b2bExtras, dealForViewer, hidesSellerMoney, verdictsOf, type Viewer } from './b2b/view';
import { feeLines } from './b2b/purchase';
import { DealAmountError, canonicalDealAmount, dealFee, dealSum, trancheTexts } from './deal-amount';
import {
  checkPurchaseAccept, dealAddressRefusal, disputableFrom, managedRefusal, purchaseCancelRefusal, requiredChainOf, saleAcceptRefusal,
  settlxReleaseRefusal,
} from './b2b/lifecycle';
import { PURCHASE_NOT_ACCEPTED, RELEASE_HELD, sendRefusal, type B2bRefusal } from './b2b/refusals';
import {
  NoCollectionAddressError, carveOutDecimals, riderAcceptGate, riderResignGate, riderSignGate, riderTable, type RiderTable,
} from './b2b/carve-out';
import { DepositPendingError, TopUpRefusedError } from './securex/settlement';
import { isMilestoneSeq, MAX_MILESTONE_SEQ, MAX_TOP_UP_SEQ } from './securex/nonces';
import { TOP_UP_PERMIT_SECS, parseTopUpAmount, permitDeadlineOk, runTopUp, topUpPayloads, topUpSignedBy, topUpSlot } from './securex/top-up';
import { reconcileDealTopUps, staleSignedBefore, topUpBook, type TopUpLog } from './securex/top-up-reconcile';
import { inspectionStore } from './inspections/store';
import * as inspections from './inspections/order-machine';
import type { FundPort } from './inspections/order-machine';
import { inspectionReleaseRefusal, siteRefusal } from './inspections/release-gate';
import { toMilestoneInspection } from './inspections/milestone-terms';
import { InspectionRefused } from './inspections/refusals';
import { chargeOverrides, feeBaseUnits, securexFund } from './inspections/securex-fund';
import { dealsWithUndeliveredLoans, loanStore, loanTransfersInFlight } from './loans/store';
import { returnsWaitingOnLoans } from './loans/waiting';
import { lenderWallet } from './loans/lender-wallet';
import { LoanLenderShortError } from './loans/disburse';
import {
  depositsFigures, fundingErrorReply, fundingPositionOf, loanFundingRefusal, loanFundingReply, logRiderFailure, riderBeforeActivation,
} from './loans/funding-gate';
import { liveDisburseDeps, loanAudit } from './loans/live';
import { isStatus, OUTSTANDING, type DealLoan } from './loans/types';
import { registerLoanRoutes, seesLoan } from './loans/routes';
import { loanDueFields } from './loans/view';
import { repayFromAccount } from './loans/repay';
import { markOverdueLoans } from './loans/tick';

const repo = new DealRepository();
const orch = new ReleaseOrchestrator(repo);
/** What the inspection order machine works with (inspections/order-machine.ts): its store, the deal's audit chain, the clock, the log. */
const inspectionCtx: inspections.MachineCtx = {
  store: inspectionStore,
  audit: (dealId, actor, eventType, payload) => repo.recordAudit(dealId, actor, eventType, payload),
  now: () => new Date(),
  // `app` is declared below: this runs only once requests do, by when it exists.
  logError: (detail, message) => app.log.error(detail, message),
};
/**
 * How many reverse proxies sit in front of this service.
 *
 * Every rate limiter here keys on `req.ip`. Behind a proxy — Caddy, nginx, a
 * load balancer — the socket address is the PROXY's, so without this setting
 * `req.ip` is `127.0.0.1` for every request on earth and all those limiters
 * collapse into ONE global bucket. The MFA limiter is the dangerous case: ten
 * attempts per fifteen minutes shared by everyone means any stranger can lock
 * every user out of second-factor verification by burning ten attempts.
 *
 * A COUNT, not `true`. `trustProxy: true` takes the leftmost X-Forwarded-For
 * entry, which the client controls: Caddy appends the real address to whatever
 * the caller sent, so a request carrying `X-Forwarded-For: 1.2.3.4` arrives as
 * `1.2.3.4, <real>` and blind trust reads the forgery. Giving the number of
 * hops makes Fastify count from the right and take the address the proxy
 * actually observed — so an attacker cannot mint a fresh rate-limit bucket per
 * request by inventing a header.
 *
 * Default 0: a service reached directly must not trust the header at all.
 */
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 0);

const app = Fastify({
  // The request log redacts an invitation token in a path or a query (log-redact.ts), and so does the 404 below.
  logger: LOGGER_OPTIONS,
  ...(TRUST_PROXY_HOPS > 0 ? { trustProxy: TRUST_PROXY_HOPS } : {}),
});
app.setNotFoundHandler(redactedNotFound);
// A deal whose token cannot be resolved says so; every other error is Fastify's own reply (error-reply.ts).
app.setErrorHandler(errorReply);

// Cross-site deployments (frontend and API on different registrable domains, e.g.
// Vercel + a bare API host) need sameSite:'none'+secure — which only works over HTTPS.
// Same-site/local dev keeps the old lax/non-secure behavior unless overridden.
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
const COOKIE_SAME_SITE: 'lax' | 'none' | 'strict' =
  (process.env.COOKIE_SAMESITE as 'lax' | 'none' | 'strict') ?? (COOKIE_SECURE ? 'none' : 'lax');
/**
 * How long a session lives in the browser, in seconds.
 *
 * One hour, not the twelve it used to be. A session is a bearer credential
 * cached on someone else's machine: for as long as it is valid, anyone who
 * obtains it — from a shared or stolen laptop, an XSS payload, a backup of the
 * browser profile — is that user, and this service has no revocation list to
 * cut it short. Twelve hours meant a token lifted in the morning still moved
 * money that evening; it was called out as the session-riding exposure in
 * docs/Authentication-Spec.md §A2.
 *
 * The JWT `exp` and the cookie `maxAge` are driven by the SAME value on
 * purpose. If the cookie outlived the token the browser would keep presenting
 * a credential the server rejects, which surfaces as random logouts; if the
 * token outlived the cookie, a copied token would still work after the browser
 * had apparently forgotten it.
 */
const SESSION_TTL_SECONDS = Number(process.env.SESSION_TTL_SECONDS ?? 3600);

const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: COOKIE_SAME_SITE,
  secure: COOKIE_SECURE,
  path: '/',
  maxAge: SESSION_TTL_SECONDS,
} as const;

app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024 } }); // 25 MB cap

// cookie must be registered before jwt (jwt reads the cookie)
app.register(cookie);
// Every authorization decision in this service is derived from claims inside
// this token (role, institution, party, userId). A fallback literal here means
// the signing key is whatever is committed to the repo, so anyone who can read
// the source can mint themselves an OPERATOR session and pass requireAuth /
// requireOperator / requireSettlx. There is deliberately no default: the
// service must fail to boot rather than start with a forgeable session key.
// Read through the secret provider (secrets.ts): this runs when the module loads, before initSecrets, and a platform
// secret not yet loaded is asked of the provider on that first read, so under SECRET_PROVIDER=command the key comes
// from the key manager and need not be in .env.
const JWT_SECRET = (() => {
  const s = secretOrUndefined('JWT_SECRET');
  if (!s || s.length < 32) {
    throw new Error(
      'JWT_SECRET must be set to a random value of at least 32 characters. ' +
      'Generate one with: openssl rand -hex 32',
    );
  }
  return s;
})();

app.register(jwt, {
  secret: JWT_SECRET,
  cookie: { cookieName: 'settlx_session', signed: false },
});
// global: false — only routes that opt in via `config: { rateLimit: {...} }`
// are throttled (the assistant routes below); every other route is untouched.
app.register(rateLimit, { global: false });

/**
 * MFA rollout mode. See docs/Authentication-Spec.md §A1.
 *
 *   off    — no second factor demanded. Development only.
 *   grace  — DEFAULT. A registered factor is verified at login, but an account
 *            without one can still sign in. Enrollment is prompted, not forced.
 *   on     — operators without a WebAuthn credential are refused.
 *
 * `grace` is the default deliberately. Flipping straight to `on` while neither
 * SETTLX nor DELUBAC has enrolled would lock out both institutions of the
 * release quorum simultaneously — nobody could approve anything, including the
 * fix. Enroll first, confirm with `GET /v1/auth/mfa/status`, then set
 * MFA_ENFORCEMENT=on.
 */
const MFA_ENFORCEMENT = (process.env.MFA_ENFORCEMENT ?? 'grace') as 'off' | 'grace' | 'on';

/** Short-lived token proving the password step passed, nothing more. */
const MFA_PENDING_TTL = '5m';

// ---- auth guards (declared before use) ----
async function requireAuth(req: any, reply: any) {
  try {
    await req.jwtVerify();
    // A pending-MFA token carries no authority. Without this check the token
    // issued between password and second factor would itself be a session,
    // making the second factor optional for anyone who reads the API.
    if ((req.user as any)?.mfa === 'pending') {
      return reply.code(401).send({ error: 'multi-factor authentication not completed' });
    }
    // A TEMPORARY PASSWORD BUYS ACCESS TO ONE ROUTE.
    //
    // Enforced here rather than in the client, because the credential this
    // protects was chosen by somebody else: typed into a terminal, read off a
    // screen, quite possibly pasted into a chat. A UI that merely prompts is
    // a suggestion, and the account it is guarding casts one of the two
    // approvals that move escrowed funds.
    //
    // 428 rather than 401 or 403: the session is valid and the identity is
    // known, so telling the client "unauthenticated" would send it back to a
    // login that would succeed and change nothing. 428 Precondition Required
    // says exactly what this is -- do the thing first, then retry.
    if ((req.user as any)?.pwdTemp && !isPasswordChangeRoute(req)) {
      return reply.code(428).send({
        error: 'this password was issued to you and must be changed before anything else',
        mustChangePassword: true,
      });
    }
  } catch { return reply.code(401).send({ error: 'not authenticated' }); }
}

/**
 * The one route a temporary-password session may reach.
 *
 * Matched on method AND path. Matching the path alone would let a GET on it
 * through, which is harmless today and is the kind of gap that stops being
 * harmless when somebody adds a handler.
 */
function isPasswordChangeRoute(req: any): boolean {
  return req.method === 'POST' && req.routeOptions?.url === '/v1/auth/password';
}
/**
 * Which factors were actually used to establish this session, recorded as an
 * `amr` claim at issue time. Checking the claim rather than re-querying the
 * database keeps enforcement off the hot path, and it records what happened at
 * login rather than what is enrolled now — enrolling a key mid-session must not
 * retroactively upgrade a session established with a password alone.
 */
function sessionUsedWebAuthn(u: any): boolean {
  return Array.isArray(u?.amr) && u.amr.includes('webauthn');
}

async function requireOperator(req: any, reply: any) {
  try {
    await req.jwtVerify();
    if ((req.user as any)?.mfa === 'pending') {
      return reply.code(401).send({ error: 'multi-factor authentication not completed' });
    }
    if (req.user?.role !== 'OPERATOR') {
      return reply.code(403).send({ error: 'operator access required' });
    }

    // Every partner bank (Banque Delubac first) is a fiat custodian: it sees
    // everything an operator sees, and changes nothing except the fiat
    // transfers it is there to execute. Any institution other than SettlX is
    // one, so a bank added later cannot inherit write access. Enforced here
    // rather than route by route because "read-only" has to mean every route,
    // including ones added later — a per-route allowlist is a list somebody
    // eventually forgets to extend.
    //
    // GET is the read surface. The exceptions are the bank's own work
    // (approvers.ts custodianMayPerform): confirming a wire it has seen land,
    // or rejecting one it has not, and its bank desk.
    if (req.user?.institution !== 'SETTLX'
        && !custodianMayPerform(req.method, req.routeOptions?.url ?? req.url ?? '')) {
      return reply.code(403).send({
        error: 'a partner bank has read access and executes fiat transfers; it does not change deal state',
        code: 'CUSTODIAN_READ_ONLY',
      });
    }

    // Operators are the two institutions of the release quorum: holding both is
    // enough to propose AND cosign any release. A phishable factor is not
    // sufficient here, so `on` demands WebAuthn specifically.
    if (MFA_ENFORCEMENT === 'on' && !sessionUsedWebAuthn(req.user)) {
      return reply.code(403).send({
        error: 'this session was not established with a security key; operator actions require WebAuthn',
        code: 'WEBAUTHN_REQUIRED',
      });
    }
  } catch {
    return reply.code(401).send({ error: 'not authenticated' });
  }
}
// Document templates are SettlX's own editorial content (wording, added
// fields per jurisdiction) — Delubac can read them but not edit, since it is
// not the party responsible for adapting document format to a new country.
async function requireSettlx(req: any, reply: any) {
  try {
    await req.jwtVerify();
    if ((req.user as any)?.mfa === 'pending') {
      return reply.code(401).send({ error: 'multi-factor authentication not completed' });
    }
    if (req.user?.role !== 'OPERATOR' || req.user?.institution !== 'SETTLX') {
      return reply.code(403).send({ error: 'SettlX operator access required' });
    }
    if (MFA_ENFORCEMENT === 'on' && !sessionUsedWebAuthn(req.user)) {
      return reply.code(403).send({
        error: 'this session was not established with a security key; operator actions require WebAuthn',
        code: 'WEBAUTHN_REQUIRED',
      });
    }
  } catch {
    return reply.code(401).send({ error: 'not authenticated' });
  }
}

/**
 * HTTP wrapper around the approver policy in approvers.ts. The policy itself
 * is pure and tested there; this only turns a verdict into a reply.
 */
async function resolveApprover(
  req: any,
  reply: any,
  deal: any,
  allowed: readonly ApproverIdentity[],
): Promise<ApproverIdentity | null> {
  const verdict = permittedApprover(req.user, deal, allowed, {
    requireWebAuthnForOperators: MFA_ENFORCEMENT === 'on',
  });
  if (verdict.ok) return verdict.approver;
  reply.code(verdict.status).send({ error: verdict.error, code: verdict.code });
  return null;
}

/**
 * Audit actor for an executed proposal: who actually approved it, rather than
 * a hardcoded 'settlx+delubac' that stopped being true when Delubac lost its
 * vote. An audit line naming approvers who did not approve is worse than none.
 */
/** The approver labels on a proposal, in order, for the on-chain signature. */
function approverNames(p: any): string[] {
  return ((p?.approvals as Array<{ approver: string }>) ?? []).map((a) => a.approver);
}

// ---------------------------------------------------------------------------
// SecureX approvals: the parties' own signatures, checked on arrival.
// See securex/approvals.ts.
// ---------------------------------------------------------------------------

const dealKeyAddress = dealKeyLookup(repo);

/** A deal's mirror token, client, env and hot wallet: the USDC mirror's for a crypto deal in USD, mBTC's for a BTC one, its currency's for a fiat one. */
async function dealChain(deal: any) {
  const token = await dealToken(repo, deal);
  const hw = hotWallet();
  return { token, sx: securexClient(token), env: await securexEnv(token), hw: hw && token ? hotWalletFor(hw, token) : hw };
}

async function approvalDeal(deal: any) {
  const ms = await repo.listMilestones(deal.id);
  return {
    id: deal.id, totalAmount: deal.totalAmount, feeBps: deal.feeBps,
    milestones: ms.map((m: any) => ({ seq: m.seq, pct: m.pct })),
    buyerId: deal.buyerId, sellerId: deal.sellerId,
    settlementChain: deal.settlementChain, context: deal.context,
  };
}

/**
 * The decimals a back-to-back supplier's DUE row is converted with (markMilestoneReleased), and so its carve-out
 * (riderTableOf): one read for both. Mirror tokens share the USDC mirror's decimals (fiat/deploy-token.ts), so one
 * read serves every deal token; the escrow client's cached read, warmed at start-up, with no RPC.
 */
async function supplierRowDecimals(): Promise<number> {
  const sx = securex();
  if (!sx) throw new Error('this deployment has no SecureX configuration');
  return sx.sx.tokenDecimals();
}

/**
 * The supplier's carve-out of a linked sale (b2b/carve-out.ts): its purchase's amounts, paid to the hot wallet out of
 * each release. Null when the sale has no live link.
 */
async function riderTableOf(deal: any): Promise<RiderTable | null> {
  if (deal.b2bRole !== 'SALE') return null;
  const link = await repo.liveLinkOfSale(deal.id);
  if (!link || link.state === 'CANCELLED') return null;
  const hw = hotWallet();
  if (!hw) throw new NoCollectionAddressError();
  const { env } = await dealChain(deal);
  const decimals = carveOutDecimals({ saleToken: env.decimals, dueRows: await supplierRowDecimals() });
  return riderTable(await repo.listMilestones(link.purchaseDealId), decimals, hw.address);
}

function actionName(a: SecurexAction): string {
  if (a.kind === 'charge') return chargeActionName(a.seq, a.slot ?? 0);
  return a.kind === 'release' ? `release-${a.seq}` : a.kind;
}

/**
 * A guaranty-fund charge's amount: the accepted fee of the inspection order
 * holding that charge slot on the milestone, in base units. Null before an
 * offer is accepted: there is nothing to charge yet.
 */
async function chargeAmountFor(dealId: string, seq: number, slot: number, decimals: number): Promise<bigint | null> {
  const order = (await inspectionStore.ordersOf(dealId, seq)).find((o) => o.chargeSlot === slot);
  return order?.feeAmount ? feeBaseUnits(order.feeAmount, decimals) : null;
}

/**
 * On a SecureX deal, refuse an approval that does not carry the party's own
 * signature over this exact step, and keep the signature when it does.
 * Returns false when it has already answered the request. A no-op on Stellar.
 */
/**
 * The buyer approving finalisation while their deposit is still on its way.
 * Refused, so the deal is not finalised into a funding step that cannot run;
 * they approve once the deposit has arrived.
 */
async function depositStillComing(reply: any, deal: any): Promise<boolean> {
  if (chainOf(deal) !== 'securex') return false;
  const opened = (await repo.dealDeposits(deal.id)).length > 0;
  // A secure deal with no deposit is paid from the account (accountStillShort).
  if (!opened && accountMayFund(deal)) return false;
  const pos = await fundingPosition(deal);
  if (!mustWaitForDeposit(deal, opened, pos.shortfall)) return false;
  const left = ethers.formatUnits(pos.shortfall, pos.env.decimals);
  reply.code(409).send({
    // A public deal is funded by its deposit, or its wires, alone: no account tops it up.
    // A wire's figure is what is still to send, in cents rounded up, as the deal's wire panel shows it.
    error: deal.rail === 'FIAT'
      ? `your wire has not fully arrived yet: ${fiatWireAmount(pos.shortfall, pos.env.decimals)} ${deal.currency} still to come. Approve once it has.`
      : opened
        ? `your deposit has not arrived yet: ${left} still to come. Approve once it has.`
        : `fund the deal on ${deal.chain} first: ${left} to bring. Approve once it has arrived.`,
    code: 'DEPOSIT_PENDING',
  });
  return true;
}

/**
 * The buyer approving finalisation when their SecureX account cannot fund the
 * deal. Refused before anything is signed: they bring money in first.
 */
async function accountStillShort(reply: any, deal: any): Promise<boolean> {
  // A public deal has no account behind it: depositStillComing has answered.
  if (!accountMayFund(deal)) return false;
  if (chainOf(deal) !== 'securex' || !hotWallet() || !deal.buyerId) return false;
  const pos = await fundingPosition(deal);
  if (pos.shortfall === 0n) return false;
  const have = displayToBase(await balanceOf(deal.buyerId), pos.env.decimals);
  if (have >= pos.shortfall) return false;
  reply.code(409).send({
    error: `your SecureX account holds ${ethers.formatUnits(have, pos.env.decimals)}; this deal needs ${ethers.formatUnits(pos.shortfall, pos.env.decimals)}. Bring money in from your Wallet, then approve.`,
    code: 'ACCOUNT_SHORT',
  });
  return true;
}

/**
 * The buyer approving finalisation of a deal whose accepted loan the lender
 * wallet cannot pay in now: refused, audited and logged, so SettlX refills it
 * (loans/funding-gate.ts, which builds the reply).
 */
async function loanFundingRefused(reply: any, deal: any): Promise<boolean> {
  const refused = await loanFundingRefusal(
    liveDisburseDeps(repo, (m, x) => app.log.warn({ detail: x }, m)), deal.id, (ctx, msg) => app.log.warn(ctx, msg),
  );
  const r = refused && loanFundingReply(refused);
  if (!r) return false;
  reply.code(r.status).send(r.body);
  return true;
}

async function gateSecurexApproval(
  reply: any, deal: any, approver: string, action: SecurexAction,
  body: { signature?: unknown; permitDeadline?: unknown },
  // A charge signed as an offer is accepted names its own amount, the offer's price (inspections/routes.ts); otherwise the order's fee is read.
  extra: { chargeAmount?: bigint } = {},
): Promise<boolean> {
  if (chainOf(deal) !== 'securex') return true;
  const noCharge = action.kind === 'charge' ? btcProductRefusal(deal, 'INSPECTION') : null;
  if (noCharge) { sendRefusal(reply, noCharge); return false; }
  // Checked against the deal's own token: a fiat deal's permit is in its currency's mirror.
  const token = await dealToken(repo, deal);
  let chargeAmount: bigint | undefined = action.kind === 'charge' ? extra.chargeAmount : undefined;
  if (action.kind === 'charge' && !chargeAmount) {
    const env = await securexEnv(token);
    chargeAmount = (await chargeAmountFor(deal.id, action.seq, action.slot ?? 0, env.decimals)) ?? undefined;
    if (!chargeAmount) {
      reply.code(409).send({ error: 'there is no inspection fee on this milestone to charge' });
      return false;
    }
  }
  const verdict = await checkApprovalSignature(
    { env: () => securexEnv(token), dealKey: dealKeyAddress, dealPq: () => dealPqLive(repo)(deal), partyKey: dealPartyKey(repo) },
    await approvalDeal(deal), approver as Approver, action, body, { chargeAmount },
  );
  if (!verdict.ok) {
    reply.code(verdict.status).send({ error: verdict.error, code: verdict.code });
    return false;
  }
  if (verdict.party && verdict.signature) {
    await repo.savePartySignature({
      dealId: deal.id, action: actionName(action), party: verdict.party,
      signature: verdict.signature,
      // A charge's amount is part of what was signed; keep it with the
      // signature so paying it later rebuilds the same message.
      meta: chargeAmount ? { ...verdict.meta, amount: chargeAmount.toString() } : verdict.meta,
    });
  }
  return true;
}

/**
 * The message a buyer signs to let an inspection fee of `amount` be charged
 * to the guaranty fund: built from the deal as stored, exactly as
 * gateSecurexApproval rebuilds it to check the signature. The one builder of
 * a charge message: the offer's sign route (inspections/routes.ts) and the
 * deal's sign route both use it.
 */
async function chargeSignPayload(
  deal: any, userId: string, action: SecurexAction, amount: bigint,
): Promise<{ payload: unknown; address: string } | { refusal: { status: number; code: string; error: string } }> {
  const noCharge = btcProductRefusal(deal, 'INSPECTION');
  if (noCharge) return { refusal: noCharge };
  const own = await dealKeyAddress(userId, deal.id);
  if (!own) return { refusal: { status: 409, code: 'DEAL_KEY_REQUIRED', error: 'register your key for this deal first' } };
  const { env } = await dealChain(deal);
  const d = await approvalDeal(deal);
  const [buyer, seller] = await Promise.all([
    deal.buyerId ? dealKeyAddress(deal.buyerId, deal.id) : null,
    deal.sellerId ? dealKeyAddress(deal.sellerId, deal.id) : null,
  ]);
  return { payload: await payloadFor(env, { ...d, buyer, seller }, action, { chargeAmount: amount }), address: own };
}

/**
 * The guaranty fund an inspection fee is charged from (inspections/securex-fund.ts).
 * The charge pays the accepted fee with the one buyer signature found over
 * exactly that amount, through a client that marks the hand-off, so a
 * failure is told apart as not sent, reverted or unknown.
 */
async function inspectionFund(deal: any): Promise<FundPort> {
  const { sx, env, token } = await dealChain(deal);
  return securexFund({
    decimals: env.decimals,
    escrowDealId: deal.escrowContractId ?? null,
    // Where securex/settlement.ts charge pays every inspection fee.
    payee: env.platform,
    sx,
    acceptedFee: async (seq, slot) => (await inspectionStore.ordersOf(deal.id, seq)).find((o) => o.chargeSlot === slot)?.feeAmount ?? null,
    buyerSignature: async (seq, slot) => (await repo.partySignatures(deal.id, chargeActionName(seq, slot))).BUYER ?? null,
    // The signature checked against the fee, not whatever a racing acceptance has stored since (securex-fund.test.ts pins it).
    pay: (seq, slot, signature, client) => securexSettlement(
      repo, token, chargeOverrides(chargeActionName(seq, slot), signature, client, sx, (dealId, action) => repo.partySignatures(dealId, action)),
    ).charge(deal, seq, slot),
    chain: {
      getTransactionReceipt: (hash: string) => securexReader().getTransactionReceipt(hash),
      getTransaction: (hash: string) => securexReader().getTransaction(hash),
    },
    logError: (detail, message) => app.log.error(detail, message),
  });
}

/** 409 when a milestone's inspection has not cleared it for release (inspections/release-gate.ts). True when it has answered. */
async function inspectionBlocksRelease(reply: any, dealId: string, seq: number): Promise<boolean> {
  const m = await repo.getMilestone(dealId, seq);
  if (!m) return false;
  const refusal = inspectionReleaseRefusal(toMilestoneInspection(m), await inspectionStore.ordersOf(dealId, seq));
  if (!refusal) return false;
  reply.code(refusal.status).send({ error: refusal.error, code: refusal.code });
  return true;
}

/**
 * A released milestone's reported inspection is over: its order closes. Best
 * effort, and it never throws: the release has happened, and what the
 * release route records after it (the settlement, the deal's completion, the
 * escrow's close) must not be skipped for an order left open.
 */
async function closeInspectionOnRelease(dealId: string, seq: number): Promise<void> {
  try {
    for (const o of (await inspectionStore.ordersOf(dealId, seq)).filter((x) => x.status === 'REPORTED')) {
      await inspections.closeOrder(inspectionCtx, o.id, 'system', 'RELEASED')
        .catch((e: any) => app.log.warn({ dealId, orderId: o.id, err: e?.message }, 'inspection order not closed after release'));
    }
  } catch (e: any) {
    app.log.warn({ dealId, seq, err: e?.message }, 'inspection orders not read after release');
  }
}

/** What a released milestone leaves in the database (milestone-released.ts), for every route that releases one. */
const milestoneReleasedDeps: MilestoneReleasedDeps = {
  repo: {
    // The same decimals the sale's rider was built with (riderTableOf): a DUE row's amount is its carve-out exactly.
    markMilestoneReleased: (dealId, m, patch) => repo.markMilestoneReleased(dealId, m, patch, supplierRowDecimals),
    markMilestoneProposalExecuted: (dealId, id, txHash) => repo.markMilestoneProposalExecuted(dealId, id, txHash),
    recordSettlement: (dealId, txHash) => repo.recordSettlement(dealId, txHash),
    maybeComplete: (dealId) => repo.maybeComplete(dealId),
    completePurchaseOfSale: (dealId) => repo.completePurchaseOfSale(dealId),
    recordBufferRefund: (dealId, amount, txHash) => repo.recordBufferRefund(dealId, amount, txHash),
    setRefundDeadline: (dealId, at) => repo.setRefundDeadline(dealId, at),
  },
  // A linked sale's release paid its supplier's carve-out into the hot wallet: the supplier is paid now, from there.
  paySupplier: async (dealId, seq) => {
    const deal = await repo.get(dealId);
    const cfg = securex();
    if (deal?.b2bRole !== 'SALE' || !cfg) return;
    const d = liveSupplierPayDeps(repo, (m, x) => app.log.warn({ x }, m), await supplierRowDecimals(), publicPayoutDeps(repo, cfg.sx, () => {}).redemption);
    if (d) await paySupplierRow(d, dealId, seq);
  },
  orch, closeInspectionOnRelease, warn: (detail, message) => app.log.warn(detail, message),
};

function approverActor(p: any): string {
  const names = ((p?.approvals as Array<{ approver: string }>) ?? []).map((a) => a.approver);
  return names.length ? names.join('+').toLowerCase() : 'settlx';
}

function summarise(p: any) {
  return {
    status: p.status,
    approvals: p.approvals ?? [],
    threshold: p.threshold ?? 2,
    signaturesCollected: (p.approvals ?? []).length,
  };
}

// JSON bodies
//
// This parser previously logged every request body at `error` level, which put
// login and registration passwords, seller invite tokens, and every milestone
// description and dispute reason into stdout in plaintext — defeating both the
// password hashing and the field-level encryption below. Do not reintroduce
// body logging here; if a body is ever needed for debugging, gate it on
// NODE_ENV !== 'production' and redact `password`, `token`, and free-text fields.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  const s = (body as string);
  if (!s || s.trim() === '') return done(null, {});
  try { done(null, JSON.parse(s)); }
  catch (err) { done(err as Error, undefined); }
});

// Bodyless POSTs with no/odd content-type -> treat as empty object.
//
// Deliberately does NOT parse a supplied body. `text/plain` is a CORS-simple
// content type, so a cross-site POST carrying one is not preflighted — parsing
// it would let an attacker page drive any state-changing endpoint with the
// victim's cookie riding along. Empty-body POSTs still work; anything with a
// real body must declare application/json and take the preflight.
app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, _body, done) => {
  done(null, {});
});

const emptyContext: DealContext = {
  buyerKycPassed: false, sellerKycPassed: false, sanctionsClear: false,
  partialRequired: false, escrowProvisioned: false, inspectionPassed: false,
  fullyFunded: false, docsConfirmed: false, multisigThresholdMet: false,
  // Phase 1 additions:
  sellerAccepted: false, escrowFunded: false, allMilestonesReleased: false,
};

const TIMELOCK_PRESETS = [14, 30, 60, 90, 120, 180].map((d) => d * 24 * 3600);

// Deal creation: buyer derived from session; created in DRAFT (terms/milestones added after)
const INCOTERMS_2020 = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'] as const;

const createDealSchema = {
  body: {
    type: 'object',
    required: ['sellerId', 'totalAmount', 'buyerCountry', 'hsCode', 'originCountry', 'destinationCountry'],
    properties: {
      reference: { type: 'string' },
      sellerId: { type: 'string' },
      fundingCurrency: { type: 'string', enum: ['USDC', 'EURC'] },
      payoutCurrency: { type: 'string', enum: ['USDC', 'EURC'] },
      // Digits with an optional 2-decimal fraction — deliberately excludes
      // sign, exponents, "NaN"/"Infinity" and anything non-numeric. Found by
      // testing: without this, "not-a-number" reached the INSERT and failed
      // as a raw, query-dumping 500, and "-500" was silently accepted,
      // creating a negative-amount DRAFT deal. Up to 6 decimals for a deal in
      // BTC; the route refuses more than 2 for any other (deal-amount.ts).
      totalAmount: { type: 'string', pattern: '^\\d+(\\.\\d{1,6})?$' },
      lcMode: { type: 'boolean' },
      assetDescription: { type: 'string' },
      productType: { type: 'string', enum: ['AGRI', 'METALS', 'MACHINERY', 'TEXTILE', 'CHEMICALS', 'ENERGY', 'OTHER'] },
      destinationPort: { type: 'string', pattern: '^[A-Z]{5}$' },
      // Applicable law: buyer's own domicile (self-declared) is required at
      // creation; governingLawCountry lets the buyer override the default
      // (seller's country) explicitly, and must be equally deliberate.
      buyerCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
      governingLawCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
      // What anti-money-laundering rules require of every deal: the goods by
      // their Harmonized System code (6 digits, or the 8/10 of a national
      // tariff) and the countries they leave and reach. Kept in the deal's
      // compliance record (compliance/record.ts).
      hsCode: { type: 'string', pattern: '^\\d{6}(\\d{2}){0,2}$' },
      originCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
      destinationCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
      incoterm: { type: 'string', enum: [...INCOTERMS_2020] },
      // Platform modes: the deal's one rail, and what that rail needs. Fiat:
      // the currency (ISO 4217, any case: the route upper-cases it) and the
      // buyer's refund account. Public crypto: the chain and the buyer's
      // refund wallet on it, and `currency: 'BTC'` for a deal in BTC (USD
      // otherwise). A secure deal needs none of these.
      rail: { type: 'string', enum: ['CRYPTO', 'FIAT'] },
      currency: { type: 'string', pattern: '^[A-Za-z]{3}$' },
      buyerBankAccountId: { type: 'string' },
      chain: { type: 'string' },
      buyerRefundWallet: { type: 'string' },
    },
  },
};

// Ancillary-cost buffer: 10% of the invoice, funded alongside it and swept
// back to the buyer at COMPLETED if unused (controller fees, etc.).
const BUFFER_BPS = 1000;

// The platform's fee on a deal is a setting (settings.ts), 2% secure and 1%
// public by default: POST /v1/deals reads it, and the SecureX demo route
// (/v1/securex/deals) takes the secure one when its caller names none.

// Health
app.get('/health', async () => ({ status: 'ok', service: 'deal-engine' }));

// ===========================================================================
// AUTH
// ===========================================================================

/**
 * Issues either a full session or a short-lived pending-MFA token.
 *
 * The pending token proves only that the password step passed; `requireAuth`
 * and every operator guard reject it. It carries the subject so the second-
 * factor call knows who is completing, without that being client-supplied.
 */
async function completeLogin(reply: any, subject: {
  id: string; kind: 'OPERATOR' | 'CUSTOMER'; claims: Record<string, unknown>; userId: string;
}, extra: Record<string, unknown> = {}) {
  const enrolled = await mfa.hasFactor(subject.id);
  const demandFactor = MFA_ENFORCEMENT !== 'off' && enrolled;

  if (demandFactor) {
    const pending = app.jwt.sign(
      { sub: subject.id, kind: subject.kind, userId: subject.userId, mfa: 'pending' },
      { expiresIn: MFA_PENDING_TTL },
    );
    const factors = await mfa.listFactors(subject.id);
    return reply.send({
      mfaRequired: true,
      mfaToken: pending,
      methods: [...new Set(factors.map((f) => f.kind))],
    });
  }

  // `amr` records what actually established this session. Operator enforcement
  // reads it rather than re-querying enrollment, so registering a key mid-
  // session cannot retroactively upgrade a password-only session.
  const token = app.jwt.sign({ ...subject.claims, amr: ['pwd'] }, { expiresIn: SESSION_TTL_SECONDS });
  reply.setCookie('settlx_session', token, SESSION_COOKIE_OPTS);
  return reply.send({
    ...subject.claims,
    // Surfaced so the UI can prompt enrollment during the grace period rather
    // than the user discovering the requirement when it is switched on.
    mfaEnrolled: enrolled,
    mfaRequired: false,
    // What a caller adds to the reply alone, never to the token: the accepted
    // invitation's `dealId` the app lands on, the old seller register's `ok`.
    ...extra,
  });
}

// Rate limited per IP+email: bcrypt alone slows an attacker down, it does not
// stop sustained credential stuffing, and this endpoint guards the two accounts
// that make up the release quorum.
const loginRateLimit = {
  rateLimit: {
    max: 10,
    timeWindow: '15 minutes',
    keyGenerator: (req: any) => `${req.ip}:${String((req.body as any)?.email ?? '').toLowerCase()}`,
  },
};

app.post('/v1/auth/login', { config: loginRateLimit }, async (req, reply) => {
  const { email, password } = (req.body as any) ?? {};
  if (!email || !password) return reply.code(400).send({ error: 'email and password required' });

  const op = await repo.findOperatorByEmail(email);
  if (op) {
    const check = await verifyPassword(keys(), password, op.passwordHash);
    if (check.ok) {
      // Legacy un-peppered hash: upgrade it in place now that we hold the
      // plaintext, so the account is protected on the next login without a
      // reset or any user-visible step.
      if (check.needsRehash) {
        await repo.updateOperatorPasswordHash(op.id, await hashPassword(keys(), password))
          .catch((err) => app.log.error({ err, operatorId: op.id }, 'password pepper upgrade failed'));
      }
      return completeLogin(reply, {
        id: op.id,
        kind: 'OPERATOR',
        userId: op.id, // operators have no separate wallet user id
        claims: {
          sub: op.id, role: 'OPERATOR', institution: op.institution,
          email: op.email, displayName: op.displayName,
          // Carried in the token so enforcement needs no database read on
          // every request. Cleared by changing the password, which issues a
          // new token -- so a stale claim cannot outlive the condition.
          pwdTemp: op.mustChangePassword || undefined,
        },
      });
    }
  }

  const cust = await repo.findCustomerByEmail(email);
  if (cust) {
    const check = await verifyPassword(keys(), password, cust.passwordHash);
    if (check.ok) {
      if (check.needsRehash) {
        await repo.updateCustomerPasswordHash(cust.id, await hashPassword(keys(), password))
          .catch((err) => app.log.error({ err, customerId: cust.id }, 'password pepper upgrade failed'));
      }
      return completeLogin(reply, {
        id: cust.id,
        kind: 'CUSTOMER',
        userId: cust.userId,
        claims: {
          sub: cust.id, role: 'CUSTOMER', userId: cust.userId,
          party: cust.party, email: cust.email, displayName: cust.displayName,
          pwdTemp: cust.mustChangePassword || undefined,
        },
      });
    }
  }

  return reply.code(401).send({ error: 'invalid credentials' });
});

/**
 * Change your own password.
 *
 * The first route in this service that lets a user do that. Until now the
 * only way was a CLI an operator ran on the host, which meant an account
 * issued a temporary credential kept it indefinitely -- "temporary" was a
 * word in a handover note rather than a property of the system.
 *
 * The CURRENT password is required even though the session is already
 * authenticated. A session token can be stolen; re-proving the password means
 * a stolen token cannot be used to lock the real owner out of their own
 * account, which is otherwise the cheapest possible escalation.
 */
app.post('/v1/auth/password', { preHandler: requireAuth }, async (req: any, reply) => {
  const u = req.user;
  const { currentPassword, newPassword } = (req.body as any) ?? {};

  if (typeof newPassword !== 'string') {
    return reply.code(400).send({ error: 'newPassword is required' });
  }
  if (newPassword.length < 12) {
    return reply.code(400).send({ error: 'the new password must be at least 12 characters' });
  }
  if (typeof currentPassword === 'string' && newPassword === currentPassword) {
    // Otherwise "change your password" is satisfiable by retyping the one
    // that was handed to you, and the flag clears without anything changing.
    return reply.code(400).send({ error: 'the new password must differ from the current one' });
  }

  const isOperator = u.role === 'OPERATOR';
  const row = isOperator
    ? await repo.findOperatorById(u.sub)
    : await repo.findCustomerById(u.sub);
  if (!row) return reply.code(401).send({ error: 'subject no longer exists' });

  // RE-PROVE WHO IS AT THE KEYBOARD: the current password, or a passkey.
  //
  // The session alone is not enough. A session token can be stolen, and
  // taking over the password is how a stolen session becomes a permanent
  // one -- it locks the real owner out of even reporting it. So the change
  // costs a factor the thief does not have.
  //
  // Either factor is accepted because either is a fresh demonstration. A
  // passkey is the stronger of the two and is offered for that reason, not
  // as a convenience.
  //
  // DELIBERATELY NOT `requireStepUp`. That helper SKIPS the ceremony when no
  // credential is registered, which is right for a money movement under
  // `grace` enforcement and catastrophic here: it would mean an account with
  // no passkey could have its password changed on the session alone. This
  // gate has no skip -- one of the two must be supplied and must verify.
  const stepUp = (req.body as any)?.stepUp;
  let proved: 'password' | 'passkey' | null = null;

  if (typeof currentPassword === 'string' && currentPassword.length > 0) {
    const check = await verifyPassword(keys(), currentPassword, row.passwordHash);
    if (!check.ok) return reply.code(401).send({ error: 'the current password is not correct', code: 'REAUTH_FAILED' });
    proved = 'password';
  } else if (stepUp?.challenge && stepUp?.response) {
    const action = stepUpAction({ op: 'change-password', subjectId: u.sub });
    const ok = await mfa.completeWebAuthnAssertion(
      { id: u.sub, kind: isOperator ? 'OPERATOR' : 'CUSTOMER' } as any,
      stepUp.response, String(stepUp.challenge), 'STEP_UP', action,
    );
    if (!ok) {
      await repo.recordAudit(null, u.sub, 'PASSWORD_CHANGE_STEPUP_FAILED', { action })
        .catch(() => undefined);
      return reply.code(401).send({ error: 'the passkey assertion could not be verified', code: 'REAUTH_FAILED' });
    }
    proved = 'passkey';
  }

  if (!proved) {
    return reply.code(401).send({
      error: 'changing your password needs your current password or your passkey',
      code: 'REAUTH_REQUIRED',
      accepts: ['currentPassword', 'stepUp'],
      operation: { op: 'change-password', subjectId: u.sub },
    });
  }

  const hash = await hashPassword(keys(), newPassword);
  // Clears the flag in the same write as the hash. Two statements would
  // leave a window where the password is new and the account is still
  // locked to this one route.
  if (isOperator) await repo.updateOperatorPasswordHash(u.sub, hash, { clearMustChange: true });
  else await repo.updateCustomerPasswordHash(u.sub, hash, { clearMustChange: true });

  // Which factor was used is worth recording: a change proved by passkey
  // and one proved by a password are different events to an investigator.
  await repo.recordAudit(null, u.sub, 'PASSWORD_CHANGED', { self: true, provedBy: proved });

  // A fresh token without the flag. Reusing the old one would leave the
  // caller holding a session that is still refused everywhere.
  const claims = { ...u };
  delete claims.pwdTemp;
  delete claims.iat;
  delete claims.exp;
  const token = app.jwt.sign(claims, { expiresIn: SESSION_TTL_SECONDS });
  reply.setCookie('settlx_session', token, SESSION_COOKIE_OPTS);

  return reply.send({ ok: true });
});

/**
 * Self-service signup.
 *
 * Three constraints hold regardless of configuration, because each of them is
 * the difference between a signup form and a privilege-escalation route:
 *
 *  1. It creates a CUSTOMER and nothing else. `party` is taken from the body,
 *     but role is not — there is no input that reaches `createOperator`. An
 *     operator login is half of the 2-of-3 release quorum, enough to propose
 *     and co-sign the movement of escrowed funds; it is granted deliberately
 *     with `pnpm account:create`, never by filling in a form.
 *  2. The email is checked against BOTH tables. Allowing a customer to register
 *     an address that already belongs to an operator would let anyone shadow
 *     `settlx@settlx.co` and make every later support conversation ambiguous.
 *  3. It is rate limited per IP, and the limit is deliberately tighter than
 *     login's: each signup provisions nothing yet, but it is a row an
 *     unauthenticated caller creates.
 *
 * What a self-registered account can actually do is bounded, and worth stating
 * because it is the question that decides whether `open` is safe here: it can
 * author DRAFT deals and see its own. It cannot provision an escrow — that
 * happens at `finalise/cosign`, behind `requireOperator` — so it cannot cause a
 * contract deploy or spend the sponsor's XLM. Wallet provisioning funds via
 * Friendbot, which costs the platform nothing.
 *
 * SIGNUP_MODE=off closes it entirely, for a deployment that wants accounts
 * created only by invite or by hand.
 */
const SIGNUP_MODE = (process.env.SIGNUP_MODE ?? 'open').toLowerCase() as 'open' | 'off';

// Tighter than login's limiter: this one creates rows.
const signupRateLimit = {
  rateLimit: { max: 5, timeWindow: '1 hour', keyGenerator: (req: any) => req.ip },
};

const MIN_PASSWORD_LENGTH = 8;

app.post('/v1/auth/register', { config: signupRateLimit }, async (req, reply) => {
  if (SIGNUP_MODE !== 'open') {
    return reply.code(403).send({ error: 'self-service signup is closed on this deployment' });
  }

  const { email, password, displayName, party, rails: railsIn } = (req.body as any) ?? {};
  if (!email || !password) return reply.code(400).send({ error: 'email and password required' });
  // Platform modes: a new user is public, and deals on the rails they choose
  // here (crypto unless they say otherwise). Only SettlX makes a user secure.
  const rails = railsIn === undefined || railsIn === null || railsIn === '' ? 'CRYPTO' : parseRails(railsIn);
  if (!rails) return reply.code(400).send({ error: 'rails must be FIAT, CRYPTO or BOTH' });

  const normalised = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalised)) {
    return reply.code(400).send({ error: 'that does not look like an email address' });
  }
  if (String(password).length < MIN_PASSWORD_LENGTH) {
    return reply.code(400).send({ error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
  }
  const chosenParty = String(party ?? 'BUYER').toUpperCase();
  if (chosenParty !== 'BUYER' && chosenParty !== 'SELLER') {
    return reply.code(400).send({ error: 'party must be BUYER or SELLER' });
  }

  // Both tables. See constraint 2 above.
  if (await repo.findOperatorByEmail(normalised) || await repo.findCustomerByEmail(normalised)) {
    // Deliberately the same wording a real conflict would produce. Signup is
    // unauthenticated, so a distinct "that address is an operator" would let
    // anyone enumerate staff accounts.
    return reply.code(409).send({ error: 'an account already exists for that address' });
  }

  const name = typeof displayName === 'string' && displayName.trim()
    ? displayName.trim().slice(0, 120)
    : undefined;
  const userId = randomUUID();

  const customer = await repo.createCustomer({
    email: normalised,
    passwordHash: await hashPassword(keys(), String(password)),
    // No contact record yet — the directory entry is created when this account
    // first appears in a deal. `userId` is the join key for that, and for the
    // wallet, so it is minted here and never changes.
    userId,
    party: chosenParty,
    displayName: name,
    mode: 'PUBLIC',
    rails,
  });
  if (!customer) {
    // The unique index caught a signup that raced this one between the check
    // above and the insert.
    return reply.code(409).send({ error: 'an account already exists for that address' });
  }

  await repo.recordAudit(null, customer.id, 'CUSTOMER_SELF_REGISTERED', {
    party: chosenParty, mode: 'PUBLIC', rails, ip: req.ip,
  }).catch(() => undefined);

  // Signed in immediately: an account that exists but cannot be used until a
  // second, separate login is a worse first impression for no security gain —
  // the password was just proven to be theirs by being chosen.
  // Claims carry the PLAINTEXT values held here, not the row that came back:
  // `createCustomer` returns the sealed record, so `customer.email` and
  // `customer.displayName` are ciphertext. Putting those in a JWT would show
  // the user `v1.<iv>.<ct>` as their own name.
  return completeLogin(reply, {
    id: customer.id,
    kind: 'CUSTOMER',
    userId,
    claims: {
      sub: customer.id, role: 'CUSTOMER', userId,
      party: chosenParty, email: normalised, displayName: name ?? null,
    },
  });
});

// ---------------------------------------------------------------------------
// MFA — see docs/Authentication-Spec.md
// ---------------------------------------------------------------------------

/** Resolves a pending-MFA token into its subject. Rejects a full session. */
async function pendingSubject(req: any, reply: any): Promise<mfa.Subject | null> {
  const token = (req.body as any)?.mfaToken;
  if (!token) { reply.code(400).send({ error: 'mfaToken required' }); return null; }
  try {
    const claims: any = app.jwt.verify(token);
    if (claims.mfa !== 'pending') { reply.code(400).send({ error: 'not a pending-MFA token' }); return null; }
    return { id: claims.sub, kind: claims.kind, userId: claims.userId };
  } catch {
    reply.code(401).send({ error: 'pending-MFA token invalid or expired' });
    return null;
  }
}

/**
 * Rebuilds the full session once a second factor has been satisfied.
 *
 * `pwdTemp` is carried HERE as well as in the password path, and leaving it
 * out was a hole rather than an omission: an account issued a temporary
 * password that also had a second factor enrolled came out of this function
 * with the lock gone. Satisfying MFA is not the same as replacing a
 * credential somebody else chose -- the second factor proves the device,
 * and the thing being guarded is the password.
 */
async function issueSessionAfterMfa(reply: any, subject: mfa.Subject, method: string) {
  const claims = subject.kind === 'OPERATOR'
    ? await (async () => {
        const op = await repo.findOperatorById(subject.id);
        if (!op) return null;
        return {
          sub: op.id, role: 'OPERATOR', institution: op.institution,
          email: op.email, displayName: op.displayName,
          pwdTemp: op.mustChangePassword || undefined,
        };
      })()
    : await (async () => {
        const c = await repo.findCustomerById(subject.id);
        if (!c) return null;
        return {
          sub: c.id, role: 'CUSTOMER', userId: c.userId, party: c.party,
          email: c.email, displayName: c.displayName,
          pwdTemp: c.mustChangePassword || undefined,
        };
      })();

  if (!claims) return reply.code(401).send({ error: 'subject no longer exists' });

  const token = app.jwt.sign({ ...claims, amr: ['pwd', method] }, { expiresIn: SESSION_TTL_SECONDS });
  reply.setCookie('settlx_session', token, SESSION_COOKIE_OPTS);
  return reply.send({ ...claims, mfaRequired: false, mfaEnrolled: true });
}

// Rate limited: an unthrottled 6-digit check is brute-forceable inside the
// validity window regardless of how strong the factor nominally is.
const mfaRateLimit = {
  rateLimit: {
    max: 10,
    timeWindow: '15 minutes',
    keyGenerator: (req: any) => req.ip,
  },
};

/** Second factor at login: TOTP code or a recovery code. */
app.post('/v1/auth/mfa/verify', { config: mfaRateLimit }, async (req, reply) => {
  const subject = await pendingSubject(req, reply);
  if (!subject) return;
  const { code, recoveryCode } = (req.body as any) ?? {};

  if (recoveryCode) {
    if (!(await mfa.consumeRecoveryCode(subject.id, String(recoveryCode)))) {
      return reply.code(401).send({ error: 'invalid or already-used recovery code' });
    }
    // A recovery code is a break-glass credential, not a factor. It gets a
    // session but NOT the webauthn marker, so under MFA_ENFORCEMENT=on it
    // cannot be used to reach operator actions — only to re-enroll.
    return issueSessionAfterMfa(reply, subject, 'recovery');
  }

  if (!code) return reply.code(400).send({ error: 'code or recoveryCode required' });
  if (!(await mfa.verifyTotp(subject, String(code)))) {
    return reply.code(401).send({ error: 'invalid code' });
  }
  return issueSessionAfterMfa(reply, subject, 'totp');
});

app.get('/v1/auth/mfa/status', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  return reply.send({
    enforcement: MFA_ENFORCEMENT,
    factors: await mfa.listFactors(subject.id),
    recoveryCodesRemaining: await mfa.remainingRecoveryCodes(subject.id),
    meetsPolicy: await mfa.meetsPolicy(subject),
    sessionUsedWebAuthn: sessionUsedWebAuthn(u),
    // Surfaced so the UI can hide the security-key option rather than offering
    // a ceremony that will 503 — and so `checkup` on a host with
    // MFA_ENFORCEMENT=on but no RP ID is visibly misconfigured.
    webAuthnConfigured: mfa.webAuthnConfigured(),
  });
});

app.post('/v1/auth/mfa/totp/begin', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  // The secret is returned to the caller and echoed back on complete rather
  // than stored half-enrolled: an unconfirmed row would be a factor nobody can
  // satisfy, i.e. a lockout.
  return reply.send(mfa.beginTotpEnrollment(String(u.email ?? u.sub)));
});

app.post('/v1/auth/mfa/totp/complete', { preHandler: requireAuth, config: mfaRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  const { secret, code, label } = (req.body as any) ?? {};
  if (!secret || !code) return reply.code(400).send({ error: 'secret and code required' });

  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  if (!(await mfa.completeTotpEnrollment(subject, String(secret), String(code), label))) {
    return reply.code(400).send({ error: 'code did not match the secret' });
  }
  const codes = await mfa.issueRecoveryCodes(subject.id);
  // Shown exactly once — stored only as keyed hashes.
  return reply.send({ enrolled: true, recoveryCodes: codes });
});

app.post('/v1/auth/mfa/recovery-codes', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  if (!(await mfa.hasFactor(subject.id))) {
    return reply.code(409).send({ error: 'register a factor before issuing recovery codes' });
  }
  return reply.send({ recoveryCodes: await mfa.issueRecoveryCodes(subject.id) });
});

// --- WebAuthn -------------------------------------------------------------
//
// The only factor that resists phishing, and therefore the only one that
// satisfies MFA_ENFORCEMENT=on. TOTP is a customer baseline and an operator
// BACKUP: a convincing login page harvests a password and a 6-digit code
// together and replays both inside the window. A WebAuthn assertion signs the
// origin it was collected from, so the same attack produces a signature the
// server rejects.
//
// Both ceremonies return the challenge inside the options object and expect it
// echoed back on completion. It is not client state to be trusted: it was
// issued by the server into `auth_challenges` and is consumed there by a
// conditional UPDATE, so a replayed or expired challenge fails regardless of
// what the client sends.

app.post('/v1/auth/mfa/webauthn/register/begin', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (!mfa.webAuthnConfigured()) {
    return reply.code(503).send({ error: 'WebAuthn is not configured on this deployment' });
  }
  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  return reply.send(await mfa.beginWebAuthnRegistration(subject, String(u.email ?? u.sub)));
});

app.post('/v1/auth/mfa/webauthn/register/complete', { preHandler: requireAuth, config: mfaRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  const { response, challenge, label } = (req.body as any) ?? {};
  if (!response || !challenge) return reply.code(400).send({ error: 'response and challenge required' });

  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  const factor = await mfa.completeWebAuthnRegistration(subject, response, String(challenge), label);
  if (!factor) return reply.code(400).send({ error: 'registration could not be verified' });

  // Issued on the FIRST factor only. Re-issuing on every registration would
  // silently invalidate codes the user has already written down.
  const codes = (await mfa.listFactors(subject.id)).length === 1
    ? await mfa.issueRecoveryCodes(subject.id)
    : undefined;
  return reply.send({ enrolled: true, factorId: factor.id, recoveryCodes: codes });
});

app.post('/v1/auth/mfa/webauthn/login/begin', { config: mfaRateLimit }, async (req, reply) => {
  const subject = await pendingSubject(req, reply);
  if (!subject) return;
  if (!mfa.webAuthnConfigured()) {
    return reply.code(503).send({ error: 'WebAuthn is not configured on this deployment' });
  }
  return reply.send(await mfa.beginWebAuthnAssertion(subject, 'LOGIN'));
});

app.post('/v1/auth/mfa/webauthn/login/complete', { config: mfaRateLimit }, async (req, reply) => {
  const subject = await pendingSubject(req, reply);
  if (!subject) return;
  const { response, challenge } = (req.body as any) ?? {};
  if (!response || !challenge) return reply.code(400).send({ error: 'response and challenge required' });

  if (!(await mfa.completeWebAuthnAssertion(subject, response, String(challenge), 'LOGIN'))) {
    return reply.code(401).send({ error: 'assertion could not be verified' });
  }
  // 'webauthn' in `amr` is what MFA_ENFORCEMENT=on checks for. Nothing else
  // sets it — not TOTP, not a recovery code.
  return issueSessionAfterMfa(reply, subject, 'webauthn');
});

/**
 * Remove a second factor.
 *
 * COSTS A FACTOR, like changing a password, and for the same reason. Taking
 * the victim's passkey off the account is what a stolen session does to make
 * itself durable: the account drops to password-only, and every later sign-in
 * with a stolen password goes unchallenged.
 *
 * Either the current password or a passkey, never the session alone -- and
 * deliberately NOT passkey-only. Someone whose device died signs in with a
 * recovery code and then needs to remove the dead key; demanding the key to
 * remove the key is a lockout with no way out. Their password is a factor the
 * thief holding their cookie does not have, which is the whole test.
 *
 * The assertion is bound to THIS factor id. An assertion collected to remove
 * a dead key must not be replayable against the live one, which is the
 * removal an attacker actually wants.
 */
app.delete('/v1/auth/mfa/factors/:factorId', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { factorId } = req.params as any;
  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };

  const isOperator = u.role === 'OPERATOR';
  const owner = isOperator
    ? await repo.findOperatorById(u.sub)
    : await repo.findCustomerById(u.sub);
  if (!owner) return reply.code(401).send({ error: 'subject no longer exists' });

  const { currentPassword, stepUp } = (req.body as any) ?? {};
  let proved: 'password' | 'passkey' | null = null;

  if (typeof currentPassword === 'string' && currentPassword.length > 0) {
    const check = await verifyPassword(keys(), currentPassword, owner.passwordHash);
    if (!check.ok) return reply.code(401).send({ error: 'the current password is not correct', code: 'REAUTH_FAILED' });
    proved = 'password';
  } else if (stepUp?.challenge && stepUp?.response) {
    const action = stepUpAction({ op: 'remove-factor', factorId: String(factorId) });
    const ok = await mfa.completeWebAuthnAssertion(
      subject, stepUp.response, String(stepUp.challenge), 'STEP_UP', action,
    );
    if (!ok) {
      await repo.recordAudit(null, u.sub, 'FACTOR_REMOVE_STEPUP_FAILED', { action })
        .catch(() => undefined);
      return reply.code(401).send({ error: 'the passkey assertion could not be verified', code: 'REAUTH_FAILED' });
    }
    proved = 'passkey';
  }

  if (!proved) {
    return reply.code(401).send({
      error: 'removing a factor needs your current password or your passkey',
      code: 'REAUTH_REQUIRED',
      accepts: ['currentPassword', 'stepUp'],
      operation: { op: 'remove-factor', factorId: String(factorId) },
    });
  }

  // Refuse the removal that locks the operator out of their own platform:
  // under `on`, an operator with no WebAuthn credential cannot reach any
  // operator route, including the one that would let them enroll a new key.
  if (MFA_ENFORCEMENT === 'on' && subject.kind === 'OPERATOR') {
    const factors = await mfa.listFactors(subject.id);
    const target = factors.find((f) => f.id === factorId);
    const remainingWebAuthn = factors.filter((f) => f.kind === 'WEBAUTHN' && f.id !== factorId).length;
    if (target?.kind === 'WEBAUTHN' && remainingWebAuthn === 0) {
      return reply.code(409).send({
        error: 'this is your only security key and operator actions require one — register a replacement first',
      });
    }
  }

  // Counted BEFORE the removal, so the answer describes what the account is
  // left with rather than what it had. A user who has just taken their own
  // last factor off should be told, not left assuming 2FA is still on.
  const before = await mfa.listFactors(subject.id);

  if (!(await mfa.removeFactor(subject.id, String(factorId)))) {
    return reply.code(404).send({ error: 'factor not found' });
  }
  await repo.recordAudit(null, u.sub, 'FACTOR_REMOVED', { factorId: String(factorId), provedBy: proved })
    .catch(() => undefined);

  return reply.send({ removed: true, factorsRemaining: Math.max(before.length - 1, 0) });
});

// --- step-up authentication on money movement (Authentication-Spec §A2/A3) --
//
// A session proves who logged in this morning. It does not prove who is at the
// keyboard when a release executes — which is precisely the moment an attacker
// on a stolen session, or malware in the operator's browser, wants to act.
// Step-up demands a fresh authenticator assertion at that moment, bound to the
// specific payment.
//
// The binding is what makes it more than a presence check. A ceremony
// collected for "release deal A" cannot be presented for "release deal B", or
// for a different amount or payee, because the challenge is stored against the
// canonical action and `consumeChallenge` compares it. Without that, malware
// could let the operator authorise a small payment and reuse the assertion for
// a large one.
const STEP_UP_ENFORCEMENT = (process.env.STEP_UP_ENFORCEMENT ?? 'grace') as 'off' | 'grace' | 'on';

/**
 * Enforces step-up before a money-moving action. Returns true to proceed; on
 * false it has already sent the reply.
 *
 * `grace` is the default for the same reason it is for login MFA: demanding an
 * assertion from an operator who has not enrolled a key would stop every
 * release on the platform, including the ones needed to unwind whatever went
 * wrong. Under `grace` the requirement applies to everyone who CAN satisfy it,
 * so it becomes live for an operator the moment they enroll rather than waiting
 * on a flag someone has to remember to flip.
 */
async function requireStepUp(req: any, reply: any, operation: StepUpOperation): Promise<boolean> {
  if (STEP_UP_ENFORCEMENT === 'off') return true;

  const u = req.user;
  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  const action = stepUpAction(operation);

  if (!(await mfa.hasFactor(subject.id, 'WEBAUTHN'))) {
    if (STEP_UP_ENFORCEMENT === 'on') {
      reply.code(403).send({
        error: 'this action requires a security key; none is registered on your account',
        code: 'STEP_UP_ENROLLMENT_REQUIRED',
      });
      return false;
    }
    // Recorded, not silent: "we skipped the control" must be visible in the
    // audit trail, otherwise `grace` looks identical to `on` after the fact.
    await repo.recordAudit(
      (operation as any).dealId ?? null, subject.id, 'STEP_UP_SKIPPED',
      { action, reason: 'no WebAuthn credential registered', enforcement: STEP_UP_ENFORCEMENT },
    ).catch(() => undefined);
    return true;
  }

  const stepUp = req.body?.stepUp;
  if (!stepUp?.challenge || !stepUp?.response) {
    // 401 with the action echoed back, so the client can run the ceremony
    // against exactly what the server will check — rather than guessing at the
    // canonical form and failing consume.
    reply.code(401).send({
      error: 'step-up authentication required for this action',
      code: 'STEP_UP_REQUIRED',
      operation,
    });
    return false;
  }

  const ok = await mfa.completeWebAuthnAssertion(
    subject, stepUp.response, String(stepUp.challenge), 'STEP_UP', action,
  );
  if (!ok) {
    await repo.recordAudit(
      (operation as any).dealId ?? null, subject.id, 'STEP_UP_FAILED', { action },
    ).catch(() => undefined);
    reply.code(401).send({ error: 'step-up assertion could not be verified', code: 'STEP_UP_INVALID' });
    return false;
  }
  return true;
}

app.post('/v1/auth/mfa/step-up/begin', { preHandler: requireAuth, config: mfaRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  const operation = parseStepUpOperation((req.body as any)?.operation);
  if (!operation) return reply.code(400).send({ error: 'a recognised operation is required' });
  if (!mfa.webAuthnConfigured()) {
    return reply.code(503).send({ error: 'WebAuthn is not configured on this deployment' });
  }

  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  if (!(await mfa.hasFactor(subject.id, 'WEBAUTHN'))) {
    return reply.code(409).send({
      error: 'register a security key before authorising money movement',
      code: 'STEP_UP_ENROLLMENT_REQUIRED',
    });
  }
  // The action is computed here from the SAME function the enforcement uses, so
  // the challenge can never be bound to a description the check will not
  // recognise.
  return reply.send(await mfa.beginWebAuthnAssertion(subject, 'STEP_UP', stepUpAction(operation)));
});

app.post('/v1/auth/logout', async (_req, reply) => {
  reply.clearCookie('settlx_session', { path: '/' });
  return reply.send({ ok: true });
});

/**
 * Who am I, according to the cookie?
 *
 * This is what the app rebuilds its session from on every page load, so it
 * must carry the same claims `login` returned. It used to hand back a hand-
 * picked subset, and each omission was a feature that worked until the user
 * pressed refresh:
 *
 *   - `pwdTemp` -- without it a locked account reloads into the normal app
 *     while the server 428s every route. The one screen that could unlock it
 *     is the one the app has stopped showing.
 *   - `sub` -- the subject id a step-up operation has to name. Missing, the
 *     passkey route to changing a password binds its challenge to an empty
 *     id and the server rejects the operation outright.
 *
 * Built from the claims rather than re-listed, so the next claim that is
 * added is not the next thing to go missing here.
 */
app.get('/v1/auth/me', async (req, reply) => {
  try {
    await req.jwtVerify();
    const u = (req as any).user;
    // A pending-MFA token is not a session, and must not read as one here
    // either -- the app boots from this route, and answering it would put a
    // half-authenticated visitor inside the shell that every other route
    // then refuses.
    if (u?.mfa === 'pending') {
      return reply.code(401).send({ error: 'not authenticated' });
    }
    // The JWT's own bookkeeping is not part of the session the app holds.
    const { iat, exp, nbf, aud, iss, jti, amr, mfa, ...claims } = u;
    return reply.send(claims);
  } catch {
    return reply.code(401).send({ error: 'not authenticated' });
  }
});

// ===========================================================================
// DEALS — creation + authoring (Phase 1)
// ===========================================================================

// Short, speakable reference — `SX-260812-K7J2` reads over the phone in a way
// a 13-digit timestamp (`DEAL-1786315613723`) never will. Not globally
// sequential (no counter table to contend on); the day prefix plus a 4-char
// base36 suffix gives ~1.7M combinations per day, so a same-day collision is
// caught by `referenceBidx`'s unique constraint and retried rather than
// prevented up front.
function generateDealReference(): string {
  const day = new Date().toISOString().slice(2, 10).replace(/-/g, ''); // YYMMDD
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `SX-${day}-${suffix}`;
}

// Create a bare DRAFT deal (buyer only; milestones/docs/terms added after).
app.post('/v1/deals', { schema: createDealSchema, preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (!(await actsAs(u, 'BUYER'))) {
    return reply.code(403).send({ error: 'only a buyer can create a deal' });
  }
  // KYC gate. A verified counterparty is the whole premise of an escrow that a
  // bank will custody for: create an account, verify, then trade. Enforced on
  // creation rather than at funding so an unverified party never gets far
  // enough to put a counterparty's time into a deal that cannot settle.
  if (!(await repo.isKycApproved(u.userId))) {
    return reply.code(403).send({
      error: 'identity verification is required before creating a deal',
      code: 'KYC_REQUIRED',
    });
  }

  const b = req.body as any;
  const buyerId = u.userId;
  if (!b.sellerId) return reply.code(400).send({ error: 'sellerId required' });
  if (b.sellerId === buyerId) return reply.code(400).send({ error: 'buyer and seller must differ' });
  if (!UUID_RE.test(String(b.sellerId))) return reply.code(404).send({ error: 'unknown buyer or seller' });

  // Platform modes (modes.ts): both parties in one mode, a rail they share,
  // crypto only when secure, and what that rail needs. The stamp this returns
  // is the deal's for good; the parties' later settings do not change it.
  const [buyerC, sellerRow, invites] = await Promise.all([
    repo.customerByUserId(buyerId), repo.customerByUserId(b.sellerId), repo.invitesFor([b.sellerId]),
  ]);
  const invite = invites.get(b.sellerId) ?? null;
  // An invited seller who has not registered yet deals as the account the
  // invitation will open: public, crypto.
  const sellerC: Party | null = sellerRow ?? (invite?.status === 'PENDING' ? INVITED_SELLER : null);
  if (!buyerC || !sellerC) return reply.code(404).send({ error: 'unknown buyer or seller' });
  const [offered, sellerAccounts, refundAccount] = await Promise.all([
    offeredFiatCurrencies(),
    sellerRow ? repo.listBankAccounts(b.sellerId) : Promise.resolve([]),
    typeof b.buyerBankAccountId === 'string' && UUID_RE.test(b.buyerBankAccountId)
      ? repo.getBankAccount(b.buyerBankAccountId) : Promise.resolve(null),
  ]);
  const currency = normaliseCurrency(b.currency);
  const checked = checkCreate({
    buyer: buyerC, seller: sellerC, rail: b.rail,
    currency, offeredCurrencies: offered, sellerCurrencies: sellerAccounts.map((a) => a.currency),
    // Only the buyer's own account: someone else's is as good as none.
    buyerRefundAccount: refundAccount && refundAccount.userId === buyerId
      ? { id: refundAccount.id, userId: refundAccount.userId, currency: refundAccount.currency, verified: !!refundAccount.verifiedAt }
      : undefined,
    chain: typeof b.chain === 'string' ? b.chain.trim() : undefined,
    // The rails of the deal's currency: Bitcoin for BTC, the USD chains otherwise.
    availableChains: dealRails({ currency }),
    buyerRefundWallet: typeof b.buyerRefundWallet === 'string' ? b.buyerRefundWallet.trim() : undefined,
  });
  if (!checked.ok) {
    // A secure buyer's invitee registers public: until SettlX makes them
    // secure, the buyer is told it is waiting for SettlX, not that the modes differ.
    if (checked.refusal.code === 'MODE_MISMATCH' && secureInvitePending(invite, buyerId, sellerC.mode)) {
      return reply.code(409).send({ error: 'waiting for SettlX to enable secure dealing for this seller', code: 'SECURE_PENDING_FOR_SELLER' });
    }
    return reply.code(409).send({ error: checked.refusal.message, code: checked.refusal.code });
  }
  const btcDeal = isBtcDeal(checked.stamp);
  let totalAmount = String(b.totalAmount ?? '0');
  try {
    // A BTC amount is used in its stored form from here on; a USD or fiat one as it was given, as ever (the repository
    // stores it with two decimals).
    const stored = canonicalDealAmount(totalAmount, checked.stamp);
    if (btcDeal) totalAmount = stored;
  } catch (e) {
    if (e instanceof DealAmountError) return reply.code(400).send({ error: e.message });
    throw e;
  }
  // The schema pattern rejects non-numeric input but not zero — a deal for
  // nothing isn't meaningful and would divide-by-zero-adjacent every % based
  // milestone/buffer computation downstream.
  if (Number(totalAmount) <= 0) return reply.code(400).send({ error: 'totalAmount must be greater than zero' });
  // The fee is the platform's setting for the deal's privacy, never the request's: SettlX sets it,
  // and the deal keeps the fee it was created with.
  const feeBps = dealFeeFor(checked.stamp.privacy, await repo.getFeeSettings());
  // A Stellar refund wallet must exist and trust USDC, a Bitcoin one must not be SettlX's own, or no refund can ever
  // reach it; and in BTC, all the deal can owe the buyer (the price, what is left of the guaranty fund) must be amounts
  // Bitcoin can pay back to it.
  if (checked.stamp.chain && checked.stamp.buyerRefundWallet) {
    if (await refuseWalletCannotReceive(reply, checked.stamp.chain, checked.stamp.buyerRefundWallet)) return;
    const { chain, buyerRefundWallet } = checked.stamp;
    if (btcDeal && await refuseTooSmall(reply, refundsTooSmall({ totalAmount, feeBps }, () => bitcoinMinimumsOn(chain)(buyerRefundWallet)))) return;
  }
  // A fiat deal is stamped with the bank holding its currency now, and is in
  // that currency from end to end (the deal page names EUR, not USDC).
  const fiatCcy = checked.stamp.rail === 'FIAT' ? await repo.fiatCurrency(checked.stamp.currency!) : null;
  if (checked.stamp.rail === 'FIAT' && !fiatCcy) {
    return reply.code(409).send({ error: `${checked.stamp.currency} was just taken off the list`, code: 'CURRENCY_NOT_OFFERED' });
  }

  const feeAmount = dealFee(totalAmount, feeBps, checked.stamp);
  const bufferAmount = dealFee(totalAmount, BUFFER_BPS, checked.stamp);
  const fundedAmount = dealSum([totalAmount], checked.stamp);

  // The seller's country is never taken from the buyer's request — it is
  // resolved from the seller's own contact record, since it drives the
  // default governing law and must reflect the seller's actual registration,
  // not a value the counterparty could misstate.
  const contacts = await repo.listContacts();
  const sellerContact = contacts.find((c) => c.userId === b.sellerId);
  const sellerCountry: string | undefined = sellerContact?.country ?? undefined;
  const buyerCountry: string = b.buyerCountry;
  // Default per the standard private-international-law rule for sales of
  // goods (e.g. Rome I Regulation Art. 4): the law of the seller's country,
  // as the party performing the sale's characteristic obligation. The buyer
  // may override this explicitly at creation.
  const governingLawCountry: string | undefined = b.governingLawCountry ?? sellerCountry ?? undefined;

  // A user-supplied reference collides at most once in practice, and any
  // retry there would silently rewrite something the caller chose on
  // purpose — only the auto-generated form is worth retrying under the hood.
  const userSuppliedReference = typeof b.reference === 'string' && b.reference.trim().length > 0;
  const MAX_REFERENCE_ATTEMPTS = 5;
  let deal;
  for (let attempt = 1; ; attempt++) {
    try {
      deal = await repo.create({
        reference: userSuppliedReference ? b.reference : generateDealReference(),
        buyerId,
        sellerId: b.sellerId,
        // A BTC deal likewise is in BTC from end to end, whatever the request names.
        fundingCurrency: fiatCcy ? fiatCcy.code : btcDeal ? BTC.code : (b.fundingCurrency ?? 'USDC'),
        payoutCurrency: fiatCcy ? fiatCcy.code : btcDeal ? BTC.code : (b.payoutCurrency ?? 'USDC'),
        bankId: fiatCcy?.bankId,
        totalAmount, feeBps, feeAmount, feePayer: 'BUYER',
        bufferAmount,
        // privacy, rail and what the rail needs, from checkCreate above.
        ...checked.stamp,
        fundedAmount, context: emptyContext,
        // Fixed now, read later: a deal stays on the chain it was made on
        // even if this deployment moves (chain-wallets.ts chainOf).
        settlementChain: activeChain(),
        lcMode: b.lcMode ?? false,
        assetDescription: b.assetDescription,
        productType: b.productType,
        destinationPort: b.destinationPort,
        buyerCountry, sellerCountry, governingLawCountry,
        incoterm: b.incoterm,
        hsCode: b.hsCode, originCountry: b.originCountry, destinationCountry: b.destinationCountry,
      });
      break;
    } catch (e: any) {
      // drizzle-orm wraps the driver error in DrizzleQueryError, whose own
      // .code is undefined — the underlying PostgresError that actually
      // carries .code sits on .cause. Checking e.code alone always missed
      // this, so a same-day reference collision never actually retried; it
      // just threw on the first collision (see the identical bug fixed in
      // deal.repository.ts's wallet provisioners and buffer-ledger guard).
      const isUniqueViolation = String(e?.code ?? e?.cause?.code) === '23505';
      if (!isUniqueViolation || userSuppliedReference || attempt >= MAX_REFERENCE_ATTEMPTS) throw e;
      // else: same-day suffix collision — loop and try a fresh one.
    }
  }
  return reply.code(201).send(deal);
});

app.get('/v1/deals', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const q = req.query as any;
  const limit = Math.min(Number(q.limit ?? 50), 200);
  const offset = Math.max(Number(q.offset ?? 0), 0);
  const state = typeof q.state === 'string' && q.state ? q.state : undefined;
  const search = typeof q.q === 'string' && q.q.trim() ? q.q.trim() : undefined;
  // Buyers/sellers only ever see their own deals; operators see everything
  // and get the full filter set (this is what makes "my deals" meaningful —
  // the route used to be public and scope-free).
  // Fails CLOSED. The previous form was a ternary chain ending in `: {}`, so
  // any role that matched neither branch — notably party = 'INSPECTOR' — fell
  // through to the unrestricted operator view and could enumerate every deal on
  // the platform. That listing was the primitive that made the other IDOR
  // findings practically exploitable, since deal ids are otherwise unguessable.
  if (u.role === 'OPERATOR') {
    // Operators see who is on each side, and may sort by either. Names are
    // encrypted at rest, so a sort by name loads every matching deal, sorts
    // them here and then pages; the default (newest first) stays in SQL.
    const sort = q.sort === 'buyer' || q.sort === 'seller' ? q.sort : null;
    const page = sort ? await repo.list({ limit: 100_000, offset: 0, state, search }) : await repo.list({ limit, offset, state, search });
    const names = await repo.partyNames(page.items.flatMap((d: any) => [d.buyerId, d.sellerId]));
    let items = page.items.map((d: any) => ({
      ...d, buyerName: d.buyerId ? names[d.buyerId] ?? null : null, sellerName: d.sellerId ? names[d.sellerId] ?? null : null,
    }));
    if (sort) {
      const key = sort === 'buyer' ? 'buyerName' : 'sellerName';
      // Named parties A to Z, unnamed last; newest first within a party.
      items = items.sort((a: any, b: any) => {
        const x = a[key], y = b[key];
        if (x && !y) return -1;
        if (!x && y) return 1;
        const byName = String(x ?? '').localeCompare(String(y ?? ''), undefined, { sensitivity: 'base' });
        return byName || +new Date(b.createdAt) - +new Date(a.createdAt);
      }).slice(offset, offset + limit);
    }
    return { items, total: page.total };
  }
  // Each row as its reader may see it: a back-to-back sale's end buyer is not told where the trader is paid (b2b/view.ts).
  const asSeenBy = (page: { items: any[]; total: number }) => ({ ...page, items: page.items.map((d) => dealForViewer(d, viewerOf(u, d))) });
  // A trader is buyer on its purchases and seller on its sales: both lists in one.
  if (u.role === 'CUSTOMER' && u.userId && await repo.isTrader(u.userId)) {
    return asSeenBy(await repo.list({ limit, offset, state, search, partyId: u.userId }));
  }
  if (u.role === 'CUSTOMER' && u.party === 'BUYER') {
    return asSeenBy(await repo.list({ limit, offset, state, search, buyerId: u.userId }));
  }
  if (u.role === 'CUSTOMER' && u.party === 'SELLER') {
    return asSeenBy(await repo.list({ limit, offset, state, search, sellerId: u.userId }));
  }
  // Inspectors see only the deals they are actually assigned to.
  if (u.role === 'CUSTOMER' && u.userId) {
    const missions = await ctrl.missionsForController(u.userId).catch(() => []);
    const dealIds = [...new Set(missions.map((m: any) => m.dealId))];
    if (!dealIds.length) return { items: [], total: 0 };
    const all = await Promise.all(dealIds.map((d) => repo.get(String(d)).catch(() => null)));
    const items = all.filter(Boolean).filter((d: any) => !state || d.state === state);
    return { items: items.slice(offset, offset + limit), total: items.length };
  }
  return reply.code(403).send({ error: 'forbidden' });
});

/** Who is reading a deal, for what b2b/view.ts lets them see. */
function viewerOf(u: any, deal: any): Viewer {
  if (u?.role === 'OPERATOR') return u.institution === 'SETTLX' ? 'SETTLX' : 'OTHER';
  if (u?.userId && u.userId === deal.buyerId) return 'BUYER';
  if (u?.userId && u.userId === deal.sellerId) return 'SELLER';
  return 'OTHER';
}

/** A back-to-back deal's fee lines and pair view (b2b/view.ts); the inspection outcomes come from the sale's orders. */
async function b2bDealExtras(deal: any, viewer: Viewer) {
  const read = await repo.b2bLinkRead(deal.id);
  const verdicts = read && deal.b2bRole === 'PURCHASE' ? verdictsOf(await inspectionStore.ordersOf(read.link.saleDealId)) : new Map<number, string | null>();
  const decimals = read ? (await securexEnv()).decimals : 6;
  return b2bExtras({
    deal: { id: deal.id, b2bRole: deal.b2bRole ?? null, totalAmount: String(deal.totalAmount), feeBps: Number(deal.feeBps), b2bFeeBps: Number(deal.b2bFeeBps ?? 0) },
    viewer, read, decimals, verdicts,
  });
}

app.get('/v1/deals/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  // An erased deal has no parties left to check against and nothing to
  // show: anyone holding its link learns only that it was erased.
  const maybeErased = await repo.get(id);
  if (maybeErased?.erasedAt) {
    return reply.send({ id, state: maybeErased.state, erasedAt: maybeErased.erasedAt, settlementChain: maybeErased.settlementChain });
  }
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  const feeAmount = dealFee(deal.totalAmount, Number(deal.feeBps), deal);
  const bufferAmount = deal.bufferAmount ?? dealFee(deal.totalAmount, BUFFER_BPS, deal);
  // The platform fee is drawn FROM the buffer once the buffer is held by the
  // contract, so it is no longer added on top of it. Adding both would
  // over-state what the buyer owes by the fee, and the surplus returned at
  // close would quietly absorb the difference — a discrepancy nobody would
  // trace back to this line.
  const buyerTotalDue = dealSum(deal.bufferLocation === 'ESCROW'
    ? [deal.totalAmount, bufferAmount]
    : [deal.totalAmount, feeAmount, bufferAmount], deal);
  // A back-to-back deal: the fee on two lines, and what this viewer sees of the pair (b2b/view.ts).
  const viewer = viewerOf((req as any).user, deal);
  const pair = deal.b2bRole ? await b2bDealExtras(deal, viewer) : null;
  // A SettlX loan (deal loans): the buyer and SettlX see what is financed; buyerTotalDue is then what the buyer brings.
  const financed = seesLoan((req as any).user, deal) ? await loanStore.financedPrincipal(deal.id) : 0n;
  const loanFields = financed > 0n ? loanDueFields(buyerTotalDue, financed, (await securexEnv()).decimals) : {};
  // The counterparty this viewer invited and who has not registered yet (D7): the inviter only, PENDING or EXPIRED.
  // The invitee, an operator or an inspector never gets it. A failure to read it does not fail the view.
  const counterpartyInvite = await repo.counterpartyInviteFor(deal, (req as any).user).catch(() => null);
  return {
    // A back-to-back sale's end buyer is not told where the trader is paid (b2b/view.ts dealForViewer).
    ...dealForViewer(deal, viewer),
    feeAmount: pair ? pair.fee.feeAmount : feeAmount,
    b2bFeeAmount: pair ? pair.fee.b2bFeeAmount : feeLines(String(deal.totalAmount), Number(deal.feeBps), 0).b2bFeeAmount,
    backToBack: pair?.backToBack ?? false,
    ...(pair?.b2b ? { b2b: pair.b2b } : {}),
    bufferAmount,
    sellerPayout: dealSum([deal.totalAmount], deal),
    buyerTotalDue,
    feeSource: deal.bufferLocation === 'ESCROW' ? 'BUFFER_AT_COMPLETION' : 'ADDED_AT_FUNDING',
    feePayer: 'BUYER',
    ...loanFields,
    ...(counterpartyInvite ? { counterpartyInvite } : {}),
  };
});

/**
 * Money a public deal has released to a party that is not in the payout list
 * yet, because their stamped wallet cannot receive: the payout pass leaves it
 * on the party's deal address (still theirs) and collects it only once the
 * wallet can be paid (rails/public-payouts.ts), so it has no payout row to
 * show. The deal page says so ("waiting for your wallet"). Only a wallet
 * known not to receive counts: a Horizon that does not answer is nobody's
 * fault, and the buyer's address is not counted while it is still being
 * funded (that money is the deposit, not a refund).
 *
 * `held` is a BTC deal's money that waits on something else than the wallet:
 * the miner fee, or a quote of it (rails/btc-waiting.ts), wherever it is.
 */
async function publicMoneyWaiting(deal: any): Promise<{
  forWallet: Array<{ party: 'SELLER' | 'BUYER'; amount: string }>;
  held: Array<{ party: 'SELLER' | 'BUYER'; amount: string; reason: HeldAmount['reason'] }>;
}> {
  const none = { forWallet: [], held: [] };
  const cfg = securex();
  if (!cfg || deal.privacy !== 'PUBLIC' || deal.rail !== 'CRYPTO' || !deal.chain) return none;
  try {
    // In the deal's own token: a BTC deal's address holds mBTC.
    const { sx, env, hw } = await dealChain(deal);
    const onChain = deal.escrowContractId ? (await sx.readDeal(deal.escrowContractId)).state : null;
    const funding = stillFunding(onChain, deal.state);
    const waiting: Array<{ party: 'SELLER' | 'BUYER'; amount: string }> = [];
    const parties = [
      { party: 'SELLER' as const, userId: deal.sellerId, wallet: deal.sellerPayoutWallet },
      { party: 'BUYER' as const, userId: deal.buyerId, wallet: deal.buyerRefundWallet },
    ];
    if (isBtcDeal(deal)) {
      const btc = bitcoinRailForOnePass(deal.chain);
      if (!btc || !hw) return none;
      const holders = [];
      for (const p of parties) {
        if (!p.userId || !p.wallet || (p.party === 'BUYER' && funding)) continue;
        const holder = await dealKeyAddress(p.userId, deal.id);
        if (holder) holders.push({ party: p.party, wallet: p.wallet as string, holder });
      }
      const w = await btcAmountsWaiting(holders, {
        balance: (a) => sx.tokenBalance(a), collected: (a) => collectedFrom(hw, a), recorded: new Set(await repo.publicCollectRefs(deal.id)),
        payability: (to, gross) => btc.rail.payability(to, gross, btc.fees),
      });
      const f = (v: bigint) => ethers.formatUnits(v, env.decimals);
      return { forWallet: w.wallet.map((x) => ({ ...x, amount: f(x.amount) })), held: w.held.map((x) => ({ ...x, amount: f(x.amount) })) };
    }
    for (const p of parties) {
      if (!p.userId || !p.wallet || (p.party === 'BUYER' && funding)) continue;
      const holder = await dealKeyAddress(p.userId, deal.id);
      if (!holder) continue;
      const balance = await sx.tokenBalance(holder);
      const receives = balance === 0n ? null : await publicWalletReceives(deal.chain, p.wallet, stellarTrusts);
      if (!isWaitingForWallet({ party: p.party, wallet: p.wallet, holds: balance > 0n, receives, buyerStillFunding: funding })) continue;
      waiting.push({ party: p.party, amount: ethers.formatUnits(balance, env.decimals) });
    }
    return { forWallet: waiting, held: [] };
  } catch (e: any) {
    app.log.warn({ err: e?.message, dealId: deal.id }, 'could not tell what a public deal has waiting for a wallet');
    return none;
  }
}

/**
 * A public deal's payouts (to the seller's stamped wallet) and refunds (to
 * the buyer's), on the deal's chain, less the 0.2% transfer fee
 * (rails/public-payouts.ts). For both parties and SettlX operators. Status as
 * the payer keeps it: REQUESTED or BURNED (queued; BURNED waits for the hot
 * wallet to be refilled), PAID with its transaction, or HELD (the wallet
 * cannot receive, or the payment keeps failing: retried every pass).
 */
app.get('/v1/deals/:id/payouts', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (!isDealParty((req as any).user, deal)) return reply.code(404).send({ error: 'not_found' });
  // A public fiat deal's payouts are wire orders: GET /v1/deals/:id/wire.
  if (deal.privacy !== 'PUBLIC' || deal.rail !== 'CRYPTO') return reply.send({ network: null, withdrawFeeBps: Number(WITHDRAW_FEE_BPS), payouts: [], waitingForWallet: [] });
  // In the mirror of the deal's chain: a BTC deal's rows are in mBTC, whether or not its rail runs now.
  const decimals = mirrorDecimalsOn(deal.chain, (await securexEnv()).decimals);
  const f = (v: string) => ethers.formatUnits(BigInt(v), decimals);
  const rows = await repo.listPublicPayouts(id);
  // On a back-to-back sale the end buyer sees their own refunds only (b2b/view.ts hidesSellerMoney).
  const hide = hidesSellerMoney(viewerOf((req as any).user, deal), deal.b2bRole);
  const shown = hide ? rows.filter((w) => w.party === 'BUYER') : rows;
  const waiting = await publicMoneyWaiting(deal);
  // The buyer's own money, so not for the seller: what came for a BTC deal and is not credited, whatever state the deal is in.
  const btc = partyOf((req as any).user, deal) === 'SELLER' ? null : await btcDepositsOf(deal);
  return reply.send({
    network: deal.chain ?? null,
    // What the amounts below are in, when not dollars.
    ...(isBtcDeal(deal) ? { currency: BTC.code } : {}),
    withdrawFeeBps: Number(WITHDRAW_FEE_BPS),
    waitingForWallet: waiting.forWallet.filter((w) => !hide || w.party === 'BUYER'),
    // A BTC deal's amounts the Bitcoin miner fee holds, not anyone's wallet: MINER_FEE (too small for it now) or
    // NO_FEE_QUOTE (none to be had now). Tried again every pass.
    ...(isBtcDeal(deal) ? { heldAmounts: waiting.held.filter((w) => !hide || w.party === 'BUYER') } : {}),
    ...(btc ? { uncredited: bitcoinUncredited(btc) } : {}),
    payouts: shown.map((w) => ({
      id: w.id, purpose: w.purpose, party: w.party, milestoneSeq: w.milestoneSeq, reason: w.reason, network: w.network, destination: w.destination,
      gross: f(w.gross), fee: f(w.fee), net: f(w.net), status: w.status, payTx: w.payTx, error: w.error,
      // HELD: the wallet cannot receive, or the payment itself keeps failing.
      heldReason: heldReasonOf(w),
      createdAt: w.createdAt, updatedAt: w.updatedAt,
    })),
  });
});

// --- milestones (buyer authoring, DRAFT only) ---
app.put('/v1/deals/:id/milestones', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  const managed = managedRefusal(deal);
  if (managed) return sendRefusal(reply, managed);
  if (u.role !== 'CUSTOMER' || u.userId !== deal.buyerId) return reply.code(403).send({ error: 'only the buyer can edit milestones' });
  if (deal.state !== 'DRAFT') return reply.code(409).send({ error: 'milestones editable only in DRAFT' });
  const items = ((req.body as any)?.milestones ?? []) as Array<{ seq: number; title: string; description?: string; pct: number; inspection?: unknown }>;
  // A milestone's number picks its release and charge nonces (securex/nonces.ts); replaceMilestones refuses it too.
  if (!Array.isArray(items) || items.some((it) => !isMilestoneSeq(it?.seq))) {
    return reply.code(400).send({ error: `each milestone needs a whole number from 1 to ${MAX_MILESTONE_SEQ}` });
  }
  // An inspection's fee is a SecureX guaranty-fund charge (inspections/routes.ts): a deal settling elsewhere has none to pay it with.
  if (Array.isArray(items) && items.some((it) => it?.inspection) && chainOf(deal) !== 'securex') {
    return reply.code(409).send({ error: 'inspections are available on deals that settle on SecureX only', code: 'INSPECTION_NEEDS_SECUREX' });
  }
  const noInspection = items.some((it) => it?.inspection) ? btcProductRefusal(deal, 'INSPECTION') : null;
  if (noInspection) return sendRefusal(reply, noInspection);
  try { await repo.replaceMilestones(id, items); }
  catch (e: any) { return reply.code(400).send({ error: e.message }); }
  return reply.send(await repo.listMilestones(id));
});

// The deal's parties (and inspectors of its existing missions) only: a milestone carries its inspection site, a facility and a contact's phone number.
app.get('/v1/deals/:id/milestones', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  return repo.listMilestones(id);
});

// --- documents (hash-anchored): the deal's parties only (deal-documents.ts) ---
registerDealDocumentRoutes(app, { repo, requireAuth, loadDealForCaller, isDealParty });

// ===========================================================================
// CONTRACT AMENDMENTS — bilateral, off-chain paper trail (no state-machine
// or escrow impact). Either party proposes; only the OTHER party responds.
// ===========================================================================

app.post('/v1/deals/:id/amendments', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const { description } = (req.body as any) ?? {};
  if (!description || !String(description).trim()) return reply.code(400).send({ error: 'description required' });
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (deal.state === 'DRAFT' || deal.state === 'PROPOSED') {
    return reply.code(409).send({ error: 'edit the deal directly while it is still in DRAFT/PROPOSED; amendments apply once accepted' });
  }
  // A trader is the buyer of their purchase and the seller of their sale, whatever their session party.
  const sides = await sidesOf(u, deal);
  let party: 'BUYER' | 'SELLER';
  if (sides.buyer) party = 'BUYER';
  else if (sides.seller) party = 'SELLER';
  else return reply.code(403).send({ error: 'only the buyer or seller of this deal can propose an amendment' });

  const row = await repo.proposeAmendment(id, party, String(description).trim(), u.userId);
  return reply.code(201).send(row);
});

app.get('/v1/deals/:id/amendments', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (!isDealParty(u, deal)) return reply.code(403).send({ error: 'forbidden' });
  return repo.listAmendments(id);
});

async function respondToAmendment(id: string, amendmentId: string, status: 'ACCEPTED' | 'REJECTED', u: any, reply: any) {
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  const amendment = await repo.getAmendment(id, amendmentId);
  if (!amendment) return reply.code(404).send({ error: 'amendment not found' });
  if (amendment.status !== 'PROPOSED') return reply.code(409).send({ error: `amendment already ${amendment.status}` });

  const { buyer: isBuyer, seller: isSeller } = await sidesOf(u, deal);
  if (!isBuyer && !isSeller) return reply.code(403).send({ error: 'only the buyer or seller of this deal can respond' });
  const responderParty = isBuyer ? 'BUYER' : 'SELLER';
  if (responderParty === amendment.proposedBy) {
    return reply.code(403).send({ error: 'the proposing party cannot respond to their own amendment' });
  }

  const row = await repo.respondAmendment(id, amendmentId, status, u.userId);
  return reply.send(row);
}

app.post('/v1/deals/:id/amendments/:amendmentId/accept', { preHandler: requireAuth }, async (req, reply) => {
  const { id, amendmentId } = req.params as any;
  return respondToAmendment(id, amendmentId, 'ACCEPTED', (req as any).user, reply);
});
app.post('/v1/deals/:id/amendments/:amendmentId/reject', { preHandler: requireAuth }, async (req, reply) => {
  const { id, amendmentId } = req.params as any;
  return respondToAmendment(id, amendmentId, 'REJECTED', (req as any).user, reply);
});

// ===========================================================================
// DOCUMENT TEMPLATES — SettlX-maintained, per docType (+ optional country)
// ===========================================================================

const TEMPLATE_FILES_ROOT = join(process.cwd(), 'template-reference-files');
const KNOWN_DOC_TYPES = [
  'PURCHASE_CONTRACT', 'LETTER_OF_CREDIT', 'DEPOSIT_CERTIFICATE',
  'PROFORMA_INVOICE', 'COMMERCIAL_INVOICE', 'DELIVERY_NOTE', 'PACKING_LIST',
  'CERTIFICATE_OF_ORIGIN', 'INSURANCE_CERTIFICATE', 'CONTRACT_AMENDMENT',
];

app.post('/v1/document-templates', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { docType, countryCode, label, extraClauseText, extraFields } = (req.body as any) ?? {};
  if (!KNOWN_DOC_TYPES.includes(docType)) return reply.code(400).send({ error: 'invalid docType' });
  if (countryCode !== undefined && countryCode !== null && !/^[A-Z]{2}$/.test(countryCode)) {
    return reply.code(400).send({ error: 'countryCode must be an ISO-3166 alpha-2 code, or omitted for the docType-wide default' });
  }
  if (!label || !String(label).trim()) return reply.code(400).send({ error: 'label required' });
  if (extraFields !== undefined && !Array.isArray(extraFields)) {
    return reply.code(400).send({ error: 'extraFields must be an array of { label, value }' });
  }

  const row = await repo.upsertTemplate({
    docType, countryCode: countryCode ?? null, label: String(label).trim(),
    extraClauseText: extraClauseText ?? null,
    extraFields: (extraFields ?? []).map((f: any) => ({ label: String(f.label ?? ''), value: String(f.value ?? '') })),
    actorId: u.userId ?? u.sub,
  });
  // Not deal-scoped, so this doesn't join the per-deal hash-chained audit trail;
  // createdBy/updatedBy/updatedAt on the row itself is the accountability record.
  return reply.code(201).send(row);
});

// Live preview of a template being edited: renders it into the real PDF
// generator against made-up placeholder data, so an operator can see the
// extra clause/fields in situ before saving anything. Not deal-scoped, not
// persisted, no audit entry — purely a what-you-see-is-what-you-get check.
app.post('/v1/document-templates/preview', { preHandler: requireSettlx }, async (req, reply) => {
  const { docType, countryCode, lang, extraClauseText, extraFields } = (req.body as any) ?? {};
  if (!KNOWN_DOC_TYPES.includes(docType)) return reply.code(400).send({ error: 'invalid docType' });
  if (countryCode !== undefined && countryCode !== null && countryCode !== '' && !/^[A-Z]{2}$/.test(countryCode)) {
    return reply.code(400).send({ error: 'countryCode must be an ISO-3166 alpha-2 code, or omitted for the docType-wide default' });
  }
  if (extraFields !== undefined && !Array.isArray(extraFields)) {
    return reply.code(400).send({ error: 'extraFields must be an array of { label, value }' });
  }
  const chosenLang: Lang = lang === 'fr' ? 'fr' : 'en';

  const ctx = buildPreviewContext(docType as DocType, chosenLang, countryCode || null);
  ctx.templateExtraClause = extraClauseText || undefined;
  ctx.templateExtraFields = (extraFields ?? []).map((f: any) => ({ label: String(f.label ?? ''), value: String(f.value ?? '') }));

  const { buffer } = await generateDocumentPdf(docType as DocType, ctx);
  reply.header('Content-Type', 'application/pdf');
  reply.header('Content-Disposition', `inline; filename="preview_${docType}.pdf"`);
  return reply.send(buffer);
});

app.get('/v1/document-templates', { preHandler: requireOperator }, async () => {
  return repo.listTemplates();
});

app.get('/v1/document-templates/:id', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  const row = await repo.getTemplate(id);
  if (!row) return reply.code(404).send({ error: 'not_found' });
  return row;
});

app.delete('/v1/document-templates/:id', { preHandler: requireSettlx }, async (req, reply) => {
  const { id } = req.params as any;
  const row = await repo.getTemplate(id);
  if (!row) return reply.code(404).send({ error: 'not_found' });
  await repo.deleteTemplate(id);
  return reply.send({ ok: true });
});

// Upload a pre-made reference document (e.g. a lawyer-approved local format)
// for staff to consult. This is kept purely as a reference artifact — SettlX
// does not attempt to parse arbitrary uploaded files into the live template;
// the actual generated PDF only picks up the structured fields/clause above.
app.post('/v1/document-templates/:id/reference-file', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const row = await repo.getTemplate(id);
  if (!row) return reply.code(404).send({ error: 'not_found' });

  const file = await (req as any).file();
  if (!file) return reply.code(400).send({ error: 'no file' });
  const buf = await file.toBuffer();
  const sha256 = createHash('sha256').update(buf).digest('hex');

  mkdirSync(TEMPLATE_FILES_ROOT, { recursive: true });
  writeFileSync(join(TEMPLATE_FILES_ROOT, id), buf);

  // Best-effort text extraction so staff can read the reference document
  // in-app without downloading it. PDF only; failures are non-fatal.
  let textPreview: string | null = null;
  if (buf.subarray(0, 4).toString('ascii') === '%PDF') {
    try {
      const parser = new PDFParse({ data: buf });
      const result = await parser.getText();
      await parser.destroy();
      textPreview = result.text.slice(0, 8000);
    } catch (e: any) {
      app.log.warn({ err: e?.message, templateId: id }, 'reference file text extraction failed');
    }
  }

  const updated = await repo.setTemplateReferenceFile(id, file.filename, sha256, u.userId ?? u.sub, textPreview);
  return reply.send({
    id: updated.id, referenceFilename: updated.referenceFilename, referenceSha256: updated.referenceSha256,
    referenceTextPreview: updated.referenceTextPreview,
  });
});

app.get('/v1/document-templates/:id/reference-file', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  const row = await repo.getTemplate(id);
  if (!row || !row.referenceFilename) return reply.code(404).send({ error: 'no reference file' });
  const path = join(TEMPLATE_FILES_ROOT, id);
  if (!existsSync(path)) return reply.code(404).send({ error: 'file missing on disk' });
  reply.header('Content-Type', 'application/octet-stream');
  reply.header('Content-Disposition', contentDisposition('attachment', String(row.referenceFilename ?? 'download')));
  return reply.send(readFileSync(path));
});

// ===========================================================================
// OFFICIAL DOCUMENTS — contract, letter of credit, deposit certificate (PDF)
// ===========================================================================

const GENERATED_DOCS_ROOT = join(process.cwd(), 'generated-documents');

async function resolvePartyName(userId?: string | null): Promise<string> {
  if (!userId) return '—';
  const contacts = await repo.listContacts();
  const c = contacts.find((x) => x.userId === userId);
  if (c) return c.name;
  const cust = await repo.findCustomerByUserId(userId);
  if (cust?.displayName) return cust.displayName;
  if (cust?.email) return cust.email;
  return userId.slice(0, 8);
}

/**
 * RFC 5987 / RFC 6266 encoded Content-Disposition.
 *
 * Filenames here come from multipart uploads and were interpolated straight
 * into the header, so a name containing a double quote broke out of the quoted
 * string and let an uploader control what a later viewer saw as the download
 * name. Emits an ASCII-sanitised `filename` for old clients plus a UTF-8
 * `filename*`, and strips CR/LF outright.
 */
function contentDisposition(disposition: 'attachment' | 'inline', filename: string): string {
  const clean = filename.replace(/[\r\n]/g, '').slice(0, 200);
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function isDealParty(u: any, deal: any): boolean {
  if (u.role === 'OPERATOR') return true;
  return u.role === 'CUSTOMER' && (u.userId === deal.buyerId || u.userId === deal.sellerId);
}

/**
 * The caller is a customer acting as `want`: their own party, or a trader, who is both (b2b/trader.ts). The
 * trader flag is read from the database rather than the session, so a grant or a revocation holds at once.
 */
async function actsAs(u: any, want: 'BUYER' | 'SELLER'): Promise<boolean> {
  if (u?.role !== 'CUSTOMER' || !u.userId) return false;
  return partyAllows(u, want, u.party === want ? false : await repo.isTrader(u.userId));
}

/**
 * Which side of `deal` the caller acts on (b2b/trader.ts sidesOnDeal), as actsAs decides it: the trader flag is read
 * from the database only for a customer of this deal whose session party is not the side they are on.
 */
async function sidesOf(u: any, deal: any): Promise<{ buyer: boolean; seller: boolean }> {
  const side = u?.role === 'CUSTOMER' && u.userId
    ? (u.userId === deal.buyerId ? 'BUYER' : u.userId === deal.sellerId ? 'SELLER' : null) : null;
  return sidesOnDeal(u, deal, !!side && u.party !== side && await repo.isTrader(u.userId));
}

/**
 * Resolve a deal and assert the caller may see it. Returns the deal, or null
 * after having already sent the response.
 *
 * Every deal-scoped route must go through this. Previously most of them carried
 * only `requireAuth`, so any authenticated account could read any deal by id —
 * amounts, counterparties, milestone schedules, the audit trail — and in one
 * case anchor documents into someone else's deal.
 *
 * Inspectors are included deliberately: they are not buyer or seller, but an
 * inspector assigned to a milestone has to be able to load the deal they are
 * inspecting. Scoping them by assignment rather than by role is what keeps the
 * check from either breaking their workflow or opening the whole table to them.
 *
 * 404 rather than 403 on a non-party, so the endpoint does not confirm that a
 * given deal id exists to someone with no business knowing.
 */
async function loadDealForCaller(req: any, reply: any, dealId: string): Promise<any | null> {
  const u = req.user as any;
  const deal = await repo.get(dealId);
  if (!deal) { reply.code(404).send({ error: 'not_found' }); return null; }
  if (isDealParty(u, deal)) return deal;

  if (u.role === 'CUSTOMER' && u.userId) {
    const missions = await ctrl.missionsForDeal(dealId).catch(() => []);
    if (missions.some((m: any) => m.controllerId === u.userId)) return deal;
  }
  reply.code(404).send({ error: 'not_found' });
  return null;
}

const DOC_TYPE_OWNER: Record<string, 'BUYER' | 'SELLER' | 'EITHER'> = {
  PURCHASE_CONTRACT: 'BUYER', LETTER_OF_CREDIT: 'BUYER', DEPOSIT_CERTIFICATE: 'BUYER',
  PROFORMA_INVOICE: 'SELLER', COMMERCIAL_INVOICE: 'SELLER', DELIVERY_NOTE: 'SELLER', PACKING_LIST: 'SELLER',
  CERTIFICATE_OF_ORIGIN: 'SELLER', INSURANCE_CERTIFICATE: 'SELLER',
  CONTRACT_AMENDMENT: 'EITHER',
};
// Documents scoped to a single shipment/milestone rather than the whole deal.
const MILESTONE_SCOPED: Record<string, 'required' | 'optional'> = {
  DELIVERY_NOTE: 'required', PACKING_LIST: 'required', COMMERCIAL_INVOICE: 'optional', CERTIFICATE_OF_ORIGIN: 'optional',
};

app.post('/v1/deals/:id/documents/generate', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const {
    docType, lang, milestoneSeq, hsCode, logisticsDetails,
    originCountry, tradeAgreement, insurer, policyNumber, insuredValue, coverageType,
    amendmentId,
  } = (req.body as any) ?? {};
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });

  const owner = DOC_TYPE_OWNER[docType];
  if (!owner) return reply.code(400).send({ error: 'invalid docType' });
  // A trader issues the buyer's documents of their purchase and the seller's of their sale (sidesOf).
  const { buyer: isBuyerUser, seller: isSellerUser } = await sidesOf(u, deal);
  if (owner === 'BUYER' && !isBuyerUser) {
    return reply.code(403).send({ error: 'only the buyer can generate this document' });
  }
  if (owner === 'SELLER' && !isSellerUser) {
    return reply.code(403).send({ error: 'only the seller can generate this document' });
  }
  if (owner === 'EITHER' && !isBuyerUser && !isSellerUser) {
    return reply.code(403).send({ error: 'only the buyer or seller of this deal can generate this document' });
  }
  const chosenLang: Lang = lang === 'fr' ? 'fr' : 'en';

  const milestones = await repo.listMilestones(id);
  if (docType === 'PURCHASE_CONTRACT' && milestones.length === 0) {
    return reply.code(409).send({ error: 'add milestones before generating the purchase contract' });
  }
  if (docType === 'LETTER_OF_CREDIT' && !deal.lcMode) {
    return reply.code(409).send({ error: 'this deal is not issued as a Letter of Credit' });
  }
  if (docType === 'DEPOSIT_CERTIFICATE' && !deal.escrowContractId) {
    return reply.code(409).send({ error: 'escrow not provisioned yet' });
  }
  if (owner === 'SELLER' && docType !== 'PROFORMA_INVOICE' && deal.state !== 'ACTIVE' && deal.state !== 'COMPLETED') {
    return reply.code(409).send({ error: 'deal must be active (escrow funded) to issue this document' });
  }
  if (owner === 'SELLER' && docType === 'PROFORMA_INVOICE' && deal.state === 'DRAFT') {
    return reply.code(409).send({ error: 'submit the deal to the seller before issuing a proforma invoice' });
  }
  if (docType === 'INSURANCE_CERTIFICATE' && (!insurer || !policyNumber)) {
    return reply.code(400).send({ error: 'insurer and policyNumber are required — SettlX only formats a real, seller-declared policy, it never invents coverage' });
  }

  let amendment: Awaited<ReturnType<typeof repo.getAmendment>> | undefined;
  if (docType === 'CONTRACT_AMENDMENT') {
    if (!amendmentId) return reply.code(400).send({ error: 'amendmentId is required' });
    amendment = await repo.getAmendment(id, amendmentId);
    if (!amendment) return reply.code(404).send({ error: 'amendment not found' });
    if (amendment.status !== 'ACCEPTED') return reply.code(409).send({ error: 'amendment must be accepted by both parties before generating the document' });
  }

  // Milestone scoping (shipment-specific documents).
  const trancheAmounts = trancheTexts(String(deal.totalAmount), milestones, deal);
  let milestoneScope: { seq: number; title: string; pct: number; amount: string } | undefined;
  const scoping = MILESTONE_SCOPED[docType];
  if (scoping) {
    if (milestoneSeq === undefined || milestoneSeq === null) {
      if (scoping === 'required') return reply.code(400).send({ error: 'milestoneSeq is required for this document' });
    } else {
      const m = milestones.find((x) => x.seq === Number(milestoneSeq));
      if (!m) return reply.code(404).send({ error: 'milestone not found' });
      milestoneScope = { seq: m.seq, title: m.title, pct: m.pct, amount: trancheAmounts.get(m.seq)! };
    }
  }

  const [applicantName, beneficiaryName] = await Promise.all([
    resolvePartyName(deal.buyerId), resolvePartyName(deal.sellerId),
  ]);

  let fundTxHash: string | undefined;
  if (docType === 'DEPOSIT_CERTIFICATE') {
    const p = await repo.getProposal(id, 'FINALISE');
    fundTxHash = p?.txHash ?? undefined;
  }

  // Country-specific overrides SettlX has configured for this docType — falls
  // back to a docType-wide default, then to nothing (generic document).
  const template = await repo.resolveTemplate(docType, deal.sellerCountry);
  // A back-to-back sale: fee_amount holds the base fee written at creation, the escrow takes fee_bps (base plus the
  // back-to-back fee). The document says the whole fee and the back-to-back part of it.
  const b2bFeeBps = Number(deal.b2bFeeBps ?? 0);
  const fee = b2bFeeBps > 0
    ? { feeAmount: feeLines(String(deal.totalAmount), Number(deal.feeBps), 0).feeAmount, b2bFeeAmount: feeLines(String(deal.totalAmount), Number(deal.feeBps), b2bFeeBps).b2bFeeAmount }
    : { feeAmount: deal.feeAmount ?? undefined };

  const { buffer, sha256 } = await generateDocumentPdf(docType as DocType, {
    lang: chosenLang,
    reference: deal.reference,
    createdAt: new Date(),
    applicantName, beneficiaryName,
    assetDescription: deal.assetDescription ?? undefined,
    productType: deal.productType ?? undefined,
    destinationPort: deal.destinationPort ?? undefined,
    totalAmount: String(deal.totalAmount),
    fundingCurrency: deal.fundingCurrency,
    payoutCurrency: deal.payoutCurrency,
    ...fee,
    milestones: milestones.map((m) => ({
      seq: m.seq, title: m.title, pct: m.pct,
      amount: trancheAmounts.get(m.seq)!,
    })),
    refundDeadline: deal.refundDeadline,
    timelockWindowDays: Math.round((deal.timelockWindowSecs ?? 0) / 86400),
    escrowContractId: deal.escrowContractId ?? undefined,
    fundTxHash,
    fundedAmount: deal.fundedAmount ?? undefined,
    buyerCountry: deal.buyerCountry ?? undefined,
    sellerCountry: deal.sellerCountry ?? undefined,
    governingLawCountry: deal.governingLawCountry ?? undefined,
    incoterm: deal.incoterm ?? undefined,
    milestoneScope,
    // Free text a party types straight into a document that gets rendered
    // page by page — nothing upstream bounds it (no route `schema`, unlike
    // /v1/deals), so an accidental huge paste or a hostile one turns into a
    // PDF proportional to the input instead of failing fast. Same idea as the
    // bank-transfer note's slice(0, 300) elsewhere in this file.
    hsCode: typeof hsCode === 'string' && hsCode.trim() ? hsCode.trim().slice(0, 50) : undefined,
    logisticsDetails: typeof logisticsDetails === 'string' && logisticsDetails.trim() ? logisticsDetails.trim().slice(0, 2000) : undefined,
    originCountry: typeof originCountry === 'string' && originCountry.trim() ? originCountry.trim().toUpperCase().slice(0, 2) : undefined,
    tradeAgreement: typeof tradeAgreement === 'string' && tradeAgreement.trim() ? tradeAgreement.trim().slice(0, 200) : undefined,
    insurer: typeof insurer === 'string' && insurer.trim() ? insurer.trim().slice(0, 200) : undefined,
    policyNumber: typeof policyNumber === 'string' && policyNumber.trim() ? policyNumber.trim().slice(0, 100) : undefined,
    insuredValue: typeof insuredValue === 'string' && insuredValue.trim() ? insuredValue.trim().slice(0, 30) : undefined,
    coverageType: typeof coverageType === 'string' && coverageType.trim() ? coverageType.trim().slice(0, 200) : undefined,
    amendmentSeq: amendment?.seq,
    amendmentDescription: amendment?.description,
    amendmentDate: amendment?.respondedAt ?? undefined,
    amendmentProposedBy: amendment?.proposedBy,
    templateExtraClause: template?.extraClauseText ?? undefined,
    templateExtraFields: (template?.extraFields as Array<{ label: string; value: string }>) ?? undefined,
  });

  const docId = randomUUID();
  const dir = join(GENERATED_DOCS_ROOT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, docId), buffer);

  const filename = `${docType}_${deal.reference}_${chosenLang}.pdf`;
  const row = await repo.addGeneratedDocument({
    id: docId, dealId: id, docType, lang: chosenLang, filename, sha256, generatedBy: u.userId,
  });

  return reply.code(201).send({
    id: row.id, docType: row.docType, lang: row.lang, filename: row.filename,
    sha256: row.sha256, createdAt: row.createdAt,
  });
});

app.get('/v1/treasury/overview', { preHandler: requireOperator }, async (_req, reply) => {
  try {
    return await orch.treasuryOverview();
  } catch (e) {
    // 503 with the reason, not 500 with a stack. This read depends on a
    // chain being reachable and configured, and "the treasury figures are
    // unavailable because X" is something an operator can act on.
    return reply.code(503).send({ error: 'treasury figures unavailable', detail: (e as Error).message });
  }
});

app.get('/v1/dashboard/kpis', { preHandler: requireOperator }, async () => {
  // allSettled, NOT all.
  //
  // This is four independent reads and three of them are local database
  // queries. Under Promise.all a single failure in the fourth -- which
  // reaches a chain, over a network, for a figure nobody is about to act on
  // -- returns 500 for the entire dashboard, including the two action queues
  // an operator opened it to check. That is what happened: a treasury read
  // wanting a Stellar secret took out the whole page.
  //
  // A tile that cannot be computed says so. It does not report zero, because
  // a zero next to "fees" reads as "none collected" rather than "not
  // measured", and an operator cannot tell those apart.
  const [volume, controllers, disputes, treasury] = await Promise.allSettled([
    repo.kpiDealVolume(),
    repo.kpiControllerStats(),
    repo.kpiDisputeStats(),
    orch.treasuryOverview(),
  ]);

  const settled = <T,>(r: PromiseSettledResult<T>, what: string) => {
    if (r.status === 'fulfilled') return r.value;
    app.log.error({ err: r.reason, tile: what }, 'dashboard tile unavailable');
    return { unavailable: String((r.reason as Error)?.message ?? r.reason) };
  };

  return {
    volume: settled(volume, 'volume'),
    controllers: settled(controllers, 'controllers'),
    disputes: settled(disputes, 'disputes'),
    treasury: settled(treasury, 'treasury'),
  };
});

app.get('/v1/deals/:id/transactions', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (!isDealParty(u, deal)) return reply.code(403).send({ error: 'forbidden' });
  const rows = await repo.listTransactions(id);
  return rows.map((r) => ({ ...r, currency: r.currency ?? deal.payoutCurrency }));
});

app.get('/v1/deals/:id/documents/generated', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (!isDealParty(u, deal)) return reply.code(403).send({ error: 'forbidden' });
  return repo.listGeneratedDocuments(id);
});

app.get('/v1/deals/:id/documents/generated/:docId/download', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, docId } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (!isDealParty(u, deal)) return reply.code(403).send({ error: 'forbidden' });

  const row = await repo.getGeneratedDocument(docId);
  if (!row || row.dealId !== id) return reply.code(404).send({ error: 'document not found' });

  const path = join(GENERATED_DOCS_ROOT, id, docId);
  if (!existsSync(path)) return reply.code(404).send({ error: 'file missing on disk' });

  reply.header('Content-Type', 'application/pdf');
  reply.header('Content-Disposition', contentDisposition('attachment', String(row.filename ?? 'download')));
  return reply.send(readFileSync(path));
});

// --- terms: timelock window preset + optional inspector (buyer, DRAFT only) ---
app.post('/v1/deals/:id/terms', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  const managed = managedRefusal(deal);
  if (managed) return sendRefusal(reply, managed);
  if (u.role !== 'CUSTOMER' || u.userId !== deal.buyerId) return reply.code(403).send({ error: 'only the buyer' });
  if (deal.state !== 'DRAFT') return reply.code(409).send({ error: 'terms editable only in DRAFT' });
  const { timelockWindowSecs, inspectorId, governingLawCountry, incoterm } = (req.body as any) ?? {};
  if (timelockWindowSecs !== undefined && !TIMELOCK_PRESETS.includes(Number(timelockWindowSecs))) {
    return reply.code(400).send({ error: 'timelockWindowSecs must be a 14/30/60/90/120/180-day preset' });
  }
  if (governingLawCountry !== undefined && !/^[A-Z]{2}$/.test(governingLawCountry)) {
    return reply.code(400).send({ error: 'governingLawCountry must be an ISO-3166 alpha-2 code' });
  }
  if (incoterm !== undefined && incoterm !== null && !INCOTERMS_2020.includes(incoterm)) {
    return reply.code(400).send({ error: 'invalid incoterm' });
  }
  await db.update(schema.deals).set({
    ...(timelockWindowSecs !== undefined ? { timelockWindowSecs: Number(timelockWindowSecs) } : {}),
    ...(inspectorId !== undefined ? { inspectorId } : {}),
    ...(governingLawCountry !== undefined ? { governingLawCountry } : {}),
    ...(incoterm !== undefined ? { incoterm } : {}),
    updatedAt: new Date(),
  }).where(eq(schema.deals.id, id));
  return reply.send(await repo.get(id));
});

// --- handshake: buyer submits, seller accepts/rejects ---
app.post('/v1/deals/:id/submit', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (u.role !== 'CUSTOMER' || u.userId !== deal.buyerId) return reply.code(403).send({ error: 'only the buyer' });
  const ms = await repo.listMilestones(id);
  if (ms.length === 0) return reply.code(400).send({ error: 'add at least one milestone before submitting' });
  if (ms.reduce((a, m) => a + Number(m.pct), 0) !== 100) return reply.code(400).send({ error: 'milestones must sum to 100%' });
  await repo.submitProposal(id);
  return reply.send(await repo.get(id));
});

/**
 * The supplier accepts a purchase deal (spec §2 "Supplier acceptance"): the payout channel, checked as a public
 * seller's is (b2b/lifecycle.ts), stored on the deal and the link. A Stellar wallet must exist and trust USDC.
 */
async function answerPurchaseAccept(req: any, reply: any, deal: any) {
  const u = req.user;
  const body = (req.body as any) ?? {};
  const [supplier, link] = await Promise.all([repo.customerByUserId(u.userId), repo.linkOfPurchase(deal.id)]);
  if (!supplier || !link) return reply.code(404).send({ error: 'not_found' });
  const sale = await repo.get(link.saleDealId);
  const account = typeof body.sellerBankAccountId === 'string' && UUID_RE.test(body.sellerBankAccountId)
    ? await repo.getBankAccount(body.sellerBankAccountId) : null;
  const checked = checkPurchaseAccept({
    rail: deal.rail, currency: deal.currency ?? null, supplier: { userId: u.userId, mode: supplier.mode },
    requiredChain: requiredChainOf({ privacy: sale.privacy, rail: sale.rail, chain: sale.chain ?? null }),
    availableChains: availableRails(),
    account: account ? { id: account.id, userId: account.userId, currency: account.currency, verified: !!account.verifiedAt } : undefined,
    wallet: typeof body.sellerPayoutWallet === 'string' ? body.sellerPayoutWallet : undefined,
    chain: typeof body.chain === 'string' ? body.chain.trim() : undefined,
  });
  if (!checked.ok) return reply.code(409).send({ error: checked.refusal.message, code: checked.refusal.code });
  if (checked.stamp.chain && checked.stamp.sellerPayoutWallet
    && await refuseWalletCannotReceive(reply, checked.stamp.chain, checked.stamp.sellerPayoutWallet)) return;
  try { await repo.acceptPurchase(deal.id, checked.channel, checked.stamp); }
  catch (e: any) {
    if (String(e?.message) === 'deal not in PROPOSED state') return reply.code(409).send({ error: 'deal not in PROPOSED state' });
    throw e;
  }
  return reply.send(await repo.get(deal.id));
}

/**
 * What the rider gates (b2b/carve-out.ts riderAcceptGate, riderResignGate) read and check with: the table rebuilt now,
 * the trader's ApproveRider signature checked as every signed step is, against the seller's key for this deal.
 */
function riderGateDeps(req: any, deal: any) {
  return {
    readTable: () => riderTableOf(deal),
    verify: async (rider: RiderTable, signature: string) => {
      const token = await dealToken(repo, deal);
      return checkApprovalSignature(
        { env: () => securexEnv(token), dealKey: dealKeyAddress, dealPq: () => dealPqLive(repo)(deal), partyKey: dealPartyKey(repo) }, await approvalDeal(deal), 'SELLER', { kind: 'rider' }, { signature }, { rider },
      );
    },
    warn: (detail: Record<string, unknown>, message: string) => req.log.warn({ dealId: deal.id, ...detail }, message),
  };
}

/**
 * The trader signs the supplier's carve-out again on an accepted sale not yet funded (final review I1): the signature
 * given at acceptance no longer matches the table as it stands (a hot wallet or an escrow that changed), so the funding
 * refuses the sale (b2b/rider.ts), and an accepted sale cannot be accepted again. The new one replaces it, checked as at
 * acceptance. Its audit is on the platform log, naming the sale alone: the sale's history is its end buyer's to read.
 */
app.post('/v1/deals/:id/rider', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  const party = u.role === 'CUSTOMER' && u.userId === deal.sellerId ? 'SELLER'
    : u.role === 'CUSTOMER' && u.userId === deal.buyerId ? 'BUYER' : null;
  const g = await riderResignGate(
    party, { state: deal.state, funded: !!(deal.context as any)?.escrowFunded },
    async () => (await repo.liveLinkOfSale(id))?.state ?? null,
    ((req.body as any) ?? {}).riderSignature, riderGateDeps(req, deal),
  );
  if (!g.ok) return sendRefusal(reply, g.refusal);
  await repo.savePartySignature({ dealId: id, action: actionName({ kind: 'rider' }), ...g.save });
  await repo.recordAudit(null, u.userId, 'B2B_RIDER_RESIGNED', { saleDealId: id });
  return reply.send({ ok: true });
});

app.post('/v1/deals/:id/accept', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (u.role !== 'CUSTOMER' || u.userId !== deal.sellerId) return reply.code(403).send({ error: 'only the seller' });
  // Once. Accepting again would rewrite what the seller is paid to after the
  // deal was agreed (repo.sellerAccept checks again, on the locked row).
  if (acceptRefusedInState(deal.state)) return reply.code(409).send({ error: 'deal not in PROPOSED state' });
  // A purchase deal (b2b/): no escrow to sign for and no mode match, only where the supplier is paid.
  if (deal.b2bRole === 'PURCHASE') return answerPurchaseAccept(req, reply, deal);
  // A linked sale: the trader accepts it only once the supplier accepted the purchase.
  const link = await repo.liveLinkOfSale(id);
  const noPurchase = saleAcceptRefusal(link, link ? (await repo.get(link.purchaseDealId))?.state ?? null : null);
  if (noPurchase) return sendRefusal(reply, noPurchase);
  // The inspection site is a deal term: the seller names it for each inspected milestone before agreeing.
  const noSite = siteRefusal(await repo.listMilestones(id));
  if (noSite) return reply.code(noSite.status).send({ error: noSite.error, code: noSite.code });
  // Platform modes (modes.ts): both parties still in the deal's mode, and on
  // a public deal what the seller is paid to: a verified bank account of
  // their own in the deal's currency, or a wallet on the deal's chain.
  if (!deal.buyerId) return reply.code(404).send({ error: 'unknown buyer or seller' });
  const sellerId: string = u.userId;
  const [buyerC, sellerC] = await Promise.all([repo.customerByUserId(deal.buyerId), repo.customerByUserId(sellerId)]);
  if (!buyerC || !sellerC) return reply.code(404).send({ error: 'unknown buyer or seller' });
  const body = (req.body as any) ?? {};
  const payout = typeof body.sellerBankAccountId === 'string' && UUID_RE.test(body.sellerBankAccountId)
    ? await repo.getBankAccount(body.sellerBankAccountId) : null;
  const accepted = checkAccept({
    deal: { privacy: deal.privacy as any, rail: deal.rail as any, currency: deal.currency, chain: deal.chain },
    buyer: buyerC, seller: sellerC, sellerUserId: sellerId,
    // Only the seller's own account; checkAccept checks the owner again.
    sellerPayoutAccount: payout && payout.userId === sellerId
      ? { id: payout.id, userId: payout.userId, currency: payout.currency, verified: !!payout.verifiedAt }
      : undefined,
    sellerPayoutWallet: typeof body.sellerPayoutWallet === 'string' ? body.sellerPayoutWallet.trim() : undefined,
  });
  if (!accepted.ok) return reply.code(409).send({ error: accepted.refusal.message, code: accepted.refusal.code });
  // A Stellar payout wallet must exist and trust USDC, a Bitcoin one must not be SettlX's own, or nothing can ever be
  // paid to it; and every tranche of a BTC deal must be one Bitcoin can carry there, its miner fee counted.
  if (deal.chain && accepted.stamp.sellerPayoutWallet) {
    if (await refuseWalletCannotReceive(reply, deal.chain, accepted.stamp.sellerPayoutWallet)) return;
    if (isBtcDeal(deal)) {
      const minimum = bitcoinMinimumsOn(deal.chain);
      const sellerWallet = accepted.stamp.sellerPayoutWallet;
      // The tranches, then all it can owe the buyer: the miner fee may have risen since the deal was created.
      if (await refuseTooSmall(reply, acceptTooSmall(deal as any, await smallestAmounts(deal), sellerWallet, minimum))) return;
    }
  }
  // On SecureX, accepting IS the seller's signature on activation: the
  // escrow activates on buyer and seller alone, and this is the seller's
  // moment to give theirs. Accepting moves no money: funding comes at
  // finalisation.
  if (!(await gateSecurexApproval(reply, deal, 'SELLER', { kind: 'activate' }, body))) return;
  // A linked sale: the trader's approval of the supplier's carve-out, which the escrow is given before funding
  // (DealEscrow.setRider, securex/settlement.ts ensureRider). Checked and kept now, as the activate signature is.
  const riderGate = await riderAcceptGate(link?.state ?? null, body.riderSignature, riderGateDeps(req, deal));
  if (!riderGate.ok) return sendRefusal(reply, riderGate.refusal);
  if (riderGate.save) await repo.savePartySignature({ dealId: id, action: actionName({ kind: 'rider' }), ...riderGate.save });
  // A public deal: the seller's payout permit, given once, now. A back-to-back sale, secure too: the trader's
  // return permit, without which SettlX could never collect the trader's share of a tranche (modes-guards.ts).
  if (!(await gatePartyPermit(reply, deal, sellerId, 'SELLER', body.payoutPermit))) return;
  // The payout stamp, the acceptance and the transition, in one transaction.
  try { await repo.sellerAccept(id, accepted.stamp); }
  catch (e: any) {
    if (String(e?.message) === 'deal not in PROPOSED state') return reply.code(409).send({ error: 'deal not in PROPOSED state' });
    if (String(e?.message) === 'B2B_PURCHASE_NOT_ACCEPTED') return sendRefusal(reply, PURCHASE_NOT_ACCEPTED);
    throw e;
  }
  return reply.send(await repo.get(id));
});
app.post('/v1/deals/:id/reject', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (u.role !== 'CUSTOMER' || u.userId !== deal.sellerId) return reply.code(403).send({ error: 'only the seller' });
  // A linked sale sent back to the buyer takes its purchase and the link with it, in the same transaction (b2b/).
  await repo.rejectSale(id);
  return reply.send(await repo.get(id));
});

/**
 * Cancel a deal before it is funded (deal-cancel.ts): the buyer, or a SettlX
 * operator with a step-up, while the escrow holds nothing and no
 * finalisation is funding it. What the buyer already deposited goes back by
 * the passes that already handle a CANCELLED deal: on a public crypto deal
 * the payout pass refunds the buyer's deal address to the refund wallet
 * (reason REFUND), on a public fiat deal the fiat payout pass refunds what
 * its wires issued there to the refund bank account (REFUND), on a secure
 * one the account sweep credits it to the buyer's account. So on a public
 * deal the buyer gives the refund permit now if they have a deal address and
 * have not given it yet.
 */
app.post('/v1/deals/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = typeof id === 'string' && UUID_RE.test(id) ? await repo.get(id) : null;
  // Who may cancel is settled before anything is read off the chain.
  if (!deal) return reply.code(404).send({ error: 'not_found' });
  if (!cancelActor(u, deal)) return reply.code(403).send({ error: 'only the buyer of this deal or SettlX can cancel it' });
  // A purchase deal: cancelled alone only before the trader accepted the sale; the link undone with it.
  if (deal.b2bRole === 'PURCHASE') {
    const link = await repo.linkOfPurchase(id);
    const locked = link && link.state !== 'CANCELLED' ? purchaseCancelRefusal((await repo.get(link.saleDealId))!.state) : null;
    if (locked) return sendRefusal(reply, locked);
    const actor = cancelActor(u, deal)!;
    if (actor === 'SETTLX') {
      if (MFA_ENFORCEMENT === 'on' && !sessionUsedWebAuthn(u)) {
        return reply.code(403).send({
          error: 'this session was not established with a security key; operator actions require WebAuthn',
          code: 'WEBAUTHN_REQUIRED',
        });
      }
      if (!(await requireStepUp(req, reply, { op: 'deal-cancel', dealId: id }))) return;
    }
    try { await repo.cancelPurchase(id, actor === 'BUYER' ? 'buyer' : 'settlx'); }
    catch (e: any) {
      const m = String(e?.message);
      if (m === 'B2B_PAIR_LOCKED') return sendRefusal(reply, purchaseCancelRefusal('ACCEPTED')!);
      if (m === 'DEAL_NOT_CANCELLABLE') return reply.code(409).send({ error: 'this purchase is active with its sale: it ends with the sale', code: 'DEAL_NOT_CANCELLABLE' });
      throw e;
    }
    await repo.recordAudit(null, u.sub ?? u.userId, 'B2B_UNLINKED', { purchaseDealId: id, saleDealId: link?.saleDealId ?? null, by: actor });
    return reply.send(await repo.get(id));
  }
  const proposal = await repo.getProposal(id, 'FINALISE');
  let onChain: string | null = null;
  if (deal.escrowContractId && chainOf(deal) === 'securex') {
    const cfg = securexOr503(reply);
    if (!cfg) return;
    try { onChain = (await cfg.sx.readDeal(deal.escrowContractId)).state; }
    catch (e: any) {
      req.log.warn({ err: e?.message }, 'could not read the escrow before cancelling');
      return reply.code(502).send({ error: 'the escrow could not be read to check it holds nothing: try again' });
    }
  }
  const refusal = cancelRefusal({ caller: u, deal: deal as any, onChain, fundingUnderWay: finaliseUnderWay(proposal as any) });
  if (refusal) return reply.code(refusal.status).send({ error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}) });
  const actor = cancelActor(u, deal!)!;
  if (actor === 'SETTLX') {
    if (MFA_ENFORCEMENT === 'on' && !sessionUsedWebAuthn(u)) {
      return reply.code(403).send({
        error: 'this session was not established with a security key; operator actions require WebAuthn',
        code: 'WEBAUTHN_REQUIRED',
      });
    }
    if (!(await requireStepUp(req, reply, { op: 'deal-cancel', dealId: id }))) return;
  }
  // A public deal refunds the buyer's deal address on to their refund wallet
  // (crypto) or, by a wire order, their refund bank account (fiat): the hot
  // wallet must be allowed to collect from it. Only the buyer can sign that;
  // an operator's cancel leaves it to the buyer to give it. Not asked while the
  // deal's token cannot be resolved and nothing was paid in (permitBeforeCancel).
  const buyerAddress = actor === 'BUYER' && deal!.privacy === 'PUBLIC' && chainOf(deal!) === 'securex' && hotWallet()
    ? await dealKeyAddress(u.userId, id) : null;
  if (buyerAddress && !(await permitBeforeCancel(
    () => gatePartyPermit(reply, deal, u.userId, 'BUYER', ((req.body as any) ?? {}).refundPermit),
    async () => await repo.addressHasCreditedDeposit(buyerAddress) || (await repo.arrivalsForDeal(id)).length > 0,
  ))) return;
  try { await repo.cancelDeal(id, actor === 'BUYER' ? 'buyer' : 'settlx'); }
  catch (e: any) {
    if (String(e?.message) === 'DEAL_NOT_CANCELLABLE') {
      return reply.code(409).send({
        error: 'only a deal whose escrow is not funded yet can be cancelled: once it is funded, a refund ends it',
        code: 'DEAL_NOT_CANCELLABLE',
      });
    }
    throw e;
  }
  await repo.recordAudit(id, u.sub ?? u.userId, 'DEAL_CANCELLED', {
    by: actor, from: deal!.state, privacy: deal!.privacy, rail: deal!.rail, chain: deal!.chain ?? null,
  });
  if (deal.b2bRole === 'SALE') {
    const purchaseId = await repo.cancelPurchaseOfSale(id, 'system');
    if (purchaseId) await repo.recordAudit(null, 'system', 'B2B_UNLINKED', { purchaseDealId: purchaseId, saleDealId: id, by: 'SALE_CANCELLED' });
  }
  // An escrow created on chain and never funded is cancelled there too, best
  // effort: it holds nothing, so a failure is logged and never undoes the cancel.
  if (onChain === 'Created' && deal.escrowContractId) {
    try {
      const { txHash } = await securex()!.sx.cancelDeal(deal.escrowContractId);
      await repo.recordAudit(id, 'system', 'SECUREX_DEAL_CANCELLED', { dealId: deal.escrowContractId, txHash });
    } catch (e: any) {
      req.log.warn({ dealId: id, err: e?.message }, 'the deal is cancelled; cancelling its empty escrow on chain failed');
    }
  }
  return reply.send(await repo.get(id));
});

// ===========================================================================
// VALIDATOR FINALISATION — deal-level 2-of-3 (kind=FINALISE)
// ===========================================================================

/**
 * Does a Stellar account exist and trust the rail's USDC? Asked of Horizon
 * through the rail (receivesAsset: only "no such account" is a no, any other
 * failure throws); with no Stellar rail here it cannot be paid, so it cannot
 * receive. What walletReceives (modes.ts) is given.
 */
const stellarTrusts = (address: string): Promise<boolean> => {
  const rail = stellarRail();
  return rail ? receivesAsset(rail, address) : Promise.resolve(false);
};

/**
 * The least a BTC deal pays at once, in mBTC units: to its seller, its smallest tranche; to its buyer on a refund, that
 * tranche, left alone, with what is left of the fund (the escrow gives both back in one transaction).
 */
async function smallestAmounts(deal: any): Promise<{ tranche: bigint; refund: bigint }> {
  const d = await approvalDeal(deal);
  const { total, buffer, fee } = amountsOf(d, BTC.mirrorDecimals);
  const tranche = d.milestones.map((m) => trancheOf(d, total, m.seq)).reduce((least, t) => (t < least ? t : least), total);
  return { tranche, refund: tranche + buffer - fee };
}

/**
 * A refund or payout wallet that cannot be paid on its chain: 409
 * WALLET_CANNOT_RECEIVE. Horizon (or our Bitcoin rail) failing to answer is
 * not the wallet's fault: 503 RAIL_UNAVAILABLE. Returns true when it has
 * answered.
 */
async function refuseWalletCannotReceive(reply: any, chain: string, wallet: string): Promise<boolean> {
  let cannot;
  try { cannot = await walletReceives(chain, wallet, stellarTrusts, (address) => bitcoinWalletRefusal(chain, address)); }
  catch (e: any) {
    reply.log?.warn?.({ err: e?.message, chain }, 'could not check that a wallet can receive');
    reply.code(503).send({
      error: chain.startsWith('stellar-')
        ? 'the Stellar network could not be asked whether this wallet can receive USDC: try again'
        : `this wallet could not be checked on ${chain} now: try again`,
      code: 'RAIL_UNAVAILABLE',
    });
    return true;
  }
  if (!cannot) return false;
  reply.code(409).send({ error: cannot.message, code: cannot.code });
  return true;
}

/** A payment of a BTC deal Bitcoin could not carry (rails/bitcoin/minimum.ts). Returns true when it has answered. */
async function refuseTooSmall(reply: any, check: ReturnType<typeof payoutTooSmall>): Promise<boolean> {
  const refusal = await check;
  if (!refusal) return false;
  // Its figures beside the sentence, so the app words them itself.
  reply.code(refusal.status).send({ error: refusal.error, code: refusal.code, ...(refusal.figures ?? {}) });
  return true;
}

/**
 * Public money moves deal in, deal out, on its own rail (parts B and C of
 * platform modes), through SecureX: a public crypto deal from its own deposit
 * on its own chain (part B), a public fiat deal from what its wires issued to
 * the buyer's deal address (part C). A public deal settled anywhere but
 * SecureX, or with no rail stamped, is not funded, so no public money can
 * enter the secure accounts path.
 */
function refusePublicFunding(reply: any, deal: { privacy: string; rail?: string | null; settlementChain?: string | null; context?: any }): boolean {
  if (publicOffSecurex(deal, chainOf(deal))) {
    reply.code(409).send({ error: 'a public deal is funded through SecureX only', code: 'PUBLIC_FUNDING_NOT_READY' });
    return true;
  }
  if (!fundingBlocked(deal)) return false;
  reply.code(409).send({ error: 'a public deal with no rail is not funded', code: 'PUBLIC_FUNDING_NOT_READY' });
  return true;
}

/**
 * State-transition half of activation: assumes the escrow is already funded
 * (by whichever path got it there — automatic mint or a confirmed bank wire)
 * and flips the deal to ACTIVE (and a linked purchase with it), then opens
 * an inspection order for each inspected milestone (inspections/order-machine.ts
 * requestOrders): the deal is validated, so the operator can ask Outspection
 * for quotes.
 */
async function finalizeActivation(dealId: string): Promise<{ state: string; inspectionOrders: number }> {
  await repo.updateContext(dealId, { escrowFunded: true, fullyFunded: true });
  await repo.markActivated(dealId);
  // A linked sale takes its purchase to ACTIVE in the same transaction (b2b/): the purchase has no escrow to fund.
  await repo.finaliseWithLinkedPurchase(dealId, 'settlx+delubac');
  const inspectionOrders = await openInspectionOrders(dealId);

  const deal = await repo.get(dealId);
  return { state: deal!.state, inspectionOrders };
}

/**
 * An inspection order for each inspected milestone of a deal just activated
 * (inspections/order-machine.ts requestOrders), how many were opened.
 *
 * Best effort: the deal is active either way. A milestone left without an
 * order shows on its inspection card, and SettlX opens it from there
 * (POST /v1/deals/:id/milestones/:seq/inspection/reopen). One milestone at
 * a time, so one that fails does not leave the others without theirs.
 */
async function openInspectionOrders(dealId: string): Promise<number> {
  let inspectionOrders = 0;
  try {
    // None on a deal in BTC: no milestone of one takes an inspection (PUT milestones), and none could be paid.
    if (btcProductRefusal(await repo.get(dealId), 'INSPECTION')) return 0;
    for (const m of (await repo.listMilestones(dealId)).map(toMilestoneInspection)) {
      try {
        inspectionOrders += (await inspections.requestOrders(inspectionCtx, dealId, [m], 'system')).length;
      } catch (e: any) {
        // A 409 is a concurrent validation that opened this milestone's order
        // first (the unique index on live orders): it is open, as wanted.
        if (e instanceof InspectionRefused && e.status === 409) {
          app.log.info({ dealId, seq: m.seq }, 'inspection order already opened by a concurrent validation');
        } else {
          app.log.warn({ dealId, seq: m.seq, err: e?.message }, 'inspection order not opened at activation');
        }
      }
    }
  } catch (e: any) {
    app.log.warn({ dealId, err: e?.message }, 'inspection orders not opened at activation');
  }
  return inspectionOrders;
}

/**
 * Funds the escrow and activates the deal. Escrow must already be
 * provisioned (finalise/cosign does this for every deal). Called once the
 * finalise quorum is met, for every deal: a public crypto deal is funded
 * from its deposit, a public fiat one from what its confirmed wires issued
 * to the buyer's deal address (fiat/runtime.ts), a secure one as before.
 */
async function activateDeal(dealId: string): Promise<{ state: string; inspectionOrders: number; fundTxHash?: string }> {
  // The caller holds the deal's funding claim (repo.claimFunding). If the fund
  // call fails, nothing reached the escrow: the claim is given back so the
  // deal can be funded again or cancelled. If the escrow was funded and the
  // activation after it fails, the claim is kept: the escrow holds money,
  // so the deal must not become cancellable, and an operator finishes it.
  let funding;
  try { funding = await orch.fundEscrow(dealId); }
  catch (e) {
    await repo.releaseFundingClaim(dealId).catch(() => undefined);
    throw e;
  }
  const r = await finalizeActivation(dealId);
  return { ...r, fundTxHash: funding.fundTxHash };
}

/**
 * Claim the funding of a deal before provisioning or funding its escrow
 * (repo.claimFunding): 409 with the reason when it is not ACCEPTED, already
 * funded, or someone else is funding it now. Returns true when claimed.
 */
async function claimFundingOr409(reply: any, dealId: string): Promise<boolean> {
  try { await repo.claimFunding(dealId); return true; }
  catch (e: any) {
    if (!(e instanceof FundingClaimRefused)) throw e;
    reply.code(409).send({ error: e.message });
    return false;
  }
}

app.post('/v1/deals/:id/finalise/propose', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const deal = await repo.get(id);
  const managed = managedRefusal(deal);
  if (managed) return sendRefusal(reply, managed);
  if (deal?.state !== 'ACCEPTED') return reply.code(409).send({ error: 'deal not in ACCEPTED state' });
  // Finalisation funds the deal: refused for a public one before any approval is taken.
  if (refusePublicFunding(reply, deal)) return;
  if (!(await screenBeforeFunding(reply, deal))) return;
  // The buyer funds this step, so the buyer is one of the two who authorise it.
  const approver = await resolveApprover(req, reply, deal, ['SETTLX', 'BUYER']);
  if (!approver) return;
  // The buyer's approval of finalisation carries both of their signatures on
  // SecureX: activation, and the permit that lets the relay fund the deal
  // from their address without them sending anything.
  if (approver === 'BUYER') {
    const b = (req.body as any) ?? {};
    if (!(await gateSecurexApproval(reply, deal, 'BUYER', { kind: 'activate' }, { signature: b.activateSignature }))) return;
    // A public crypto deal: the buyer's refund permit, applied before the
    // funding permit is checked, since both use the address's permit nonce.
    if (!(await gatePartyPermit(reply, deal, (req as any).user.userId, 'BUYER', b.refundPermit))) return;
    if (!(await gateSecurexApproval(reply, deal, 'BUYER', { kind: 'permit' }, { signature: b.permitSignature, permitDeadline: b.permitDeadline }))) return;
    if (await depositStillComing(reply, deal)) return;
    if (await accountStillShort(reply, deal)) return;
    if (await loanFundingRefused(reply, deal)) return;
  }
  const p = await repo.createProposal(id, 'FINALISE', approver);
  return reply.code(201).send({
    kind: 'FINALISE', status: p.status, approvals: p.approvals,
    threshold: p.threshold, signaturesCollected: (p.approvals as any[]).length,
  });
});

app.post('/v1/deals/:id/finalise/cosign', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const dealForApproval = await repo.get(id);
  if (!dealForApproval) return reply.code(404).send({ error: 'not_found' });
  const managed = managedRefusal(dealForApproval);
  if (managed) return sendRefusal(reply, managed);
  // Only an accepted deal is finalised: not one cancelled meanwhile (whose
  // open finalisation the cancel closed, so addApproval would refuse too).
  if (dealForApproval.state !== 'ACCEPTED') return reply.code(409).send({ error: 'deal not in ACCEPTED state' });
  // The quorum below provisions the escrow and funds it (provisionEscrow,
  // activateDeal): refused for a public deal before any approval is recorded.
  if (refusePublicFunding(reply, dealForApproval)) return;
  if (!(await screenBeforeFunding(reply, dealForApproval))) return;
  const approver = await resolveApprover(req, reply, dealForApproval, ['SETTLX', 'BUYER']);
  if (!approver) return;
  // The buyer's approval of finalisation carries both of their signatures on
  // SecureX: activation, and the permit that lets the relay fund the deal
  // from their address without them sending anything.
  if (approver === 'BUYER') {
    const b = (req.body as any) ?? {};
    if (!(await gateSecurexApproval(reply, dealForApproval, 'BUYER', { kind: 'activate' }, { signature: b.activateSignature }))) return;
    // A public crypto deal: the buyer's refund permit, applied before the
    // funding permit is checked, since both use the address's permit nonce.
    if (!(await gatePartyPermit(reply, dealForApproval, (req as any).user.userId, 'BUYER', b.refundPermit))) return;
    if (!(await gateSecurexApproval(reply, dealForApproval, 'BUYER', { kind: 'permit' }, { signature: b.permitSignature, permitDeadline: b.permitDeadline }))) return;
    if (await depositStillComing(reply, dealForApproval)) return;
    if (await accountStillShort(reply, dealForApproval)) return;
    if (await loanFundingRefused(reply, dealForApproval)) return;
  }
  let p;
  try { p = await repo.addApproval(id, 'FINALISE', approver); }
  catch (e: any) { return reply.code(409).send({ error: e.message }); }
  const collected = (p.approvals as any[]).length;
  if (collected < p.threshold) {
    return reply.send({ status: 'PROPOSED', signaturesCollected: collected, threshold: p.threshold });
  }
  // For a crypto-funded deal this call goes on to mint the invoice and buffer
  // into the contract, so it moves money despite reading as administrative.
  if (!(await requireStepUp(req, reply, { op: 'deal-finalise', dealId: id }))) return;

  // The funding is claimed under the deal row lock before anything is
  // provisioned or funded: a cancel cannot cross it (cancelDeal refuses a
  // claimed deal), nor can a second execution of the same quorum.
  if (!(await claimFundingOr409(reply, id))) return;

  // threshold met -> provision escrow, in the deal's token (its currency's
  // mirror on a public fiat deal), then fund it
  let contractId: string, timelockWindowSecs: number;
  try {
    await repo.updateContext(id, { multisigThresholdMet: true });
    ({ contractId, timelockWindowSecs } = await orch.provisionEscrow(id));
    await repo.updateContext(id, { escrowProvisioned: true });
  } catch (e) {
    // Nothing funded: the claim is given back.
    await repo.releaseFundingClaim(id).catch(() => undefined);
    throw e;
  }
  // Snapshot deadline for display (documents, "refund by"); the contract's
  // rolling timelock is what actually gets enforced and moves forward on release.
  await repo.setRefundDeadline(id, new Date(Date.now() + timelockWindowSecs * 1000));

  // Every deal is funded here, a public fiat one too: from what its wires
  // issued to the buyer's deal address, as a public crypto deal is from its
  // deposit (depositStillComing refused the buyer's approval while short).
  let activated: Awaited<ReturnType<typeof activateDeal>>;
  try { activated = await activateDeal(id); }
  catch (e) {
    // activateDeal gave the funding claim back: the deal can be funded again once this is resolved, by finalising again.
    // A short lender was audited where it was found (loans/disburse.ts); it is logged here, as at approval.
    if (e instanceof LoanLenderShortError) app.log.warn({ dealId: id, needed: e.needed.toString(), balance: e.balance.toString() }, 'the lender wallet cannot pay an accepted loan in');
    // A back-to-back sale's rider: what failed is for the log, never the answer, and never its message (calldata).
    logRiderFailure(app.log, id, e);
    // A stale funding permit: the buyer approves again (a new permit is stored), and the quorum met runs the funding.
    // An operator whose approval met the quorum is told it is the buyer's to do.
    const r = fundingErrorReply(e, approver);
    if (r) return reply.code(r.status).send(r.body);
    throw e;
  }
  const { state, inspectionOrders, fundTxHash } = activated;
  await repo.markProposalExecuted(id, 'FINALISE', fundTxHash ?? '');
  return reply.send({ status: 'EXECUTED', state, escrowContractId: contractId, inspectionOrders });
});

// ===========================================================================
// WALLETS
// ===========================================================================

// A customer may only ever act on their own wallet (the frontend only ever
// calls these with its own session's userId via useUser()) — these routes
// used to have no auth guard at all, meaning anyone who guessed a userId
// could list/register a withdrawal destination or withdraw from it.
function ownsWallet(req: any, userId: string): boolean {
  const u = req.user;
  return u?.role === 'CUSTOMER' && u?.userId === userId;
}

// ===========================================================================
// KYC — verify a party before it can trade
//
// Field model mirrors the RWA-Experts implementation (tiers, statuses, document
// types) so the two stay compatible. What is NOT carried over is the automation
// around it: OCR extraction and liveness detection guess at a decision that an
// operator records here explicitly, and a demo to a prospective custodian needs
// the decision and its audit trail, not the robot.
// ===========================================================================

app.get('/v1/kyc/me', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.send({ status: 'NOT_APPLICABLE' });
  const row = await repo.kycForUser(u.userId);
  // No row is a state, not an error: it is what every new account looks like,
  // and the UI needs to tell those apart from a rejection.
  if (!row) return reply.send({ status: 'NONE', tier: 0 });
  // documentNumber is deliberately NOT returned. The applicant already knows
  // it, and echoing it back puts a passport number in every browser cache and
  // proxy log between here and them for no gain.
  //
  // Nor is the document check. It is the reviewer's aid, and showing an
  // applicant exactly which typed field disagrees with the document is a
  // tutorial in making the next attempt agree.
  //
  // And never the sanctions screen: telling an applicant they are being
  // looked at as a possible sanctions match is tipping off.
  //
  // The registry lookup stays with the reviewer too, and so does what was
  // read off each owner's document, for the same reason as the applicant's.
  const { documentNumber, documentRef, documentBackRef, documentCheck, sanctionsCheck, selfieRef, livenessCheck, registryCheck, ...safe } = row as any;
  const kyb = await kybOf(row);
  return reply.send({
    ...safe,
    documentOnFile: !!documentRef,
    documentBackOnFile: !!documentBackRef,
    // That the selfie check passed, and nothing about how the face compared.
    selfieDone: livenessCheck?.verdict === 'passed',
    companyDocuments: kyb.documents.map((d) => ({ kind: d.kind, uploadedAt: d.uploadedAt })),
    people: kyb.people.map((p: any) => ({
      id: p.id, isOwner: p.isOwner, isDirector: p.isDirector, sharePct: p.sharePct === null ? null : Number(p.sharePct),
      legalName: p.legalName, dateOfBirth: p.dateOfBirth, nationality: p.nationality, documentType: p.documentType,
      documentOnFile: !!p.documentRef, documentBackOnFile: !!p.documentBackRef,
    })),
    ownersDeclared: !!row.ownersDeclaredAt,
    missing: kyb.missing,
  });
});

/** A submission's company documents and people, and what is still missing. */
async function kybOf(row: any) {
  const [documents, people] = await Promise.all([repo.kybDocuments(row.id), repo.kybPeople(row.id)]);
  return { documents, people, missing: kybMissing({ ...row, documents, people }) };
}

// ---------------------------------------------------------------------------
// The server's own check of the identity document (kyc/document-check.ts).
// Runs in the background after every upload and every change of details.
// ---------------------------------------------------------------------------

const documentCheckDeps = {
  // A getter: the key service is installed at boot, after this module loads.
  get keys() { return keys(); },
  loadRow: (id: string) => repo.kycById(id) as Promise<KycRowForCheck | null>,
  store: (row: KycRowForCheck, check: DocumentCheck) => repo.setKycCheck(row.id, row.userId, check, {
    front: row.documentSha256 ?? null, back: row.documentBackSha256 ?? null,
  }),
  fetchBlob: getBlob,
  readMrz,
  // The verdict only: what the document said is in the encrypted check, and
  // the log has no need of a second copy.
  audit: (row: KycRowForCheck, verdict: string) => repo.recordAudit(null, row.userId, 'KYC_DOCUMENT_CHECKED', {
    submissionId: row.id, verdict,
  }).then(() => undefined).catch(() => undefined),
  now: () => new Date(),
  log: app.log,
};

function checkDocumentInBackground(submissionId: string) {
  void runDocumentCheck(documentCheckDeps, submissionId)
    // The MRZ may carry a name the applicant did not type: screen it too.
    .then((check) => { if (check?.state === 'done' && check.mrz) return screenSubmission(submissionId); })
    .catch((e) => app.log.error({ err: e, submissionId }, 'KYC document check crashed'));
}

// ---------------------------------------------------------------------------
// Sanctions screening (kyc/sanctions/). The official lists are downloaded by
// this process, kept on disk next to the document store, refreshed twice a
// day, and every application is screened again whenever a list changes.
// ---------------------------------------------------------------------------

// Inside the document store's directory: it is the one place the service's
// sandbox lets it write (systemd ReadWritePaths), and it is already backed up.
// The store's own objects live under two-hex-digit folders, so this name
// cannot collide with them.
const sanctionsDir = process.env.SANCTIONS_PATH
  ?? (process.env.DOC_STORAGE_PATH ? join(resolvePath(process.env.DOC_STORAGE_PATH), 'sanctions-lists') : null);
const sanctions = new SanctionsLists(sanctionsDir, fetch, app.log);

// Politically exposed persons (kyc/pep/): OpenSanctions' collection, in
// Postgres, refreshed daily. PEP_SCREENING=off leaves it unloaded, and every
// PEP screen then says `unavailable` rather than `clear`.
const pepStore = new PepStore(pg, fetch, app.log);
const pepEnabled = process.env.PEP_SCREENING !== 'off';

/**
 * Screens one application -- the applicant, the company, and its owners and
 * directors -- against the sanctions lists and the PEP collection, and
 * records it; audits a NEW potential match of either kind.
 */
async function screenSubmission(submissionId: string): Promise<SanctionsCheck | null> {
  const row: any = await repo.kycById(submissionId);
  if (!row || row.status === 'ERASED') return null;
  const people: any[] = await repo.kybPeople(row.id);
  const applicant = { ...row, people };
  const check: SanctionsCheck = {
    ...screenApplicant(sanctions, applicant),
    pep: await screenPeps(pepStore, applicant).catch((e) => {
      app.log.warn({ err: e, submissionId }, 'PEP screening failed');
      return { status: 'unavailable' as const, hits: [], fetchedAt: pepStore.status().fetchedAt, stale: pepStore.stale() };
    }),
  };
  await repo.setSanctionsCheck(row.id, row.userId, check);
  if (check.status === 'review' && row.sanctionsCheck?.status !== 'review') {
    await repo.recordAudit(null, row.userId, 'SANCTIONS_POTENTIAL_MATCH', {
      submissionId: row.id,
      hits: check.hits.filter((h) => !h.discounted).map((h) => h.ref),
    }).catch(() => undefined);
  }
  if (check.pep?.status === 'review' && row.sanctionsCheck?.pep?.status !== 'review') {
    await repo.recordAudit(null, row.userId, 'PEP_POTENTIAL_MATCH', {
      submissionId: row.id,
      hits: check.pep.hits.filter((h) => !h.discounted).map((h) => h.ref),
    }).catch(() => undefined);
  }
  return check;
}

async function refreshPeps() {
  if (!pepEnabled) return;
  if (await pepStore.refresh()) await rescreenAll();
}

// ---------------------------------------------------------------------------
// The company register (kyc/registry.ts): a free official source, when one
// knows the company, read for the reviewer after every change of details.
// ---------------------------------------------------------------------------

async function checkRegistry(submissionId: string): Promise<RegistryCheck | null> {
  const row: any = await repo.kycById(submissionId);
  if (!row || row.status === 'ERASED') return null;
  await repo.setRegistryCheck(row.id, row.userId, { state: 'running', startedAt: new Date().toISOString() });
  const check = await lookupCompany(row, {
    fetch, companiesHouseKey: process.env.COMPANIES_HOUSE_API_KEY || null, now: () => new Date(),
  });
  await repo.setRegistryCheck(row.id, row.userId, check);
  await repo.recordAudit(null, row.userId, 'KYB_REGISTRY_CHECKED', {
    submissionId: row.id, source: check.state === 'done' ? check.source : null,
    found: check.state === 'done' ? check.found : null,
  }).catch(() => undefined);
  return check;
}

function checkRegistryInBackground(submissionId: string) {
  void checkRegistry(submissionId).catch((e) => app.log.error({ err: e, submissionId }, 'company registry check failed'));
}

/** Why the company's registration is not confirmed, or null when it is. */
function registryUnconfirmed(check: RegistryCheck | null | undefined): string | null {
  if (!check || check.state !== 'done') return 'the company register has not been checked';
  if (!check.found) return 'no free registry found the company';
  if (check.status === 'inactive') return 'the register says the company is no longer active';
  if (check.name !== 'match') return 'the registered name differs from the one given';
  if (check.number === 'mismatch') return 'the registered number differs from the one given';
  return null;
}

/**
 * Both parties, screened again against today's lists, before any money
 * comes into a deal. Anti-money-laundering rules: a party cleared at signup
 * may have been listed since. A potential match holds the funding until
 * compliance clears it (discounting the hit); lists that cannot be read hold
 * it too -- funding unscreened is what the rule forbids.
 */
async function screenBeforeFunding(reply: any, deal: any): Promise<boolean> {
  for (const [party, userId] of [['buyer', deal.buyerId], ['seller', deal.sellerId]] as const) {
    const kyc: any = userId ? await repo.kycForUser(userId) : null;
    if (!kyc || kyc.status !== 'APPROVED') {
      reply.code(409).send({ error: `the ${party}'s identity is not verified: the deal cannot be funded`, code: 'KYC_REQUIRED' });
      return false;
    }
    const check = await screenSubmission(kyc.id);
    if (check?.status === 'review') {
      reply.code(409).send({ error: `the ${party} is under sanctions review: funding waits until compliance clears it`, code: 'SCREENING_REVIEW' });
      return false;
    }
    if (check?.status !== 'clear') {
      reply.code(503).send({ error: 'sanctions lists are not available right now: funding waits until both parties are screened', code: 'SCREENING_UNAVAILABLE' });
      return false;
    }
  }
  return true;
}

function screenInBackground(submissionId: string) {
  void screenSubmission(submissionId).catch((e) =>
    app.log.error({ err: e, submissionId }, 'sanctions screening failed'));
}

/** Everyone, again: a list that changed can turn yesterday's clear into a match. */
async function rescreenAll() {
  const rows: any[] = await repo.listKyc();
  let flagged = 0;
  for (const r of rows) {
    if (r.status === 'ERASED') continue;
    const c = await screenSubmission(r.id).catch(() => null);
    if (c?.status === 'review') flagged++;
  }
  app.log.info({ screened: rows.length, flagged }, 'sanctions: everyone screened again');
}

let refreshing = false;
async function refreshSanctions() {
  if (refreshing) return;
  refreshing = true;
  try {
    const changed = await sanctions.refresh();
    if (changed.length) await rescreenAll();
  } catch (e) {
    app.log.error({ err: e }, 'sanctions refresh failed');
  } finally { refreshing = false; }
}

app.post('/v1/kyc', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });

  const b = (req.body as any) ?? {};
  const legalName = String(b.legalName ?? '').trim();
  const countryCode = String(b.countryCode ?? '').trim().toUpperCase();
  const documentType = String(b.documentType ?? '').trim();

  if (legalName.length < 2) return reply.code(400).send({ error: 'legal name is required' });
  if (!/^[A-Z]{2}$/.test(countryCode)) return reply.code(400).send({ error: 'country must be an ISO-3166 alpha-2 code' });
  if (documentType !== 'national_id' && documentType !== 'passport') {
    return reply.code(400).send({ error: 'documentType must be national_id or passport' });
  }
  // The company: every customer trades as one (kyc/kyb.ts).
  const companyName = String(b.companyName ?? '').trim().slice(0, 200);
  const registrationNumber = String(b.registrationNumber ?? '').trim().slice(0, 100);
  const companyCountry = String(b.companyCountry ?? '').trim().toUpperCase();
  const lei = String(b.lei ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (companyName.length < 2) return reply.code(400).send({ error: 'the company name is required' });
  if (registrationNumber.length < 2) return reply.code(400).send({ error: 'the company registration number is required' });
  if (!/^[A-Z]{2}$/.test(companyCountry)) return reply.code(400).send({ error: 'the company country must be an ISO-3166 alpha-2 code' });
  if (lei && !/^[A-Z0-9]{18}\d{2}$/.test(lei)) return reply.code(400).send({ error: 'an LEI is 20 characters, ending in two digits' });

  const existing = await repo.kycForUser(u.userId);
  // An approved party cannot quietly rewrite the identity behind its approval.
  // Changing it is a new decision, and only an operator can unmake the old one.
  if (existing?.status === 'APPROVED') {
    return reply.code(409).send({
      error: 'this account is already verified; contact SettlX to change the details on file',
      code: 'ALREADY_VERIFIED',
    });
  }

  const row = await repo.upsertKyc({
    userId: u.userId,
    legalName,
    companyName,
    registrationNumber,
    dateOfBirth: b.dateOfBirth ? String(b.dateOfBirth).slice(0, 40) : undefined,
    countryCode,
    documentType,
    documentNumber: b.documentNumber ? String(b.documentNumber).trim().slice(0, 100) : undefined,
    companyCountry,
    lei: lei || null,
  });

  await repo.recordAudit(null, u.userId, 'KYC_SUBMITTED', {
    countryCode, documentType, resubmission: !!existing,
  }).catch(() => undefined);

  // The typed details are half of what the check compares.
  if (row && ((row as any).documentRef || (row as any).documentBackRef)) checkDocumentInBackground(row.id);
  if (row) screenInBackground(row.id);
  if (row) checkRegistryInBackground(row.id);

  return reply.code(201).send({ status: row?.status ?? 'PENDING', tier: row?.tier ?? 0 });
});

app.post('/v1/kyc/document', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });
  const submission = await repo.kycForUser(u.userId);
  if (!submission) return reply.code(409).send({ error: 'submit your details before uploading a document' });
  // The same rule as the details: the document an approval was granted on
  // cannot be swapped afterwards, or the approval would vouch for a file no
  // reviewer ever saw.
  if (submission.status === 'APPROVED') {
    return reply.code(409).send({
      error: 'this account is already verified; contact SettlX to change the document on file',
      code: 'ALREADY_VERIFIED',
    });
  }

  // An ID card has two sides and its MRZ is on the back; a passport has one
  // page that matters. `?side=back` stores the second side.
  const side = (req.query as any)?.side === 'back' ? 'back' : 'front';
  const previous = side === 'back' ? submission.documentBackRef : submission.documentRef;

  const up = await sealUpload(req, reply, u.userId);
  if (!up) return;
  await repo.attachKycDocument(u.userId, up.ref, up.sha256, side);
  await dropReplaced(req, previous, up.ref);

  await repo.recordAudit(null, u.userId, 'KYC_DOCUMENT_UPLOADED', { sha256: up.sha256, type: up.contentType, side })
    .catch(() => undefined);

  checkDocumentInBackground(submission.id);

  return reply.code(201).send({ uploaded: true, sha256: up.sha256, side });
});

/**
 * An uploaded file, sealed and stored; null when the refusal was already sent.
 *
 * Judged by its first bytes, not by the name or type the client declared. A
 * reviewer's browser will display this file, so only formats it shows inline
 * -- and never HTML or SVG, which it would run -- are accepted. Encrypted
 * under the applicant's own key (kyc-document.ts), then into the private
 * blob store: an identity document is the single worst thing to put
 * somewhere permanently retrievable, which is why nothing here can reach IPFS.
 */
async function sealUpload(req: any, reply: any, userId: string): Promise<{ ref: string; sha256: string; contentType: string } | null> {
  const file = await req.file();
  if (!file) { reply.code(400).send({ error: 'no file' }); return null; }
  const plaintext = await file.toBuffer();
  const kind = sniffIdDocument(plaintext);
  if (!kind) {
    reply.code(415).send({ error: 'upload a PDF, JPEG, PNG or WebP image of the document', code: 'UNSUPPORTED_DOCUMENT_TYPE' });
    return null;
  }
  const sealed = await sealIdDocument(keys(), userId, plaintext);
  const storageRef = await putBlob(sealed.ciphertext);
  return { ref: sealed.reference(storageRef), sha256: sealed.sha256, contentType: kind.contentType };
}

/**
 * A replaced scan is not kept. Nothing reads it any more, and an identity
 * document nobody can see from the app is one nobody remembers to erase.
 */
async function dropReplaced(req: any, previous: string | null | undefined, current: string) {
  if (previous && storageRefOf(previous) !== storageRefOf(current)) {
    await deleteBlob(storageRefOf(previous)).catch((e) => req.log.warn({ err: e }, 'could not delete a replaced document'));
  }
}

/**
 * A sealed document, opened for a SettlX reviewer and logged. Shown inline
 * in a sandbox: even a PDF viewer gets no scripts, forms or navigation.
 */
async function sendSealedDocument(req: any, reply: any, d: {
  ownerUserId: string; ref: string | null | undefined; sha256: string | null | undefined; filename: string;
  auditAction: string; audit: Record<string, unknown>;
}) {
  const u = req.user;
  if (!d.ref) return reply.code(404).send({ error: 'no document on file', code: 'NO_DOCUMENT' });
  let plaintext: Buffer;
  try {
    plaintext = await openIdDocument(keys(), d.ownerUserId, d.ref, d.sha256 ?? null, getBlob);
  } catch (e) {
    if (e instanceof IdDocumentIntegrityError) {
      req.log.error({ err: e, ...d.audit }, 'a stored document failed its integrity check');
      return reply.code(502).send({ error: 'the stored document failed its integrity check', code: 'DOCUMENT_INTEGRITY' });
    }
    throw e;
  }
  const kind = sniffIdDocument(plaintext);
  if (!kind) return reply.code(415).send({ error: 'the stored document is not a viewable format' });

  await repo.recordAudit(null, u.sub, d.auditAction, { ...d.audit, viewer: u.sub, sha256: d.sha256 });

  reply.header('Content-Type', kind.contentType);
  reply.header('Content-Disposition', contentDisposition('inline', `${d.filename}.${kind.ext}`));
  reply.header('Cache-Control', 'no-store, private');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'");
  return reply.send(plaintext);
}

// ---------------------------------------------------------------------------
// Know your business (kyc/kyb.ts): the company's documents, its owners and
// directors, and the applicant's declaration that the owners are all listed.
// Like the applicant's own details, none of it can change after approval.
// ---------------------------------------------------------------------------

/** The caller's own submission, open to changes; null when the refusal was sent. */
async function editableSubmission(req: any, reply: any): Promise<any | null> {
  const u = req.user;
  if (u.role !== 'CUSTOMER') { reply.code(403).send({ error: 'customers only' }); return null; }
  const s: any = await repo.kycForUser(u.userId);
  if (!s) { reply.code(409).send({ error: 'submit your details first' }); return null; }
  if (s.status === 'APPROVED') {
    reply.code(409).send({ error: 'this account is already verified; contact SettlX to change the details on file', code: 'ALREADY_VERIFIED' });
    return null;
  }
  if (s.status === 'ERASED') { reply.code(409).send({ error: 'this application was erased' }); return null; }
  return s;
}

app.post('/v1/kyc/company-document', { preHandler: requireAuth }, async (req, reply) => {
  const s = await editableSubmission(req, reply);
  if (!s) return;
  const kind = String((req.query as any)?.kind ?? '') as CompanyDocumentKind;
  if (!COMPANY_DOCUMENT_KINDS.includes(kind)) {
    return reply.code(400).send({ error: `kind must be one of ${COMPANY_DOCUMENT_KINDS.join(', ')}` });
  }
  const up = await sealUpload(req, reply, s.userId);
  if (!up) return;
  const previous = await repo.attachKybDocument({ submissionId: s.id, userId: s.userId, kind, documentRef: up.ref, sha256: up.sha256 });
  await dropReplaced(req, previous, up.ref);
  await repo.recordAudit(null, s.userId, 'KYB_DOCUMENT_UPLOADED', { submissionId: s.id, kind, sha256: up.sha256, type: up.contentType })
    .catch(() => undefined);
  return reply.code(201).send({ uploaded: true, kind });
});

app.post('/v1/kyc/people', { preHandler: requireAuth }, async (req, reply) => {
  const s = await editableSubmission(req, reply);
  if (!s) return;
  const b = (req.body as any) ?? {};
  const p = parsePerson(b);
  if (typeof p === 'string') return reply.code(400).send({ error: p });
  const id = b.id ? String(b.id) : undefined;
  if (id) {
    const existing: any = await repo.kybPersonById(id);
    if (!existing || existing.submissionId !== s.id) return reply.code(404).send({ error: 'not found' });
    // The number is never sent back to the browser, so an edit that leaves it blank keeps it.
    if (p.documentNumber === null) p.documentNumber = existing.documentNumber ?? null;
  } else if ((await repo.kybPeople(s.id)).length >= MAX_PEOPLE) {
    return reply.code(409).send({ error: `at most ${MAX_PEOPLE} owners and directors` });
  }
  const row: any = await repo.saveKybPerson({ id, submissionId: s.id, userId: s.userId, ...p });
  await repo.recordAudit(null, s.userId, id ? 'KYB_PERSON_CHANGED' : 'KYB_PERSON_ADDED', {
    submissionId: s.id, personId: row.id, isOwner: p.isOwner, isDirector: p.isDirector,
  }).catch(() => undefined);
  if (row.documentRef || row.documentBackRef) checkPersonDocumentInBackground(row.id);
  screenInBackground(s.id);
  return reply.code(id ? 200 : 201).send({ id: row.id });
});

app.delete('/v1/kyc/people/:personId', { preHandler: requireAuth }, async (req, reply) => {
  const s = await editableSubmission(req, reply);
  if (!s) return;
  const removed = await repo.deleteKybPerson(String((req.params as any).personId), s.id);
  if (!removed) return reply.code(404).send({ error: 'not found' });
  for (const ref of [removed.documentRef, removed.documentBackRef]) {
    if (ref) await deleteBlob(storageRefOf(ref)).catch((e) => req.log.warn({ err: e }, 'could not delete a removed person\'s document'));
  }
  await repo.recordAudit(null, s.userId, 'KYB_PERSON_REMOVED', { submissionId: s.id }).catch(() => undefined);
  screenInBackground(s.id);
  return reply.send({ removed: true });
});

app.post('/v1/kyc/people/:personId/document', { preHandler: requireAuth }, async (req, reply) => {
  const s = await editableSubmission(req, reply);
  if (!s) return;
  const person: any = await repo.kybPersonById(String((req.params as any).personId));
  if (!person || person.submissionId !== s.id) return reply.code(404).send({ error: 'not found' });
  const side = (req.query as any)?.side === 'back' ? 'back' : 'front';
  const previous = side === 'back' ? person.documentBackRef : person.documentRef;
  const up = await sealUpload(req, reply, s.userId);
  if (!up) return;
  await repo.attachKybPersonDocument(person.id, up.ref, up.sha256, side);
  await dropReplaced(req, previous, up.ref);
  await repo.recordAudit(null, s.userId, 'KYB_PERSON_DOCUMENT_UPLOADED', { submissionId: s.id, personId: person.id, sha256: up.sha256, side })
    .catch(() => undefined);
  checkPersonDocumentInBackground(person.id);
  return reply.code(201).send({ uploaded: true, side });
});

app.post('/v1/kyc/owners-declaration', { preHandler: requireAuth }, async (req, reply) => {
  const s = await editableSubmission(req, reply);
  if (!s) return;
  const declared = (req.body as any)?.declared === true;
  await repo.setOwnersDeclared(s.id, declared);
  await repo.recordAudit(null, s.userId, 'KYB_OWNERS_DECLARED', { submissionId: s.id, declared }).catch(() => undefined);
  return reply.send({ declared });
});

// An owner's or director's document, read and checked like the applicant's
// (kyc/document-check.ts), then everyone screened again with the name read.
const personCheckDeps = {
  // A getter, as for the applicant's: the key service is installed at boot.
  get keys() { return keys(); },
  fetchBlob: getBlob,
  readMrz,
  now: () => new Date(),
  log: app.log,
  loadRow: async (id: string): Promise<KycRowForCheck | null> => {
    const p: any = await repo.kybPersonById(id);
    return p ? { ...p, countryCode: p.nationality } : null;
  },
  store: (row: KycRowForCheck, check: DocumentCheck) => repo.setKybPersonCheck(row.id, row.userId, check, {
    front: row.documentSha256 ?? null, back: row.documentBackSha256 ?? null,
  }),
  audit: (row: KycRowForCheck, verdict: string) => repo.recordAudit(null, row.userId, 'KYB_PERSON_DOCUMENT_CHECKED', {
    personId: row.id, verdict,
  }).then(() => undefined).catch(() => undefined),
};

function checkPersonDocumentInBackground(personId: string) {
  void runDocumentCheck(personCheckDeps, personId)
    .then(async (check) => {
      if (check?.state !== 'done' || !check.mrz) return;
      const p: any = await repo.kybPersonById(personId);
      if (p) await screenSubmission(p.submissionId);
    })
    .catch((e) => app.log.error({ err: e, personId }, 'KYB person document check crashed'));
}

// ---------------------------------------------------------------------------
// The selfie check (kyc/face/). The browser takes the photos; this decides.
// ---------------------------------------------------------------------------

const livenessSessions = new LivenessSessions();
const SELFIE_FRAME_MAX = 4 * 1024 * 1024;

// Ten attempts an hour: enough for bad light and a shaky hand, not enough to
// search for a way past the checks.
const livenessRateLimit = {
  rateLimit: { max: 10, timeWindow: '1 hour', keyGenerator: (req: any) => req.user?.userId ?? req.ip },
};

app.post('/v1/kyc/liveness/start', { preHandler: requireAuth, config: livenessRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });
  const submission: any = await repo.kycForUser(u.userId);
  if (!submission?.documentRef) {
    return reply.code(409).send({ error: 'upload your identity document before the selfie check', code: 'DOCUMENT_REQUIRED' });
  }
  if (submission.status === 'APPROVED') {
    return reply.code(409).send({ error: 'this account is already verified', code: 'ALREADY_VERIFIED' });
  }
  const s = livenessSessions.start(u.userId);
  return reply.send({ sessionId: s.id, challenges: s.challenges, expiresAt: new Date(s.expiresAt).toISOString() });
});

app.post('/v1/kyc/liveness/:sessionId', { preHandler: requireAuth, config: livenessRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });
  const session = livenessSessions.take(String((req.params as any).sessionId), u.userId);
  if (!session) return reply.code(404).send({ error: 'no such selfie check; start again', code: 'LIVENESS_SESSION_INVALID' });
  if (session === 'expired') return reply.code(410).send({ error: 'the selfie check took too long; start again', code: 'LIVENESS_SESSION_INVALID' });
  const submission: any = await repo.kycForUser(u.userId);
  if (!submission?.documentRef) return reply.code(409).send({ error: 'upload your identity document first', code: 'DOCUMENT_REQUIRED' });

  // One photo per instruction, in order. Judged by content like the document.
  const photos: Buffer[] = [];
  for await (const part of (req as any).files()) {
    const data: Buffer = await part.toBuffer();
    if (data.length > SELFIE_FRAME_MAX || !sniffIdDocument(data) || sniffIdDocument(data)!.contentType === 'application/pdf') {
      return reply.code(415).send({ error: 'each photo must be a JPEG, PNG or WebP under 4 MB', code: 'UNSUPPORTED_DOCUMENT_TYPE' });
    }
    photos.push(data);
  }
  if (photos.length !== session.challenges.length) {
    return reply.code(400).send({ error: `expected ${session.challenges.length} photos, got ${photos.length}` });
  }

  const frames: FaceFound[][] = [];
  for (const p of photos) frames.push(await findFaces(p));

  // The document's face: the front for an ID card, the photo page for a
  // passport -- either way the side stored as the front.
  let documentFaces: FaceFound[] | null = null;
  try {
    const doc = await openIdDocument(keys(), u.userId, submission.documentRef, submission.documentSha256 ?? null, getBlob);
    const kind = sniffIdDocument(doc);
    const image = kind?.contentType === 'application/pdf' ? (await pdfPages(doc))[0] : doc;
    if (image) documentFaces = await findFaces(image);
  } catch (e) {
    req.log.warn({ err: e }, 'selfie check: the document could not be read for a face');
  }

  const check = judge(session.challenges, frames, documentFaces, new Date());

  // Keep one straight-on photo for the reviewer, sealed like the document.
  const straightAt = session.challenges.findIndex((c, i) => c === 'straight' && frames[i].length === 1);
  let selfie: { ref: string; sha256: string } | null = null;
  if (straightAt >= 0) {
    const sealed = await sealIdDocument(keys(), u.userId, photos[straightAt]);
    const storageRef = await putBlob(sealed.ciphertext);
    selfie = { ref: sealed.reference(storageRef), sha256: sealed.sha256 };
    if (submission.selfieRef && storageRefOf(submission.selfieRef) !== storageRef) {
      await deleteBlob(storageRefOf(submission.selfieRef)).catch((e) =>
        req.log.warn({ err: e }, 'could not delete the replaced selfie'));
    }
  }
  await repo.setLivenessResult(submission.id, u.userId, selfie, check);
  await repo.recordAudit(null, u.userId, 'KYC_LIVENESS_CHECKED', {
    submissionId: submission.id, verdict: check.verdict, document: check.document,
  }).catch(() => undefined);

  // The applicant learns whether to try again, and why in broad terms. Not
  // how their face compared with the document: that is for the reviewer.
  return reply.send({ passed: check.verdict === 'passed', retry: check.retry });
});

// The reviewer's view of the scan. SettlX only: Delubac can read the queue,
// because seeing who it holds funds for is the point, but it decides nothing
// here and has no need for the passport itself -- every extra reader of an
// identity document is a cost with no benefit.
//
// Every opening is written to the audit log. The scan goes to the reviewer's
// screen and nowhere else: no caching anywhere on the way, and the browser is
// told not to treat it as anything but the declared type.
app.get('/v1/kyc/:id/document', { preHandler: requireSettlx }, async (req, reply) => {
  const { id } = req.params as any;
  const row = await repo.kycById(String(id));
  if (!row) return reply.code(404).send({ error: 'not found' });
  const q = (req.query as any)?.side;
  const side = q === 'back' ? 'back' : q === 'selfie' ? 'selfie' : 'front';
  const ref = side === 'back' ? row.documentBackRef : side === 'selfie' ? (row as any).selfieRef : row.documentRef;
  const sha = side === 'back' ? row.documentBackSha256 : side === 'selfie' ? (row as any).selfieSha256 : row.documentSha256;
  return sendSealedDocument(req, reply, {
    ownerUserId: row.userId, ref, sha256: sha, filename: 'identity-document',
    auditAction: 'KYC_DOCUMENT_VIEWED', audit: { submissionId: row.id, subject: row.userId, side },
  });
});

app.get('/v1/kyc/:id/company-document', { preHandler: requireSettlx }, async (req, reply) => {
  const row: any = await repo.kycById(String((req.params as any).id));
  if (!row) return reply.code(404).send({ error: 'not found' });
  const kind = String((req.query as any)?.kind ?? '');
  const doc = (await repo.kybDocuments(row.id)).find((d) => d.kind === kind);
  return sendSealedDocument(req, reply, {
    ownerUserId: row.userId, ref: doc?.documentRef, sha256: doc?.documentSha256, filename: kind.toLowerCase(),
    auditAction: 'KYB_DOCUMENT_VIEWED', audit: { submissionId: row.id, subject: row.userId, kind },
  });
});

app.get('/v1/kyc/people/:personId/document', { preHandler: requireSettlx }, async (req, reply) => {
  const p: any = await repo.kybPersonById(String((req.params as any).personId));
  if (!p) return reply.code(404).send({ error: 'not found' });
  const side = (req.query as any)?.side === 'back' ? 'back' : 'front';
  return sendSealedDocument(req, reply, {
    ownerUserId: p.userId, ref: side === 'back' ? p.documentBackRef : p.documentRef,
    sha256: side === 'back' ? p.documentBackSha256 : p.documentSha256, filename: 'identity-document',
    auditAction: 'KYB_PERSON_DOCUMENT_VIEWED', audit: { submissionId: p.submissionId, personId: p.id, side },
  });
});

// Erasure. For a data-subject request, or a submission that should never have
// been kept. SettlX only, a reason is required, and the act itself is audited
// -- erasing evidence is exactly the kind of action an audit log exists for.
//
// The scan is deleted from storage first. If that fails nothing is erased, so
// a record never says "erased" while the passport is still sitting on disk.
app.post('/v1/kyc/:id/erase', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const reason = String((req.body as any)?.reason ?? '').trim();
  if (!reason) return reply.code(400).send({ error: 'a reason is required to erase identity data' });

  const row = await repo.kycById(String(id));
  if (!row) return reply.code(404).send({ error: 'not found' });
  if (row.status === 'ERASED') return reply.send({ status: 'ERASED' });

  // The company's documents and its people's go too.
  const kyb = await kybOf(row);
  const kybRefs = [
    ...kyb.documents.map((d) => d.documentRef),
    ...kyb.people.flatMap((p: any) => [p.documentRef, p.documentBackRef]),
  ];
  let fileDeleted = false;
  for (const ref of [row.documentRef, row.documentBackRef, (row as any).selfieRef, ...kybRefs]) {
    if (!ref) continue;
    let deleted: boolean;
    try {
      deleted = await deleteBlob(storageRefOf(ref));
    } catch (e) {
      req.log.error({ err: e, submissionId: row.id }, 'KYC document delete failed');
      return reply.code(502).send({ error: 'the stored document could not be deleted, so nothing was erased' });
    }
    if (!deleted) {
      // A pre-migration IPFS reference. It cannot be deleted by anyone, and
      // saying it was would be the one lie an erasure must not tell.
      return reply.code(409).send({
        error: 'this document is on a public network and cannot be deleted; erase it by hand and record why',
        code: 'DOCUMENT_NOT_DELETABLE',
      });
    }
    fileDeleted = true;
  }

  await repo.eraseKyc(row.id);
  await repo.recordAudit(null, u.sub, 'KYC_ERASED', {
    submissionId: row.id, subject: row.userId, reason, fileDeleted, erasedBy: u.institution,
  });
  return reply.send({ status: 'ERASED', fileDeleted });
});

// Operator queue. requireOperator already refuses Delubac every non-GET, so
// the custodian can review the queue and cannot decide it.
app.get('/v1/kyc', { preHandler: requireOperator }, async (req, reply) => {
  const status = (req.query as any)?.status as string | undefined;
  const rows = await repo.listKyc(status);
  // The document number stays out of the queue, typed or as read off the
  // document: the comparison says whether they agree, which is what review
  // needs, and the number itself is one more copy to leak. The same for
  // every owner and director.
  const withoutNumber = (check: any) => (check?.mrz ? { ...check, mrz: { ...check.mrz, documentNumber: undefined } } : check ?? null);
  return reply.send(await Promise.all(rows.map(async (r: any) => {
    const { documentNumber, documentRef, documentBackRef, documentCheck, selfieRef, ...safe } = r;
    const kyb = r.status === 'ERASED' ? { documents: [], people: [], missing: [] } : await kybOf(r);
    return {
      ...safe,
      documentOnFile: !!documentRef,
      documentBackOnFile: !!documentBackRef,
      selfieOnFile: !!selfieRef,
      documentCheck: withoutNumber(documentCheck),
      companyDocuments: kyb.documents.map((d) => ({ kind: d.kind, uploadedAt: d.uploadedAt })),
      people: kyb.people.map((p: any) => ({
        id: p.id, isOwner: p.isOwner, isDirector: p.isDirector, sharePct: p.sharePct === null ? null : Number(p.sharePct),
        legalName: p.legalName, dateOfBirth: p.dateOfBirth, nationality: p.nationality, documentType: p.documentType,
        documentOnFile: !!p.documentRef, documentBackOnFile: !!p.documentBackRef, documentCheck: withoutNumber(p.documentCheck),
      })),
      missing: kyb.missing,
    };
  })));
});

/** The PEP collection's state, beside the sanctions lists'. */
app.get('/v1/kyc/pep', { preHandler: requireOperator }, async () => ({
  enabled: pepEnabled, ready: pepStore.ready, stale: pepStore.stale(), ...pepStore.status(),
}));

// Look the company up again, e.g. after the applicant corrected its number.
app.post('/v1/kyc/:id/registry', { preHandler: requireSettlx }, async (req, reply) => {
  const check = await checkRegistry(String((req.params as any).id));
  if (!check) return reply.code(404).send({ error: 'not found' });
  return reply.send(check);
});

// Read an owner's or director's document again.
app.post('/v1/kyc/people/:personId/check', { preHandler: requireSettlx }, async (req, reply) => {
  const p: any = await repo.kybPersonById(String((req.params as any).personId));
  if (!p) return reply.code(404).send({ error: 'not found' });
  if (!p.documentRef && !p.documentBackRef) return reply.code(404).send({ error: 'no document on file', code: 'NO_DOCUMENT' });
  checkPersonDocumentInBackground(p.id);
  return reply.code(202).send({ state: 'running' });
});

/** Which lists the screen is using, and how old each is. */
app.get('/v1/kyc/sanctions/lists', { preHandler: requireOperator }, async () => ({
  ready: sanctions.ready,
  lists: sanctions.lists().map(({ sha256, ...l }) => l),
}));

// Screen one application again now, e.g. after its details were corrected.
app.post('/v1/kyc/:id/screen', { preHandler: requireSettlx }, async (req, reply) => {
  const { id } = req.params as any;
  const check = await screenSubmission(String(id));
  if (!check) return reply.code(404).send({ error: 'not found' });
  return reply.send(check);
});

// Run the document check again, e.g. after a reviewer has seen a reading go
// wrong on a poor photo and the applicant has uploaded a better one. SettlX
// only, like everything that touches the document itself.
app.post('/v1/kyc/:id/check', { preHandler: requireSettlx }, async (req, reply) => {
  const { id } = req.params as any;
  const row = await repo.kycById(String(id));
  if (!row) return reply.code(404).send({ error: 'not found' });
  if (!row.documentRef && !row.documentBackRef) {
    return reply.code(404).send({ error: 'no document on file', code: 'NO_DOCUMENT' });
  }
  checkDocumentInBackground(row.id);
  return reply.code(202).send({ state: 'running' });
});

app.post('/v1/kyc/:id/decision', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const { decision, note } = (req.body as any) ?? {};
  if (decision !== 'APPROVE' && decision !== 'REJECT') {
    return reply.code(400).send({ error: 'decision must be APPROVE or REJECT' });
  }
  // A rejection the applicant cannot act on is a dead end, so the reason is
  // required rather than optional.
  if (decision === 'REJECT' && !String(note ?? '').trim()) {
    return reply.code(400).send({ error: 'a reason is required when rejecting' });
  }

  // Approving past a possible sanctions match, or without a screen at all, is
  // allowed -- most name matches are someone else -- but never silently: the
  // reviewer writes down why, and the audit log keeps it.
  let sanctionsStatus: string = 'none';
  let pepStatus: string = 'none';
  let registry: string | null = null;
  if (decision === 'APPROVE') {
    const current: any = await repo.kycById(String(id));
    if (!current) return reply.code(404).send({ error: 'not found' });
    // An incomplete company file cannot be approved at all, note or not:
    // there would be nothing behind the approval to check later.
    const { missing } = await kybOf(current);
    if (missing.length) {
      return reply.code(409).send({ error: `the company file is incomplete: ${missing.join(', ')}`, code: 'KYB_INCOMPLETE', missing });
    }
    const noted = !!String(note ?? '').trim();
    sanctionsStatus = current.sanctionsCheck?.status ?? 'none';
    if (sanctionsStatus !== 'clear' && !noted) {
      return reply.code(409).send({
        error: sanctionsStatus === 'review'
          ? 'this applicant resembles a listed name; record why they are not that person before approving'
          : 'this applicant has not been screened against the sanctions lists; record why you are approving anyway',
        code: 'SANCTIONS_UNRESOLVED',
      });
    }
    // A PEP is allowed, with more care: the reviewer records who it is and why
    // the business is acceptable. Unscreened needs the same note.
    pepStatus = current.sanctionsCheck?.pep?.status ?? 'none';
    if (pepStatus !== 'clear' && !noted) {
      return reply.code(409).send({
        error: pepStatus === 'review'
          ? 'someone in this application resembles a politically exposed person; record who they are and why you approve'
          : 'this application has not been screened for politically exposed persons; record why you are approving anyway',
        code: 'PEP_UNRESOLVED',
      });
    }
    registry = registryUnconfirmed(current.registryCheck);
    if (registry && !noted) {
      return reply.code(409).send({
        error: `${registry}; record how you confirmed the company from its registry extract`,
        code: 'REGISTRY_UNCONFIRMED',
      });
    }
  }

  const row = await repo.decideKyc(id, {
    status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
    reviewedBy: u.institution,
    note: note ? String(note).slice(0, 1000) : undefined,
  });
  if (!row) return reply.code(404).send({ error: 'not found' });

  await repo.recordAudit(null, u.sub, 'KYC_DECIDED', {
    submissionId: id, subject: row.userId, decision, reviewedBy: u.institution, sanctionsStatus, pepStatus, registry,
  }).catch(() => undefined);

  return reply.send({ status: row.status, tier: row.tier });
});

app.post('/v1/wallets/provision', { preHandler: requireAuth }, async (req, reply) => {
  const { userId } = (req.body as any) ?? {};
  if (!userId) return reply.code(400).send({ error: 'userId required' });
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });
  const publicKey = await repo.provisionWalletForUser(userId);
  return reply.code(201).send({ userId, publicKey });
});

/**
 * Spendable balance across every address this user controls.
 *
 * Necessary once per-deal addresses are enabled (§R10): payouts land in
 * per-deal addresses and are deliberately never swept into the account wallet,
 * because a consolidating transfer would relink them. Reading only the account
 * wallet would therefore show a seller who has just been paid a balance of
 * zero — money that is theirs, visible on chain, and apparently missing.
 */
app.get('/v1/wallets/:userId/balances', { preHandler: requireAuth }, async (req, reply) => {
  const { userId } = req.params as any;
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });

  const { tokenBalance, sacFor, fromI128Stroops } = await import('@settlx/settlement');
  const wallets = await repo.walletsForUser(userId);
  const totals: Record<'USDC' | 'EURC', bigint> = { USDC: 0n, EURC: 0n };

  for (const w of wallets) {
    for (const currency of ['USDC', 'EURC'] as const) {
      totals[currency] += await tokenBalance(sacFor(currency), w.publicKey).catch(() => 0n);
    }
  }
  return reply.send({
    userId,
    addressCount: wallets.length,
    balances: { USDC: fromI128Stroops(totals.USDC), EURC: fromI128Stroops(totals.EURC) },
  });
});

/**
 * Top up a demo wallet with test currency.
 *
 * This is ISSUER authority reached from a browser: it mints an asset rather
 * than moving one. Three things keep that bounded, and the first is the only
 * one that is structural.
 *
 *  1. It refuses any network whose passphrase is not testnet. On mainnet the
 *     route cannot mint no matter how it is configured, because there the
 *     asset is something a person might treat as real. DEMO_MINT=off disables
 *     it on testnet too.
 *  2. It mints only to the CALLER's own account-level wallet. There is no
 *     destination parameter, so it cannot be aimed at anyone else — and not at
 *     a per-deal address either, since a top-up tied to one deal would undo the
 *     unlinkability those addresses exist for (§R10).
 *  3. Capped per call and rate limited. Not because play money is precious,
 *     but because each mint is a Soroban submission and an unbounded button is
 *     a way to hammer the RPC.
 */
const DEMO_MINT_ENABLED =
  (process.env.STELLAR_NETWORK_PASSPHRASE ?? '').includes('Test') &&
  (process.env.DEMO_MINT ?? 'on').toLowerCase() !== 'off';

const DEMO_MINT_MAX = 100_000;

const demoMintRateLimit = {
  rateLimit: { max: 10, timeWindow: '10 minutes', keyGenerator: (req: any) => req.ip },
};

app.post('/v1/wallets/:userId/demo-mint', { preHandler: requireAuth, config: demoMintRateLimit }, async (req, reply) => {
  if (!DEMO_MINT_ENABLED) {
    return reply.code(403).send({ error: 'test-currency top-up is not available on this deployment' });
  }
  const { userId } = req.params as any;
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });
  if (await refusePublicAccount(req, reply)) return;

  const { amount, currency } = (req.body as any) ?? {};
  const ccy = String(currency ?? 'USDC').toUpperCase();
  if (ccy !== 'USDC' && ccy !== 'EURC') return reply.code(400).send({ error: 'currency must be USDC or EURC' });

  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0 || amt > DEMO_MINT_MAX) {
    return reply.code(400).send({ error: `amount must be between 0 and ${DEMO_MINT_MAX}` });
  }

  const { mintToAccount, sacFor } = await import('@settlx/settlement');
  const to = await repo.walletForUser(userId);
  const txHash = await mintToAccount(sacFor(ccy), to, amt.toFixed(7));

  await repo.recordAudit(null, userId, 'DEMO_FUNDS_MINTED', { amount: amt.toFixed(7), currency: ccy, txHash })
    .catch(() => undefined);

  return reply.send({
    minted: amt.toFixed(7), currency: ccy, to, txHash,
    explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
  });
});

app.post('/v1/wallets/:userId/destinations', { preHandler: requireAuth }, async (req, reply) => {
  const { userId } = req.params as any;
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });
  const { address, label } = (req.body as any) ?? {};
  if (!address) return reply.code(400).send({ error: 'address required' });
  if (!/^G[A-Z2-7]{55}$/.test(address)) {
    return reply.code(400).send({ error: 'address must be a valid G... public key' });
  }
  // `verified` defaults to true, so a destination is spendable the moment it is
  // added. Guarding the withdrawal but not this would leave the step that
  // chooses where the money goes wide open — an attacker on a live session
  // would simply add their own address and withdraw to it.
  const stepUpOk = await requireStepUp(req, reply, {
    op: 'add-destination', userId: String(userId), address: String(address),
  });
  if (!stepUpOk) return;
  const r = await repo.registerWithdrawalDestination(userId, address, label);
  return reply.code(201).send({ userId, ...r });
});

app.get('/v1/wallets/:userId/destinations', { preHandler: requireAuth }, async (req, reply) => {
  const { userId } = req.params as any;
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });
  return repo.listWithdrawalDestinations(userId);
});

app.post('/v1/wallets/:userId/withdraw', { preHandler: requireAuth }, async (req, reply) => {
  const { userId } = req.params as any;
  if (!ownsWallet(req, userId)) return reply.code(403).send({ error: 'forbidden' });
  if (await refusePublicAccount(req, reply)) return;
  const { destination, currency, amount } = (req.body as any) ?? {};
  if (!destination || !currency || !amount) {
    return reply.code(400).send({ error: 'destination, currency, amount required' });
  }
  if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    return reply.code(400).send({ error: 'amount must be a positive number' });
  }
  if (currency !== 'USDC' && currency !== 'EURC') {
    return reply.code(400).send({ error: 'currency must be USDC or EURC' });
  }
  const allowed = await repo.isRegisteredDestination(userId, destination);
  if (!allowed) return reply.code(403).send({ error: 'destination not registered for this user' });
  // Destination AND amount are bound: both are caller-chosen here, so a
  // ceremony authorising a small withdrawal to a known address must not be
  // replayable for a large one to a different address.
  const stepUpOk = await requireStepUp(req, reply, {
    op: 'withdraw', userId: String(userId), destination: String(destination),
    currency: String(currency), amount: String(amount),
  });
  if (!stepUpOk) return;
  const r = await orch.withdraw(userId, destination, currency, amount);
  return reply.send({ ...r, explorer: `https://stellar.expert/explorer/testnet/tx/${r.txHash}` });
});

// ===========================================================================
// BANK TRANSFERS — manual-reconciliation funding rail (no real banking
// partner integrated; an operator matches the wire against the real bank
// statement and confirms, which mints the equivalent amount to the wallet).
// ===========================================================================

// Demo/testnet bank details only — clearly not a real IBAN. Presented under
// the platform's existing fictional banking partner (Banque Delubac).
const DEMO_BANK_DETAILS = {
  beneficiary: 'SettlX Client Funds (Banque Delubac)',
  iban: 'FR76 3000 4000 0112 3456 7890 143',
  bic: 'DELUFRP1XXX',
  bankName: 'Banque Delubac — demo/testnet account, no real transfer is executed',
};

app.post('/v1/transfers/bank/request', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });
  const { amount, currency, note, dealId } = (req.body as any) ?? {};
  // A deal is funded by its own expected wire (GET /v1/deals/:id/wire), never
  // by a transfer request: this route only tops up a secure account.
  if (dealId !== undefined && dealId !== null && dealId !== '') {
    return reply.code(400).send({ error: 'a deal is paid by the wire shown on its page, not by a transfer request' });
  }
  // Number(amount) <= 0 alone lets non-numeric input through: NaN <= 0 is
  // false, so "not-a-number" passed this check and reached the numeric
  // `amount` column's INSERT, which failed as a raw query-dumping 500.
  if (!amount || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    return reply.code(400).send({ error: 'amount must be a positive number' });
  }
  if (currency !== 'USDC' && currency !== 'EURC') return reply.code(400).send({ error: 'currency must be USDC or EURC' });
  // A wire tops up the user's own balance: public users have none.
  if (await refusePublicAccount(req, reply)) return;
  const row = await repo.createBankTransferRequest({
    userId: u.userId, amount: String(amount), currency, note: typeof note === 'string' ? note.slice(0, 300) : undefined,
  });
  return reply.code(201).send({ ...row, bankDetails: DEMO_BANK_DETAILS });
});

app.get('/v1/transfers/bank/mine', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER') return reply.code(403).send({ error: 'customers only' });
  return repo.listBankTransferRequestsForUser(u.userId);
});

app.get('/v1/transfers/bank/details', { preHandler: requireAuth }, async () => DEMO_BANK_DETAILS);

app.get('/v1/transfers/bank', { preHandler: requireOperator }, async () => {
  const rows = await repo.listBankTransferRequests();
  return Promise.all(rows.map(async (r) => ({
    ...r,
    requesterName: await resolvePartyName(r.userId),
    dealReference: r.dealId ? (await repo.get(r.dealId))?.reference : undefined,
  })));
});

app.post('/v1/transfers/bank/:id/confirm', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const { amount, note } = (req.body as any) ?? {};
  const row = await repo.getBankTransferRequest(id);
  if (!row) return reply.code(404).send({ error: 'not_found' });
  // The old fiat deal path (a deal funded by a transfer request, a seller's
  // PAYOUT wire on top of the released tokens) is gone: a public fiat deal's
  // wires are its expected wire and its wire orders.
  if (row.dealId || row.direction === 'PAYOUT') {
    return reply.code(409).send({ error: 'this wire belonged to the old deal path and is no longer confirmed here' });
  }
  if (row.status !== 'PENDING') return reply.code(409).send({ error: `already ${row.status}` });
  const confirmedAmount = amount ? String(amount) : row.amount;
  if (!Number.isFinite(Number(confirmedAmount)) || Number(confirmedAmount) <= 0) {
    return reply.code(400).send({ error: 'amount must be a positive number' });
  }

  // Confirming a DEPOSIT mints tokens against a wire the operator claims to
  // have seen in the bank statement. Nothing on chain can contradict them, so
  // this is the one endpoint where the operator's word IS the money — which
  // makes a fresh assertion at the moment of confirmation worth more here than
  // almost anywhere else. Bound to the request id: the figure typed here is
  // checked above, and the request names whose account it tops up.
  if (!(await requireStepUp(req, reply, { op: 'bank-confirm', requestId: String(id) }))) return;

  const { mintToAccount, sacFor } = await import('@settlx/settlement');
  const tokenSac = sacFor(row.currency as 'USDC' | 'EURC');

  let wallet: string;
  try { wallet = await repo.walletForUser(row.userId); }
  catch { return reply.code(409).send({ error: 'this customer has no provisioned wallet yet' }); }

  const mintTxHash = await mintToAccount(tokenSac, wallet, confirmedAmount);
  const updated = await repo.confirmBankTransferRequest(id, {
    reviewedBy: u.institution, amount: confirmedAmount, mintTxHash, reviewNote: note,
  });
  return reply.send({ ...updated, explorer: `https://stellar.expert/explorer/testnet/tx/${mintTxHash}` });
});

app.post('/v1/transfers/bank/:id/reject', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const { reason } = (req.body as any) ?? {};
  const row = await repo.getBankTransferRequest(id);
  if (!row) return reply.code(404).send({ error: 'not_found' });
  if (row.status !== 'PENDING') return reply.code(409).send({ error: `already ${row.status}` });
  const updated = await repo.rejectBankTransferRequest(id, { reviewedBy: u.institution, reviewNote: reason });
  return reply.send(updated);
});

// Contact book — now readable by any authenticated session (buyer needs the seller list).
//
// Platform modes: each contact carries its mode and rails, so the seller
// picker offers only sellers in the buyer's mode on a shared rail. An invited
// seller who has not registered yet shows as the account the invitation will
// open (public, crypto), with `registered: false`. A buyer sees
// `pendingSecure` on a seller they invited for secure dealing whom SettlX has
// not made secure yet.
//
// Which companies are secure is not every customer's business: a customer
// sees only the contacts in their own mode, plus the sellers they invited for
// secure dealing (contactsVisibleTo). Operators see the whole book.
app.get('/v1/contacts', { preHandler: requireAuth }, async (req) => {
  const u = (req as any).user;
  const customer = u?.role === 'CUSTOMER';
  // Built in the repository (visibleContacts), where the counterparty lookup reads the same list.
  return repo.visibleContacts(customer && u.userId ? u.userId : null, customer);
});

// ===========================================================================
// LEGACY LIFECYCLE (kept for back-compat / existing single-shot deals)
// ===========================================================================

app.post('/v1/deals/:id/compliance', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  await repo.apply(id, 'INVITE_PARTIES', 'system');
  await repo.updateContext(id, { buyerKycPassed: true, sellerKycPassed: true, sanctionsClear: true });
  await repo.apply(id, 'KYC_CLEARED', 'compliance');
  return reply.send(await repo.get(id));
});

/**
 * The legacy lifecycle provisions and funds an escrow outside a public deal's
 * own path (its deposit, permits and payouts): refused for every public deal,
 * crypto included, whatever refusePublicFunding lets through.
 */
function refuseLegacyForPublic(reply: any, deal: { privacy?: string | null }): boolean {
  if (!legacyLifecycleRefused(deal)) return false;
  reply.code(409).send({ error: 'a public deal is funded through its own deposit or wire, not this route', code: 'PUBLIC_FUNDING_NOT_READY' });
  return true;
}

app.post('/v1/deals/:id/escrow', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  const legacy = await repo.get(id);
  if (!legacy) return reply.code(404).send({ error: 'not_found' });
  if (refuseLegacyForPublic(reply, legacy)) return;
  const { contractId, timelockWindowSecs } = await orch.provisionEscrow(id);
  await repo.updateContext(id, { escrowProvisioned: true });
  await repo.apply(id, 'PROVISION_ESCROW', 'settlement');
  const deal = await repo.get(id);
  return reply.code(201).send({
    escrowContractId: contractId,
    timelockWindowSecs,
    threshold: 2, signers: 3, state: deal!.state,
  });
});

app.post('/v1/deals/:id/inspection', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  // This legacy step funds the escrow (orch.fundEscrow below).
  const legacy = await repo.get(id);
  if (!legacy) return reply.code(404).send({ error: 'not_found' });
  if (refuseLegacyForPublic(reply, legacy)) return;
  // It funds without the deal's funding claim: a deal SettlX finances is funded through finalisation only, under
  // that claim, so its loan is never paid in twice at once (loans/disburse.ts).
  const loan = await loanStore.ofDeal(id);
  if (loan && isStatus(loan.status, ['ACCEPTED', ...OUTSTANDING])) {
    return reply.code(409).send({ error: 'SettlX finances this deal: it is funded through its finalisation only' });
  }
  await repo.apply(id, 'REQUEST_INSPECTION', 'system');
  await repo.updateContext(id, { inspectionPassed: true });
  await repo.apply(id, 'INSPECTION_PASS', 'inspection-gateway');

  let funding: Awaited<ReturnType<typeof orch.fundEscrow>>;
  try { funding = await orch.fundEscrow(id); }
  catch (e) {
    // A back-to-back sale's rider (SecurexSettlement.fund ensureRider), answered as at finalisation, not a raw 500.
    logRiderFailure(app.log, id, e);
    const r = fundingErrorReply(e);
    if (r) return reply.code(r.status).send(r.body);
    throw e;
  }

  if (funding.swapTxHash) {
    const deal0 = await repo.get(id);
    await repo.recordFxSwap(id, {
      swapTxHash: funding.swapTxHash, rate: funding.swapRate!,
      fundingCurrency: deal0!.fundingCurrency, payoutCurrency: deal0!.payoutCurrency,
      invoiceFunding: String(deal0!.totalAmount), payoutAmount: funding.invoiceFunded,
      feeTxHash: funding.feeTxHash, feeCollected: funding.feeCollected, sourceMax: funding.swapSourceMax,
    });
  }

  await repo.updateContext(id, { fullyFunded: true });
  await repo.apply(id, 'BALANCE_DEPOSIT', 'settlement');
  const deal = await repo.get(id);
  return reply.send({
    state: deal!.state,
    invoiceFunded: funding.invoiceFunded, feeCollected: funding.feeCollected,
    fundTxHash: funding.fundTxHash, swapTxHash: funding.swapTxHash, feeTxHash: funding.feeTxHash,
    swapRate: funding.swapRate, swapSourceMax: funding.swapSourceMax,
  });
});

app.post('/v1/deals/:id/conditions', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as any;
  await repo.updateContext(id, { docsConfirmed: true });
  await repo.apply(id, 'CONDITIONS_MET', 'system');
  return reply.send(await repo.get(id));
});

// ===========================================================================
// RELEASE / REFUND — two-step 2-of-3 governance (operator-authenticated)
// ===========================================================================

app.post('/v1/deals/:id/release/propose', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const { rationale } = (req.body as any) ?? {};
  const deal = await repo.get(id);
  if (!deal?.escrowContractId) return reply.code(409).send({ error: 'escrow not provisioned' });
  if (chainOf(deal) === 'securex') {
    return reply.code(409).send({
      error: 'a SecureX deal is released milestone by milestone',
      code: 'RELEASE_BY_MILESTONE',
    });
  }
  const approver = await resolveApprover(req, reply, deal, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  const p = await repo.createProposal(id, 'RELEASE', approver, rationale);
  return reply.code(201).send({
    kind: 'RELEASE', status: p.status, approvals: p.approvals,
    threshold: p.threshold, signaturesCollected: (p.approvals as any[]).length,
  });
});

app.post('/v1/deals/:id/release/cosign', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const { rationale } = (req.body as any) ?? {};
  const dealForApproval = await repo.get(id);
  if (!dealForApproval) return reply.code(404).send({ error: 'not_found' });
  if (chainOf(dealForApproval) === 'securex') {
    return reply.code(409).send({ error: 'a SecureX deal is released milestone by milestone', code: 'RELEASE_BY_MILESTONE' });
  }
  const approver = await resolveApprover(req, reply, dealForApproval, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  let p;
  try { p = await repo.addApproval(id, 'RELEASE', approver, rationale); }
  catch (e: any) { return reply.code(409).send({ error: e.message }); }
  const collected = (p.approvals as any[]).length;
  if (collected < p.threshold) {
    return reply.send({ status: 'PROPOSED', signaturesCollected: collected, threshold: p.threshold });
  }
  // Checked on the signature that EXECUTES, not on every co-signature: it is
  // this call that moves money, and demanding a ceremony for a signature that
  // only records an intent would train operators to tap their key reflexively.
  if (!(await requireStepUp(req, reply, { op: 'deal-release', dealId: id }))) return;
  const { txHash, payout } = await orch.executeRelease(id, approverNames(p));
  await repo.markProposalExecuted(id, 'RELEASE', txHash);
  await repo.updateContext(id, { multisigThresholdMet: true });
  await repo.apply(id, 'RELEASE_SUBMITTED', approverActor(p));
  const deal = await repo.get(id);
  return reply.send({
    status: 'EXECUTED', state: deal!.state, sellerPayout: payout, feePayer: 'BUYER',
    signaturesCollected: collected, threshold: p.threshold, txHash,
    explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
  });
});

// REFUND takes any two of buyer, seller, SettlX — the escrow quorum itself.
// Delubac approves nothing: see approvers.ts for why leaving it a seat here
// left the policy and the read-only guard contradicting each other, which in
// practice meant refunds nobody could approve.
app.post('/v1/deals/:id/refund/propose', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const dealForApproval = await repo.get(id);
  if (!dealForApproval) return reply.code(404).send({ error: 'not_found' });
  const managed = managedRefusal(dealForApproval);
  if (managed) return sendRefusal(reply, managed);
  const approver = await resolveApprover(req, reply, dealForApproval, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  const { rationale } = (req.body as any) ?? {};
  const deal = await repo.get(id);
  if (!deal?.escrowContractId) return reply.code(409).send({ error: 'escrow not provisioned' });
  if (!(await gateSecurexApproval(reply, deal, approver, { kind: 'refund' }, (req.body as any) ?? {}))) return;
  const p = await repo.createProposal(id, 'REFUND', approver, rationale);
  return reply.code(201).send({
    kind: 'REFUND', status: p.status, approvals: p.approvals,
    threshold: p.threshold, signaturesCollected: (p.approvals as any[]).length,
  });
});

app.post('/v1/deals/:id/refund/cosign', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const dealForRefund = await repo.get(id);
  if (!dealForRefund) return reply.code(404).send({ error: 'not_found' });
  const managed = managedRefusal(dealForRefund);
  if (managed) return sendRefusal(reply, managed);
  const approver = await resolveApprover(req, reply, dealForRefund, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  if (!(await gateSecurexApproval(reply, dealForRefund, approver, { kind: 'refund' }, (req.body as any) ?? {}))) return;
  const { rationale } = (req.body as any) ?? {};
  let p;
  try { p = await repo.addApproval(id, 'REFUND', approver, rationale); }
  catch (e: any) { return reply.code(409).send({ error: e.message }); }
  const collected = (p.approvals as any[]).length;
  if (collected < p.threshold) {
    return reply.send({ status: 'PROPOSED', signaturesCollected: collected, threshold: p.threshold });
  }
  if (!(await requireStepUp(req, reply, { op: 'deal-refund', dealId: id }))) return;
  const dealBefore = await repo.get(id);
  const { txHash, refunded } = await orch.executeRefund(id, true, approverNames(p));
  await repo.markProposalExecuted(id, 'REFUND', txHash);
  await repo.updateContext(id, { multisigThresholdMet: true });
  await repo.apply(id, 'RAISE_DISPUTE', 'system');
  await repo.apply(id, 'ARBITRATE_REFUND', approverActor(p));
  await repo.recordRefund(id, {
    txHash, amount: refunded, currency: dealBefore?.payoutCurrency ?? 'USDC',
    mode: 'DISPUTE', recipient: 'BUYER',
  });
  // A refunded sale ends its purchase: nothing not released yet is owed to the supplier (b2b/, spec §4). After the
  // refund record, so a failure here cannot lose it.
  if (dealBefore?.b2bRole === 'SALE') await repo.closePurchaseOnSaleRefund(id);
  const deal = await repo.get(id);
  return reply.send({
    status: 'EXECUTED', state: deal!.state, refundedAmount: refunded, refundRecipient: 'BUYER',
    signaturesCollected: collected, threshold: p.threshold, txHash,
    explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
  });
});

// Parties to the deal can read the live deadline — it decides whether the claim
// button below is usable. Not public: the deadline is targeting information for
// the timelock refund, so it is scoped like everything else deal-shaped.
app.get('/v1/deals/:id/refund/deadline', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  const deadline = await orch.refundDeadline(id).catch(() => null);
  return reply.send({
    deadline: deadline ? deadline.toISOString() : null,
    pastDeadline: !!deadline && deadline.getTime() <= Date.now(),
  });
});

app.post('/v1/deals/:id/refund/timelock', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const u = (req as any).user;
  const dealBefore = await loadDealForCaller(req, reply, id);
  if (!dealBefore) return;

  // Only the buyer — whose funds are returned — or an operator may claim the
  // timelock refund. This route previously carried `requireAuth` alone, so any
  // authenticated account (including an inspector, or the seller) could pull
  // the entire undistributed escrow balance out of any ACTIVE deal past its
  // deadline and drive it to the terminal REFUNDED state. The buyer-only rule
  // existed solely as a hidden button in the UI.
  // The SecureX escrow has no unilateral refund: after the deadline it still
  // takes two signatures, buyer and seller. Saying so beats a revert.
  if (chainOf(dealBefore) === 'securex') {
    return reply.code(409).send({
      error: 'a SecureX deal is refunded with two signatures, buyer and seller after the deadline; ask the seller to approve the refund',
      code: 'NO_UNILATERAL_REFUND',
    });
  }
  const isBuyer = u.role === 'CUSTOMER' && u.party === 'BUYER' && u.userId === dealBefore.buyerId;
  if (!isBuyer && u.role !== 'OPERATOR') {
    return reply.code(403).send({ error: 'only the buyer of this deal, or an operator, can claim the timelock refund' });
  }
  if (dealBefore.state !== 'ACTIVE') {
    return reply.code(409).send({ error: `deal is ${dealBefore.state}, not ACTIVE` });
  }
  const deadline = await orch.refundDeadline(id).catch(() => null);
  const pastDeadline = !!deadline && deadline.getTime() <= Date.now();
  if (!pastDeadline) {
    return reply.code(409).send({ error: 'refund deadline not reached; use the dispute (2-of-3) path' });
  }
  const { txHash, refunded } = await orch.refund(id);
  // The plain-ACTIVE state machine track has no TIMELOCK_REFUND transition (only
  // the legacy KYC_PENDING/ESCROW_READY track does) — reuse the same DISPUTED
  // hop the mutual-cosign refund path already relies on to reach REFUNDED from ACTIVE.
  await repo.updateContext(id, { multisigThresholdMet: true });
  await repo.apply(id, 'RAISE_DISPUTE', 'timelock');
  await repo.apply(id, 'ARBITRATE_REFUND', 'timelock');
  await repo.recordRefund(id, {
    txHash, amount: refunded, currency: dealBefore?.payoutCurrency ?? 'USDC',
    mode: 'TIMELOCK', recipient: 'BUYER',
  });
  const deal = await repo.get(id);
  return reply.send({
    state: deal!.state, refundedAmount: refunded, refundRecipient: 'BUYER', txHash,
    explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
  });
});

// Read current proposal state (RELEASE | REFUND | FINALISE).
app.get('/v1/deals/:id/proposal', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  const kind = (((req.query as any).kind ?? 'RELEASE') as string).toUpperCase() as 'RELEASE' | 'REFUND' | 'FINALISE';
  const p = await repo.getProposal(id, kind);
  if (!p) return reply.send({ kind, status: 'NONE', approvals: [], threshold: 2, signaturesCollected: 0 });
  return reply.send({ ...p, signaturesCollected: (p.approvals as any[]).length });
});

app.get('/v1/proposals', { preHandler: requireOperator }, async () => {
  const rows = await repo.listOpenProposals();
  const out = [];
  for (const p of rows) {
    const deal = await repo.get(p.dealId);
    out.push({
      dealId: p.dealId, reference: deal?.reference, kind: p.kind, state: deal?.state, privacy: deal?.privacy,
      totalAmount: deal?.totalAmount, fundingCurrency: deal?.fundingCurrency, payoutCurrency: deal?.payoutCurrency,
      approvals: p.approvals, threshold: p.threshold, signaturesCollected: (p.approvals as any[]).length,
    });
  }
  return out;
});

app.get('/v1/deals/:id/audit', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  // requireAuth alone only proves the caller is logged in — the audit trail
  // is the full hash-chained history of a deal (amounts, actors, every
  // event), so it needs the same ownership check as the deal itself.
  if (!(await loadDealForCaller(req, reply, id))) return;
  const trail = await repo.getAudit(id);
  const intact = verifyChain(trail.map((t) => ({
    prevHash: t.prevHash, thisHash: t.thisHash, dealId: t.dealId!,
    actor: t.actor, eventType: t.eventType, payload: t.payload,
  })));
  return { chainIntact: intact, count: trail.length, events: trail };
});

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:5173';

// Inviting a counterparty by email, and the old seller invitation routes, which delegate to it
// (counterparties/routes.ts, docs/superpowers/specs/2026-11-26-invite-by-email-design.md).
// The invitation email is queued by the repository when the first deal naming a pending invitee is created (every
// creation path goes through repo.create); its link points here, and a failure to queue it is logged without the
// address or the token.
repo.configureInviteMail({ appOrigin: APP_ORIGIN, log: (msg, detail) => app.log.warn(detail, msg) });
registerCounterpartyRoutes(app, {
  repo,
  requireAuth,
  actsAs,
  completeLogin,
  hashPassword: (password: string) => hashPassword(keys(), password),
  appOrigin: APP_ORIGIN,
  // Only whether mail is captured (the devnet) matters here: the replies then carry the link as devLink.
  mailTransport: mailConfig(process.env).transport,
});

// ===========================================================================
// PLATFORM MODES — who is public or secure, the rails each deals on, their
// bank accounts, and the currencies the bank holds.
// docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md
// ===========================================================================

/** The signed-in customer, or a 403 answered. A profile belongs to a customer. */
function profileCaller(req: any, reply: any): { userId: string; sub: string } | null {
  const u = req.user;
  if (u?.role !== 'CUSTOMER' || !u.userId) { reply.code(403).send({ error: 'a profile belongs to a customer' }); return null; }
  return { userId: u.userId, sub: u.sub };
}

async function profileOf(userId: string) {
  const c = await repo.customerByUserId(userId);
  if (!c) return null;
  const [bankAccounts, invites] = await Promise.all([repo.listBankAccounts(userId), repo.invitesFor([userId])]);
  const inv = invites.get(userId);
  const fees = await repo.getFeeSettings();
  return {
    mode: c.mode, rails: c.rails, bankAccounts,
    // A trader buys for the sales proposed to them (b2b/): the sale page offers "Buy for this sale".
    trader: c.trader,
    // What a deal I propose will cost: the deal fee for my mode (a deal is in
    // the shared mode of its parties) and the transfer fee on every deposit and payout.
    dealFeeBps: dealFeeFor(c.mode === 'PUBLIC' ? 'PUBLIC' : 'SECURE', fees),
    transferFeeBps: Number(DEPOSIT_FEE_BPS),
    // The chains a public crypto deal can be settled on here (the rails this
    // deployment runs, Ethereum first): the buyer picks one when creating a deal.
    // They are in USD; `chainsByCurrency` also gives those of a deal in BTC (none
    // where no Bitcoin rail runs: BTC is then not offered).
    availableChains: availableRails(),
    chainsByCurrency: { USD: availableRails(), [BTC.code]: availableRails(BTC.code) },
    // Invited by a secure buyer, and SettlX has not made this account secure yet.
    pendingSecure: !!inv && inv.forMode === 'SECURE' && c.mode !== 'SECURE',
  };
}

app.get('/v1/me/profile', { preHandler: requireAuth }, async (req, reply) => {
  const c = profileCaller(req, reply);
  if (!c) return;
  const profile = await profileOf(c.userId);
  if (!profile) return reply.code(404).send({ error: 'no customer account for this session' });
  return reply.send(profile);
});

/** The rails I deal on. A secure account deals in crypto only. */
app.put('/v1/me/rails', { preHandler: requireAuth }, async (req, reply) => {
  const c = profileCaller(req, reply);
  if (!c) return;
  const rails = parseRails((req.body as any)?.rails);
  if (!rails) return reply.code(400).send({ error: 'rails must be FIAT, CRYPTO or BOTH' });
  const me = await repo.customerByUserId(c.userId);
  if (!me) return reply.code(404).send({ error: 'no customer account for this session' });
  if (!railsAllowed(me.mode, rails)) {
    return reply.code(409).send({ error: 'a secure account deals in crypto only', code: 'RAIL_NOT_ALLOWED_SECURE' });
  }
  await repo.setCustomerRails(c.userId, rails);
  return reply.send(await profileOf(c.userId));
});

/**
 * Add a bank account, or change one of mine (`id`). Any change clears the
 * verification: SettlX checked the old details, not these. An account a
 * running deal pays to may be fixed (its wire orders wait until SettlX
 * verifies it again), but not moved to another currency.
 */
app.post('/v1/me/bank-accounts', { preHandler: requireAuth }, async (req, reply) => {
  const c = profileCaller(req, reply);
  if (!c) return;
  const parsed = parseBankAccount(req.body);
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  if (!(await repo.listFiatCurrencies()).includes(parsed.value.currency)) {
    return reply.code(400).send({ error: `the bank does not hold ${parsed.value.currency}`, code: 'CURRENCY_NOT_OFFERED' });
  }
  try {
    const saved = await repo.saveBankAccount(c.userId, parsed.value);
    return reply.code(parsed.value.id ? 200 : 201).send(saved);
  } catch (e: any) {
    if (String(e?.message) === 'bank account not found') return reply.code(404).send({ error: 'no such bank account of yours' });
    if (String(e?.message) === 'bank account in use') {
      return reply.code(409).send({
        error: 'a deal, or a wire still to be sent, pays to this account: its currency cannot change (its details can, and SettlX verifies them again)',
        code: 'BANK_ACCOUNT_IN_USE',
      });
    }
    throw e;
  }
});

/** Remove one of my bank accounts, unless money may still be wired to it (a running deal, a wire order, an open deal address). */
app.delete('/v1/me/bank-accounts/:id', { preHandler: requireAuth }, async (req, reply) => {
  const c = profileCaller(req, reply);
  if (!c) return;
  const { id } = req.params as any;
  if (!UUID_RE.test(String(id))) return reply.code(404).send({ error: 'no such bank account of yours' });
  const r = await repo.deleteBankAccount(c.userId, String(id));
  if (r === 'not_found') return reply.code(404).send({ error: 'no such bank account of yours' });
  if (r === 'in_use') {
    return reply.code(409).send({ error: 'a deal, or a wire still to be sent, uses this account: it can be removed once that deal is over and its wires sent', code: 'BANK_ACCOUNT_IN_USE' });
  }
  return reply.code(204).send();
});

/** The codes a new fiat deal may be in: listed, its mirror token deployed and its bank active. */
async function offeredFiatCurrencies(): Promise<string[]> {
  const [rows, banks] = await Promise.all([repo.listFiatCurrencyRows(), repo.listBankPartners()]);
  return offeredCurrencies(rows, banks);
}

/**
 * The currencies a new fiat deal may be in; with `?listed=1`, every listed
 * currency, which is what a bank account may be in (POST /v1/me/bank-accounts).
 */
app.get('/v1/fiat-currencies', { preHandler: requireAuth }, async (req) =>
  (String((req.query as any)?.listed ?? '') === '1' ? repo.listFiatCurrencies() : offeredFiatCurrencies()));

/** One person as a SettlX operator sees them: identity, KYC, mode, rails, bank accounts. */
async function adminPersonView(userId: string) {
  const [customer, contactRow, kyc] = await Promise.all([
    repo.findCustomerByUserId(userId),
    repo.findContactByUserId(userId),
    repo.kycForUser(userId).catch(() => null),
  ]);
  const contact: any = contactRow;
  const cust: any = customer;
  if (!cust && !contact) return null;
  return {
    person: {
      userId,
      name: contact?.name ?? cust?.displayName ?? null,
      email: cust?.email ?? null,
      role: contact?.role ?? cust?.party ?? null,
      country: contact?.country ?? null,
      productTypes: contact?.productTypes ?? [],
      createdAt: cust?.createdAt ?? contact?.createdAt ?? null,
    },
    mode: cust?.mode ?? null,
    rails: cust?.rails ?? null,
    trader: !!cust?.trader,
    bankAccounts: cust ? await repo.listBankAccounts(userId) : [],
    kycStatus: (kyc as any)?.status ?? null,
    // What the operator compares a bank account's holder against before verifying it.
    kycCompanyName: (kyc as any)?.companyName ?? null,
    kycLegalName: (kyc as any)?.legalName ?? null,
  };
}

app.get('/v1/admin/people/:userId', { preHandler: requireSettlx }, async (req, reply) => {
  const { userId } = req.params as any;
  const view = UUID_RE.test(String(userId)) ? await adminPersonView(String(userId)) : null;
  if (!view) return reply.code(404).send({ error: 'no such person' });
  return reply.send(view);
});

/**
 * Make a user public or secure. Deals already running keep the mode they
 * started with; going secure sets the rails to crypto (repo.setCustomerMode).
 */
app.put('/v1/admin/people/:userId/mode', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { userId } = req.params as any;
  const mode = parseMode((req.body as any)?.mode);
  if (!mode) return reply.code(400).send({ error: 'mode must be PUBLIC or SECURE' });
  const before = UUID_RE.test(String(userId)) ? await repo.customerByUserId(String(userId)) : null;
  if (!before) return reply.code(404).send({ error: 'this person has no customer account' });
  // Going public leaves the secure path: the account balance, running secure
  // deals, open deposits and unpaid withdrawals live there, so all must be gone first.
  if (before.mode === 'SECURE' && mode === 'PUBLIC') {
    const why = modeChangeBlock(before.mode, mode, {
      balance: await balanceOf(before.userId),
      openSecureDeals: await repo.openSecureDealCount(before.userId),
      // Deposits still open and withdrawals not paid out move money to or
      // from the secure account: going public would strand it.
      ...(await repo.pendingMoneyFor(before.userId)),
    });
    if (why) return reply.code(409).send({ error: why, code: 'MODE_CHANGE_BLOCKED' });
  }
  if (before.mode !== mode) {
    await repo.setCustomerMode(before.userId, mode);
    const after = await repo.customerByUserId(before.userId);
    await repo.recordAudit(null, u.sub, 'CUSTOMER_MODE_CHANGED', {
      userId: before.userId, from: before.mode, to: mode,
      railsFrom: before.rails, railsTo: after?.rails ?? before.rails,
    });
  }
  return reply.send(await adminPersonView(before.userId));
});

/**
 * SettlX checked the holder against the KYC company name: the account can be
 * paid or refunded. The operator sends the `updatedAt` of the account as their
 * page showed it, so what is verified is what they checked: an account changed
 * since is refused (BANK_ACCOUNT_CHANGED), and they reload. The owner's KYC
 * must be approved, since that is what the holder is compared with.
 */
app.post('/v1/admin/bank-accounts/:id/verify', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const current = UUID_RE.test(String(id)) ? await repo.getBankAccount(String(id)) : null;
  if (!current) return reply.code(404).send({ error: 'no such bank account' });
  const seen = parseSeenAt((req.body as any)?.updatedAt);
  if (!seen) return reply.code(400).send({ error: 'updatedAt is required: the account as your page showed it' });
  const kyc: any = await repo.kycForUser(current.userId).catch(() => null);
  const kycBlock = verifyBlockedByKyc(kyc?.status ?? null);
  if (kycBlock) return reply.code(409).send({ error: kycBlock, code: 'KYC_NOT_APPROVED' });
  const account = await repo.verifyBankAccount(current.id, u.sub, seen);
  if (!account) {
    return reply.code(409).send({
      error: 'the account changed since your page loaded it: reload and check it again', code: 'BANK_ACCOUNT_CHANGED',
    });
  }
  await repo.recordAudit(null, u.sub, 'BANK_ACCOUNT_VERIFIED', {
    bankAccountId: account.id, userId: account.userId, holderName: account.holderName, currency: account.currency,
  });
  return reply.send(account);
});

/** Every listed currency as SettlX sees it: its bank, its mirror token, and whether a new deal may be in it. */
async function adminFiatCurrencies() {
  const [rows, banks] = await Promise.all([repo.listFiatCurrencyRows(), repo.listBankPartners()]);
  const offered = new Set(offeredCurrencies(rows, banks));
  const byId = new Map(banks.map((bk) => [bk.id, bk]));
  return rows.map((r) => ({
    code: r.code, bankId: r.bankId, bankCode: byId.get(r.bankId)?.code ?? null, bankName: byId.get(r.bankId)?.name ?? null,
    token: r.token, offered: offered.has(r.code),
  }));
}

/** The bank a request names, or null after answering 404 for one that does not exist. */
async function knownBank(reply: any, bankId: unknown) {
  const bank = typeof bankId === 'string' && UUID_RE.test(bankId) ? await repo.getBankPartner(bankId) : null;
  if (!bank) reply.code(404).send({ error: 'no such bank' });
  return bank;
}

app.get('/v1/admin/banks', { preHandler: requireSettlx }, async (_req, reply) =>
  reply.send((await repo.listBankPartners()).map((bk) => ({ id: bk.id, code: bk.code, name: bk.name, active: bk.active }))));

app.get('/v1/admin/fiat-currencies', { preHandler: requireSettlx }, async (_req, reply) => reply.send(await adminFiatCurrencies()));

/**
 * List a currency, held by the bank named; the bank may be left out only when
 * exactly one is active. It is offered once its mirror token is deployed
 * (`npm run fiat:token`).
 */
app.post('/v1/admin/fiat-currencies', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const b = (req.body as any) ?? {};
  const code = normaliseCurrency(b.code);
  if (!code || !/^[A-Z]{3}$/.test(code)) return reply.code(400).send({ error: 'code must be a three-letter ISO 4217 code' });
  const reserved = reservedCurrencyRefusal(code);
  if (reserved) return reply.code(409).send({ error: reserved, code: 'CURRENCY_RESERVED' });
  const named = !(b.bankId === undefined || b.bankId === null || b.bankId === '');
  // Adding one already listed changes nothing, and is not recorded as a change;
  // naming another bank for it is a move, which has its own route.
  const listed = await repo.fiatCurrency(code);
  if (listed) {
    if (named && b.bankId !== listed.bankId) {
      return reply.code(409).send({ error: `${code} is already listed with another bank: move it with PUT /v1/admin/fiat-currencies/${code}/bank` });
    }
    return reply.code(201).send(await adminFiatCurrencies());
  }
  let bankId: string;
  if (!named) {
    const active = (await repo.listBankPartners()).filter((bk) => bk.active);
    if (active.length !== 1) return reply.code(400).send({ error: 'bankId is required: name the bank that holds this currency' });
    bankId = active[0].id;
  } else {
    const bank = await knownBank(reply, b.bankId);
    if (!bank) return;
    bankId = bank.id;
  }
  await repo.addFiatCurrency(code, u.sub, bankId);
  await repo.recordAudit(null, u.sub, 'FIAT_CURRENCY_ADDED', { code, bankId });
  return reply.code(201).send(await adminFiatCurrencies());
});

/** Move a currency to another bank. Deals already made keep the bank they were stamped with. */
app.put('/v1/admin/fiat-currencies/:code/bank', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const code = normaliseCurrency((req.params as any).code);
  if (!code || !/^[A-Z]{3}$/.test(code)) return reply.code(400).send({ error: 'code must be a three-letter ISO 4217 code' });
  const reserved = reservedCurrencyRefusal(code);
  if (reserved) return reply.code(409).send({ error: reserved, code: 'CURRENCY_RESERVED' });
  const row = await repo.fiatCurrency(code);
  if (!row) return reply.code(404).send({ error: `${code} is not on the list` });
  const askedBank = (req.body as any)?.bankId;
  if (typeof askedBank !== 'string' || !UUID_RE.test(askedBank)) return reply.code(400).send({ error: 'bankId is required: the id of the bank that will hold this currency' });
  const bank = await knownBank(reply, askedBank);
  if (!bank) return;
  if (bank.id !== row.bankId) {
    await repo.setCurrencyBank(code, bank.id);
    await repo.recordAudit(null, u.sub, 'FIAT_CURRENCY_BANK_CHANGED', { code, from: row.bankId, to: bank.id });
  }
  return reply.send(await adminFiatCurrencies());
});

app.delete('/v1/admin/fiat-currencies/:code', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const code = normaliseCurrency((req.params as any).code);
  if (!code || !/^[A-Z]{3}$/.test(code)) return reply.code(400).send({ error: 'code must be a three-letter ISO 4217 code' });
  const reserved = reservedCurrencyRefusal(code);
  if (reserved) return reply.code(409).send({ error: reserved, code: 'CURRENCY_RESERVED' });
  const row = await repo.fiatCurrency(code);
  if (!row) return reply.code(404).send({ error: `${code} is not on the list` });
  // A currency with a mirror token stays listed (its token is written once), and one a live deal is in waits for it.
  const refusal = currencyRemovalRefusal(code, { token: row.token, inUse: !row.token && await repo.fiatCurrencyInUse(code) });
  if (refusal) return reply.code(409).send({ error: refusal, code: 'CURRENCY_IN_USE' });
  await repo.removeFiatCurrency(code);
  await repo.recordAudit(null, u.sub, 'FIAT_CURRENCY_REMOVED', { code });
  return reply.send(await adminFiatCurrencies());
});

/**
 * The platform's deal fees, in basis points: one for secure deals, one for
 * public ones. Changing one affects deals created afterwards; a deal keeps the
 * fee it was created with. The transfer fee is shown for reference only: it is
 * fixed in the Ethereum contracts and is not a setting.
 */
async function feesView() {
  const s = await repo.getFeeSettings();
  return { ...s, minBps: FEE_BPS_MIN, maxBps: FEE_BPS_MAX, transferFeeBps: Number(DEPOSIT_FEE_BPS), transferFeeFixed: true };
}

app.get('/v1/admin/fees', { preHandler: requireSettlx }, async (_req, reply) => reply.send(await feesView()));

app.put('/v1/admin/fees', { preHandler: requireSettlx }, async (req, reply) => {
  const u = (req as any).user;
  const { key, bps } = ((req.body as any) ?? {}) as { key?: unknown; bps?: unknown };
  if (typeof key !== 'string' || !(FEE_KEYS as string[]).includes(key)) {
    return reply.code(400).send({ error: `key must be one of ${FEE_KEYS.join(', ')}` });
  }
  if (!validFeeBps(bps)) return reply.code(400).send({ error: 'bps must be a whole number from 0 to 1000' });
  const { from, to } = await repo.setFeeSetting(key as FeeKey, bps, u.sub);
  // Setting it to what it already is changes nothing, and is not recorded as a change.
  if (from !== to) await repo.recordAudit(null, u.sub, 'FEE_SETTING_CHANGED', { key, from, to });
  return reply.send(await feesView());
});

// ===========================================================================
// ADMIN — SettlX operator creates buyer/seller accounts directly
// (manually or via CSV import), instead of the self-serve invite flow above.
// No email sending exists in this app, so the password is always generated
// here and returned once in the response for the operator to relay.
// ===========================================================================

function generatePassword(): string {
  return randomBytes(9).toString('base64url'); // 12 chars, URL-safe
}

function splitList(v: string | undefined): string[] {
  return (v ?? '').split('|').map((s) => s.trim()).filter(Boolean);
}

async function createPerson(input: {
  email: string; name: string; party: 'BUYER' | 'SELLER' | 'INSPECTOR'; country?: string;
  homePorts?: string[]; zones?: string[]; productTypes?: string[]; missionFee?: string;
}): Promise<{ userId: string; email: string; publicKey: string; password: string }> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  if (!email || !name) throw new Error('email and name are required');
  if (await repo.findCustomerByEmail(email)) throw new Error(`email already in use: ${email}`);
  if (await repo.findContactByName(name)) throw new Error(`name already in use: ${name}`);

  const userId = randomUUID();
  const publicKey = await repo.provisionWalletForUser(userId);
  await repo.createContact({
    userId, name, role: input.party, publicKey, country: input.country,
    productTypes: input.party === 'SELLER' ? (input.productTypes ?? []) : undefined,
  });
  const password = generatePassword();
  const passwordHash = await hashPassword(keys(), password);
  await repo.createCustomer({ email, passwordHash, userId, party: input.party, displayName: name });
  if (input.party === 'INSPECTOR') {
    await ctrl.upsertProfile({
      userId,
      homePorts: input.homePorts ?? [],
      zones: input.zones ?? [],
      productTypes: input.productTypes ?? [],
      missionFee: input.missionFee,
    });
  }
  return { userId, email, publicKey, password };
}

app.get('/v1/admin/people', { preHandler: requireSettlx }, async () => repo.listPeople());

app.post('/v1/admin/people', { preHandler: requireSettlx }, async (req, reply) => {
  const b = (req.body as any) ?? {};
  // No inspector accounts any more: inspections are ordered through Outspection.
  if (!['BUYER', 'SELLER'].includes(b.party)) {
    return reply.code(400).send({ error: 'party must be BUYER or SELLER' });
  }
  try {
    const person = await createPerson({
      email: b.email, name: b.name, party: b.party, country: b.country,
      homePorts: splitList(b.homePorts), zones: splitList(b.zones), productTypes: splitList(b.productTypes),
      missionFee: b.missionFee,
    });
    return reply.code(201).send(person);
  } catch (e: any) {
    return reply.code(409).send({ error: e.message });
  }
});

// CSV columns: email,name,party,country,productTypes (the last two optional;
// productTypes applies to a SELLER and is pipe-separated, e.g. "AGRI|TEXTILE").
// party is BUYER or SELLER: inspector accounts are no longer created.
app.post('/v1/admin/people/import', { preHandler: requireSettlx }, async (req, reply) => {
  const file = await (req as any).file();
  if (!file) return reply.code(400).send({ error: 'file required' });
  const text = (await file.toBuffer()).toString('utf-8');
  const lines = text.split(/\r?\n/).map((l: string) => l.trim()).filter((l: string) => l.length > 0);
  if (lines.length < 2) return reply.code(400).send({ error: 'CSV must have a header row and at least one data row' });

  const header = lines[0].split(',').map((h: string) => h.trim().toLowerCase());
  const col = (row: string[], name: string) => {
    const i = header.indexOf(name);
    return i >= 0 ? row[i]?.trim() : undefined;
  };

  const results: Array<{ row: number; email?: string; status: 'created' | 'error'; password?: string; error?: string }> = [];
  for (let i = 1; i < lines.length; i++) {
    const row = lines[i].split(',');
    const email = col(row, 'email');
    try {
      const party = (col(row, 'party') ?? '').toUpperCase();
      if (!['BUYER', 'SELLER'].includes(party)) throw new Error('party must be BUYER or SELLER');
      const person = await createPerson({
        email: email ?? '', name: col(row, 'name') ?? '', party: party as any, country: col(row, 'country'),
        homePorts: splitList(col(row, 'homeports')), zones: splitList(col(row, 'zones')),
        productTypes: splitList(col(row, 'producttypes')), missionFee: col(row, 'missionfee'),
      });
      results.push({ row: i + 1, email: person.email, status: 'created', password: person.password });
    } catch (e: any) {
      results.push({ row: i + 1, email, status: 'error', error: e.message });
    }
  }
  const created = results.filter((r) => r.status === 'created').length;
  return reply.send({ total: results.length, created, failed: results.length - created, results });
});

// the seller claims a milestone as delivered (the in-house inspector who could too is retired)
app.post('/v1/deals/:id/milestones/:seq/claim', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, seq } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'deal not found' });
  if (deal.state !== 'ACTIVE') return reply.code(409).send({ error: 'deal not active' });

  const isSeller = u.userId === deal.sellerId && await actsAs(u, 'SELLER');
  if (!isSeller) {
    return reply.code(403).send({ error: 'only the seller can claim a milestone as delivered' });
  }

  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  if (m.state !== 'PENDING') return reply.code(409).send({ error: `milestone is ${m.state}` });

  await repo.setMilestoneState(m.id, { state: 'CLAIMED', claimedBy: u.party, claimedAt: new Date() });
  return reply.send({ ok: true, seq: m.seq, state: 'CLAIMED' });
});

// buyer accepts a claimed milestone
app.post('/v1/deals/:id/milestones/:seq/accept', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, seq } = req.params as any;
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'deal not found' });
  if (!(u.userId === deal.buyerId && await actsAs(u, 'BUYER'))) {
    return reply.code(403).send({ error: 'only the buyer can accept' });
  }

  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  if (m.state !== 'CLAIMED') return reply.code(409).send({ error: `milestone is ${m.state}` });

  await repo.setMilestoneState(m.id, { state: 'ACCEPTED', acceptedAt: new Date() });
  return reply.send({ ok: true, seq: m.seq, state: 'ACCEPTED' });
});

// buyer disputes a claimed milestone
app.post('/v1/deals/:id/milestones/:seq/dispute', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, seq } = req.params as any;
  const { reason } = (req.body as any) ?? {};
  const deal = await repo.get(id);
  if (!deal) return reply.code(404).send({ error: 'deal not found' });
  if (!(u.userId === deal.buyerId && await actsAs(u, 'BUYER'))) {
    return reply.code(403).send({ error: 'only the buyer can dispute' });
  }

  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  // A purchase milestone is disputed by the trader whether or not the supplier claimed it (b2b/lifecycle.ts).
  const purchase = deal.b2bRole === 'PURCHASE';
  if (!disputableFrom(purchase).includes(m.state)) return reply.code(409).send({ error: `milestone is ${m.state}` });
  if (purchase && deal.state !== 'ACTIVE') return reply.code(409).send({ error: 'a purchase milestone is disputed while its pair is active' });

  const disputedAt = new Date();
  // Only from the state just read: a release recorded meanwhile stays RELEASED (repo.disputeMilestone).
  const disputed = await repo.disputeMilestone(m.id, [m.state], {
    disputeReason: reason ?? '', disputedAt, ...(purchase ? { preDisputeState: m.state } : {}),
  });
  if (!disputed) return reply.code(409).send({ error: 'this milestone moved on meanwhile: read it again' });
  await repo.recordAudit(id, u.userId, 'MILESTONE_DISPUTED', { seq: m.seq, title: m.title, reason: reason ?? '' });
  return reply.send({ ok: true, seq: m.seq, state: 'DISPUTED' });
});

// SettlX-only triage view: every milestone stuck in DISPUTED, across all deals.
app.get('/v1/disputes', { preHandler: requireOperator }, async () => {
  return repo.listDisputes();
});

/**
 * The refusal a held sale release gets: the trader (who disputed, the sale's seller) and SettlX are told why; the end buyer (BUYER) only that SettlX
 * cannot sign yet, as the purchase dispute is the supplier side of the pair (spec §3).
 */
function heldFor(held: B2bRefusal, approver: string): B2bRefusal {
  return approver === 'BUYER' ? RELEASE_HELD : held;
}

// validators propose release of an ACCEPTED (or DISPUTED, as arbitration
// resolution in the seller's favor) milestone (2-of-3)
app.post('/v1/deals/:id/milestones/:seq/release/propose', { preHandler: requireAuth }, async (req, reply) => {
  const { id, seq } = req.params as any;
  const { rationale } = (req.body as any) ?? {};
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  if (m.state !== 'ACCEPTED' && m.state !== 'DISPUTED') {
    return reply.code(409).send({ error: `milestone is ${m.state}, must be ACCEPTED or DISPUTED` });
  }
  const dealForApproval = await repo.get(id);
  const managed = managedRefusal(dealForApproval);
  if (managed) return sendRefusal(reply, managed);
  const approver = await resolveApprover(req, reply, dealForApproval, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  if (dealForApproval?.b2bRole === 'SALE') {
    const held = settlxReleaseRefusal([approver], await repo.purchaseMilestoneStateOfSale(id, m.seq));
    if (held) return sendRefusal(reply, heldFor(held, approver));
  }
  // After the approver: the gate's answer tells a milestone's inspection outcome, which only the deal's approvers may learn.
  if (await inspectionBlocksRelease(reply, id, m.seq)) return;
  if (!(await gateSecurexApproval(reply, dealForApproval, approver, { kind: 'release', seq: m.seq }, (req.body as any) ?? {}))) return;
  const p = await repo.createMilestoneProposal(id, m.id, approver, rationale);
  return reply.send({ kind: 'RELEASE', milestoneId: m.id, seq: m.seq, ...summarise(p) });
});

// validators co-sign -> on the second signature, release the tranche on-chain
app.post('/v1/deals/:id/milestones/:seq/release/cosign', { preHandler: requireAuth }, async (req, reply) => {
  const { id, seq } = req.params as any;
  const { rationale } = (req.body as any) ?? {};
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });

  const dealForApproval = await repo.get(id);
  const managed = managedRefusal(dealForApproval);
  if (managed) return sendRefusal(reply, managed);
  const approver = await resolveApprover(req, reply, dealForApproval, ['SETTLX', 'BUYER', 'SELLER']);
  if (!approver) return;
  if (dealForApproval?.b2bRole === 'SALE') {
    // SettlX's seat signs in quorum() whenever SettlX approved, here or on the proposal.
    const before = await repo.getMilestoneProposal(id, m.id);
    const signers = [approver, ...(((before?.approvals as Array<{ approver: string }>) ?? []).map((a) => a.approver))];
    const held = settlxReleaseRefusal(signers, await repo.purchaseMilestoneStateOfSale(id, m.seq));
    if (held) return sendRefusal(reply, heldFor(held, approver));
  }
  // After the approver, as on propose: the gate's answer tells the inspection outcome.
  if (await inspectionBlocksRelease(reply, id, m.seq)) return;
  if (!(await gateSecurexApproval(reply, dealForApproval, approver, { kind: 'release', seq: m.seq }, (req.body as any) ?? {}))) return;

  const p = await repo.addMilestoneApproval(id, m.id, approver, rationale);
  if ((p.approvals as any[]).length < p.threshold) {
    return reply.send({ kind: 'RELEASE', milestoneId: m.id, seq: m.seq, ...summarise(p) });
  }

  if (!(await requireStepUp(req, reply, { op: 'milestone-release', dealId: id, milestoneSeq: Number(seq) }))) return;

  const { txHash, allReleased } = await orch.releaseMilestone(id, m.id, approverNames(p));
  // The milestone RELEASED, its inspection closed, the deal completed and its escrow closed on the last tranche.
  await recordMilestoneReleased(milestoneReleasedDeps, id, m, txHash, allReleased);

  // A fiat seller is paid once: the fiat payout pass collects the released
  // tokens from their deal address and orders the wire (fiat/payouts.ts).

  return reply.send({
    kind: 'RELEASE',
    milestoneId: m.id,
    seq: m.seq,
    status: 'EXECUTED',
    txHash,
    payout: 'tranche',
    state: allReleased ? 'COMPLETED' : 'ACTIVE',
  });
});

// Party-readable, not operator-only. The buyer now casts one of the two
// approvals, so without this the buyer's UI cannot see that SettlX has already
// proposed — it offers "propose" instead of "co-sign" and the click 409s.
app.get('/v1/deals/:id/milestones/:seq/proposal', { preHandler: requireAuth }, async (req, reply) => {
  const { id, seq } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.send({ status: 'NONE', approvals: [], threshold: 2, signaturesCollected: 0 });
  const p = await repo.getMilestoneProposal(id, m.id);
  if (!p) return reply.send({ status: 'NONE', approvals: [], threshold: 2, signaturesCollected: 0 });
  return reply.send({ ...p, signaturesCollected: (p.approvals as any[]).length });
});

// ===========================================================================
// INSPECTIONS — ordered through Outspection (inspections/routes.ts)
// ===========================================================================

registerInspectionRoutes(app, {
  repo, store: inspectionStore, ctx: inspectionCtx,
  requireAuth, requireSettlx, loadDealForCaller, gateSecurexApproval, chargeSignPayload,
  fund: inspectionFund,
  isSecurex: (deal) => chainOf(deal) === 'securex',
  contentDisposition,
});

// ===========================================================================
// BACK-TO-BACK — a trader's sale and its private purchase (b2b/routes.ts)
// ===========================================================================

registerB2bRoutes(app, {
  repo, requireAuth, requireSettlx, requireStepUp,
  personView: adminPersonView,
  loadDealForCaller,
  // Mirror tokens are deployed with the USDC mirror's decimals (fiat/deploy-token.ts).
  decimals: async () => (await securexEnv()).decimals,
  newReference: generateDealReference,
  emptyContext,
  // The escrow's own record of which milestone was released: its release nonce, in the Release domain (securex/nonces.ts).
  releaseNonceUsed: async (sale, seq) => {
    const cfg = securex();
    if (!cfg) throw new Error('this deployment has no SecureX configuration');
    if (!sale.escrowContractId) throw new Error('the sale has no escrow on chain');
    return cfg.sx.nonceUsed(sale.escrowContractId, 'Release', NONCE.release(seq));
  },
  // The operator's hash, read from the SecureX chain: that milestone's release of this sale (b2b/release-proof.ts).
  releaseTxRefusal: async (sale, seq, txHash) => {
    const hw = hotWallet();
    const cfg = securex();
    if (!hw || !cfg) throw new Error('this deployment has no SecureX hot wallet');
    if (!sale.escrowContractId) throw new Error('the sale has no escrow on chain');
    const [tx, receipt] = await Promise.all([hw.provider.getTransaction(txHash), hw.provider.getTransactionReceipt(txHash)]);
    return releaseTxRefusal(
      tx ? { to: tx.to, data: tx.data } : null,
      receipt ? { status: receipt.status, to: receipt.to, logs: receipt.logs.map((l) => ({ address: l.address, topics: l.topics })) } : null,
      { escrow: cfg.escrow, dealId: sale.escrowContractId, nonce: NONCE.release(seq) },
    );
  },
  // As the relay route records a release: whether the escrow is Settled is read back, not assumed.
  recordRelease: async (sale, m, txHash) => {
    const allReleased = (await securex()!.sx.readDeal(sale.escrowContractId)).state === 'Settled';
    await recordMilestoneReleased(milestoneReleasedDeps, sale.id, m, txHash, allReleased);
  },
});

// ===========================================================================
// DEAL LOANS — SettlX finances part of a crypto deal's price (loans/routes.ts)
// ===========================================================================

/**
 * A deposit that repays a loan: minted, less 0.2%, to the lender wallet, never to an account. It names the loan
 * and no deal, so neither the account crediting nor a deal's funding ever counts it (deal.repository.ts
 * accountDeposits and uncreditedAccountDeposits read only intents with no loan).
 */
async function openLoanRepayDeposit(loan: DealLoan, caller: { userId: string; sub: string }, asked: unknown, amount: bigint) {
  const network = railNetwork(asked);
  if (!network) return { status: 409, body: { error: 'deposits are not available on that rail here', code: 'RAIL_UNAVAILABLE' } };
  const lw = lenderWallet();
  if (!lw) return { status: 503, body: { error: 'lending is not available on this deployment', code: 'LENDING_DISABLED' } };
  const { decimals } = await securexEnv();
  const units = await railUnitsOf(network);
  const depositId = randomUUID();
  let opened: OpenedDeposit;
  try { opened = await openRailDeposit(network, depositId, { net: amount }); } catch (e: any) {
    app.log.error({ err: e?.message }, 'could not open a loan repayment deposit');
    return { status: 502, body: { error: 'the network did not accept the new deposit address; try again', code: 'RAIL_UNAVAILABLE' } };
  }
  // The rail's own quote where it gives one (Bitcoin), else the escrow's arithmetic (rails/rail.ts depositQuote).
  const q = depositQuote(opened, { net: amount }, units);
  await repo.createDealDeposit({
    id: depositId, userId: caller.userId, dealId: null, loanId: loan.id, recipient: lw.address, network,
    account: opened.account, origin: opened.origin,
    gross: ethers.formatUnits(q.gross, decimals),
    fee: ethers.formatUnits(q.fee, decimals),
    net: ethers.formatUnits(q.net, decimals),
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });
  await repo.recordAudit(null, caller.sub, 'LOAN_REPAY_DEPOSIT_OPENED', {
    loanId: loan.id, dealId: loan.dealId, network, amount: ethers.formatUnits(q.gross, decimals),
  });
  return { status: 201, body: (await depositsOf(await repo.loanDeposits(loan.id), decimals)).find((x) => x.id === depositId) };
}

/** DEVNET: make the loan's repayment deposit with SettlX's own test USDC. */
async function devnetPayLoanDeposit(loan: DealLoan, depositId: string) {
  const dep = (await repo.loanDeposits(loan.id)).find((x) => x.id === depositId);
  if (!dep) return { status: 404, body: { error: 'no such deposit on this loan' } };
  const env = await securexEnv();
  const rail = await describeRail(dep.network as Network).catch(() => null);
  if (!rail?.devnet) return { status: 409, body: { error: 'test payments are made on the devnet only', code: 'RAIL_UNAVAILABLE' } };
  const amount = displayToBase(String(dep.declaredAmount), env.decimals);
  const txHash = await railFor(dep.network as Network).devnetDeposit(dep.accountRef, amount);
  return { status: 200, body: { txHash } };
}

registerLoanRoutes(app, {
  store: loanStore, repo, requireAuth, requireSettlx, requireStepUp, loadDealForCaller, refusePublicAccount,
  decimals: async () => (await securexEnv()).decimals,
  enabled: () => lenderWallet() !== null,
  settings: { get: () => repo.getLendingSettings(), set: (k, v, op) => repo.setLendingSetting(k, v, op) },
  repayFromAccount: (i) => repayFromAccount(i),
  markOverdue: () => markOverdueLoans({
    markOverdue: (n) => loanStore.markOverdue(n), audit: loanAudit(repo), now: () => new Date(),
    log: (m, x) => app.log.warn({ detail: x }, m),
  }),
  lender: {
    address: () => lenderWallet()?.address ?? null,
    balance: async () => { const lw = lenderWallet(); return lw ? hotBalance(lw) : 0n; },
    devnetFund: async (amount) => (await securex()!.sx.devnetIssue(lenderWallet()!.address, amount, ethers.id(`lender-devnet:${randomUUID()}`))).txHash,
  },
  isDevnet: async () => (await securexEnv()).chainId === DEVNET_CHAIN_ID,
  networks: () => availableRails(),
  screenBeforeMoney: (reply, userId) => screenUserBeforeMoney(reply, userId),
  openRepayDeposit: openLoanRepayDeposit,
  devnetPayRepayDeposit: devnetPayLoanDeposit,
  loanDeposits: async (loanId) => depositsOf(await repo.loanDeposits(loanId), (await securexEnv()).decimals),
});

// ===========================================================================
// CONTROLLERS — the retired in-house inspection missions: existing ones stay readable
// ===========================================================================

const UPLOAD_ROOT = join(process.cwd(), 'uploads');

// The in-house inspector flow is retired: inspections are ordered through
// Outspection (inspections/routes.ts). Existing missions stay readable below;
// nothing assigns, accepts, reports or pays one any more, and the buyer's
// charge for a mission went with it: an inspection fee is now charged when
// the buyer accepts an offer.
for (const [method, url] of [
  ['POST', '/v1/deals/:id/milestones/:seq/mission/assign'],
  ['GET', '/v1/deals/:id/controllers/ranking'],
  ['POST', '/v1/missions/:mid/decline'],
  ['POST', '/v1/missions/:mid/accept'],
  ['POST', '/v1/missions/:mid/photos'],
  ['POST', '/v1/missions/:mid/submit'],
  ['POST', '/v1/deals/:id/securex/charges/:seq'],
] as const) {
  app.route({
    method, url, preHandler: requireAuth,
    handler: async (_req, reply) => reply.code(410).send({
      error: 'inspections are ordered through Outspection now: the in-house inspector flow is closed',
      code: 'INSPECTOR_FLOW_RETIRED',
    }),
  });
}

// Controller: my profile (rating, trust, ports, fee).
app.get('/v1/controllers/me', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER' || u.party !== 'INSPECTOR') {
    return reply.code(403).send({ error: 'controller access required' });
  }
  const p = await ctrl.getProfile(u.userId);
  if (!p) return reply.code(404).send({ error: 'no controller profile' });
  return reply.send(p);
});

// Controller: my missions (enriched with deal + milestone context).
app.get('/v1/missions/mine', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER' || u.party !== 'INSPECTOR') {
    return reply.code(403).send({ error: 'controller access required' });
  }
  const missions = await ctrl.missionsForController(u.userId);
  const out = [];
  for (const m of missions) {
    const deal = await repo.get(m.dealId);
    const ms = (await repo.listMilestones(m.dealId)).find((x) => x.id === m.milestoneId);
    out.push({
      ...m,
      deal: deal ? {
        reference: deal.reference, state: deal.state, privacy: deal.privacy,
        assetDescription: deal.assetDescription, productType: deal.productType,
        destinationPort: deal.destinationPort, lcMode: deal.lcMode,
        totalAmount: deal.totalAmount, payoutCurrency: deal.payoutCurrency,
      } : null,
      milestone: ms ? { seq: ms.seq, title: ms.title, pct: ms.pct, state: ms.state } : null,
    });
  }
  return out;
});

// Parties/operators: missions of a deal (enriched with controller + milestone).
app.get('/v1/deals/:id/missions', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  const missions = await ctrl.missionsForDeal(id);
  const contacts = await repo.listContacts();
  const milestones = await repo.listMilestones(id);
  return missions.map((m) => {
    const ms = milestones.find((x) => x.id === m.milestoneId);
    return {
      ...m,
      controllerName: contacts.find((c) => c.userId === m.controllerId)?.name ?? m.controllerId.slice(0, 8),
      milestone: ms ? { seq: ms.seq, title: ms.title, pct: ms.pct, state: ms.state } : null,
    };
  });
});

app.get('/v1/missions/:mid/photos/:photoId', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { mid, photoId } = req.params as any;
  const m = await ctrl.getMission(mid);
  if (!m) return reply.code(404).send({ error: 'mission not found' });
  // Same gap as the deal/mission listing routes: `requireAuth` alone only
  // proves the caller is logged in, not that this inspection photo is theirs
  // to see. Allow the assigned controller directly (cheap, no deal fetch) and
  // fall back to deal-party authorisation for buyer/seller/operator.
  if (m.controllerId !== u.userId && !(await loadDealForCaller(req, reply, m.dealId))) return;
  const meta = ((m.photos as any[]) ?? []).find((p) => p.id === photoId);
  const path = join(UPLOAD_ROOT, mid, photoId);
  if (!meta || !existsSync(path)) return reply.code(404).send({ error: 'photo not found' });
  reply.header('Content-Type', 'application/octet-stream');
  reply.header('Content-Disposition', contentDisposition('inline', String(meta.filename ?? 'download')));
  return reply.send(readFileSync(path));
});

// ===========================================================================
// SIGNING KEYS (PKI registration)
// ===========================================================================

app.post('/v1/signing-keys', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { publicKeyJwk, dealId, label, pqProof } = (req.body as any) ?? {};
  // secp256k1, not Ed25519. The curve is not a preference: DealEscrow.sol
  // recovers a signer with `ECDSA.recover`, and an Ed25519 key can never be
  // recovered to an Ethereum address -- so a deal approved with one would be
  // approved in this application and unreleasable on chain. assertRegisteredKey
  // also refuses a record whose address is not the address of its own public
  // key, which is the only way the two stored halves can disagree.
  let key;
  try {
    key = assertRegisteredKey(publicKeyJwk);
  } catch (e) {
    return reply.code(400).send({ error: (e as Error).message });
  }
  // A post-quantum key is proven to be held, and is bound to one deal and to this address.
  if (key.crv === 'secp256k1' && key.pq) {
    if (dealId == null) {
      return reply.code(400).send({ error: 'a post-quantum key is registered for one deal', code: 'PQ_PROOF_INVALID' });
    }
    if (!verifyPqProof(key.pq.publicKey, dealId, key.address, pqProof)) {
      return reply.code(400).send({ error: 'the post-quantum key was not proven: reload the app and try again', code: 'PQ_PROOF_INVALID' });
    }
  }
  const subjectId = u.userId;
  const subjectKind = u.kind ?? 'CUSTOMER';
  if (dealId != null) {
    // Only the deal's buyer or seller, and an address that is no other deal
    // key: a deal address shared by two keys could be paid out twice.
    const deal = typeof dealId === 'string' && UUID_RE.test(dealId) ? await repo.get(dealId) : null;
    // A locked key (dealKeyLocked) stays: the same one may be registered
    // again, never a different one. Asked only when it would be replaced.
    const current = deal ? await dealKeyAddress(subjectId, dealId) : null;
    const replacing = !!current && current.toLowerCase() !== key.address.toLowerCase();
    const holdsMoney = async (address: string) => {
      if (await repo.addressHasCreditedDeposit(address)) return true;
      // In the deal's token: a fiat deal's permit is on its currency's mirror.
      const hw = hotWallet();
      if (!hw) return false;
      const token = await dealToken(repo, deal!);
      return canCollect(token ? hotWalletFor(hw, token) : hw, address);
    };
    // A fiat deal's arrivals are issued to the buyer's address fixed when
    // its expected wire was opened: the buyer's key stays that address.
    const wireExpected = async () => deal!.buyerId === subjectId && deal!.rail === 'FIAT'
      && !!(await repo.expectedWireForDeal(dealId));
    const refusal = dealKeyRegistrationRefusal({
      caller: u, deal,
      addressTaken: deal ? await repo.dealKeyAddressTaken(key.address, dealId, subjectId) : false,
      replacesLockedKey: replacing && dealKeyLocked(deal!, await holdsMoney(current!), await wireExpected()),
    });
    if (refusal) return reply.code(refusal.status).send({ error: refusal.error });
    // After the party check: a purchase deal's existence is its parties' to learn. It has no escrow and holds no money,
    // so it has no deal address (b2b/lifecycle.ts).
    const managed = dealAddressRefusal(deal, null, 'KEY');
    if (managed) return sendRefusal(reply, managed);
    if (chainOf(deal!) === 'securex') {
      const currentJwk = (await repo.dealSigningKey(subjectId, dealId))?.publicKeyJwk as any;
      const pqRefusal = dealPqRegistrationRefusal({
        hybrid: (await dealPqLive(repo)(deal!)) !== null,
        key: key as any, current: currentJwk ?? null,
        locked: dealKeyLocked(deal!, current ? await holdsMoney(current) : false, await wireExpected()),
      });
      if (pqRefusal) return reply.code(pqRefusal.status).send({ error: pqRefusal.error, code: pqRefusal.code });
    }
  }
  const row = await repo.registerSigningKey({
    // The validated, checksummed record -- never the caller's object. Storing
    // what arrived would persist any extra field it carried, and the address
    // in its original casing, which then fails an === against the chain.
    subjectId, subjectKind, dealId: dealId ?? null, publicKeyJwk: key, label,
  });
  if (dealId) await repo.recordAudit(dealId, subjectId, 'SIGNING_KEY_REGISTERED', { keyId: row.id });
  return reply.code(201).send({ id: row.id, dealId: row.dealId, registeredAt: row.createdAt });
});

// ===========================================================================
// SECUREX RELAY
//
// The platform puts counterparties' signatures on chain. It cannot produce
// them: DealEscrow recovers each signer with ECDSA.recover, so activate and
// release are gated by the counterparties' own keys whatever this service
// does. What the relay provides is that a counterparty needs no wallet, no
// gas and no prompt.
//
// Funding is absent from these routes on purpose. `fund` pulls with
// `transferFrom(msg.sender, ...)`, so it must come from the account holding
// the tokens -- the platform cannot relay it without first holding the
// buyer's funds, which is the thing the escrow exists to prevent.
// ===========================================================================

/**
 * What the caller should sign for one step of a SecureX deal, built from the
 * deal as stored. The browser signs exactly this and sends the signature
 * with its approval, where it is rebuilt and checked.
 */
// ===========================================================================
// RAILS -- real money onto a SecureX deal, and back off it
// ===========================================================================

/** BUYER or SELLER for a customer on this deal, else null. */
function partyOf(u: any, deal: any): 'BUYER' | 'SELLER' | null {
  if (u.role !== 'CUSTOMER') return null;
  return u.userId === deal.buyerId ? 'BUYER' : u.userId === deal.sellerId ? 'SELLER' : null;
}

function bigintsAsStrings(v: unknown) {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

const DEVNET_CHAIN_ID = 90210n;

/** Which USD rail a request names (accounts, loans, secure withdrawals): a deal's deposit picks among its own currency's (rails/deal-rail.ts). */
function railNetwork(asked: unknown): Network | null {
  return pickRail(asked, availableRails());
}

/**
 * What the app shows about one rail: its name, kind, chain, token decimals,
 * explorer and testnet flag (rails/rail-of.ts), and its contracts.
 */
async function describeRail(network: Network) {
  const devnet = (await securexEnv()).chainId === DEVNET_CHAIN_ID;
  return railFor(network).view(devnet);
}

/**
 * What the buyer's deal address holds against what funding the deal takes,
 * and what the buyer still brings: `shortfall`, less an accepted loan's
 * principal not paid in yet. Once paid in it is part of `balance`, and
 * `undisbursed` is 0n, so it is never counted twice (loans/funding-gate.ts).
 */
async function fundingPosition(deal: any) {
  const { env, sx } = await dealChain(deal);
  const { toFund } = amountsOf(deal, env.decimals);
  const buyer = deal.buyerId ? await dealKeyAddress(deal.buyerId, deal.id) : null;
  const balance = buyer ? await sx.tokenBalance(buyer) : 0n;
  // An accepted SettlX loan pays in its principal at funding (loans/disburse.ts): the buyer brings the rest.
  return { env, buyer, toFund, balance, ...fundingPositionOf(toFund, balance, await loanStore.undisbursedPrincipal(deal.id)) };
}

/** The deposits of a deal in BTC with what was seen on each, newest first; null for any other deal. */
async function btcDepositsOf(deal: any) {
  return isBtcDeal(deal) && deal.chain ? bitcoinDepositFacts(deal.chain, await repo.dealDeposits(deal.id)) : null;
}

async function depositsView(deal: any, decimals: number) {
  return depositsOf(await repo.dealDeposits(deal.id), decimals);
}

async function depositsOf(rows: Awaited<ReturnType<DealRepository['dealDeposits']>>, decimals: number) {
  const credits = await repo.depositCredits(rows.map((r) => r.id));
  return Promise.all(rows.map(async (r) => {
    const evm = r.network ? evmRail(r.network) : null;
    const units = evm ? await tokenUnitsOf(evm).catch(() => null) : null;
    const mine = credits.filter((c) => c.intentId === r.id);
    const received = mine.reduce((s, c) => s + BigInt(c.gross), 0n);
    const credited = mine.reduce((s, c) => s + BigInt(c.net), 0n);
    // Every figure through formatUnits, so the same amount always reads the same.
    const fmt = (v: unknown) => ethers.formatUnits(displayToBase(String(v), decimals), decimals);
    // Bitcoin: the deposit's own address, and the BIP-21 request for what it asked (mirror units x 100 satoshis).
    // Read in mBTC decimals (rails/bitcoin/fees.ts bitcoinPaymentRequest), never the USD mirror's.
    const btc = r.network && knownRail(r.network)?.kind === 'bitcoin'
      ? bitcoinPaymentRequest(r.network, r.accountRef, String(r.declaredAmount))
      : null;
    return {
      id: r.id, network: r.network, createdAt: r.createdAt,
      ...(btc ?? {}),
      // Stellar: the account to pay. An EVM chain: the reference to deposit with, into `escrow`.
      address: r.accountRef,
      ...(evm
        ? {
          escrow: await evm.escrow.getAddress(), token: await evm.token.getAddress(), chainId: Number(evm.chainId),
          // How deep a payment must be before it is forwarded or credited: the texts say it.
          confirmations: evm.confirmations,
          // An address of its own, for a plain transfer from an exchange or any wallet.
          receiveAddress: depositWallet(evm, r.id)?.address ?? null,
          // What a wallet sends, in the token's own base units: amountUnits is in mirror units. Left out while the token's decimals are unread.
          ...(units ? { tokenUnits: units.toToken(displayToBase(String(r.declaredAmount), decimals)).toString(), tokenDecimals: units.decimals } : {}),
        }
        : {}),
      amount: fmt(r.declaredAmount), fee: fmt(r.quotedFee), net: fmt(r.quotedNet),
      amountUnits: displayToBase(String(r.declaredAmount), decimals).toString(),
      received: ethers.formatUnits(received, decimals), credited: ethers.formatUnits(credited, decimals),
      status: received === 0n ? 'AWAITING' : credited >= displayToBase(String(r.quotedNet), decimals) ? 'CREDITED' : 'PARTLY_CREDITED',
      payments: mine.map((c) => ({ gross: ethers.formatUnits(BigInt(c.gross), decimals), net: ethers.formatUnits(BigInt(c.net), decimals), mintTx: c.mintTx, swept: !!c.sweepTx })),
    };
  }));
}

/**
 * Where the deal's funding stands, the rails it can be funded through, and
 * the deposits opened for it. Readable by anyone who can see the deal: an
 * accepted loan's principal counts as coming only for a viewer who sees the
 * loan (its buyer, SettlX); the seller and anyone else read the figures as if
 * there were none (loans/funding-gate.ts depositsFigures).
 */
app.get('/v1/deals/:id/securex/deposits', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  const pos = await fundingPosition(deal);
  const deposits = await depositsView(deal, pos.env.decimals);
  const btc = await btcDepositsOf(deal);
  // Still on its way through open deposits: what another rail need not bring.
  const onItsWay = btc ? bitcoinOnItsWay(btc, new Date()) : deposits.filter((d) => d.status !== 'CREDITED').reduce((s, d) => {
    const left = displayToBase(d.net, pos.env.decimals) - displayToBase(d.credited, pos.env.decimals);
    return s + (left > 0n ? left : 0n);
  }, 0n);
  const fig = depositsFigures(
    { toFund: pos.toFund, balance: pos.balance, undisbursed: pos.undisbursed, onItsWay }, seesLoan((req as any).user, deal),
  );
  const f = (v: bigint) => ethers.formatUnits(v, pos.env.decimals);
  return reply.send({
    // A public deal is funded on its own chain only, and a deal on the rails of its currency.
    rails: await Promise.all(depositNetworksFor(deal, dealRails(deal)).map(describeRail)),
    eraseEnabled: eraseEnabled(),
    buyerAddress: pos.buyer,
    // Still missing once every open deposit has fully arrived: what another rail may bring.
    missing: f(fig.missing),
    needed: f(fig.needed),
    balance: f(fig.balance),
    shortfall: f(fig.shortfall),
    depositFeeBps: Number(DEPOSIT_FEE_BPS),
    deposits,
    // A deal in BTC: what its buyer is to do now, all its deposits together (rails/bitcoin/funding-view.ts). For its parties and operators.
    ...(btc && isDealParty((req as any).user, deal) ? { bitcoin: fundingSeenBy(partyOf((req as any).user, deal), bitcoinFunding({ deposits: btc, shortfall: fig.shortfall, now: new Date() })) } : {}),
  });
});

/**
 * The buyer opens a deposit for what the deal still needs, on one rail.
 *
 * Stellar: an account of its own, created and given its trustline at the
 * platform's expense; whatever arrives there in the rail's asset counts.
 * Sepolia: a random reference the buyer's wallet passes to the deposit
 * contract; whatever is deposited with it counts.
 * Bitcoin (a BTC deal, and no other): an address of its own; what arrives is
 * minted in mBTC, and the amount asked is the rail's own quote.
 * Either way it is minted, less 0.2%, to the buyer's deal address, and the
 * amount asked is the smallest that covers the shortfall after that fee.
 */
app.post('/v1/deals/:id/securex/deposits', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer funds the deal' });
  // A purchase holds no money: its sale's escrow pays the supplier (b2b/lifecycle.ts).
  const managed = dealAddressRefusal(deal, 'BUYER', 'DEPOSIT');
  if (managed) return sendRefusal(reply, managed);
  if (deal.state === 'CANCELLED') return reply.code(409).send({ error: 'this deal is cancelled: nothing more can be paid into it' });
  // A fiat deal is funded by wire only, never by a crypto deposit.
  if (deal.rail === 'FIAT') return reply.code(409).send({ error: 'this deal is paid by bank wire: its page shows the wire', code: 'DEPOSIT_WRONG_CHAIN' });
  if (refusePublicFunding(reply, deal)) return;
  // Nor is a deal over on the escrow, or whose buyer's address was closed: what a deposit mints there, nothing collects.
  const closed = depositClosedRefusal(
    deal.escrowContractId ? (await securex()!.sx.readDeal(deal.escrowContractId)).state : null,
    (await repo.dealSigningKey(u.userId, id))?.closedAt ?? null,
  );
  if (closed) return reply.code(closed.status).send({ error: closed.error, code: closed.code });
  // A public deal is funded on its own chain: that is the default, and any other is refused.
  const rail = dealDepositRail(deal, (req.body as any)?.network);
  if ('code' in rail && rail.code === 'DEPOSIT_WRONG_CHAIN') return reply.code(409).send(rail);
  if (!(await screenBeforeFunding(reply, deal))) return;
  if ('code' in rail) return reply.code(409).send(rail);
  const { network } = rail;
  const pos = await fundingPosition(deal);
  if (!pos.buyer) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  if (pos.shortfall === 0n) return reply.code(409).send({ error: 'your deal address already holds what the deal needs' });

  // A deal can be fed from several rails. What is already on its way through
  // an open deposit is not asked for twice; the buyer may also choose how
  // much to bring this way, up to what is still missing.
  // On Bitcoin a deposit nobody paid in time counts for nothing any more: its address no longer credits, so another may be opened.
  const btc = await btcDepositsOf(deal);
  const open = btc ? [] : (await depositsView(deal, pos.env.decimals)).filter((d) => d.status !== 'CREDITED');
  const onItsWay = btc ? bitcoinOnItsWay(btc, new Date()) : open.reduce((s, d) => {
    const left = displayToBase(d.net, pos.env.decimals) - displayToBase(d.credited, pos.env.decimals);
    return s + (left > 0n ? left : 0n);
  }, 0n);
  const missing = pos.shortfall > onItsWay ? pos.shortfall - onItsWay : 0n;
  const asked = (req.body as any)?.amount;
  let want = missing;
  if (asked !== undefined && asked !== null && asked !== '') {
    try { want = displayToBase(String(asked), pos.env.decimals); } catch { return reply.code(400).send({ error: 'the amount must be a number' }); }
    if (want <= 0n) return reply.code(400).send({ error: 'the amount must be more than zero' });
    // Up to the whole shortfall, not just what is missing: a buyer who will
    // not send the rest of an open deposit can bring it another way.
    if (want > pos.shortfall) {
      return reply.code(400).send({ error: `the deal needs only ${ethers.formatUnits(pos.shortfall, pos.env.decimals)} more` });
    }
  }
  if (want === 0n) return reply.code(409).send({ error: 'the deposits already open cover what the deal needs; pay those' });
  // A part of a BTC deal's funding must itself be payable back: were the deal cancelled then, it is what the buyer is owed.
  if (isBtcDeal(deal) && deal.buyerRefundWallet) {
    const minimum = bitcoinMinimumsOn(network);
    const part = { balance: pos.balance, onItsWay, want, toFund: pos.toFund };
    if (await refuseTooSmall(reply, partDepositTooSmall(part, () => minimum(deal.buyerRefundWallet)))) return;
  }

  // The escrow's fee in the token's units and the rounding down to mirror units are counted (fees.ts), or the
  // rail's own quote where it gives one (Bitcoin: rails/rail.ts depositQuote).
  const units = await railUnitsOf(network);
  const depositId = randomUUID();
  const adapter = railFor(network);
  let opened: OpenedDeposit;
  try {
    opened = await adapter.openDeposit(depositId, { net: want });
  } catch (e: any) {
    req.log.error({ err: e?.message }, `could not open a ${adapter.label()} deposit account`);
    return reply.code(502).send({ error: `the ${adapter.label()} network did not accept the new deposit account; try again`, code: 'RAIL_UNAVAILABLE' });
  }
  const { account, origin } = opened;
  const q = depositQuote(opened, { net: want }, units);
  const deposit = {
    id: depositId, userId: u.userId, dealId: id as string, recipient: pos.buyer, network, account, origin,
    gross: ethers.formatUnits(q.gross, pos.env.decimals),
    fee: ethers.formatUnits(q.fee, pos.env.decimals),
    net: ethers.formatUnits(q.net, pos.env.decimals),
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  };
  if (!isBtcDeal(deal)) await repo.createDealDeposit(deposit);
  // The deal can end, and its buyer's address close, while the deposit was being prepared: the database decides which came first.
  else if (!(await repo.createBtcDealDeposit(deposit))) {
    const gone = depositClosedRefusal(null, new Date())!;
    return reply.code(gone.status).send({ error: gone.error, code: gone.code });
  }
  await repo.recordAudit(id, u.sub, 'DEPOSIT_OPENED', { network, account, amount: ethers.formatUnits(q.gross, pos.env.decimals) });
  return reply.code(201).send((await depositsView(deal, pos.env.decimals)).find((d) => d.id === depositId));
});

/**
 * DEVNET: make the deposit for the buyer -- a real payment on the test
 * network (Stellar testnet, or Sepolia), from SettlX's own test USDC, for a
 * buyer with no wallet to hand.
 */
app.post('/v1/deals/:id/securex/deposits/:depositId/devnet-pay', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, depositId } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer funds the deal' });
  if (deal.rail === 'FIAT') return reply.code(409).send({ error: 'this deal is paid by bank wire: its page shows the wire', code: 'DEPOSIT_WRONG_CHAIN' });
  if (refusePublicFunding(reply, deal)) return;
  const dep = (await repo.dealDeposits(id)).find((d) => d.id === depositId);
  if (!dep) return reply.code(404).send({ error: 'no such deposit on this deal' });
  if (depositChainRefused(deal, dep.network ?? '')) {
    return reply.code(409).send({ error: `this deal is funded on ${deal.chain} only`, code: 'DEPOSIT_WRONG_CHAIN' });
  }
  const env = await securexEnv();
  const rail = await describeRail(dep.network as Network).catch(() => null);
  if (!rail?.devnet) return reply.code(409).send({ error: 'test payments are made on the devnet only', code: 'RAIL_UNAVAILABLE' });
  const amount = displayToBase(String(dep.declaredAmount), env.decimals);
  const txHash = await railFor(dep.network as Network).devnetDeposit(dep.accountRef, amount);
  return reply.send({ txHash });
});

// ---------------------------------------------------------------------------
// Public fiat deals (platform modes part C): the buyer wires the deal's bank,
// the bank's own operators confirm each arrival, and each confirmed arrival
// issues its amount less 0.2% in the currency's mirror token to the buyer's
// deal address, under the bank's origin (fiat/runtime.ts).
// ---------------------------------------------------------------------------

/** A fiat deal from before banks held currencies has no bank: refused, never assumed. */
function noBankRefused(reply: any, deal: any): boolean {
  if (deal.bankId) return false;
  reply.code(409).send({ error: 'this fiat deal was created before partner banks held currencies: it cannot be funded by wire' });
  return true;
}

function isPublicFiat(deal: any): boolean {
  return deal.privacy === 'PUBLIC' && deal.rail === 'FIAT';
}

/**
 * What the deal page shows about the deal's wire: where to send it, what
 * arrived, what is missing, the wire orders out. `viewer` is the party asking
 * (it sees only its own account waiting), or null for an operator (both).
 */
async function dealWire(deal: any, viewer: 'SELLER' | 'BUYER' | null) {
  const bank = (await repo.getBankPartner(deal.bankId))!;
  const pos = await fundingPosition(deal);
  const { decimals } = pos.env;
  // While the buyer's address is still building the funding up, what it holds
  // is what arrived; once the escrow has taken it, the deal had all it needed.
  const sx = securexClient(await dealToken(repo, deal));
  const onChain = deal.escrowContractId ? (await sx.readDeal(deal.escrowContractId)).state : null;
  const funding = stillFunding(onChain, deal.state);
  const received = funding || deal.state === 'CANCELLED' ? pos.balance : pos.toFund;
  const missing = funding ? pos.shortfall : 0n;
  const wire = await repo.expectedWireForDeal(deal.id);
  const arrivals = await repo.arrivalsForDeal(deal.id);
  const orders = await repo.wireOrdersForDeal(deal.id);
  // Money on a party's deal address that waits for their stamped account
  // (fiat/payouts.ts): the buyer's only once it is past funding.
  const waitingForBankAccount: Array<{ party: 'SELLER' | 'BUYER'; problem: AccountProblem }> = [];
  for (const party of ['SELLER', 'BUYER'] as const) {
    if (viewer && viewer !== party) continue;
    const userId: string | null = party === 'SELLER' ? deal.sellerId : deal.buyerId;
    if (!userId || (party === 'BUYER' && funding)) continue;
    const address = party === 'BUYER' ? pos.buyer : await dealKeyAddress(userId, deal.id);
    if (!address || (party === 'BUYER' ? pos.balance : await sx.tokenBalance(address)) === 0n) continue;
    const accountId: string | null = party === 'SELLER' ? deal.sellerBankAccountId : deal.buyerBankAccountId;
    const problem = accountId ? accountProblem(await repo.getBankAccount(accountId), userId, deal.currency) : 'MISSING';
    if (problem) waitingForBankAccount.push({ party, problem });
  }
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    currency: deal.currency,
    transferFeeBps: Number(DEPOSIT_FEE_BPS),
    bank: { name: bank.name, accountHolder: bank.accountHolder, accountNumber: bank.accountNumber, bic: bank.bic, bankName: bank.bankName },
    expected: wire
      ? { id: wire.id, reference: wire.reference, amount: String(wire.expectedAmount), buyerSentAt: iso(wire.buyerSentAt), createdAt: iso(wire.createdAt)! }
      : null,
    needed: ethers.formatUnits(pos.toFund, decimals),
    received: ethers.formatUnits(received, decimals),
    missing: ethers.formatUnits(missing, decimals),
    missingWire: fiatWireAmount(missing, decimals),
    arrivals: arrivals.map((a) => ({
      id: a.id, amount: String(a.amount), issued: a.issued ? ethers.formatUnits(BigInt(a.issued), decimals) : null,
      valueDate: String(a.valueDate), bankRef: a.bankRef, issuedAt: iso(a.issuedAt), createdAt: iso(a.createdAt)!,
    })),
    orders: (hidesSellerMoney(viewer, deal.b2bRole) ? orders.filter((o) => o.party === 'BUYER') : orders).map((o) => ({
      id: o.id, party: o.party, purpose: o.purpose, reason: o.reason, milestoneSeq: o.milestoneSeq,
      gross: ethers.formatUnits(BigInt(o.gross), decimals), fee: ethers.formatUnits(BigInt(o.fee), decimals),
      net: baseToMoney(BigInt(o.net), decimals),
      status: o.status, heldReason: o.heldReason, bankRef: o.bankRef, sentDate: o.sentDate ? String(o.sentDate) : null,
      // Under a cent once 0.2% is taken: never wired, kept as fee (fiat/payouts.ts).
      keptAsFee: o.sentBy === SYSTEM_SENT,
      createdAt: iso(o.createdAt)!,
    })),
    waitingForBankAccount,
  };
}

/** The deal's wire: its parties and operators. */
app.get('/v1/deals/:id/wire', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return;
  if (!isPublicFiat(deal) || (u.role !== 'OPERATOR' && !partyOf(u, deal))) return reply.code(404).send({ error: 'not_found' });
  if (noBankRefused(reply, deal)) return;
  if (chainOf(deal) !== 'securex') return reply.code(409).send({ error: 'this deal does not settle on SecureX' });
  return reply.send(await dealWire(deal, partyOf(u, deal) ?? null));
});

/**
 * The buyer opens the deal's expected wire: the amount to send (the smallest
 * that covers the funding once 0.2% is taken), and a reference to write on
 * it. Opened once; asking again answers the same wire. The refund permit is
 * asked here, not only at approval: money can arrive before approval, and a
 * deal cancelled by SettlX must be able to give it back without the buyer.
 */
app.post('/v1/deals/:id/wire', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer funds the deal' });
  if (!isPublicFiat(deal) || chainOf(deal) !== 'securex') {
    return reply.code(409).send({ error: 'only a public fiat deal on SecureX is funded by wire' });
  }
  if (deal.state !== 'ACCEPTED') return reply.code(409).send({ error: 'deal not in ACCEPTED state' });
  if (noBankRefused(reply, deal)) return;
  if (!(await screenBeforeFunding(reply, deal))) return;
  if (!(await dealKeyAddress(u.userId, deal.id))) {
    return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  }
  if (!(await gatePartyPermit(reply, deal, u.userId, 'BUYER', (req.body as any)?.refundPermit))) return;
  const bank = await repo.getBankPartner(deal.bankId);
  if (!bank?.active) return reply.code(409).send({ error: 'the deal\'s bank is not taking wires right now' });
  const pos = await fundingPosition(deal);
  const before = await repo.expectedWireForDeal(deal.id);
  const wire = before ?? await repo.openExpectedWire({
    dealId: deal.id, bankId: bank.id, currency: deal.currency,
    expectedAmount: fiatWireAmount(pos.toFund, pos.env.decimals), recipient: pos.buyer!,
  });
  if (!before) await repo.recordAudit(deal.id, u.sub, 'FIAT_WIRE_EXPECTED', { reference: wire.reference, amount: String(wire.expectedAmount) });
  return reply.send(await dealWire(deal, 'BUYER'));
});

/** The buyer says the wire is on its way: shown to the bank, which still confirms what lands. */
app.post('/v1/deals/:id/wire/sent', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer funds the deal' });
  if (!isPublicFiat(deal)) return reply.code(409).send({ error: 'only a public fiat deal is funded by wire' });
  const wire = await repo.expectedWireForDeal(deal.id);
  if (!wire) return reply.code(409).send({ error: 'open the deal\'s wire first: it gives the amount and the reference to send' });
  await repo.markWireSentByBuyer(deal.id, new Date());
  await repo.recordAudit(deal.id, u.sub, 'FIAT_WIRE_SENT_BY_BUYER', { reference: wire.reference });
  return reply.send(await dealWire(deal, 'BUYER'));
});

/** The bank this operator acts for: its own, if active; null for SettlX (read-only) and anyone else. */
async function deskBankOf(u: any) {
  if (u?.role !== 'OPERATOR' || !u.institution || u.institution === 'SETTLX') return null;
  const bank = await repo.bankPartnerByCode(String(u.institution));
  return bank && mayActForBank(u, bank) ? bank : null;
}

function refuse(reply: any, r: { status: number; code: string; error: string }) {
  return reply.code(r.status).send({ error: r.error, code: r.code });
}

/** A mirror token's decimals, read once per token. */
const fiatTokenDecimals = new Map<string, number>();
async function tokenDecimalsOf(token: string): Promise<number> {
  if (!fiatTokenDecimals.has(token)) fiatTokenDecimals.set(token, await securexClient(token).tokenDecimals());
  return fiatTokenDecimals.get(token)!;
}
async function fiatDecimals(currency: string): Promise<number> {
  const token = (await repo.fiatCurrency(currency))?.token;
  if (!token) throw new CurrencyTokenMissingError(currency);
  return tokenDecimalsOf(token);
}

/**
 * The backing check (fiat/backing.ts) for one bank, or every bank (null, for
 * SettlX): per bank and currency, the tokens in circulation under the bank's
 * origin on the Issuer, what its custody account should hold, the balance it
 * last reported, and its difference. A currency without a mirror token has
 * none in circulation, and is counted in cents. A row whose Issuer read
 * fails is marked unavailable (its last report still shown), and the rest of
 * the desk still loads.
 */
async function backingRows(bankId: string | null): Promise<BackingRow[]> {
  const banks = new Map((await repo.listBankPartners()).map((b) => [b.id, b]));
  const rows: BackingRow[] = [];
  for (const p of await repo.backingPairs()) {
    const bank = banks.get(p.bankId);
    if (!bank || (bankId && p.bankId !== bankId)) continue;
    const report = await repo.latestCustodyReport(p.bankId, p.currency);
    let decimals = 2;
    let tokensInCirculation: bigint | null = 0n;
    if (p.token) {
      try {
        decimals = await tokenDecimalsOf(p.token);
        tokensInCirculation = await securexClient(p.token).backing(bankOrigin(bank.code));
      } catch (e) {
        app.log.warn({ bank: bank.code, currency: p.currency, error: String(e) }, 'backing check: the Issuer could not be read');
        tokensInCirculation = null;
      }
    }
    const { arrivals, orders } = tokensInCirculation === null
      ? { arrivals: [], orders: [] }
      : await repo.custodyInputs(p.bankId, p.currency, decimals);
    rows.push(backingRow({
      bankId: p.bankId, bankCode: bank.code, currency: p.currency, token: p.token, decimals,
      tokensInCirculation, arrivals, orders, report,
    }));
  }
  return rows.sort((a, b) => a.bankCode.localeCompare(b.bankCode) || a.currency.localeCompare(b.currency));
}

/**
 * A wire order as the bank desk shows it. The destination is shown only while
 * its account can be paid: details SettlX has not verified as they now are
 * are never given to the bank to send to (the order is held: sentRefusal,
 * fiatTick).
 */
async function deskOrderView(o: WireOrder, ctx?: { bankCode?: string; dealReference?: string }) {
  const stamped = await repo.getBankAccount(o.bankAccountId);
  const account = accountProblem(stamped, o.userId, o.currency) ? null : stamped;
  const bankCode = ctx?.bankCode ?? (await repo.getBankPartner(o.bankId))?.code ?? '';
  const dealReference = ctx?.dealReference ?? ((await repo.get(o.dealId).catch(() => null)) as any)?.reference ?? '';
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    id: o.id, dealId: o.dealId, dealReference, bankCode,
    currency: o.currency, party: o.party, purpose: o.purpose, reason: o.reason, milestoneSeq: o.milestoneSeq,
    // Null when the token's decimals cannot be read now (SecureX unreachable): the desk still loads.
    net: await fiatDecimals(o.currency).then((d) => baseToMoney(BigInt(o.net), d), () => null),
    status: o.status, heldReason: o.heldReason, bankRef: o.bankRef, sentDate: o.sentDate ? String(o.sentDate) : null,
    // What the bank writes on the wire, so the party sees which order it pays.
    wireReference: `SXO-${o.id.slice(0, 8).toUpperCase()}`,
    destination: {
      holderName: account?.holderName ?? '', accountNumber: account?.accountNumber ?? '',
      bic: account?.bic ?? null, bankName: account?.bankName ?? null,
    },
    createdAt: iso(o.createdAt)!,
  };
}

/** Why a wire order's stamped account cannot be paid now, or null. */
async function wireOrderProblem(o: { bankAccountId: string; userId: string; currency: string }): Promise<AccountProblem | null> {
  return accountProblem(await repo.getBankAccount(o.bankAccountId), o.userId, o.currency);
}

/**
 * Hold a queued order whose account cannot be paid now, before any refusal is
 * said: no wire goes to an account SettlX has not verified as it now is. The
 * pass queues it again once it has (fiat/runtime.ts).
 */
async function holdForAccount(o: { id: string; dealId: string; party: string }, problem: AccountProblem): Promise<void> {
  if (await repo.setWireOrderState(o.id, 'HELD', 'ACCOUNT')) {
    await repo.recordPartyMoneyAudit(o.dealId, o.party, 'system', 'FIAT_WIRE_ORDER_HELD', { orderId: o.id, party: o.party, problem });
  }
}

/**
 * The bank desk: the wires expected and the arrivals recorded. A bank's
 * operators see their bank's only, and act on them; SettlX sees every bank's
 * and acts on none.
 */
app.get('/v1/bank/desk', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const banks = await repo.listBankPartners();
  const actsFor = await deskBankOf(u);
  const settlx = u.institution === 'SETTLX';
  // A bank's own rows, active or not; nothing for an institution that is no bank.
  const own = settlx ? null : banks.find((b) => b.code === u.institution) ?? null;
  if (!settlx && !own) return reply.send({ actsFor: null, expected: [], arrivals: [], orders: [], backing: [] });
  const scope = own?.id ?? null;
  const codeOf = new Map(banks.map((b) => [b.id, b.code]));
  const [wires, arrivals, orders] = await Promise.all([repo.listExpectedWires(scope), repo.listArrivals(scope), repo.listWireOrders(scope)]);
  const dealIds = [...new Set([
    ...wires.map((w) => w.dealId), ...arrivals.map((a) => a.dealId).filter((d): d is string => !!d), ...orders.map((o) => o.dealId),
  ])];
  const deals = new Map((await Promise.all(dealIds.map((d) => repo.get(d).catch(() => null)))).filter(Boolean).map((d: any) => [d.id, d]));
  const names = await repo.partyNames([...deals.values()].map((d: any) => d.buyerId));
  const receivedCents = new Map<string, bigint>();
  for (const a of arrivals) {
    if (a.status !== 'CONFIRMED' || !a.expectedId) continue;
    receivedCents.set(a.expectedId, (receivedCents.get(a.expectedId) ?? 0n) + moneyToBase(String(a.amount), 2));
  }
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return reply.send({
    actsFor: actsFor ? { bankId: actsFor.id, code: actsFor.code, name: actsFor.name } : null,
    expected: wires.map((w) => {
      const deal: any = deals.get(w.dealId);
      const amount = moneyToBase(String(w.expectedAmount), 2);
      const received = receivedCents.get(w.id) ?? 0n;
      return {
        id: w.id, dealId: w.dealId, dealReference: deal?.reference ?? '', bankCode: codeOf.get(w.bankId) ?? '',
        currency: w.currency, reference: w.reference, amount: String(w.expectedAmount),
        received: centsText(received), missing: centsText(amount > received ? amount - received : 0n),
        buyerName: (deal?.buyerId && names[deal.buyerId]) || '', buyerSentAt: iso(w.buyerSentAt),
        dealState: deal?.state ?? '', createdAt: iso(w.createdAt)!,
      };
    }),
    arrivals: arrivals.map((a) => ({
      id: a.id, bankCode: codeOf.get(a.bankId) ?? '', dealReference: a.dealId ? ((deals.get(a.dealId) as any)?.reference ?? null) : null,
      currency: a.currency, amount: String(a.amount), valueDate: String(a.valueDate), bankRef: a.bankRef,
      status: a.status, issuedAt: iso(a.issuedAt), note: a.note ?? null, createdAt: iso(a.createdAt)!,
    })),
    // Dust the system settled itself was never wired: not the bank's to see.
    orders: await Promise.all(orders.filter(deskShows).map((o) => deskOrderView(o, {
      bankCode: codeOf.get(o.bankId) ?? '', dealReference: (deals.get(o.dealId) as any)?.reference ?? '',
    }))),
    backing: await backingRows(scope),
  });
});

/**
 * The bank's operator reports what its custody account holds for a currency
 * of its backing check, as of a date: recorded with what the account should
 * hold at this moment, which its difference is measured against, audited,
 * and answered with the bank's backing check. A non-zero difference is shown
 * on the desk, to the bank and to SettlX.
 */
app.post('/v1/bank/custody', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const bank = await deskBankOf(u);
  if (!bank) return refuse(reply, notThisBank({ name: 'a partner bank' }));
  const parsed = parseCustody(req.body, new Date().toISOString().slice(0, 10));
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  // Read once, before anything is recorded: the expected balance of this
  // moment is stored with the report, and SecureX down answers here. Any
  // currency the bank's backing check shows: one it holds, or one moved to
  // another bank whose money it still has.
  const backing = await backingRows(bank.id);
  const row = backing.find((r) => r.currency === parsed.value.currency);
  if (!row) {
    return reply.code(400).send({ error: `${bank.name} does not hold ${parsed.value.currency}`, code: 'CURRENCY_NOT_OFFERED' });
  }
  if (row.unavailable || row.expectedNow === null) {
    return reply.code(503).send({ error: 'SecureX cannot be read now: the balance the account should hold is unknown, so nothing is recorded; report it again shortly' });
  }
  const report = await repo.recordCustodyReport({
    bankId: bank.id, currency: row.currency, balance: parsed.value.balance, asOf: parsed.value.asOf, expected: row.expectedNow, reportedBy: u.sub,
  });
  const reported = withReport(row, report);
  await repo.recordAudit(null, u.sub, 'FIAT_CUSTODY_REPORTED', {
    bank: bank.code, currency: row.currency, balance: parsed.value.balance, asOf: parsed.value.asOf,
    expected: row.expectedNow, difference: reported.difference,
  });
  return reply.send({ backing: backing.map((r) => (r === row ? reported : r)) });
});

/**
 * The bank's operator confirms a wire that landed for a deal, after a passkey
 * check bound to the expected wire, the bank's reference and the amount. Once
 * per bank reference, enforced by the database. The arrival issues its amount
 * less 0.2% to the buyer's deal address at once, or on the next pass.
 */
app.post('/v1/bank/expected/:id/arrivals', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const wire = UUID_RE.test(String(id)) ? await repo.getExpectedWire(id) : null;
  if (!wire) return reply.code(404).send({ error: 'no such expected wire' });
  const bank = await repo.getBankPartner(wire.bankId);
  const deal = await repo.get(wire.dealId);
  if (!bank || !deal) return reply.code(404).send({ error: 'no such expected wire' });
  const settled = arrivalRefusal({ caller: u, bank, dealState: deal.state, dealErased: !!deal.erasedAt });
  if (settled) return refuse(reply, settled);
  // Read before the passkey ceremony: SecureX down answers before it, not after.
  const token = await dealToken(repo, deal);
  const { decimals } = await securexEnv(token);
  // What is issued must still be refundable: the buyer's deal address open,
  // the escrow not closed on chain (fiat/payouts.ts closes keys once over).
  const onChain = deal.escrowContractId ? (await securexClient(token).readDeal(deal.escrowContractId)).state : null;
  const buyerKey = deal.buyerId ? await repo.dealSigningKey(deal.buyerId, deal.id) : null;
  const refusal = arrivalRefusal({ caller: u, bank, dealState: deal.state, dealErased: !!deal.erasedAt, closed: arrivalClosed(buyerKey, onChain) });
  if (refusal) return refuse(reply, refusal);
  const parsed = parseArrival(req.body, new Date().toISOString().slice(0, 10));
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  if (!(await requireStepUp(req, reply, { op: 'fiat-arrival', expectedId: wire.id, bankRef: parsed.value.bankRef, amount: parsed.value.amount }))) return;
  // Read again after the ceremony: the deal, the buyer's deal address (the
  // payout pass closes it once nothing is left) and the escrow may have moved
  // while the operator held the passkey, and an arrival issued to a closed
  // address would never be refunded.
  const nowDeal = await repo.get(deal.id);
  if (!nowDeal) return reply.code(404).send({ error: 'no such expected wire' });
  const nowOnChain = nowDeal.escrowContractId ? (await securexClient(token).readDeal(nowDeal.escrowContractId)).state : null;
  const nowBuyerKey = nowDeal.buyerId ? await repo.dealSigningKey(nowDeal.buyerId, nowDeal.id) : null;
  const late = arrivalRefusal({ caller: u, bank, dealState: nowDeal.state, dealErased: !!nowDeal.erasedAt, closed: arrivalClosed(nowBuyerKey, nowOnChain) });
  if (late) return refuse(reply, late);
  const a = arrivalAmounts(parsed.value.amount, decimals);
  const arrivalId = randomUUID();
  const recorded = await repo.recordArrival({
    id: arrivalId, bankId: bank.id, expectedId: wire.id, dealId: deal.id, currency: wire.currency,
    amount: parsed.value.amount, valueDate: parsed.value.valueDate, bankRef: parsed.value.bankRef,
    status: 'CONFIRMED', issued: a.issued.toString(), fee: a.fee.toString(), note: parsed.value.note ?? null, confirmedBy: u.sub,
  });
  if (recorded === 'duplicate') return refuse(reply, ALREADY_CONFIRMED);
  await repo.recordAudit(deal.id, u.sub, 'FIAT_ARRIVAL_CONFIRMED', {
    arrivalId, bank: bank.code, amount: parsed.value.amount, bankRef: parsed.value.bankRef, valueDate: parsed.value.valueDate, source: 'MANUAL',
  });
  await issueConfirmedArrival(repo, (await repo.getArrival(arrivalId))!, (m, d) => req.log.warn({ d }, m));
  return reply.code(201).send(await repo.getArrival(arrivalId));
});

/**
 * A wire that landed at the bank and matches no expected wire: recorded, so
 * the custody account adds up, and sent back by the bank. Nothing is issued.
 */
app.post('/v1/bank/arrivals/unmatched', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const bank = await deskBankOf(u);
  if (!bank) return refuse(reply, notThisBank({ name: 'a partner bank' }));
  const code = String((req.body as any)?.currency ?? '').trim().toUpperCase();
  const currency = code ? await repo.fiatCurrency(code) : null;
  if (!currency || currency.bankId !== bank.id) {
    return reply.code(400).send({ error: `${bank.name} does not hold ${code || 'that currency'}`, code: 'CURRENCY_NOT_OFFERED' });
  }
  const parsed = parseArrival(req.body, new Date().toISOString().slice(0, 10));
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  const arrivalId = randomUUID();
  const recorded = await repo.recordArrival({
    id: arrivalId, bankId: bank.id, expectedId: null, dealId: null, currency: currency.code,
    amount: parsed.value.amount, valueDate: parsed.value.valueDate, bankRef: parsed.value.bankRef,
    status: 'UNMATCHED', issued: null, fee: null, note: parsed.value.note ?? null, confirmedBy: u.sub,
  });
  if (recorded === 'duplicate') return refuse(reply, ALREADY_CONFIRMED);
  await repo.recordAudit(null, u.sub, 'FIAT_ARRIVAL_UNMATCHED', {
    arrivalId, bank: bank.code, currency: currency.code, amount: parsed.value.amount, bankRef: parsed.value.bankRef, valueDate: parsed.value.valueDate,
  });
  return reply.code(201).send(await repo.getArrival(arrivalId));
});

/**
 * The bank's operator sent a wire order, after a passkey check bound to the
 * order and the bank's reference for the wire. Only then are its tokens
 * burned, under the bank's origin: at once, or on the next pass. A queued
 * order whose stamped account cannot be paid now (edited and not verified
 * again, say) is held instead, and nothing is sent.
 */
app.post('/v1/bank/wire-orders/:id/sent', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const order = UUID_RE.test(String(id)) ? await repo.getWireOrder(id) : null;
  if (!order) return reply.code(404).send({ error: 'no such wire order' });
  const bank = await repo.getBankPartner(order.bankId);
  if (!bank) return reply.code(404).send({ error: 'no such wire order' });
  const problem = await wireOrderProblem(order);
  if (problem && order.status === 'QUEUED' && mayActForBank(u, bank)) await holdForAccount(order, problem);
  const refusal = sentRefusal({ caller: u, bank, order: { status: order.status as WireStatus }, problem });
  if (refusal) return refuse(reply, refusal);
  const parsed = parseSent(req.body, new Date().toISOString().slice(0, 10));
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  // Read before the passkey ceremony: SecureX down answers before it, not after.
  const decimals = await fiatDecimals(order.currency);
  if (!(await requireStepUp(req, reply, { op: 'wire-sent', orderId: order.id, bankRef: parsed.value.bankRef }))) return;
  // Checked again: the account may have been edited during the ceremony.
  const account = await repo.getBankAccount(order.bankAccountId);
  const again = accountProblem(account, order.userId, order.currency);
  if (again || !account) {
    await holdForAccount(order, again ?? 'MISSING');
    return refuse(reply, sentRefusal({ caller: u, bank, order: { status: 'QUEUED' }, problem: again ?? 'MISSING' })!);
  }
  // Sent only if the account is, in the same statement, the one just read and verified.
  const sent = await repo.markWireOrderSent(order.id, { ...parsed.value, sentBy: u.sub, accountSeen: new Date(account.updatedAt) });
  if (!sent) {
    // Sent or held meanwhile, or the account changed since it was read.
    const now = await repo.getWireOrder(order.id);
    const changed = now?.status === 'QUEUED' ? (await wireOrderProblem(order)) ?? 'UNVERIFIED' : null;
    if (changed && now?.status === 'QUEUED') await holdForAccount(order, changed);
    return refuse(reply, sentRefusal({ caller: u, bank, order: { status: (now?.status ?? 'SENT') as WireStatus }, problem: changed })
      ?? { status: 409, code: 'WIRE_ORDER_NOT_QUEUED', error: 'this wire order changed meanwhile: reload the desk' });
  }
  await repo.recordPartyMoneyAudit(order.dealId, order.party, u.sub, 'FIAT_WIRE_SENT', {
    orderId: order.id, bankRef: parsed.value.bankRef, sentDate: parsed.value.sentDate, net: baseToMoney(BigInt(order.net), decimals),
    // Where it went, as SettlX had verified it (account number masked).
    destination: destinationSnapshot({ ...account, currency: order.currency }),
  });
  await settleWireOrder(repo, sent, (m, d) => req.log.warn({ d }, m));
  return reply.send(await deskOrderView((await repo.getWireOrder(order.id))!, { bankCode: bank.code }));
});

/**
 * A wire the bank sent came back, after a passkey check bound to the order:
 * the bank holds the money again, so its tokens are issued again to the hot
 * wallet (at once, or on the next pass), and the order is held until SettlX
 * verifies the account again.
 */
app.post('/v1/bank/wire-orders/:id/returned', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const order = UUID_RE.test(String(id)) ? await repo.getWireOrder(id) : null;
  if (!order) return reply.code(404).send({ error: 'no such wire order' });
  const bank = await repo.getBankPartner(order.bankId);
  if (!bank) return reply.code(404).send({ error: 'no such wire order' });
  const refusal = returnedRefusal({ caller: u, bank, order: { status: order.status as WireStatus, sentBy: order.sentBy } });
  if (refusal) return refuse(reply, refusal);
  const decimals = await fiatDecimals(order.currency);
  if (!(await requireStepUp(req, reply, { op: 'wire-returned', orderId: order.id }))) return;
  const returned = await repo.markWireOrderReturned(order.id, u.sub);
  if (!returned) {
    const now = await repo.getWireOrder(order.id);
    return refuse(reply, returnedRefusal({ caller: u, bank, order: { status: (now?.status ?? 'RETURNED') as WireStatus } })
      ?? { status: 409, code: 'WIRE_ORDER_NOT_SENT', error: 'this wire order changed meanwhile: reload the desk' });
  }
  await repo.recordPartyMoneyAudit(order.dealId, order.party, u.sub, 'FIAT_WIRE_RETURNED', {
    orderId: order.id, bankRef: order.bankRef, attempt: order.attempt, net: baseToMoney(BigInt(order.net), decimals),
  });
  await settleWireOrder(repo, returned, (m, d) => req.log.warn({ d }, m));
  return reply.send(await deskOrderView((await repo.getWireOrder(order.id))!, { bankCode: bank.code }));
});

/** The bank sent an unmatched wire back (at the bank, outside the app): recorded as returned. */
app.post('/v1/bank/arrivals/:id/returned', { preHandler: requireOperator }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const arrival = UUID_RE.test(String(id)) ? await repo.getArrival(id) : null;
  if (!arrival) return reply.code(404).send({ error: 'no such arrival' });
  const bank = await repo.getBankPartner(arrival.bankId);
  if (!bank || !mayActForBank(u, bank)) return refuse(reply, notThisBank({ name: bank?.name ?? 'a partner bank' }));
  const refusal = unmatchedReturnRefusal(arrival);
  if (refusal) return refuse(reply, refusal);
  if (!(await repo.markArrivalReturned(arrival.id))) {
    // Returned meanwhile by another of the bank's operators.
    return refuse(reply, unmatchedReturnRefusal({ status: 'RETURNED' })!);
  }
  await repo.recordAudit(null, u.sub, 'FIAT_ARRIVAL_RETURNED', {
    arrivalId: arrival.id, bank: bank.code, currency: arrival.currency, amount: String(arrival.amount), bankRef: arrival.bankRef,
  });
  return reply.send(await repo.getArrival(arrival.id));
});

// ---------------------------------------------------------------------------
// The company's SecureX account (docs/superpowers/plans/2026-10-27-securex-accounts.md).
//
// Money comes in from another chain once: the company pays a deposit address
// on that chain, the collateral stays there, and the SecureX equivalent is
// minted to the platform's hot wallet; the company's balance is a ledger here.
// Deals draw on it at finalise, payouts are swept back into it, and it is
// withdrawn to any chain from here. Nothing from another chain is ever paid
// straight to a deal address.
// ---------------------------------------------------------------------------

/** A customer's own identity and screening, again, before money comes in or goes out. */
async function screenUserBeforeMoney(reply: any, userId: string): Promise<boolean> {
  const kyc: any = await repo.kycForUser(userId);
  if (!kyc || kyc.status !== 'APPROVED') {
    reply.code(409).send({ error: 'verify your identity before moving money', code: 'KYC_REQUIRED' });
    return false;
  }
  const check = await screenSubmission(kyc.id);
  if (check?.status === 'review') {
    reply.code(409).send({ error: 'your account is under sanctions review: money waits until compliance clears it', code: 'SCREENING_REVIEW' });
    return false;
  }
  if (check?.status !== 'clear') {
    reply.code(503).send({ error: 'sanctions lists are not available right now: try again in a few minutes', code: 'SCREENING_UNAVAILABLE' });
    return false;
  }
  return true;
}

/**
 * A public user has no account balance: their money moves deal in, deal out
 * (platform modes). Answers 403 and returns true for a public customer.
 */
async function refusePublicAccount(req: any, reply: any): Promise<boolean> {
  const u = req.user;
  if (u?.role !== 'CUSTOMER' || !u.userId || !accountRefused(await repo.customerByUserId(u.userId))) return false;
  reply.code(403).send({ error: 'public accounts have no balance: money moves deal in, deal out', code: 'ACCOUNT_SECURE_ONLY' });
  return true;
}

function accountCaller(req: any, reply: any): { userId: string; sub: string } | null {
  const u = req.user;
  if (u?.role !== 'CUSTOMER' || !u.userId) { reply.code(403).send({ error: 'a SecureX account belongs to a customer' }); return null; }
  if (!hotWallet()) { reply.code(409).send({ error: 'SecureX accounts are not available on this deployment', code: 'RAIL_UNAVAILABLE' }); return null; }
  return { userId: u.userId, sub: u.sub };
}

/** Open a deposit address on a rail: a fresh Stellar account, or a random reference for the deposit contract. */
async function openRailDeposit(network: Network, depositId: string, want: DepositWant): Promise<OpenedDeposit> {
  return railFor(network).openDeposit(depositId, want);
}

async function accountView(userId: string) {
  const env = await securexEnv();
  const f = (v: string | bigint) => ethers.formatUnits(BigInt(v), env.decimals);
  const entries = await entriesOf(userId, 100);
  const deals = await repo.dealRefsFor(entries.map((e) => e.dealId).filter((d): d is string => !!d));
  const withdrawals = await repo.accountWithdrawals(userId);
  return {
    balance: await balanceOf(userId), currency: 'USDC',
    rails: await Promise.all(availableRails().map(describeRail)),
    devnet: env.chainId === DEVNET_CHAIN_ID,
    depositFeeBps: Number(DEPOSIT_FEE_BPS), withdrawFeeBps: Number(WITHDRAW_FEE_BPS),
    entries: entries.map((e) => ({
      id: e.id, kind: e.kind, amount: e.amount, network: e.network, tx: e.tx, at: e.createdAt,
      deal: e.dealId ? { id: e.dealId, reference: deals[e.dealId] ?? null } : null,
    })),
    deposits: await depositsOf(await repo.accountDeposits(userId), env.decimals),
    withdrawals: withdrawals.map((w) => ({
      id: w.id, network: w.network, destination: w.destination, amount: f(w.gross), fee: f(w.fee), net: f(w.net),
      status: w.status, burnTx: w.burnTx, payTx: w.payTx, error: w.error, createdAt: w.createdAt,
    })),
  };
}

/** My SecureX account: balance, every movement, open deposits and withdrawals, and the rails. */
app.get('/v1/account', { preHandler: requireAuth }, async (req, reply) => {
  // A public customer has no account: an empty answer, so the app hides the screens.
  const u = (req as any).user;
  if (u?.role === 'CUSTOMER' && u.userId && accountRefused(await repo.customerByUserId(u.userId))) {
    return reply.send({ mode: 'PUBLIC', balances: [] });
  }
  const c = accountCaller(req, reply);
  if (!c) return;
  return reply.send(await accountView(c.userId));
});

/** Bring money in: a deposit address on the chosen rail, for the amount I will send. */
app.post('/v1/account/deposits', { preHandler: requireAuth }, async (req, reply) => {
  if (await refusePublicAccount(req, reply)) return;
  const c = accountCaller(req, reply);
  if (!c) return;
  if (!(await screenUserBeforeMoney(reply, c.userId))) return;
  const network = railNetwork((req.body as any)?.network);
  if (!network) return reply.code(409).send({ error: 'that rail is not available on this deployment', code: 'RAIL_UNAVAILABLE' });
  const decimals = (await securexEnv()).decimals;
  let gross: bigint;
  try { gross = displayToBase(String((req.body as any)?.amount ?? ''), decimals); } catch { return reply.code(400).send({ error: 'the amount must be a number' }); }
  if (gross <= 0n) return reply.code(400).send({ error: 'the amount must be more than zero' });
  const depositId = randomUUID();
  let opened: OpenedDeposit;
  try { opened = await openRailDeposit(network, depositId, { gross }); } catch (e: any) {
    req.log.error({ err: e?.message }, 'could not open a deposit address');
    return reply.code(502).send({ error: 'the network did not accept the new deposit address; try again', code: 'RAIL_UNAVAILABLE' });
  }
  const units = await railUnitsOf(network);
  const q = depositQuote(opened, { gross }, units);
  await repo.createDealDeposit({
    id: depositId, userId: c.userId, dealId: null, recipient: hotWallet()!.address, network,
    account: opened.account, origin: opened.origin,
    gross: ethers.formatUnits(q.gross, decimals),
    fee: ethers.formatUnits(q.fee, decimals),
    net: ethers.formatUnits(q.net, decimals),
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });
  await repo.recordAudit(null, c.sub, 'ACCOUNT_DEPOSIT_OPENED', { network, amount: ethers.formatUnits(q.gross, decimals) });
  return reply.code(201).send((await depositsOf(await repo.accountDeposits(c.userId), decimals)).find((d) => d.id === depositId));
});

/** DEVNET: make my account deposit for me, from SettlX's own test USDC on that network. */
app.post('/v1/account/deposits/:depositId/devnet-pay', { preHandler: requireAuth }, async (req, reply) => {
  if (await refusePublicAccount(req, reply)) return;
  const c = accountCaller(req, reply);
  if (!c) return;
  const dep = (await repo.accountDeposits(c.userId)).find((d) => d.id === (req.params as any).depositId);
  if (!dep) return reply.code(404).send({ error: 'no such deposit on your account' });
  const env = await securexEnv();
  const rail = await describeRail(dep.network as Network).catch(() => null);
  if (!rail?.devnet) return reply.code(409).send({ error: 'test payments are made on the devnet only', code: 'RAIL_UNAVAILABLE' });
  const amount = displayToBase(String(dep.declaredAmount), env.decimals);
  const txHash = await railFor(dep.network as Network).devnetDeposit(dep.accountRef, amount);
  return reply.send({ txHash });
});

/** DEVNET: a plain transfer of test USDC to my deposit's receiving address, as an exchange would make. */
app.post('/v1/account/deposits/:depositId/devnet-transfer', { preHandler: requireAuth }, async (req, reply) => {
  if (await refusePublicAccount(req, reply)) return;
  const c = accountCaller(req, reply);
  if (!c) return;
  const dep = (await repo.accountDeposits(c.userId)).find((d) => d.id === (req.params as any).depositId);
  const rail = dep?.network ? evmRail(dep.network) : null;
  if (!dep || !rail) return reply.code(404).send({ error: 'no such Ethereum deposit on your account' });
  const to = depositWallet(rail, dep.id);
  if (!to || !rail.testToken) return reply.code(409).send({ error: 'test transfers are made on the devnet only', code: 'RAIL_UNAVAILABLE' });
  const env = await securexEnv();
  const txHash = await devnetMintTo(rail, to.address, displayToBase(String(dep.declaredAmount), env.decimals));
  return reply.send({ txHash });
});

/** DEVNET: test money straight into my account, with no deposit behind it (the devnet origin). */
app.post('/v1/account/devnet-topup', { preHandler: requireAuth }, async (req, reply) => {
  if (await refusePublicAccount(req, reply)) return;
  const c = accountCaller(req, reply);
  if (!c) return;
  const env = await securexEnv();
  if (env.chainId !== DEVNET_CHAIN_ID) return reply.code(409).send({ error: 'test money exists on the devnet only', code: 'RAIL_UNAVAILABLE' });
  const amount = 10_000n * 10n ** BigInt(env.decimals);
  const ref = `devnet-topup:${randomUUID()}`;
  const r = await securex()!.sx.devnetIssue(hotWallet()!.address, amount, ethers.id(ref));
  await credit({ userId: c.userId, kind: 'DEVNET_TOPUP', amount: ethers.formatUnits(amount, env.decimals), ref, tx: r.txHash });
  return reply.send({ amount: ethers.formatUnits(amount, env.decimals), txHash: r.txHash });
});

/**
 * Where my deposit is, step by step, read from the chains as it happens:
 * paid (and in which block), how deep (confirmations, Ethereum only: a
 * Stellar payment is final at once), minted on SecureX, credited to my
 * account. With the timings the screen counts down from.
 */
app.get('/v1/account/deposits/:depositId/progress', { preHandler: requireAuth }, async (req, reply) => {
  const c = accountCaller(req, reply);
  if (!c) return;
  const dep = (await repo.accountDeposits(c.userId)).find((d) => d.id === (req.params as any).depositId);
  if (!dep) return reply.code(404).send({ error: 'no such deposit on your account' });
  // Not a deposit under one mirror unit: it is recorded too, as a credit of nothing (rails/evm-deposits.ts).
  const creditRow = (await repo.depositCredits([dep.id])).find((c) => BigInt(c.net) > 0n);
  const credited = creditRow ? await hasEntry('DEPOSIT', creditRow.depositRef) : null;
  return reply.send(await depositProgressOf(dep, creditRow, credited, req.log));
});

/**
 * The same for a deposit made for a deal (the buyer of a public crypto deal
 * funds it this way): there is no account to credit, so it is done once it
 * is minted to the buyer's deal address.
 */
app.get('/v1/deals/:id/securex/deposits/:depositId/progress', { preHandler: requireAuth }, async (req, reply) => {
  const { id, depositId } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  const refused = isBtcDeal(deal) && depositProgressVisibleTo(partyOf((req as any).user, deal), (req as any).user.role === 'OPERATOR', true)
    ? null : dealDepositProgressRefusal(partyOf((req as any).user, deal));
  if (refused) return reply.code(refused.status).send({ error: refused.error });
  const dep = (await repo.dealDeposits(id)).find((d) => d.id === depositId);
  if (!dep) return reply.code(404).send({ error: 'no such deposit on this deal' });
  // Not a deposit under one mirror unit: it is recorded too, as a credit of nothing (rails/evm-deposits.ts).
  const creditRow = (await repo.depositCredits([dep.id])).find((c) => BigInt(c.net) > 0n);
  const credited = creditRow?.mintTx ? { at: creditRow.createdAt } : null;
  return reply.send(await depositProgressOf(dep, creditRow, credited, req.log));
});

async function depositProgressOf(
  dep: Awaited<ReturnType<DealRepository['dealDeposits']>>[number],
  creditRow: Awaited<ReturnType<DealRepository['depositCredits']>>[number] | undefined,
  credited: { at: any } | null | undefined,
  log: { warn: (o: object, m: string) => void },
) {
  const env = await securexEnv();
  let paid: { at: string | null; tx: string; block?: number } | null = null;
  let confirmations: { have: number; need: number } | null = null;
  let via: 'wallet' | 'address' | null = null;
  let forwarded: { tx: string; block: number; confirmations: { have: number; need: number } } | null = null;
  let bitcoin: BitcoinDepositView | null = null;
  // From the registry, so a row on a chain this deployment no longer runs still has its chain's ETA.
  const blockSeconds = blockSecondsOf(dep.network ?? 'stellar-testnet');
  try {
    const evm = dep.network ? evmRail(dep.network) : null;
    if (evm) {
      const rail = evm;
      const head = await rail.provider.getBlockNumber();
      const elapsed = Math.max(0, (Date.now() - new Date(dep.createdAt).getTime()) / 1000);
      const from = Math.max(rail.startBlock, head - Math.ceil(elapsed / rail.chain.blockSeconds) - 30);
      // In the windows the chain's RPC accepts, newest first (evm.ts recentLogs): one query when the range fits, as before.
      const [ev] = (await recentLogs(rail, rail.escrow, rail.escrow.filters.Deposited(null, dep.accountRef), from, head)) as ethers.EventLog[];
      const receiver = depositWallet(rail, dep.id);
      const received = receiver
        ? (await recentLogs(rail, rail.token, rail.token.filters.Transfer(null, receiver.address), from, head))
          .map((e) => ({ tx: e.transactionHash, block: e.blockNumber }))[0]
        : undefined;
      const at = async (block: number) => {
        const b = await rail.provider.getBlock(block);
        return b ? new Date(b.timestamp * 1000).toISOString() : null;
      };
      if (received) {
        // A plain transfer to the receiving address: confirmed there, then forwarded.
        via = 'address';
        paid = { at: await at(received.block), tx: received.tx, block: received.block };
        confirmations = { have: Math.max(0, head - received.block + 1), need: rail.confirmations };
        if (ev) forwarded = { tx: ev.transactionHash, block: ev.blockNumber, confirmations: { have: Math.max(0, head - ev.blockNumber + 1), need: rail.confirmations } };
      } else if (ev) {
        via = 'wallet';
        paid = { at: await at(ev.blockNumber), tx: ev.transactionHash, block: ev.blockNumber };
        confirmations = { have: Math.max(0, head - ev.blockNumber + 1), need: rail.confirmations };
      } else {
        confirmations = { have: 0, need: rail.confirmations };
      }
    } else if (dep.network && knownRail(dep.network)?.kind === 'bitcoin') {
      // What the deposit pass recorded, no explorer asked: the payment the deposit's state is about, and how deep it is.
      const rail = knownRail(dep.network);
      bitcoin = await bitcoinDepositView(dep, rail instanceof BitcoinAdapter ? rail : null);
      const p = bitcoin.at === null ? null : bitcoin.payments[bitcoin.at];
      if (p) paid = { at: p.seenAt, tx: p.txid, ...(p.blockHeight === null ? {} : { block: p.blockHeight }) };
      if (bitcoin.need !== null) confirmations = { have: p?.confirmations ?? 0, need: bitcoin.need };
    } else if (!dep.network || knownRail(dep.network)?.kind === 'stellar') {
      // A Stellar deposit (older rows carry no network). An EVM row whose rail is not configured here
      // reads nothing: its reference is no Stellar account.
      const rail = stellarRail()!;
      const page: any = await rail.horizon.payments().forAccount(dep.accountRef).order('asc').limit(20).call();
      const p = page.records.find((r: any) => r.type === 'payment' && r.to === dep.accountRef && r.asset_code === rail.asset.code);
      if (p) paid = { at: p.created_at, tx: p.transaction_hash };
    }
  } catch (e: any) {
    log.warn({ err: e?.message }, 'deposit progress: chain read failed');
  }
  return {
    id: dep.id, network: dep.network, openedAt: dep.createdAt,
    amount: ethers.formatUnits(displayToBase(String(dep.declaredAmount), env.decimals), env.decimals),
    paid, confirmations, via, forwarded, ...(bitcoin ? { bitcoin } : {}),
    minted: creditRow ? { tx: creditRow.mintTx, at: creditRow.createdAt } : null,
    credited: credited ? { at: credited.at } : null,
    blockSeconds, passSeconds: Math.round(RAILS_EVERY_MS / 1000),
  };
}

/** What my balance can take out, rail by rail, and the split that takes it all. */
app.get('/v1/account/withdrawals', { preHandler: requireAuth }, async (req, reply) => {
  const c = accountCaller(req, reply);
  if (!c) return;
  const env = await securexEnv();
  const f = (v: bigint) => ethers.formatUnits(v, env.decimals);
  const balance = displayToBase(await balanceOf(c.userId), env.decimals);
  const limits = await currentRailLimits();
  const proposal = balance > 0n ? proposeSplit(limits, balance) : null;
  return reply.send({
    balance: f(balance),
    availability: limits.map((l) => {
      const all = freeOn(l) < balance ? freeOn(l) : balance;
      return { network: l.network, available: f(all), now: f(l.now < all ? l.now : all) };
    }),
    proposal: proposal?.map((l) => ({ network: l.network, amount: f(l.amount), net: f(withdrawNet(l.amount)) })) ?? null,
    withdrawFeeBps: Number(WITHDRAW_FEE_BPS),
  });
});

/**
 * My latest withdrawal, every part of it, as it stands on both sides:
 * burned on SecureX, waiting for the chain's hot wallet to be refilled from
 * the vaults (and when that refill is ready), paid on the chain, and how deep
 * that payment is. What the Retrait tab follows until it is all done.
 */
app.get('/v1/account/withdrawals/latest', { preHandler: requireAuth }, async (req, reply) => {
  const c = accountCaller(req, reply);
  if (!c) return;
  const rows = await repo.accountWithdrawals(c.userId);
  if (!rows.length) return reply.send({ requestedAt: null, legs: [] });
  const first = rows[0];
  const group = first.batchId ? rows.filter((r) => r.batchId === first.batchId) : [first];
  const env = await securexEnv();
  const f = (v: string | bigint) => ethers.formatUnits(BigInt(v), env.decimals);
  const hot: Record<string, bigint> = {};
  const legs = await Promise.all(group.reverse().map(async (w) => {
    const network = w.network as Network;
    let paid: { block?: number; at: string | null; confirmations: { have: number; need: number } | null } | null = null;
    let waitingForFunds: { refillReadyAt: string | null } | null = null;
    try {
      if (w.status === 'PAID' && w.payTx && /^(0x)?[0-9a-f]{64}$/i.test(w.payTx)) {
        const evm = evmRail(network);
        if (evm) {
          const rail = evm;
          const rc = await rail.provider.getTransactionReceipt(w.payTx);
          if (rc) {
            const head = await rail.provider.getBlockNumber();
            const b = await rail.provider.getBlock(rc.blockNumber);
            paid = { block: rc.blockNumber, at: b ? new Date(b.timestamp * 1000).toISOString() : null,
              confirmations: { have: Math.max(0, head - rc.blockNumber + 1), need: rail.confirmations } };
          }
        } else if (!isEvmNetwork(network)) {
          // Only a Stellar payment is looked up on Horizon: an EVM leg whose rail is not configured here reads nothing.
          const tx: any = await stellarRail()!.horizon.transactions().transaction(w.payTx).call();
          // The SDK's `ledger` is a link to follow; the number is `ledger_attr`.
          paid = { block: tx?.ledger_attr, at: tx?.created_at ?? null, confirmations: null };
        }
      } else if (w.status === 'BURNED') {
        // Paid as soon as the chain's hot wallet holds this part (the payer's
        // own rule, rails/withdrawals.ts); else after a refill from the vaults.
        hot[network] ??= await hotBalanceOf(network, env.decimals);
        if (hot[network] < BigInt(w.gross)) {
          const refill = (await repo.railVaultMoves(network)).filter((m) => m.reason === 'REFILL' && m.status === 'PROPOSED')
            .sort((a, b) => +new Date(a.readyAt) - +new Date(b.readyAt))[0];
          waitingForFunds = { refillReadyAt: refill ? new Date(refill.readyAt).toISOString() : null };
        }
      }
    } catch (e: any) {
      req.log.warn({ err: e?.message }, 'withdrawal progress: chain read failed');
    }
    return {
      id: w.id, network, destination: w.destination, amount: f(w.gross), net: f(w.net), status: w.status,
      burnTx: w.burnTx, payTx: w.payTx, error: w.error, attempts: w.attempts, updatedAt: w.updatedAt,
      paid, waitingForFunds, blockSeconds: blockSecondsOf(network),
    };
  }));
  return reply.send({ requestedAt: first.createdAt, legs, passSeconds: Math.round(RAILS_EVERY_MS / 1000) });
});

/**
 * Take money out of my account, to one rail or split across up to ten
 * destinations. Confirmed with my passkey (step-up bound to the legs). The
 * balance is debited first, then each leg is burned from the hot wallet and
 * paid on its chain by the same pipeline as every withdrawal; a leg whose
 * burn is refused is credited back (rails/account-sweep.ts).
 */
app.post('/v1/account/withdrawals', { preHandler: requireAuth }, async (req, reply) => {
  if (await refusePublicAccount(req, reply)) return;
  const c = accountCaller(req, reply);
  if (!c) return;
  if (!(await screenUserBeforeMoney(reply, c.userId))) return;
  const env = await securexEnv();
  const balance = displayToBase(await balanceOf(c.userId), env.decimals);
  const legs = parseLegs(req.body, env.decimals, balance);
  if (typeof legs === 'string') return reply.code(400).send({ error: legs });
  const refusal = checkLegs(await currentRailLimits(), legs, balance, env.decimals, (v) => ethers.formatUnits(v, env.decimals));
  if (refusal) return reply.code(409).send({ error: refusal, code: 'RAIL_SHORT' });
  const summary = legs.map((l) => `${l.network}:${l.destination}:${l.amount}`).join('|');
  if (!(await requireStepUp(req, reply, { op: 'account-withdraw', userId: c.userId, legs: summary }))) return;

  const refs: Redemption[] = [];
  for (const l of legs) {
    const prepared = await railFor(l.network).prepareWithdrawal(l.destination, l.amount);
    if (typeof prepared === 'string') return reply.code(400).send({ error: prepared });
    refs.push(prepared);
  }
  const hw = hotWallet()!;
  await ensureIssuerApproval(hw, process.env.SECUREX_ISSUER!);
  const batchId = legs.length > 1 ? randomUUID() : null;
  const ids: string[] = [];
  for (const [i, l] of legs.entries()) {
    const id = randomUUID();
    try {
      await debit({ userId: c.userId, kind: 'WITHDRAW', amount: ethers.formatUnits(l.amount, env.decimals), ref: id, network: l.network });
    } catch (e) {
      if (e instanceof AccountShortError) return reply.code(409).send({ error: e.message, code: 'ACCOUNT_SHORT', ids });
      throw e;
    }
    await repo.createWithdrawal({
      id, dealId: null, userId: c.userId, party: 'ACCOUNT', holder: hw.address, network: l.network,
      destination: l.destination, gross: l.amount.toString(),
      // The rail's quote where it fixes one (Bitcoin's miner fee), else the 0.2% (rails/rail.ts withdrawalAmounts).
      ...withdrawalAmounts(l.amount, refs[i], withdrawNet),
      redemptionRef: refs[i].redemptionRef, payoutNonce: refs[i].payoutNonce,
      // The hot wallet has approved the Issuer: the burn needs no permit, so
      // there is no signature and nothing to expire for a month.
      permitDeadline: String(Math.floor(Date.now() / 1000) + 30 * 86_400), permitSignature: '0x', intentSignature: '',
      batchId, permitValue: null,
    });
    ids.push(id);
    await repo.recordAudit(null, c.sub, 'ACCOUNT_WITHDRAWAL_REQUESTED', {
      network: l.network, destination: l.destination, amount: ethers.formatUnits(l.amount, env.decimals),
    });
  }
  const quotes = quotedLegs(legs, refs, env.decimals);
  return reply.code(201).send({ ids, status: 'REQUESTED', ...(quotes ? { quotes } : {}) });
});

/**
 * Check a party's signed collect permit (returnPermitPayload: unlimited, to
 * the hot wallet, at the deal address's current nonce) and apply it on chain
 * at once. The signature must be the party's own deal key's.
 */
async function applyCollectPermit(
  hw: NonNullable<ReturnType<typeof hotWallet>>, holder: string, given: { signature?: unknown; deadline?: unknown },
): Promise<{ ok: true; txHash: string | null } | { ok: false; status: number; code: string; error: string }> {
  const deadline = BigInt(Number(given.deadline) || 0);
  if (typeof given.signature !== 'string' || deadline <= BigInt(Math.floor(Date.now() / 1000))) {
    return { ok: false, status: 400, code: 'SIGNATURE_REQUIRED', error: 'sign the permit first' };
  }
  const p = await returnPermitPayload(hw, holder, deadline);
  let signer: string;
  try { signer = ethers.verifyTypedData(p.domain, p.types, p.value, given.signature); } catch { signer = ''; }
  if (signer.toLowerCase() !== holder.toLowerCase()) {
    return { ok: false, status: 400, code: 'SIGNATURE_INVALID', error: 'the signature does not match your key for this deal' };
  }
  return { ok: true, txHash: await applyReturnPermit(hw, holder, deadline, given.signature) };
}

/**
 * Platform modes: on a public deal (crypto, and fiat since part C), the party's one-time
 * permit: a payout permit for the seller (at acceptance), a refund permit for
 * the buyer (when approving funding). It is the same permit as the return
 * permit below (spec section 4): it lets the hot wallet collect what the
 * escrow releases to the party's deal address, and for a public deal the
 * engine only ever pays that on to the deal's stamped wallet on its chain.
 *
 * Applied on chain at once, as the return permit is, not stored: the payload
 * carries the address's current permit nonce, so a stored one would be spent
 * by the next permit on the address (the buyer's funding permit uses that
 * same nonce). That is also why the buyer's is applied before their funding
 * permit is checked: a funding permit signed at the same nonce is refused
 * (sign it again), never kept to fail at funding. The on-chain allowance is
 * the record; a party who already gave it (through return-permit, which the
 * app signs before any other step) gives nothing more.
 *
 * `given` is `{ signature, deadline }` for the payload GET return-permit
 * answers. Returns false when it has answered the request.
 */
async function gatePartyPermit(reply: any, deal: any, userId: string, party: 'BUYER' | 'SELLER', given: unknown): Promise<boolean> {
  const payoutReady = chainOf(deal) === 'securex' && !!hotWallet();
  // In the deal's token, resolved only when a permit is asked for: the gate
  // reads the hot wallet only then.
  const hw = payoutReady && permitRequired(deal, party, false) ? (await dealChain(deal)).hw : null;
  const verdict = await checkPartyPermit(deal, party, given, {
    payoutReady,
    holder: () => dealKeyAddress(userId, deal.id),
    canCollect: (holder) => canCollect(hw!, holder),
    apply: async (holder, g) => {
      const r = await applyCollectPermit(hw!, holder, g);
      return r.ok ? { ok: true as const } : r;
    },
  });
  if (verdict.ok) return true;
  reply.code(verdict.status).send({ error: verdict.error, code: verdict.code });
  return false;
}

/**
 * The one-time permit that lets the platform's hot wallet collect what a deal
 * pays to my deal address (a tranche, a refund, the unused fund) back into my
 * SecureX account. Signed with my deal key, in my browser; applied at once.
 *
 * On a public deal the same permit is the seller's payout permit and
 * the buyer's refund permit (gatePartyPermit): `kind` says which, and what is
 * collected is paid on to the party's stamped wallet (or bank account, by
 * wire, on a fiat deal), never to an account.
 */
app.get('/v1/deals/:id/securex/return-permit', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return;
  const party = partyOf(u, deal);
  const managed = dealAddressRefusal(deal, party, 'PERMIT');
  if (managed) return sendRefusal(reply, managed);
  if (chainOf(deal) !== 'securex' || !hotWallet() || !party) return reply.send({ needed: false });
  // The permit is in the deal's token: a fiat deal's address holds its currency's mirror.
  const hw = (await dealChain(deal)).hw!;
  // A secure back-to-back sale's trader is credited their share of each tranche to their account: a return, as on any secure deal.
  const kind = deal.privacy === 'PUBLIC' && permitRequired(deal, party, false) ? (party === 'SELLER' ? 'PAYOUT' : 'REFUND') : 'RETURN';
  const holder = await dealKeyAddress(u.userId, deal.id);
  if (!holder) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  if (await canCollect(hw, holder)) return reply.send({ needed: false, kind, address: holder });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 2 * 365 * 86_400);
  return reply.send(bigintsAsStrings({ needed: true, kind, address: holder, deadline, payload: await returnPermitPayload(hw, holder, deadline) }));
});

app.post('/v1/deals/:id/securex/return-permit', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return;
  const managed = dealAddressRefusal(deal, partyOf(u, deal), 'PERMIT');
  if (managed) return sendRefusal(reply, managed);
  if (chainOf(deal) !== 'securex' || !hotWallet() || !partyOf(u, deal)) return reply.code(409).send({ error: 'this deal has no SecureX account to return to' });
  const hw = (await dealChain(deal)).hw!;
  const holder = await dealKeyAddress(u.userId, deal.id);
  if (!holder) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  const applied = await applyCollectPermit(hw, holder, (req.body as any) ?? {});
  if (!applied.ok) {
    return reply.code(applied.status).send({
      error: applied.code === 'SIGNATURE_REQUIRED' ? 'sign the return permit first' : applied.error, code: applied.code,
    });
  }
  return reply.send({ ok: true, txHash: applied.txHash });
});

/**
 * DEVNET: 5,000 test USDC for a buyer's own wallet, to deposit with, on a
 * test chain whose token is SettlX's own (RAILS_<prefix>_TEST_TOKEN=1). The
 * amount is in mirror units; the rail mints it in the token's own decimals.
 */
async function handOutTestToken(network: string, req: any, reply: any) {
  const rail = evmRail(network);
  if (!rail?.testToken || !rail.chain.testnet || (await securexEnv()).chainId !== DEVNET_CHAIN_ID) {
    return reply.code(409).send({ error: 'test USDC is handed out on the devnet only', code: 'RAIL_UNAVAILABLE' });
  }
  const to = String(req.body?.address ?? '');
  if (!ethers.isAddress(to)) return reply.code(400).send({ error: 'that is not an Ethereum address' });
  const txHash = await devnetMintTo(rail, ethers.getAddress(to), 5_000n * 10n ** 6n);
  return reply.send({ txHash, amount: '5000' });
}

app.post('/v1/rails/:network/test-token', { preHandler: requireAuth }, async (req, reply) =>
  handOutTestToken(String((req.params as any).network), req, reply));

/** Sepolia's by its first path, which the app called before there were other chains. */
app.post('/v1/rails/sepolia/test-usdc', { preHandler: requireAuth }, async (req, reply) =>
  handOutTestToken('ethereum-sepolia', req, reply));

/** The "share destroyed" message for a party, once the escrow has closed the deal; else null. */
/**
 * Erasing closed deals: only where SECUREX_ERASE=on AND compliance records
 * are kept (compliance/record.ts), since the record of who, when and how much
 * must outlive the deal for the legal retention period.
 */
const eraseEnabled = () => process.env.SECUREX_ERASE === 'on' && complianceEnabled();

async function destroyPayloadFor(dealId: string, party: 'BUYER' | 'SELLER') {
  // Nothing to attest while erasing is off: the compliance record keeps the deal.
  if (!eraseEnabled()) return null;
  const sx = securex()!.sx;
  const on = await sx.readDeal(chainDealId(dealId));
  if (!['Settled', 'Refunded', 'Shredded'].includes(on.state)) return null;
  return sx.destroyDigest(chainDealId(dealId), NONCE.destroy[party]);
}

/**
 * Erase a closed deal now: the caller attests their share destroyed.
 *
 * The same attestation a withdrawal carries once the deal is closed, for a
 * party who has nothing (left) to withdraw. The eraser then does the rest
 * once nothing is left on the deal (rails/eraser.ts).
 */
app.get('/v1/deals/:id/securex/erase', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  const party = partyOf(u, deal);
  if (!party || chainOf(deal) !== 'securex') return reply.code(403).send({ error: 'only the buyer or the seller of a SecureX deal can erase it' });
  if (!eraseEnabled()) {
    return reply.code(409).send({ error: 'erasing deals is switched off here: the record of who, when and how much must be kept for the legal retention period first', code: 'RAIL_UNAVAILABLE' });
  }
  const payload = await destroyPayloadFor(id, party);
  if (!payload) return reply.code(409).send({ error: 'the deal is not closed yet' });
  return reply.send(bigintsAsStrings({ payload }));
});

app.post('/v1/deals/:id/securex/erase', { preHandler: requireAuth }, async (req, reply) => {
  if (!eraseEnabled()) {
    return reply.code(409).send({ error: 'erasing deals is switched off here: the record of who, when and how much must be kept for the legal retention period first', code: 'RAIL_UNAVAILABLE' });
  }
  const u = (req as any).user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  const party = partyOf(u, deal);
  if (!party || chainOf(deal) !== 'securex') return reply.code(403).send({ error: 'only the buyer or the seller of a SecureX deal can erase it' });
  const holder = await dealKeyAddress(u.userId, id);
  const payload = await destroyPayloadFor(id, party);
  const signature = (req.body as any)?.signature;
  if (!payload || !holder) return reply.code(409).send({ error: 'the deal is not closed yet' });
  const holderKey = await dealPartyKey(repo)(u.userId, id);
  if (typeof signature !== 'string' || !holderKey
    || !verifyEscrowSignature(payload as any, signature, holderKey, (await dealPqLive(repo)(deal)) !== null)) {
    return reply.code(400).send({ error: 'the signature does not match your key for this deal', code: 'SIGNATURE_INVALID' });
  }
  await repo.savePartySignature({ dealId: id, action: 'destroy', party, signature });
  return reply.send({ ok: true });
});

/**
 * An escrow record exactly as SecureX holds it.
 *
 * A live record is shown only to an operator or to a party of that deal: it
 * names the parties' addresses and the amounts. A purged record is shown to
 * anyone, because there is nothing left in it -- which is what it is for.
 */
app.get('/v1/securex/escrow/:escrowId', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { escrowId } = req.params as any;
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(escrowId))) return reply.code(400).send({ error: 'an escrow id is 0x and 64 hex characters' });
  const sx = securex()?.sx;
  if (!sx) return reply.code(409).send({ error: 'this deployment has no SecureX configuration', code: 'RAIL_UNAVAILABLE' });
  const on = await sx.readDeal(escrowId);
  const purged = /^0x0+$/.test(on.buyer);
  if (!purged && u.role !== 'OPERATOR') {
    const mine = u.role === 'CUSTOMER' && (await repo.securexDealIdsFor(u.userId)).some((id) => chainDealId(id) === escrowId.toLowerCase());
    if (!mine) return reply.code(403).send({ error: 'only the parties to this deal can read its live record' });
  }
  const decimals = (await securexEnv()).decimals;
  const f = (v: bigint) => ethers.formatUnits(v, decimals);
  return reply.send({
    escrowId, state: on.state, purged, buyer: on.buyer, seller: on.seller, platform: on.platform,
    total: f(on.total), released: f(on.released), guarantyFund: f(on.buffer), fee: f(on.fee), fundSpent: f(on.bufferSpent),
  });
});

/**
 * What withdrawing from my deal address would take, for me to sign. `moving`: the terms, the signature and the
 * withdrawal itself; the listing (my balance and withdrawals) moves nothing.
 */
async function withdrawalTerms(req: any, reply: any, askedNetwork?: unknown, moving = true) {
  const u = req.user;
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return null;
  // A pair (b2b/lifecycle.ts): a purchase's addresses hold nothing; the trader's sale address is collected by SettlX,
  // never withdrawn by the trader, so the trader's amounts never enter the sale's history.
  const paired = dealAddressRefusal(deal, partyOf(u, deal), moving ? 'WITHDRAW' : 'KEY');
  if (paired) { sendRefusal(reply, paired); return null; }
  // A public deal's money leaves only as its payouts and refunds, to the
  // stamped wallets on its own chain: never to a destination or rail chosen here.
  if (dealWithdrawalRefused(deal)) {
    reply.code(403).send({ error: 'a public deal pays out to the wallets agreed on the deal, on its own chain', code: 'ACCOUNT_SECURE_ONLY' });
    return null;
  }
  if (chainOf(deal) !== 'securex') { reply.code(404).send({ error: 'this deal does not settle on SecureX' }); return null; }
  const party = partyOf(u, deal);
  if (!party) { reply.code(403).send({ error: 'only the buyer or the seller withdraws from a deal' }); return null; }
  const network = railNetwork(askedNetwork);
  if (!network) { reply.code(409).send({ error: 'withdrawals are not available on this deployment', code: 'RAIL_UNAVAILABLE' }); return null; }
  const holder = await dealKeyAddress(u.userId, id);
  if (!holder) { reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' }); return null; }
  const env = await securexEnv();
  const balance = await securex()!.sx.tokenBalance(holder);
  return { u, deal, party, network, holder, env, balance };
}

function parseWithdrawal(network: Network, src: any, decimals: number, balance: bigint): { amount: bigint; destination: string } | string {
  let destination = String(src?.destination ?? '').trim();
  const refusal = railFor(network).validateDestination(destination);
  if (refusal) return refusal;
  destination = normaliseWallet(network, destination);
  let amount: bigint;
  try { amount = displayToBase(String(src?.amount ?? ''), decimals); } catch { return 'the amount must be a number'; }
  if (amount <= 0n) return 'the amount must be more than zero';
  if (amount > balance) return `your deal address holds ${ethers.formatUnits(balance, decimals)}`;
  return { amount, destination };
}

/**
 * What each rail can pay out (see rails/availability.ts): everything it holds
 * -- hot wallet, vaults the engine can move, deposits not yet swept -- less
 * what burned withdrawals are already owed. A vault it cannot move (QUARANTINED,
 * or a stamped pair that is not SettlX's) pays nothing out: its balance is at
 * risk, not held (runbook §9.18). `now` is the part the hot wallet can pay at
 * once; the rest is paid after a refill from the vaults (the vault delay).
 *
 * This is what SECURE users may withdraw: what public crypto deals still hold
 * on a chain is set aside there (rails/reserve.ts) and taken off. Public
 * payouts are queued by the public payer and never consult this.
 */
async function currentRailLimits(): Promise<Array<RailLimits & { now: bigint }>> {
  const decimals = (await securexEnv()).decimals;
  // The reserve is read BEFORE what is queued and owed: a payout row created
  // between the two reads is then counted twice for that instant (safe)
  // rather than in neither (which would let secure users take it).
  const reserved = await publicReserved(decimals);
  return applyReserve(await railLimitsBeforeReserve(), reserved);
}

/** What public USD deals still hold on each chain (rails/reserve.ts): what a withdrawal in USD must leave. */
async function publicReserved(decimals: number): Promise<Map<string, bigint>> {
  return reservedByChain(await repo.publicReserveRows(decimals));
}

/**
 * The same for the operators' reports, the BTC deals' beside: one entry per chain, a USD chain's in the USD mirror's units
 * and a Bitcoin network's in mBTC's, never added up. Nothing is limited by the Bitcoin ones: what the rail can take is
 * its treasury's and its ceiling's (RAILS_BITCOIN_MAX_TREASURY).
 */
async function publicReservedOnEveryRail(decimals: number): Promise<Map<string, bigint>> {
  return new Map([...await publicReserved(decimals), ...reservedByChain(await repo.publicReserveRows(BTC.mirrorDecimals, 'BTC'))]);
}

/**
 * What each rail holds and owes, before the public reserve is set aside. A
 * rail that cannot be read now offers nothing (readEachRail): one chain's
 * outage never fails the other chains' withdrawals.
 */
async function railLimitsBeforeReserve(): Promise<Array<RailLimits & { now: bigint }>> {
  const decimals = (await securexEnv()).decimals;
  const drivers = reserveDrivers(decimals);
  return readEachRail(availableRails(), (network) => railLimitsFor(network, decimals, drivers), unreadableRail,
    (msg, detail) => app.log.warn({ detail }, msg));
}

/** One rail's limits (rails/availability.ts railLimitsOf): its hot wallet, movable vaults, unswept deposits, owed, queued and backing. */
async function railLimitsFor(network: Network, decimals: number, drivers: ReturnType<typeof reserveDrivers>) {
  const sx = securex()!.sx;
  const driver = drivers.find((d) => d.network === network);
  return railLimitsOf(network, {
    hot: () => hotBalanceOf(network, decimals),
    inVaults: async () => (driver
      ? sumByMovable(await vaultHoldings(driver, await repo.railVaults(network), (m, x) => app.log.warn({ x }, m))).movable
      : 0n),
    inflow: async () => (driver ? driver.inflowBalance() : 0n),
    owed: () => repo.railOwed(network),
    queued: () => repo.queuedWithdrawalTotal(network),
    backing: () => railBacking(sx, network),
    maxPerWithdrawal: () => maxPerWithdrawalOf(network),
  });
}

/** The Issuer's backing of a rail's origin, in the token the rail mints (rails/rail-of.ts railBackingOf). */
const railBacking = railBackingOf;

/** The Bitcoin rails this deployment runs (rails/bitcoin/adapter.ts): one at most, offered to a public deal in BTC and to nothing else. */
function bitcoinRails(): BitcoinAdapter[] {
  return runningRails().map((n) => knownRail(n)).filter((a): a is BitcoinAdapter => a instanceof BitcoinAdapter);
}

/** A Bitcoin rail's reserves (Phase A: the treasury only, all of it at risk), its backing read in mBTC. */
async function bitcoinReserveOf(a: BitcoinAdapter) {
  const sx = securex()!.sx;
  return bitcoinReserveReport({
    network: a.network, treasuryAddress: a.treasury(), chain: await a.chain(),
    backing: () => railBacking(sx, a.network), owed: () => repo.railOwed(a.network), platformFees: () => platformFeesPaid(a.network), maxTreasury: a.railConfig().maxTreasury,
  });
}

/** My balance on this deal, what each rail can take, the split to propose, and my withdrawals. */
app.get('/v1/deals/:id/securex/withdrawals', { preHandler: requireAuth }, async (req, reply) => {
  // A listing: the trader of a back-to-back sale still reads their address (its balance says when it may be erased).
  const t = await withdrawalTerms(req, reply, undefined, false);
  if (!t) return;
  const rows = (await repo.dealWithdrawals(t.deal.id)).filter((w) => w.userId === t.u.userId);
  const f = (x: string | bigint) => ethers.formatUnits(BigInt(x), t.env.decimals);
  const limits = await currentRailLimits();
  const proposal = t.balance > 0n ? proposeSplit(limits, t.balance) : null;
  return reply.send({
    address: t.holder, balance: f(t.balance),
    rails: await Promise.all(availableRails().map(describeRail)),
    availability: limits.map((l) => {
      const all = freeOn(l) < t.balance ? freeOn(l) : t.balance;
      return { network: l.network, available: f(all), now: f(l.now < all ? l.now : all) };
    }),
    // The split that takes everything out through the rails that can pay it;
    // null when they cannot cover the whole balance right now.
    proposal: proposal?.map((l) => ({ network: l.network, amount: f(l.amount), net: f(withdrawNet(l.amount)) })) ?? null,
    withdrawFeeBps: Number(WITHDRAW_FEE_BPS),
    withdrawals: rows.map((w) => ({
      id: w.id, network: w.network, destination: w.destination, amount: f(w.gross), fee: f(w.fee), net: f(w.net),
      status: w.status, burnTx: w.burnTx, payTx: w.payTx, error: w.error, createdAt: w.createdAt,
    })),
  });
});

type Leg = { network: Network; destination: string; amount: bigint };

/**
 * What the customer is told a rail fixed at the request, leg by leg: its fee
 * and net and the miner fee quoted in it (Bitcoin). Null when no leg's rail
 * fixes one, so a Stellar or EVM withdrawal answers exactly as before.
 */
function quotedLegs(legs: Leg[], refs: Redemption[], decimals: number) {
  if (!refs.some((r) => r.minerFee !== undefined)) return null;
  const f = (v: bigint) => ethers.formatUnits(v, decimals);
  return legs.map((l, i) => {
    const a = withdrawalAmounts(l.amount, refs[i], withdrawNet);
    return {
      network: l.network, destination: l.destination, amount: f(l.amount), fee: f(BigInt(a.fee)), net: f(BigInt(a.net)),
      ...(refs[i].minerFee !== undefined ? { minerFee: f(refs[i].minerFee!) } : {}),
    };
  });
}

/** How many destinations one withdrawal may be spread across. */
const MAX_WITHDRAWAL_LEGS = 10;

/** The legs a request asks for: `legs: [...]`, or the single-leg form. A string is a refusal. */
function parseLegs(src: any, decimals: number, balance: bigint): Leg[] | string {
  const raw: any[] = Array.isArray(src?.legs) ? src.legs : [{ network: src?.network, destination: src?.destination, amount: src?.amount }];
  // Up to ten destinations, on any rails, the same rail several times if
  // wanted: each leg is its own payout, and each rail is checked against
  // what it can pay for all of its legs together.
  if (!raw.length || raw.length > MAX_WITHDRAWAL_LEGS) return `a withdrawal goes to one to ${MAX_WITHDRAWAL_LEGS} destinations`;
  const legs: Leg[] = [];
  for (const r of raw) {
    const network = railNetwork(r?.network);
    if (!network) return `${r?.network ?? 'that rail'} is not available`;
    const w = parseWithdrawal(network, r, decimals, balance);
    if (typeof w === 'string') return w;
    legs.push({ network, ...w });
  }
  return legs;
}

/** The messages a withdrawal needs signed: one permit for its total, and one destination message per leg. */
async function withdrawalMessages(t: NonNullable<Awaited<ReturnType<typeof withdrawalTerms>>>, legs: Leg[], permitDeadline: bigint) {
  const total = legs.reduce((s, l) => s + l.amount, 0n);
  return {
    total,
    permit: await securex()!.sx.redeemPermitDigest(t.holder, total, permitDeadline),
    intents: legs.map((l) => withdrawIntentPayload(t.env.chainId, {
      dealId: t.deal.id, network: l.network, destination: l.destination, amount: l.amount, permitDeadline,
    })),
  };
}

/** Why the rails cannot pay these legs right now, or null. */
async function legsRefusal(t: NonNullable<Awaited<ReturnType<typeof withdrawalTerms>>>, legs: Leg[]): Promise<string | null> {
  return checkLegs(await currentRailLimits(), legs, t.balance, t.env.decimals, (v) => ethers.formatUnits(v, t.env.decimals));
}

/** What to sign for a withdrawal of one or several legs. POST because the legs are a list. */
app.post('/v1/deals/:id/securex/withdrawals/terms', { preHandler: requireAuth }, async (req, reply) => {
  const t = await withdrawalTerms(req, reply);
  if (!t) return;
  const legs = parseLegs(req.body, t.env.decimals, t.balance);
  if (typeof legs === 'string') return reply.code(400).send({ error: legs });
  const refusal = await legsRefusal(t, legs);
  if (refusal) return reply.code(409).send({ error: refusal, code: 'RAIL_SHORT' });
  const permitDeadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const m = await withdrawalMessages(t, legs, permitDeadline);
  const f = (v: bigint) => ethers.formatUnits(v, t.env.decimals);
  return reply.send(bigintsAsStrings({
    permit: m.permit, intents: m.intents, permitDeadline,
    destroy: await destroyPayloadFor(t.deal.id, t.party),
    legs: legs.map((l) => ({ network: l.network, destination: l.destination, amount: f(l.amount), fee: f(l.amount - withdrawNet(l.amount)), net: f(withdrawNet(l.amount)) })),
  }));
});

/** The single-leg form of the above, kept for callers that withdraw to one rail. */
app.get('/v1/deals/:id/securex/withdrawals/sign', { preHandler: requireAuth }, async (req, reply) => {
  const q = req.query as any;
  const t = await withdrawalTerms(req, reply, q?.network);
  if (!t) return;
  const legs = parseLegs(q, t.env.decimals, t.balance);
  if (typeof legs === 'string') return reply.code(400).send({ error: legs });
  const refusal = await legsRefusal(t, legs);
  if (refusal) return reply.code(409).send({ error: refusal, code: 'RAIL_SHORT' });
  const permitDeadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const m = await withdrawalMessages(t, legs, permitDeadline);
  const [l] = legs;
  return reply.send(bigintsAsStrings({
    permit: m.permit, intent: m.intents[0], permitDeadline, network: l.network, destination: l.destination,
    // Once the deal is closed, a withdrawal also carries the holder's
    // attestation that their share is destroyed: what lets the deal be
    // erased once nothing is left to take out (rails/eraser.ts).
    destroy: await destroyPayloadFor(t.deal.id, t.party),
    amount: ethers.formatUnits(l.amount, t.env.decimals),
    fee: ethers.formatUnits(l.amount - withdrawNet(l.amount), t.env.decimals),
    net: ethers.formatUnits(withdrawNet(l.amount), t.env.decimals),
  }));
});

/**
 * Withdraw from my deal address, to one rail or split across several.
 *
 * Every signature is checked here, against my registered deal key, before
 * anything is recorded: the permit for the total (rebuilt from the token's
 * current nonce, so it must be the one the token will accept) and one
 * destination message per leg. Each leg must fit what its rail can pay right
 * now; a rail nothing has fed cannot be used at all. The burns and payouts
 * then run in the background, burn first, leg by leg.
 */
app.post('/v1/deals/:id/securex/withdrawals', { preHandler: requireAuth }, async (req, reply) => {
  const b = (req.body as any) ?? {};
  const t = await withdrawalTerms(req, reply, Array.isArray(b.legs) ? undefined : b.network);
  if (!t) return;
  const legs = parseLegs(b, t.env.decimals, t.balance);
  if (typeof legs === 'string') return reply.code(400).send({ error: legs });
  const refusal = await legsRefusal(t, legs);
  if (refusal) return reply.code(409).send({ error: refusal, code: 'RAIL_SHORT' });
  const permitDeadline = BigInt(Number(b.permitDeadline) || 0);
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (permitDeadline < now + 120n || permitDeadline > now + 7200n) {
    return reply.code(400).send({ error: 'the permit\'s deadline must be between two minutes and two hours away', code: 'SIGNATURE_INVALID' });
  }
  const intentSignatures: unknown[] = Array.isArray(b.intentSignatures) ? b.intentSignatures : [b.intentSignature];
  if (typeof b.permitSignature !== 'string' || intentSignatures.length !== legs.length || intentSignatures.some((s) => typeof s !== 'string')) {
    return reply.code(400).send({ error: 'sign the withdrawal first', code: 'SIGNATURE_REQUIRED' });
  }
  const m = await withdrawalMessages(t, legs, permitDeadline);
  if (!verifyPartySignature(m.permit as any, b.permitSignature, t.holder)
    || m.intents.some((intent, i) => !signedBy(intent, intentSignatures[i] as string, t.holder))) {
    return reply.code(400).send({ error: 'the signatures do not match your key for this deal', code: 'SIGNATURE_INVALID' });
  }

  // Each rail's own reference: Stellar carries it as a memo; the Sepolia
  // payout contract derives it from destination, amount and a nonce, and
  // honours only that one -- so the burn must carry exactly it.
  const refs: Redemption[] = [];
  for (const l of legs) {
    const prepared = await railFor(l.network).prepareWithdrawal(l.destination, l.amount);
    if (typeof prepared === 'string') return reply.code(400).send({ error: prepared });
    refs.push(prepared);
  }
  if (typeof b.destroySignature === 'string') {
    const destroy = await destroyPayloadFor(t.deal.id, t.party);
    const holderKey = await dealPartyKey(repo)(t.u.userId, t.deal.id);
    if (!destroy || !holderKey
      || !verifyEscrowSignature(destroy as any, b.destroySignature, holderKey, (await dealPqLive(repo)(t.deal)) !== null)) {
      return reply.code(400).send({ error: 'the erase attestation does not match your key for this deal', code: 'SIGNATURE_INVALID' });
    }
    await repo.savePartySignature({ dealId: t.deal.id, action: 'destroy', party: t.party, signature: b.destroySignature });
  }
  const batchId = legs.length > 1 ? randomUUID() : null;
  const ids: string[] = [];
  for (const [i, l] of legs.entries()) {
    const row = await repo.createWithdrawal({
      dealId: t.deal.id, userId: t.u.userId, party: t.party, holder: t.holder, network: l.network,
      destination: l.destination, gross: l.amount.toString(),
      ...withdrawalAmounts(l.amount, refs[i], withdrawNet),
      redemptionRef: refs[i].redemptionRef, payoutNonce: refs[i].payoutNonce,
      permitDeadline: permitDeadline.toString(), permitSignature: b.permitSignature, intentSignature: intentSignatures[i] as string,
      batchId, permitValue: batchId ? m.total.toString() : null,
    });
    ids.push(row.id);
    // For the withdrawing party (a back-to-back sale's trader never gets here: B2B_SALE_WITHDRAWAL_REFUSED).
    await repo.recordPartyMoneyAudit(t.deal.id, t.party, t.u.sub, 'WITHDRAWAL_REQUESTED', {
      network: l.network, destination: l.destination, amount: ethers.formatUnits(l.amount, t.env.decimals),
    });
  }
  const quotes = quotedLegs(legs, refs, t.env.decimals);
  return reply.code(201).send({ id: ids[0], ids, status: 'REQUESTED', ...(quotes ? { quotes } : {}) });
});

/**
 * Proof of reserves, for operators: every wallet each rail's reserves sit in
 * (hot wallet, vaults with their owners and age), the transfers between them,
 * and whether what is held covers everything minted and everything owed. What
 * sits in vaults the engine cannot move is `atRisk`, not held, and `shortfall`
 * is what a loss would have to make good (runbook §9.18).
 */
app.get('/v1/rails/reserves', { preHandler: requireOperator }, async (_req, reply) => {
  const decimals = (await securexEnv()).decimals;
  const sx = securex()!.sx;
  const report = await reserveReport(repo, decimals, (network) =>
    railBacking(sx, network),
    { log: (m, x) => app.log.warn({ x }, m) });
  const reserved = await publicReservedOnEveryRail(decimals);
  // Bitcoin (Phase A): the treasury only, all of it at risk, in mBTC. One whose explorer cannot be read now is
  // listed as unavailable, in the same full shape zeroed, never left out and never failing the other rails' report.
  const bitcoin = await Promise.all(bitcoinRails().map(async (a) => {
    try {
      return await bitcoinReserveOf(a);
    } catch (e) {
      app.log.warn({ err: String(e) }, `${a.network}: could not read the Bitcoin treasury`);
      return unavailableBitcoinReserve(a.network, a.treasury(), a.railConfig().maxTreasury);
    }
  }));
  // Each rail in its own mirror's decimals (rails/reserves/view.ts): the USD rails in the deployment's, Bitcoin in mBTC's.
  return reply.send(bigintsAsStrings(reservesView(report, bitcoin, decimals, reserved)));
});

/**
 * Where every unit is, across the bridges (operators). Per origin chain: what
 * sits in deposit addresses not yet swept, the hot wallet and the vaults the
 * engine can move, what sits in vaults it cannot (`atRisk`: not held, a loss to
 * make good, runbook §9.18), what is owed to burned withdrawals, and what
 * SecureX has minted against it. On SecureX: what is minted in all, and where
 * it is -- the platform's hot wallet (company accounts), the escrow (live
 * deals), deal addresses not yet collected. And the two checks that must
 * always hold: everything minted is backed, and the hot wallet holds exactly
 * what company accounts add up to.
 */
app.get('/v1/rails/map', { preHandler: requireOperator }, async (_req, reply) => {
  const cfg = securex();
  const hw = hotWallet();
  if (!cfg || !hw) return reply.code(409).send({ error: 'this deployment has no SecureX accounts', code: 'RAIL_UNAVAILABLE' });
  const env = await securexEnv();
  const f = (v: bigint) => ethers.formatUnits(v, env.decimals);
  const sx = cfg.sx;
  const drivers = reserveDrivers(env.decimals);
  // STUCK needs an operator; HELD is a public deal's payout waiting for the
  // party's wallet to be able to receive: routine, retried every pass, and
  // counted apart so it does not turn the map red.
  const { stuck: stuckAll, held: heldAll } = splitStuckAndHeld(await repo.stuckWithdrawals());
  const reserved = await publicReservedOnEveryRail(env.decimals);
  // Rail by rail: one that cannot be read is shown as unavailable, with nothing counted, and the others as they are.
  // Every rail this deployment runs, Bitcoin's included (in mBTC, its own entry: the treasury, all of it at risk).
  const chains = await readEachRail(runningRails(), async (network) => {
    const btc = bitcoinRails().find((a) => a.network === network);
    if (btc) {
      // In mBTC decimals (rails/bitcoin/reserve.ts bitcoinMapEntry), never the USD mirror's.
      const r = await bitcoinReserveOf(btc);
      const limits = await railLimitsFor(network, env.decimals, drivers);
      return bitcoinMapEntry(r, freeOn(limits), stuckAll.filter((w) => w.network === network), heldAll.filter((w) => w.network === network).length,
        reserved.get(network) ?? 0n);
    }
    const driver = drivers.find((d) => d.network === network);
    const hot = await hotBalanceOf(network, env.decimals);
    const stuck = stuckAll.filter((w) => w.network === network);
    const vaults = driver
      ? (await vaultHoldings(driver, (await repo.railVaults(network)).filter((v) => v.status !== 'RETIRED'), (m, x) => app.log.warn({ x }, m)))
        .map((v) => ({ address: v.address, status: v.status, balance: v.balance, movable: v.movable, unreadable: v.unreadable }))
      : [];
    const { movable: inVaults, atRisk } = sumByMovable(vaults);
    const inDepositAddresses = driver ? await driver.inflowBalance() : 0n;
    const owed = await repo.railOwed(network);
    const minted = await railBacking(sx, network);
    const held = hot + inVaults + inDepositAddresses;
    return {
      network, inDepositAddresses: f(inDepositAddresses), hot: f(hot), vaults: vaults.map((v) => ({ ...v, balance: f(v.balance) })),
      inVaults: f(inVaults), atRisk: f(atRisk), held: f(held), owed: f(owed), mintedOnSecurex: f(minted), covered: held - owed >= minted,
      // Set aside here for public crypto deals (funded, not paid out yet): secure users cannot withdraw it.
      reserved: f(reserved.get(network) ?? 0n),
      stuckPayouts: stuck.length, stuckAmount: f(stuck.reduce((t, w) => t + BigInt(w.gross), 0n)),
      heldPublicPayouts: heldAll.filter((w) => w.network === network).length,
    };
  }, (network): any => ({
    network, unavailable: true,
    // A Bitcoin rail whose explorer cannot be read still says what it is.
    ...(bitcoinRails().some((a) => a.network === network) ? { currency: 'BTC', protected: false } : {}),
    inDepositAddresses: f(0n), hot: f(0n), vaults: [], inVaults: f(0n), atRisk: f(0n), held: f(0n),
    owed: f(0n), mintedOnSecurex: f(0n), covered: false,
    reserved: ethers.formatUnits(reserved.get(network) ?? 0n, mirrorDecimalsOn(network, env.decimals)),
    stuckPayouts: stuckAll.filter((w) => w.network === network).length,
    stuckAmount: ethers.formatUnits(stuckAll.filter((w) => w.network === network).reduce((t, w) => t + BigInt(w.gross), 0n), mirrorDecimalsOn(network, env.decimals)),
    heldPublicPayouts: heldAll.filter((w) => w.network === network).length,
  }), (msg, detail) => app.log.warn({ detail }, msg));
  // Each Bitcoin rail's open sweep, read from our own records: known even while its explorer is not.
  for (const a of bitcoinRails()) {
    const entry: any = chains.find((c: any) => c.network === a.network);
    if (entry) entry.sweeps = await bitcoinSweepsOf(a);
  }
  const token = new ethers.Contract(cfg.token, ['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)'], hw.provider);
  const supply = (await token.totalSupply()) as bigint;
  const inEscrow = (await token.balanceOf(cfg.escrow)) as bigint;
  const inHot = await hotBalance(hw);
  const accounts = displayToBase(await totalBalances(), env.decimals);
  // A public deal's payout passes through the hot wallet between its
  // collection and its burn (rails/public-payouts.ts): no account's money.
  const publicInFlight = await repo.publicPayoutsInHotWallet();
  // And the back-to-back carve-outs not paid to a supplier yet (b2b/supplier-pay.ts).
  const b2bSupplierDue = await repo.b2bSupplierDueInHotWallet();
  // And loan repayments taken from accounts or collections, not yet moved to the lender wallet (loans/transfers.ts).
  const loansInFlight = await loanTransfersInFlight();
  const lw = lenderWallet();
  const openKeys = await repo.openSecurexDealKeys();
  // And what was collected from a financed deal's buyer and waits, recorded nowhere, on a loan not seen delivered
  // (loans/waiting.ts): no account's money until it is credited, refunded or repaid.
  const undelivered = await dealsWithUndeliveredLoans();
  const waiting = await returnsWaitingOnLoans({
    keys: openKeys, undelivered, addressOf: (jwk) => keyAddress(jwk as any),
    collectedFrom: (address) => collectedFrom(hw, address),
    recordedAmong: async (refs) => new Set([...await repo.dealReturnRefsAmong(refs), ...await repo.publicCollectRefsAmong(refs)]),
  });
  const hotCheck = hotWalletAgainstAccounts({ inHot, accounts, publicInFlight, b2bSupplierDue, loansInFlight, loanReturnsWaiting: waiting.amount });
  // Each in its deal's token: the USD deals' in the USD mirror, the BTC deals' in mBTC, added apart.
  const dealAddresses = await onDealAddresses(openKeys, {
    addressOf: (jwk) => keyAddress(jwk as any),
    usd: (a) => sx.tokenBalance(a),
    btc: (chain) => { const t = btcMirrorOn(chain); return t ? (a) => sx.withToken(t).tokenBalance(a) : null; },
  });
  const testMoney = await sx.backing(ethers.id('devnet-test-funds'));
  // Every origin anything was ever minted under, read from the Issuer's own
  // events: today's rails, test money, and origins from earlier deployments.
  const issuer = new ethers.Contract(process.env.SECUREX_ISSUER!, [
    'event Issued(address indexed token, address indexed to, uint256 amount, bytes32 indexed depositRef, bytes32 origin)',
  ], hw.provider);
  const origins = new Set<string>();
  for (const l of await issuer.queryFilter(issuer.filters.Issued(cfg.token), 0, 'latest')) origins.add((l as ethers.EventLog).args[4] as string);
  // The USD mirror against its own origins only (rails/availability.ts backedByOrigins): a Bitcoin origin is mBTC's.
  const { backed, earlierOrigins } = await backedByOrigins(origins, [
    ...availableRails().map((n) => originOf(n)),
    ethers.id('devnet-test-funds'),
  ], (o) => sx.backing(o));
  // And the mBTC mirror against the Bitcoin origins, read in mBTC.
  const btcRails = bitcoinRails();
  // A mirror that cannot be read is said so, and does not take the USD figures down with it.
  const btcRead = btcRails.length ? await btcOnSecurex({
    token: btcRails[0].mirrorToken(),
    supply: async (t) => (await new ethers.Contract(t, ['function totalSupply() view returns (uint256)'], hw.provider).totalSupply()) as bigint,
    origins: async (t) => (await issuer.queryFilter(issuer.filters.Issued(t), 0, 'latest')).map((l) => (l as ethers.EventLog).args[4] as string),
    known: () => btcRails.map((a) => originOf(a.network)), backing: (t, o) => sx.withToken(t).backing(o),
    inHot: (t) => hotBalance(hotWalletFor(hw, t)), inEscrow: (t) => sx.withToken(t).tokenBalance(cfg.escrow),
    publicInFlight: () => repo.publicPayoutsInHotWallet('BTC'),
  }, (msg, detail) => app.log.error({ detail }, msg)) : null;
  const btc = btcRead === 'unread' ? null : btcRead;
  const fBtc = (v: bigint) => ethers.formatUnits(v, BTC.mirrorDecimals);
  // No account holds BTC: the hot wallet's mBTC is the public payouts collected and not burned yet, and nothing else.
  const btcHotCheck = btc && hotWalletAgainstAccounts({
    inHot: btc.inHot, accounts: 0n, publicInFlight: btc.publicInFlight, b2bSupplierDue: 0n, loansInFlight: 0n, loanReturnsWaiting: 0n,
  });
  return reply.send({
    chains,
    securex: {
      minted: f(supply), hotWallet: { address: hw.address, balance: f(inHot) }, companyAccounts: f(accounts),
      inEscrow: f(inEscrow), onDealAddresses: f(dealAddresses.usd), testMoney: f(testMoney),
      publicPayoutsInHotWallet: f(publicInFlight),
      b2bSupplierDueInHotWallet: f(b2bSupplierDue),
      loanRepaymentsInHotWallet: f(loansInFlight),
      loanReturnsWaitingInHotWallet: f(waiting.amount),
      // SettlX's own capital, lent to financed deals (loans/lender-wallet.ts): no account's money, never in the check.
      ...(lw ? { lenderWallet: { address: lw.address, balance: f(await hotBalance(lw)) } } : {}),
      earlierOrigins: f(earlierOrigins),
      // Minted without going through the Issuer (the devnet faucet): backed by nothing.
      mintedOutsideIssuer: f(supply > backed ? supply - backed : 0n),
      // The mBTC mirror (Bitcoin), when this deployment runs a Bitcoin rail: its supply against the Bitcoin origins' backing.
      // And where that mBTC is, in mBTC: the escrow, the hot wallet (public payouts not burned yet), the deal addresses.
      ...(btc ? {
        btc: {
          token: btc.token, minted: fBtc(btc.minted), backed: fBtc(btc.backed), earlierOrigins: fBtc(btc.earlierOrigins),
          hotWallet: fBtc(btc.inHot), publicPayoutsInHotWallet: fBtc(btc.publicInFlight), inEscrow: fBtc(btc.inEscrow),
          onDealAddresses: fBtc(dealAddresses.btc),
        },
      } : {}),
      // BTC deals' addresses whose mBTC could not be read (their rail is off): not zero, unknown.
      ...(dealAddresses.btcUnread ? { btcDealAddressesUnread: dealAddresses.btcUnread } : {}),
    },
    checks: {
      everythingMintedIsBacked: supply === backed,
      ...(btc ? { btcMintedIsBacked: btc.minted === btc.backed } : {}),
      // Not a figure of zero, and not a pass: the mBTC mirror did not answer.
      ...(btcRead === 'unread' ? { btcUnread: true } : {}),
      // A difference is a collection whose payout is not recorded yet (no fee quote: retried every pass), or a fault.
      ...(btcHotCheck ? { btcHotWalletEqualsPayouts: btcHotCheck.equal, btcHotWalletMinusPayouts: fBtc(btcHotCheck.difference) } : {}),
      noStuckPayouts: stuckAll.length === 0,
      // Not a fault: public payouts held until the party's wallet can receive.
      heldPublicPayouts: heldAll.length,
      hotWalletEqualsAccounts: hotCheck.equal,
      hotWalletMinusAccounts: f(hotCheck.difference),
      // Why money in the hot wallet is no account's yet: a financed buyer's returns held until their loan is seen delivered.
      ...(waiting.transfers ? {
        hotWalletNote: `${waiting.transfers} collection(s) from financed deals' buyers, ${f(waiting.amount)} in all, wait in the hot wallet, `
          + 'uncredited and unrefunded, until their loan is seen on the deal address (counted above)',
      } : {}),
    },
  });
});

/**
 * Payouts that keep failing after their burn (rails/withdrawals.ts: STUCK).
 * Still owed -- the collateral never left the chain -- and no longer retried
 * until an operator decides: try again, or give it back to the account.
 *
 * Also a public deal's payouts and refunds that are HELD (the stamped wallet
 * cannot receive, or the payment keeps failing): retried every pass by the
 * payer, never returned to an account; listed with their deal's reference so
 * an operator can reach the party.
 */
app.get('/v1/rails/withdrawals/stuck', { preHandler: requireSettlx }, async (_req, reply) => {
  const env = await securexEnv();
  const rows = await repo.stuckWithdrawals();
  // Each row in the mirror of its network: a Bitcoin payout's amounts are mBTC, and say so.
  const f = (w: { network: string }, v: string) => ethers.formatUnits(BigInt(v), mirrorDecimalsOn(w.network, env.decimals));
  const references = new Map<string, string | null>();
  for (const id of new Set(rows.flatMap((w) => (w.dealId ? [w.dealId] : [])))) {
    references.set(id, (await repo.get(id).catch(() => null))?.reference ?? null);
  }
  // A Bitcoin payout's payment, and the abandon the engine would accept on it now (rails/bitcoin/operator-view.ts).
  const payments = await bitcoinPaymentsOf(rows.filter((w) => bitcoinNetwork(w.network)), bitcoinRails());
  return reply.send(rows.map((w) => ({
    id: w.id, status: w.status, network: w.network, destination: w.destination, amount: f(w, w.gross), net: f(w, w.net),
    ...(bitcoinNetwork(w.network) ? { currency: BTC.code, redemptionRef: w.redemptionRef, payment: payments.get(w.id) ?? null } : {}),
    attempts: w.attempts, error: w.error, createdAt: w.createdAt, updatedAt: w.updatedAt, fromAccount: w.dealId === null,
    purpose: w.purpose, party: w.party, milestoneSeq: w.milestoneSeq,
    deal: w.dealId ? { id: w.dealId, reference: references.get(w.dealId) ?? null } : null,
  })));
});

/**
 * Payouts taken as sent whose Bitcoin payment has not confirmed, in no list of stuck or held ones: where a dead one is
 * found and given up. SettlX operators.
 */
app.get('/v1/rails/bitcoin/unconfirmed', { preHandler: requireSettlx }, async (_req, reply) => {
  const f = (v: string) => ethers.formatUnits(BigInt(v), BTC.mirrorDecimals);
  const rows = (await Promise.all(bitcoinRails().map(bitcoinUnconfirmedOf))).flat();
  return reply.send(rows.map(({ withdrawal: w, payment }) => ({
    id: w.id, status: w.status, network: w.network, destination: w.destination, amount: f(w.gross), net: f(w.net), currency: BTC.code,
    dealId: w.dealId, purpose: w.purpose, party: w.party, milestoneSeq: w.milestoneSeq, redemptionRef: w.redemptionRef, payment,
  })));
});

/** Bitcoin that came for a deal and is not credited, too late or too small: SettlX's to settle with its buyer. SettlX operators. */
app.get('/v1/rails/bitcoin/uncredited', { preHandler: requireSettlx }, async (_req, reply) => {
  // Every Bitcoin network, whether its rail runs now or not: the money came, and is still to be settled while it is off.
  const lists = await Promise.all(BITCOIN_NETWORKS.map((n) => bitcoinUncreditedOf(n.network)));
  const rows = lists.flatMap((l) => l.rows);
  const references = new Map<string, string | null>();
  for (const id of new Set(rows.flatMap((r) => (r.dealId ? [r.dealId] : [])))) {
    references.set(id, (await repo.get(id).catch(() => null))?.reference ?? null);
  }
  return reply.send({
    total: lists.reduce((s, l) => s + l.total, 0),
    rows: rows.map(({ dealId, ...r }) => ({ ...r, deal: dealId ? { id: dealId, reference: references.get(dealId) ?? null } : null })),
  });
});

app.post('/v1/rails/withdrawals/:id/retry', { preHandler: requireSettlx }, async (req, reply) => {
  const w = await repo.withdrawalById((req.params as any).id);
  if (!w || w.status !== 'STUCK') return reply.code(409).send({ error: 'only a stuck payout can be retried' });
  await repo.updateWithdrawal(w.id, { status: 'BURNED', attempts: 0, error: null });
  // For the payout's party: a back-to-back sale's trader's goes to the platform log, never the sale's history.
  if (w.dealId) await repo.recordPartyMoneyAudit(w.dealId, w.party, (req as any).user.sub, 'PAYOUT_RETRY', { withdrawalId: w.id, network: w.network });
  else await repo.recordAudit(null, (req as any).user.sub, 'PAYOUT_RETRY', { withdrawalId: w.id, network: w.network });
  return reply.send({ ok: true });
});

/**
 * Give a stuck payout back: proven unpaid on its chain first, then the
 * amount is minted again on SecureX into the platform hot wallet, under the
 * same chain's origin -- the collateral that backed it never left -- and the
 * company's account is credited. The leg is RETURNED and can never be paid.
 */
app.post('/v1/rails/withdrawals/:id/return', { preHandler: requireSettlx }, async (req, reply) => {
  const w = await repo.withdrawalById((req.params as any).id);
  if (w && isPublicPurpose(w.purpose)) {
    return reply.code(409).send({ error: "a public deal's payout goes only to the wallet stamped on the deal: it is held and retried, never returned to an account" });
  }
  if (!w || w.status !== 'STUCK') return reply.code(409).send({ error: 'only a stuck payout can be returned' });
  if (!(await requireStepUp(req, reply, { op: 'withdrawal-return', withdrawalId: w.id }))) return;
  let r: Awaited<ReturnType<typeof returnStuckPayout>>;
  try {
    r = await returnStuckPayout(repo, w.id, (req as any).user.sub);
  } catch (e) {
    // A BTC payout: there is no BTC ledger to give it back to (accounts/returns.ts).
    if (e instanceof PayoutNotReturnableError) return reply.code(409).send({ error: e.message, code: 'RETURN_REFUSED' });
    throw e;
  }
  if (r.alreadyPaid) return reply.code(409).send({ error: 'it was paid after all: marked paid, nothing returned', code: 'ALREADY_PAID' });
  return reply.send({ ok: true, txHash: r.txHash });
});

/**
 * The Bitcoin rail's operator actions (rails/bitcoin/operator.ts), under the
 * rail's pass lock: a pass running answers 409 BITCOIN_PASS_RUNNING and changes
 * nothing. Each answers exactly what happened, or why nothing did (409
 * NOT_ABANDONED with the reason the chain gives). SettlX operators, with a
 * passkey step-up bound to the sweep or the withdrawal: none of these mints,
 * burns or credits anything, but each frees coins for another payment, or lets
 * a withdrawal be paid afresh.
 */
function bitcoinOperator(): BitcoinOperatorDeps | null {
  const a = bitcoinRails()[0];
  if (!a) return null;
  const cfg = a.railConfig();
  const net = a.network;
  return {
    network: net,
    lock: (fn) => withPassLock(pg, net, fn, BITCOIN_PASS_LOCK_NAMESPACE),
    chain: () => a.chain(),
    payments: (chain) => ({
      network: net, confirmations: cfg.confirmations, treasuryKey: cfg.treasuryKey, chain, store: bitcoinPaymentStore(net), alarms: bitcoinAlarms(net),
    }),
    sweeps: bitcoinSweepStore(net),
    rows: {
      byRedemptionRef: (ref) => repo.withdrawalByRedemptionRef(ref),
      update: (id, patch) => repo.updateWithdrawal(id, patch),
    },
    log: (m, x) => app.log.info({ x }, m),
    alert: (m, x) => app.log.error({ x }, m),
  };
}

/** Give up the open sweep the chain shows nowhere and none of whose inputs it shows spent: its deposits go to the next sweep. */
app.post('/v1/rails/bitcoin/sweeps/:id/abandon', { preHandler: requireSettlx }, async (req, reply) => {
  const d = bitcoinOperator();
  if (!d) return reply.code(404).send({ error: 'this deployment has no Bitcoin rail' });
  const sweepId = String((req.params as any).id);
  const bad = sweepIdRefusal(sweepId);
  if (bad) return reply.code(bad.status).send(bad.body);
  if (!(await requireStepUp(req, reply, { op: 'bitcoin-sweep-abandon', sweepId }))) return;
  const r = await abandonSweepAsOperator(d, sweepId);
  if (r.body.abandoned === true) await repo.recordAudit(null, (req as any).user.sub, 'BITCOIN_SWEEP_ABANDONED', { network: d.network, sweepId });
  return reply.code(r.status).send(r.body);
});

/** Give up a STUCK withdrawal's Bitcoin payment while nothing signed was stored for it: it can then be retried or returned. */
app.post('/v1/rails/bitcoin/payments/:redemptionRef/abandon-unsigned', { preHandler: requireSettlx }, async (req, reply) => {
  const d = bitcoinOperator();
  if (!d) return reply.code(404).send({ error: 'this deployment has no Bitcoin rail' });
  const redemptionRef = String((req.params as any).redemptionRef);
  const bad = redemptionRefRefusal(redemptionRef);
  if (bad) return reply.code(bad.status).send(bad.body);
  if (!(await requireStepUp(req, reply, { op: 'bitcoin-payment-abandon-unsigned', redemptionRef }))) return;
  const r = await abandonUnsignedAsOperator(d, redemptionRef);
  if (r.body.abandoned === true) {
    await repo.recordAudit(null, (req as any).user.sub, 'BITCOIN_PAYMENT_ABANDONED', { network: d.network, redemptionRef, withdrawalId: r.body.withdrawalId, signed: false });
  }
  return reply.code(r.status).send(r.body);
});

/**
 * Give up a signed Bitcoin payment the chain proves can never confirm (every
 * version unknown to every explorer, an input spent N deep by another
 * transaction): its withdrawal goes from PAID to STUCK, for a retry.
 */
app.post('/v1/rails/bitcoin/payments/:redemptionRef/abandon-conflicted', { preHandler: requireSettlx }, async (req, reply) => {
  const d = bitcoinOperator();
  if (!d) return reply.code(404).send({ error: 'this deployment has no Bitcoin rail' });
  const redemptionRef = String((req.params as any).redemptionRef);
  const bad = redemptionRefRefusal(redemptionRef);
  if (bad) return reply.code(bad.status).send(bad.body);
  if (!(await requireStepUp(req, reply, { op: 'bitcoin-payment-abandon-conflicted', redemptionRef }))) return;
  const r = await abandonConflictedAsOperator(d, redemptionRef);
  if (r.body.abandoned === true) {
    await repo.recordAudit(null, (req as any).user.sub, 'BITCOIN_PAYMENT_ABANDONED', {
      network: d.network, redemptionRef, withdrawalId: r.body.withdrawalId, signed: true, conflict: r.body.conflict,
      // A re-run that found the payment already abandoned and moved its row to STUCK (rails/bitcoin/operator.ts).
      already: r.body.already === true,
    });
  }
  return reply.code(r.status).send(r.body);
});

/** Replace every active vault on a rail now, instead of at a month (operators; demonstrates rotation). */
app.post('/v1/rails/reserves/:network/rotate', { preHandler: requireOperator }, async (req, reply) => {
  const { network } = req.params as any;
  if (!availableRails().includes(network)) return reply.code(404).send({ error: 'no such rail here' });
  if (!(await requireStepUp(req, reply, { op: 'reserves-rotate', network }))) return;
  const decimals = (await securexEnv()).decimals;
  const { busy } = await reservesPass(repo, decimals, (m, x) => app.log.info({ x }, m), { rotateNow: network });
  // Another pass holds the rail's lock (the background tick, or a second press): nothing was planned here.
  if (busy.includes(network)) {
    return reply.code(409).send({ error: 'a reserves pass is already running on this rail; nothing was rotated, try again once it ends', code: 'RESERVES_PASS_RUNNING' });
  }
  return reply.send({ ok: true });
});

/**
 * The compliance record of a deal (compliance/record.ts). SettlX operators
 * only -- not the custodian bank -- with a security key, a stated reason, and
 * a line in the access log written BEFORE the record is decrypted.
 */
app.post('/v1/compliance/deals/:id', { preHandler: requireSettlx }, async (req, reply) => {
  const { id } = req.params as any;
  const reason = String((req.body as any)?.reason ?? '').trim();
  if (reason.length < 10) return reply.code(400).send({ error: 'say why you are opening this record (10 characters at least)', code: 'REASON_REQUIRED' });
  if (!(await requireStepUp(req, reply, { op: 'compliance-read', dealId: id }))) return;
  const u = (req as any).user;
  return reply.send(await readCompliance(id, `${u.institution ?? 'SETTLX'}:${u.sub}`, reason));
});

/** Who opened which compliance record, and why. */
app.get('/v1/compliance/access', { preHandler: requireSettlx }, async (req, reply) => {
  const { dealId } = req.query as any;
  return reply.send(await complianceAccessLog(dealId ? String(dealId) : undefined));
});

/** DEVNET: a fresh Stellar testnet account that accepts the asset, to withdraw to. */
app.post('/v1/rails/stellar/test-account', { preHandler: requireAuth }, async (_req, reply) => {
  const rail = stellarRail();
  if (!rail?.issuer || (await securexEnv()).chainId !== DEVNET_CHAIN_ID) {
    return reply.code(409).send({ error: 'test accounts are made on the devnet only', code: 'RAIL_UNAVAILABLE' });
  }
  return reply.code(201).send({ account: await devnetReceiver(rail) });
});

/**
 * Whether this SecureX deal is hybrid (ML-DSA-65 as well as ECDSA), for the browser that signs on it: its signer
 * signs every escrow message of a hybrid deal with both keys, and checks the escrow's binding before it does.
 */
app.get('/v1/deals/:id/securex/pq', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  const pq = await dealPqLive(repo)(deal);
  // The verifier SettlX publishes whatever the switch: a hybrid deal stays hybrid with SECUREX_HYBRID unset.
  return reply.send({ scheme: pq?.scheme ?? null, verifier: pq ? pqVerifierSetting() : null });
});

app.get('/v1/deals/:id/securex/sign/:action', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, action: raw } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  const party = u.role === 'CUSTOMER' && u.userId === deal.buyerId ? 'BUYER'
    : u.role === 'CUSTOMER' && u.userId === deal.sellerId ? 'SELLER' : null;
  if (!party) return reply.code(403).send({ error: 'only the buyer or the seller signs a deal step' });
  const action = parseAction(String(raw));
  if (!action) return reply.code(400).send({ error: `unknown step ${raw}` });
  // Nothing is signed for a release the milestone's inspection has not cleared.
  if (action.kind === 'release' && await inspectionBlocksRelease(reply, id, action.seq)) return;
  // The supplier's carve-out: the trader's alone to see and sign (spec 2026-11-26 D19); the table comes with it so the
  // browser checks every figure before signing.
  if (action.kind === 'rider') {
    const g = await riderSignGate(party, () => riderTableOf(deal), (detail, message) => req.log.warn({ dealId: id, ...detail }, message));
    if (!g.ok) return sendRefusal(reply, g.refusal);
    const { rider } = g;
    const own = await dealKeyAddress(u.userId, id);
    if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
    const { env } = await dealChain(deal);
    const d = await approvalDeal(deal);
    const payload = await payloadFor(env, { ...d, buyer: null, seller: own }, action, { rider });
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    return reply.send(plain({ payload, address: own, party, rider: { ...rider, decimals: env.decimals } }));
  }

  const own = await dealKeyAddress(u.userId, id);
  if (!own) {
    return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  }
  // The deal's own token: a fiat deal's funding permit is in its currency's mirror.
  const { env } = await dealChain(deal);
  // uint256 values as decimal strings: JSON has no bigint, and a Number
  // would lose precision long before a trade's size.
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
  if (action.kind === 'charge') {
    const chargeAmount = await chargeAmountFor(id, action.seq, action.slot ?? 0, env.decimals);
    if (!chargeAmount) return reply.code(409).send({ error: 'there is no inspection fee on this milestone to charge' });
    // One builder for every charge message, the inspection offer's included (chargeSignPayload).
    const r = await chargeSignPayload(deal, u.userId, action, chargeAmount);
    if ('refusal' in r) return reply.code(r.refusal.status).send({ error: r.refusal.error, code: r.refusal.code });
    return reply.send(plain({ payload: r.payload, address: r.address, party }));
  }
  const d = await approvalDeal(deal);
  const [buyer, seller] = await Promise.all([
    deal.buyerId ? dealKeyAddress(deal.buyerId, id) : null,
    deal.sellerId ? dealKeyAddress(deal.sellerId, id) : null,
  ]);
  try {
    const payload = await payloadFor(env, { ...d, buyer, seller }, action);
    return reply.send(plain({ payload, address: own, party }));
  } catch (e) {
    return reply.code(409).send({ error: (e as Error).message, code: 'DEAL_KEY_REQUIRED' });
  }
});

// ===========================================================================
// GUARANTY-FUND TOP-UP: the buyer adds to a live SecureX deal's fund
// (securex/top-up.ts, DealEscrow.topUpBuffer)
// ===========================================================================

/** The deal a top-up names, for its buyer, on SecureX, while its escrow is live; null once it has answered. */
async function topUpDeal(req: any, reply: any): Promise<any | null> {
  const u = req.user;
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return null;
  if (chainOf(deal) !== 'securex' || !deal.escrowContractId) {
    reply.code(404).send({ error: 'this deal does not settle on SecureX' });
    return null;
  }
  if (u.role !== 'CUSTOMER' || u.userId !== deal.buyerId) {
    reply.code(403).send({ error: 'only the buyer adds to their guaranty fund' });
    return null;
  }
  const noTopUp = btcProductRefusal(deal, 'TOP_UP');
  if (noTopUp) { sendRefusal(reply, noTopUp); return null; }
  if (deal.state !== 'ACTIVE' && deal.state !== 'DISPUTED') {
    // A top-up left pending can no longer be retried here: settle it now, so it is found landed or given back.
    await reconcileDealTopUps(repo, deal, topUpLog);
    reply.code(409).send({ error: 'the guaranty fund is topped up while the deal is active' });
    return null;
  }
  return deal;
}

/**
 * What became of the money of a top-up that can never land: what was
 * credited back to the account now, and what reached the deal address and
 * comes back with the account sweep (securex/settlement.ts resolveTopUp).
 */
function voidTopUpMessage(returned: bigint, delivered: bigint, decimals: number): string {
  const money = (v: bigint) => ethers.formatUnits(v, decimals);
  const parts = [
    ...(returned > 0n ? [`${money(returned)} taken from your account for it was credited back to it now`] : []),
    ...(delivered > 0n ? [`${money(delivered)} that reached your deal address comes back to your account with the next sweep`] : []),
  ];
  return `the escrow closed before this top-up could land${parts.length ? `: ${parts.join('; ')}` : ''}`;
}

/** What is left in a deal's fund, as the escrow says, in the token's units; null when it cannot be read. */
async function fundLeft(deal: any): Promise<string | null> {
  try {
    const { sx, env } = await dealChain(deal);
    const onChain = await sx.readDeal(deal.escrowContractId);
    return ethers.formatUnits(onChain.buffer - onChain.bufferSpent, env.decimals);
  } catch (e: any) {
    app.log.warn({ dealId: deal.id, err: e?.message }, 'could not read the guaranty fund');
    return null;
  }
}

/** How the top-up routes log what they cannot write or settle. */
const topUpLog: TopUpLog = (message, detail) => app.log.error(detail, message);

app.get('/v1/deals/:id/securex/top-ups', { preHandler: requireAuth }, async (req, reply) => {
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex' || !deal.escrowContractId) return reply.send({ left: null, topUps: [] });
  const { env } = await dealChain(deal);
  // A read settles what it can: a pending top-up that landed, or that the escrow's closing made void.
  await reconcileDealTopUps(repo, deal, topUpLog);
  // The signatures stay on the server: the list says what was added, when, and how it stands.
  const topUps = (await repo.fundTopUps(deal.id)).map((r) => ({
    id: r.id, seq: r.seq, amount: ethers.formatUnits(BigInt(r.amountBase), env.decimals), status: r.status,
    source: r.source, txHash: r.txHash, createdAt: r.createdAt,
  }));
  return reply.send({ left: await fundLeft(deal), topUps });
});

// SettlX operators settle every pending top-up no one is relaying: a deal no one looks at again still releases its sweep.
app.post('/v1/admin/securex/top-ups/reconcile', { preHandler: requireSettlx }, async (_req, reply) => {
  const rows = await repo.reconcilableFundTopUps(staleSignedBefore());
  const byDeal = new Map<string, typeof rows>();
  for (const r of rows) byDeal.set(r.dealId, [...(byDeal.get(r.dealId) ?? []), r]);
  const reconciled: Array<{ dealId: string; id: string; seq: number; outcome: string }> = [];
  for (const [dealId, dealRows] of byDeal) {
    const deal = await repo.get(dealId);
    if (!deal || chainOf(deal) !== 'securex' || !deal.escrowContractId) continue;
    for (const o of await reconcileDealTopUps(repo, deal, topUpLog, dealRows)) reconciled.push({ dealId, ...o });
  }
  return reply.send({ reconciled });
});

// The two messages the buyer signs for a top-up of `amount`, numbered after the deal's earlier top-ups.
app.get('/v1/deals/:id/securex/top-ups/sign', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await topUpDeal(req, reply);
  if (!deal) return;
  const own = await dealKeyAddress(u.userId, deal.id);
  if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  const { env } = await dealChain(deal);
  const amount = parseTopUpAmount((req.query as any)?.amount, env.decimals, displayToBase(String(deal.totalAmount), env.decimals));
  if (!amount.ok) return reply.code(400).send({ error: amount.error });
  // A pending, unconfirmed top-up is signed again under its own number: only that one can be sent now.
  const slot = topUpSlot(await repo.fundTopUps(deal.id), null, amount.value);
  if (slot.kind === 'refused') return reply.code(409).send({ error: slot.error, code: slot.code });
  const seq = slot.kind === 'new' ? slot.seq : slot.row.seq;
  if (seq > MAX_TOP_UP_SEQ) return reply.code(409).send({ error: 'this deal has had as many top-ups as it can take' });
  const permitDeadline = BigInt(Math.floor(Date.now() / 1000) + TOP_UP_PERMIT_SECS);
  const p = await topUpPayloads(env, deal.id, own, amount.value, seq, permitDeadline);
  return reply.send(JSON.parse(JSON.stringify(
    {
      seq, retry: slot.kind === 'retry', amount: ethers.formatUnits(amount.value, env.decimals), decimals: env.decimals, permitDeadline,
      permit: p.permit, topUp: p.topUp,
    },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
  )));
});

app.post('/v1/deals/:id/securex/top-ups', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await topUpDeal(req, reply);
  if (!deal) return;
  const b = (req.body as any) ?? {};
  const own = await dealKeyAddress(u.userId, deal.id);
  if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  const { env, token } = await dealChain(deal);
  const amount = parseTopUpAmount(b.amount, env.decimals, displayToBase(String(deal.totalAmount), env.decimals));
  if (!amount.ok) return reply.code(400).send({ error: amount.error });
  // A new top-up takes the next number; an unconfirmed one is retried under ITS number and
  // nonce, never a new one, so the escrow's nonce-once rule lets it land at most once.
  const askedSeq = Number(b.seq);
  if (!Number.isInteger(askedSeq)) return reply.code(400).send({ error: 'say which top-up number you signed for' });
  const slot = topUpSlot(await repo.fundTopUps(deal.id), askedSeq, amount.value);
  if (slot.kind === 'refused') return reply.code(409).send({ error: slot.error, code: slot.code });
  const seq = slot.kind === 'new' ? slot.seq : slot.row.seq;
  if (seq > MAX_TOP_UP_SEQ) return reply.code(409).send({ error: 'this deal has had as many top-ups as it can take' });
  // A retry may carry no signatures: the stored ones serve while their permit is still good.
  const stored = slot.kind === 'retry' && !b.permitSignature ? slot.row as any : null;
  const sigs = stored
    ? { permitDeadline: Number(stored.permitDeadline), permitSignature: stored.permitSignature, topUpSignature: stored.topUpSignature }
    : { permitDeadline: Number(b.permitDeadline), permitSignature: b.permitSignature, topUpSignature: b.topUpSignature };
  if (!permitDeadlineOk(sigs.permitDeadline, Math.floor(Date.now() / 1000))) {
    return reply.code(400).send({ error: 'the top-up permit has expired or runs too long; sign it again', code: 'SIGNATURE_INVALID' });
  }
  const payloads = await topUpPayloads(env, deal.id, own, amount.value, seq, BigInt(sigs.permitDeadline));
  const buyerKey = await dealPartyKey(repo)(deal.buyerId, deal.id);
  if (!buyerKey) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  if (!topUpSignedBy(payloads, { permit: sigs.permitSignature, topUp: sigs.topUpSignature }, buyerKey, (await dealPqLive(repo)(deal)) !== null)) {
    if (stored) {
      // The permit kept from the earlier attempt was signed against the token's nonce of then; an attempt
      // that got its permit on chain used that nonce up, so it can no longer be checked, let alone relayed.
      return reply.code(400).send({ error: 'the permit kept from your earlier attempt is no longer good: sign this top-up again', code: 'SIGNATURE_INVALID' });
    }
    return reply.code(400).send({ error: 'those signatures are not from your key for this deal, or not for this top-up', code: 'SIGNATURE_INVALID' });
  }
  const row = slot.kind === 'new'
    ? await repo.insertFundTopUp({ dealId: deal.id, seq, amountBase: amount.value.toString(), ...sigs })
    : await repo.claimFundTopUp(slot.row.id, staleSignedBefore(), sigs);
  if (!row) return reply.code(409).send({ error: 'another top-up of this deal is being sent now: wait for it', code: 'TOPUP_PENDING' });
  const s = securexSettlement(repo, token);
  // Every write made for this top-up from here on checks this hold (securex/settlement.ts TopUpHold).
  const hold = { id: row.id, claim: row.claim };
  // runTopUp (securex/top-up.ts) records the row: FAILED only on proof that nothing moved, never once it landed.
  const out = await runTopUp({ retry: slot.kind === 'retry' }, () => s.topUp(deal, {
    seq, amount: amount.value, permitDeadline: BigInt(sigs.permitDeadline),
    permitSignature: sigs.permitSignature, topUpSignature: sigs.topUpSignature, hold,
  }), topUpBook(repo, deal, row, hold, u.userId, env.decimals, s, topUpLog, { retried: slot.kind === 'retry' }));
  if (out.kind === 'done' && out.recorded) return reply.code(201).send({ txHash: out.txHash, seq, left: await fundLeft(deal) });
  if (out.kind === 'done' || out.kind === 'unconfirmed') {
    // It may yet land, or its money may be on its way, or it landed and is not recorded yet:
    // it stays the deal's one pending top-up until a retry or a read settles it.
    return reply.code(502).send({
      error: out.kind === 'done'
        ? 'the top-up went through but could not be recorded yet; it will be, the next time this deal is read'
        : 'the top-up may have gone through, in whole or in part; it can land only once: retry it, and it will be settled under the same number',
      code: 'TOPUP_UNCONFIRMED',
    });
  }
  if (out.kind === 'void') {
    return reply.code(409).send({ error: voidTopUpMessage(out.returned, out.delivered, env.decimals), code: 'TOPUP_VOID' });
  }
  const e: any = out.error;
  if (e instanceof DepositPendingError) {
    return reply.code(409).send({
      error: `your deal address holds ${ethers.formatUnits(amount.value - e.shortfall, env.decimals)} of the ${ethers.formatUnits(amount.value, env.decimals)} to add`,
      code: 'TOPUP_FUNDS_MISSING',
    });
  }
  if (e instanceof AccountShortError) return reply.code(409).send({ error: e.message, code: 'ACCOUNT_SHORT' });
  if (e instanceof TopUpRefusedError) return reply.code(409).send({ error: e.message, code: 'TOPUP_REFUSED' });
  throw e;
});

/** 503 with the reason, rather than a crash, when SecureX is not configured. */
function securexOr503(reply: any) {
  let cfg;
  try {
    cfg = securex();
  } catch (e) {
    reply.code(503).send({ error: (e as Error).message });
    return null;
  }
  if (!cfg) {
    reply.code(503).send({ error: 'this deployment does not settle on SecureX' });
    return null;
  }
  return cfg;
}

/** Chain id and contract addresses, so a client can build typed data itself. */
app.get('/v1/securex/config', { preHandler: requireAuth }, async (_req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  // No keys. A client needs the domain separator's inputs and nothing else.
  return reply.send({ chainId: cfg.chainId, escrow: cfg.escrow, token: cfg.token });
});

/**
 * The SecureX ledger is read by the platform only: the node is on loopback and
 * no browser talks to it. A customer sees their own wallet's balance here, and
 * nothing else of the ledger.
 */
let securexSymbol: string | undefined;
app.get('/v1/securex/my-balance', { preHandler: requireAuth }, async (req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  const u = (req as any).user;
  const address = u.userId ? await repo.walletForUser(u.userId).catch(() => null) : null;
  if (!address || !ethers.isAddress(address)) return reply.send([]);
  securexSymbol ??= await new ethers.Contract(cfg.token, ['function symbol() view returns (string)'],
    new ethers.JsonRpcProvider(process.env.SECUREX_RPC)).symbol() as string;
  const [raw, decimals] = await Promise.all([cfg.sx.tokenBalance(address), cfg.sx.tokenDecimals()]);
  return reply.send([{ code: securexSymbol, balance: ethers.formatUnits(raw, decimals) }]);
});

/**
 * JSON-RPC to the SecureX node, for SettlX operators only: the settlement
 * walkthrough (SecurexSettlement.tsx) drives the chain from the browser.
 * Chain methods only -- no admin, debug, txpool, miner or consensus calls.
 */
const RPC_ALLOWED = /^(eth_|net_version$|web3_clientVersion$)/;
app.post('/v1/securex/rpc', { preHandler: requireSettlx }, async (req, reply) => {
  const body = req.body as any;
  const calls = Array.isArray(body) ? body : [body];
  if (!calls.length || calls.length > 50 || calls.some((c) => typeof c?.method !== 'string' || !RPC_ALLOWED.test(c.method))) {
    return reply.code(400).send({ error: 'chain methods only (eth_*, net_version)', code: 'RPC_METHOD_REFUSED' });
  }
  const res = await fetch(process.env.SECUREX_RPC!, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return reply.code(res.status).header('content-type', 'application/json').send(await res.text());
});

app.post('/v1/securex/deals', { preHandler: requireAuth }, async (req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  const u = (req as any).user;
  const b = (req.body as any) ?? {};

  for (const f of ['buyer', 'seller', 'platform', 'total', 'deadline', 'contentHash']) {
    if (!b[f]) return reply.code(400).send({ error: `${f} is required` });
  }
  // `dealId` is NOT accepted from the client. It is derived below from the
  // database row, so a caller cannot choose it -- which means it cannot
  // collide with another tenant's deal, cannot squat an id somebody else is
  // about to use, and cannot point this row at an escrow entry it does not own.
  if (!Array.isArray(b.commitments) || b.commitments.length !== 3) {
    return reply.code(400).send({ error: 'commitments must be three bytes32' });
  }

  // PERSIST FIRST, THEN PUT IT ON CHAIN.
  //
  // This order is the point. The chain deal id is derived from the database
  // row's uuid, so the row must exist before the id does -- and the two are
  // then linked by derivation rather than by a mapping table that can drift.
  // Anyone can recompute `keccak256(uuid)` and check.
  //
  // Doing it the other way round -- chain first, row second -- means a failure
  // between the two leaves a funded escrow the application has no record of,
  // which is the worst of the two possible orphans. This way a failure leaves
  // a DRAFT row with no escrow: visible, harmless, and obviously incomplete.
  // THE MONEY, IN BASE UNITS, BEFORE ANYTHING IS WRITTEN.
  //
  // This route used to record `feeBps: 0` and send the chain the price alone.
  // Not an oversight to be patched by changing the 0: the escrow refused to
  // pay anyone but the buyer or the seller, so a 2% written here would have
  // been a receivable nothing on chain could ever collect. The escrow now
  // carries the same model the Stellar contract does -- price, buffer, fee --
  // and this is where the three are worked out.
  //
  //   total   the goods price, as the client sent it
  //   buffer  ten per cent on top, the guaranty fund (BUFFER_BPS)
  //   fee     the secure deal fee setting (2% by default) unless a
  //           SettlX operator (or anyone on the devnet) says otherwise,
  //           paid to the platform out of the buffer at activation
  //
  // Computed from `b.total` in base units with integer arithmetic, not from
  // `displayAmount`. The display string is for people; the chain will pull
  // exactly these numbers from the buyer, and a rounding difference between
  // what we stored and what the escrow holds is a reconciliation fault that
  // surfaces months later.
  // Only SettlX (or anyone on the devnet) may set another fee than the setting.
  const feeBps = relayFeeBps(b.feeBps, u, (await securexEnv()).chainId === DEVNET_CHAIN_ID,
    (await repo.getFeeSettings()).dealFeeSecureBps) as number;
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > BUFFER_BPS) {
    // Above BUFFER_BPS the fee is larger than the fund it is paid from, and
    // the escrow would refuse the deal at creation. Saying so here names the
    // real reason instead of surfacing a revert string.
    return reply.code(400).send({
      error: `feeBps must be a whole number from 0 to ${BUFFER_BPS}: the fee is paid out of the ${BUFFER_BPS / 100}% guaranty fund and cannot exceed it`,
    });
  }
  let total: bigint;
  try { total = BigInt(b.total); } catch {
    return reply.code(400).send({ error: 'total must be an integer amount in token base units' });
  }
  if (total <= 0n) return reply.code(400).send({ error: 'total must be greater than zero' });
  const buffer = (total * BigInt(BUFFER_BPS)) / 10_000n;
  const fee = (total * BigInt(feeBps)) / 10_000n;

  // This route only ever makes a secure deal (a record in the SecureX escrow,
  // stamped SECURE + CRYPTO below), so every customer on it must be secure:
  // a public user deals through POST /v1/deals, where checkCreate stamps the deal.
  {
    const ids = [...new Set([b.buyerId ?? u.userId, b.sellerId ?? u.userId].filter((x) => typeof x === 'string' && UUID_RE.test(x)))];
    const parties = await repo.customerModes(ids);
    if ([...parties.values()].some((p) => p.mode !== 'SECURE')) {
      return reply.code(409).send({ error: 'a SecureX deal is secure: buyer and seller must both be secure', code: 'MODE_MISMATCH' });
    }
  }

  let row: { id: string } | undefined;
  {
    try {
      // A secure deal, in USD: two decimals, and a price of more is refused (repo.create), not rounded away from the escrow's.
      const displayTotal = String(b.displayAmount ?? '0');
      const usd = { rail: 'CRYPTO', currency: null };
      row = await repo.create({
        reference: b.reference ?? `SX-${Date.now()}-${randomUUID().slice(0, 8)}`,
        buyerId: b.buyerId ?? u.userId,
        sellerId: b.sellerId ?? u.userId,
        fundingCurrency: 'USDC',
        payoutCurrency: 'USDC',
        totalAmount: displayTotal,
        feeBps,
        feeAmount: dealFee(displayTotal, feeBps, usd),
        feePayer: 'BUYER',
        bufferAmount: dealFee(displayTotal, BUFFER_BPS, usd),
        assetDescription: b.assetDescription,
        // Secure by construction: this route writes a record into the
        // SecureX escrow, which is how secure deals settle. Its parties were
        // checked to be secure above.
        privacy: 'SECURE',
        rail: 'CRYPTO',
        context: { chain: 'securex' } as any,
        settlementChain: 'securex',
      // An invitation email naming this deal is queued only once it is on chain (below): a failure before that
      // leaves an orphan DRAFT, which no email must name.
      }, { queueInviteEmail: false });
      // Paid in one release of the whole price: milestone 1, which the
      // release relay below takes as the only release this deal has.
      await repo.replaceMilestones(row.id, [{ seq: 1, title: 'Settlement', pct: 100 }]);
    } catch (e) {
      return reply.code(400).send({ error: `could not record the deal: ${(e as Error).message}` });
    }
  }

  // keccak256 of the row's uuid. Deterministic, so anybody holding either
  // identifier can recompute the other and check -- no mapping table to drift.
  const chainDealId = keccak256(toUtf8Bytes(row!.id));

  try {
    const { txHash } = await cfg.sx.createDeal({
      dealId: chainDealId, buyer: b.buyer, seller: b.seller, platform: b.platform,
      total, buffer, fee, deadline: BigInt(b.deadline),
      contentHash: b.contentHash,
      commitments: b.commitments as [string, string, string],
      // Content is opaque ciphertext to this service. It is written to the
      // chain as given and never inspected: the platform is not a key holder
      // for a deal's contents and must not become one by reading them here.
      content: Uint8Array.from(Buffer.from(String(b.content ?? ''), 'base64')),
    });
    if (row) {
      // The deal is recorded, has its milestone and is on chain, so it is live: the email of a pending invitee may name
      // it. Queued before the escrow attach and the audit, so neither failing can skip it (it never throws).
      await repo.queueInviteEmailsForDeal(row as any);
      // The row now points at the escrow it actually has. `escrowContractId`
      // held Stellar's contract id; on SecureX the equivalent identifier is
      // the deal id inside one shared escrow, so it carries that. Same column,
      // same meaning -- "which on-chain thing is this row".
      await repo.attachSecurexEscrow(row.id, cfg.escrow, chainDealId);
      await repo.recordAudit(row.id, u.userId, 'SECUREX_DEAL_CREATED', { dealId: chainDealId, txHash });
    }
    return reply.code(201).send({
      txHash, dealId: chainDealId, dealRowId: row!.id,
      // What `fund` will pull, so the buyer's client approves exactly this
      // and not the price alone. Strings: these are uint256 base units and
      // JSON numbers lose precision well before a real trade's size.
      total: total.toString(), buffer: buffer.toString(), fee: fee.toString(),
      toFund: (total + buffer).toString(),
    });
  } catch (e) {
    return reply.code(502).send({ error: (e as Error).message });
  }
});

/**
 * The deal row behind a SecureX deal id the relay was given, or null once it
 * has answered. A chain deal this database has no row for is not relayed:
 * who its parties are, and what its milestones pay, is known only from the row.
 */
async function relayedDeal(reply: any, chainDealId: unknown): Promise<any | null> {
  const id = typeof chainDealId === 'string' && /^0x[0-9a-fA-F]{64}$/.test(chainDealId)
    ? await repo.idBySecurexDealId(chainDealId) : null;
  const deal = id ? await repo.get(id) : null;
  if (!deal) reply.code(404).send({ error: 'no deal of this platform has that SecureX deal id' });
  return deal;
}

/**
 * The database half of a relayed activation, once the escrow is Active. A
 * deal provisioned at finalisation (ACCEPTED, its escrow funded by the
 * finalisation) is activated as the finalise route activates it
 * (finalizeActivation): FINALISE through the state machine, its activation
 * time, its inspection orders. A deal this relay opened
 * (POST /v1/securex/deals) is a DRAFT, which the state machine has no
 * FINALISE from: it is set ACTIVE with the chain, and its inspected
 * milestones get their orders the same way.
 */
async function finalizeRelayedActivation(deal: any, chainDealId: string): Promise<void> {
  if (deal.state === 'ACCEPTED') {
    await finalizeActivation(deal.id);
    return;
  }
  await repo.setSecurexDealState(chainDealId, 'ACTIVE');
  await repo.markActivated(deal.id);
  await openInspectionOrders(deal.id);
}

// The relay takes only the nonce of the step it relays (securex/relay.ts): a
// release only a milestone's own release nonce, for that milestone's amount
// and recipient, recorded as the cosign route records it, so a milestone is
// paid once and its record follows. Not dead code: the escrow keeping each
// operation's nonces apart does not make this check redundant.
app.post('/v1/securex/deals/:dealId/activate', { preHandler: requireAuth }, async (req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  const u = (req as any).user;
  const { dealId } = req.params as any;
  const { nonce, sigs } = (req.body as any) ?? {};

  // Two, because the contract needs two. Rejecting here costs a round trip
  // instead of a reverted transaction, and says which is which.
  if (!Array.isArray(sigs) || sigs.length < 2) {
    return reply.code(400).send({
      error: "activate needs both counterparties' signatures; the escrow refuses one",
    });
  }
  const deal = await relayedDeal(reply, dealId);
  if (!deal) return;
  // Only the deal's own parties, and SettlX, relay its signatures.
  if (!(await resolveApprover(req, reply, deal, ['SETTLX', 'BUYER', 'SELLER']))) return;
  const refusal = activateNonceRefusal(nonce);
  if (refusal) return reply.code(refusal.status).send({ error: refusal.error, code: refusal.code });
  // A linked sale's escrow may have been funded outside the engine (DealEscrow.fund is open to anyone holding the
  // buyer's allowance), so its rider is made sure of here, while the escrow still takes one (spec 2026-11-26 D1):
  // once Active it never can, and every release would pay the trader the whole tranche. Answered on its own, never
  // through the catch below, which echoes the relay's message.
  const riderRefusal = await riderBeforeActivation(
    async () => securexSettlement(repo, await dealToken(repo, deal)).ensureRider({ ...deal, escrowContractId: dealId }),
    req.log, deal.id,
  );
  if (riderRefusal) return reply.code(riderRefusal.status).send(riderRefusal.body);
  try {
    const { txHash } = await cfg.sx.activateDeal(dealId, NONCE.activate, sigs);
    await repo.recordAudit(deal.id, u.userId, 'SECUREX_DEAL_ACTIVATED', { dealId, txHash });
    // Move the row with the chain. A Deals screen showing DRAFT for a deal
    // the escrow considers Active is worse than no screen at all.
    await finalizeRelayedActivation(deal, dealId);
    return reply.send({ txHash });
  } catch (e) {
    return reply.code(502).send({ error: (e as Error).message });
  }
});

app.post('/v1/securex/deals/:dealId/release', { preHandler: requireAuth }, async (req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  const u = (req as any).user;
  const { dealId } = req.params as any;
  const { to, amount, nonce, sigs } = (req.body as any) ?? {};

  if (!to || !amount) return reply.code(400).send({ error: 'to and amount are required' });
  if (!Array.isArray(sigs) || sigs.length < 2) {
    return reply.code(400).send({ error: 'release needs a quorum; the escrow refuses one signature' });
  }
  const deal = await relayedDeal(reply, dealId);
  if (!deal) return;
  if (!(await resolveApprover(req, reply, deal, ['SETTLX', 'BUYER', 'SELLER']))) return;
  const milestones = await repo.listMilestones(deal.id);
  const milestone = releaseNonceSeq(nonce, milestones.map((m: any) => m.seq));
  if ('refusal' in milestone) {
    return reply.code(milestone.refusal.status).send({ error: milestone.refusal.error, code: milestone.refusal.code });
  }
  // After the party check, as on the milestone release routes: the gate's answer tells the inspection outcome.
  if (await inspectionBlocksRelease(reply, deal.id, milestone.seq)) return;
  try {
    // The release the milestone routes would send (securex/settlement.ts releaseMilestone), paid to the
    // escrow's own seller: on a deal provisioned at finalisation that is the seller's registered deal key
    // (provision writes it, and dealKeyLocked keeps it once the escrow exists), on one opened through
    // this relay the only seller there is.
    const { env } = await dealChain(deal);
    const seller = (await cfg.sx.readDeal(dealId)).seller;
    const expected = await expectedRelease(env, { ...(await approvalDeal(deal)), buyer: null, seller }, milestone.seq);
    const mismatch = releaseMismatch({ to, amount }, expected);
    if (mismatch) return reply.code(mismatch.status).send({ error: mismatch.error, code: mismatch.code });
    const { txHash } = await cfg.sx.releaseTo(dealId, expected.to, expected.amount, expected.nonce, sigs);
    await repo.recordAudit(deal.id, u.userId, 'SECUREX_DEAL_RELEASED', { dealId, seq: milestone.seq, to: expected.to, amount: expected.amount.toString(), txHash });
    // Read the state back rather than assuming: a partial release leaves the
    // deal Active, and only the contract knows whether this one finished it.
    const allReleased = (await cfg.sx.readDeal(dealId)).state === 'Settled';
    // This release paid the milestone's one release nonce, so no co-signature will ever pay it: what the cosign
    // route records after its release is recorded here, by the same function. The row's state moves only through
    // the state machine (maybeComplete), as there; a partial release leaves it as it is, Disputed included.
    const m = milestones.find((x: any) => x.seq === milestone.seq)!;
    await recordMilestoneReleased(milestoneReleasedDeps, deal.id, m, txHash, allReleased);
    return reply.send({ txHash });
  } catch (e) {
    return reply.code(502).send({ error: (e as Error).message });
  }
});

app.get('/v1/securex/deals/:dealId', { preHandler: requireAuth }, async (req, reply) => {
  const cfg = securexOr503(reply);
  if (!cfg) return;
  const { dealId } = req.params as any;
  // Its parties' addresses, total and what was released: a party's or SettlX's to read, as the relay routes are
  // (final review M6), never anyone's who learned the escrow id.
  const deal = await relayedDeal(reply, dealId);
  if (!deal) return;
  if (!(await resolveApprover(req, reply, deal, ['SETTLX', 'BUYER', 'SELLER']))) return;
  try {
    const d = await cfg.sx.readDeal(dealId);
    return reply.send({
      ...d,
      total: d.total.toString(),
      released: d.released.toString(),
      deadline: d.deadline.toString(),
    });
  } catch (e) {
    return reply.code(502).send({ error: (e as Error).message });
  }
});

// ===========================================================================
// KEY VAULT
//
// The client derives every deal key from a random vault secret and encrypts
// that secret under a passphrase this service never sees. What lives here is
// the ciphertext and the recovery shares -- none of which opens anything
// without a key held elsewhere.
//
// So these endpoints are deliberately dumb. They store and return opaque
// blobs and validate only shape. A server that understood the contents would
// be a server that could decrypt them.
// ===========================================================================

/**
 * The public keys the recovery shares are wrapped to.
 *
 * Public by definition, but behind auth anyway: they identify which admins a
 * deployment uses, and there is no reason to publish that to anyone who asks.
 *
 * The user's own holder keys derive from their recovery code, which their
 * browser generates with the vault and shows them once (recovery-code.ts in
 * @settlx/shared). So the client supplies them rather than reading them here
 * -- the server never sees the code and must not be the one to choose it.
 */
app.get('/v1/vault/holders', { preHandler: requireAuth }, async (_req, reply) => {
  // ONE key, not two. The platform used to hold two of the three shares, which
  // meant it could assemble any user's vault on its own. It now holds one, and
  // the other two are the user's recovery-code key and the browser's device key —
  // neither of which the server has ever seen or may choose.
  const platform = process.env.VAULT_HOLDER_PLATFORM_PUBKEY;
  // The platform's ML-KEM-768 key: every share is sealed with it around the ECIES wrapping (share-kem.ts), so a
  // quantum computer that breaks the secp256k1 key above still opens nothing. Missing or malformed is a 503, as for
  // the ECIES key: a vault whose platform share has no post-quantum layer is the thing this exists to stop.
  const platformKem = platformKemPublicKey();
  if (platform && !platformKem.ok) {
    return reply.code(503).send({ error: platformKem.error });
  }
  if (!platform) {
    // Refusing beats returning a partial set: a client that wrapped only two
    // of three shares would produce a vault that cannot be recovered, and
    // would not find out until someone tried.
    return reply.code(503).send({
      error: 'the platform recovery holder is not configured on this ' +
        'deployment (VAULT_HOLDER_PLATFORM_PUBKEY). Refusing to let a client ' +
        'create a vault that could never be recovered.',
    });
  }
  return reply.send({ platform, platformKem: (platformKem as { key: string }).key });
});

/**
 * Begin the ceremony that yields the key to a user's vault.
 *
 * Its own route rather than the login or step-up ones. `login/begin` runs
 * before a session exists and would be the wrong ceremony for an authenticated
 * user; `step-up/begin` binds a challenge to a money-moving operation, and
 * opening a vault is not one — it authorises nothing on its own.
 *
 * Nothing is completed server-side, and that is not an omission. The security
 * here is the authenticator holding a key it will not release: a wrong PRF
 * output simply fails to decrypt the vault, in the browser. There is no
 * assertion for this server to check and no secret for it to learn.
 *
 * The PRF salt is not sent here either. It lives in the wrapped vault blob the
 * client already holds, and the client attaches the `prf` extension itself
 * before calling the authenticator. Routing it through this server would add a
 * round trip to move a value that started on the client — and the options are
 * serialised to JSON on the way back, which turns a Uint8Array inside
 * `extensions` into `{"0":12,"1":88,…}` rather than base64url. The server
 * issues the challenge; the extension is the browser's business.
 */
app.post('/v1/vault/unlock/begin', { preHandler: requireAuth, config: mfaRateLimit }, async (req, reply) => {
  const u = (req as any).user;
  if (!mfa.webAuthnConfigured()) {
    return reply.code(503).send({ error: 'WebAuthn is not configured on this deployment' });
  }

  const subject: mfa.Subject = { id: u.sub, kind: u.role, userId: u.userId ?? u.sub };
  if (!(await mfa.hasFactor(subject.id, 'WEBAUTHN'))) {
    return reply.code(409).send({
      error: 'register a passkey before creating or opening a vault',
      code: 'VAULT_PASSKEY_REQUIRED',
    });
  }
  return reply.send(await mfa.beginWebAuthnAssertion(subject, 'STEP_UP', 'vault-unlock'));
});

app.get('/v1/vault', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const row = await repo.getVault(u.userId);
  if (!row) return reply.code(404).send({ error: 'no vault' });
  return reply.send({
    wrapped: row.wrapped,
    commitments: row.commitments,
    version: row.version,
    createdAt: row.createdAt,
    // The user's OWN share, and no other. The device's and the platform's stay
    // here: a client that could fetch two shares could recover its own vault
    // unaided, which would make the passkey pointless and hand an attacker
    // with a stolen session everything.
    share: (row.shares as Record<string, string>)?.user ?? null,
  });
});

app.post('/v1/vault', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { wrapped, shares, commitments, accountAddress } = (req.body as any) ?? {};

  // v1 is passphrase-wrapped, v2 is wrapped under a passkey's PRF output. Both
  // are opaque here — the server stores the blob and cannot open either.
  if (!wrapped || (wrapped.v !== 1 && wrapped.v !== 2) || typeof wrapped.salt !== 'string'
      || typeof wrapped.iv !== 'string' || typeof wrapped.sealed !== 'string') {
    return reply.code(400).send({ error: 'wrapped must be a v1 or v2 WrappedVault' });
  }
  const holders = ['user', 'device', 'platform'];
  if (!shares || holders.some((h) => typeof shares[h] !== 'string' || !shares[h])) {
    return reply.code(400).send({ error: `shares must carry all of: ${holders.join(', ')}` });
  }
  // Every share must carry the ML-KEM-768 layer. A share with ECIES alone is what a database dump plus a future
  // quantum computer opens, so a client that still produces one (an old cached bundle) is refused, not stored.
  const bare = holders.filter((h) => !wellFormedSealedShare(shares[h]));
  if (bare.length) {
    return reply.code(400).send({
      error: `the ${bare.join(', ')} share${bare.length > 1 ? 's are' : ' is'} not sealed with ML-KEM-768: ` +
        'reload the page and create the vault again',
      code: 'VAULT_SHARE_NOT_PQ',
    });
  }
  if (!Array.isArray(commitments) || commitments.length !== 3
      || commitments.some((c: unknown) => typeof c !== 'string')) {
    return reply.code(400).send({ error: 'commitments must be three strings' });
  }
  // The vault's account address, which vault-recover checks a recovered secret against. Public, and checked for
  // shape only: the server cannot know whether it derives from the vault, and does not need to.
  if (typeof accountAddress !== 'string' || !ethers.isAddress(accountAddress)) {
    return reply.code(400).send({
      error: 'accountAddress must be the vault\'s account address: reload the page and create the vault again',
      code: 'VAULT_ACCOUNT_ADDRESS_MISSING',
    });
  }

  try {
    const row = await repo.createVault({
      userId: u.userId, wrapped, shares, commitments, accountAddress: ethers.getAddress(accountAddress),
    });
    await repo.recordAudit(null, u.userId, 'VAULT_CREATED', { version: row.version });
    return reply.code(201).send({ version: row.version, createdAt: row.createdAt });
  } catch (e) {
    // Already has one. A 409 rather than a 500: the client's move is to
    // change the passphrase, not to retry.
    return reply.code(409).send({ error: (e as Error).message });
  }
});

app.put('/v1/vault/passphrase', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { wrapped } = (req.body as any) ?? {};
  if (!wrapped || wrapped.v !== 1 || typeof wrapped.sealed !== 'string') {
    return reply.code(400).send({ error: 'wrapped must be a v1 WrappedVault' });
  }
  // Only the wrapping changes. The vault secret and its shares are unchanged,
  // so every deal key the user has ever derived still derives.
  try {
    const row = await repo.rewrapVault(u.userId, wrapped);
    await repo.recordAudit(null, u.userId, 'VAULT_PASSPHRASE_CHANGED', { version: row.version });
    return reply.send({ version: row.version });
  } catch (e) {
    return reply.code(404).send({ error: (e as Error).message });
  }
});

app.get('/v1/signing-keys/me', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const subjectId = u.userId;
  const { dealId } = req.query as any;
  const key = await repo.getSigningKey(subjectId, dealId);
  if (!key) return reply.send({ hasKey: false, scope: 'NONE' });
  return reply.send({ hasKey: true, scope: key.dealId ? 'DEAL' : 'ACCOUNT' });
});

// ===========================================================================
// LC DOCUMENTS — encrypted IPFS storage
// ===========================================================================

app.post('/v1/deals/:id/presentations/:pid/documents', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const { id, pid } = req.params as any;
  // Previously unguarded beyond `requireAuth`: any authenticated user could
  // inject a forged document into another party's LC presentation and have it
  // written into that deal's audit chain.
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  const file = await (req as any).file();
  if (!file) return reply.code(400).send({ error: 'no file' });

  const plaintext = await file.toBuffer();
  const fields = file.fields ?? {};
  const docType = (fields.docType?.value as string) ?? 'UNSPECIFIED';
  const requiredDocumentId = (fields.requiredDocumentId?.value as string) ?? null;
  const signature = (fields.signature?.value as string) ?? null;

  // 1. encrypt under a key of its own, bound to this document and its deal. The ids as the row will hold them:
  // the URL may spell the deal's in capitals, and the file would then not open.
  const doc = { id: randomUUID(), dealId: String(deal.id) };
  const blob = await sealDealDocument(keys(), doc, plaintext);

  // 2. verify the signature covers THIS document (plaintext hash)
  if (signature) {
    const subjectId = u.userId;
    const key = await repo.getSigningKey(subjectId, id);
    if (!key) return reply.code(400).send({ error: 'no signing key registered' });
    const payload = { dealId: id, presentationId: pid, sha256: blob.sha256, docType };
    const ok = await verifySignature(key.publicKeyJwk as any, payload, signature);
    if (!ok) return reply.code(400).send({ error: 'signature verification failed' });
  }

  // 3. store the ciphertext in the private blob store.
  //
  // Not IPFS. The blob is encrypted either way, but a CID cannot be
  // unpublished: pinning made every LC presentation permanently retrievable by
  // anyone who learned the hash, leaving its encryption as the only thing
  // between a leaked key and the document. See
  // blob-store.ts.
  const storageRef = await putBlob(blob.ciphertext);

  // 4. persist
  const row = await repo.addPresentedDocument({
    ...doc,
    presentationId: pid,
    requiredDocumentId,
    filename: file.filename,
    docType,
    storageRef, iv: blob.iv, authTag: blob.authTag, wrappedKey: blob.wrappedKey, sha256: blob.sha256,
    signature, signerSubjectId: signature ? u.userId : null,
  });

  await repo.recordAudit(doc.dealId, u.userId, 'LC_DOCUMENT_PRESENTED', {
    presentationId: pid, docType, storageRef, sha256: blob.sha256, signed: !!signature,
  });

  return reply.code(201).send({ id: row.id, storageRef, sha256: blob.sha256, signed: !!signature });
});

app.get('/v1/presented-documents/:docId/content', { preHandler: requireAuth }, async (req, reply) => {
  const { docId } = req.params as any;
  const doc = await repo.getPresentedDocument(docId);
  if (!doc) return reply.code(404).send({ error: 'not found' });

  // The authorisation this route was missing. It previously decrypted and
  // returned an LC presentation — bill of lading, commercial invoice,
  // certificate of origin — to ANY authenticated account, which defeated the
  // at-rest encryption entirely: the server holds the key and was handing the
  // plaintext to whoever asked.
  //
  // Fails closed on a row with no deal_id (rows written before migration 0007),
  // because such a row cannot be authorised at all. Serving it would be the
  // exact behaviour being fixed.
  if (!doc.dealId) {
    return reply.code(409).send({ error: 'document is not linked to a deal and cannot be authorised' });
  }
  if (!(await loadDealForCaller(req, reply, String(doc.dealId)))) return;

  // Resolves both the private store and the legacy IPFS CIDs written before
  // the move — those documents still have to be retrievable.
  const ciphertext = await getBlob(doc.storageRef);
  let plaintext: Buffer;
  try {
    plaintext = await openDealDocument(keys(), { ...doc, dealId: String(doc.dealId) }, ciphertext);
  } catch {
    return reply.code(502).send({ error: 'decryption/integrity check failed' });
  }

  reply.header('Content-Type', 'application/octet-stream');
  reply.header('Content-Disposition', contentDisposition('attachment', String(doc.filename ?? 'download')));
  return reply.send(plaintext);
});

// ===========================================================================
// ASSISTANT — advisory only (never mutates data itself; see assistant.ts)
// ===========================================================================

const assistantRateLimitConfig = {
  rateLimit: {
    max: 20,
    timeWindow: '10 minutes',
    keyGenerator: (req: any) => req.user?.userId ?? req.user?.sub ?? req.ip,
  },
};

app.post('/v1/assistant/chat', { preHandler: requireAuth, config: assistantRateLimitConfig }, async (req, reply) => {
  const u = (req as any).user;
  const b = req.body as any;
  if (!Array.isArray(b?.messages) || b.messages.length === 0) {
    return reply.code(400).send({ error: 'messages required' });
  }
  try {
    const reply_ = await chatWithAssistant(b.messages, { role: u.role, party: u.party });
    return { reply: reply_ };
  } catch (e: any) {
    req.log.error(e);
    return reply.code(502).send({ error: 'assistant unavailable' });
  }
});

app.post('/v1/assistant/autofill', { preHandler: requireAuth, config: assistantRateLimitConfig }, async (req, reply) => {
  const u = (req as any).user;
  if (u.role !== 'CUSTOMER' || u.party !== 'BUYER') {
    return reply.code(403).send({ error: 'only a buyer can use deal autofill' });
  }
  const b = req.body as any;
  if (!b?.description || typeof b.description !== 'string') {
    return reply.code(400).send({ error: 'description required' });
  }
  try {
    const fields = await autofillDealForm(b.description);
    return fields;
  } catch (e: any) {
    req.log.error(e);
    return reply.code(502).send({ error: 'assistant unavailable' });
  }
});

// ===========================================================================
// BOOT
// ===========================================================================

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? APP_ORIGIN)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/**
 * Origin check on every state-changing request (defense in depth against CSRF).
 *
 * The `text/plain` content-type parser above already neutralises the classic
 * CORS-simple-request trick for JSON-shaped bodies. It does not cover
 * `multipart/form-data` — also a CORS-simple content type — which the photo,
 * document and CSV-import upload routes accept. A plain cross-site
 * `<form enctype="multipart/form-data">` targeting one of those routes is
 * never preflighted, so it would ride the victim's session cookie with
 * `COOKIE_SAMESITE=none` (required for cross-origin frontend/API deployments)
 * unless something else stops it.
 *
 * Browsers attach `Origin` on every cross-origin fetch/XHR/form POST, so
 * requiring it to match `ALLOWED_ORIGINS` whenever it is present closes that
 * gap without depending on which content-type parser handled the body. Only
 * mutating methods are checked — GETs cannot change state. Requests with no
 * `Origin` header (same-origin navigations in older browsers, and
 * non-browser callers such as simulation-engine hitting the API directly)
 * are left alone, since CSRF is a browser/cookie phenomenon.
 */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
app.addHook('onRequest', async (req, reply) => {
  if (!MUTATING_METHODS.has(req.method)) return;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return reply.code(403).send({ error: 'origin not allowed' });
  }
});

// The escrow is 2-of-3 between the buyer, the seller and SettlX. Two of those
// three seats are custodial wallets whose signature is produced by
// PLATFORM_SIGNER, so the key that matters is no longer the arbitration key: if
// PLATFORM_SIGNER_SECRET and SETTLX_SECRET are the same secret, one key fills
// the SettlX seat AND a party seat and satisfies the threshold alone. Distinct
// keys on one host are still not independent custody, but they are at least not
// a single point of total failure. A code-level check cannot fix either — that
// needs self-custodied party wallets — but it can say so out loud instead of
// letting "2-of-3" imply three independent parties.
//
// Reads through secretOrUndefined rather than process.env: under
// SECRET_PROVIDER=file or command the secrets never reach the environment, and
// the old env-only version of this check silently passed.
function warnIfSignerKeysAreNotIndependent() {
  const settlx = secretOrUndefined('SETTLX_SECRET');
  const platform = secretOrUndefined('PLATFORM_SIGNER_SECRET');
  if (!settlx || !platform) return;
  if (settlx === platform) {
    app.log.warn(
      '⚠ SETTLX_SECRET and PLATFORM_SIGNER_SECRET are identical — that one key holds ' +
      'the SettlX seat and also signs for the buyer and seller addresses, so it meets ' +
      'the 2-of-3 threshold alone and the escrow protects nobody.',
    );
  } else {
    app.log.warn(
      'escrow quorum is buyer + seller + SettlX, but party wallets are custodial: ' +
      'PLATFORM_SIGNER signs for the buyer and the seller, and both keys live on this ' +
      'host. The separation is structural, not cryptographic, until party wallets are ' +
      'self-custodied — required before handling real funds.',
    );
  }
}

async function start() {
  try {
    // Before anything signs or decrypts. Under SECRET_PROVIDER=env this is a
    // no-op over the environment; under `file` or `command` it is the only
    // point at which the keys are fetched, and every later read is served from
    // memory rather than from the environment.
    const { loaded, missing } = await initSecrets(BOOT_SECRETS);
    // @settlx/settlement holds every Stellar signing path. Installing the
    // resolver here is what makes those keys follow the same custody as the
    // rest; without it they would still be read straight from the environment.
    const { setSecretResolver } = await import('@settlx/settlement');
    setSecretResolver(secretOrUndefined);
    app.log.info(
      { provider: secretProvider(), loaded: loaded.length, missing },
      'secrets resolved',
    );

    warnIfSignerKeysAreNotIndependent();
    // The hybrid switch, the published verifier and the SettlX seat's post-quantum seed: refused here, before anything
    // is served, rather than at a funding (securex/pq-deal.ts). The messages never carry a secret's value.
    checkHybridSettings(platformPqKey, platformPqCommitments);
    // Whether the Bitcoin rail may run (rails/bitcoin/boot.ts), before BTC is offered to anyone: a wrong or missing value
    // keeps that rail off, said at error level and asked again, and nothing else; mainnet, in this phase, stops here.
    const railsLog = (msg: string, detail?: unknown) => app.log.info({ detail }, msg);
    const railsAlert = (msg: string, detail?: unknown) => app.log.error({ detail }, msg);
    const bitcoin = bitcoinGate(railsLog, railsAlert);
    await bitcoin.current();
    // A rail whose token has fewer than 6 decimals cannot carry mirror amounts, and the EVM rails' conversions
    // assume a 6-decimal mirror token: either refused here, before anything is served.
    const startLog = {
      info: (msg: string, detail?: unknown) => app.log.info({ detail }, msg),
      warn: (msg: string, detail?: unknown) => app.log.warn({ detail }, msg),
    };
    await checkEvmTokens(startLog);
    if (securex() && evmRails().length) await checkMirrorDecimals(async () => (await securexEnv()).decimals, startLog);
    // Warms the decimals cache the release bookkeeping reads (milestoneReleasedDeps); a failure here is retried on use.
    await securex()?.sx.tokenDecimals().catch(() => null);
    await app.register(cors, {
      origin: ALLOWED_ORIGINS,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });
    await app.listen({ port: PORT, host: HOST });
    app.log.info(`deal-engine API on :${PORT}`);

    // After listening, so a slow download never delays the API. The saved
    // copy serves screening within seconds; the download follows when it is
    // due, then twice a day.
    void sanctions.loadFromDisk()
      .then(() => { if (sanctions.olderThan(REFRESH_EVERY_MS)) return refreshSanctions(); })
      .catch((e) => app.log.error({ err: e }, 'sanctions lists could not be loaded'));
    setInterval(() => { void refreshSanctions(); }, REFRESH_EVERY_MS).unref();

    // The PEP collection: what the last load left in the database serves at
    // once; a new download follows when it is a day old, then daily.
    if (pepEnabled) {
      void pepStore.init()
        .then(() => { if (!pepStore.ready || pepStore.stale(new Date(Date.now() - (72 - 24) * 3600_000))) return refreshPeps(); })
        .catch((e) => app.log.error({ err: e }, 'PEP collection could not be loaded'));
      setInterval(() => { void refreshPeps(); }, PEP_REFRESH_EVERY_MS).unref();
    }

    // What anti-money-laundering rules require be kept, kept apart (compliance/record.ts).
    startCompliance(repo, (msg, detail) => app.log.info({ detail }, msg));

    // Deposits and withdrawals for SecureX deals, when this deployment has a rail.
    const rails = startRails(repo, railsLog, railsAlert, bitcoin);
    if (rails.length) app.log.info(`rails running: ${rails.join(', ')}`);

    // Queued email (invitations): sent through Resend, or captured on the devnet (mail/runtime.ts).
    startMail(repo, (msg, detail) => app.log.info({ detail }, msg), { ...process.env, RESEND_API_KEY: secretOrUndefined('RESEND_API_KEY') });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();
