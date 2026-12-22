import { and, asc, desc, eq, gt, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { db, schema } from '../../db/client';
import { DEPOSIT_WATCH_DAYS } from '../../deal.repository';
import type { BitcoinCreditRow, BitcoinCreditState, BitcoinCreditStore, WatchedBitcoinAddress } from './deposits';
import type { DepositAddressRow, DepositAddressStore } from './open-deposit';
import type { SweepBlock, SweepRecord, SweepState, SweepStore, SweepUtxo } from './sweep';
import type { BitcoinPaymentRecord, BitcoinPaymentState, BitcoinPaymentStore, PaymentPatch } from './payments';

/**
 * The Bitcoin rail's tables (migration 0045) behind the stores its passes take
 * (deposits.ts, open-deposit.ts, sweep.ts). Thin on purpose: every decision is
 * in the passes, tested against in-memory stores with the same semantics; what
 * is here is the SQL of those semantics (compare-and-set on state, unique keys,
 * one transaction where two writes must go together).
 */

/**
 * How long past the window in which deposits are credited (DEPOSIT_WATCH_DAYS,
 * as on the other rails) a deposit address is still read, so a late payment
 * is flagged EXPIRED_INTENT rather than never seen. Past it, the payment stays
 * on an address whose key re-derives from the seed and the stored attempt.
 */
export const BITCOIN_LAPSED_WATCH_DAYS = 335;

const days = (n: number) => sql.raw(`interval '${n} days'`);

/** The deposit address reserved last on a network: what the seed of now must derive (boot.ts). Null when none is. */
export async function newestDepositAddress(network: string): Promise<DepositAddressRow | null> {
  const t = schema.bitcoinDepositAddresses;
  const [r] = await db.select().from(t).where(eq(t.network, network)).orderBy(desc(t.createdAt), desc(t.depositId)).limit(1);
  return r ? { depositId: r.depositId, network: r.network, address: r.address, index: r.derivationIndex, attempt: r.attempt } : null;
}

/** The reservation of deposit addresses: the three unique keys of bitcoin_deposit_addresses decide. */
export function bitcoinAddressStore(): DepositAddressStore {
  const t = schema.bitcoinDepositAddresses;
  return {
    async reserve(r: DepositAddressRow) {
      const inserted = await db.insert(t).values({
        depositId: r.depositId, network: r.network, address: r.address, derivationIndex: r.index, attempt: r.attempt,
      }).onConflictDoNothing().returning({ depositId: t.depositId });
      if (inserted.length) return 'reserved';
      const [mine] = await db.select().from(t).where(eq(t.depositId, r.depositId)).limit(1);
      if (mine) return { depositId: mine.depositId, network: mine.network, address: mine.address, index: mine.derivationIndex, attempt: mine.attempt };
      return 'taken';
    },
  };
}

type CreditDbRow = typeof schema.bitcoinDepositCredits.$inferSelect;

function toRow(r: CreditDbRow): BitcoinCreditRow {
  return {
    depositRef: r.depositRef, network: r.network, depositId: r.depositId, intentId: r.intentId, address: r.address,
    txid: r.txid, vout: r.vout, sats: r.sats, state: r.state as BitcoinCreditState,
    blockHash: r.blockHash, blockHeight: r.blockHeight, lastSeenTip: r.lastSeenTip, recipient: r.recipient, mintTx: r.mintTx,
    firstSeenAt: r.createdAt,
  };
}

/** A patch as columns: the reference, the network and when it was first seen never change. */
function toColumns(p: Partial<BitcoinCreditRow>) {
  const { depositRef: _r, network: _n, firstSeenAt: _f, ...rest } = p;
  return rest;
}

export function bitcoinCreditStore(network: string): BitcoinCreditStore {
  const c = schema.bitcoinDepositCredits;
  const a = schema.bitcoinDepositAddresses;
  const i = schema.depositIntents;
  const cursorName = `bitcoin:${network}`;
  return {
    async watched(): Promise<WatchedBitcoinAddress[]> {
      // Every address within the horizon (a database read); the pass chooses which few to read on chain.
      const rows = await db.select({
        depositId: a.depositId, address: a.address, openedAt: a.createdAt, lastReadAt: a.lastReadAt, lastAttemptAt: a.lastAttemptAt,
        intentId: i.id, recipient: i.recipient, status: i.status, intentOpenedAt: i.createdAt,
      }).from(a)
        .leftJoin(i, and(eq(i.id, a.depositId), eq(i.network, network)))
        .where(and(eq(a.network, network), sql`${a.createdAt} > now() - ${days(DEPOSIT_WATCH_DAYS + BITCOIN_LAPSED_WATCH_DAYS)}`));
      return rows.map((r) => ({
        depositId: r.depositId, address: r.address, openedAt: r.openedAt, lastReadAt: r.lastReadAt, lastAttemptAt: r.lastAttemptAt,
        intent: r.intentId && r.recipient && r.intentOpenedAt
          ? { id: r.intentId, recipient: r.recipient, openedAt: r.intentOpenedAt, closed: r.status === 'EXPIRED' }
          : null,
      }));
    },
    async markRead(read: string[], attempted: string[], at: Date) {
      if (attempted.length) {
        await db.update(a).set({ lastAttemptAt: at }).where(and(eq(a.network, network), inArray(a.address, attempted)));
      }
      if (read.length) await db.update(a).set({ lastReadAt: at }).where(and(eq(a.network, network), inArray(a.address, read)));
    },
    async rows(recheckFrom: number) {
      const rows = await db.select().from(c).where(and(eq(c.network, network), sql`(
        ${c.state} IN ('PENDING', 'HELD', 'MINTING', 'REORGED_AFTER_CREDIT')
        OR ${c.blockHeight} IS NULL OR ${c.blockHeight} >= ${recheckFrom})`));
      return rows.map(toRow);
    },
    async insert(r: BitcoinCreditRow) {
      const done = await db.insert(c).values({
        depositRef: r.depositRef, network: r.network, depositId: r.depositId, intentId: r.intentId, address: r.address,
        txid: r.txid, vout: r.vout, sats: r.sats, state: r.state, blockHash: r.blockHash, blockHeight: r.blockHeight,
        lastSeenTip: r.lastSeenTip, recipient: r.recipient, mintTx: r.mintTx, createdAt: r.firstSeenAt,
      })
        .onConflictDoNothing().returning({ id: c.id });
      return done.length > 0;
    },
    async update(depositRef: string, from: BitcoinCreditState, patch: Partial<BitcoinCreditRow>) {
      const done = await db.update(c).set({ ...toColumns(patch), updatedAt: new Date() })
        .where(and(eq(c.depositRef, depositRef), eq(c.state, from))).returning({ id: c.id });
      return done.length > 0;
    },
    async remove(depositRef: string, from: BitcoinCreditState) {
      if (['MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT'].includes(from)) throw new Error('a minted payment is never deleted');
      const done = await db.delete(c).where(and(eq(c.depositRef, depositRef), eq(c.state, from))).returning({ id: c.id });
      return done.length > 0;
    },
    async custodySats() {
      const [r] = await db.select({ s: sql<string>`coalesce(sum(${c.sats}), 0)::text` }).from(c)
        .leftJoin(schema.bitcoinSweeps, eq(schema.bitcoinSweeps.id, c.sweepId))
        .where(and(
          eq(c.network, network),
          inArray(c.state, ['MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT']),
          sql`(${schema.bitcoinSweeps.state} IS NULL OR ${schema.bitcoinSweeps.state} <> 'CONFIRMED')`,
        ));
      return BigInt(r?.s ?? '0');
    },
    async cursor() {
      const [r] = await db.select().from(schema.railCursors).where(eq(schema.railCursors.name, cursorName)).limit(1);
      return r ? { block: r.block, hash: r.hash } : null;
    },
    async saveCursor(cp) {
      await db.insert(schema.railCursors).values({ name: cursorName, ...cp })
        .onConflictDoUpdate({ target: schema.railCursors.name, set: { ...cp, updatedAt: new Date() } });
    },
  };
}

type SweepDbRow = typeof schema.bitcoinSweeps.$inferSelect;

export function toSweep(r: SweepDbRow): SweepRecord {
  const inputs = (r.inputs as { depositRef: string; txid: string; vout: number; sats: string }[])
    .map((x) => ({ depositRef: x.depositRef, txid: x.txid, vout: x.vout, sats: BigInt(x.sats) }));
  return {
    id: r.id, network: r.network, txid: r.txid, rawTx: r.rawTx, inputs,
    amountSats: r.amountSats, feeSats: r.feeSats, state: r.state as SweepState,
  };
}

export function bitcoinSweepStore(network: string): SweepStore {
  const s = schema.bitcoinSweeps;
  const c = schema.bitcoinDepositCredits;
  const a = schema.bitcoinDepositAddresses;
  return {
    async open() {
      const [r] = await db.select().from(s).where(and(eq(s.network, network), inArray(s.state, ['PLANNED', 'BROADCAST']))).limit(1);
      return r ? toSweep(r) : null;
    },
    async candidates(limit: number, minSats: bigint, except: readonly string[] = []): Promise<SweepUtxo[]> {
      // Worth sweeping at the current rate, largest first: outputs not worth it can never fill the batch.
      return db.select({
        depositRef: c.depositRef, address: c.address, index: a.derivationIndex, txid: c.txid, vout: c.vout, sats: c.sats, since: c.createdAt,
      }).from(c).innerJoin(a, and(eq(a.depositId, c.depositId), eq(a.address, c.address)))
        .where(and(eq(c.network, network), eq(c.state, 'CREDITED'), isNull(c.sweepId), gt(c.sats, minSats),
          ...(except.length ? [notInArray(c.depositRef, [...except])] : [])))
        .orderBy(desc(c.sats), asc(c.depositRef)).limit(limit);
    },
    async stale(before: Date, minSats: bigint, limit: number): Promise<SweepUtxo[]> {
      return db.select({
        depositRef: c.depositRef, address: c.address, index: a.derivationIndex, txid: c.txid, vout: c.vout, sats: c.sats, since: c.createdAt,
      }).from(c).innerJoin(a, and(eq(a.depositId, c.depositId), eq(a.address, c.address)))
        .where(and(eq(c.network, network), eq(c.state, 'CREDITED'), isNull(c.sweepId), lt(c.createdAt, before), gt(c.sats, minSats)))
        .orderBy(desc(c.sats), asc(c.depositRef)).limit(limit);
    },
    async staleDust(before: Date, minSats: bigint) {
      const [r] = await db.select({ n: sql<number>`count(*)::int`, s: sql<string>`coalesce(sum(${c.sats}), 0)::text` }).from(c)
        .where(and(eq(c.network, network), eq(c.state, 'CREDITED'), isNull(c.sweepId), lt(c.createdAt, before), sql`${c.sats} <= ${minSats}`));
      return { count: Number(r?.n ?? 0), sats: BigInt(r?.s ?? '0') };
    },
    async plan(r: SweepRecord) {
      try {
        return await db.transaction(async (q) => {
          await q.insert(s).values({
            id: r.id, network: r.network, txid: r.txid, rawTx: r.rawTx,
            inputs: r.inputs.map((x) => ({ ...x, sats: x.sats.toString() })),
            amountSats: r.amountSats, feeSats: r.feeSats, state: 'PLANNED',
          });
          const refs = r.inputs.map((x) => x.depositRef);
          const claimed = await q.update(c).set({ sweepId: r.id, updatedAt: new Date() })
            .where(and(inArray(c.depositRef, refs), isNull(c.sweepId), eq(c.state, 'CREDITED'))).returning({ id: c.id });
          // A deposit another sweep took (or that left CREDITED) in the meantime: nothing of this one is kept.
          if (claimed.length !== refs.length) throw new SweepNotPlanned();
          return true;
        });
      } catch (e) {
        // The one-open-sweep index refusing a second open sweep is the other way this is not planned.
        if (e instanceof SweepNotPlanned || isOneOpenSweepViolation(e)) return false;
        throw e;
      }
    },
    async advance(id: string, from: SweepState, to: SweepState, at?: SweepBlock) {
      const done = await db.update(s).set({ state: to, ...(at ? { blockHash: at.hash, blockHeight: at.height } : {}), updatedAt: new Date() })
        .where(and(eq(s.id, id), eq(s.state, from))).returning({ id: s.id });
      return done.length > 0;
    },
    async recheck(from: number) {
      const rows = await db.select().from(s).where(and(eq(s.network, network), eq(s.state, 'CONFIRMED'),
        sql`(${s.blockHeight} IS NULL OR ${s.blockHeight} >= ${from})`));
      return rows.map((r) => ({ ...toSweep(r), block: r.blockHash !== null && r.blockHeight !== null ? { hash: r.blockHash, height: r.blockHeight } : null }));
    },
    async place(id: string, at: SweepBlock | null) {
      await db.update(s).set({ blockHash: at?.hash ?? null, blockHeight: at?.height ?? null, updatedAt: new Date() })
        .where(and(eq(s.id, id), eq(s.state, 'CONFIRMED')));
    },
    async abandon(id: string, from: SweepState) {
      return db.transaction(async (q) => {
        const done = await q.update(s).set({ state: 'ABANDONED', updatedAt: new Date() })
          .where(and(eq(s.id, id), eq(s.state, from), inArray(s.state, ['PLANNED', 'BROADCAST']))).returning({ id: s.id });
        if (!done.length) return false;
        await q.update(c).set({ sweepId: null, updatedAt: new Date() }).where(eq(c.sweepId, id));
        return true;
      });
    },
    async swept(r: SweepRecord) {
      const refs = r.inputs.map((x) => x.depositRef);
      if (!refs.length) return;
      await db.update(schema.railDepositCredits).set({ sweepTx: r.txid })
        .where(and(inArray(schema.railDepositCredits.depositRef, refs), isNull(schema.railDepositCredits.sweepTx)));
    },
  };
}

class SweepNotPlanned extends Error {}

type PaymentDbRow = typeof schema.bitcoinPayments.$inferSelect;

export function toPayment(r: PaymentDbRow): BitcoinPaymentRecord {
  const inputs = (r.inputs as { txid: string; vout: number; sats: string }[]).map((x) => ({ txid: x.txid, vout: x.vout, sats: BigInt(x.sats) }));
  const replaced = (r.replaced as { txid: string; rawTx: string; feeSats: string }[]).map((x) => ({ txid: x.txid, rawTx: x.rawTx, feeSats: BigInt(x.feeSats) }));
  return {
    id: r.id, network: r.network, redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, destination: r.destination,
    netSats: r.netSats, ceilingSats: r.ceilingSats, platformSats: r.platformSats, inputs, changeSats: r.changeSats, feeSats: r.feeSats, feeRateMilli: r.feeRateMilli,
    txid: r.txid, rawTx: r.rawTx, replaced, state: r.state as BitcoinPaymentState, version: r.version,
    broadcastAt: r.broadcastAt, confirmedTxid: r.confirmedTxid, blockHash: r.blockHash, blockHeight: r.blockHeight, createdAt: r.createdAt,
  };
}

/** A patch as columns: the jsonb lists with their satoshis as decimal strings. */
function paymentColumns(p: PaymentPatch) {
  const { inputs, replaced, ...rest } = p;
  return {
    ...rest,
    ...(inputs ? { inputs: inputs.map((x) => ({ txid: x.txid, vout: x.vout, sats: x.sats.toString() })) } : {}),
    ...(replaced ? { replaced: replaced.map((x) => ({ txid: x.txid, rawTx: x.rawTx, feeSats: x.feeSats.toString() })) } : {}),
  };
}

class PaymentNotPlanned extends Error {}
const CLAIM_PKEY = 'bitcoin_payment_claims_pkey';

/**
 * The payment records of payments.ts: unique on the redemption reference,
 * their treasury outputs claimed in bitcoin_payment_claims (primary key: the
 * outpoint) in the same transaction as the record, and every change a
 * compare-and-set on (state, version).
 */
export function bitcoinPaymentStore(network: string): BitcoinPaymentStore {
  const p = schema.bitcoinPayments;
  const k = schema.bitcoinPaymentClaims;
  const a = schema.bitcoinDepositAddresses;
  const claimRows = (id: string, inputs: { txid: string; vout: number }[]) =>
    inputs.map((x) => ({ network, txid: x.txid.toLowerCase(), vout: x.vout, paymentId: id }));
  return {
    async byRef(ref: string) {
      const [r] = await db.select().from(p).where(eq(p.redemptionRef, ref)).limit(1);
      return r ? toPayment(r) : null;
    },
    async claimed() {
      const rows = await db.select({ txid: k.txid, vout: k.vout }).from(k).where(eq(k.network, network));
      return new Set(rows.map((r) => `${r.txid.toLowerCase()}:${r.vout}`));
    },
    async plan(r: BitcoinPaymentRecord) {
      try {
        return await db.transaction(async (q) => {
          const inserted = await q.insert(p).values({
            id: r.id, network, redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, destination: r.destination,
            netSats: r.netSats, ceilingSats: r.ceilingSats, platformSats: r.platformSats, changeSats: r.changeSats, feeSats: r.feeSats, feeRateMilli: r.feeRateMilli,
            inputs: r.inputs.map((x) => ({ txid: x.txid, vout: x.vout, sats: x.sats.toString() })), replaced: [],
            state: 'PLANNED', version: 0, createdAt: r.createdAt,
          }).onConflictDoNothing({ target: p.redemptionRef }).returning({ id: p.id });
          if (!inserted.length) return 'exists' as const;
          await q.insert(k).values(claimRows(r.id, r.inputs));
          return 'planned' as const;
        });
      } catch (e) {
        if (isUniqueViolation(e, CLAIM_PKEY)) return 'claimed';
        throw e;
      }
    },
    async replan(id, from, patch) {
      try {
        return await db.transaction(async (q) => {
          const done = await q.update(p).set({ ...paymentColumns(patch), version: sql`${p.version} + 1`, updatedAt: new Date() })
            .where(and(eq(p.id, id), eq(p.state, from.state), eq(p.version, from.version), inArray(p.state, ['PLANNED', 'ABANDONED', 'ABANDONED_CONFLICTED'])))
            .returning({ id: p.id });
          if (!done.length) throw new PaymentNotPlanned();
          await q.delete(k).where(eq(k.paymentId, id));
          if (patch.inputs) await q.insert(k).values(claimRows(id, patch.inputs));
          return true;
        });
      } catch (e) {
        if (e instanceof PaymentNotPlanned || isUniqueViolation(e, CLAIM_PKEY)) return false;
        throw e;
      }
    },
    async update(id, from, patch) {
      const done = await db.update(p).set({ ...paymentColumns(patch), version: sql`${p.version} + 1`, updatedAt: new Date() })
        .where(and(eq(p.id, id), eq(p.state, from.state), eq(p.version, from.version))).returning({ id: p.id });
      return done.length > 0;
    },
    async abandon(id, version) {
      return db.transaction(async (q) => {
        const done = await q.update(p).set({ state: 'ABANDONED', version: sql`${p.version} + 1`, updatedAt: new Date() })
          .where(and(eq(p.id, id), eq(p.state, 'PLANNED'), eq(p.version, version))).returning({ id: p.id });
        if (!done.length) return false;
        await q.delete(k).where(eq(k.paymentId, id));
        return true;
      });
    },
    async abandonConflicted(id, from) {
      return db.transaction(async (q) => {
        const done = await q.update(p).set({ state: 'ABANDONED_CONFLICTED', version: sql`${p.version} + 1`, updatedAt: new Date() })
          .where(and(eq(p.id, id), eq(p.state, from.state), eq(p.version, from.version),
            inArray(p.state, ['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY']))).returning({ id: p.id });
        if (!done.length) return false;
        await q.delete(k).where(eq(k.paymentId, id));
        return true;
      });
    },
    async active(recheckFrom: number) {
      const rows = await db.select().from(p).where(and(eq(p.network, network), sql`(
        ${p.state} IN ('SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY')
        OR (${p.state} = 'CONFIRMED' AND ${p.blockHeight} >= ${recheckFrom}))`));
      return rows.map(toPayment);
    },
    async unsweptSats(minSats: bigint) {
      const c = schema.bitcoinDepositCredits;
      const s = schema.bitcoinSweeps;
      const [r] = await db.select({ s: sql<string>`coalesce(sum(${c.sats}), 0)::text` }).from(c).leftJoin(s, eq(s.id, c.sweepId))
        // A sweep that was sent already shows at the treasury, in the mempool; one off the chain (REORGED) is no money coming.
        .where(and(eq(c.network, network), inArray(c.state, ['MINTING', 'CREDITED']), gt(c.sats, minSats),
          sql`(${c.sweepId} IS NULL OR ${s.state} = 'PLANNED')`));
      return BigInt(r?.s ?? '0');
    },
    async isDepositAddress(address: string) {
      const [r] = await db.select({ id: a.depositId }).from(a).where(and(eq(a.network, network), eq(a.address, address))).limit(1);
      return !!r;
    },
  };
}

/** Whether `e` (drizzle's wrapped error, or the driver's own) is a unique violation of the constraint `name`. */
export function isUniqueViolation(e: unknown, name: string): boolean {
  const named = (x: any): boolean => !!x && typeof x === 'object'
    && ((x.code === '23505' && (x.constraint_name === name || x.constraint === name))
      || (typeof x.message === 'string' && x.message.includes(`"${name}"`)));
  return named(e) || named((e as any)?.cause);
}

/**
 * Whether `e` is the one-open-sweep index refusing a second open sweep. drizzle-orm 0.45 wraps the driver's error
 * in a DrizzleQueryError whose message is the failed SQL; the driver's own error (code 23505, the constraint's
 * name: `constraint_name` from postgres-js, `constraint` from pg) is its `cause`. The bare driver error, and a
 * message naming the index, are recognised too.
 */
export function isOneOpenSweepViolation(e: unknown): boolean {
  const named = (x: any): boolean => !!x && typeof x === 'object'
    && ((x.code === '23505' && (x.constraint_name === ONE_OPEN || x.constraint === ONE_OPEN))
      || (typeof x.message === 'string' && x.message.includes(`"${ONE_OPEN}"`)));
  return named(e) || named((e as any)?.cause);
}
const ONE_OPEN = 'bitcoin_sweeps_one_open';
