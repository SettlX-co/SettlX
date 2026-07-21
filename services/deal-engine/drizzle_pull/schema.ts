import { pgTable, bigserial, uuid, text, jsonb, timestamp, unique, boolean, integer, check, numeric, uniqueIndex } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"



export const auditEvents = pgTable("audit_events", {
	id: bigserial({ mode: "bigint" }).primaryKey().notNull(),
	dealId: uuid("deal_id"),
	actor: text().notNull(),
	eventType: text("event_type").notNull(),
	payload: jsonb().notNull(),
	prevHash: text("prev_hash"),
	thisHash: text("this_hash").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const withdrawalDestinations = pgTable("withdrawal_destinations", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	address: text().notNull(),
	label: text(),
	verified: boolean().default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("withdrawal_destinations_user_id_address_key").on(table.userId, table.address),
]);

export const sellerInvites = pgTable("seller_invites", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	token: text().notNull(),
	email: text().notNull(),
	name: text().notNull(),
	userId: uuid("user_id").notNull(),
	invitedBy: uuid("invited_by"),
	status: text().default('PENDING').notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("seller_invites_token_key").on(table.token),
]);

export const releaseProposals = pgTable("release_proposals", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dealId: uuid("deal_id").notNull(),
	kind: text().notNull(),
	status: text().default('PROPOSED').notNull(),
	threshold: integer().default(2).notNull(),
	approvals: jsonb().default([]).notNull(),
	txHash: text("tx_hash"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	milestoneId: uuid("milestone_id"),
}, (table) => [
	unique("release_proposals_deal_id_kind_key").on(table.dealId, table.kind),
]);

export const deals = pgTable("deals", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	reference: text().notNull(),
	buyerId: uuid("buyer_id"),
	sellerId: uuid("seller_id"),
	corridor: text(),
	assetDescription: text("asset_description"),
	fundingCurrency: text("funding_currency").notNull(),
	payoutCurrency: text("payout_currency").notNull(),
	fxMode: text("fx_mode").default('NONE').notNull(),
	maxSlippageBps: integer("max_slippage_bps").default(50).notNull(),
	totalAmount: numeric("total_amount", { precision: 20, scale:  2 }).notNull(),
	partialPct: numeric("partial_pct", { precision: 5, scale:  2 }).default('0').notNull(),
	feeBps: integer("fee_bps").notNull(),
	state: text().default('DRAFT').notNull(),
	escrowAddress: text("escrow_address"),
	context: jsonb().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	feeAmount: numeric("fee_amount", { precision: 20, scale:  7 }),
	feePayer: text("fee_payer").default('BUYER'),
	fundedAmount: numeric("funded_amount", { precision: 20, scale:  7 }),
	escrowContractId: text("escrow_contract_id"),
	refundDeadline: timestamp("refund_deadline", { withTimezone: true, mode: 'string' }),
	inspectorId: uuid("inspector_id"),
	timelockWindowSecs: integer("timelock_window_secs").default(2592000).notNull(),
	proposedAt: timestamp("proposed_at", { withTimezone: true, mode: 'string' }),
	sellerAcceptedAt: timestamp("seller_accepted_at", { withTimezone: true, mode: 'string' }),
	lcMode: boolean("lc_mode").default(false).notNull(),
}, (table) => [
	unique("deals_reference_unique").on(table.reference),
	check("deals_fee_payer_check", sql`fee_payer = ANY (ARRAY['BUYER'::text, 'SELLER'::text, 'SPLIT'::text])`),
]);

export const userWallets = pgTable("user_wallets", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	publicKey: text("public_key").notNull(),
	usdcTrustline: boolean("usdc_trustline").default(false).notNull(),
	eurcTrustline: boolean("eurc_trustline").default(false).notNull(),
	masterKeyDisabled: boolean("master_key_disabled").default(false).notNull(),
	status: text().default('PROVISIONING').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("user_wallets_user_id_key").on(table.userId),
	unique("user_wallets_public_key_key").on(table.publicKey),
]);

export const operators = pgTable("operators", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	email: text().notNull(),
	passwordHash: text("password_hash").notNull(),
	institution: text().notNull(),
	displayName: text("display_name"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("operators_email_key").on(table.email),
]);

export const signingKeys = pgTable("signing_keys", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	subjectId: uuid("subject_id").notNull(),
	subjectKind: text("subject_kind").notNull(),
	dealId: uuid("deal_id"),
	publicKeyJwk: jsonb("public_key_jwk").notNull(),
	label: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("signing_keys_acct_uniq").using("btree", table.subjectId.asc().nullsLast().op("uuid_ops")).where(sql`(deal_id IS NULL)`),
	unique("signing_keys_subject_deal_uniq").on(table.subjectId, table.dealId),
]);

export const contacts = pgTable("contacts", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	userId: uuid("user_id").notNull(),
	name: text().notNull(),
	role: text().default('BOTH').notNull(),
	publicKey: text("public_key").notNull(),
	country: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("contacts_user_id_key").on(table.userId),
	unique("contacts_name_key").on(table.name),
]);

export const customers = pgTable("customers", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	email: text().notNull(),
	passwordHash: text("password_hash").notNull(),
	userId: uuid("user_id").notNull(),
	party: text().notNull(),
	displayName: text("display_name"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("customers_email_key").on(table.email),
]);

export const lcPresentedDocuments = pgTable("lc_presented_documents", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	presentationId: uuid("presentation_id").notNull(),
	requiredDocumentId: uuid("required_document_id"),
	filename: text().notNull(),
	docType: text("doc_type").notNull(),
	cid: text().notNull(),
	iv: text().notNull(),
	authTag: text("auth_tag").notNull(),
	sha256: text().notNull(),
	signature: text(),
	signerSubjectId: uuid("signer_subject_id"),
	verdict: text().default('PENDING').notNull(),
	discrepancyNote: text("discrepancy_note"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const milestones = pgTable("milestones", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dealId: uuid("deal_id").notNull(),
	seq: integer().notNull(),
	title: text().notNull(),
	description: text(),
	pct: integer().notNull(),
	state: text().default('PENDING').notNull(),
	claimedBy: text("claimed_by"),
	claimedAt: timestamp("claimed_at", { withTimezone: true, mode: 'string' }),
	acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: 'string' }),
	disputeReason: text("dispute_reason"),
	trancheAmount: numeric("tranche_amount", { precision: 20, scale:  7 }),
	txHash: text("tx_hash"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("milestones_deal_id_seq_key").on(table.dealId, table.seq),
]);

export const dealDocuments = pgTable("deal_documents", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dealId: uuid("deal_id").notNull(),
	filename: text().notNull(),
	sha256: text().notNull(),
	uploadedBy: uuid("uploaded_by").notNull(),
	uploadedAt: timestamp("uploaded_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});
