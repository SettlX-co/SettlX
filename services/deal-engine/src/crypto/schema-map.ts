import { randomUUID } from 'node:crypto';
import type { KeyService, KeyScope } from './key-service';
import { encryptField, decryptField, encryptJson, decryptJson } from './field-crypto';

/**
 * The single registry of which database columns hold confidential content and
 * which key scope protects them.
 * See docs/Confidentiality-Spec.md §3c.3 for the full classification.
 *
 * This file exists so coverage is auditable in one place rather than inferred
 * from scattered call sites. Acceptance criterion §5.2d — "every column in the
 * database is accounted for, reviewed as a checklist, so new columns cannot be
 * added in the clear by default" — is checked against THIS file, and the
 * companion test asserts the registry stays in step with the Drizzle schema.
 *
 * Columns deliberately NOT listed here are the structural ones from §3c.3 (A):
 * primary and foreign keys, state and enum columns, timestamps, money columns,
 * booleans, and transaction hashes. They carry no confidential content, and the
 * database cannot function without comparing them.
 */

export type ScopeSource =
  /** Deal content — scope key derives from the row's own `dealId`. */
  | { kind: 'deal'; column: string }
  /** Deal content on the `deals` table itself — scope derives from `id`. */
  | { kind: 'dealSelf' }
  /** Identity / PII — scope key derives from the row's `userId`-like column. */
  | { kind: 'user'; column: string }
  /** Not tied to a subject (platform-level content). */
  | { kind: 'global' };

export interface TableCrypto {
  /** Column holding the row's primary key, used as the AAD `rowId`. */
  idColumn: string;
  scope: ScopeSource;
  /** Text columns encrypted with randomized AES-256-GCM. */
  text?: string[];
  /** jsonb columns serialized then encrypted. */
  json?: string[];
}

export const ENCRYPTED_COLUMNS: Record<string, TableCrypto> = {
  // ---- deal content (per-deal key) ----
  deals: {
    idColumn: 'id',
    scope: { kind: 'dealSelf' },
    text: ['assetDescription', 'corridor', 'incoterm', 'productType', 'destinationPort', 'reference'],
  },
  milestones: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['title', 'description', 'disputeReason', 'claimedBy'],
  },
  inspection_missions: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['notes'],
    // `photos` carries filenames AND lat/lng per image. Coordinates pinpoint
    // the berth or warehouse where cargo was inspected — with a timestamp that
    // reveals routing and counterparty facilities. It is the most revealing
    // column in the schema and the least obvious.
    json: ['photos'],
  },
  deal_documents: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // Trade filenames routinely carry vessel, commodity, port and counterparty.
    // Encrypting the file while storing its name in the clear protects little.
    text: ['filename'],
  },
  // NOT REGISTERED YET: lc_presented_documents.
  // It has no `deal_id` — it links to a deal only through `presentation_id`,
  // and the presentations table it points at is not declared in schema.ts at
  // all. Scoping it therefore needs a join, which `sealRow`/`openRow` cannot
  // express from a single row. Listing it here with a `dealId` scope was wrong
  // and made the backfill fail with `column "deal_id" does not exist`.
  // Encrypting `filename`, `docType` and `discrepancyNote` needs either a
  // resolver-style scope or a denormalised deal_id column on that table.
  deal_amendments: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // The free-text column here is `description`. An earlier draft named
    // `rationale`/`responseNote`, which do not exist — they were silently
    // skipped by the "only columns that exist" filter rather than encrypted.
    text: ['description', 'proposedBy'],
  },
  audit_events: {
    // Bound to `thisHash`, NOT `id`. The id is a bigserial assigned by the
    // database during the insert, so it cannot be known while encrypting —
    // binding it would produce an AAD that never matches on read. `thisHash`
    // is computed before the insert, is unique per event, and is stored on the
    // row, so it works as the binding identity for both directions.
    idColumn: 'thisHash',
    scope: { kind: 'deal', column: 'dealId' },
    // The hash chain is computed over PLAINTEXT and the ciphertext is stored —
    // see docs/Confidentiality-Spec.md §R13. verifyChain therefore becomes an
    // authorized operation rather than a public one.
    json: ['payload'],
  },
  release_proposals: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    json: ['approvals'],
  },
  bank_transfer_requests: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['note', 'reviewNote', 'reviewedBy', 'reference'],
  },

  // ---- identity / PII (per-user key) ----
  customers: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['displayName', 'email'],
  },
  contacts: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['country', 'name'],
  },
  operators: {
    idColumn: 'id',
    // Operators are platform staff, not deal parties, and have no userId —
    // the global scope is the only one that applies.
    scope: { kind: 'global' },
    text: ['email', 'displayName'],
  },
  withdrawal_destinations: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['label'],
  },
  controller_profiles: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    // An inspector's coverage map is commercially sensitive and identifying.
    json: ['homePorts', 'zones', 'productTypes'],
  },
  seller_invites: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['name', 'email'],
  },
};

/**
 * Columns whose plaintext is encrypted (above) but which still need equality
 * lookup or a uniqueness constraint. The `*_bidx` column carries a keyed HMAC
 * that provides both, while the plaintext leaves the database entirely.
 * See §3c.3 (B).
 *
 * Accepted, deliberate leak: equal plaintexts produce equal indexes, so an
 * observer with database access learns that two rows share a value — not what
 * it is. That is the price of keeping UNIQUE(email) and login-by-email working.
 *
 * DELIBERATELY ABSENT: Stellar addresses (`user_wallets.public_key`,
 * `contacts.public_key`, `withdrawal_destinations.address`). Those are not
 * encrypted either, and the omission is a decision rather than an oversight —
 * an address is published on the public ledger the moment it transacts, so
 * encrypting the platform's copy protects information anyone can already read
 * from Horizon. The real control for address-level confidentiality is
 * unlinkability (§R10: a fresh address per party per deal), not hiding a value
 * that is public by construction. Encrypting them would add a decrypt to every
 * payment path and buy nothing.
 */
export const BLIND_INDEXED: Array<{
  table: string;
  column: string;
  indexColumn: string;
  normalization: 'exact' | 'ci';
}> = [
  { table: 'operators', column: 'email', indexColumn: 'emailBidx', normalization: 'ci' },
  { table: 'customers', column: 'email', indexColumn: 'emailBidx', normalization: 'ci' },
  { table: 'seller_invites', column: 'email', indexColumn: 'emailBidx', normalization: 'ci' },
  { table: 'contacts', column: 'name', indexColumn: 'nameBidx', normalization: 'ci' },
  { table: 'deals', column: 'reference', indexColumn: 'referenceBidx', normalization: 'ci' },
  { table: 'bank_transfer_requests', column: 'reference', indexColumn: 'referenceBidx', normalization: 'ci' },
];

function resolveScope(spec: TableCrypto, row: Record<string, any>): KeyScope {
  switch (spec.scope.kind) {
    case 'dealSelf': {
      const id = row[spec.idColumn];
      if (!id) throw new Error('cannot derive deal scope: row has no id');
      return { kind: 'deal', id: String(id) };
    }
    case 'deal': {
      const id = row[spec.scope.column];
      if (!id) throw new Error(`cannot derive deal scope: row has no ${spec.scope.column}`);
      return { kind: 'deal', id: String(id) };
    }
    case 'user': {
      const id = row[spec.scope.column];
      if (!id) throw new Error(`cannot derive user scope: row has no ${spec.scope.column}`);
      return { kind: 'user', id: String(id) };
    }
    case 'global':
      return { kind: 'global' };
  }
}

/**
 * Encrypted rows need their primary key BEFORE the insert, because the id is
 * bound into the AAD and (for `deals`) derives the scope itself. Columns
 * defaulting to `gen_random_uuid()` in the database would only be known after
 * the write, which is too late.
 */
export function ensureRowId(spec: TableCrypto, row: Record<string, any>): Record<string, any> {
  if (row[spec.idColumn]) return row;
  return { ...row, [spec.idColumn]: randomUUID() };
}

/** Encrypt every registered column on a row, ready for insert or update. */
export async function sealRow(
  keys: KeyService,
  table: string,
  row: Record<string, any>,
): Promise<Record<string, any>> {
  const spec = ENCRYPTED_COLUMNS[table];
  if (!spec) return row;

  const withId = ensureRowId(spec, row);
  const scope = resolveScope(spec, withId);
  const rowId = String(withId[spec.idColumn]);
  const out = { ...withId };

  for (const column of spec.text ?? []) {
    if (!(column in out)) continue;
    out[column] = await encryptField(keys, { scope, table, column, rowId }, out[column]);
  }
  for (const column of spec.json ?? []) {
    if (!(column in out)) continue;
    out[column] = await encryptJson(keys, { scope, table, column, rowId }, out[column]);
  }
  return out;
}

/** Reverse of `sealRow`, for a row read back from the database. */
export async function openRow<T extends Record<string, any>>(
  keys: KeyService,
  table: string,
  row: T | null | undefined,
): Promise<T | null> {
  if (!row) return null;
  const spec = ENCRYPTED_COLUMNS[table];
  if (!spec) return row;

  const scope = resolveScope(spec, row);
  const rowId = String(row[spec.idColumn]);
  const out: Record<string, any> = { ...row };

  for (const column of spec.text ?? []) {
    if (!(column in out)) continue;
    out[column] = await decryptField(keys, { scope, table, column, rowId }, out[column]);
  }
  for (const column of spec.json ?? []) {
    if (!(column in out)) continue;
    out[column] = await decryptJson(keys, { scope, table, column, rowId }, out[column]);
  }
  return out as T;
}

export async function openRows<T extends Record<string, any>>(
  keys: KeyService,
  table: string,
  rows: T[],
): Promise<T[]> {
  const out: T[] = [];
  for (const row of rows) out.push((await openRow(keys, table, row))!);
  return out;
}
