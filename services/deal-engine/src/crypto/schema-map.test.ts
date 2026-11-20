import { randomBytes } from 'node:crypto';
import { LocalKeyService } from './key-service';
import {
  ENCRYPTED_COLUMNS,
  BLIND_INDEXED,
  sealRow,
  openRow,
  openRows,
  ensureRowId,
} from './schema-map';
import { isEncrypted } from './field-crypto';
import { getTableColumns, Table } from 'drizzle-orm';
import * as schema from '../db/schema';

const keys = new LocalKeyService(randomBytes(32));

const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DEAL_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

describe('registry shape', () => {
  it('names a real id column and at least one encrypted column per table', () => {
    for (const [table, spec] of Object.entries(ENCRYPTED_COLUMNS)) {
      expect(spec.idColumn).toBeTruthy();
      expect((spec.text?.length ?? 0) + (spec.json?.length ?? 0)).toBeGreaterThan(0);
    }
  });

  it('keeps the index column itself unencrypted and separate from its source', () => {
    // The source column is encrypted (randomized, so not comparable); the HMAC
    // that restores comparability lives in a DIFFERENT column and must stay in
    // the clear, or uniqueness and lookup would both break.
    for (const entry of BLIND_INDEXED) {
      expect(entry.indexColumn).not.toBe(entry.column);
      const spec = ENCRYPTED_COLUMNS[entry.table];
      if (!spec) continue;
      expect(spec.text ?? []).not.toContain(entry.indexColumn);
      expect(spec.json ?? []).not.toContain(entry.indexColumn);
    }
  });

  it('encrypts every blind-indexed source column', () => {
    // A blind index without encryption of the source would be pointless — the
    // plaintext would still be sitting in the table next to it.
    for (const entry of BLIND_INDEXED) {
      const spec = ENCRYPTED_COLUMNS[entry.table];
      expect(spec).toBeDefined();
      expect(spec.text ?? []).toContain(entry.column);
    }
  });

  it('uses exact normalization for Stellar address columns', () => {
    // Addresses are case-sensitive base32; lowercasing could collide two
    // distinct accounts into one index value.
    for (const entry of BLIND_INDEXED) {
      if (/publicKey|address/i.test(entry.column)) {
        expect(entry.normalization).toBe('exact');
      }
    }
  });

  // Regression guard. Each of these was registered once and broke something:
  // proposedBy is compared, so encrypting it silently disabled the guard that
  // stops a party responding to its own amendment; claimedBy and reviewedBy are
  // two- or three-valued enums where randomized encryption protects nothing.
  it.each([
    ['deal_amendments', 'proposedBy', 'BUYER|SELLER — compared in server.ts'],
    ['milestones', 'claimedBy', 'BUYER|SELLER|INSPECTOR — enum'],
    ['bank_transfer_requests', 'reviewedBy', 'SETTLX|DELUBAC — enum'],
  ])('never encrypts %s.%s (%s)', (table, column) => {
    expect(ENCRYPTED_COLUMNS[table]?.text ?? []).not.toContain(column);
  });

  it('covers the tables holding milestone and inspection content', () => {
    // Guards against a table being dropped from the registry by accident.
    for (const t of ['deals', 'milestones', 'inspection_missions', 'audit_events', 'deal_documents']) {
      expect(ENCRYPTED_COLUMNS[t]).toBeDefined();
    }
  });
});

// The registry names tables and columns as strings, so nothing stops it drifting
// from the actual schema. It did: `lc_presented_documents` was registered with a
// `dealId` scope although it only has `presentationId`, and `deal_amendments`
// listed `rationale`/`responseNote`, which do not exist. The first crashed the
// backfill against a real database; the second silently encrypted nothing.
//
// These checks turn both classes of drift into a failing test. `db/schema.ts`
// imports only from drizzle-orm, so this needs no database connection.
describe('registry matches the Drizzle schema', () => {
  const byTableName = new Map<string, any>();
  for (const value of Object.values(schema)) {
    const t = value as any;
    if (t && typeof t === 'object' && t[Table.Symbol.Name]) byTableName.set(t[Table.Symbol.Name], t);
  }

  const columnsOf = (table: any) => new Set(Object.keys(getTableColumns(table)));

  it.each(Object.keys(ENCRYPTED_COLUMNS))('%s exists in the schema', (table) => {
    expect(byTableName.has(table)).toBe(true);
  });

  it.each(Object.entries(ENCRYPTED_COLUMNS))(
    '%s has every column the registry encrypts, plus its id and scope columns',
    (table, spec) => {
      const cols = columnsOf(byTableName.get(table));
      expect(cols).toContain(spec.idColumn);
      if (spec.scope.kind === 'deal' || spec.scope.kind === 'user') {
        expect(cols).toContain(spec.scope.column);
      }
      for (const c of [...(spec.text ?? []), ...(spec.json ?? [])]) {
        expect(cols).toContain(c);
      }
    },
  );

  it.each(BLIND_INDEXED)('$table.$column and its $indexColumn both exist', (entry) => {
    const cols = columnsOf(byTableName.get(entry.table));
    expect(cols).toContain(entry.column);
    expect(cols).toContain(entry.indexColumn);
  });
});

describe('ensureRowId', () => {
  it('generates an id when the caller did not supply one', () => {
    // The id is bound into the AAD and, for `deals`, derives the scope — so it
    // must exist before the insert, not be defaulted by the database after it.
    const spec = ENCRYPTED_COLUMNS.milestones;
    const row = ensureRowId(spec, { dealId: DEAL_ID, title: 'Loading' });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('leaves an existing id alone', () => {
    const spec = ENCRYPTED_COLUMNS.milestones;
    expect(ensureRowId(spec, { id: 'fixed', dealId: DEAL_ID }).id).toBe('fixed');
  });
});

describe('sealRow / openRow', () => {
  it('encrypts milestone content and leaves operational columns comparable', async () => {
    const plain = {
      id: 'm-1',
      dealId: DEAL_ID,
      seq: 2,
      state: 'PENDING',
      pct: 40,
      trancheAmount: '400.0000000',
      title: 'Loading at Rotterdam — 4,400t milling wheat',
      description: 'FOB, surveyor present',
      disputeReason: null,
    };

    const sealed = await sealRow(keys, 'milestones', plain);

    expect(isEncrypted(sealed.title)).toBe(true);
    expect(sealed.title).not.toContain('Rotterdam');
    expect(sealed.description).not.toContain('surveyor');
    expect(sealed.disputeReason).toBeNull();

    // The state machine, ordering, and money arithmetic all still work.
    expect(sealed.seq).toBe(2);
    expect(sealed.state).toBe('PENDING');
    expect(sealed.pct).toBe(40);
    expect(sealed.trancheAmount).toBe('400.0000000');
    expect(sealed.dealId).toBe(DEAL_ID);

    expect(await openRow(keys, 'milestones', sealed)).toEqual(plain);
  });

  it('encrypts inspection photos including the GPS coordinates', async () => {
    const plain = {
      id: 'mi-1',
      dealId: DEAL_ID,
      status: 'SUBMITTED',
      notes: 'Hold 3 shows minor moisture ingress',
      photos: [{ id: 'p1', filename: 'hold-3.jpg', sha256: 'abc', size: 1, at: 'x', lat: 51.9244, lng: 4.4777 }],
    };

    const sealed = await sealRow(keys, 'inspection_missions', plain);

    expect(sealed.notes).not.toContain('moisture');
    expect(String(sealed.photos)).not.toContain('51.9');
    expect(String(sealed.photos)).not.toContain('hold-3');
    expect(sealed.status).toBe('SUBMITTED');

    expect(await openRow(keys, 'inspection_missions', sealed)).toEqual(plain);
  });

  it('scopes the deals table to its own id', async () => {
    const plain = { id: DEAL_ID, reference: 'D-1', assetDescription: '4,400t milling wheat', totalAmount: '1000.00' };
    const sealed = await sealRow(keys, 'deals', plain);

    expect(sealed.assetDescription).not.toContain('wheat');
    // `reference` is encrypted too — uniqueness and lookup move to the separate
    // reference_bidx column, so the plaintext need not stay in the table.
    expect(isEncrypted(sealed.reference)).toBe(true);
    expect(sealed.totalAmount).toBe('1000.00');
    expect(await openRow(keys, 'deals', sealed)).toEqual(plain);
  });

  it('binds rows to their deal, so content cannot be relocated', async () => {
    const sealed = await sealRow(keys, 'milestones', {
      id: 'm-1', dealId: DEAL_ID, title: 'confidential',
    });
    // Same row id, different deal — the AAD no longer matches.
    await expect(
      openRow(keys, 'milestones', { ...sealed, dealId: OTHER_DEAL_ID }),
    ).rejects.toThrow();
  });

  it('binds rows to their id, so content cannot be moved between milestones', async () => {
    const sealed = await sealRow(keys, 'milestones', {
      id: 'm-1', dealId: DEAL_ID, title: 'confidential',
    });
    await expect(openRow(keys, 'milestones', { ...sealed, id: 'm-2' })).rejects.toThrow();
  });

  it('keeps user-scoped rows independent of deal-scoped ones', async () => {
    const plain = { id: 'c-1', userId: USER_ID, displayName: 'Acme Trading SA' };
    const sealed = await sealRow(keys, 'customers', plain);
    expect(sealed.displayName).not.toContain('Acme');
    expect(await openRow(keys, 'customers', sealed)).toEqual(plain);
  });

  it('leaves unregistered tables untouched', async () => {
    const row = { id: 'x', anything: 'plain' };
    expect(await sealRow(keys, 'buffer_ledger', row)).toEqual(row);
    expect(await openRow(keys, 'buffer_ledger', row)).toEqual(row);
  });

  it('only touches columns actually present, so partial updates work', async () => {
    // A patch that sets just disputeReason must not blank title/description.
    const patch = { id: 'm-1', dealId: DEAL_ID, disputeReason: 'short weight' };
    const sealed = await sealRow(keys, 'milestones', patch);
    expect('title' in sealed).toBe(false);
    expect(isEncrypted(sealed.disputeReason)).toBe(true);
  });

  it('returns null for a missing row rather than throwing', async () => {
    expect(await openRow(keys, 'milestones', null)).toBeNull();
    expect(await openRow(keys, 'milestones', undefined)).toBeNull();
  });

  it('refuses to seal a row whose scope cannot be derived', async () => {
    await expect(sealRow(keys, 'milestones', { id: 'm-1', title: 'x' })).rejects.toThrow(/dealId/);
  });

  it('decrypts a list of rows', async () => {
    const rows = await Promise.all([
      sealRow(keys, 'milestones', { id: 'm-1', dealId: DEAL_ID, title: 'one' }),
      sealRow(keys, 'milestones', { id: 'm-2', dealId: DEAL_ID, title: 'two' }),
    ]);
    expect((await openRows(keys, 'milestones', rows)).map((r) => r.title)).toEqual(['one', 'two']);
  });
});

describe('audit payloads', () => {
  it('binds to thisHash, since the row id is a database-assigned bigserial', async () => {
    // Encrypting against `id` would be unrecoverable: the bigserial only exists
    // after the insert, so the AAD used to seal could never be reproduced.
    const sealed = await sealRow(keys, 'audit_events', {
      thisHash: 'hash-1', dealId: DEAL_ID, payload: { reason: 'x' },
    });
    // Reading back with a different id but the same hash must still work...
    expect(await openRow(keys, 'audit_events', { ...sealed, id: 987 })).toMatchObject({
      payload: { reason: 'x' },
    });
    // ...while a different hash must not.
    await expect(
      openRow(keys, 'audit_events', { ...sealed, thisHash: 'hash-2' }),
    ).rejects.toThrow();
  });

  it('encrypts the payload while leaving the chain columns comparable', async () => {
    const plain = {
      id: 1,
      dealId: DEAL_ID,
      actor: 'settlx',
      eventType: 'MILESTONE_DISPUTED',
      prevHash: 'aaa',
      thisHash: 'bbb',
      payload: { reason: 'short weight on discharge', amount: '400.00' },
    };
    const sealed = await sealRow(keys, 'audit_events', plain);

    expect(String(sealed.payload)).not.toContain('short weight');
    // Chain linkage stays verifiable structurally; content needs the key.
    expect(sealed.prevHash).toBe('aaa');
    expect(sealed.thisHash).toBe('bbb');
    expect(sealed.eventType).toBe('MILESTONE_DISPUTED');

    expect(await openRow(keys, 'audit_events', sealed)).toEqual(plain);
  });
});

describe('inspection content', () => {
  it('encrypts what names the goods, a facility, a person or a result', () => {
    expect(ENCRYPTED_COLUMNS.milestones.json).toEqual(expect.arrayContaining(['inspectionCriteria', 'inspectionGoods', 'inspectionSite']));
    for (const t of ['inspection_offers', 'inspection_results', 'inspection_files']) {
      expect(ENCRYPTED_COLUMNS[t]?.scope).toEqual({ kind: 'deal', column: 'dealId' });
    }
    expect(ENCRYPTED_COLUMNS.inspection_results.text).toEqual(expect.arrayContaining(['criterion', 'measured', 'limit', 'comment']));
    expect(ENCRYPTED_COLUMNS.inspection_orders.text).toEqual(['refundRef']);
  });

  it('seals the reference of a refund SettlX paid, and nothing the queue sorts or compares', async () => {
    const plain = { id: 'o-1', dealId: DEAL_ID, status: 'CANCELLED', refundDue: '300.00', refundRef: 'SEPA-2026-118 FR76 3000' };
    const sealed = await sealRow(keys, 'inspection_orders', plain);
    expect(isEncrypted(sealed.refundRef)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('FR76');
    expect(sealed.status).toBe('CANCELLED');
    expect(sealed.refundDue).toBe('300.00');
    expect(await openRow(keys, 'inspection_orders', sealed)).toEqual(plain);
  });

  it("seals a milestone's inspection site and leaves its window readable", async () => {
    const site = { country: 'SN', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 77 000 00 00' };
    const plain = {
      id: 'm-insp', dealId: DEAL_ID, seq: 1, title: 'Delivery', pct: 100,
      inspectionRequired: true, inspectionScopes: ['quantity'],
      inspectionCriteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }],
      inspectionGoods: { quantity: '500', unit: 't', packing: 'bags', packingDetail: 'jute 50 kg' },
      inspectionSite: site, inspectionWindow: { from: '2026-12-01', to: '2026-12-05' },
    };
    const sealed = await sealRow(keys, 'milestones', plain);
    expect(isEncrypted(sealed.inspectionSite)).toBe(true);
    expect(isEncrypted(sealed.inspectionCriteria)).toBe(true);
    expect(isEncrypted(sealed.inspectionGoods)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('jute');
    expect(JSON.stringify(sealed)).not.toContain('Dakar');
    expect(JSON.stringify(sealed)).not.toContain('Moisture');
    // Dates both parties see, and that nothing compares in SQL: kept in the clear.
    expect(sealed.inspectionWindow).toEqual(plain.inspectionWindow);
    expect(await openRow(keys, 'milestones', sealed)).toEqual(plain);
  });
});
