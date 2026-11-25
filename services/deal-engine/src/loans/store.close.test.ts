// What the loans pass's two cancellations write, against a mocked database (no Postgres-backed test exists in this
// package): the compare-and-set conditions are rendered to SQL by drizzle's own dialect, so what is checked is what
// Postgres would be sent.
import { PgDialect } from 'drizzle-orm/pg-core';

const updates: Array<{ set: Record<string, unknown>; where: unknown }> = [];
const executed: unknown[] = [];
const row = { id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: '500', principal: '500', termDays: 30, status: 'DISBURSED' };

jest.mock('../db/client', () => {
  const schema = jest.requireActual('../db/schema');
  const chain = (result: () => unknown[]) => {
    const q: any = {
      from: () => q, where: () => q, limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej),
    };
    return q;
  };
  return {
    schema,
    db: {
      select: () => chain(() => [row]),
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: (where: unknown) => {
            updates.push({ set, where });
            return { returning: async () => [{ ...row, ...set }] };
          },
        }),
      }),
      execute: async (q: unknown) => { executed.push(q); return []; },
    },
  };
});

jest.mock('../crypto', () => ({
  keys: () => ({}),
  openRow: async (_k: unknown, _t: string, r: unknown) => r,
  sealRow: async (_k: unknown, _t: string, r: { note: string }) => ({ ...r, note: `sealed(${r.note})` }),
}));

import { loanStore } from './store';

const text = (q: unknown) => {
  const { sql, params } = new PgDialect().sqlToQuery(q as any);
  return { sql: sql.replace(/\s+/g, ' '), params };
};

beforeEach(() => { updates.length = 0; executed.length = 0; });

describe('cancelling a loan whose transfer never landed', () => {
  const NOW = new Date('2026-12-31T00:00:00Z');

  it('only while it is paid out, not seen delivered, and its transfer is still the one read FAILED', async () => {
    const closed = await loanStore.closeUndelivered('l1', '0xdis', 'never reached the deal address', NOW);
    expect(closed).toMatchObject({ id: 'l1', status: 'CANCELLED' });
    expect(updates).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ status: 'CANCELLED', closedAt: NOW, updatedAt: NOW, note: 'sealed(never reached the deal address)' });
    const w = text(updates[0].where);
    expect(w.sql).toBe(
      '("deal_loans"."id" = $1 and "deal_loans"."status" in ($2, $3) and "deal_loans"."delivered_at" is null and "deal_loans"."disburse_tx" = $4)',
    );
    expect(w.params).toEqual(['l1', 'DISBURSED', 'OVERDUE', '0xdis']);
  });

  it('with no transfer written down, only while there still is none', async () => {
    await loanStore.closeUndelivered('l1', null, 'never sent', NOW);
    expect(text(updates[0].where).sql).toMatch(/"deal_loans"\."disburse_tx" is null\)$/);
  });
});

describe('cancelling loans their deal left behind', () => {
  it('never touches a loan paid out: only one asked for, offered or accepted', async () => {
    await loanStore.cancelStale();
    const { sql } = text(executed[0]);
    expect(sql).toMatch(/l\.status IN \('REQUESTED', 'OFFERED', 'ACCEPTED'\) AND d\.state = 'CANCELLED'/);
    expect(sql).toMatch(/l\.status IN \('REQUESTED', 'OFFERED'\) AND d\.state NOT IN \('DRAFT', 'PROPOSED', 'ACCEPTED'\)/);
    expect(sql).not.toMatch(/DISBURSED|OVERDUE/);
  });
});
