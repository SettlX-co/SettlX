import { DrizzleQueryError } from 'drizzle-orm/errors';
import { isOneOpenSweepViolation } from './store';

/** What postgres-js throws for a unique violation: code 23505 and the constraint's name. */
function pgUniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505', constraint_name: constraint, severity: 'ERROR',
  });
}

describe('isOneOpenSweepViolation', () => {
  it('recognises the one-open-sweep index refusing a second open sweep, wrapped as drizzle-orm 0.45 wraps it', () => {
    const e = new DrizzleQueryError('insert into "bitcoin_sweeps" (...) values ($1, ...)', [], pgUniqueViolation('bitcoin_sweeps_one_open'));
    // The wrapper's message is the SQL: no constraint name in it.
    expect(e.message).not.toMatch(/bitcoin_sweeps_one_open/);
    expect(isOneOpenSweepViolation(e)).toBe(true);
  });

  it('recognises the bare driver error, and a pg-style `constraint` field', () => {
    expect(isOneOpenSweepViolation(pgUniqueViolation('bitcoin_sweeps_one_open'))).toBe(true);
    expect(isOneOpenSweepViolation(Object.assign(new Error('x'), { code: '23505', constraint: 'bitcoin_sweeps_one_open' }))).toBe(true);
  });

  it('does not take any other failure for it', () => {
    expect(isOneOpenSweepViolation(new DrizzleQueryError('insert ...', [], pgUniqueViolation('bitcoin_sweeps_txid_unique')))).toBe(false);
    expect(isOneOpenSweepViolation(new DrizzleQueryError('insert ...', [], Object.assign(new Error('timeout'), { code: '57014' })))).toBe(false);
    expect(isOneOpenSweepViolation(new Error('connection refused'))).toBe(false);
    expect(isOneOpenSweepViolation(null)).toBe(false);
  });
});
