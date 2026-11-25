import { isMilestoneSeq, MAX_MILESTONE_SEQ } from '../securex/nonces';

/**
 * A back-to-back sale release the escrow made whose bookkeeping failed afterwards (a crash, a database error after
 * the release landed): nothing retries it, because the release nonce is spent and the release routes cannot run
 * again. The supplier's carve-out then sits in the hot wallet with no DUE row, and the purchase never completes.
 * Each pass reads, for every sale of a pair not erased yet, the release nonce of each milestone not recorded as
 * released; one spent for RELEASE_UNRECORDED_PASSES passes (15 s each, about 5 minutes) is told once to the
 * operators, by an error in the log and the platform audit B2B_RELEASE_UNRECORDED, to record it (POST
 * /v1/admin/deals/:id/milestones/:seq/record-release). A failed alarm write is tried again next pass. A sale whose
 * nonces cannot be read for as many passes in a row is told once as an error too: it could hide such a release.
 *
 * A sale whose escrow can release nothing more (refunded, completed or cancelled in the database, which follows the
 * chain) is read until one pass after that has read all its nonces and found nothing unrecorded, then no more while
 * the process runs: its nonces can no longer change, and without this every refunded pair would be read on every
 * pass for ever while erasure is off (final review M2). A restart reads it once more.
 */
export const RELEASE_UNRECORDED_PASSES = 20;

/** How many of one sale's release nonces are read at once: a slow node holds a sale one read's time per batch. */
export const RELEASE_READ_CONCURRENCY = 8;

/** The bound on one release nonce read, as on the supplier payments' escrow reads (b2b/supplier-pay-live.ts). */
export const RELEASE_READ_TIMEOUT_MS = 10_000;

export interface UnrecordedDeps {
  /**
   * Sales of pairs not erased yet (links ACTIVE or CLOSED), with their escrow id, their milestones not RELEASED, and
   * whether the sale has ended (refunded, completed or cancelled), after which its escrow releases nothing more.
   */
  salesToWatch(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[]; terminal?: boolean }>>;
  /** The escrow's Release-domain nonce of milestone `seq` (NONCE.release). Throws when it cannot be read. */
  releaseNonceUsed(escrowDealId: string, seq: number): Promise<boolean>;
  /** B2B_RELEASE_UNRECORDED on the platform log, written once (repo.platformAuditHas). */
  alarm(saleDealId: string, seq: number): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
}

/** Passes each `sale:seq` was seen released on chain and not in the database, and those already alarmed. */
const passes = new Map<string, number>();
const alarmed = new Set<string>();
/** Passes in a row each sale's nonces could not be read, and the sales already told. */
const unreadable = new Map<string, number>();
const unreadableTold = new Set<string>();
/** `sale:seq` milestone numbers no release nonce can be built for, already told. */
const outOfRange = new Set<string>();
/** Ended sales read once with nothing unrecorded: not read again in this process. */
const done = new Set<string>();

/** Forgets every count: a test's own start. */
export function resetUnrecordedWatch(): void {
  passes.clear(); alarmed.clear(); unreadable.clear(); unreadableTold.clear(); outOfRange.clear(); done.clear();
}

/**
 * The milestones among `seqs` whose release nonce the escrow spent. Read RELEASE_READ_CONCURRENCY at a time; a read
 * that fails throws, and no later batch is read. A number outside 1-99 has no release nonce and is skipped.
 */
export async function unrecordedReleases(d: Pick<UnrecordedDeps, 'releaseNonceUsed'>, escrowDealId: string, seqs: number[]): Promise<number[]> {
  const valid = seqs.filter(isMilestoneSeq);
  const out: number[] = [];
  for (let i = 0; i < valid.length; i += RELEASE_READ_CONCURRENCY) {
    const batch = valid.slice(i, i + RELEASE_READ_CONCURRENCY);
    const used = await Promise.all(batch.map((seq) => d.releaseNonceUsed(escrowDealId, seq)));
    batch.forEach((seq, j) => { if (used[j]) out.push(seq); });
  }
  return out;
}

export async function watchUnrecordedReleases(d: UnrecordedDeps): Promise<{ unrecorded: number }> {
  let unrecorded = 0;
  const seen = new Set<string>();
  const sales = new Set<string>();
  for (const s of await d.salesToWatch()) {
    sales.add(s.saleDealId);
    if (done.has(s.saleDealId)) continue;
    for (const seq of s.seqs) {
      const key = `${s.saleDealId}:${seq}`;
      if (isMilestoneSeq(seq) || outOfRange.has(key)) continue;
      outOfRange.add(key);
      d.log(`back-to-back: a sale milestone's number is outside 1-${MAX_MILESTONE_SEQ}: no release nonce of it is read`, { saleDealId: s.saleDealId, seq });
    }
    let found: number[];
    try {
      found = await unrecordedReleases(d, s.escrowDealId, s.seqs);
    } catch (e) {
      // Counts kept, nothing counted: an outage is told once, as an error, after as many passes as an alarm waits.
      for (const seq of s.seqs) seen.add(`${s.saleDealId}:${seq}`);
      const n = (unreadable.get(s.saleDealId) ?? 0) + 1;
      unreadable.set(s.saleDealId, n);
      if (n > RELEASE_UNRECORDED_PASSES && !unreadableTold.has(s.saleDealId)) {
        unreadableTold.add(s.saleDealId);
        d.log("ERROR: a back-to-back sale's release nonces could not be read for many passes in a row: a release of it not recorded would not be found", { saleDealId: s.saleDealId, passes: n, error: String(e) });
      }
      continue;
    }
    unreadable.delete(s.saleDealId);
    unreadableTold.delete(s.saleDealId);
    // Read after the database said it ended, so after the chain did: what was found now is all there will ever be.
    if (s.terminal && found.length === 0) { done.add(s.saleDealId); continue; }
    for (const seq of found) {
      const key = `${s.saleDealId}:${seq}`;
      seen.add(key);
      unrecorded++;
      const n = (passes.get(key) ?? 0) + 1;
      passes.set(key, n);
      if (n <= RELEASE_UNRECORDED_PASSES || alarmed.has(key)) continue;
      d.log('ERROR: a back-to-back sale release made on chain is not recorded in the database; its supplier is not paid until an operator records it', { saleDealId: s.saleDealId, seq, passes: n });
      try {
        await d.alarm(s.saleDealId, seq);
        alarmed.add(key);
      } catch (e) {
        d.log('back-to-back: the release-unrecorded alarm was not recorded; tried again next pass', { saleDealId: s.saleDealId, seq, error: String(e) });
      }
    }
  }
  // A release now recorded, or a sale no longer watched, starts from zero.
  for (const key of [...passes.keys()]) if (!seen.has(key)) { passes.delete(key); alarmed.delete(key); }
  for (const sale of [...unreadable.keys()]) if (!sales.has(sale)) { unreadable.delete(sale); unreadableTold.delete(sale); }
  for (const key of [...outOfRange]) if (!sales.has(key.slice(0, key.lastIndexOf(':')))) outOfRange.delete(key);
  for (const sale of [...done]) if (!sales.has(sale)) done.delete(sale);
  return { unrecorded };
}
