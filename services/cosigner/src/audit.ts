import { closeSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * Every request the co-signer answered after authenticating it, signed or
 * refused, chained by hash. It is also the co-signer's memory: the rolling
 * refill total, the refills it signed that may still be pending, and the set
 * of transfer ids it signed (which the monitor compares against what appears
 * on chain) come from here and nowhere else. Back it up off this host.
 *
 * Each line is the record plus `prev` (the previous line's hash) and `hash`
 * (sha256 of prev + the record's JSON). Editing, inserting, deleting or
 * reordering a line breaks the chain and `open` refuses the file. Cutting
 * lines off the END cannot be seen from the file alone: compare the last
 * hash with an off-host copy.
 *
 * A line is written and fsynced before `append` returns, and the server only
 * hands a signature out after that, so a signature never exists that the log
 * does not know about. A crash mid-write leaves a torn last line; `open` then
 * refuses the file (fail closed) and a human decides.
 *
 * Refusals are bounded: whoever holds the HMAC key can have requests refused
 * as fast as it likes, at no chain cost. `refuse` writes at most one line per
 * (network, refusal) per REFUSAL_WINDOW_MS; that line's `count` is the
 * refusals it stands for -- itself and those suppressed since the previous
 * line of its kind. A suppressed refusal is first written in that next
 * line's count; the count of those suppressed when the process stops is
 * lost. Signed lines are never aggregated.
 *
 * `open` reads the file line by line, never as one string, and keeps only
 * what the policy and the monitor need: the signed REFILLs (for the 24 h
 * total, trimmed as signedSince is asked), the signed refills not yet
 * settled on chain, and the ids of every signature (proposalsSigned).
 * Refusals are written, not kept.
 */
export class AuditBroken extends Error {}
/** A write to the log failed earlier: nothing more is signed until the service restarts and re-reads the file. */
export class AuditPoisoned extends Error {}

export interface AuditRecord {
  at: number; network: string; kind: 'evm' | 'stellar'; reason: string;
  vault: string; to: string; amount: string;
  /** `<vault>:<transfer id>` once the request reached the policy; the monitor matches on-chain proposals against it. */
  id: string;
  /** `signed` or `refused: <why>`. Only `signed` counts toward any total. */
  decision: string;
  /** Stellar only: the last ledger at which the signed authorisation can be used. */
  validUntil?: number;
  /** Refusals only (absent from lines older than aggregation): how many refusals this line stands for. */
  count?: number;
}
type Line = AuditRecord & { prev: string; hash: string };

const GENESIS = '0'.repeat(64);
const hashOf = (r: AuditRecord, prev: string) => createHash('sha256').update(prev + JSON.stringify(r)).digest('hex');

/** At most one refusal line per (network, refusal) per this long. */
export const REFUSAL_WINDOW_MS = 60_000;
const DAY = 24 * 3600 * 1000;
/**
 * How far before the `sinceMs` it is asked for a signed refill stays in
 * memory: a clock that steps back by up to this much later still finds it.
 */
const KEEP_BEFORE_SINCE_MS = 7 * DAY;
/** No line is this long; a "line" that is, is not one, and is not buffered whole. */
const MAX_LINE = 64 * 1024;

/** Calls `each` with every line of the file (no newline) and its 1-based number, 64 KiB at a time. */
function eachLine(path: string, each: (text: string, n: number) => void): void {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    let rest = Buffer.alloc(0);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, 0, buf.length, null);
      if (got === 0) break;
      const chunk = Buffer.concat([rest, buf.subarray(0, got)]);
      let start = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        each(chunk.toString('utf8', start, nl), ++n);
        start = nl + 1;
      }
      rest = chunk.subarray(start);
      if (rest.length > MAX_LINE) throw new AuditBroken(`audit log broken at line ${n + 1}: longer than ${MAX_LINE} bytes`);
    }
    if (rest.length > 0) each(rest.toString('utf8'), ++n); // a torn last line: refused by the caller
  } finally {
    closeSync(fd);
  }
}

export class AuditLog {
  private poisoned = false;
  /** Hash of the last line: the next line's `prev`. */
  private last = GENESIS;
  /** Ids of every transfer signed, per network. */
  private readonly ids = new Map<string, Set<string>>();
  /** Signed REFILLs, in file order, trimmed by signedSince only. */
  private recent: { network: string; at: number; amount: bigint }[] = [];
  /** Signed REFILLs not yet settled on chain, by line hash, oldest first. */
  private readonly unsettled = new Map<string, AuditRecord & { hash: string }>();
  /** Per `network\nrefusal`: when its last line was written, and the refusals suppressed since. */
  private readonly refusals = new Map<string, { at: number; suppressed: number }>();

  private constructor(private readonly path: string) {}

  static open(path: string): AuditLog {
    closeSync(openSync(path, 'a', 0o600)); // create if missing, owner-only
    const log = new AuditLog(path);
    eachLine(path, (text, i) => {
      if (text === '') return;
      let l: Line;
      try { l = JSON.parse(text); } catch { throw new AuditBroken(`audit log broken at line ${i}: not JSON`); }
      if (typeof l !== 'object' || l === null || Array.isArray(l)) throw new AuditBroken(`audit log broken at line ${i}`);
      const { prev: p, hash, ...rec } = l;
      if (p !== log.last || hash !== hashOf(rec, log.last)) throw new AuditBroken(`audit log broken at line ${i}`);
      log.last = hash;
      log.remember(rec, hash);
    });
    return log;
  }

  /** Keeps what a line means for the policy and the monitor; drops the rest. */
  private remember(r: AuditRecord, hash: string): void {
    if (r.decision === 'signed') {
      let ids = this.ids.get(r.network);
      if (!ids) this.ids.set(r.network, (ids = new Set()));
      ids.add(r.id);
      if (r.reason === 'REFILL') {
        this.recent.push({ network: r.network, at: r.at, amount: BigInt(r.amount) });
        this.unsettled.set(hash, { ...r, hash });
      }
    } else {
      this.refusals.set(`${r.network}\n${r.decision}`, { at: r.at, suppressed: 0 });
    }
  }

  /**
   * Writes and fsyncs the record; returns its hash. Any failure -- a short
   * write included, which would leave a torn line -- poisons the log for this
   * process: the file may now hold a partial line, or a line this object does
   * not know about, so every later append -- and with it every signature --
   * is refused until a restart re-reads and re-checks it.
   */
  append(rec: AuditRecord): string {
    if (this.poisoned) throw new AuditPoisoned('an audit log write failed earlier; restart required');
    const clean: AuditRecord = { ...rec };
    if (clean.validUntil === undefined) delete clean.validUntil;
    if (clean.count === undefined) delete clean.count;
    const line: Line = { ...clean, prev: this.last, hash: hashOf(clean, this.last) };
    const bytes = Buffer.from(JSON.stringify(line) + '\n', 'utf8');
    try {
      const fd = openSync(this.path, 'a', 0o600);
      try {
        const written = writeSync(fd, bytes);
        if (written !== bytes.length) throw new Error(`audit log short write: ${written} of ${bytes.length} bytes`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      this.poisoned = true;
      throw e;
    }
    this.last = line.hash;
    this.remember(clean, line.hash);
    return line.hash;
  }

  /**
   * Logs a refused request, aggregated (see the header): writes a line with
   * its `count` and returns its hash, or returns null when a line of the same
   * network and refusal was written less than REFUSAL_WINDOW_MS before (by
   * the records' own `at`) and this refusal is only counted.
   */
  refuse(rec: AuditRecord): string | null {
    const s = this.refusals.get(`${rec.network}\n${rec.decision}`);
    if (s && Math.abs(rec.at - s.at) < REFUSAL_WINDOW_MS) { s.suppressed++; return null; }
    return this.append({ ...rec, count: 1 + (s?.suppressed ?? 0) });
  }

  isPoisoned(): boolean {
    return this.poisoned;
  }

  /**
   * Sum of REFILL amounts signed on `network` at or after `sinceMs`, the
   * caller's wall clock less 24 h. Refills more than KEEP_BEFORE_SINCE_MS
   * before it are dropped from memory here, and only here: trimming against
   * the records' own times would let one record stamped in the future (a
   * host clock that jumped ahead once) drop every real refill and switch the
   * 24 h limit off, in this process and after every restart. A future-stamped
   * refill instead stays counted, which errs on the safe side.
   */
  signedSince(network: string, sinceMs: number): bigint {
    this.recent = this.recent.filter((r) => r.at >= sinceMs - KEEP_BEFORE_SINCE_MS);
    return this.recent.filter((r) => r.network === network && r.at >= sinceMs).reduce((t, r) => t + r.amount, 0n);
  }

  /**
   * Every REFILL signed on `network` and not yet `settle`d, oldest first, each
   * with its own line hash (unique per signature). After a restart that is
   * every refill in the file, until the server has checked each on chain once.
   */
  openRefills(network: string): (AuditRecord & { hash: string })[] {
    return [...this.unsettled.values()].filter((r) => r.network === network);
  }

  /** The refill of line `hash` is final on chain (spent, or expired unused): it no longer counts as pending. */
  settle(hash: string): void {
    this.unsettled.delete(hash);
  }

  /** Ids of every transfer signed on `network`, whatever the reason. */
  proposalsSigned(network: string): ReadonlySet<string> {
    return this.ids.get(network) ?? new Set();
  }
}
