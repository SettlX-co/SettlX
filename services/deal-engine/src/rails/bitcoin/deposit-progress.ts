import { BITCOIN_CREDIT_WINDOW_DAYS, type BitcoinCreditState } from './deposits';

/**
 * Where a Bitcoin deposit stands, told from what the deposit pass has already
 * recorded (deposits.ts: a bitcoin_deposit_credits row per payment, from its
 * first sighting in the mempool, and the tip of the last pass): the route that
 * shows it never asks an explorer. Read only: nothing here decides a credit.
 */

export type BitcoinDepositState =
  /** Nothing seen yet. */
  | 'waiting'
  /** In the mempool: seen, no confirmation. */
  | 'seen'
  /** Mined, fewer confirmations than it takes, or enough and about to be judged. */
  | 'confirming'
  | 'minting' | 'credited'
  /** Confirmed, and waiting because the treasury is at its ceiling (RAILS_BITCOIN_MAX_TREASURY). */
  | 'held'
  /** Under what can be credited: it never will be. */
  | 'too_small'
  /** Nothing came within the window, or a payment came after it: not credited by itself. */
  | 'expired'
  /** Credited, then left the best chain: the credit stands, an operator looks. */
  | 'reorganised';

/** A payment to the deposit's address as the pass recorded it. */
export interface SeenPayment {
  txid: string; vout: number; sats: bigint; state: BitcoinCreditState; blockHeight: number | null; lastSeenTip: number; firstSeenAt: Date;
}

/**
 * Whether a payment not judged yet will be flagged EXPIRED_INTENT rather than credited, by the pass's own rule (deposits.ts
 * `decide`): first seen after the window, or its intent closed. One already admitted (HELD) never is.
 */
export function comesTooLate(p: Pick<SeenPayment, 'state' | 'firstSeenAt'>, d: { openedAt: Date; closed: boolean }): boolean {
  return p.state === 'PENDING' && (d.closed || p.firstSeenAt.getTime() - d.openedAt.getTime() > BITCOIN_CREDIT_WINDOW_DAYS * 86_400_000);
}

export interface BitcoinDepositProgress {
  seen: boolean;
  /** The deposit's: that of its payment furthest from done, or of the address when there is none. */
  state: BitcoinDepositState;
  /** Every satoshi seen at the address, and those credited or on their way to be. */
  seenSats: string; countedSats: string;
  /** Confirmations a payment takes; null when this deployment does not run the rail now. */
  need: number | null;
  payments: Array<{
    txid: string; vout: number; sats: string; state: BitcoinDepositState; confirmations: number; blockHeight: number | null; seenAt: string;
  }>;
  /** The place in `payments` of the one `state` is about; null when there is none. */
  at: number | null;
}

const WORD: Record<Exclude<BitcoinCreditState, 'PENDING'>, BitcoinDepositState> = {
  HELD: 'held', DUST: 'too_small', EXPIRED_INTENT: 'expired', MINTING: 'minting', CREDITED: 'credited', REORGED_AFTER_CREDIT: 'reorganised',
};
/** What a deposit of several payments is at: the first of these any of them is in. */
const FIRST: BitcoinDepositState[] = ['reorganised', 'held', 'seen', 'confirming', 'minting', 'credited', 'too_small', 'expired'];
const NEVER_COUNTED: BitcoinCreditState[] = ['DUST', 'EXPIRED_INTENT'];

export function bitcoinDepositProgress(i: {
  payments: SeenPayment[];
  /** The tip of the last deposit pass (its cursor); null before the first. */
  tip: number | null;
  need: number | null;
  openedAt: Date;
  /** The intent was closed by hand. */
  closed: boolean;
  now: Date;
}): BitcoinDepositProgress {
  const payments = i.payments.map((p) => {
    // The cursor is written at the end of a pass: a row that pass has just touched is ahead of it.
    const tip = Math.max(i.tip ?? 0, p.lastSeenTip);
    const mined = p.blockHeight !== null && p.state !== 'REORGED_AFTER_CREDIT';
    return {
      txid: p.txid, vout: p.vout, sats: p.sats.toString(),
      state: comesTooLate(p, i) ? 'expired' as const : p.state === 'PENDING' ? (mined ? 'confirming' as const : 'seen' as const) : WORD[p.state],
      confirmations: mined ? Math.max(0, tip - p.blockHeight! + 1) : 0,
      blockHeight: p.blockHeight, seenAt: p.firstSeenAt.toISOString(),
    };
  });
  const lapsed = i.closed || i.now.getTime() - i.openedAt.getTime() > BITCOIN_CREDIT_WINDOW_DAYS * 86_400_000;
  const state = FIRST.find((s) => payments.some((p) => p.state === s)) ?? (lapsed ? 'expired' : 'waiting');
  const sum = (ps: SeenPayment[]) => ps.reduce((s, p) => s + p.sats, 0n).toString();
  return {
    seen: payments.length > 0, state,
    seenSats: sum(i.payments), countedSats: sum(i.payments.filter((p) => !NEVER_COUNTED.includes(p.state) && !comesTooLate(p, i))),
    need: i.need, payments, at: payments.length ? payments.findIndex((p) => p.state === state) : null,
  };
}

/** Who follows a deposit made for a deal: its buyer; on Bitcoin, where a payment takes an hour, its seller and an operator too. */
export function depositProgressVisibleTo(party: 'BUYER' | 'SELLER' | null, operator: boolean, bitcoin: boolean): boolean {
  return party === 'BUYER' || (bitcoin && (party === 'SELLER' || operator));
}
