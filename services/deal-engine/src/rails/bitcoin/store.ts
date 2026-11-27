import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../../db/client';
import { DEPOSIT_WATCH_DAYS } from '../../deal.repository';
import type { BitcoinCreditRow, BitcoinCreditState, BitcoinCreditStore, WatchedBitcoinAddress } from './deposits';
import type { DepositAddressRow, DepositAddressStore } from './open-deposit';
import type { SweepRecord, SweepState, SweepStore, SweepUtxo } from './sweep';

/**
 * The Bitcoin rail's tables (migration 0044) behind the stores its passes take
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
  };
}

function toColumns(p: Partial<BitcoinCreditRow>) {
  const { depositRef: _r, network: _n, ...rest } = p;
  return rest;
}

export function bitcoinCreditStore(network: string): BitcoinCreditStore {
  const c = schema.bitcoinDepositCredits;
  const a = schema.bitcoinDepositAddresses;
  const i = schema.depositIntents;
  const cursorName = `bitcoin:${network}`;
  return {
    async watched(): Promise<WatchedBitcoinAddress[]> {
      const rows = await db.select({
        depositId: a.depositId, address: a.address,
        intentId: i.id, recipient: i.recipient, status: i.status,
        expired: sql<boolean>`${i.createdAt} <= now() - ${days(DEPOSIT_WATCH_DAYS)}`,
      }).from(a)
        .leftJoin(i, and(eq(i.id, a.depositId), eq(i.network, network)))
        .where(and(eq(a.network, network), sql`${a.createdAt} > now() - ${days(DEPOSIT_WATCH_DAYS + BITCOIN_LAPSED_WATCH_DAYS)}`));
      return rows.map((r) => ({
        depositId: r.depositId, address: r.address,
        intent: r.intentId && r.recipient
          ? { id: r.intentId, recipient: r.recipient, expired: r.status === 'EXPIRED' || r.expired === true }
          : null,
      }));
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
        lastSeenTip: r.lastSeenTip, recipient: r.recipient, mintTx: r.mintTx,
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

function toSweep(r: SweepDbRow): SweepRecord {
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
    async candidates(limit: number): Promise<SweepUtxo[]> {
      const rows = await db.select({
        depositRef: c.depositRef, address: c.address, index: a.derivationIndex, txid: c.txid, vout: c.vout, sats: c.sats,
      }).from(c).innerJoin(a, and(eq(a.depositId, c.depositId), eq(a.address, c.address)))
        .where(and(eq(c.network, network), eq(c.state, 'CREDITED'), isNull(c.sweepId)))
        .orderBy(asc(c.blockHeight), asc(c.depositRef)).limit(limit);
      return rows;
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
        if (e instanceof SweepNotPlanned || /bitcoin_sweeps_one_open/.test(String((e as any)?.constraint_name ?? (e as Error)?.message))) return false;
        throw e;
      }
    },
    async advance(id: string, from: SweepState, to: SweepState) {
      const done = await db.update(s).set({ state: to, updatedAt: new Date() })
        .where(and(eq(s.id, id), eq(s.state, from))).returning({ id: s.id });
      return done.length > 0;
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
