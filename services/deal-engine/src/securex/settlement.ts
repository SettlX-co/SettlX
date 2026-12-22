import { ethers } from 'ethers';
import type { Securex, TypedPayload } from '@settlx/securex';
import {
  FUNDING_PERMIT_MARGIN_SECS, amountsOf, chainDealId, chargeActionName, payloadFor, trancheOf, type SecurexAction, type SecurexEnv,
} from './actions';
import { NONCE } from './nonces';
import { accountMayFund } from '../modes-guards';
import { AccountShortError } from '../accounts/ledger';
import { LoanNotCoveredError } from '../loans/disburse';
import { pqKeyHash } from '@securex/core';
import { verifyPartySignature, type PartyKey } from './seats';
import type { DealPq } from './pq-deal';
import { sameRider } from '../b2b/carve-out';
import { RiderPlanError, type RiderPlan } from '../b2b/rider';

/**
 * A SettlX deal's settlement on SecureX: the steps `ReleaseOrchestrator`
 * performs for a deal whose chain is SecureX.
 *
 * Every step that moves money sends signatures the parties gave in their own
 * browsers (kept in `securex_signatures`, checked when they arrived) plus,
 * where SettlX approved, a signature made now with the SettlX seat's key.
 * This class holds no party key and cannot produce a buyer's or seller's
 * signature -- if one is missing it says so and stops.
 */

export interface SettlementDeal {
  id: string;
  totalAmount: string | number;
  feeBps: number;
  buyerId: string | null;
  sellerId: string | null;
  rail?: string | null;
  /** PUBLIC or SECURE (platform modes). A public deal is funded from its own deposit only. */
  privacy?: string | null;
  timelockWindowSecs?: number | null;
  escrowContractId: string | null;
  /** SALE or PURCHASE on a back-to-back pair (b2b/); a linked sale is funded only with its rider (ensureRider). */
  b2bRole?: string | null;
}

type Party = 'BUYER' | 'SELLER';
type StoredSigs = Partial<Record<Party, { signature: string; meta: any }>>;

/** A hot-wallet transfer sent for a top-up: MINED (it paid), PENDING (it may still land), FAILED (it never will). */
export type TransferStanding = 'MINED' | 'PENDING' | 'FAILED';

/**
 * A caller's hold on a top-up row: the claim token its conditional claim
 * wrote (deal.repository.ts insertFundTopUp, claimFundTopUp). Every write
 * made on the row's behalf -- the debit, a transfer's record, a credit back,
 * the result -- checks it in the same statement, so a holder that stalled
 * past STALE_SIGNED_SECS and was taken over stops instead of acting twice.
 */
export interface TopUpHold { id: string; claim: string }

/** The hold was taken over by another caller: stop, writing nothing more for this top-up. */
export class TopUpClaimLostError extends Error {
  constructor() {
    super('another attempt took this top-up over');
    this.name = 'TopUpClaimLostError';
  }
}

/**
 * The buyer's SecureX account paying for top-up `seq` of a deal
 * (securex/top-up.ts topUpRef is its ledger reference).
 */
export interface TopUpAccount {
  /** Base units debited for it; 0n when nothing was. Throws when the ledger cannot be read. */
  debited(deal: SettlementDeal, seq: number): Promise<bigint>;
  /**
   * Debit `amount` for it, once (DEAL_TOPUP), while `hold` holds it; AccountShortError, before anything is
   * written, when the account is short; TopUpClaimLostError when the hold is lost.
   */
  debit(deal: SettlementDeal, seq: number, amount: bigint, hold: TopUpHold): Promise<void>;
  /** The hot-wallet transfers sent for it, each as it stands on chain now. Throws when they cannot be read. */
  transfers(deal: SettlementDeal, seq: number): Promise<Array<{ amount: bigint; standing: TransferStanding }>>;
  /**
   * Pay `amount` from the hot wallet to `to` for it: recorded against it, while `hold` holds it, before it is
   * broadcast (never broadcast otherwise: TopUpClaimLostError), then waited for.
   */
  transfer(deal: SettlementDeal, seq: number, to: string, amount: bigint, hold: TopUpHold): Promise<void>;
  /** Credit back what it took from the account and never delivered, once (DEAL_TOPUP_REVERSED), while `hold` holds it. */
  reverse(deal: SettlementDeal, seq: number, amount: bigint, hold: TopUpHold): Promise<void>;
}

/**
 * What became of a top-up left pending (SecurexSettlement.resolveTopUp). A
 * void one says what was credited back now (`returned`) and what reached the
 * deal address (`delivered`), which the account sweep brings back.
 */
export type TopUpResolution =
  | { kind: 'landed' }
  | { kind: 'open' }
  | { kind: 'settling' }
  | { kind: 'void'; returned: bigint; delivered: bigint };

/** The escrow states in which DealEscrow.topUpBuffer is accepted. Once a deal leaves them it never returns. */
const TOP_UP_STATES = new Set(['Active', 'Disputed']);

export interface SettlementDeps {
  sx: Pick<Securex, 'createDeal' | 'permitAndFund' | 'activateDeal' | 'releaseTo' | 'chargeBuffer' | 'permitAndTopUp' | 'nonceUsed' | 'refundDeal' | 'readDeal' | 'devnetIssue' | 'tokenBalance' | 'setRider' | 'riderOf' | 'pqBindingOf'>;
  /** Has the buyer opened a real deposit for this deal? Then no test money. */
  depositOpened?: (dealId: string) => Promise<boolean>;
  /**
   * Fund the buyer's deal address from their SecureX account: debit the
   * account once for this deal, then pay `missing` from the platform's hot
   * wallet. Throws AccountShortError when the account cannot cover it, and
   * refuses a debit already made for another amount (accounts/deal-fund.ts).
   * When set, it is the only way a secure deal is topped up: no test money
   * ever goes straight to its deal address. Never called for a public deal,
   * which waits for its own deposit (DepositPendingError).
   */
  fundFromAccount?: (deal: SettlementDeal, buyerAddress: string, missing: bigint) => Promise<void>;
  /**
   * What the deal's SettlX loan still has to pay into the buyer's deal
   * address (loans/disburse.ts loanStillToPayIn): the buyer's own part is the
   * funding less this and the balance. Set together with disburseLoan.
   */
  loanToPayIn?: (deal: SettlementDeal, buyerAddress: string) => Promise<bigint>;
  /**
   * Pay the deal's SettlX loan into the buyer's deal address (loans/disburse.ts),
   * after the buyer's own part has arrived and just before the escrow pulls
   * the funding. `short` is what the deal address still lacks of the funding
   * then: the loan pays in no more than that, and is cancelled when nothing is
   * short. Throws when the lender cannot pay.
   */
  disburseLoan?: (deal: SettlementDeal, buyerAddress: string, short: bigint) => Promise<void>;
  /**
   * The buyer's account paying for a guaranty-fund top-up, step by step, so
   * a retry can tell what already moved. Set exactly when fundFromAccount is.
   */
  topUpAccount?: TopUpAccount;
  /**
   * A back-to-back sale's rider (b2b/rider.ts riderPlanOf); null for any other deal. Throws RiderPlanError when it
   * cannot be had for a reason someone acts on, anything else when a read failed.
   */
  riderPlan?: (deal: SettlementDeal) => Promise<RiderPlan | null>;
  /** The rider was just set on the escrow: its platform audit (best effort), never the sale's own history. */
  riderSet?: (deal: SettlementDeal, txHash: string) => Promise<unknown>;
  /** The escrow holds another rider than the plan: the platform alarm, once per sale and reason (best effort). */
  riderMismatch?: (deal: SettlementDeal, reason: RiderMismatchReason) => Promise<unknown>;
  env: () => Promise<SecurexEnv>;
  dealKey: (userId: string, dealId: string) => Promise<string | null>;
  signatures: (dealId: string, action: string) => Promise<StoredSigs>;
  platform: () => ethers.Wallet;
  /** Whether this deal is hybrid (pq-deal.ts): decided once per deal and stored. */
  dealPq: (deal: SettlementDeal) => Promise<DealPq>;
  /** A party's deal address and post-quantum public key (hex) for this deal. */
  partyKey: (userId: string, dealId: string) => Promise<PartyKey | null>;
  /**
   * The SettlX seat's signature over a payload: ECDSA alone when `seat` is null (legacy), ECDSA plus ML-DSA-65 with the
   * key whose hash is `seat` (the escrow's record for SettlX's seat) on a hybrid deal.
   */
  platformSign: (payload: TypedPayload, seat: string | null) => Promise<string>;
  /** The current SettlX seat key: the one a new hybrid deal is created with. */
  platformPqPublicKey: () => Uint8Array;
  /** The hashes of every SettlX seat key configured, current and retired (lower-case): the ones SettlX can sign for. */
  platformPqCommitments: () => string[];
  /** The ML-DSA-65 verifier address SettlX publishes (SECUREX_PQ_VERIFIER), whatever SECUREX_HYBRID says; null when unset. */
  pqVerifier: () => string | null;
  /** The escrow's post-quantum binding is not what SettlX created: the platform alarm (best effort). */
  pqBindingMismatch: (deal: SettlementDeal, reason: 'VERIFIER' | 'KEYS') => Promise<unknown>;
  milestones: (dealId: string) => Promise<Array<{ id: string; seq: number; pct: number }>>;
}

const DEFAULT_WINDOW_SECS = 60 * 24 * 3600;

/** The escrow's post-quantum binding is not the one SettlX created: nothing is funded (a lost or wrong key strands money). */
export class PqBindingError extends Error {
  readonly code = 'PQ_BINDING_MISMATCH';
  constructor(message: string) { super(message); this.name = 'PqBindingError'; }
}

/** The buyer's deposit has not brought enough onto SecureX yet. */
export class DepositPendingError extends Error {
  readonly code = 'DEPOSIT_PENDING';
  constructor(readonly shortfall: bigint, decimals: number) {
    super(`the deposit has not arrived yet: ${ethers.formatUnits(shortfall, decimals)} still to come`);
  }
}

/**
 * How long the buyer's funding permit must still run when a funding starts
 * (actions.ts, shared with the approval that stores it). A permit lives at most
 * 2 hours (approvals.ts PERMIT_MAX_SECS).
 */
export { FUNDING_PERMIT_MARGIN_SECS };

/**
 * The buyer's stored funding permit would not carry the escrow pull: it runs
 * out within FUNDING_PERMIT_MARGIN_SECS, or no longer matches the deal
 * address's permit nonce. Thrown before anything moves; the buyer approves the
 * funding again, which stores a new permit (finalise/cosign maps it to
 * SIGNATURE_INVALID, on which the app has the buyer sign again).
 */
export class FundingPermitStaleError extends Error {
  readonly code = 'SIGNATURE_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'FundingPermitStaleError';
  }
}

/**
 * A top-up failed where money may already have moved, so its outcome is
 * unknown: the top-up stays pending and is retried under the same number,
 * which settles it. Thrown when the relay failed after it was handed to the
 * chain (whether it landed is unknown until the escrow's nonce is read), and,
 * as TopUpFundingError, when bringing the money to the deal address failed.
 */
export class TopUpRelayError extends Error {
  readonly relayError: unknown;
  constructor(relayError: unknown, what = 'the top-up was sent but not confirmed') {
    super(`${what}: ${(relayError as Error)?.message ?? String(relayError)}`);
    this.name = 'TopUpRelayError';
    this.relayError = relayError;
  }
}

/**
 * Bringing the money for a top-up from the buyer's account failed after the
 * account may have been debited (the debit is made before the hot wallet's
 * transfer): only a retry under the same reference completes it without a
 * second debit.
 */
export class TopUpFundingError extends TopUpRelayError {
  constructor(fundingError: unknown) {
    super(fundingError, 'the money for the top-up may have been taken from the account but did not reach the deal address');
    this.name = 'TopUpFundingError';
  }
}

/** A hot-wallet transfer sent for the top-up may still land: nothing more is sent until it has, or never can. */
export class TopUpSettlingError extends TopUpRelayError {
  constructor() {
    super(new Error('wait for it'), 'an earlier transfer for this top-up is still on its way to the deal address');
    this.name = 'TopUpSettlingError';
  }
}

/** The escrow refuses this top-up, asked before any money moves: closed (`closed`), or not this buyer's. */
export class TopUpRefusedError extends Error {
  constructor(message: string, readonly closed: boolean) {
    super(message);
    this.name = 'TopUpRefusedError';
  }
}

/** How the escrow's rider differs from the plan: its payee, or its table. The alarm names only this. */
export type RiderMismatchReason = 'PAYEE' | 'TABLE';

/**
 * The escrow holds a rider other than the one this sale is funded with: it is neither funded nor activated (spec
 * 2026-11-26 D1, D9).
 */
export class RiderMismatchError extends Error {
  constructor(message: string, readonly reason: RiderMismatchReason) { super(message); this.name = 'RiderMismatchError'; }
}

/**
 * The rider could not be read or set (a node, a relay, a database read): nothing moves, and the next attempt tries
 * again. Its message is general; the failure is its `cause`, for the log only (funding-gate.ts logRiderFailure).
 */
export class RiderUnavailableError extends Error {
  constructor(cause: unknown) {
    super("the supplier's carve-out could not be set on the escrow just now: nothing moved, try again", { cause });
    this.name = 'RiderUnavailableError';
  }
}

export class SecurexSettlement {
  constructor(private readonly d: SettlementDeps) {}

  /**
   * A linked sale's rider on the escrow before any money moves and before it is activated (DealEscrow.setRider allows
   * Created and Funded, never Active). Set when absent, then read back: a rider other than the plan stops the funding
   * or the activation, so no back-to-back sale is ever funded or made Active without its supplier's carve-out. Run on
   * every funding attempt (a crash after the escrow was created is repaired by the next finalisation) and by the relay
   * before it activates an escrow funded outside the engine (DealEscrow.fund is open to anyone: server.ts).
   * RiderPlanError, RiderMismatchError or RiderUnavailableError; nothing else.
   */
  async ensureRider(deal: SettlementDeal): Promise<void> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const id = deal.escrowContractId;
    let plan: RiderPlan | null | undefined;
    let on: Awaited<ReturnType<SettlementDeps['sx']['riderOf']>>;
    try {
      plan = await this.d.riderPlan?.(deal);
      if (!plan) return;
      on = await this.d.sx.riderOf(id);
      if (BigInt(on.payee) === 0n) on = await this.setRider(deal, id, plan);
    } catch (e) {
      if (e instanceof RiderPlanError) throw e;
      throw new RiderUnavailableError(e);
    }
    if (!sameRider(on, plan)) {
      const reason: RiderMismatchReason = on.payee.toLowerCase() === plan.payee.toLowerCase() ? 'TABLE' : 'PAYEE';
      // Best effort: the refusal stands whether or not the alarm could be written.
      await Promise.resolve(this.d.riderMismatch?.(deal, reason)).catch(() => undefined);
      throw new RiderMismatchError("the escrow holds another carve-out than this sale's purchase: SettlX must settle it before the sale goes ahead", reason);
    }
  }

  /**
   * Set the rider and read it back. A send that fails is read back once too: another attempt's setRider that landed
   * first (two finalisations, a finalisation and the relay) makes this one revert, and the rider it left is compared
   * now rather than answered "try again". With no rider on chain the failure stands.
   */
  private async setRider(deal: SettlementDeal, id: string, plan: RiderPlan) {
    try {
      const { txHash } = await this.d.sx.setRider(id, plan.payee, plan.nonces, plan.amounts, NONCE.rider, plan.signature);
      await Promise.resolve(this.d.riderSet?.(deal, txHash)).catch(() => undefined);
    } catch (e) {
      const on = await this.d.sx.riderOf(id).catch(() => null);
      if (on && BigInt(on.payee) !== 0n) return on;
      throw e;
    }
    return this.d.sx.riderOf(id);
  }

  /**
   * The escrow's binding is exactly what SettlX created: the published verifier and the registered keys in their
   * seats. Asked before any money moves on a hybrid deal; the contract proves neither (DealEscrow PqBinding). A deal
   * recorded legacy is asked too: its escrow must name no verifier.
   */
  private async assertPqBinding(deal: SettlementDeal): Promise<void> {
    if (!(await this.d.dealPq(deal))) {
      // Recorded legacy: the escrow must be legacy too. One created hybrid would need post-quantum halves the engine
      // will not sign with, so funding it would strand the money.
      const b = await this.d.sx.pqBindingOf(deal.escrowContractId!);
      if (BigInt(b.verifier) !== 0n) {
        await Promise.resolve(this.d.pqBindingMismatch(deal, 'VERIFIER')).catch(() => undefined);
        throw new PqBindingError('the escrow is a post-quantum deal but this deal is recorded as legacy: not funded');
      }
      return;
    }
    const [b, bk, sk] = await Promise.all([
      this.d.sx.pqBindingOf(deal.escrowContractId!),
      this.d.partyKey(deal.buyerId!, deal.id), this.d.partyKey(deal.sellerId!, deal.id),
    ]);
    const want = [bk?.pqPublicKey, sk?.pqPublicKey].map((k) => (k ? pqKeyHash(ethers.getBytes(k)) : null));
    const verifier = this.d.pqVerifier();
    if (!verifier || b.verifier.toLowerCase() !== verifier.toLowerCase()) {
      await Promise.resolve(this.d.pqBindingMismatch(deal, 'VERIFIER')).catch(() => undefined);
      throw new PqBindingError('the escrow names another post-quantum verifier than SettlX publishes: not funded');
    }
    // SettlX's seat: any key SettlX still holds, current or retired (seats.ts), since a deal keeps the key it was created with.
    const ours = this.d.platformPqCommitments().includes(b.commitments[2].toLowerCase());
    if (!ours || want.some((w, i) => !w || b.commitments[i].toLowerCase() !== w.toLowerCase())) {
      await Promise.resolve(this.d.pqBindingMismatch(deal, 'KEYS')).catch(() => undefined);
      throw new PqBindingError("the escrow does not hold the parties' registered post-quantum keys: not funded");
    }
  }

  private async parties(deal: SettlementDeal) {
    const [buyer, seller] = await Promise.all([
      deal.buyerId ? this.d.dealKey(deal.buyerId, deal.id) : null,
      deal.sellerId ? this.d.dealKey(deal.sellerId, deal.id) : null,
    ]);
    return { buyer, seller };
  }

  private async signing(deal: SettlementDeal) {
    const [env, ms, parties] = await Promise.all([this.d.env(), this.d.milestones(deal.id), this.parties(deal)]);
    return { env, ms, forSigning: { ...deal, milestones: ms, ...parties } };
  }

  /**
   * The two signatures for a quorum step, from the approvers in order:
   * a party's stored signature, or the SettlX seat's made now.
   */
  private async quorum(
    deal: SettlementDeal, action: SecurexAction, actionName: string, approvers: string[], extra: { chargeAmount?: bigint } = {},
  ): Promise<string[]> {
    const { env, forSigning } = await this.signing(deal);
    const payload = await payloadFor(env, forSigning, action, extra);
    const stored = await this.d.signatures(deal.id, actionName);
    const hybrid = (await this.d.dealPq(deal)) !== null;
    const out: string[] = [];
    for (const who of [...new Set(approvers)]) {
      if (out.length === 2) break;
      if (who === 'SETTLX') {
        out.push(await this.d.platformSign(payload, hybrid ? await this.platformSeat(deal) : null));
      } else if (who === 'BUYER' || who === 'SELLER') {
        const s = stored[who];
        if (!s) throw new Error(`the ${who.toLowerCase()} approved but their signature for ${actionName} is missing; they must approve again`);
        out.push(s.signature);
      }
    }
    if (out.length < 2) throw new Error(`${actionName} needs two signatures, has ${out.length}`);
    return out;
  }

  /** The key hash this hybrid deal's escrow recorded for SettlX's seat: the key the SettlX seat must sign it with. */
  private async platformSeat(deal: SettlementDeal): Promise<string> {
    if (!deal.escrowContractId) throw new Error('the deal has no escrow: nothing for the SettlX seat to sign');
    return (await this.d.sx.pqBindingOf(deal.escrowContractId)).commitments[2];
  }

  async provision(deal: SettlementDeal): Promise<{ contractId: string; timelockWindowSecs: number; txHash: string }> {
    // A public fiat deal's escrow is in its currency's mirror token (the
    // caller's client is bound to it); a secure deal is in crypto only.
    if (deal.rail === 'FIAT' && deal.privacy !== 'PUBLIC') throw new Error('secure deals are in crypto only');
    const { buyer, seller } = await this.parties(deal);
    if (!buyer) throw new Error('the buyer has not registered a key for this deal');
    if (!seller) throw new Error('the seller has not registered a key for this deal');
    const env = await this.d.env();
    const { total, buffer, fee } = amountsOf(deal, env.decimals);
    const windowSecs = deal.timelockWindowSecs ?? DEFAULT_WINDOW_SECS;
    const dealId = chainDealId(deal.id);
    const pq = await this.d.dealPq(deal);
    let pqArgs: { scheme: 2; commitments: [string, string, string] } | undefined;
    if (pq) {
      const [bk, sk] = await Promise.all([this.d.partyKey(deal.buyerId!, deal.id), this.d.partyKey(deal.sellerId!, deal.id)]);
      if (!bk?.pqPublicKey) throw new Error('the buyer has not registered a post-quantum key for this deal');
      if (!sk?.pqPublicKey) throw new Error('the seller has not registered a post-quantum key for this deal');
      pqArgs = { scheme: 2, commitments: [
        pqKeyHash(ethers.getBytes(bk.pqPublicKey)), pqKeyHash(ethers.getBytes(sk.pqPublicKey)), pqKeyHash(this.d.platformPqPublicKey()),
      ] };
    }
    // Empty content for now: private terms on chain are a later step. The
    // contract checks only that the hash is the content's.
    const { txHash } = await this.d.sx.createDeal({
      dealId, buyer, seller, platform: env.platform, total, buffer, fee,
      deadline: BigInt(Math.floor(Date.now() / 1000) + windowSecs),
      contentHash: ethers.keccak256('0x'),
      commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
      content: new Uint8Array(),
      pq: pqArgs,
    });
    return { contractId: dealId, timelockWindowSecs: windowSecs, txHash };
  }

  /**
   * Fund and activate, the moment finalisation passes.
   *
   * On the devnet the buyer's deal address is first given test money for
   * exactly the price plus the fund -- as Stellar's automatic mint does --
   * and `devnetIssue` refuses any other chain. Then the buyer's permit is
   * relayed and `fund` pulls the money, with the buyer sending nothing; then
   * both parties' activation signatures activate it, and the escrow pays
   * SettlX its fee out of the fund.
   *
   * A deal SettlX finances (deal loans): the buyer's own part is brought
   * first, against the funding less the principal still to come; the loan is
   * paid in last, just before the escrow pulls the funding (Decision 7: never
   * sooner than it must sit on a key the buyer holds), and the balance is read
   * again to cover all of it. If the buyer's part fails, nothing is lent.
   * Before any of it, the buyer's funding permit must still carry the escrow
   * pull: running FUNDING_PERMIT_MARGIN_SECS more at least, over the deal
   * address's current permit nonce (FundingPermitStaleError otherwise).
   * Before even that, a back-to-back sale's escrow is given its rider (ensureRider).
   */
  async fund(deal: SettlementDeal): Promise<{ fundTxHash: string; activateTxHash: string; invoiceFunded: string; feeCollected: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    // Before everything, money or rider: a hybrid escrow must hold exactly the keys and verifier SettlX registered.
    await this.assertPqBinding(deal);
    // First, before the permit and the signatures are looked at: setting the rider moves no money, and the funding
    // never starts without it.
    await this.ensureRider(deal);
    const permit = (await this.d.signatures(deal.id, 'permit')).BUYER;
    if (!permit) throw new Error('the buyer has not signed the funding permit');
    const act = await this.d.signatures(deal.id, 'activate');
    if (!act.BUYER || !act.SELLER) throw new Error('activation needs both the buyer\'s and the seller\'s signatures');
    const { buyer } = await this.parties(deal);
    if (!buyer) throw new Error('the buyer has not registered a key for this deal');
    const env = await this.d.env();
    const { toFund, total, fee } = amountsOf(deal, env.decimals);

    // The escrow pull is the last step and runs on the buyer's permit: one that would not carry it stops the funding
    // here, before the buyer's part or a SettlX loan reaches the deal address.
    const permitDeadline = BigInt(permit.meta?.permitDeadline);
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    if (permitDeadline < nowSecs + BigInt(FUNDING_PERMIT_MARGIN_SECS)) {
      throw new FundingPermitStaleError('the buyer\'s funding permit has expired or is about to: the buyer approves the funding again');
    }
    // Rebuilt over the deal address's permit nonce as the token reads it now (a read that fails throws): a permit
    // used or replaced since no longer recovers to the buyer.
    if (!verifyPartySignature(await env.permitPayload(buyer, toFund, permitDeadline), permit.signature, buyer)) {
      throw new FundingPermitStaleError('the buyer\'s funding permit no longer matches their deal address: the buyer approves the funding again');
    }

    // The buyer's deal address pays. What a deposit brought is used first;
    // test money tops it up only on the devnet, and only for a buyer who
    // has not opened a real deposit -- one who has waits for it to arrive.
    // A loan's principal still to come is not the buyer's to bring.
    const have = await this.d.sx.tokenBalance(buyer);
    const lent = (await this.d.loanToPayIn?.(deal, buyer)) ?? 0n;
    const own = toFund > have + lent ? toFund - have - lent : 0n;
    if (own > 0n) {
      // A public deal: its deposit on its own chain is the only money that
      // funds it. No account (a public user has none) and no test money.
      if (!accountMayFund(deal)) throw new DepositPendingError(own, env.decimals);
      if (this.d.fundFromAccount) {
        await this.d.fundFromAccount(deal, buyer, own);
      } else {
        if (await this.d.depositOpened?.(deal.id)) throw new DepositPendingError(own, env.decimals);
        await this.d.sx.devnetIssue(buyer, toFund - lent, ethers.id(`settlx-test-funds:${deal.id}`));
      }
    }
    if (lent > 0n) {
      if (!this.d.disburseLoan) throw new Error('this deal\'s loan cannot be paid in here');
      // Read once the buyer's part is in: SettlX's money never sits on the buyer's key beyond what the escrow pulls,
      // so the loan is asked for what is still short (a deposit may have brought more than the buyer's part).
      const held = await this.d.sx.tokenBalance(buyer);
      const short = toFund > held ? toFund - held : 0n;
      // The address lost money since the buyer's part was worked out: the loan cannot make the funding up, and
      // SettlX's money is never sent to sit on the buyer's key with the pull bound to fail (loans/disburse.ts checks
      // this again on every path that sends).
      if (short > lent) throw new LoanNotCoveredError(short, lent);
      await this.d.disburseLoan(deal, buyer, short);
      const after = await this.d.sx.tokenBalance(buyer);
      if (after < toFund) {
        throw new Error(
          `the deal address holds ${ethers.formatUnits(after, env.decimals)} of the ${ethers.formatUnits(toFund, env.decimals)} to fund: not funded`,
        );
      }
    }
    const funded = await this.d.sx.permitAndFund(
      deal.escrowContractId, buyer, permitDeadline, permit.signature,
    );
    const activated = await this.d.sx.activateDeal(deal.escrowContractId, NONCE.activate, [act.BUYER.signature, act.SELLER.signature]);
    return {
      fundTxHash: funded.txHash, activateTxHash: activated.txHash,
      invoiceFunded: ethers.formatUnits(total, env.decimals), feeCollected: ethers.formatUnits(fee, env.decimals),
    };
  }

  async releaseMilestone(deal: SettlementDeal, milestoneId: string, approvers: string[]) {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const { env, ms, forSigning } = await this.signing(deal);
    const m = ms.find((x) => x.id === milestoneId);
    if (!m) throw new Error('milestone not found');
    const onChain = await this.d.sx.readDeal(deal.escrowContractId);
    if (approvers.includes('SETTLX') && BigInt(Math.floor(Date.now() / 1000)) > onChain.deadline) {
      // The escrow stops counting the platform after the deadline.
      throw new Error('past the deal deadline the escrow takes only buyer and seller; SettlX\'s approval no longer counts');
    }
    const amount = trancheOf(forSigning, amountsOf(deal, env.decimals).total, m.seq);
    const sigs = await this.quorum(deal, { kind: 'release', seq: m.seq }, `release-${m.seq}`, approvers);
    const { txHash } = await this.d.sx.releaseTo(deal.escrowContractId, forSigning.seller!, amount, NONCE.release(m.seq), sigs);
    const after = await this.d.sx.readDeal(deal.escrowContractId);
    return { txHash, payout: ethers.formatUnits(amount, env.decimals), allReleased: after.state === 'Settled' };
  }

  /**
   * A milestone's inspection fee, paid from the fund to the SettlX seat.
   * `slot` is the inspection order's charge slot: each order of a milestone
   * has its own signature and nonce, so a re-inspection can be charged too.
   */
  async charge(deal: SettlementDeal, seq: number, slot = 0): Promise<{ txHash: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const name = chargeActionName(seq, slot);
    const buyerSig = (await this.d.signatures(deal.id, name)).BUYER;
    if (!buyerSig) throw new Error('the buyer has not approved this inspection fee yet');
    const amount = BigInt(buyerSig.meta?.amount ?? 0);
    if (amount <= 0n) throw new Error('the approved charge has no amount');
    const env = await this.d.env();
    const sigs = await this.quorum(deal, { kind: 'charge', seq, slot }, name, ['BUYER', 'SETTLX'], { chargeAmount: amount });
    return this.d.sx.chargeBuffer(deal.escrowContractId, env.platform, amount, NONCE.charge(seq, slot), sigs);
  }

  /**
   * Add to a live deal's guaranty fund, on the buyer's two signatures for
   * top-up `seq` (securex/top-up.ts). The buyer's deal address pays, brought
   * up to the amount as funding brings it: from the buyer's SecureX account on
   * a secure deal, with test money on a deployment without accounts (the
   * devnet). A public deal pays only from what its deal address already holds.
   *
   * Safe to call again for the same `seq` after a relay whose outcome is
   * unknown: if the escrow took the nonce the top-up landed and nothing more
   * moves; if not, it is relayed under the same nonce, so at most one lands.
   * The account debit and the test money are keyed by `seq` too, and every
   * hot-wallet transfer for it is recorded before it is broadcast, so a retry
   * finds the debit made, waits for a transfer still on its way, and sends
   * exactly what was debited and not yet delivered (topUpFromAccount). Every
   * write on the top-up's behalf checks `t.hold`. Every failure after money may have
   * moved is a TopUpRelayError; any other error is thrown before money moved
   * in this call, save devnet test money, which nobody paid for.
   */
  async topUp(deal: SettlementDeal, t: {
    seq: number; amount: bigint; permitDeadline: bigint; permitSignature: string; topUpSignature: string; hold: TopUpHold;
  }): Promise<{ txHash: string | null; source: 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' | 'ALREADY_LANDED' }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const nonce = NONCE.topUp(t.seq);
    if (await this.d.sx.nonceUsed(deal.escrowContractId, 'TopUpBuffer', nonce)) return { txHash: null, source: 'ALREADY_LANDED' };
    const { buyer } = await this.parties(deal);
    if (!buyer) throw new Error('the buyer has not registered a key for this deal');
    // Asked of the escrow before any money moves: money brought for a top-up
    // the escrow then refuses would sit on the deal address until it closes.
    const onChain = await this.d.sx.readDeal(deal.escrowContractId);
    if (!TOP_UP_STATES.has(onChain.state)) {
      throw new TopUpRefusedError(`the escrow is ${onChain.state}: its guaranty fund takes top-ups only while the deal is live`, true);
    }
    if (String(onChain.buyer).toLowerCase() !== buyer.toLowerCase()) {
      throw new TopUpRefusedError("the escrow's buyer is not this deal's buyer key: the escrow would refuse the top-up", false);
    }
    const env = await this.d.env();
    const have = await this.d.sx.tokenBalance(buyer);
    let source: 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' = 'DEAL_ADDRESS';
    if (have < t.amount && !accountMayFund(deal)) throw new DepositPendingError(t.amount - have, env.decimals);
    if (accountMayFund(deal) && this.d.topUpAccount) {
      source = await this.topUpFromAccount(this.d.topUpAccount, deal, t, buyer, have, env.decimals);
    } else if (have < t.amount) {
      const missing = t.amount - have;
      if (await this.d.depositOpened?.(deal.id)) throw new DepositPendingError(missing, env.decimals);
      await this.d.sx.devnetIssue(buyer, missing, ethers.id(`settlx-test-topup:${deal.id}:${t.seq}`));
      source = 'TEST_MONEY';
    }
    try {
      const { txHash } = await this.d.sx.permitAndTopUp(
        deal.escrowContractId, buyer, t.amount, t.permitDeadline, t.permitSignature, nonce, t.topUpSignature,
      );
      return { txHash, source };
    } catch (e) {
      // Sent, or perhaps sent: the escrow may have taken it. Never "failed" --
      // the caller keeps the top-up pending and retries it under this nonce.
      throw new TopUpRelayError(e);
    }
  }

  /**
   * The buyer's account's part in top-up `t.seq`, measured on the ledger,
   * never on the address balance: a first attempt debits what the address
   * lacks; then whatever was debited and not yet delivered by a mined
   * transfer is sent, once no transfer for it may still land. So every unit
   * debited for a top-up reaches the deal address -- what the relay does not
   * pull, the account sweep brings back -- and no more is ever sent than was
   * debited. ACCOUNT when the account paid for it, DEAL_ADDRESS when the
   * address held enough without it.
   */
  private async topUpFromAccount(
    acct: TopUpAccount, deal: SettlementDeal, t: { seq: number; amount: bigint; hold: TopUpHold },
    buyer: string, have: bigint, decimals: number,
  ): Promise<'ACCOUNT' | 'DEAL_ADDRESS'> {
    // Reads first: nothing has moved in this call yet.
    const sent = await acct.transfers(deal, t.seq);
    if (sent.some((s) => s.standing === 'PENDING')) throw new TopUpSettlingError();
    const delivered = sent.filter((s) => s.standing === 'MINED').reduce((a, s) => a + s.amount, 0n);
    let debited = await acct.debited(deal, t.seq);
    if (debited === 0n) {
      if (have >= t.amount) return 'DEAL_ADDRESS';
      try {
        await acct.debit(deal, t.seq, t.amount - have, t.hold);
      } catch (e) {
        // A short account is refused before the debit is written: nothing moved; a lost hold
        // stops here. Anything else may come after the debit: not a failure but an unknown.
        if (e instanceof AccountShortError || e instanceof TopUpClaimLostError) throw e;
        throw new TopUpFundingError(e);
      }
      debited = t.amount - have;
    }
    const owed = debited > delivered ? debited - delivered : 0n;
    if (have + owed < t.amount) {
      // What reached the address left it again (collected, say): sending it
      // again would pay twice. The top-up waits, pending, until it can land
      // or the deal closes and what it took is given back (resolveTopUp).
      throw new TopUpFundingError(new Error(
        `the deal address lacks ${ethers.formatUnits(t.amount - have - owed, decimals)} beyond what was taken for this top-up`,
      ));
    }
    if (owed > 0n) {
      try {
        await acct.transfer(deal, t.seq, buyer, owed, t.hold);
      } catch (e) {
        if (e instanceof TopUpClaimLostError) throw e;
        throw new TopUpFundingError(e);
      }
    }
    return 'ACCOUNT';
  }

  /**
   * Proof that top-up `seq` moved nothing: no debit for it, and the escrow
   * says its nonce is unused. Throws when either cannot be read, which proves
   * nothing. A transfer is only ever sent after the debit, so none was sent.
   */
  async topUpMovedNothing(deal: SettlementDeal, seq: number): Promise<boolean> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const debited = this.d.topUpAccount ? await this.d.topUpAccount.debited(deal, seq) : 0n;
    if (debited > 0n) return false;
    return !(await this.d.sx.nonceUsed(deal.escrowContractId, 'TopUpBuffer', NONCE.topUp(seq)));
  }

  /**
   * What became of top-up `seq`, left pending: landed (its nonce taken); open
   * (the escrow still takes top-ups, so a retry can land it); settling (a
   * hot-wallet transfer for it may still land); or void -- the escrow has left
   * Active/Disputed, which it never re-enters, and the nonce is unused, so it
   * can never land. A void top-up gives back to the account what it took and
   * never delivered; what it delivered sits on the deal address, which the
   * account sweep collects and credits to the buyer once the top-up is no
   * longer pending (accounts/sweep.ts).
   */
  async resolveTopUp(deal: SettlementDeal, seq: number, hold: TopUpHold): Promise<TopUpResolution> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const nonce = NONCE.topUp(seq);
    // The state first, then the nonce: once the escrow is closed nothing can
    // take the nonce, so an unused one read after it is unused for good.
    const onChain = await this.d.sx.readDeal(deal.escrowContractId);
    if (await this.d.sx.nonceUsed(deal.escrowContractId, 'TopUpBuffer', nonce)) return { kind: 'landed' };
    if (TOP_UP_STATES.has(onChain.state)) return { kind: 'open' };
    const acct = this.d.topUpAccount;
    if (!acct) return { kind: 'void', returned: 0n, delivered: 0n };
    const sent = await acct.transfers(deal, seq);
    if (sent.some((s) => s.standing === 'PENDING')) return { kind: 'settling' };
    const delivered = sent.filter((s) => s.standing === 'MINED').reduce((a, s) => a + s.amount, 0n);
    const debited = await acct.debited(deal, seq);
    const returned = debited > delivered ? debited - delivered : 0n;
    if (returned > 0n) await acct.reverse(deal, seq, returned, hold);
    return { kind: 'void', returned, delivered };
  }

  async refund(deal: SettlementDeal, approvers: string[]): Promise<{ txHash: string; refunded: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const env = await this.d.env();
    const before = await this.d.sx.readDeal(deal.escrowContractId);
    const sigs = await this.quorum(deal, { kind: 'refund' }, 'refund', approvers);
    const { txHash } = await this.d.sx.refundDeal(deal.escrowContractId, NONCE.refund, sigs);
    return { txHash, refunded: ethers.formatUnits(before.total - before.released, env.decimals) };
  }

  /**
   * After the last release the escrow has already returned the unspent fund
   * to the buyer, in the same transaction. Closing reports what that was.
   */
  async close(deal: SettlementDeal): Promise<{ txHash: string; amount: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const env = await this.d.env();
    const d = await this.d.sx.readDeal(deal.escrowContractId);
    if (d.state !== 'Settled') throw new Error(`the escrow is ${d.state}, not Settled`);
    return { txHash: '', amount: ethers.formatUnits(d.buffer - d.bufferSpent, env.decimals) };
  }

  async deadline(deal: SettlementDeal): Promise<Date | null> {
    if (!deal.escrowContractId) return null;
    const d = await this.d.sx.readDeal(deal.escrowContractId);
    return new Date(Number(d.deadline) * 1000);
  }
}
