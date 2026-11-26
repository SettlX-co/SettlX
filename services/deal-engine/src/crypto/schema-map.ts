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
 *
 * PARTY AND ENUM COLUMNS MUST NOT BE REGISTERED, even though they are `text`
 * and look like content. Three were, and each failed differently:
 *
 *   deal_amendments.proposedBy  'BUYER' | 'SELLER', and COMPARED
 *     (`responderParty === amendment.proposedBy`). Randomized ciphertext never
 *     equals a plaintext party, so the guard stopping a party from responding
 *     to its own amendment silently became a no-op. Worst case: a broken
 *     control that still looks present in the code.
 *
 *   milestones.claimedBy        'BUYER' | 'SELLER' | 'INSPECTOR'. Three values;
 *     encryption reveals nothing an observer could not guess.
 *
 *   bank_transfer_requests.reviewedBy  'SETTLX' | 'DELUBAC'. Two values.
 *
 * The test in schema-map.test.ts asserts these stay unregistered. Before adding
 * a text column here, ask whether any code COMPARES it — if so it is an
 * identifier, not content, and encrypting it will break that comparison without
 * failing loudly.
 */

export type ScopeSource =
  /** Deal content — scope key derives from the row's own `dealId`. */
  | { kind: 'deal'; column: string }
  /**
   * Deal content when the row has a deal, platform content when it does not.
   *
   * Only `audit_events` needs this, and it needs it for a real reason: the log
   * must be able to record things that are not about a deal — an account being
   * created, a key being rotated, a factor being removed. Under a plain `deal`
   * scope those events cannot be written at all, because the key derivation has
   * nothing to derive from, so the platform's most security-relevant actions
   * were the ones it could not audit.
   *
   * A deal-scoped row is unaffected: it still derives that deal's key, so
   * reading one deal's audit trail never unlocks another's.
   */
  | { kind: 'dealOrGlobal'; column: string }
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
    // `claimedBy` is NOT here: it holds 'BUYER' | 'SELLER' | 'INSPECTOR'. See
    // the note on party/enum columns below.
    text: ['title', 'description', 'disputeReason'],
    // The inspection criteria, quantity and packing are contract terms; the
    // site names a facility, a person and their phone number. The scopes and
    // the window are not here: a short enum list and two dates, which
    // nothing reads in SQL.
    json: ['inspectionCriteria', 'inspectionGoods', 'inspectionSite'],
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
  // The order's own fields are structural (status, slot, amounts, dates)
  // except the reference of SettlX's refund payment to the buyer: a bank
  // reference names the buyer's account movements. `externalRef` (the
  // Outspection request id) and `chargeTx` stay clear: an operator reads the
  // one off outspection.com and the other is public on chain.
  inspection_orders: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['refundRef'],
  },
  // What an inspection company offers is commercially sensitive; `price`,
  // `currency`, dates and `status` stay structural (compared and sorted).
  inspection_offers: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['company', 'includes', 'excludes', 'accreditation'],
  },
  // A result says what the goods measured against the contract.
  inspection_results: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['criterion', 'measured', 'limit', 'comment'],
  },
  // As deal_documents: a trade filename carries vessel, commodity and port.
  inspection_files: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['filename'],
  },
  deal_documents: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // Trade filenames routinely carry vessel, commodity, port and counterparty.
    // Encrypting the file while storing its name in the clear protects little.
    text: ['filename'],
  },
  lc_presented_documents: {
    idColumn: 'id',
    // `dealId` is denormalised onto this table by migration 0007 precisely so
    // it can be key-scoped. `presentationId` cannot reach a deal, because the
    // presentations table it references is not declared in this schema.
    scope: { kind: 'deal', column: 'dealId' },
    text: ['filename', 'docType', 'discrepancyNote'],
  },
  deal_amendments: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // The free-text column here is `description`. An earlier draft named
    // `rationale`/`responseNote`, which do not exist — they were silently
    // skipped by the "only columns that exist" filter rather than encrypted.
    //
    // `proposedBy` is NOT here: it holds 'BUYER' | 'SELLER' and is COMPARED at
    // server.ts (`responderParty === amendment.proposedBy`) to stop a party
    // responding to its own amendment. Encrypting it made that comparison
    // always false and silently disabled the guard.
    text: ['description'],
  },
  audit_events: {
    // Bound to `thisHash`, NOT `id`. The id is a bigserial assigned by the
    // database during the insert, so it cannot be known while encrypting —
    // binding it would produce an AAD that never matches on read. `thisHash`
    // is computed before the insert, is unique per event, and is stored on the
    // row, so it works as the binding identity for both directions.
    idColumn: 'thisHash',
    // `dealOrGlobal`, not `deal`: the log has to be able to record events that
    // are not about a deal — a self-service signup, a removed authenticator, a
    // key rotation. Under a plain deal scope those could not be written at all.
    scope: { kind: 'dealOrGlobal', column: 'dealId' },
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
  // A loan is SettlX's receivable and outlives its deal's erasure: the operator's note (a decline's reason, a
  // write-off's) is under the borrower's key, never the deal's. Amounts, rate, term, status, dates are structural.
  deal_loans: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'borrowerId' },
    text: ['note'],
  },
  bank_transfer_requests: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    // `reviewedBy` is NOT here: it holds the reviewing institution
    // ('SETTLX' | 'DELUBAC'). Two possible values — randomized encryption over
    // them protects nothing an observer could not infer, while making the
    // column unusable for filtering or display grouping.
    text: ['note', 'reviewNote', 'reference'],
  },
  fiat_arrivals: {
    idColumn: 'id',
    // A confirmed arrival belongs to its deal; an unmatched wire names none.
    scope: { kind: 'dealOrGlobal', column: 'dealId' },
    // An unmatched wire's note names who sent it. `bankRef` is NOT here: it
    // carries the (bank, reference) uniqueness that stops an arrival being
    // confirmed twice, and randomized ciphertext would never collide.
    text: ['note'],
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
  bank_accounts: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['holderName', 'accountNumber', 'bic', 'bankName', 'label'],
  },
  controller_profiles: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    // An inspector's coverage map is commercially sensitive and identifying.
    json: ['homePorts', 'zones', 'productTypes'],
  },
  kyc_submissions: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    // `status`, `tier`, `countryCode`, `documentType` and `reviewedBy` are NOT
    // here. Every one is compared or filtered — the gate reads status, the
    // operator queue filters on it, a sanctions screen reads the country — and
    // randomized ciphertext would break each of those silently, exactly as it
    // did for deal_amendments.proposedBy.
    text: ['legalName', 'companyName', 'registrationNumber', 'dateOfBirth', 'documentNumber', 'reviewNote'],
    // The document check carries the MRZ's name, birth date and number.
    // The sanctions screen names the listed entries the applicant resembles.
    // The selfie check records how alike the applicant's face and the
    // document's are.
    // What the company registry said: the company's official name and address.
    json: ['documentCheck', 'sanctionsCheck', 'livenessCheck', 'registryCheck'],
  },
  // A company's owners and directors: the same treatment as the applicant.
  // `nationality`, `documentType` and the roles stay readable -- screening and
  // the completeness check compare them.
  kyb_people: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    text: ['legalName', 'dateOfBirth', 'documentNumber'],
    json: ['documentCheck'],
  },
  seller_invites: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'userId' },
    // dealRef: a deal's reference is sealed on the deal, so its copy here is too. mailToken: the invitation's bearer
    // token, kept sealed only until its email is queued (deal.repository.ts queueInviteEmail).
    text: ['name', 'email', 'dealRef', 'mailToken'],
  },
  // Queued mail belongs to no one account: the address, subject and bodies are personal data, sealed under the global scope.
  outbound_emails: {
    idColumn: 'id',
    scope: { kind: 'global' },
    text: ['toEmail', 'subject', 'textBody', 'htmlBody'],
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

/**
 * Exported because the backfill and the verifier need the SAME derivation the
 * seal/open path uses. Each of them used to reimplement it inline, so adding a
 * scope kind here broke all three at once — and a divergence between them would
 * be far worse than a compile error: rows written under one derivation and read
 * under another are silently undecryptable.
 */
export function resolveScope(spec: TableCrypto, row: Record<string, any>): KeyScope {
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
    case 'dealOrGlobal': {
      const id = row[spec.scope.column];
      return id ? { kind: 'deal', id: String(id) } : { kind: 'global' };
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
