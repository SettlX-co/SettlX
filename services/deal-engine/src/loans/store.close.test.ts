// What the loans pass's two cancellations write, what a repayment touches on its loan, and how a disbursement's transfer
// is written on its loan, against a mocked database
// (no Postgres-backed test exists in this package): the compare-and-set conditions are rendered to SQL by drizzle's
// own dialect, so what is checked is what Postgres would be sent.
import { PgDialect } from 'drizzle-orm/pg-core';

const updates: Array<{ via: string; table: unknown; set: Record<string, unknown>; where: unknown }> = [];
const executed: unknown[] = [];
const inserted: Array<Record<string, unknown>> = [];
const row = { id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: '500', principal: '500', termDays: 30, status: 'DISBURSED' };
/** What the next compare-and-set answers: the updated row, or nothing when it did not apply. */
const cas = { applies: true };

jest.mock('../db/client', () => {
  const schema = jest.requireActual('../db/schema');
  const chain = (result: () => unknown[]) => {
    const q: any = {
      from: () => q, where: () => q, limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej),
    };
    return q;
  };
  const handle = (via: string) => ({
    via,
    select: () => chain(() => [row]),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          updates.push({ via, table, set, where });
          const done = Promise.resolve(undefined);
          return Object.assign(done, { returning: async () => (cas.applies ? [{ ...row, ...set }] : []) });
        },
      }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'r1', txNonce: null, claim: null, claimedAt: null, ...v }] };
      },
    }),
    execute: async (q: unknown) => { executed.push(q); return []; },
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

import { db, schema } from '../db/client';
import { insertRepayment, loanStore } from './store';

const text = (q: unknown) => {
  const { sql, params } = new PgDialect().sqlToQuery(q as any);
  return { sql: sql.replace(/\s+/g, ' '), params };
};

beforeEach(() => { updates.length = 0; executed.length = 0; inserted.length = 0; cas.applies = true; });

describe('cancelling a loan whose transfer never landed', () => {
  const NOW = new Date('2026-12-31T00:00:00Z');

  it('only while it is paid out, not seen delivered, never repaid on, and its transfer is still the one read FAILED', async () => {
    const written: unknown[] = [];
    const closed = await loanStore.closeUndelivered('l1', '0xdis', 'never reached the deal address', NOW, async (q) => { written.push(q); });
    expect(closed).toMatchObject({ id: 'l1', status: 'CANCELLED' });
    expect(updates).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ status: 'CANCELLED', closedAt: NOW, updatedAt: NOW, note: 'sealed(never reached the deal address)' });
    const w = text(updates[0].where);
    expect(w.sql).toBe(
      '("deal_loans"."id" = $1 and "deal_loans"."status" in ($2, $3) and "deal_loans"."delivered_at" is null'
      + ' and NOT EXISTS (SELECT 1 FROM loan_repayments r WHERE r.loan_id = "deal_loans"."id")'
      + ' and "deal_loans"."disburse_tx" = $4)',
    );
    expect(w.params).toEqual(['l1', 'DISBURSED', 'OVERDUE', '0xdis']);
  });

  it('writes its audit in the cancel\'s own transaction, and none when the cancel did not apply', async () => {
    const written: Array<{ via: string }> = [];
    await loanStore.closeUndelivered('l1', '0xdis', 'n', NOW, async (q) => { written.push(q as unknown as { via: string }); });
    expect(updates[0].via).toBe('tx');
    expect(written.map((q) => q.via)).toEqual(['tx']);
    cas.applies = false;
    written.length = 0;
    expect(await loanStore.closeUndelivered('l1', '0xdis', 'n', NOW, async (q) => { written.push(q as unknown as { via: string }); })).toBeNull();
    expect(written).toEqual([]);
  });

  it('with no transfer written down, only while there still is none', async () => {
    await loanStore.closeUndelivered('l1', null, 'never sent', NOW, async () => {});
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

describe('a repayment', () => {
  it("touches its loan's updated_at in its own transaction, so the compliance pass sees it once it commits", async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    await db.transaction(async (tx) => {
      await insertRepayment(tx, {
        loanId: 'l1', amount: 10n, interestPart: 1n, principalPart: 9n, excess: 0n, source: 'DEPOSIT', ref: 'deposit:d', transfer: 'NONE', tx: null, at,
      });
    });
    expect(inserted).toEqual([expect.objectContaining({ loanId: 'l1', amount: '10', createdAt: at })]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ via: 'tx', table: schema.dealLoans });
    expect(updates[0].set.updatedAt).toBeInstanceOf(Date);
    expect(text(updates[0].where)).toEqual({ sql: '"deal_loans"."id" = $1', params: ['l1'] });
  });
});

// The final review's I3 (and M5): the lender's transfer is written as a compare-and-set on the one read before it, and
// a new transfer restarts the loan's dates, so interest and the term run from the transfer that lent.
describe('writing the lender\'s transfer on the loan', () => {
  const NOW = new Date('2026-12-31T00:00:00Z');

  it('replaces the transfer read, and restarts disbursedAt, dueAt and DISBURSED when it is a new one', async () => {
    await loanStore.recordDisburseTx('l1', { tx: '0xnew', nonce: 9 }, '0xold', NOW);
    expect(updates).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ disburseTx: '0xnew', disburseNonce: 9, disbursedAt: NOW, status: 'DISBURSED', updatedAt: NOW });
    expect(text(updates[0].set.dueAt).sql).toContain('make_interval(days => "deal_loans"."term_days")');
    const w = text(updates[0].where);
    expect(w.sql).toBe('("deal_loans"."id" = $1 and "deal_loans"."status" in ($2, $3) and "deal_loans"."disburse_tx" = $4)');
    expect(w.params).toEqual(['l1', 'DISBURSED', 'OVERDUE', '0xold']);
  });

  it('writes the first transfer only over none', async () => {
    await loanStore.recordDisburseTx('l1', { tx: '0xdis', nonce: 7 }, null, NOW);
    expect(updates[0].set).toMatchObject({ disburseTx: '0xdis', disbursedAt: NOW });
    expect(text(updates[0].where).sql).toBe('("deal_loans"."id" = $1 and "deal_loans"."status" in ($2, $3) and "deal_loans"."disburse_tx" is null)');
  });

  it('keeps the dates when the very transaction is written again', async () => {
    await loanStore.recordDisburseTx('l1', { tx: '0xdis', nonce: 7 }, '0xdis', NOW);
    expect(updates[0].set).toEqual({ disburseTx: '0xdis', disburseNonce: 7, updatedAt: NOW });
  });

  it('throws, so it is never broadcast, when the loan no longer carries the transfer read', async () => {
    cas.applies = false;
    await expect(loanStore.recordDisburseTx('l1', { tx: '0xnew', nonce: 9 }, '0xold', NOW)).rejects.toThrow(/nothing sent/);
  });
});
