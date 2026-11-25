import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';

/**
 * Company balances on SecureX: a ledger, one row per movement.
 *
 * (kind, ref) is unique, so every movement is recorded once however often the
 * code that records it runs. A debit takes a per-company lock and checks the
 * balance first, so two at once cannot both spend the same money.
 */

export type EntryKind =
  | 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_TOPUP' | 'DEAL_TOPUP_REVERSED' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP'
  /** A supplier's share of a released back-to-back sale tranche (b2b/). */
  | 'B2B_SUPPLIER'
  /** A deal loan's repayment taken from the borrower's account (loans/). */
  | 'LOAN_REPAY';

export interface Entry {
  userId: string;
  kind: EntryKind;
  /** Money, positive; debits are stored negative by `debit`. */
  amount: string;
  ref: string;
  dealId?: string | null;
  network?: string | null;
  tx?: string | null;
}

export class AccountShortError extends Error {
  constructor(readonly balance: string, readonly needed: string) {
    super(`your SecureX account holds ${balance}; this needs ${needed}`);
  }
}

/** A transaction of the ledger, handed to a guard. */
export type LedgerTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/**
 * Run inside the movement's own transaction, before it is written: throws to
 * stop it. What it locks is held until the movement commits (a top-up's row,
 * so a caller that lost its hold cannot move money: securex/runtime.ts).
 */
export type LedgerGuard = (tx: LedgerTx) => Promise<void>;

/** A credit written with `q` (the database or a transaction): false when (kind, ref) is already recorded. A back-to-back split writes several in one. */
export async function creditWithin(q: typeof db | LedgerTx, e: Entry): Promise<boolean> {
  const rows = await q.insert(schema.accountEntries).values({
    userId: e.userId, kind: e.kind, amount: e.amount, ref: e.ref, dealId: e.dealId ?? null, network: e.network ?? null, tx: e.tx ?? null,
  }).onConflictDoNothing({ target: [schema.accountEntries.kind, schema.accountEntries.ref] }).returning({ id: schema.accountEntries.id });
  return rows.length > 0;
}

/** Whether (kind, ref) is recorded, read in the caller's transaction. */
export async function hasEntryInTx(q: typeof db | LedgerTx, kind: EntryKind, ref: string): Promise<boolean> {
  const [row] = await q.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref))).limit(1);
  return !!row;
}

/** Record a credit. False when it was already recorded. */
export async function credit(e: Entry, guard?: LedgerGuard): Promise<boolean> {
  if (!guard) return creditWithin(db, e);
  return db.transaction(async (tx) => {
    await guard(tx);
    return creditWithin(tx, e);
  });
}

/**
 * Whether `balance` covers `amount`, both money as plain decimal text (a
 * numeric sum from the database, an amount from formatUnits): compared as
 * integers at their common scale, never as floats, which lose the last base
 * unit on a ten-figure balance. Throws on anything else.
 */
export function balanceCovers(balance: string, amount: string): boolean {
  const parse = (v: string) => {
    const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(v.trim());
    if (!m) throw new Error(`not an amount: ${v}`);
    return { neg: !!m[1], int: m[2], frac: m[3] ?? '' };
  };
  const a = parse(balance);
  const b = parse(amount);
  const scale = Math.max(a.frac.length, b.frac.length);
  const units = (p: { neg: boolean; int: string; frac: string }) => (p.neg ? -1n : 1n) * BigInt(p.int + p.frac.padEnd(scale, '0'));
  return units(a) >= units(b);
}

/**
 * A debit written in `tx`, under the company's lock, if the balance covers it
 * (AccountShortError otherwise). False when it was already recorded.
 */
export async function debitWithin(tx: LedgerTx, e: Entry): Promise<boolean> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'account:' + e.userId}))`);
  const [done] = await tx.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, e.kind), eq(schema.accountEntries.ref, e.ref))).limit(1);
  if (done) return false;
  const [{ total }] = await tx.select({ total: sql<string>`coalesce(sum(${schema.accountEntries.amount}), 0)` })
    .from(schema.accountEntries).where(eq(schema.accountEntries.userId, e.userId));
  if (!balanceCovers(String(total), e.amount)) throw new AccountShortError(String(total), e.amount);
  await tx.insert(schema.accountEntries).values({
    userId: e.userId, kind: e.kind, amount: `-${e.amount}`, ref: e.ref, dealId: e.dealId ?? null, network: e.network ?? null, tx: e.tx ?? null,
  });
  return true;
}

/** Record a debit if the balance covers it. False when it was already recorded. */
export async function debit(e: Entry, guard?: LedgerGuard): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (guard) await guard(tx);
    return debitWithin(tx, e);
  });
}

/** The amount recorded under (kind, ref) as stored -- a debit negative -- or null when there is none. */
export async function entryAmount(kind: EntryKind, ref: string): Promise<string | null> {
  const [row] = await db.select({ amount: schema.accountEntries.amount }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref))).limit(1);
  return row ? String(row.amount) : null;
}

/**
 * The hot-wallet transfer written on an entry before it was broadcast (a
 * DEAL_FUND debit's, accounts/deal-fund.ts): its hash and nonce, or null when
 * none was. An entry carrying a hash without a nonce cannot be resolved: thrown on.
 */
export async function entryTransfer(kind: EntryKind, ref: string): Promise<{ tx: string; nonce: number } | null> {
  const [row] = await db.select({ tx: schema.accountEntries.tx, nonce: schema.accountEntries.txNonce }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref))).limit(1);
  if (!row?.tx) return null;
  if (row.nonce == null) throw new Error(`the ${kind} entry ${ref} names a transaction with no nonce: it cannot be resolved`);
  return { tx: row.tx, nonce: row.nonce };
}

/**
 * Write a hot-wallet transfer on an entry, before it is broadcast, in place
 * of `previous` (null: none written yet). Throws, so it is never broadcast,
 * when the entry does not carry `previous`: another attempt wrote on it.
 */
export async function recordEntryTransfer(
  kind: EntryKind, ref: string, s: { tx: string; nonce: number }, previous: string | null,
): Promise<void> {
  const rows = await db.update(schema.accountEntries).set({ tx: s.tx, txNonce: s.nonce })
    .where(and(
      eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref),
      previous === null ? isNull(schema.accountEntries.tx) : eq(schema.accountEntries.tx, previous),
    ))
    .returning({ id: schema.accountEntries.id });
  if (!rows.length) throw new Error('this transfer was written down by another attempt: not sent');
}

export async function hasEntry(kind: EntryKind, ref: string): Promise<{ at: Date } | null> {
  const [row] = await db.select({ at: schema.accountEntries.createdAt }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref))).limit(1);
  return row ? { at: row.at } : null;
}

export async function balanceOf(userId: string): Promise<string> {
  const [{ total }] = await db.select({ total: sql<string>`coalesce(sum(${schema.accountEntries.amount}), 0)` })
    .from(schema.accountEntries).where(eq(schema.accountEntries.userId, userId));
  return String(total);
}

export async function entriesOf(userId: string, limit = 50) {
  return db.select().from(schema.accountEntries).where(eq(schema.accountEntries.userId, userId))
    .orderBy(desc(schema.accountEntries.createdAt)).limit(limit);
}

export async function dealEntries(dealId: string) {
  return db.select().from(schema.accountEntries).where(eq(schema.accountEntries.dealId, dealId));
}

/** Sum of every company's balance: must equal the hot wallet's balance. */
export async function totalBalances(): Promise<string> {
  const [{ total }] = await db.select({ total: sql<string>`coalesce(sum(${schema.accountEntries.amount}), 0)` }).from(schema.accountEntries);
  return String(total);
}

/** An erased deal's movements keep their amounts (balances must add up) but lose the deal. */
export async function forgetDeal(dealId: string): Promise<void> {
  await db.update(schema.accountEntries).set({ dealId: null }).where(eq(schema.accountEntries.dealId, dealId));
}
