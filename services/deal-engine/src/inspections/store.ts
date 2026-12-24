import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { InspectionFileKind, InspectionOfferStatus, InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';
import { db, schema } from '../db/client';
import { keys, sealRow, openRow, openRows } from '../crypto';
import { holdDealAgainstErase, pgErrorCode } from '../deal.repository';
import type { InspectionFileRow, InspectionOffer, InspectionOrder, InspectionResult, InspectionStore, ProviderName } from './types';

/**
 * InspectionStore on Postgres. The live-order and charge-slot unique indexes
 * (drizzle/0037_inspection_orders.sql) make insertOrder refuse a second live
 * order, and every status move is a compare-and-set in its WHERE, which the
 * order machine relies on. Offers, results, files and the refund reference are
 * sealed under the deal's key (crypto/schema-map.ts) on the way in and opened
 * on the way out.
 */

type OrderRow = typeof schema.inspectionOrders.$inferSelect;

function toOrder(r: OrderRow): InspectionOrder {
  return {
    id: r.id, dealId: r.dealId, milestoneSeq: r.milestoneSeq, provider: r.provider as ProviderName,
    externalRef: r.externalRef, status: r.status as InspectionOrderStatus, acceptedOfferId: r.acceptedOfferId,
    feeAmount: r.feeAmount, chargeSlot: r.chargeSlot, chargeTx: r.chargeTx,
    chargeAttemptAt: r.chargeAttemptAt, chargePendingTx: r.chargePendingTx, scheduledFor: r.scheduledFor,
    verdict: r.verdict as InspectionVerdict | null, conditionalAcceptedAt: r.conditionalAcceptedAt,
    cancellationFee: r.cancellationFee, refundDue: r.refundDue, refundPaidAt: r.refundPaidAt, refundRef: r.refundRef,
    inviteList: (r.inviteList as string[] | null) ?? [], reinspectionOf: r.reinspectionOf,
    createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

function toOffer(r: typeof schema.inspectionOffers.$inferSelect): InspectionOffer {
  return {
    id: r.id, orderId: r.orderId, dealId: r.dealId, company: r.company, providerRef: r.providerRef, price: r.price,
    currency: r.currency, includes: r.includes, excludes: r.excludes, proposedDate: r.proposedDate,
    accreditation: r.accreditation, rating: r.rating, validUntil: r.validUntil, status: r.status as InspectionOfferStatus,
    createdAt: r.createdAt,
  };
}

function toResult(r: typeof schema.inspectionResults.$inferSelect): InspectionResult {
  return {
    id: r.id, orderId: r.orderId, dealId: r.dealId, criterion: r.criterion, measured: r.measured,
    limit: r.limit, ok: r.ok, comment: r.comment,
  };
}

function toFile(r: typeof schema.inspectionFiles.$inferSelect): InspectionFileRow {
  return {
    id: r.id, orderId: r.orderId, dealId: r.dealId, kind: r.kind as InspectionFileKind, filename: r.filename,
    storageRef: r.storageRef, iv: r.iv, authTag: r.authTag, wrappedKey: r.wrappedKey, sha256: r.sha256, version: r.version,
    uploadedBy: r.uploadedBy, createdAt: r.createdAt,
  };
}

const T = schema.inspectionOrders;
const R = schema.inspectionResults;

/** Order rows opened: the refund payment's reference is sealed under the deal's key (crypto/schema-map.ts). */
async function opened(rows: OrderRow[]): Promise<InspectionOrder[]> {
  return (await openRows(keys(), 'inspection_orders', rows)).map(toOrder);
}

export const inspectionStore: InspectionStore = {
  async order(id) {
    const [r] = await db.select().from(T).where(eq(T.id, id)).limit(1);
    return r ? (await opened([r]))[0] : null;
  },

  async ordersOf(dealId, seq) {
    // Oldest first: the release gate takes the last order that is not cancelled as the deciding one.
    const rows = await db.select().from(T)
      .where(seq === undefined ? eq(T.dealId, dealId) : and(eq(T.dealId, dealId), eq(T.milestoneSeq, seq)))
      .orderBy(asc(T.milestoneSeq), asc(T.chargeSlot));
    return opened(rows);
  },

  async insertOrder(o) {
    try {
      // Held against eraseDeal, which reads the deal's orders again on the same row before it deletes them.
      const r = await db.transaction(async (tx) => {
        await holdDealAgainstErase(tx, o.dealId);
        const [row] = await tx.insert(T).values({
          dealId: o.dealId, milestoneSeq: o.milestoneSeq, provider: o.provider, chargeSlot: o.chargeSlot, reinspectionOf: o.reinspectionOf,
        }).returning();
        return row;
      });
      return (await opened([r]))[0];
    } catch (e) {
      // A live order on the milestone already, or a racing insert took the slot.
      if (pgErrorCode(e) === '23505') return null;
      throw e;
    }
  },

  async updateOrder(id, from, patch) {
    const [r] = await db.update(T).set({ ...patch, updatedAt: new Date() })
      .where(and(eq(T.id, id), inArray(T.status, [...from])))
      .returning();
    return r ? (await opened([r]))[0] : null;
  },

  async offers(orderId) {
    const rows = await db.select().from(schema.inspectionOffers)
      .where(eq(schema.inspectionOffers.orderId, orderId)).orderBy(asc(schema.inspectionOffers.createdAt));
    return (await openRows(keys(), 'inspection_offers', rows)).map(toOffer);
  },

  async insertOffer(o) {
    const sealed = await sealRow(keys(), 'inspection_offers', {
      dealId: o.dealId, company: o.company, includes: o.includes, excludes: o.excludes, accreditation: o.accreditation,
    });
    const [r] = await db.insert(schema.inspectionOffers).values({
      id: sealed.id, orderId: o.orderId, dealId: o.dealId,
      company: sealed.company, includes: sealed.includes, excludes: sealed.excludes, accreditation: sealed.accreditation,
      providerRef: o.providerRef, price: o.price, currency: o.currency, proposedDate: o.proposedDate,
      rating: o.rating, validUntil: o.validUntil,
    }).returning();
    return toOffer((await openRow(keys(), 'inspection_offers', r))!);
  },

  async setOfferStatus(ids, status) {
    if (ids.length === 0) return;
    await db.update(schema.inspectionOffers).set({ status }).where(inArray(schema.inspectionOffers.id, [...ids]));
  },

  async results(orderId) {
    const rows = await db.select().from(R).where(eq(R.orderId, orderId)).orderBy(asc(R.position));
    return (await openRows(keys(), 'inspection_results', rows)).map(toResult);
  },

  async publishResults(orderId, from, rows, patch) {
    return db.transaction(async (tx) => {
      // The status compare-and-set first: when it loses, nothing below is written.
      const [moved] = await tx.update(T).set({ ...patch, updatedAt: new Date() })
        .where(and(eq(T.id, orderId), inArray(T.status, [...from])))
        .returning();
      if (!moved) return null;
      await tx.delete(R).where(eq(R.orderId, orderId));
      for (const [position, row] of rows.entries()) {
        const sealed = await sealRow(keys(), 'inspection_results', {
          dealId: moved.dealId, criterion: row.criterion, measured: row.measured, limit: row.limit, comment: row.comment,
        });
        await tx.insert(R).values({
          id: sealed.id, orderId, dealId: moved.dealId, position,
          criterion: sealed.criterion, measured: sealed.measured, limit: sealed.limit, ok: row.ok, comment: sealed.comment,
        });
      }
      return (await opened([moved]))[0];
    });
  },

  async files(orderId) {
    const rows = await db.select().from(schema.inspectionFiles)
      .where(eq(schema.inspectionFiles.orderId, orderId)).orderBy(asc(schema.inspectionFiles.createdAt));
    return (await openRows(keys(), 'inspection_files', rows)).map(toFile);
  },

  async file(id) {
    const [r] = await db.select().from(schema.inspectionFiles).where(eq(schema.inspectionFiles.id, id)).limit(1);
    return r ? toFile((await openRow(keys(), 'inspection_files', r))!) : null;
  },

  async insertFile(f) {
    // The next version of its kind on the order. The unique (order, kind,
    // version) turns two racing uploads into a retry, never a shared number.
    for (let attempt = 0; ; attempt++) {
      const [{ next }] = await db.select({ next: sql<number>`coalesce(max(${schema.inspectionFiles.version}), 0)::int + 1` })
        .from(schema.inspectionFiles)
        .where(and(eq(schema.inspectionFiles.orderId, f.orderId), eq(schema.inspectionFiles.kind, f.kind)));
      const sealed = await sealRow(keys(), 'inspection_files', { id: f.id, dealId: f.dealId, filename: f.filename });
      try {
        const [r] = await db.insert(schema.inspectionFiles).values({
          id: sealed.id, orderId: f.orderId, dealId: f.dealId, kind: f.kind, filename: sealed.filename,
          storageRef: f.storageRef, iv: f.iv, authTag: f.authTag, wrappedKey: f.wrappedKey, sha256: f.sha256, version: next, uploadedBy: f.uploadedBy,
        }).returning();
        return toFile((await openRow(keys(), 'inspection_files', r))!);
      } catch (e) {
        if (pgErrorCode(e) !== '23505' || attempt >= 2) throw e;
      }
    }
  },

  async setWaived(dealId, seq, at) {
    // The WHERE is the guard: of two racing waivers only one sets it, and only that one is audited.
    const rows = await db.update(schema.milestones).set({ inspectionWaivedAt: at, updatedAt: new Date() })
      .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq), isNull(schema.milestones.inspectionWaivedAt)))
      .returning({ id: schema.milestones.id });
    return rows.length > 0;
  },

  async markConditionalAccepted(id, at) {
    const [r] = await db.update(T).set({ conditionalAcceptedAt: at, updatedAt: new Date() })
      .where(and(eq(T.id, id), eq(T.status, 'REPORTED'), eq(T.verdict, 'CONDITIONAL'), isNull(T.conditionalAcceptedAt)))
      .returning();
    return r ? (await opened([r]))[0] : null;
  },

  async listQueue(statuses) {
    const rows = await db.select().from(T).where(inArray(T.status, [...statuses])).orderBy(asc(T.createdAt));
    return opened(rows);
  },

  async markRefundPaid(id, at, ref) {
    const [cur] = await db.select({ dealId: T.dealId }).from(T).where(eq(T.id, id)).limit(1);
    if (!cur) return null;
    // Sealed against the row's own id and deal, as every other confidential column.
    const sealed = await sealRow(keys(), 'inspection_orders', { id, dealId: cur.dealId, refundRef: ref });
    // The WHERE is the guard: two operators recording the same payment cannot both succeed.
    const [r] = await db.update(T).set({ refundPaidAt: at, refundRef: sealed.refundRef, updatedAt: new Date() })
      .where(and(eq(T.id, id), eq(T.status, 'CANCELLED'), isNotNull(T.refundDue), isNull(T.refundPaidAt)))
      .returning();
    return r ? (await opened([r]))[0] : null;
  },
};
