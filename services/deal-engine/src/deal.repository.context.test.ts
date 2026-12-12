// How a deal's context is written, against a mocked database (no Postgres-backed test exists in this package): the
// statements are rendered to SQL by drizzle's own dialect, so what is checked is what Postgres would be sent.
//
//   - updateContext merges its patch into the row as it is when the UPDATE takes the row lock, in one statement: two
//     writers of different keys cannot drop each other's (the post-quantum decision, a funding claim);
//   - the funding claim and its release write their own key only, under the lock they already take;
//   - the post-quantum decision is stored first-writer-wins, and what is answered is the stored one.
import { PgDialect } from 'drizzle-orm/pg-core';

type Write = { via: string; set: Record<string, unknown>; where: unknown };
const writes: Write[] = [];
const selects: Array<{ via: string; forUpdate: boolean }> = [];
const log: string[] = [];
/** What the next UPDATE ... RETURNING answers, and what the next SELECTs answer, in order. */
let returned: unknown[] = [];
const selectResults: unknown[][] = [];

jest.mock('./db/client', () => {
  const schema = jest.requireActual('./db/schema');
  const handle = (via: string) => ({
    select: () => {
      const entry = { via, forUpdate: false };
      selects.push(entry);
      log.push(`${via}:select`);
      const q: any = {
        from: () => q, where: () => q, limit: () => q, orderBy: () => q,
        for: (mode: string) => { entry.forUpdate = mode === 'update'; return q; },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve(selectResults.shift() ?? []).then(res, rej),
      };
      return q;
    },
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          writes.push({ via, set, where });
          log.push(`${via}:update`);
          const done = Promise.resolve(undefined);
          return Object.assign(done, { returning: async () => returned });
        },
      }),
    }),
  });
  const db: any = handle('db');
  db.transaction = async (fn: (tx: unknown) => unknown) => { log.push('transaction'); return fn(handle('tx')); };
  return { schema, db };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
}));

import { DealRepository } from './deal.repository';

const repo = new DealRepository();
const text = (q: unknown) => {
  const { sql, params } = new PgDialect().sqlToQuery(q as any);
  return { sql: sql.replace(/\s+/g, ' '), params };
};

beforeEach(() => {
  writes.length = 0; selects.length = 0; log.length = 0; selectResults.length = 0; returned = [];
});

describe('updateContext', () => {
  it('merges the patch into the row in one UPDATE, reading nothing first, and answers the merged context', async () => {
    returned = [{ context: { securexPq: { scheme: 2 }, escrowFunded: true } }];
    expect(await repo.updateContext('d1', { escrowFunded: true })).toEqual({ securexPq: { scheme: 2 }, escrowFunded: true });
    expect(log).toEqual(['db:update']);
    const c = text(writes[0].set.context);
    expect(c.sql).toBe(`COALESCE("deals"."context", '{}'::jsonb) || $1::jsonb`);
    expect(c.params).toEqual([JSON.stringify({ escrowFunded: true })]);
    expect(writes[0].set.updatedAt).toBeInstanceOf(Date);
    expect(text(writes[0].where)).toEqual({ sql: '"deals"."id" = $1', params: ['d1'] });
  });

  it('never erases a key with an undefined value (JSON drops it, so the stored one stays)', async () => {
    returned = [{ context: {} }];
    await repo.updateContext('d1', { escrowFunded: undefined, fullyFunded: true } as any);
    expect(text(writes[0].set.context).params).toEqual([JSON.stringify({ fullyFunded: true })]);
  });

  it('throws when no deal row matched', async () => {
    returned = [];
    await expect(repo.updateContext('nope', { escrowFunded: true })).rejects.toThrow('Deal nope not found');
  });
});

describe('the funding claim', () => {
  const accepted = (context: Record<string, unknown>) => [{ id: 'd1', state: 'ACCEPTED', context }];

  it('writes fundingClaimed alone, merged under the row lock it checks the refusal on', async () => {
    selectResults.push(accepted({ securexPq: { scheme: 2 } }));
    await repo.claimFunding('d1');
    expect(selects).toEqual([{ via: 'tx', forUpdate: true }]);
    expect(writes).toHaveLength(1);
    expect(writes[0].via).toBe('tx');
    const c = text(writes[0].set.context);
    expect(c.sql).toBe(`COALESCE("deals"."context", '{}'::jsonb) || $1::jsonb`);
    expect(c.params).toEqual([JSON.stringify({ fundingClaimed: true })]);
  });

  it('is still refused on a claimed deal, writing nothing', async () => {
    selectResults.push(accepted({ fundingClaimed: true }));
    await expect(repo.claimFunding('d1')).rejects.toThrow(/already being funded/);
    expect(writes).toEqual([]);
  });

  it('is given back writing fundingClaimed=false alone, under the lock', async () => {
    selectResults.push(accepted({ fundingClaimed: true, securexPq: null }));
    await repo.releaseFundingClaim('d1');
    expect(selects).toEqual([{ via: 'tx', forUpdate: true }]);
    expect(writes[0].via).toBe('tx');
    expect(text(writes[0].set.context).params).toEqual([JSON.stringify({ fundingClaimed: false })]);
  });

  it('is not given back on a funded deal', async () => {
    selectResults.push(accepted({ fundingClaimed: true, escrowFunded: true }));
    await repo.releaseFundingClaim('d1');
    expect(writes).toEqual([]);
  });
});

describe("a deal's post-quantum decision", () => {
  it('is written only where none is stored, then read back', async () => {
    selectResults.push([{ context: { securexPq: { scheme: 2 } } }]);
    expect(await repo.setSecurexPqOnce('d1', { scheme: 2 })).toEqual({ scheme: 2 });
    expect(log).toEqual(['db:update', 'db:select']);
    const c = text(writes[0].set.context);
    expect(c.sql).toBe(`jsonb_set(COALESCE("deals"."context", '{}'::jsonb), '{securexPq}', $1::jsonb)`);
    expect(c.params).toEqual([JSON.stringify({ scheme: 2 })]);
    expect(text(writes[0].where)).toEqual({
      sql: `("deals"."id" = $1 and "deals"."erased_at" is null and NOT (COALESCE("deals"."context", '{}'::jsonb) ? 'securexPq'))`, params: ['d1'],
    });
  });

  it('stores legacy as JSON null, a stored key, not an absent one', async () => {
    selectResults.push([{ context: { securexPq: null } }]);
    expect(await repo.setSecurexPqOnce('d1', null)).toBeNull();
    expect(text(writes[0].set.context).params).toEqual(['null']);
  });

  it('answers the decision already stored when another writer was first, not its own', async () => {
    selectResults.push([{ context: { securexPq: null } }]);
    expect(await repo.setSecurexPqOnce('d1', { scheme: 2 })).toBeNull();
    selectResults.push([{ context: { securexPq: { scheme: 2 } } }]);
    expect(await repo.setSecurexPqOnce('d1', null)).toEqual({ scheme: 2 });
  });

  it('never stores a decision in an erased deal and answers legacy for it', async () => {
    selectResults.push([{ context: {}, erasedAt: new Date() }]);
    expect(await repo.setSecurexPqOnce('d1', { scheme: 2 })).toBeNull();
    expect(text(writes[0].where).sql).toContain('"deals"."erased_at" is null');
  });

  it('throws when the deal is gone or holds no decision after the write', async () => {
    selectResults.push([]);
    await expect(repo.setSecurexPqOnce('nope', null)).rejects.toThrow('Deal nope not found');
    selectResults.push([{ context: {} }]);
    await expect(repo.setSecurexPqOnce('d1', null)).rejects.toThrow(/post-quantum decision/);
  });
});
