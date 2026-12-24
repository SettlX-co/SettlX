/**
 * A deal's documents and their keys on a REAL Postgres: an LC document and an inspection file stored, read back, and
 * unreadable once the deal is erased, though a copy of their rows and files survives.
 *
 * Opt-in, as rails/bitcoin/store.pg.int.test.ts (the same switch, a local scratch database with the migrations applied):
 *   RAILS_BTC_PG_IT=1 DATABASE_URL=postgres://user:pass@127.0.0.1:PORT/db \
 *     npx jest src/deal-documents.pg.int.test.ts
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { getBlob, putBlob } from './blob-store';
import { DealErasedError, keys, LocalKeyService, resetKeyService, setKeyService } from './crypto';
import { db, pg, schema } from './db/client';
import { DealRepository } from './deal.repository';
import { openDealDocument, sealDealDocument } from './doc-crypto';
import { inspectionStore } from './inspections/store';

const RUN = process.env.RAILS_BTC_PG_IT === '1';
if (RUN && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(process.env.DATABASE_URL ?? 'postgres://none').hostname)) {
  throw new Error('RAILS_BTC_PG_IT writes to the database: DATABASE_URL must be a local scratch one');
}
const suite = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

suite("a deal's documents, each under its own key", () => {
  const repo = new DealRepository();
  const dealId = randomUUID();
  const TEXT = Buffer.from('BILL OF LADING no. 118, 20 t raw cashew nuts');
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'settlx-docs-'));
    process.env.DOC_STORAGE = 'local';
    process.env.DOC_STORAGE_PATH = root;
    setKeyService(new LocalKeyService(randomBytes(32)));
    await db.insert(schema.dealSecrets).values({ dealId, secret: randomBytes(32).toString('hex') });
    await db.insert(schema.deals).values({
      id: dealId, reference: dealId, referenceBidx: dealId, fundingCurrency: 'USDC', payoutCurrency: 'USDC', state: 'SETTLED', feeBps: 100,
      totalAmount: '1.00', context: {} as any, privacy: 'SECURE', settlementChain: 'securex',
    } as any);
  });
  afterAll(async () => {
    try {
      await db.delete(schema.lcPresentedDocuments).where(eq(schema.lcPresentedDocuments.dealId, dealId));
      await db.delete(schema.inspectionFiles).where(eq(schema.inspectionFiles.dealId, dealId));
      await db.delete(schema.inspectionOrders).where(eq(schema.inspectionOrders.dealId, dealId));
      await db.delete(schema.deals).where(eq(schema.deals.id, dealId));
      await db.delete(schema.dealSecrets).where(eq(schema.dealSecrets.dealId, dealId));
    } finally {
      resetKeyService();
      rmSync(root, { recursive: true, force: true });
      await pg.end({ timeout: 5 });
    }
  });

  it('open while the deal lives, and never again once it is erased, whatever copy survives', async () => {
    const lcId = randomUUID();
    const lc = await sealDealDocument(keys(), { id: lcId, dealId }, TEXT);
    await repo.addPresentedDocument({
      id: lcId, dealId, presentationId: randomUUID(), filename: 'bl.pdf', docType: 'BILL_OF_LADING',
      storageRef: await putBlob(lc.ciphertext), iv: lc.iv, authTag: lc.authTag, wrappedKey: lc.wrappedKey, sha256: lc.sha256,
    });
    const [order] = await db.insert(schema.inspectionOrders)
      .values({ dealId, milestoneSeq: 1, provider: 'manual', status: 'CLOSED', chargeSlot: 0 } as any).returning();
    const fileId = randomUUID();
    const insp = await sealDealDocument(keys(), { id: fileId, dealId }, TEXT);
    await inspectionStore.insertFile({
      id: fileId, orderId: order.id, dealId, kind: 'PHOTO', filename: 'photo.jpg', storageRef: await putBlob(insp.ciphertext),
      iv: insp.iv, authTag: insp.authTag, wrappedKey: insp.wrappedKey, sha256: insp.sha256, uploadedBy: 'op',
    });

    const rows = [(await repo.getPresentedDocument(lcId))!, (await inspectionStore.file(fileId))!];
    const copies: Array<{ row: any; ciphertext: Buffer }> = [];
    for (const row of rows) {
      const ciphertext = await getBlob(row.storageRef);
      expect(await openDealDocument(keys(), row as any, ciphertext)).toEqual(TEXT);
      copies.push({ row, ciphertext });
    }

    await repo.eraseDeal(dealId);

    expect(await repo.getPresentedDocument(lcId)).toBeNull();
    expect(await inspectionStore.file(fileId)).toBeNull();
    for (const { row, ciphertext } of copies) {
      await expect(getBlob(row.storageRef)).rejects.toThrow();
      await expect(openDealDocument(keys(), row, ciphertext)).rejects.toBeInstanceOf(DealErasedError);
    }
  });
});
