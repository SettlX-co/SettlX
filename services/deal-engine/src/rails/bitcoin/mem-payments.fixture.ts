import type { BitcoinPaymentRecord, BitcoinPaymentState, BitcoinPaymentStore, PaymentPatch } from './payments';

/** The payment store's semantics in memory (store.ts bitcoinPaymentStore): payments.test.ts, adapter.test.ts, operator.test.ts. */
const clone = <T>(v: T): T => structuredClone(v);

export class MemPayments implements BitcoinPaymentStore {
  readonly rows = new Map<string, BitcoinPaymentRecord>();
  readonly claims = new Map<string, string>();
  readonly deposits = new Set<string>();
  /** Throw once, before writing, on the next update to this state (a process dying there). */
  dieBefore: BitcoinPaymentState | null = null;
  constructor(readonly events: string[] = []) {}
  async byRef(ref: string) { const r = [...this.rows.values()].find((x) => x.redemptionRef === ref); return r ? clone(r) : null; }
  async claimed() { return new Set(this.claims.keys()); }
  async plan(r: BitcoinPaymentRecord) {
    if ([...this.rows.values()].some((x) => x.redemptionRef === r.redemptionRef)) return 'exists' as const;
    if (r.inputs.some((i) => this.claims.has(`${i.txid}:${i.vout}`))) return 'claimed' as const;
    this.rows.set(r.id, clone(r));
    for (const i of r.inputs) this.claims.set(`${i.txid}:${i.vout}`, r.id);
    this.events.push('PLANNED');
    return 'planned' as const;
  }
  async replan(id: string, from: { state: BitcoinPaymentState; version: number }, patch: PaymentPatch) {
    const r = this.rows.get(id);
    if (!r || r.state !== from.state || r.version !== from.version || !['PLANNED', 'ABANDONED', 'ABANDONED_CONFLICTED'].includes(r.state)) return false;
    const mine = (o: string) => this.claims.get(o) === id;
    if (patch.inputs?.some((i) => this.claims.has(`${i.txid}:${i.vout}`) && !mine(`${i.txid}:${i.vout}`))) return false;
    for (const [o, p] of [...this.claims]) if (p === id) this.claims.delete(o);
    Object.assign(r, clone(patch), { version: r.version + 1 });
    for (const i of r.inputs) this.claims.set(`${i.txid}:${i.vout}`, id);
    this.events.push(`REPLANNED from ${from.state}`);
    return true;
  }
  async update(id: string, from: { state: BitcoinPaymentState; version: number }, patch: PaymentPatch) {
    if (patch.state && patch.state === this.dieBefore) { this.dieBefore = null; throw new Error('the process died here'); }
    const r = this.rows.get(id);
    if (!r || r.state !== from.state || r.version !== from.version) return false;
    Object.assign(r, clone(patch), { version: r.version + 1 });
    this.events.push(patch.state ?? (patch.txid ? 'REPLACED' : 'UPDATED'));
    return true;
  }
  async abandon(id: string, version: number) {
    const r = this.rows.get(id);
    if (!r || r.state !== 'PLANNED' || r.version !== version) return false;
    r.state = 'ABANDONED'; r.version += 1;
    for (const [o, p] of [...this.claims]) if (p === id) this.claims.delete(o);
    return true;
  }
  async abandonConflicted(id: string, from: { state: BitcoinPaymentState; version: number }) {
    const r = this.rows.get(id);
    if (!r || r.state !== from.state || r.version !== from.version || !['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY'].includes(r.state)) return false;
    r.state = 'ABANDONED_CONFLICTED'; r.version += 1;
    for (const [o, p] of [...this.claims]) if (p === id) this.claims.delete(o);
    return true;
  }
  async active(recheckFrom: number) {
    return [...this.rows.values()].filter((r) => ['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY'].includes(r.state)
      || (r.state === 'CONFIRMED' && (r.blockHeight ?? 0) >= recheckFrom)).map(clone);
  }
  /** Credited deposits not swept, in satoshis each. */
  unswept: bigint[] = [];
  async unsweptSats(minSats: bigint) { return this.unswept.filter((s) => s > minSats).reduce((a, b) => a + b, 0n); }
  async isDepositAddress(address: string) { return this.deposits.has(address); }
}

