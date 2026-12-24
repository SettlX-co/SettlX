import { pgTable, uuid, text, timestamp, jsonb, integer, bigint, bigserial, boolean, unique, uniqueIndex, index, numeric, date, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const deals = pgTable('deals', {
  id: uuid('id').primaryKey().defaultRandom(),
  reference: text('reference').notNull(),
  // Keyed HMAC of `reference` — see crypto/schema-map.ts BLIND_INDEXED. Carries
  // the uniqueness and equality lookup the plaintext used to, without the
  // plaintext ever reaching the database.
  referenceBidx: text('reference_bidx').notNull().unique(),
  buyerId: uuid('buyer_id'),
  sellerId: uuid('seller_id'),
  corridor: text('corridor'),
  assetDescription: text('asset_description'),
  fundingCurrency: text('funding_currency').notNull(),   // USDC | EURC
  payoutCurrency: text('payout_currency').notNull(),     // USDC | EURC
  fxMode: text('fx_mode').notNull().default('NONE'),     // NONE | PATH_PAYMENT
  maxSlippageBps: integer('max_slippage_bps').notNull().default(50),
  // No scale: what is written is read back as it is. Every write goes through deal-amount.ts canonicalDealAmount (two
  // decimals for USD and fiat, up to six for BTC); CHECK deals_total_amount_bounds (migration 0046) holds the limits.
  totalAmount: numeric('total_amount').notNull(),
  partialPct: numeric('partial_pct', { precision: 5, scale: 2 }).notNull().default('0'),
  feeBps: integer('fee_bps').notNull(),
  state: text('state').notNull().default('DRAFT'),
  lcMode: boolean('lc_mode').notNull().default(false),
  escrowAddress: text('escrow_address'),
  // Persisted deal context (the booleans the state machine guards read)
  context: jsonb('context').notNull(),
  // The chain this deal settles on, fixed at creation -- see chain-wallets.ts
  // chainOf. Not the deployment's CHAIN setting, which only decides new deals.
  settlementChain: text('settlement_chain').notNull().default('stellar'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  feeAmount: numeric('fee_amount', { precision: 20, scale: 7 }),
  feePayer: text('fee_payer').default('BUYER'),
  fundedAmount: numeric('funded_amount', { precision: 20, scale: 7 }),
  escrowContractId: text('escrow_contract_id'),
  refundDeadline: timestamp('refund_deadline', { withTimezone: true }),
  inspectorId: uuid('inspector_id'),
  // Physical-control routing inputs (controller assignment)
  productType: text('product_type'),          // e.g. AGRI | METALS | MACHINERY | TEXTILE | CHEMICALS | OTHER
  destinationPort: text('destination_port'),  // UN/LOCODE, e.g. SNDKR (Dakar), INNML (Mangalore)
  // Applicable law (contract formation) — frozen at deal creation, not derived
  // live from a mutable contact record, so a later address change never
  // silently rewrites an already-signed contract's governing law.
  buyerCountry: text('buyer_country'),            // ISO-3166 alpha-2, buyer-declared
  sellerCountry: text('seller_country'),          // ISO-3166 alpha-2, resolved from the seller's contact
  governingLawCountry: text('governing_law_country'), // ISO-3166 alpha-2; defaults to sellerCountry (Rome I Art.4 convention)
  incoterm: text('incoterm'),                     // Incoterms® 2020 code, e.g. FOB, CIF, DAP — optional
  timelockWindowSecs: integer('timelock_window_secs').notNull().default(2592000),
  proposedAt: timestamp('proposed_at', { withTimezone: true }),
  sellerAcceptedAt: timestamp('seller_accepted_at', { withTimezone: true }),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  // Settlement rail chosen at creation — CRYPTO funds/pays automatically as
  // today; FIAT defers funding to a dealId-scoped bank transfer (buyer side)
  // or queues a manual wire for operator traceability (seller payout side).
  /** PUBLIC | SECURE, stamped at creation from the parties' shared mode. Never changes. */
  privacy: text('privacy').notNull().default('SECURE'),
  /** FIAT | CRYPTO. Funding and payout always use the same rail. */
  rail: text('rail').notNull().default('CRYPTO'),
  /** Fiat deals: ISO 4217 code. A crypto deal in BTC: 'BTC'; one in USD: null. */
  currency: text('currency'),
  /** Fiat deals: the bank holding the deal's currency at creation; never changed. */
  bankId: uuid('bank_id'),
  /** Public crypto deals: the rails Network the money comes in and goes out on. */
  chain: text('chain'),
  buyerBankAccountId: uuid('buyer_bank_account_id'),
  sellerBankAccountId: uuid('seller_bank_account_id'),
  buyerRefundWallet: text('buyer_refund_wallet'),
  sellerPayoutWallet: text('seller_payout_wallet'),
  // Ancillary-cost buffer: 10% of totalAmount, funded alongside the invoice,
  // returned to the buyer at COMPLETED if unused.
  bufferAmount: numeric('buffer_amount', { precision: 20, scale: 7 }),
  bufferUsed: numeric('buffer_used', { precision: 20, scale: 7 }).notNull().default('0'),
  // Where this deal's buffer actually sits: 'ESCROW' (held by the deal's own
  // contract under buffer_total) or 'POOLED' (the legacy shared
  // BUFFER_ACCOUNT). Written by provisionEscrow in the same statement as the
  // contract id, because the two must never disagree — a deal marked 'ESCROW'
  // whose contract was constructed with buffer_total = 0 would panic on the
  // first ancillary payment, and one marked 'POOLED' whose contract holds the
  // money would pay out of a pool that was never funded for it.
  bufferLocation: text('buffer_location').notNull().default('POOLED'),
  /** When the deal was erased for good: its amounts blanked, its records deleted, its key destroyed. */
  erasedAt: timestamp('erased_at', { withTimezone: true }),
  /** Compliance fields a party must give to open a deal: the goods' HS code and where they go from and to. */
  hsCode: text('hs_code'),
  originCountry: text('origin_country'),
  destinationCountry: text('destination_country'),
  /** The back-to-back part of fee_bps on a linked sale (fee_bps = base fee + this); 0 on any other deal. */
  b2bFeeBps: integer('b2b_fee_bps').notNull().default(0),
  /**
   * 'SALE' on a sale from its back-to-back link on, kept after the link is erased with its purchase and cleared only
   * when the link is cancelled before activation; 'PURCHASE' on a purchase deal for good (b2b/); else null.
   */
  b2bRole: text('b2b_role'),
});

// Line-item ledger for every debit against a deal's slice of the pooled
// BUFFER_ACCOUNT.
//
// `deals.buffer_used` is a running total and cannot, on its own, make a spend
// safe: the previous code read it, checked a ceiling, moved money on chain, and
// only then incremented it — with no lock and no transaction — so two
// concurrent mission payments both read the same value, both passed the check,
// and both paid out. Because BUFFER_ACCOUNT is ONE pooled classic account
// shared by every active deal, the overspend came out of other deals' reserves.
//
// This table makes the reservation atomic with the ceiling check, and gives the
// database the final say on duplicates: the partial unique index below means a
// second live spend for the same mission is rejected by Postgres, not by
// application logic racing itself. VOID rows are excluded so a genuinely failed
// payment can be retried.
export const bufferLedger = pgTable('buffer_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  // Null for spends not tied to an inspection mission (none today, but the
  // ledger should not assume missions are the only ancillary cost).
  missionId: uuid('mission_id'),
  amount: numeric('amount', { precision: 20, scale: 7 }).notNull(),
  // The escrow contract's own idempotency key for this payout (u64). The
  // contract refuses a ref it has already executed, so a retry after a lost
  // confirmation cannot pay twice — provided the retry reuses the SAME ref,
  // which is why it is persisted here rather than generated per attempt.
  // Unused by pooled-buffer deals, which have no contract to deduplicate
  // against; the sequence still assigns one, harmlessly.
  payoutRef: bigserial('payout_ref', { mode: 'number' }).notNull().unique(),
  // THIRD_PARTY (inspector or a milestone-declared payee, needs the buyer's
  // signature on chain) | PLATFORM_FEE (destination and ceiling both fixed at
  // construction, so signers alone suffice).
  kind: text('kind').notNull().default('THIRD_PARTY'),
  // RESERVED    — ceiling consumed, transfer not yet confirmed
  // SETTLED     — transfer confirmed on chain, tx_hash set
  // UNCONFIRMED — transfer errored; we cannot prove it did not land, so the
  //               reservation is deliberately NOT released. Needs manual
  //               reconciliation against the chain (see payFromBuffer).
  // VOID        — proven not to have moved money; ceiling returned
  status: text('status').notNull().default('RESERVED'),
  txHash: text('tx_hash'),
  failureReason: text('failure_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
}, (t) => ({
  liveMissionSpend: uniqueIndex('buffer_ledger_mission_live_uniq')
    .on(t.missionId)
    .where(sql`mission_id is not null and status <> 'VOID'`),
  byDeal: index('buffer_ledger_deal_idx').on(t.dealId),
}));

// Append-only, hash-chained audit log.
export const auditEvents = pgTable('audit_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  dealId: uuid('deal_id'),
  actor: text('actor').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  prevHash: text('prev_hash'),
  thisHash: text('this_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Custodial Stellar accounts. One per user for identity and balances, plus one
// per (user, deal) once per-deal addresses are enabled — see
// docs/Confidentiality-Spec.md §R10. Reusing a single address across every deal
// makes a trading house's entire book linkable on the public ledger, which no
// amount of database encryption fixes.
export const userWallets = pgTable('user_wallets', {
  id: uuid('id').primaryKey().defaultRandom(),
  // NOT unique on its own any more: a user holds one account-level wallet plus
  // one address per deal. Uniqueness is enforced by two partial indexes below,
  // because a plain UNIQUE over (user_id, deal_id) would not constrain the
  // account-level rows -- Postgres treats NULLs as distinct.
  userId: uuid('user_id').notNull(),
  // NULL = the account-level wallet. NOT NULL = used only for that one deal.
  dealId: uuid('deal_id'),
  publicKey: text('public_key').notNull().unique(),
  usdcTrustline: boolean('usdc_trustline').notNull().default(false),
  eurcTrustline: boolean('eurc_trustline').notNull().default(false),
  masterKeyDisabled: boolean('master_key_disabled').notNull().default(false),
  status: text('status').notNull().default('PROVISIONING'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  accountUniq: uniqueIndex('user_wallets_account_uniq').on(t.userId).where(sql`deal_id is null`),
  dealUniq: uniqueIndex('user_wallets_deal_uniq').on(t.userId, t.dealId).where(sql`deal_id is not null`),
  byDeal: index('user_wallets_deal_idx').on(t.dealId),
}));

export const withdrawalDestinations = pgTable('withdrawal_destinations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  address: text('address').notNull(),       // external G... destination
  label: text('label'),                      // optional friendly name
  verified: boolean('verified').notNull().default(true), // testnet: auto-verified
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const bankAccounts = pgTable('bank_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  holderName: text('holder_name').notNull(),
  accountNumber: text('account_number').notNull(),
  bic: text('bic'),
  bankName: text('bank_name'),
  currency: text('currency').notNull(),
  label: text('label'),
  /** Set by a SettlX operator after checking the holder against KYC; cleared by any edit. */
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verifiedBy: uuid('verified_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Partner banks (platform modes part C): each holds fiat currencies, confirms
 * the wires that arrive for its deals and sends the ones they pay out. Its
 * operators are those of the institution named by its code.
 */
export const bankPartners = pgTable('bank_partners', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  accountHolder: text('account_holder').notNull(),
  accountNumber: text('account_number').notNull(),
  bic: text('bic'),
  bankName: text('bank_name').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The currencies fiat deals may be in, each held by one partner bank. */
export const fiatCurrencies = pgTable('fiat_currencies', {
  code: text('code').primaryKey(),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  addedBy: uuid('added_by'),
  bankId: uuid('bank_id').notNull(),
  /** The currency's mirror token on SecureX, written once by `npm run fiat:token`; null until then, and not offered. */
  token: text('token'),
});

/** Platform settings SettlX keeps in the admin interface (deal fees, in basis points). */
export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: integer('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

// Bank-transfer funding requests: manual-reconciliation rail (no real banking
// partner is integrated) — a customer declares an incoming wire with a unique
// reference, an operator matches it against the real bank statement and
// confirms, which mints the equivalent USDC/EURC to their wallet (same "mint
// = simulated real-world funding" convention already used elsewhere).
export const bankTransferRequests = pgTable('bank_transfer_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  reference: text('reference').notNull(),
  referenceBidx: text('reference_bidx').notNull().unique(),
  amount: numeric('amount', { precision: 20, scale: 2 }).notNull(),
  currency: text('currency').notNull(), // 'USDC' | 'EURC'
  status: text('status').notNull().default('PENDING'), // PENDING | CONFIRMED | REJECTED
  // Null dealId = account-level top-up (today's behaviour, mints to the user's
  // wallet). A dealId scopes it to that deal's escrow instead.
  dealId: uuid('deal_id'),
  // DEPOSIT = incoming wire (mints on confirm). PAYOUT = outgoing wire owed to
  // a seller who chose fiat payout — confirm just marks it wired, no mint.
  direction: text('direction').notNull().default('DEPOSIT'),
  note: text('note'),
  reviewedBy: text('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: text('review_note'),
  mintTxHash: text('mint_tx_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The wire a public fiat deal's buyer is asked to send (platform modes part
 * C): one per deal, with a reference of its own for the transfer's memo, to
 * the bank that holds the deal's currency. What arrives is issued to
 * `recipient`, the buyer's deal address.
 */
export const fiatExpectedWires = pgTable('fiat_expected_wires', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull().unique(),
  bankId: uuid('bank_id').notNull(),
  currency: text('currency').notNull(),
  /** `SXW-` and 8 upper-case hex digits. */
  reference: text('reference').notNull().unique(),
  /** Bank money, whole cents: the smallest wire whose issue covers the deal's funding. */
  expectedAmount: numeric('expected_amount', { precision: 20, scale: 2 }).notNull(),
  recipient: text('recipient').notNull(),
  buyerSentAt: timestamp('buyer_sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A wire the bank saw land on its custody account, confirmed by the bank's
 * own operator. One row per bank transaction: (bank, bank reference) is
 * unique in the database, so an arrival is confirmed at most once. A
 * CONFIRMED arrival issues `issued` base units (its amount less 0.2%) to the
 * expected wire's recipient, once, with the arrival's id as the Issuer's
 * depositRef; an UNMATCHED one names no deal and issues nothing, and is
 * RETURNED once the bank has sent it back.
 */
export const fiatArrivals = pgTable('fiat_arrivals', {
  id: uuid('id').primaryKey(),
  bankId: uuid('bank_id').notNull(),
  expectedId: uuid('expected_id'),
  dealId: uuid('deal_id'),
  currency: text('currency').notNull(),
  amount: numeric('amount', { precision: 20, scale: 2 }).notNull(),
  valueDate: date('value_date', { mode: 'string' }).notNull(),
  bankRef: text('bank_ref').notNull(),
  status: text('status').notNull(),            // CONFIRMED | UNMATCHED | RETURNED
  /** MANUAL: the bank's operator. A bank API or arrival notice later confirms through the same step. */
  source: text('source').notNull().default('MANUAL'),
  /** Base units issued (amount less 0.2%), and the fee kept; null on an unmatched wire. */
  issued: text('issued'),
  fee: text('fee'),
  issueTx: text('issue_tx'),
  issuedAt: timestamp('issued_at', { withTimezone: true }),
  note: text('note'),
  confirmedBy: uuid('confirmed_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  bankRef: unique('fiat_arrivals_bank_ref_unique').on(t.bankId, t.bankRef),
  byDeal: index('fiat_arrivals_deal_idx').on(t.dealId),
}));

/**
 * A wire a public fiat deal pays out (to the seller) or refunds (to the
 * buyer), sent by the bank holding the deal's currency (fiat/payouts.ts). One
 * order per collection from a deal address: `collectRef` (the collecting
 * transfer's `tx:logIndex`) is unique, so a collection never becomes two
 * orders. Amounts are the mirror token's base units; `net` is always a whole
 * number of cents. QUEUED until the bank's operator marks it SENT, which burns
 * `gross`; RETURNED if it bounced, which issues `gross` again and HOLDs it
 * until the account is verified again; HELD while the account cannot be paid.
 * Dust (net under a cent) is recorded SENT by 'SYSTEM': burned, kept as fee.
 */
export const fiatWireOrders = pgTable('fiat_wire_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  bankId: uuid('bank_id').notNull(),
  currency: text('currency').notNull(),
  party: text('party').notNull(),              // SELLER | BUYER | SUPPLIER (b2b/, on the purchase deal)
  userId: uuid('user_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  purpose: text('purpose').notNull(),          // PAYOUT | REFUND
  reason: text('reason'),                      // a refund's: OVERPAYMENT | BUFFER | REFUND
  milestoneSeq: integer('milestone_seq'),
  gross: text('gross').notNull(),
  fee: text('fee').notNull(),
  net: text('net').notNull(),
  status: text('status').notNull().default('QUEUED'),   // QUEUED | SENT | RETURNED | HELD
  heldReason: text('held_reason'),             // ACCOUNT | RETURNED
  /** The bank's own reference for the wire it sent, canonical (fiat/amounts.ts canonicalBankRef). */
  bankRef: text('bank_ref'),
  sentDate: date('sent_date', { mode: 'string' }),
  /** The operator who marked it sent, or 'SYSTEM' (fiat/payouts.ts SYSTEM_SENT) for dust kept as fee, never wired. */
  sentBy: text('sent_by'),
  /** How many times it was marked sent: each attempt burns, and re-issues, under references of its own. */
  attempt: integer('attempt').notNull().default(0),
  burnTx: text('burn_tx'),
  burnedAt: timestamp('burned_at', { withTimezone: true }),
  returnedAt: timestamp('returned_at', { withTimezone: true }),
  reissueTx: text('reissue_tx'),
  reissuedAt: timestamp('reissued_at', { withTimezone: true }),
  collectRef: text('collect_ref').notNull().unique(),
  collectTx: text('collect_tx').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byDeal: index('fiat_wire_orders_deal_idx').on(t.dealId),
  byStatus: index('fiat_wire_orders_status_idx').on(t.status),
}));

/**
 * The balance a bank's operator reports its custody account holds for a
 * currency, as of a date (fiat/backing.ts), with what the account was
 * expected to hold when it was reported: the latest per bank and currency is
 * compared with that, so money moving after it shows no difference. Every
 * report is kept.
 */
export const fiatCustodyReports = pgTable('fiat_custody_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  bankId: uuid('bank_id').notNull(),
  currency: text('currency').notNull(),
  /** Bank money, whole cents. */
  balance: numeric('balance', { precision: 20, scale: 2 }).notNull(),
  asOf: date('as_of', { mode: 'string' }).notNull(),
  /** What the account should have held when the report was recorded, whole cents, either sign. */
  expectedCustody: numeric('expected_custody', { precision: 20, scale: 2 }).notNull(),
  reportedBy: uuid('reported_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byBank: index('fiat_custody_reports_bank_idx').on(t.bankId, t.currency, t.createdAt),
}));

export const releaseProposals = pgTable('release_proposals', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  kind: text('kind').notNull(),
  status: text('status').notNull().default('PROPOSED'),
  threshold: integer('threshold').notNull().default(2),
  approvals: jsonb('approvals').notNull().default([]),
  txHash: text('tx_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  milestoneId: uuid('milestone_id'),
}, (t) => ({
  // Deal-level proposals (milestoneId null): one open RELEASE/REFUND/FINALISE per deal.
  // Required by the upsert in DealRepository.createProposal (ON CONFLICT deal_id, kind).
  uniqDealKind: uniqueIndex('release_proposals_deal_id_kind_key').on(t.dealId, t.kind).where(sql`${t.milestoneId} is null`),
  // Milestone-scoped proposals: one open RELEASE per milestone, independent of other milestones on the same deal.
  uniqDealKindMilestone: uniqueIndex('release_proposals_deal_id_kind_milestone_id_key').on(t.dealId, t.kind, t.milestoneId).where(sql`${t.milestoneId} is not null`),
}));

export const operators = pgTable('operators', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  emailBidx: text('email_bidx').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  institution: text('institution').notNull(),
  displayName: text('display_name'),
  /**
   * Set when an account is issued a password somebody else chose.
   *
   * Enforced server-side: a session carrying this flag is refused by every
   * route except the password change itself. A client-side prompt would be a
   * suggestion -- the credential was typed into a terminal, read off a
   * screen, and possibly pasted into a chat, so "please change it" is not a
   * control.
   */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().unique(),
  name: text('name').notNull(),
  // Not unique (0043): two invitees may share a name, and an inviter must not learn that one does.
  nameBidx: text('name_bidx').notNull(),
  role: text('role').notNull().default('BOTH'),
  publicKey: text('public_key').notNull(),
  country: text('country'),
  // Product categories this seller trades in, e.g. ["AGRI","TEXTILE"] — same
  // codes as deals.product_type. Empty means "unspecified", not "none": a
  // seller with no categories set still matches every category filter, so
  // pre-existing sellers aren't hidden the moment this field was introduced.
  productTypes: jsonb('product_types').notNull().default([]),
  // Buyer/seller reputation, rated by inspectors on mission submission (1-5 each).
  // Sum+count rather than a stored average so it never drifts from re-computation.
  ratingSum: integer('rating_sum').notNull().default(0),
  ratingCount: integer('rating_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byName: index('contacts_name_bidx_idx').on(t.nameBidx),
}));

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  emailBidx: text('email_bidx').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  userId: uuid('user_id').notNull(),
  party: text('party').notNull(),       // 'BUYER' | 'SELLER'
  displayName: text('display_name'),
  /** PUBLIC | SECURE. Set only by a SettlX operator. New users are public. */
  mode: text('mode').notNull().default('PUBLIC'),
  /** FIAT | CRYPTO | BOTH. Chosen by the user; a secure user is CRYPTO. */
  rails: text('rails').notNull().default('CRYPTO'),
  /** As on `operators`. A customer can be issued a temporary password too. */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  /** A trader: seller on a sale, buyer on its purchase (b2b/). Set only by a SettlX operator. */
  trader: boolean('trader').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const milestones = pgTable('milestones', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  seq: integer('seq').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  pct: integer('pct').notNull(),
  state: text('state').notNull().default('PENDING'),
  claimedBy: text('claimed_by'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  disputeReason: text('dispute_reason'),
  disputedAt: timestamp('disputed_at', { withTimezone: true }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  trancheAmount: numeric('tranche_amount', { precision: 20, scale: 7 }),
  txHash: text('tx_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // Inspection terms (inspections/): set by the buyer while DRAFT, the site and
  // window by the seller (or the buyer) until the seller accepts; fixed after.
  inspectionRequired: boolean('inspection_required').notNull().default(false),
  inspectionScopes: jsonb('inspection_scopes').notNull().default([]),
  inspectionCriteria: jsonb('inspection_criteria'),     // sealed: crypto/schema-map.ts
  inspectionGoods: jsonb('inspection_goods'),           // { quantity, unit, packing, packingDetail }, sealed
  inspectionSite: jsonb('inspection_site'),             // sealed: crypto/schema-map.ts
  inspectionWindow: jsonb('inspection_window'),         // { from, to }, ISO dates
  inspectionWaivedAt: timestamp('inspection_waived_at', { withTimezone: true }),
  /** A disputed purchase milestone's state before the dispute, set back when SettlX resolves it (b2b/). */
  preDisputeState: text('pre_dispute_state'),
});

export const dealDocuments = pgTable('deal_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  filename: text('filename').notNull(),
  sha256: text('sha256').notNull(),
  uploadedBy: uuid('uploaded_by').notNull(),
  uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
});

// Country-specific overrides for generated documents, maintained by SettlX
// operators. Resolved at generation time by (docType, sellerCountry), falling
// back to a docType-wide default (countryCode = null) if no country-specific
// override exists. Lets SettlX adapt wording/fields to a new jurisdiction
// without a code change — e.g. an extra mandatory mention a given country's
// customs authority requires, or an additional labelled field.
export const documentTemplates = pgTable('document_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  docType: text('doc_type').notNull(),
  countryCode: text('country_code'),   // ISO-3166 alpha-2; null = default for this docType
  label: text('label').notNull(),
  extraClauseText: text('extra_clause_text'),      // free-text paragraph appended to the document
  extraFields: jsonb('extra_fields').notNull().default([]), // [{ label, value }]
  referenceFilename: text('reference_filename'),   // an uploaded reference document (e.g. lawyer-approved format)
  referenceSha256: text('reference_sha256'),
  referenceTextPreview: text('reference_text_preview'), // auto-extracted text, PDF uploads only; truncated
  createdBy: uuid('created_by').notNull(),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uniqDocTypeCountry: unique('document_templates_doc_type_country_key').on(t.docType, t.countryCode),
}));

// Bilateral changes to an already-accepted deal (paper trail only — does not
// touch the on-chain escrow or the state machine). Either party proposes;
// only the OTHER party can accept/reject.
export const dealAmendments = pgTable('deal_amendments', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  seq: integer('seq').notNull(),
  description: text('description').notNull(),
  proposedBy: text('proposed_by').notNull(),   // 'BUYER' | 'SELLER'
  status: text('status').notNull().default('PROPOSED'), // PROPOSED | ACCEPTED | REJECTED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
}, (t) => ({
  uniqDealSeq: unique('deal_amendments_deal_id_seq_key').on(t.dealId, t.seq),
}));

// Officially generated, hash-anchored trade documents (contract, LC, deposit
// certificate) — server-rendered PDFs, distinct from dealDocuments (which only
// anchors hashes of files the buyer keeps off-platform).
export const generatedDocuments = pgTable('generated_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  docType: text('doc_type').notNull(), // PURCHASE_CONTRACT | LETTER_OF_CREDIT | DEPOSIT_CERTIFICATE
  lang: text('lang').notNull().default('en'),
  filename: text('filename').notNull(),
  sha256: text('sha256').notNull(),
  generatedBy: uuid('generated_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sellerInvites = pgTable('seller_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  // One-way HMAC of the invite token. The token is a bearer credential that
  // lets its holder claim this seller account and set its password, so it is
  // never stored in a recoverable form — see crypto/key-service.ts tokenDigest.
  tokenDigest: text('token_digest').notNull().unique(),
  email: text('email').notNull(),
  emailBidx: text('email_bidx').notNull().unique(),
  name: text('name').notNull(),
  userId: uuid('user_id').notNull(),
  invitedBy: uuid('invited_by'),
  // The inviting buyer's mode when the invitation was sent (platform modes):
  // SECURE means the invitee waits for SettlX to make them secure.
  forMode: text('for_mode'),
  // PENDING | ACCEPTED | EXPIRED | REVOKED. A PENDING row past expires_at reads as EXPIRED (counterparties/invites.ts).
  status: text('status').notNull().default('PENDING'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Invite by email (0043): the invitee's party once registered, SELLER or BUYER.
  role: text('role').notNull().default('SELLER'),
  // The reference of the first deal naming the invitee, as the invitation email names it. Sealed (crypto/schema-map.ts).
  dealRef: text('deal_ref'),
  // When the invitation email for the current token was queued; null until the first deal names the invitee.
  emailQueuedAt: timestamp('email_queued_at', { withTimezone: true }),
  resendCount: integer('resend_count').notNull().default(0),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
  // The current token, sealed (crypto/schema-map.ts), kept only until its invitation email is queued (the email is
  // built when the first deal naming the invitee exists, long after the invite). Null once the email is queued, the
  // invitation is accepted, or it has ended; it is never read back but into the sealed outbox body.
  mailToken: text('mail_token'),
}, (t) => ({
  // The daily cap counts an inviter's invitations created in the last 24 hours.
  byInviter: index('seller_invites_invited_by_created_idx').on(t.invitedBy, t.createdAt),
}));

// The engine's outbound email queue (mail/outbox.ts). The address, subject and bodies are sealed like other
// personal data; `last_error` never holds an address. Scope is global: a row belongs to no one account.
export const outboundEmails = pgTable('outbound_emails', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').notNull(),
  toEmail: text('to_email').notNull(),
  subject: text('subject').notNull(),
  textBody: text('text_body').notNull(),
  htmlBody: text('html_body').notNull(),
  dedupeKey: text('dedupe_key').unique(),
  status: text('status').notNull().default('PENDING'), // PENDING | SENDING (claimed) | SENT | FAILED (retry) | DEAD
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// What buyer and seller signed for each step of a SecureX deal -- see
// drizzle/0024_securex_signatures.sql and securex/actions.ts.
export const securexSignatures = pgTable('securex_signatures', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  action: text('action').notNull(),
  party: text('party').notNull(),
  signature: text('signature').notNull(),
  meta: jsonb('meta'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uniqDealActionParty: unique('securex_signatures_deal_action_party_key').on(t.dealId, t.action, t.party),
}));

export const signingKeys = pgTable('signing_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectId: uuid('subject_id').notNull(),
  subjectKind: text('subject_kind').notNull(), // 'CUSTOMER' | 'OPERATOR'
  dealId: uuid('deal_id'),                      // null = account-level key
  publicKeyJwk: jsonb('public_key_jwk').notNull(),
  label: text('label'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** A SecureX deal address: set once the deal is over and its money is back in the company's account. */
  closedAt: timestamp('closed_at', { withTimezone: true }),
}, (t) => ({
  uniqSubjectDeal: unique().on(t.subjectId, t.dealId),
}));

// Field controllers ("contrôleurs"): vetted third parties who physically verify
// goods at the port. Assignment is score-based (port, product, zone, rating, trust).
// Registered second factors. See docs/Authentication-Spec.md.
//
// One row per authenticator per subject. `subjectId` is the operator id or the
// customer id — deliberately not a foreign key to either, because operators and
// customers are separate tables and a single column cannot reference both;
// `subjectKind` disambiguates.
export const authenticators = pgTable('authenticators', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectId: uuid('subject_id').notNull(),
  subjectKind: text('subject_kind').notNull(),   // 'OPERATOR' | 'CUSTOMER'
  kind: text('kind').notNull(),                  // 'WEBAUTHN' | 'TOTP'
  label: text('label'),

  // WebAuthn: the credential id, base64url. Unique across the platform because
  // a credential id must map to exactly one subject.
  credentialId: text('credential_id'),
  publicKey: text('public_key'),                 // base64url COSE key
  // Replay defence: a hardware key's counter must never go backwards. A
  // decrease means the credential has been cloned.
  counter: integer('counter').notNull().default(0),
  transports: jsonb('transports'),

  // TOTP: the shared secret, ENCRYPTED at rest under the subject's user key —
  // a plaintext secret column would make the whole second factor forgeable
  // from a database dump.
  secret: text('secret'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  // TOTP replay defence: the last code this authenticator was verified with.
  // otplib's tolerance window accepts a code for up to ~90s (previous/current/
  // next 30s step); without this, the SAME code stays valid for every login
  // attempt in that window, not just the first — so a code captured after
  // legitimate use (shoulder-surfing, a log line, a compromised proxy) can
  // open a second session before it naturally expires.
  lastCode: text('last_code'),
}, (t) => ({
  uniqCredential: uniqueIndex('authenticators_credential_id_key').on(t.credentialId),
  bySubject: index('authenticators_subject_idx').on(t.subjectId),
}));

// Single-use recovery codes, stored only as hashes.
export const recoveryCodes = pgTable('recovery_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectId: uuid('subject_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  bySubject: index('recovery_codes_subject_idx').on(t.subjectId),
}));

// Server-issued challenges for WebAuthn registration/authentication and for
// step-up. Single-use and short-lived: a challenge that can be replayed is not
// a challenge. `action` binds a step-up challenge to what it authorises, so a
// ceremony completed for one action cannot be presented for another.
export const authChallenges = pgTable('auth_challenges', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectId: uuid('subject_id'),
  challenge: text('challenge').notNull().unique(),
  purpose: text('purpose').notNull(),            // 'REGISTER' | 'LOGIN' | 'STEP_UP'
  action: text('action'),                        // canonical payload for STEP_UP
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const controllerProfiles = pgTable('controller_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().unique(),   // customers.userId (party = INSPECTOR)
  homePorts: jsonb('home_ports').notNull().default([]),      // UN/LOCODEs, e.g. ["SNDKR"]
  zones: jsonb('zones').notNull().default([]),               // ISO country codes, e.g. ["SN","GM"]
  productTypes: jsonb('product_types').notNull().default([]),// e.g. ["AGRI","TEXTILE"]
  rating: numeric('rating', { precision: 3, scale: 2 }).notNull().default('0'),   // 0.00–5.00
  trustScore: integer('trust_score').notNull().default(50),  // 0–100
  missionsCompleted: integer('missions_completed').notNull().default(0),
  missionFee: numeric('mission_fee', { precision: 20, scale: 7 }).notNull().default('150'), // USDC per mission
  status: text('status').notNull().default('ACTIVE'),        // ACTIVE | SUSPENDED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// One mission = one on-site control for one milestone of one deal.
export const inspectionMissions = pgTable('inspection_missions', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  milestoneId: uuid('milestone_id').notNull(),
  controllerId: uuid('controller_id').notNull(),  // controllerProfiles.userId
  assignmentScore: integer('assignment_score').notNull().default(0),
  status: text('status').notNull().default('ASSIGNED'), // ASSIGNED | ACCEPTED | SUBMITTED | PAID | DECLINED
  // checklist (all three must be true to validate)
  lcVerified: boolean('lc_verified').notNull().default(false),
  deliveryNoteVerified: boolean('delivery_note_verified').notNull().default(false),
  contentsMatch: boolean('contents_match').notNull().default(false),
  notes: text('notes'),
  photos: jsonb('photos').notNull().default([]),  // [{ id, filename, sha256, size, at, lat?, lng? }]
  declinedBy: jsonb('declined_by').notNull().default([]), // controller userIds who declined (excluded from reassignment)
  // buyer/seller rating given by the inspector on submission (1-5, optional)
  buyerRating: integer('buyer_rating'),
  sellerRating: integer('seller_rating'),
  // payment
  feeAmount: numeric('fee_amount', { precision: 20, scale: 7 }),
  paidTxHash: text('paid_tx_hash'),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
}, (t) => ({
  uniqMilestone: unique('inspection_missions_milestone_key').on(t.milestoneId),
}));

// Inspections ordered through Outspection (drizzle/0037_inspection_orders.sql).
// One live order per inspected milestone; `chargeSlot` gives each order of a
// milestone its own guaranty-fund charge nonce (securex/nonces.ts).
export const inspectionOrders = pgTable('inspection_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  milestoneSeq: integer('milestone_seq').notNull(),
  provider: text('provider').notNull().default('manual'),   // manual | outspection
  externalRef: text('external_ref'),                         // Outspection's request id
  status: text('status').notNull().default('REQUESTED'),
  acceptedOfferId: uuid('accepted_offer_id'),
  feeAmount: numeric('fee_amount', { precision: 20, scale: 2 }),
  chargeSlot: integer('charge_slot').notNull(),
  chargeTx: text('charge_tx'),
  // When the fund charge was last tried, and the hash of the one left in flight: what tells a charge still settling from one lost.
  chargeAttemptAt: timestamp('charge_attempt_at', { withTimezone: true }),
  chargePendingTx: text('charge_pending_tx'),
  scheduledFor: date('scheduled_for'),
  verdict: text('verdict'),                                  // PASS | CONDITIONAL | FAIL
  conditionalAcceptedAt: timestamp('conditional_accepted_at', { withTimezone: true }),
  cancellationFee: numeric('cancellation_fee', { precision: 20, scale: 2 }),
  // What a cancellation after acceptance leaves owing the buyer, paid back by
  // SettlX outside the escrow (it cannot put money back into the fund).
  refundDue: numeric('refund_due', { precision: 20, scale: 2 }),
  refundPaidAt: timestamp('refund_paid_at', { withTimezone: true }),
  refundRef: text('refund_ref'),                            // the payment's bank reference or transaction
  inviteList: jsonb('invite_list').notNull().default([]),   // API phase: inspectors the buyer invites
  reinspectionOf: uuid('reinspection_of'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  liveUniq: uniqueIndex('inspection_orders_live_uniq').on(t.dealId, t.milestoneSeq)
    .where(sql`status not in ('CLOSED', 'CANCELLED')`),
  slotUniq: unique('inspection_orders_slot_unique').on(t.dealId, t.milestoneSeq, t.chargeSlot),
  byStatus: index('inspection_orders_status_idx').on(t.status),
}));

export const inspectionOffers = pgTable('inspection_offers', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  // Denormalised from the order: it derives the per-deal key, and erasure deletes by it.
  dealId: uuid('deal_id').notNull(),
  company: text('company').notNull(),
  providerRef: text('provider_ref'),
  price: numeric('price', { precision: 20, scale: 2 }).notNull(),
  currency: text('currency').notNull(),
  includes: text('includes'),
  excludes: text('excludes'),
  proposedDate: date('proposed_date'),
  accreditation: text('accreditation'),
  rating: numeric('rating', { precision: 3, scale: 2 }),
  validUntil: date('valid_until'),
  status: text('status').notNull().default('OPEN'),          // OPEN | ACCEPTED | DECLINED | EXPIRED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byOrder: index('inspection_offers_order_idx').on(t.orderId),
}));

export const inspectionResults = pgTable('inspection_results', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  dealId: uuid('deal_id').notNull(),
  // The criterion's place in the milestone's list: rows written in one
  // transaction share created_at, so it cannot order them.
  position: integer('position').notNull(),
  criterion: text('criterion').notNull(),
  measured: text('measured').notNull(),
  limit: text('limit_value'),
  ok: boolean('ok').notNull(),
  comment: text('comment'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byOrder: index('inspection_results_order_idx').on(t.orderId),
}));

export const inspectionFiles = pgTable('inspection_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  dealId: uuid('deal_id').notNull(),
  kind: text('kind').notNull(),                              // REPORT_PDF | PHOTO | LAB_CERT | OTHER
  filename: text('filename').notNull(),
  // `<scheme>:<key>` in the private blob store (blob-store.ts), like LC documents.
  storageRef: text('storage_ref').notNull(),
  iv: text('iv').notNull(),
  authTag: text('auth_tag').notNull(),
  wrappedKey: text('wrapped_key'),                           // as lc_presented_documents.wrapped_key
  sha256: text('sha256').notNull(),                          // of the plaintext; anchored in the audit chain
  version: integer('version').notNull(),
  uploadedBy: text('uploaded_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  versionUniq: unique('inspection_files_version_unique').on(t.orderId, t.kind, t.version),
  byDeal: index('inspection_files_deal_idx').on(t.dealId),
}));

// A buyer adding to a live SecureX deal's guaranty fund (securex/top-up.ts).
// `seq` picks the TopUpBuffer nonce (securex/nonces.ts NONCE.topUp) and is
// kept across retries, so a top-up lands at most once (drizzle/0038).
export const fundTopUps = pgTable('fund_top_ups', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  seq: integer('seq').notNull(),
  amountBase: text('amount_base').notNull(),               // the token's base units
  status: text('status').notNull().default('SIGNED'),       // SIGNED | DONE | UNCONFIRMED | FAILED | VOID
  source: text('source'),                                    // DEAL_ADDRESS | ACCOUNT | TEST_MONEY | ALREADY_LANDED
  permitDeadline: bigint('permit_deadline', { mode: 'number' }).notNull(),
  permitSignature: text('permit_signature').notNull(),
  topUpSignature: text('top_up_signature').notNull(),
  // Each hot-wallet transfer sent for it, { tx, nonce, amount }, written before it is broadcast.
  hotTransfers: jsonb('hot_transfers').notNull().default(sql`'[]'::jsonb`),
  // Whoever holds the row (securex/settlement.ts TopUpHold): written by its insert and by each claim of it.
  claim: uuid('claim').notNull().defaultRandom(),
  txHash: text('tx_hash'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  seqUniq: unique('fund_top_ups_deal_seq_unique').on(t.dealId, t.seq),
  onePending: uniqueIndex('fund_top_ups_pending_uniq').on(t.dealId).where(sql`status in ('SIGNED', 'UNCONFIRMED')`),
}));

/**
 * A back-to-back pair (b2b/): the trader's sale to an end buyer and purchase from a supplier. One live link per
 * sale (any state but CANCELLED). supplierChannel: how the supplier is paid, fixed when they accept the purchase.
 */
export const dealLinks = pgTable('deal_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  saleDealId: uuid('sale_deal_id').notNull(),
  purchaseDealId: uuid('purchase_deal_id').notNull().unique('deal_links_purchase_unique'),
  traderId: uuid('trader_id').notNull(),
  state: text('state').notNull().default('LINKED'),            // LINKED | ACTIVE | CLOSED | CANCELLED
  supplierChannel: text('supplier_channel'),                    // ACCOUNT | WALLET | WIRE
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  liveSale: uniqueIndex('deal_links_live_sale_unique').on(t.saleDealId).where(sql`state <> 'CANCELLED'`),
  byTrader: index('deal_links_trader_idx').on(t.traderId),
}));

/**
 * What the supplier is owed for each released sale milestone of a pair, in the deal token's base units. DUE when the
 * sale milestone is released (the escrow paid the carve-out into the hot wallet in that release); PAID once its ledger
 * entry, withdrawal or wire order is written (b2b/supplier-pay.ts), `collectRef` the carve-out's reference.
 */
export const b2bSupplierPayouts = pgTable('b2b_supplier_payouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  linkId: uuid('link_id').notNull(),
  saleDealId: uuid('sale_deal_id').notNull(),
  purchaseDealId: uuid('purchase_deal_id').notNull(),
  seq: integer('seq').notNull(),
  amount: text('amount').notNull(),
  channel: text('channel').notNull(),                           // ACCOUNT | WALLET | WIRE
  status: text('status').notNull().default('DUE'),              // DUE | PAID
  ref: text('ref'),
  collectRef: text('collect_ref'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
}, (t) => ({
  purchaseSeq: unique('b2b_supplier_payouts_purchase_seq_unique').on(t.purchaseDealId, t.seq),
  bySale: index('b2b_supplier_payouts_sale_idx').on(t.saleDealId, t.status),
  byCollect: index('b2b_supplier_payouts_collect_idx').on(t.collectRef),
}));

export const lcPresentedDocuments = pgTable('lc_presented_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  presentationId: uuid('presentation_id').notNull(),
  // Denormalised from the presentation. Needed for two things that were both
  // impossible without it: authorising a read against the deal's parties, and
  // deriving the per-deal encryption key. The presentations table this row
  // points at is not declared in this schema, so `presentation_id` alone
  // cannot reach a deal.
  dealId: uuid('deal_id'),
  requiredDocumentId: uuid('required_document_id'),
  filename: text('filename').notNull(),
  docType: text('doc_type').notNull(),
  // storage
  //
  // `<scheme>:<key>` — `file:` (host filesystem) or `s3:` (private bucket).
  // A value with NO scheme is a legacy IPFS CID from before documents moved off
  // the public network; those are still readable through a gateway because a
  // CID cannot be unpublished, but nothing new is written there. See
  // blob-store.ts.
  storageRef: text('storage_ref').notNull(),
  iv: text('iv').notNull(),                 // base64
  authTag: text('auth_tag').notNull(),      // base64
  // The file's own key, sealed under the deal's key (doc-crypto.ts). Null: stored before, under the platform key.
  wrappedKey: text('wrapped_key'),
  sha256: text('sha256').notNull(),         // hex, plaintext hash (signed)
  // signing
  signature: text('signature'),             // base64 Ed25519 sig over presentation payload
  signerSubjectId: uuid('signer_subject_id'),
  // examination
  verdict: text('verdict').notNull().default('PENDING'), // PENDING|CONFORMING|DISCREPANT
  discrepancyNote: text('discrepancy_note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});


// KYC. A party must be verified before it can create deals — see server.ts
// requireVerified. Field model mirrors the RWA-Experts implementation so the
// two stay compatible; the automation around it (OCR, liveness) is not carried
// over, because those guess at a decision an operator records here.
export const kycSubmissions = pgTable('kyc_submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  // One live submission per user: a rejected applicant resubmits by updating
  // this row, so history lives in the audit log rather than in duplicate rows a
  // status query would have to disambiguate.
  userId: uuid('user_id').notNull().unique(),

  // NOT encrypted, deliberately — every one of these is compared or filtered.
  // `status` drives the deal-creation gate and the operator queue, `country_code`
  // is what a sanctions screen reads, and the rest are small enums randomized
  // encryption would hide nothing from. See crypto/schema-map.ts.
  status: text('status').notNull().default('PENDING'),   // PENDING | APPROVED | REJECTED
  tier: integer('tier').notNull().default(0),
  countryCode: text('country_code'),
  documentType: text('document_type'),

  // Encrypted under the subject's own user key: the most identifying data the
  // platform holds, and the reason KYC records are worth stealing.
  legalName: text('legal_name'),
  companyName: text('company_name'),
  registrationNumber: text('registration_number'),
  dateOfBirth: text('date_of_birth'),
  documentNumber: text('document_number'),
  reviewNote: text('review_note'),

  // The document itself lives in the private blob store, encrypted, as LC
  // documents do. Never IPFS — a passport scan is the last thing that should be
  // permanently retrievable by anyone who learns a hash.
  documentRef: text('document_ref'),
  documentSha256: text('document_sha256'),
  // The back of an ID card, where its MRZ is. Same treatment as the front.
  documentBackRef: text('document_back_ref'),
  documentBackSha256: text('document_back_sha256'),
  // What the server read off the document and how it compares with the
  // typed details (kyc/document-check.ts). Encrypted: it holds the name and
  // birth date as printed.
  documentCheck: text('document_check'),
  // Screening against the official sanctions lists (kyc/sanctions/).
  // Encrypted, never shown to the applicant.
  sanctionsCheck: text('sanctions_check'),
  // The selfie check (kyc/face/): one straight-on photo, stored like the
  // document, and what the server measured. Encrypted.
  selfieRef: text('selfie_ref'),
  selfieSha256: text('selfie_sha256'),
  livenessCheck: text('liveness_check'),

  // Know your business (kyc/kyb.ts). The country and LEI are compared and
  // looked up, so they stay readable; what the registry said is encrypted.
  companyCountry: text('company_country'),
  lei: text('lei'),
  registryCheck: text('registry_check'),
  ownersDeclaredAt: timestamp('owners_declared_at', { withTimezone: true }),

  reviewedBy: text('reviewed_by'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byStatus: index('kyc_submissions_status_idx').on(t.status),
}));

/**
 * A company's documents for KYB (kyc/kyb.ts): registry extract, articles,
 * ownership register. One of each kind; a new upload replaces the old.
 * The files are sealed and stored exactly like identity documents.
 */
export const kybDocuments = pgTable('kyb_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  submissionId: uuid('submission_id').notNull().references(() => kycSubmissions.id, { onDelete: 'cascade' }),
  // The applicant: their key seals the file.
  userId: uuid('user_id').notNull(),
  kind: text('kind').notNull(),
  documentRef: text('document_ref').notNull(),
  documentSha256: text('document_sha256').notNull(),
  uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  oneOfEachKind: unique('kyb_documents_submission_kind_unique').on(t.submissionId, t.kind),
}));

/**
 * A company's beneficial owners and directors (kyc/kyb.ts), each with an
 * identity document. Encrypted under the applicant's key, like the
 * applicant's own details; `nationality` stays readable because the
 * screening compares it.
 */
export const kybPeople = pgTable('kyb_people', {
  id: uuid('id').primaryKey().defaultRandom(),
  submissionId: uuid('submission_id').notNull().references(() => kycSubmissions.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull(),
  isOwner: boolean('is_owner').notNull().default(false),
  isDirector: boolean('is_director').notNull().default(false),
  sharePct: numeric('share_pct', { precision: 5, scale: 2 }),
  legalName: text('legal_name'),
  dateOfBirth: text('date_of_birth'),
  nationality: text('nationality'),
  documentType: text('document_type'),
  documentNumber: text('document_number'),
  documentRef: text('document_ref'),
  documentSha256: text('document_sha256'),
  documentBackRef: text('document_back_ref'),
  documentBackSha256: text('document_back_sha256'),
  documentCheck: text('document_check'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  bySubmission: index('kyb_people_submission_idx').on(t.submissionId),
}));

/**
 * Politically exposed persons from OpenSanctions (kyc/pep/). Loaded into a
 * staging table and swapped in whole on each refresh; written and read with
 * raw SQL only.
 */
export const pepEntries = pgTable('pep_entries', {
  ref: text('ref').primaryKey(),
  names: text('names').array().notNull(),
  birthYears: integer('birth_years').array().notNull().default(sql`'{}'`),
  countries: text('countries').array().notNull().default(sql`'{}'`),
  positions: text('positions').notNull().default(''),
  keys: text('keys').array().notNull(),
});

export const pepMeta = pgTable('pep_meta', {
  id: integer('id').primaryKey(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }),
  etag: text('etag'),
  entries: integer('entries').notNull().default(0),
});

/**
 * One key vault per user: the passphrase-wrapped vault secret, plus the three
 * recovery shares.
 *
 * **Nothing here is secret on its own, and that is the design rather than a
 * happy accident.** `wrapped` is AES-GCM under a key derived from a passphrase
 * the server never sees. Each share is ECIES-wrapped to one holder's public
 * key, and no holder's private key is in this database. A full dump of this
 * table opens nothing.
 *
 * The shares sit in one row deliberately. What keeps them apart is the keys,
 * not the storage: splitting the rows across tables or databases would look
 * like defence in depth and provide none, because a reader of any of it still
 * cannot decrypt a single share.
 *
 * `user_id` is unique: a second vault for one user would silently orphan every
 * deal key derived from the first.
 */
export const userVaults = pgTable('user_vaults', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().unique(),
  /** The WrappedVault blob from @settlx/shared: { v, salt, iv, sealed }. */
  wrapped: jsonb('wrapped').notNull(),
  /** base64 ECIES-wrapped Shamir shares, keyed by holder. */
  shares: jsonb('shares').notNull(),
  /** Commitment per share, in VAULT_HOLDERS order. Checked before combining. */
  commitments: jsonb('commitments').notNull(),
  /**
   * The vault's account-level address (`accountSalt`), derived in the browser at creation. Public; what
   * vault-recover checks a recovered secret against. Null for vaults from before 2026-12-14.
   */
  accountAddress: text('account_address'),
  /**
   * Bumped on every passphrase change. A client holding a stale `wrapped`
   * blob would keep trying an old passphrase and be told it is wrong; this
   * lets it notice the vault moved instead.
   */
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A declared intention to bring value onto SecureX from a public chain.
 *
 * A deposit arriving on an origin chain carries an `accountRef` and nothing
 * else -- the escrow contract is never told who anybody is, deliberately,
 * because the chain should not carry identity. This is what maps that
 * reference back to an account. Without a row here the watcher sees a real
 * payment it cannot place, and its only correct response is to stop and wait.
 *
 * It does NOT authorise a mint. A confirmed deposit on the origin chain does
 * that, and nothing else: an intent with no payment behind it credits nobody,
 * and a user who declares 1000 and sends 900 is credited 900. The collateral
 * is what is real; the declaration is a statement of plan and a record of the
 * quote they were shown.
 */
export const depositIntents = pgTable('deposit_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  /**
   * The opaque handle the depositor puts on chain.
   *
   * Unique, and random rather than derived from the user id: a reference
   * anyone could compute from an account would let an observer of the public
   * chain link every deposit to one customer, which is the privacy this
   * handle exists to provide.
   */
  accountRef: text('account_ref').notNull().unique(),
  /** The Issuer's bucket key for the origin chain. Decides where the
   *  collateral sits, and therefore where it can later be withdrawn. */
  origin: text('origin').notNull(),
  currency: text('currency').notNull(),
  declaredAmount: numeric('declared_amount', { precision: 38, scale: 6 }).notNull(),
  quotedFee: numeric('quoted_fee', { precision: 38, scale: 6 }).notNull(),
  quotedNet: numeric('quoted_net', { precision: 38, scale: 6 }).notNull(),
  /**
   * AWAITING -> CREDITED, or AWAITING -> EXPIRED.
   *
   * EXPIRED closes the quote, not the reference. A payment arriving after
   * expiry is still that user's money and is still credited.
   */
  status: text('status').notNull().default('AWAITING'),
  creditedAmount: numeric('credited_amount', { precision: 38, scale: 6 }),
  /** The origin chain's own identifier for the payment that credited this. */
  depositRef: text('deposit_ref'),
  creditedAt: timestamp('credited_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** The deal this deposit funds, when it was opened from one. */
  dealId: uuid('deal_id'),
  /** The SecureX address the mint goes to: the buyer's deal address. */
  recipient: text('recipient'),
  /** Which rail: 'stellar-testnet'. */
  network: text('network'),
  /** How far the watcher has read this deposit account's payments. */
  cursor: text('cursor'),
  /** The loan this deposit repays: minted to the lender wallet, never credited to an account (deal loans). */
  loanId: uuid('loan_id'),
}, (t) => ({
  byAccountRef: index('deposit_intents_account_ref_idx').on(t.accountRef),
  byUserStatus: index('deposit_intents_user_status_idx').on(t.userId, t.status),
  byDeal: index('deposit_intents_deal_idx').on(t.dealId),
  byLoan: index('deposit_intents_loan_idx').on(t.loanId),
}));

/**
 * One payment credited to a deposit, and whether its money has been swept.
 * Unique on the payment's reference, as the Issuer's mint is.
 */
export const railDepositCredits = pgTable('rail_deposit_credits', {
  id: uuid('id').primaryKey().defaultRandom(),
  intentId: uuid('intent_id').notNull(),
  depositRef: text('deposit_ref').notNull().unique(),
  /** Base units: what arrived, the 0.2% fee, what was minted. */
  gross: text('gross').notNull(),
  fee: text('fee').notNull(),
  net: text('net').notNull(),
  mintTx: text('mint_tx'),
  sweepTx: text('sweep_tx'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byIntent: index('rail_deposit_credits_intent_idx').on(t.intentId),
}));

/**
 * Each erasable deal's own secret, which its encryption key is derived from
 * together with the root key (see crypto/key-service.ts). Erasing the deal
 * nulls the secret and records when: the key can never be derived again.
 */
export const dealSecrets = pgTable('deal_secrets', {
  dealId: uuid('deal_id').primaryKey(),
  secret: text('secret'),
  erasedAt: timestamp('erased_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The wallets a rail's reserves are spread over: capped, 2-of-3, delayed, and
 * rotated to fresh ones every month (see rails/reserves/).
 * ANNOUNCED -> ACTIVE -> ROTATING (its replacement exists) -> RETIRED (empty).
 * QUARANTINED: built with a stamped pair that is not SettlX's (the multisig
 * changed the keys); in no plan, left for a human (rails/reserves/runner.ts).
 */
export const railVaults = pgTable('rail_vaults', {
  id: uuid('id').primaryKey().defaultRandom(),
  network: text('network').notNull(),
  address: text('address').notNull(),
  /** The three owner addresses / public keys; two sign a transfer out. */
  owners: jsonb('owners').notNull(),
  status: text('status').notNull(),
  /** When the vault may receive and send: after the registry's delay. */
  activeAt: timestamp('active_at', { withTimezone: true }).notNull(),
  /** The vault this one replaces in a rotation. */
  replaces: uuid('replaces'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
});

/**
 * The deal-engine's own owner key (owner 0) of each vault, encrypted under
 * the platform's global key. Owners 1 and 2 (co-signer, cold) are never
 * stored here. Pre-v2 vaults had three rows each; migrate-custody-v2.ts
 * removes them.
 */
export const railVaultKeys = pgTable('rail_vault_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  vaultId: uuid('vault_id').notNull(),
  owner: text('owner').notNull(),
  secret: text('secret').notNull(),
});

/**
 * A transfer out of a vault: proposed with two owner signatures, runnable
 * after the delay, cancellable by one owner until then.
 * PROPOSED -> EXECUTED | CANCELLED (FAILED when it could not be proposed).
 */
export const railVaultMoves = pgTable('rail_vault_moves', {
  id: uuid('id').primaryKey().defaultRandom(),
  network: text('network').notNull(),
  fromVault: uuid('from_vault').notNull(),
  toAddress: text('to_address').notNull(),
  toVault: uuid('to_vault'),
  amount: text('amount').notNull(),
  /** REFILL (to the payout wallet) | ROTATION (to its replacement) | SPREAD (to another vault). */
  reason: text('reason').notNull(),
  status: text('status').notNull(),
  readyAt: timestamp('ready_at', { withTimezone: true }).notNull(),
  /** The transfer's salt or memo: what makes it once-only on the chain. */
  ref: text('ref').notNull(),
  /** Stellar: the pre-signed transaction, valid only after the delay. */
  signed: text('signed'),
  proposeTx: text('propose_tx'),
  executeTx: text('execute_tx'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * What anti-money-laundering rules require be kept about a deal, kept APART
 * from the deal: the parties and their verified identities, the amounts and
 * dates, the goods and the countries they travel between, the screening
 * results, and every transaction on every chain with its addresses.
 *
 * Encrypted under the compliance key (its own root, and this record's own
 * secret), readable only by compliance, every read logged. Kept until
 * `retainUntil`, then destroyed verifiably: the secret is deleted, so the
 * record can never be decrypted again. Erasing a deal never touches it.
 */
export const complianceRecords = pgTable('compliance_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull().unique(),
  secret: text('secret'),
  payload: text('payload'),
  version: integer('version').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  retainUntil: timestamp('retain_until', { withTimezone: true }),
  destroyedAt: timestamp('destroyed_at', { withTimezone: true }),
});

/** Every read of a compliance record: who, why, when. */
export const complianceAccess = pgTable('compliance_access', {
  id: uuid('id').primaryKey().defaultRandom(),
  recordId: uuid('record_id').notNull(),
  dealId: uuid('deal_id').notNull(),
  actor: text('actor').notNull(),
  reason: text('reason').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

/** How far a rail's watcher has read a chain, and the hash it saw there (to catch a reorg). */
export const railCursors = pgTable('rail_cursors', {
  name: text('name').primaryKey(),
  block: integer('block').notNull(),
  hash: text('hash').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The Bitcoin rail (migration 0045; rails/bitcoin/). Its watcher's cursor is a
 * `rail_cursors` row named `bitcoin:<network>`.
 *
 * A deposit's Taproot address, reserved before it is shown (open-deposit.ts):
 * the address is unique, and so is its derivation index per network, because
 * two deposit ids can draw the same index; the attempt that found a free one
 * is kept, so the spending key re-derives from the row. Keyed by the deposit
 * (deposit_intents.id), which the routes create after the address exists.
 */
export const bitcoinDepositAddresses = pgTable('bitcoin_deposit_addresses', {
  depositId: uuid('deposit_id').primaryKey(),
  network: text('network').notNull(),
  address: text('address').notNull().unique(),
  derivationIndex: integer('derivation_index').notNull(),
  attempt: integer('attempt').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** When the deposit watcher last read its history: older addresses are read round-robin, least recent first. */
  lastReadAt: timestamp('last_read_at', { withTimezone: true }),
  /** When it last tried, read or not: the round-robin order, so an address that keeps failing goes to the back. */
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
}, (t) => ({
  indexUniq: unique('bitcoin_deposit_addresses_network_index_unique').on(t.network, t.derivationIndex),
  byOpened: index('bitcoin_deposit_addresses_opened_idx').on(t.network, t.createdAt),
}));

/**
 * One output paying a Bitcoin deposit address, and where its credit stands
 * (rails/bitcoin/deposits.ts: PENDING, HELD, DUST, EXPIRED_INTENT, MINTING,
 * CREDITED, REORGED_AFTER_CREDIT). Unique on the deposit reference, as the
 * Issuer's mint is, and on the outpoint. A credited row keeps its txid and
 * block hash (D6); the minted amount's books are the rail_deposit_credits row.
 */
export const bitcoinDepositCredits = pgTable('bitcoin_deposit_credits', {
  id: uuid('id').primaryKey().defaultRandom(),
  network: text('network').notNull(),
  depositRef: text('deposit_ref').notNull().unique(),
  depositId: uuid('deposit_id'),
  intentId: uuid('intent_id'),
  address: text('address').notNull(),
  txid: text('txid').notNull(),
  vout: integer('vout').notNull(),
  sats: bigint('sats', { mode: 'bigint' }).notNull(),
  state: text('state').notNull().default('PENDING'),
  blockHash: text('block_hash'),
  blockHeight: integer('block_height'),
  lastSeenTip: integer('last_seen_tip').notNull(),
  recipient: text('recipient'),
  mintTx: text('mint_tx'),
  /** The sweep that spends it into the treasury, once one is planned. */
  sweepId: uuid('sweep_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  outpointUniq: unique('bitcoin_deposit_credits_outpoint_unique').on(t.network, t.txid, t.vout),
  byState: index('bitcoin_deposit_credits_state_idx').on(t.network, t.state),
  bySweep: index('bitcoin_deposit_credits_sweep_idx').on(t.sweepId),
  byDeposit: index('bitcoin_deposit_credits_deposit_idx').on(t.depositId),
}));

/**
 * A sweep of credited deposits into the treasury (rails/bitcoin/sweep.ts):
 * PLANNED -> BROADCAST -> CONFIRMED. The signed transaction and its txid are
 * written before it is broadcast; at most one per network is open.
 */
export const bitcoinSweeps = pgTable('bitcoin_sweeps', {
  id: uuid('id').primaryKey(),
  network: text('network').notNull(),
  txid: text('txid').notNull().unique(),
  rawTx: text('raw_tx').notNull(),
  /** The outputs it spends: [{ depositRef, txid, vout, sats }], sats as decimal strings. */
  inputs: jsonb('inputs').notNull(),
  amountSats: bigint('amount_sats', { mode: 'bigint' }).notNull(),
  feeSats: bigint('fee_sats', { mode: 'bigint' }).notNull(),
  state: text('state').notNull().default('PLANNED'),
  /** Where a CONFIRMED one was last seen in the best chain (0047); null before, and once it has left it. */
  blockHash: text('block_hash'),
  blockHeight: integer('block_height'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  oneOpen: uniqueIndex('bitcoin_sweeps_one_open').on(t.network).where(sql`state IN ('PLANNED', 'BROADCAST')`),
}));

/**
 * A Bitcoin withdrawal's payment (rails/bitcoin/payments.ts, design D8), one per
 * redemption reference: PLANNED -> SIGNED -> BROADCAST -> CONFIRMED, with
 * REORGED_AFTER_PAY (a confirmed one left the best chain: raised, never paid
 * again), ABANDONED (an operator, only while never signed) and
 * ABANDONED_CONFLICTED (an operator, only on the chain's proof that no version
 * can ever confirm). The signed
 * transaction and its txid are written before any broadcast; a replacement by
 * fee keeps every earlier version in `replaced`, any of which confirming is the
 * payment. `version` is bumped by every write: the compare-and-set key.
 */
export const bitcoinPayments = pgTable('bitcoin_payments', {
  id: uuid('id').primaryKey(),
  network: text('network').notNull(),
  redemptionRef: text('redemption_ref').notNull().unique(),
  withdrawalId: text('withdrawal_id').notNull(),
  destination: text('destination').notNull(),
  netSats: bigint('net_sats', { mode: 'bigint' }).notNull(),
  /** The most it may spend on miners, first or by replacement: the quoted miner fee, and platform_fee_sats above it. */
  ceilingSats: bigint('ceiling_sats', { mode: 'bigint' }).notNull(),
  /** What of the ceiling is the platform's to pay, above the quote (0047); 0 but for a payout its quote alone cannot carry. */
  platformSats: bigint('platform_fee_sats', { mode: 'bigint' }).notNull().default(sql`0`),
  /** The treasury outputs it spends: [{ txid, vout, sats }], sats as decimal strings; the same in every version. */
  inputs: jsonb('inputs').notNull(),
  changeSats: bigint('change_sats', { mode: 'bigint' }).notNull(),
  feeSats: bigint('fee_sats', { mode: 'bigint' }).notNull(),
  /** The current version's rate, milli-sat/vB. */
  feeRateMilli: bigint('fee_rate_milli', { mode: 'bigint' }).notNull(),
  txid: text('txid'),
  rawTx: text('raw_tx'),
  /** Earlier versions replaced by fee: [{ txid, rawTx, feeSats }], oldest first. */
  replaced: jsonb('replaced').notNull().default([]),
  state: text('state').notNull().default('PLANNED'),
  version: integer('version').notNull().default(0),
  broadcastAt: timestamp('broadcast_at', { withTimezone: true }),
  confirmedTxid: text('confirmed_txid'),
  blockHash: text('block_hash'),
  blockHeight: integer('block_height'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byState: index('bitcoin_payments_state_idx').on(t.network, t.state),
}));

/** A treasury output claimed by a payment: unique per outpoint, so no two payments ever spend one; released only when it is ABANDONED or ABANDONED_CONFLICTED. */
export const bitcoinPaymentClaims = pgTable('bitcoin_payment_claims', {
  network: text('network').notNull(),
  txid: text('txid').notNull(),
  vout: integer('vout').notNull(),
  paymentId: uuid('payment_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ name: 'bitcoin_payment_claims_pkey', columns: [t.network, t.txid, t.vout] }),
  byPayment: index('bitcoin_payment_claims_payment_idx').on(t.paymentId),
}));

/**
 * A withdrawal from a SecureX deal address to another chain.
 * REQUESTED -> BURNED -> PAID, or -> FAILED before anything was burned.
 * A public deal's payout or refund (purpose PUBLIC_*) is HELD instead of
 * FAILED or STUCK, and retried (rails/withdrawals.ts).
 */
export const securexWithdrawals = pgTable('securex_withdrawals', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Null for a withdrawal from the company's SecureX account (burned from the hot wallet). */
  dealId: uuid('deal_id'),
  userId: uuid('user_id').notNull(),
  party: text('party').notNull(),
  holder: text('holder').notNull(),
  network: text('network').notNull(),
  destination: text('destination').notNull(),
  /** Base units: burned on SecureX, the 0.2% fee, paid out. */
  gross: text('gross').notNull(),
  fee: text('fee').notNull(),
  net: text('net').notNull(),
  redemptionRef: text('redemption_ref').notNull().unique(),
  permitDeadline: text('permit_deadline').notNull(),
  permitSignature: text('permit_signature').notNull(),
  /** The holder's signature over where the money goes. */
  intentSignature: text('intent_signature').notNull(),
  /** EVM only: the nonce the payout contract's reference is built from. */
  payoutNonce: text('payout_nonce'),
  /** The legs of one withdrawal split across rails share a batch... */
  batchId: uuid('batch_id'),
  /** ...and one permit, for their total. Null: the permit is for this leg alone. */
  permitValue: text('permit_value'),
  status: text('status').notNull().default('REQUESTED'),
  /** Failed payout attempts; STUCK after enough (rails/withdrawals.ts). */
  attempts: integer('attempts').notNull().default(0),
  burnTx: text('burn_tx'),
  payTx: text('pay_tx'),
  error: text('error'),
  /**
   * ACCOUNT, or PUBLIC_PAYOUT / PUBLIC_REFUND: a public deal paying a party's stamped wallet (rails/public-payouts.ts),
   * or B2B_SUPPLIER: a back-to-back supplier's share of a sale's tranche, on the purchase deal (b2b/writers.ts).
   */
  purpose: text('purpose').notNull().default('ACCOUNT'),
  /** PUBLIC_PAYOUT: the latest milestone released when it was collected; B2B_SUPPLIER: the milestone it pays for. */
  milestoneSeq: integer('milestone_seq'),
  /** PUBLIC_REFUND: OVERPAYMENT, BUFFER or REFUND, best effort from the escrow's state when collected; else null. */
  reason: text('reason'),
  /**
   * PUBLIC_*: the transfer that collected it from the deal address (`tx:logIndex`), one row each; B2B_SUPPLIER: the
   * carve-out's reference (b2b/carve-out.ts carveOutRef), one per supplier row.
   */
  collectRef: text('collect_ref').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byDeal: index('securex_withdrawals_deal_idx').on(t.dealId),
  byStatus: index('securex_withdrawals_status_idx').on(t.status),
}));

/**
 * A company's SecureX account: its balance is the sum of these rows; the money
 * itself is in the platform's SecureX hot wallet. Every movement is here once:
 * (kind, ref) is unique. Amounts in money, signed (credits positive).
 * See docs/superpowers/plans/2026-10-27-securex-accounts.md.
 */
export const accountEntries = pgTable('account_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  /** DEPOSIT, DEAL_FUND, DEAL_TOPUP, DEAL_TOPUP_REVERSED, DEAL_RETURN, WITHDRAW, WITHDRAW_REVERSED, DEVNET_TOPUP, LOAN_REPAY (and B2B_SUPPLIER, back-to-back). */
  kind: text('kind').notNull(),
  amount: numeric('amount', { precision: 38, scale: 6 }).notNull(),
  currency: text('currency').notNull().default('USDC'),
  ref: text('ref').notNull(),
  dealId: uuid('deal_id'),
  network: text('network'),
  tx: text('tx'),
  /** A DEAL_FUND entry's hot-wallet transfer nonce, written with `tx` before it is broadcast (accounts/deal-fund.ts; migration 0041). */
  txNonce: integer('tx_nonce'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  kindRef: uniqueIndex('account_entries_kind_ref_unique').on(t.kind, t.ref),
  byUser: index('account_entries_user_idx').on(t.userId),
  byDeal: index('account_entries_deal_idx').on(t.dealId),
}));

/** Deal loans: SettlX lends part of a crypto deal's price from its lender wallet (see drizzle/0040_deal_loans.sql). */
export const dealLoans = pgTable('deal_loans', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  requestedAmount: text('requested_amount').notNull(),
  principal: text('principal'),
  aprBps: integer('apr_bps'),
  termDays: integer('term_days').notNull(),
  status: text('status').notNull().default('REQUESTED'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  offeredAt: timestamp('offered_at', { withTimezone: true }),
  offeredBy: uuid('offered_by'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  disbursedAt: timestamp('disbursed_at', { withTimezone: true }),
  dueAt: timestamp('due_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  disburseTx: text('disburse_tx'),
  disburseNonce: integer('disburse_nonce'),
  /** Once disburse_tx is read paying the buyer's deal address (its receipt): returns repay the loan without reading the chain again. */
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  note: text('note'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  oneLive: uniqueIndex('deal_loans_live_uniq').on(t.dealId).where(sql`status NOT IN ('DECLINED', 'CANCELLED')`),
  byBorrower: index('deal_loans_borrower_idx').on(t.borrowerId),
  byStatus: index('deal_loans_status_idx').on(t.status),
}));

/** Each repayment of a deal loan, interest first. */
export const loanRepayments = pgTable('loan_repayments', {
  id: uuid('id').primaryKey().defaultRandom(),
  loanId: uuid('loan_id').notNull().references(() => dealLoans.id),
  amount: text('amount').notNull(),
  interestPart: text('interest_part').notNull(),
  principalPart: text('principal_part').notNull(),
  excess: text('excess').notNull().default('0'),
  source: text('source').notNull(),          // ACCOUNT | DEAL_RETURN | DEPOSIT | PUBLIC_RETURN
  ref: text('ref').notNull(),
  transfer: text('transfer').notNull().default('QUEUED'), // QUEUED | SENDING | DONE | NONE
  tx: text('tx'),
  txNonce: integer('tx_nonce'),
  claim: uuid('claim'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  refUniq: unique('loan_repayments_ref_unique').on(t.ref),
  byLoan: index('loan_repayments_loan_idx').on(t.loanId),
  // The transfers the loans pass still has to send (migration 0040).
  toTransfer: index('loan_repayments_transfer_idx').on(t.transfer).where(sql`transfer IN ('QUEUED', 'SENDING')`),
}));
