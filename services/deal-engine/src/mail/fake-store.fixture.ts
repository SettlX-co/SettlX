import { randomUUID } from 'node:crypto';
import type { OutboundEmail, OutboxStore } from './outbox';

/** An in-memory outbox store, holding opened rows (the sealing is tested against the repository). */
export function fakeOutboxStore() {
  const rows: OutboundEmail[] = [];
  const audits: Array<{ eventType: string; payload: unknown }> = [];
  /** Failure and race injection for the tests. */
  const hooks = {
    /** Throws for an update whose patch this says yes to. */
    failUpdate: (_id: string, _patch: Record<string, unknown>): boolean => false,
    /** Ids another process wins the claim of. */
    lostClaims: new Set<string>(),
    failAudit: false,
  };
  const store: OutboxStore = {
    async queueOutboundEmail(m) {
      if (m.dedupeKey) {
        const hit = rows.find((r) => r.dedupeKey === m.dedupeKey);
        if (hit) return hit.id;
      }
      const id = randomUUID();
      rows.push({
        id, kind: m.kind, toEmail: m.to, subject: m.subject, textBody: m.text, htmlBody: m.html, dedupeKey: m.dedupeKey ?? null,
        status: 'PENDING', attempts: 0, nextAttemptAt: new Date(0), sentAt: null, lastError: null, createdAt: new Date(),
      });
      return id;
    },
    async dueOutboundEmails(now, limit) {
      return rows
        .filter((r) => (r.status === 'PENDING' || r.status === 'FAILED' || r.status === 'SENDING') && r.nextAttemptAt <= now)
        .slice(0, limit).map((r) => ({ ...r }));
    },
    async claimOutboundEmail(id, now, leaseMs) {
      const r = rows.find((x) => x.id === id);
      if (!r || hooks.lostClaims.has(id)) return null;
      if (!(r.status === 'PENDING' || r.status === 'FAILED' || r.status === 'SENDING') || r.nextAttemptAt > now) return null;
      r.status = 'SENDING'; r.attempts += 1; r.nextAttemptAt = new Date(now.getTime() + leaseMs);
      return r.attempts;
    },
    async updateOutboundEmail(id, patch) {
      if (hooks.failUpdate(id, patch as Record<string, unknown>)) throw new Error('database unavailable');
      const r = rows.find((x) => x.id === id)!;
      Object.assign(r, patch);
    },
    async outboundEmails(kind) {
      return rows.filter((r) => !kind || r.kind === kind).map((r) => ({ ...r }));
    },
    async recordAudit(_dealId, _actor, eventType, payload) {
      if (hooks.failAudit) throw new Error('audit unavailable');
      audits.push({ eventType, payload });
    },
  };
  return { store, rows, audits, hooks };
}
