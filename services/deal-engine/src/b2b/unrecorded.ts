/**
 * A back-to-back sale release the escrow made whose bookkeeping failed afterwards (a crash, a database error after
 * the release landed): nothing retries it, because the release nonce is spent and the release routes cannot run
 * again. The supplier's carve-out then sits in the hot wallet with no DUE row, and the purchase never completes.
 * Each pass reads, for every sale of a live pair, the release nonce of each milestone not recorded as released; one
 * spent for RELEASE_UNRECORDED_PASSES passes (15 s each, about 5 minutes) is told once to the operators, by an error
 * in the log and the platform audit B2B_RELEASE_UNRECORDED, to record it (POST
 * /v1/admin/deals/:id/milestones/:seq/record-release). A failed alarm write is tried again next pass.
 */
export const RELEASE_UNRECORDED_PASSES = 20;

export interface UnrecordedDeps {
  /** Sales of pairs not erased yet (links ACTIVE or CLOSED), with their escrow id and their milestones not RELEASED. */
  salesToWatch(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[] }>>;
  /** The escrow's Release-domain nonce of milestone `seq` (NONCE.release). Throws when it cannot be read. */
  releaseNonceUsed(escrowDealId: string, seq: number): Promise<boolean>;
  /** B2B_RELEASE_UNRECORDED on the platform log, written once (repo.platformAuditHas). */
  alarm(saleDealId: string, seq: number): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
}

const passes = new Map<string, number>();
const alarmed = new Set<string>();

export async function unrecordedReleases(d: Pick<UnrecordedDeps, 'releaseNonceUsed'>, escrowDealId: string, seqs: number[]): Promise<number[]> {
  const out: number[] = [];
  for (const seq of seqs) if (await d.releaseNonceUsed(escrowDealId, seq)) out.push(seq);
  return out;
}

export async function watchUnrecordedReleases(d: UnrecordedDeps): Promise<{ unrecorded: number }> {
  let unrecorded = 0;
  const seen = new Set<string>();
  for (const s of await d.salesToWatch()) {
    let found: number[];
    try {
      found = await unrecordedReleases(d, s.escrowDealId, s.seqs);
    } catch (e) {
      d.log("back-to-back: a sale's release nonces could not be read; checked again next pass", { saleDealId: s.saleDealId, error: String(e) });
      for (const seq of s.seqs) seen.add(`${s.saleDealId}:${seq}`);
      continue;
    }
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
  return { unrecorded };
}
