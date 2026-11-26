// A loan's acceptance or withdrawal against a deal's funding claim, against a mocked database (no Postgres-backed test
// exists in this package): the status change runs in one transaction that first takes the lock claimFunding takes on
// the deal row, then reads whether the funding began, under it. What is checked is the order of the statements on the
// transaction handle, the lock asked for, and that nothing is written once the funding began.
import { PgDialect } from 'drizzle-orm/pg-core';

type Step = { via: string; what: string; lock?: string; table?: unknown; set?: Record<string, unknown>; where?: unknown };
const steps: Step[] = [];
const world = { context: {} as Record<string, unknown> | null, debited: false, applies: true };
const row = { id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: '500', principal: '400', aprBps: 1200, termDays: 30, status: 'OFFERED' };

jest.mock('../db/client', () => {
  const schema = jest.requireActual('../db/schema');
  const handle = (via: string) => ({
    via,
    select: (fields?: Record<string, unknown>) => {
      const step: Step = { via, what: 'select' };
      const q: any = {
        from: (table: unknown) => { step.table = table; return q; },
        where: () => q, limit: () => q,
        for: (lock: string) => { step.lock = lock; return q; },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          steps.push(step);
          let out: unknown[];
          if (step.table === schema.deals) out = world.context === null ? [] : [{ context: world.context }];
          else if (step.table === schema.accountEntries) out = world.debited ? [{ id: 'e1' }] : [];
          else out = [row];
          void fields;
          return Promise.resolve(out).then(res, rej);
        },
      };
      return q;
    },
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          steps.push({ via, what: 'update', table, set, where });
          return { returning: async () => (world.applies ? [{ ...row, ...set }] : []) };
        },
      }),
    }),
  });
  const db: any = handle('db');
  db.transaction = async (fn: (tx: unknown) => unknown) => fn(handle('tx'));
  return { schema, db };
});

jest.mock('../crypto', () => ({
  keys: () => ({}),
  openRow: async (_k: unknown, _t: string, r: unknown) => r,
  sealRow: async (_k: unknown, _t: string, r: { note: string }) => ({ ...r, note: `sealed(${r.note})` }),
}));

import { schema } from '../db/client';
import { loanStore } from './store';

const text = (q: unknown) => {
  const { sql, params } = new PgDialect().sqlToQuery(q as any);
  return { sql: sql.replace(/\s+/g, ' '), params };
};
const NOW = new Date('2026-12-01T00:00:00Z');
const TERMS = { principal: 400n, aprBps: 1200, termDays: 30 };

beforeEach(() => { steps.length = 0; world.context = {}; world.debited = false; world.applies = true; });

describe('a loan accepted or withdrawn before the funding', () => {
  it('locks the deal row as claimFunding does, reads the funding under it, then writes, in one transaction', async () => {
    const r = await loanStore.transitionBeforeFunding('l1', 'd1', ['OFFERED'], { status: 'ACCEPTED', acceptedAt: NOW }, TERMS);
    expect(r).toMatchObject({ id: 'l1', status: 'ACCEPTED' });
    expect(steps.map((s) => [s.via, s.what, s.table === schema.deals ? 'deals' : s.table === schema.accountEntries ? 'entries' : 'loans', s.lock ?? '']))
      .toEqual([['tx', 'select', 'deals', 'update'], ['tx', 'select', 'entries', ''], ['tx', 'update', 'loans', '']]);
    const w = text(steps[2].where);
    expect(w.sql).toBe(
      '("deal_loans"."id" = $1 and "deal_loans"."status" in ($2) and "deal_loans"."principal" = $3'
      + ' and "deal_loans"."apr_bps" = $4 and "deal_loans"."term_days" = $5)',
    );
    expect(w.params).toEqual(['l1', 'OFFERED', '400', 1200, 30]);
  });

  it('writes nothing once the funding was claimed, or the account debited for it', async () => {
    world.context = { fundingClaimed: true };
    expect(await loanStore.transitionBeforeFunding('l1', 'd1', ['ACCEPTED'], { status: 'CANCELLED', closedAt: NOW })).toBe('started');
    world.context = {};
    world.debited = true;
    expect(await loanStore.transitionBeforeFunding('l1', 'd1', ['OFFERED'], { status: 'ACCEPTED', acceptedAt: NOW }, TERMS)).toBe('started');
    expect(steps.filter((s) => s.what === 'update')).toEqual([]);
  });

  it('answers null when the loan moved meanwhile', async () => {
    world.applies = false;
    expect(await loanStore.transitionBeforeFunding('l1', 'd1', ['OFFERED'], { status: 'ACCEPTED', acceptedAt: NOW }, TERMS)).toBeNull();
  });
});
