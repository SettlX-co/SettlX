import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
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
 */
export class AuditBroken extends Error {}

export interface AuditRecord {
  at: number; network: string; kind: 'evm' | 'stellar'; reason: string;
  vault: string; to: string; amount: string;
  /** `<vault>:<transfer id>` once the request reached the policy; the monitor matches on-chain proposals against it. */
  id: string;
  /** `signed` or `refused: <why>`. Only `signed` counts toward any total. */
  decision: string;
  /** Stellar only: the last ledger at which the signed authorisation can be used. */
  validUntil?: number;
}
type Line = AuditRecord & { prev: string; hash: string };

const GENESIS = '0'.repeat(64);
const hashOf = (r: AuditRecord, prev: string) => createHash('sha256').update(prev + JSON.stringify(r)).digest('hex');

export class AuditLog {
  private constructor(private readonly path: string, private readonly lines: Line[]) {}

  static open(path: string): AuditLog {
    closeSync(openSync(path, 'a', 0o600)); // create if missing, owner-only
    const lines: Line[] = [];
    let prev = GENESIS;
    for (const [i, text] of readFileSync(path, 'utf8').split('\n').entries()) {
      if (text === '') continue;
      let l: Line;
      try { l = JSON.parse(text); } catch { throw new AuditBroken(`audit log broken at line ${i + 1}: not JSON`); }
      if (typeof l !== 'object' || l === null || Array.isArray(l)) throw new AuditBroken(`audit log broken at line ${i + 1}`);
      const { prev: p, hash, ...rec } = l;
      if (p !== prev || hash !== hashOf(rec, prev)) throw new AuditBroken(`audit log broken at line ${i + 1}`);
      lines.push(l);
      prev = hash;
    }
    return new AuditLog(path, lines);
  }

  /** Writes and fsyncs the record; returns its hash. */
  append(rec: AuditRecord): string {
    const prev = this.lines.at(-1)?.hash ?? GENESIS;
    const clean: AuditRecord = { ...rec };
    if (clean.validUntil === undefined) delete clean.validUntil;
    const line: Line = { ...clean, prev, hash: hashOf(clean, prev) };
    const fd = openSync(this.path, 'a', 0o600);
    try {
      writeSync(fd, JSON.stringify(line) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.lines.push(line);
    return line.hash;
  }

  private signed(network: string): Line[] {
    return this.lines.filter((l) => l.network === network && l.decision === 'signed');
  }

  /** Sum of REFILL amounts signed on `network` at or after `sinceMs`. */
  signedSince(network: string, sinceMs: number): bigint {
    return this.signed(network)
      .filter((l) => l.reason === 'REFILL' && l.at >= sinceMs)
      .reduce((t, l) => t + BigInt(l.amount), 0n);
  }

  /** Every REFILL ever signed on `network`, oldest first. */
  signedRefills(network: string): AuditRecord[] {
    return this.signed(network).filter((l) => l.reason === 'REFILL').map(({ prev: _p, hash: _h, ...rec }) => rec);
  }

  /** Ids of every transfer signed on `network`, whatever the reason. */
  proposalsSigned(network: string): Set<string> {
    return new Set(this.signed(network).map((l) => l.id));
  }
}
