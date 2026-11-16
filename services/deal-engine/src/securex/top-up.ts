import { ethers } from 'ethers';
import { topUpBufferPayload, type TypedPayload } from '@settlx/securex';
import { chainDealId, type SecurexEnv } from './actions';
import { MAX_TOP_UP_SEQ, NONCE } from './nonces';
import { verifyPartySignature } from './seats';
import { TopUpRelayError } from './settlement';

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

export interface TopUpRow { id: string; seq: number; status: string; amountBase: string }
export type TopUpSlot =
  | { kind: 'new'; seq: number }
  | { kind: 'retry'; row: TopUpRow }
  | { kind: 'refused'; code: 'TOPUP_PENDING' | 'TOPUP_STALE'; error: string };

/**
 * Which number a top-up takes. A pending top-up (SIGNED: being relayed;
 * UNCONFIRMED: relayed, outcome unknown) is the only one the buyer may send:
 * an UNCONFIRMED one is retried under its own number and nonce, for its own
 * amount, so it lands at most once. With nothing pending the next number is
 * the count of earlier top-ups: a DONE or proven-FAILED one keeps its number.
 * `askedSeq` is the number the buyer signed for, null when only asking.
 */
export function topUpSlot(rows: readonly TopUpRow[], askedSeq: number | null, amount: bigint): TopUpSlot {
  const pending = rows.find((r) => r.status === 'SIGNED' || r.status === 'UNCONFIRMED');
  if (pending) {
    if (pending.status === 'SIGNED') {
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

/** Both messages signed by the buyer's deal key: a wrong one is refused now rather than reverting on chain later. */
export function topUpSignedBy(p: TopUpPayloads, sigs: { permit: unknown; topUp: unknown }, buyer: string): boolean {
  return typeof sigs.permit === 'string' && typeof sigs.topUp === 'string'
    && verifyPartySignature(p.permit, sigs.permit, buyer) && verifyPartySignature(p.topUp, sigs.topUp, buyer);
}

export type TopUpSource = 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' | 'ALREADY_LANDED';
export type TopUpResult = { status: 'DONE' | 'UNCONFIRMED' | 'FAILED'; txHash?: string | null; source?: string; error?: string };
export type TopUpOutcome =
  | { kind: 'done'; txHash: string | null; source: TopUpSource }
  | { kind: 'unconfirmed'; error: string }
  | { kind: 'failed'; error: unknown };

/**
 * Send a claimed top-up row (SIGNED) and record how it stands. A top-up is
 * FAILED only when the settlement failed before any money moved; where money
 * may have moved (a TopUpRelayError) it stays pending as UNCONFIRMED, retried
 * under its own number. Once it landed it is never recorded as failed: if the
 * DONE write or the audit throws, that is logged, and the row is left
 * UNCONFIRMED so the retry reads the escrow's nonce and records it done.
 */
export async function runTopUp(
  rowId: string,
  send: () => Promise<{ txHash: string | null; source: TopUpSource }>,
  record: {
    result: (id: string, r: TopUpResult) => Promise<void>;
    audit: (r: { txHash: string | null; source: TopUpSource }) => Promise<void>;
    log: (message: string, err: unknown) => void;
  },
): Promise<TopUpOutcome> {
  let r: { txHash: string | null; source: TopUpSource };
  try {
    r = await send();
  } catch (e: any) {
    if (e instanceof TopUpRelayError) {
      await record.result(rowId, { status: 'UNCONFIRMED', error: e.message });
      return { kind: 'unconfirmed', error: e.message };
    }
    // Thrown before any money moved (SecurexSettlement.topUp): proven failed, so the next top-up may take a new number.
    await record.result(rowId, { status: 'FAILED', error: String(e?.message ?? e) });
    return { kind: 'failed', error: e };
  }
  try {
    await record.result(rowId, { status: 'DONE', txHash: r.txHash, source: r.source });
  } catch (e) {
    record.log('the top-up landed but could not be recorded done; left pending for a retry to find it landed', e);
    await record.result(rowId, { status: 'UNCONFIRMED', txHash: r.txHash, source: r.source, error: 'landed; recording it failed' })
      .catch((e2) => record.log('the top-up landed and could not be recorded at all; it stays SIGNED', e2));
  }
  try {
    await record.audit(r);
  } catch (e) {
    record.log('the top-up landed but its audit event could not be written', e);
  }
  return { kind: 'done', txHash: r.txHash, source: r.source };
}
