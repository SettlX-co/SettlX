import { ethers } from 'ethers';
import { topUpBufferPayload, type TypedPayload } from '@settlx/securex';
import { chainDealId, type SecurexEnv } from './actions';
import { MAX_TOP_UP_SEQ, NONCE } from './nonces';
import { verifyEscrowSignature, verifyPartySignature, type PartyKey } from './seats';
import { TopUpClaimLostError, TopUpRelayError, type TopUpHold, type TopUpResolution } from './settlement';

/**
 * A buyer adding to a live SecureX deal's guaranty fund
 * (DealEscrow.topUpBuffer), so a cost above what the fund has left -- an
 * inspection offer, typically -- can still be paid. The buyer signs two
 * messages with the deal's key: the token permit for exactly the amount,
 * which lets the escrow pull it, and TopUpBuffer, which binds this deal,
 * this amount and this top-up's nonce. Both are built here, from the deal as
 * stored, and checked here before anything is relayed.
 */

export type TopUpAmount = { ok: true; value: bigint } | { ok: false; error: string };

/** An amount in the fund's token: above zero and at most `cap`, the deal's price -- more is a slip of the finger, not a fund. */
export function parseTopUpAmount(raw: unknown, decimals: number, cap: bigint): TopUpAmount {
  const s = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!/^\d{1,14}(\.\d{1,6})?$/.test(s)) return { ok: false, error: 'the amount is a number with at most six decimals' };
  let v: bigint;
  try { v = ethers.parseUnits(s, decimals); } catch { return { ok: false, error: `the amount has more decimals than the token's ${decimals}` }; }
  if (v <= 0n) return { ok: false, error: 'the amount must be more than zero' };
  if (v > cap) return { ok: false, error: `a top-up is at most the deal's price, ${ethers.formatUnits(cap, decimals)}` };
  return { ok: true, value: v };
}

/** How long the permit handed out for signing runs: the relay uses it at once. */
export const TOP_UP_PERMIT_SECS = 3600;

/** A permit good long enough to be relayed, and not for long after (as the funding permit, securex/approvals.ts). */
export function permitDeadlineOk(deadline: number, nowSecs: number): boolean {
  return Number.isInteger(deadline) && deadline >= nowSecs + 120 && deadline <= nowSecs + 2 * 3600;
}

export interface TopUpPayloads { permit: TypedPayload; topUp: TypedPayload }

/** The two messages; the same function builds them to sign and to check, so both sides hash the same bytes. */
export async function topUpPayloads(
  env: SecurexEnv, dealRowId: string, buyer: string, amount: bigint, seq: number, permitDeadline: bigint,
): Promise<TopUpPayloads> {
  if (!Number.isInteger(seq) || seq < 0 || seq > MAX_TOP_UP_SEQ) throw new Error(`top-up ${seq} is out of range`);
  return {
    permit: await env.permitPayload(buyer, amount, permitDeadline),
    topUp: topUpBufferPayload(env.chainId, env.escrow, chainDealId(dealRowId), amount, NONCE.topUp(seq)),
  };
}

/** A top-up's ledger reference: its account debit (DEAL_TOPUP) and any credit back (DEAL_TOPUP_REVERSED). */
export const topUpRef = (dealId: string, seq: number): string => `topup:${dealId}:${seq}`;

export type TopUpStatus = 'SIGNED' | 'UNCONFIRMED' | 'DONE' | 'FAILED' | 'VOID';

/**
 * How long a top-up may stay SIGNED before its relayer is taken to be gone (a
 * crash, a restart) and it is handled as UNCONFIRMED. Far above the longest a
 * relay can run -- its account debit, a hot-wallet transfer and the permit and
 * topUpBuffer sends each wait at most 150 s for a receipt, under ten minutes
 * in all -- so two relayers never hold one top-up at once.
 */
export const STALE_SIGNED_SECS = 30 * 60;

export interface TopUpRow { id: string; seq: number; status: string; amountBase: string; updatedAt?: Date | string }

/** Pending and free to retry or reconcile (UNCONFIRMED, or SIGNED past STALE_SIGNED_SECS), being relayed now, or not pending. */
export function pendingState(row: TopUpRow, nowMs = Date.now()): 'retryable' | 'in-flight' | null {
  if (row.status === 'UNCONFIRMED') return 'retryable';
  if (row.status !== 'SIGNED') return null;
  const at = row.updatedAt ? new Date(row.updatedAt).getTime() : nowMs;
  return nowMs - at > STALE_SIGNED_SECS * 1000 ? 'retryable' : 'in-flight';
}

export type TopUpSlot =
  | { kind: 'new'; seq: number }
  | { kind: 'retry'; row: TopUpRow }
  | { kind: 'refused'; code: 'TOPUP_PENDING' | 'TOPUP_STALE'; error: string };

/**
 * Which number a top-up takes. A pending top-up (SIGNED: being relayed;
 * UNCONFIRMED: money may have moved, outcome unknown) is the only one the
 * buyer may send: an UNCONFIRMED one -- or a SIGNED one whose relayer is gone
 * -- is retried under its own number and nonce, for its own amount, so it
 * lands at most once. With nothing pending the next number is the count of
 * earlier top-ups: a DONE, proven-FAILED or VOID one keeps its number.
 * `askedSeq` is the number the buyer signed for, null when only asking.
 */
export function topUpSlot(rows: readonly TopUpRow[], askedSeq: number | null, amount: bigint, nowMs = Date.now()): TopUpSlot {
  const pending = rows.find((r) => pendingState(r, nowMs) !== null);
  if (pending) {
    if (pendingState(pending, nowMs) === 'in-flight') {
      return { kind: 'refused', code: 'TOPUP_PENDING', error: 'a top-up of this deal is being sent now: wait for it' };
    }
    if (BigInt(pending.amountBase) !== amount) {
      return { kind: 'refused', code: 'TOPUP_PENDING', error: 'a top-up of this deal is waiting for its confirmation: retry that one, for its amount, first' };
    }
    if (askedSeq !== null && askedSeq !== pending.seq) {
      return { kind: 'refused', code: 'TOPUP_STALE', error: 'this top-up was signed for another number: sign again' };
    }
    return { kind: 'retry', row: pending };
  }
  const seq = rows.length;
  if (askedSeq !== null && askedSeq !== seq) return { kind: 'refused', code: 'TOPUP_STALE', error: 'another top-up came first: sign again' };
  return { kind: 'new', seq };
}

/**
 * Both messages signed by the buyer's deal keys: a wrong one is refused now rather than reverting on chain later.
 * The permit is the token's message (ECDSA); TopUpBuffer is the escrow's, in both halves on a hybrid deal.
 */
export function topUpSignedBy(p: TopUpPayloads, sigs: { permit: unknown; topUp: unknown }, buyer: PartyKey, hybrid: boolean): boolean {
  return typeof sigs.permit === 'string' && typeof sigs.topUp === 'string'
    && verifyPartySignature(p.permit, sigs.permit, buyer.address) && verifyEscrowSignature(p.topUp, sigs.topUp, buyer, hybrid);
}

export type TopUpSource = 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' | 'ALREADY_LANDED';
export type TopUpResult = { status: Exclude<TopUpStatus, 'SIGNED'>; txHash?: string | null; source?: string; error?: string };
export type TopUpOutcome =
  /** Landed. `recorded` false: the DONE write failed, the row is left pending and a retry or a read records it. */
  | { kind: 'done'; txHash: string | null; source: TopUpSource; recorded: boolean }
  | { kind: 'unconfirmed'; error: string }
  /** It can never land: `returned` was credited back to the account now; `delivered` reached the deal address, and the sweep brings it back. */
  | { kind: 'void'; returned: bigint; delivered: bigint }
  | { kind: 'failed'; error: unknown };

/** A top-up row held by its caller (SIGNED, under the caller's TopUpHold), and what settling it needs. */
export interface TopUpBook {
  /** Write a result while the caller still holds the row; false when it no longer does. */
  result(r: TopUpResult): Promise<boolean>;
  /** SecurexSettlement.topUpMovedNothing: true only on proof; throws when unreadable. */
  movedNothing(): Promise<boolean>;
  /** SecurexSettlement.resolveTopUp. */
  resolve(): Promise<TopUpResolution>;
  audit(
    event: 'FUND_TOPPED_UP' | 'FUND_TOP_UP_VOID', detail: { txHash?: string | null; source?: string; returned?: bigint; delivered?: bigint },
  ): Promise<void>;
  log(message: string, err: unknown): void;
}

/**
 * Send a claimed top-up row (SIGNED) and record how it stands.
 *
 * FAILED needs proof that nothing moved: a first attempt that failed short of
 * the relay, with no debit for it and its nonce unused, both read. A retry
 * never proves it -- an earlier attempt may have debited, transferred or
 * landed -- and neither does a failure whose proof cannot be read: either is
 * left pending, after asking whether it has in fact landed or can never land.
 * A caller whose hold was taken over (TopUpClaimLostError) stops at once and
 * writes nothing: the row is the new holder's.
 */
export async function runTopUp(
  attempt: { retry: boolean },
  send: () => Promise<{ txHash: string | null; source: TopUpSource }>,
  book: TopUpBook,
): Promise<TopUpOutcome> {
  let r: { txHash: string | null; source: TopUpSource };
  try {
    r = await send();
  } catch (e: any) {
    const error = String(e?.message ?? e);
    if (e instanceof TopUpClaimLostError) return { kind: 'unconfirmed', error };
    if (!attempt.retry && !(e instanceof TopUpRelayError) && await proven(book)) {
      await book.result({ status: 'FAILED', error });
      return { kind: 'failed', error: e };
    }
    return settleHeld(book, error);
  }
  return landed(book, r);
}

/**
 * A pending top-up (UNCONFIRMED, or SIGNED with its relayer gone) settled
 * without relaying: claimed, then recorded DONE when it landed or VOID when
 * it never can; otherwise left UNCONFIRMED. Null when `claim` found it no
 * longer pending, or held by someone else. For a read of the deal's top-ups
 * and the operators' reconcile.
 */
export async function reconcileTopUp(
  claim: () => Promise<TopUpHold | null>, book: (hold: TopUpHold) => TopUpBook,
): Promise<TopUpOutcome | null> {
  const hold = await claim();
  if (!hold) return null;
  return settleHeld(book(hold), 'left pending: neither landed nor void yet');
}

async function proven(book: TopUpBook): Promise<boolean> {
  try {
    return await book.movedNothing();
  } catch (e) {
    book.log('could not prove the top-up moved nothing; it stays pending', e);
    return false;
  }
}

/** The row is held (SIGNED) by this caller: DONE if it landed, VOID if it never can, else UNCONFIRMED. */
async function settleHeld(book: TopUpBook, error: string): Promise<TopUpOutcome> {
  let res: TopUpResolution | null = null;
  try {
    res = await book.resolve();
  } catch (e) {
    book.log('could not tell what became of the top-up; it stays pending', e);
  }
  if (res?.kind === 'landed') return landed(book, { txHash: null, source: 'ALREADY_LANDED' });
  if (res?.kind === 'void') {
    if (await book.result({ status: 'VOID', error: 'the escrow closed before it landed; what it took was given back' })) {
      await book.audit('FUND_TOP_UP_VOID', { returned: res.returned, delivered: res.delivered })
        .catch((e) => book.log('the top-up is void but its audit event could not be written', e));
    }
    return { kind: 'void', returned: res.returned, delivered: res.delivered };
  }
  const why = res?.kind === 'settling' ? 'a transfer for it is still on its way to the deal address' : error;
  await book.result({ status: 'UNCONFIRMED', error: why });
  return { kind: 'unconfirmed', error: why };
}

/**
 * It landed. Recorded DONE and audited once, by whichever attempt first
 * records it; if the DONE write fails it is left UNCONFIRMED (keeping what
 * is known of it), never FAILED, for a retry or a read to find it landed.
 */
async function landed(book: TopUpBook, r: { txHash: string | null; source: TopUpSource }): Promise<TopUpOutcome> {
  let recorded = false;
  try {
    recorded = await book.result({ status: 'DONE', txHash: r.txHash, source: r.source });
  } catch (e) {
    book.log('the top-up landed but could not be recorded done; left pending for a retry or a read to find it landed', e);
    await book.result({ status: 'UNCONFIRMED', txHash: r.txHash, source: r.source, error: 'landed; recording it failed' })
      .catch((e2) => book.log('the top-up landed and could not be recorded at all; it stays SIGNED until reconciled', e2));
  }
  if (recorded) {
    await book.audit('FUND_TOPPED_UP', { txHash: r.txHash, source: r.source })
      .catch((e) => book.log('the top-up landed but its audit event could not be written', e));
  }
  return { kind: 'done', txHash: r.txHash, source: r.source, recorded };
}
