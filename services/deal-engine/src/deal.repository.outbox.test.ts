// The outbox rows are sealed: what reaches the database holds no address, subject or body in the clear, and what
// the repository reads back opens to them. Checked with the real key service over a mocked database (no
// Postgres-backed test exists in this package, as in deal.repository.guards.test.ts).

import { randomBytes } from 'node:crypto';

const inserted: Array<Record<string, any>> = [];
let selectResults: unknown[][] = [];
const updates: Array<Record<string, any>> = [];
/** What the next insert's returning() answers; null means the row it inserted. */
let insertReturns: unknown[] | null = null;

jest.mock('./db/client', () => {
  const insert = () => ({
    values: (v: Record<string, any>) => {
      const q: any = {
        onConflictDoNothing: () => q,
        returning: async () => { if (insertReturns) return insertReturns; inserted.push(v); return [{ id: v.id }]; },
        then: (res: (x: unknown) => unknown) => { inserted.push(v); return res(undefined); },
      };
      return q;
    },
  });
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, orderBy: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const update = () => ({ set: (s: Record<string, any>) => { updates.push(s); return { where: async () => {} }; } });
  const tableProxy = (table: string) => new Proxy({ __table: table }, { get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`) });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  return { db: { insert, select, update }, schema };
});

import { setKeyService, LocalKeyService, resetKeyService } from './crypto';
import { DealRepository } from './deal.repository';

const repo = new DealRepository();
beforeAll(() => setKeyService(new LocalKeyService(randomBytes(32))));
afterAll(() => resetKeyService());
beforeEach(() => { inserted.length = 0; updates.length = 0; selectResults = []; insertReturns = null; });

describe('the outbound email row', () => {
  it('is stored sealed: no address, subject or body in the clear, and it opens back to them', async () => {
    selectResults.push([]); // no existing dedupe row
    const id = await repo.queueOutboundEmail({
      kind: 'invite', to: 'ada@example.com', subject: 'Acme invited you', text: 'secret body', html: '<p>secret body</p>', dedupeKey: 'k1',
    });
    expect(inserted).toHaveLength(1);
    const row = inserted[0];
    expect(row.id).toBe(id);
    expect(row.dedupeKey).toBe('k1');
    expect(row.kind).toBe('invite');
    const flat = JSON.stringify(row);
    for (const clear of ['ada@example.com', 'Acme invited you', 'secret body']) expect(flat).not.toContain(clear);

    selectResults.push([{ ...row, status: 'PENDING', attempts: 0, nextAttemptAt: new Date(0), sentAt: null, lastError: null, createdAt: new Date() }]);
    const [opened] = await repo.outboundEmails('invite');
    expect(opened).toMatchObject({ toEmail: 'ada@example.com', subject: 'Acme invited you', textBody: 'secret body', htmlBody: '<p>secret body</p>' });
  });

  it('returns the existing row for a repeated dedupe key without inserting', async () => {
    selectResults.push([{ id: 'existing-id' }]);
    expect(await repo.queueOutboundEmail({ kind: 'invite', to: 'a@b.co', subject: 's', text: 't', html: 'h', dedupeKey: 'k1' })).toBe('existing-id');
    expect(inserted).toHaveLength(0);
  });

  it('settles a race on the dedupe key to the winning row', async () => {
    selectResults.push([]);                 // not there at first look
    selectResults.push([{ id: 'winner' }]); // there after the insert that lost the race
    insertReturns = [];
    expect(await repo.queueOutboundEmail({ kind: 'invite', to: 'a@b.co', subject: 's', text: 't', html: 'h', dedupeKey: 'k1' })).toBe('winner');
  });

  it('updates a row by patch', async () => {
    await repo.updateOutboundEmail('id1', { status: 'FAILED', attempts: 1, lastError: 'x' });
    expect(updates[0]).toMatchObject({ status: 'FAILED', attempts: 1, lastError: 'x' });
  });
});
