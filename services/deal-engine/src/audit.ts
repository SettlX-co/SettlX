import { createHash } from 'node:crypto';

export interface AuditInput {
  /**
   * Null for platform-level events — a signup, a removed authenticator, a key
   * rotation. Those have no deal, and refusing to hash them would mean the
   * platform's most security-relevant actions were the ones it could not
   * record. Existing hashes are unaffected: every stored row has a string here,
   * and `canonicalize` already emits `null` distinctly from any string.
   */
  dealId: string | null;
  actor: string;
  eventType: string;
  payload: unknown;
  prevHash: string | null;
}

// Deterministic stringify: sort object keys recursively so the same data
// always hashes identically, regardless of key order (Postgres jsonb does
// not preserve insertion order).
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize((value as Record<string, unknown>)[k])).join(',') + '}';
}

export function computeHash(input: AuditInput): string {
  const canonical = canonicalize({
    dealId: input.dealId,
    actor: input.actor,
    eventType: input.eventType,
    payload: input.payload,
    prevHash: input.prevHash ?? '',
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function verifyChain(
  events: { prevHash: string | null; thisHash: string; dealId: string | null; actor: string; eventType: string; payload: unknown }[],
): boolean {
  let prev: string | null = null;
  for (const e of events) {
    if (e.prevHash !== prev) return false;
    const expected = computeHash({ dealId: e.dealId, actor: e.actor, eventType: e.eventType, payload: e.payload, prevHash: prev });
    if (expected !== e.thisHash) return false;
    prev = e.thisHash;
  }
  return true;
}
