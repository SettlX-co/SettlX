import { eq, and, or, asc, desc, isNull, isNotNull, ilike, sql, inArray } from 'drizzle-orm';
import { db, schema } from './db/client';
import { transition, DealState, DealEvent, DealContext } from '@settlx/shared';
import { computeHash } from './audit';
import { randomBytes, randomUUID } from 'node:crypto';

export class DealRepository {
  async create(input: {
    reference: string;
    buyerId: string;
    sellerId: string;
    fundingCurrency: string;
    payoutCurrency: string;
    totalAmount: string;
    feeBps: number;
    feeAmount?: string;
    feePayer?: string;
    fundedAmount?: string;
    context: DealContext;
    refundDeadline?: Date;
    lcMode?: boolean;
    assetDescription?: string;
    productType?: string;
    destinationPort?: string;
    buyerCountry?: string;
    sellerCountry?: string;
    governingLawCountry?: string;
    incoterm?: string;
    fundingMethod?: string;
    payoutMethod?: string;
    bufferAmount?: string;
  }) {
    const fxMode = input.fundingCurrency === input.payoutCurrency ? 'NONE' : 'PATH_PAYMENT';
    const [deal] = await db.insert(schema.deals).values({
      reference: input.reference,
      buyerId: input.buyerId,
      sellerId: input.sellerId,
      fundingCurrency: input.fundingCurrency,
      payoutCurrency: input.payoutCurrency,
      fxMode,
      totalAmount: input.totalAmount,
      feeBps: input.feeBps,
      feeAmount: input.feeAmount,
      feePayer: input.feePayer ?? 'BUYER',
      fundingMethod: input.fundingMethod ?? 'CRYPTO',
      payoutMethod: input.payoutMethod ?? 'CRYPTO',
      bufferAmount: input.bufferAmount,
      fundedAmount: input.fundedAmount,
      state: 'DRAFT',
      lcMode: input.lcMode ?? false,
      assetDescription: input.assetDescription,
      productType: input.productType,
      destinationPort: input.destinationPort,
      buyerCountry: input.buyerCountry,
      sellerCountry: input.sellerCountry,
      governingLawCountry: input.governingLawCountry,
      incoterm: input.incoterm,
      context: input.context,
      refundDeadline: input.refundDeadline,
    }).returning();
    await this.writeAudit(deal.id, 'system', 'DEAL_CREATED', {
      reference: input.reference,
      totalAmount: input.totalAmount,
      feeAmount: input.feeAmount,
      fundedAmount: input.fundedAmount,
      feePayer: input.feePayer ?? 'BUYER',
    });
    return deal;
  }

  async get(id: string) {
    const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, id));
    return deal;
  }

  // Apply an event: validate via the state machine, persist, audit — atomically.
  async apply(id: string, event: DealEvent, actor = 'system') {
    return await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, id));
      if (!deal) throw new Error(`Deal ${id} not found`);

      const next: DealState = transition(deal.state as DealState, event, deal.context as DealContext);

      await tx.update(schema.deals)
        .set({ state: next, updatedAt: new Date() })
        .where(eq(schema.deals.id, id));

      // chained audit, inside the same tx
      const [last] = await tx.select().from(schema.auditEvents)
        .where(eq(schema.auditEvents.dealId, id))
        .orderBy(desc(schema.auditEvents.id)) 
        .limit(1);
      const prevHash = last?.thisHash ?? null;
      const payload = { event, from: deal.state, to: next };
      const thisHash = computeHash({ dealId: id, actor, eventType: 'STATE_TRANSITION', payload, prevHash });
      await tx.insert(schema.auditEvents).values({
        dealId: id, actor, eventType: 'STATE_TRANSITION', payload, prevHash, thisHash,
      });

      return { ...deal, state: next };
    });
  }

  async recordFxSwap(id: string, fx: {
    swapTxHash: string;
    rate: number;
    fundingCurrency: string;
    payoutCurrency: string;
    invoiceFunding: string;   // invoice in funding ccy (e.g. "100.00" EURC)
    payoutAmount: string;     // converted amount in payout ccy (e.g. "110.0000000" USDC)
    feeTxHash?: string;
    feeCollected?: string;    // fee in funding ccy
    sourceMax?: string;       // sendMax cap on the swap
  }) {
    await this.writeAudit(id, 'settlement', 'FX_SWAP', {
      ...fx,
      explorer: `https://stellar.expert/explorer/testnet/tx/${fx.swapTxHash}`,
    });
  }

  async recordRefund(id: string, refund: {
    txHash: string;
    amount: string;
    currency: string;
    mode: 'TIMELOCK' | 'DISPUTE';   // timelock (no signers) vs early 2-of-3
    recipient: string;              // 'BUYER'
  }) {
    await this.writeAudit(id, 'settlement', 'REFUNDED_ONCHAIN', {
      ...refund,
      explorer: `https://stellar.expert/explorer/testnet/tx/${refund.txHash}`,
    });
  }


  async updateContext(id: string, patch: Partial<DealContext>) {
    const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, id));
    if (!deal) throw new Error(`Deal ${id} not found`);
    const context = { ...(deal.context as DealContext), ...patch };
    await db.update(schema.deals).set({ context, updatedAt: new Date() }).where(eq(schema.deals.id, id));
    return context;
  }

  async getAudit(id: string) {
    return db.select().from(schema.auditEvents)
      .where(eq(schema.auditEvents.dealId, id))
      .orderBy(asc(schema.auditEvents.id));
  }

  private async writeAudit(dealId: string, actor: string, eventType: string, payload: unknown) {
    const [last] = await db.select().from(schema.auditEvents)
        .where(eq(schema.auditEvents.dealId, dealId))
        .orderBy(desc(schema.auditEvents.id))   // newest first
        .limit(1);
    const prevHash = last?.thisHash ?? null;
    const thisHash = computeHash({ dealId, actor, eventType, payload, prevHash });
    await db.insert(schema.auditEvents).values({ dealId, actor, eventType, payload, prevHash, thisHash });
  }

  async setEscrowAddress(id: string, escrowAddress: string, sellerWallet: string) {
    await db.update(schema.deals)
      .set({ escrowAddress, updatedAt: new Date() })
      .where(eq(schema.deals.id, id));
    await this.writeAudit(id, 'settlement', 'ESCROW_PROVISIONED', { escrowAddress, sellerWallet });
  }

  async recordSettlement(id: string, txHash: string) {
    await this.writeAudit(id, 'settlement', 'SETTLED_ONCHAIN', {
      txHash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
    });
  }

  async list(opts: {
    limit?: number; offset?: number; state?: string; search?: string;
    buyerId?: string; sellerId?: string;
  } = {}) {
    const { limit = 50, offset = 0, state, search, buyerId, sellerId } = opts;
    const conditions = [];
    if (state) conditions.push(eq(schema.deals.state, state));
    if (buyerId) conditions.push(eq(schema.deals.buyerId, buyerId));
    if (sellerId) conditions.push(eq(schema.deals.sellerId, sellerId));
    if (search) {
      conditions.push(or(
        ilike(schema.deals.reference, `%${search}%`),
        ilike(schema.deals.assetDescription, `%${search}%`),
      ));
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, countRows] = await Promise.all([
      db.select().from(schema.deals).where(where)
        .orderBy(desc(schema.deals.createdAt)).limit(limit).offset(offset),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.deals).where(where),
    ]);
    return { items, total: countRows[0]?.count ?? 0 };
  }

  // ---------------------------------------------------------------------
  // Dashboard KPIs — first grouped/aggregate queries in this repository.
  // Every average is computed only over rows where both timestamps in the
  // pair are actually set (real durations, never a fabricated/default one).
  // ---------------------------------------------------------------------

  async kpiDealVolume() {
    const byState = await db.select({
      state: schema.deals.state,
      count: sql<number>`count(*)::int`,
      totalAmount: sql<string>`coalesce(sum(${schema.deals.totalAmount}), 0)::text`,
    }).from(schema.deals).groupBy(schema.deals.state);

    const avgSecs = async (to: any, from: any) => {
      const [row] = await db.select({
        avgSecs: sql<number | null>`avg(extract(epoch from ${to} - ${from}))::float`,
      }).from(schema.deals).where(and(isNotNull(to), isNotNull(from)));
      return row?.avgSecs ?? null;
    };

    return {
      byState,
      avgSecsDraftToProposed: await avgSecs(schema.deals.proposedAt, schema.deals.createdAt),
      avgSecsProposedToAccepted: await avgSecs(schema.deals.sellerAcceptedAt, schema.deals.proposedAt),
      avgSecsAcceptedToActive: await avgSecs(schema.deals.activatedAt, schema.deals.sellerAcceptedAt),
      avgSecsActiveToCompleted: await avgSecs(schema.deals.completedAt, schema.deals.activatedAt),
    };
  }

  async kpiControllerStats() {
    const byStatus = await db.select({
      status: schema.inspectionMissions.status,
      count: sql<number>`count(*)::int`,
    }).from(schema.inspectionMissions).groupBy(schema.inspectionMissions.status);

    const [accept] = await db.select({
      avgSecs: sql<number | null>`avg(extract(epoch from ${schema.inspectionMissions.acceptedAt} - ${schema.inspectionMissions.assignedAt}))::float`,
    }).from(schema.inspectionMissions).where(isNotNull(schema.inspectionMissions.acceptedAt));

    const [profile] = await db.select({
      avgRating: sql<number | null>`avg(${schema.controllerProfiles.rating})::float`,
      avgTrustScore: sql<number | null>`avg(${schema.controllerProfiles.trustScore})::float`,
      controllerCount: sql<number>`count(*)::int`,
    }).from(schema.controllerProfiles);

    return {
      byStatus,
      avgAcceptSecs: accept?.avgSecs ?? null,
      avgRating: profile?.avgRating ?? null,
      avgTrustScore: profile?.avgTrustScore ?? null,
      controllerCount: profile?.controllerCount ?? 0,
    };
  }

  async kpiDisputeStats(staleAfterDays = 3) {
    const [totals] = await db.select({
      totalMilestones: sql<number>`count(*)::int`,
      everDisputed: sql<number>`count(*) filter (where ${schema.milestones.disputedAt} is not null)::int`,
      currentlyDisputed: sql<number>`count(*) filter (where ${schema.milestones.state} = 'DISPUTED')::int`,
      stale: sql<number>`count(*) filter (where ${schema.milestones.state} = 'DISPUTED' and ${schema.milestones.disputedAt} < now() - (${staleAfterDays} || ' days')::interval)::int`,
    }).from(schema.milestones);

    const [resolution] = await db.select({
      avgResolutionSecs: sql<number | null>`avg(extract(epoch from ${schema.milestones.releasedAt} - ${schema.milestones.disputedAt}))::float`,
    }).from(schema.milestones).where(and(
      isNotNull(schema.milestones.disputedAt),
      isNotNull(schema.milestones.releasedAt),
    ));

    return {
      totalMilestones: totals?.totalMilestones ?? 0,
      everDisputed: totals?.everDisputed ?? 0,
      currentlyDisputed: totals?.currentlyDisputed ?? 0,
      staleDisputes: totals?.stale ?? 0,
      avgResolutionSecs: resolution?.avgResolutionSecs ?? null,
    };
  }

  async setEscrowContract(dealId: string, contractId: string, timelockWindowSecs: number) {
    await db
      .update(schema.deals)
      .set({ escrowContractId: contractId, timelockWindowSecs, updatedAt: new Date() })
      .where(eq(schema.deals.id, dealId));
  }

  async getMilestone(dealId: string, seq: number) {
    const [m] = await db.select().from(schema.milestones)
      .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq))).limit(1);
    return m ?? null;
  }

  async setMilestoneState(milestoneId: string, patch: {
    state: string; claimedBy?: string; claimedAt?: Date; acceptedAt?: Date; disputeReason?: string; disputedAt?: Date; releasedAt?: Date; txHash?: string;
  }) {
    await db.update(schema.milestones)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.milestones.id, milestoneId));
  }

  async maybeComplete(dealId: string) {
    const ms = await this.listMilestones(dealId);
    if (ms.length > 0 && ms.every((m) => m.state === 'RELEASED')) {
      await this.updateContext(dealId, { allMilestonesReleased: true } as any);
      await this.markCompleted(dealId);
      return this.apply(dealId, 'COMPLETE', 'system');
    }
  }

  // --- milestone-scoped 2-of-3 proposals (keyed on milestoneId) ---
  async getMilestoneProposal(dealId: string, milestoneId: string) {
    const [p] = await db.select().from(schema.releaseProposals)
      .where(and(
        eq(schema.releaseProposals.dealId, dealId),
        eq(schema.releaseProposals.milestoneId, milestoneId),
      )).limit(1);
    return p ?? null;
  }

  async createMilestoneProposal(dealId: string, milestoneId: string, approver: string, rationale?: string) {
    const existing = await this.getMilestoneProposal(dealId, milestoneId);
    if (existing && existing.status === 'PROPOSED') return existing;
    const approvals = [{ approver, at: new Date().toISOString(), rationale: rationale || undefined }];
    const [p] = await db.insert(schema.releaseProposals)
      .values({ dealId, milestoneId, kind: 'RELEASE', approvals, status: 'PROPOSED', threshold: 2 })
      .returning();
    return p;
  }

  // `SELECT ... FOR UPDATE` inside a transaction: without this, two
  // near-simultaneous cosign requests for the same milestone (two operators
  // clicking within the same DB round-trip) could both read the proposal
  // BEFORE either write lands, both independently compute "this is the 2nd
  // approval, threshold met", and both go on to call the on-chain
  // `release_amount` for the same milestone — a real double-payout, since
  // the contract itself only tracks a cumulative total, not milestone
  // identity, so it has no way to know the second call was a duplicate. The
  // row lock serializes the two requests: the second one only proceeds
  // after the first has committed, at which point it sees `status !==
  // 'PROPOSED'` and throws instead of executing again.
  async addMilestoneApproval(dealId: string, milestoneId: string, approver: string, rationale?: string) {
    return db.transaction(async (tx) => {
      const [p] = await tx.select().from(schema.releaseProposals)
        .where(and(
          eq(schema.releaseProposals.dealId, dealId),
          eq(schema.releaseProposals.milestoneId, milestoneId),
        ))
        .for('update')
        .limit(1);
      if (!p) throw new Error('no open milestone proposal');
      if (p.status !== 'PROPOSED') throw new Error(`proposal already ${p.status}`);
      const approvals = (p.approvals as Array<{ approver: string; at: string; rationale?: string }>) ?? [];
      if (approvals.some((a) => a.approver === approver)) throw new Error(`${approver} already approved`);
      approvals.push({ approver, at: new Date().toISOString(), rationale: rationale || undefined });
      await tx.update(schema.releaseProposals).set({ approvals, updatedAt: new Date() })
        .where(eq(schema.releaseProposals.id, p.id));
      return { ...p, approvals };
    });
  }

  async markMilestoneProposalExecuted(dealId: string, milestoneId: string, txHash: string) {
    await db.update(schema.releaseProposals)
      .set({ status: 'EXECUTED', txHash, updatedAt: new Date() })
      .where(and(
        eq(schema.releaseProposals.dealId, dealId),
        eq(schema.releaseProposals.milestoneId, milestoneId),
      ));
  }

  async provisionWalletForUser(userId: string): Promise<string> {
    // Idempotent: reuse an existing wallet for this user.
    const [existing] = await db.select().from(schema.userWallets)
      .where(eq(schema.userWallets.userId, userId)).limit(1);
    if (existing) return existing.publicKey;

    const { provisionUserWallet } = await import('@settlx/settlement');
    const { publicKey } = await provisionUserWallet();

    await db.insert(schema.userWallets).values({
      userId,
      publicKey,
      usdcTrustline: true,
      eurcTrustline: true,
      masterKeyDisabled: true,
      status: 'ACTIVE',
    });
    return publicKey;
  }

  async registerWithdrawalDestination(userId: string, address: string, label?: string): Promise<{ address: string }> {
    const [existing] = await db.select().from(schema.withdrawalDestinations)
      .where(and(
        eq(schema.withdrawalDestinations.userId, userId),
        eq(schema.withdrawalDestinations.address, address),
      )).limit(1);
    if (existing) return { address: existing.address };

    await db.insert(schema.withdrawalDestinations).values({ userId, address, label });
    return { address };
  }

  async listWithdrawalDestinations(userId: string) {
    return db.select().from(schema.withdrawalDestinations)
      .where(eq(schema.withdrawalDestinations.userId, userId))
      .orderBy(asc(schema.withdrawalDestinations.createdAt));
  }

  async isRegisteredDestination(userId: string, address: string): Promise<boolean> {
    const [row] = await db.select().from(schema.withdrawalDestinations)
      .where(and(
        eq(schema.withdrawalDestinations.userId, userId),
        eq(schema.withdrawalDestinations.address, address),
        eq(schema.withdrawalDestinations.verified, true),
      )).limit(1);
    return !!row;
  }

  async walletForUser(userId: string): Promise<string> {
    const [w] = await db.select().from(schema.userWallets)
      .where(eq(schema.userWallets.userId, userId)).limit(1);
    if (!w) throw new Error(`no wallet provisioned for user ${userId}`);
    return w.publicKey;
  }

  // --- bank-transfer funding requests (manual reconciliation rail) ---
  async createBankTransferRequest(input: {
    userId: string; amount: string; currency: 'USDC' | 'EURC'; note?: string;
    dealId?: string; direction?: 'DEPOSIT' | 'PAYOUT';
  }) {
    // Short, human-friendly, collision-checked reference for the wire memo.
    let reference: string;
    for (;;) {
      reference = `STLX-${randomBytes(4).toString('hex').toUpperCase()}`;
      const [clash] = await db.select({ id: schema.bankTransferRequests.id }).from(schema.bankTransferRequests)
        .where(eq(schema.bankTransferRequests.reference, reference)).limit(1);
      if (!clash) break;
    }
    const [row] = await db.insert(schema.bankTransferRequests)
      .values({
        userId: input.userId, reference, amount: input.amount, currency: input.currency,
        note: input.note ?? null, dealId: input.dealId ?? null, direction: input.direction ?? 'DEPOSIT',
      })
      .returning();
    return row;
  }

  async listBankTransferRequestsForUser(userId: string) {
    return db.select().from(schema.bankTransferRequests)
      .where(eq(schema.bankTransferRequests.userId, userId))
      .orderBy(desc(schema.bankTransferRequests.createdAt));
  }

  async listBankTransferRequests() {
    return db.select().from(schema.bankTransferRequests)
      .orderBy(desc(schema.bankTransferRequests.createdAt));
  }

  async getBankTransferRequest(id: string) {
    const [row] = await db.select().from(schema.bankTransferRequests)
      .where(eq(schema.bankTransferRequests.id, id)).limit(1);
    return row ?? null;
  }

  async confirmBankTransferRequest(id: string, input: { reviewedBy: string; amount: string; mintTxHash?: string; reviewNote?: string }) {
    const [row] = await db.update(schema.bankTransferRequests)
      .set({
        status: 'CONFIRMED', amount: input.amount, mintTxHash: input.mintTxHash ?? null,
        reviewedBy: input.reviewedBy, reviewedAt: new Date(), reviewNote: input.reviewNote ?? null,
      })
      .where(eq(schema.bankTransferRequests.id, id))
      .returning();
    return row;
  }

  async rejectBankTransferRequest(id: string, input: { reviewedBy: string; reviewNote?: string }) {
    const [row] = await db.update(schema.bankTransferRequests)
      .set({ status: 'REJECTED', reviewedBy: input.reviewedBy, reviewedAt: new Date(), reviewNote: input.reviewNote ?? null })
      .where(eq(schema.bankTransferRequests.id, id))
      .returning();
    return row;
  }

  // --- release / refund proposals (2-of-3 governance) ---

  async getProposal(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE') {
    const [p] = await db.select().from(schema.releaseProposals)
      .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)))
      .limit(1);
    return p ?? null;
  }

  async createProposal(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', approver: string, rationale?: string) {
    // idempotent: if an open proposal exists, return it; else insert with first approval
    const existing = await this.getProposal(dealId, kind);
    if (existing && existing.status === 'PROPOSED') return existing;
    const approvals = [{ approver, at: new Date().toISOString(), rationale: rationale || undefined }];
    const [p] = await db.insert(schema.releaseProposals)
      .values({ dealId, kind, approvals, status: 'PROPOSED', threshold: 2 })
      .onConflictDoUpdate({
        target: [schema.releaseProposals.dealId, schema.releaseProposals.kind],
        // Must match the partial unique index's predicate exactly (release_proposals_deal_id_kind_key),
        // otherwise Postgres can't infer which constraint this ON CONFLICT targets.
        targetWhere: isNull(schema.releaseProposals.milestoneId),
        set: { approvals, status: 'PROPOSED', txHash: null, updatedAt: new Date() },
      })
      .returning();
    return p;
  }

  // Same TOCTOU concern as addMilestoneApproval above: row-locked inside a
  // transaction so two near-simultaneous cosigns for the same deal-level
  // proposal can't both independently observe "threshold met" and both
  // trigger the on-chain release/refund.
  async addApproval(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', approver: string, rationale?: string) {
    return db.transaction(async (tx) => {
      const [p] = await tx.select().from(schema.releaseProposals)
        .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)))
        .for('update')
        .limit(1);
      if (!p) throw new Error('no open proposal to co-sign');
      if (p.status !== 'PROPOSED') throw new Error(`proposal already ${p.status}`);
      const approvals = (p.approvals as Array<{ approver: string; at: string; rationale?: string }>) ?? [];
      if (approvals.some((a) => a.approver === approver)) {
        throw new Error(`${approver} has already approved`);
      }
      approvals.push({ approver, at: new Date().toISOString(), rationale: rationale || undefined });
      await tx.update(schema.releaseProposals)
        .set({ approvals, updatedAt: new Date() })
        .where(eq(schema.releaseProposals.id, p.id));
      return { ...p, approvals };
    });
  }

  async markProposalExecuted(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', txHash: string) {
    await db.update(schema.releaseProposals)
      .set({ status: 'EXECUTED', txHash, updatedAt: new Date() })
      .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)));
  }

  async listOpenProposals() {
    // Deal-wide proposals only: milestone-scoped RELEASE proposals share the
    // same 'RELEASE' kind but co-sign through a different (milestone-scoped)
    // endpoint — the generic operator console has no way to tell them apart,
    // so it must not surface them (they're cosigned from the deal page).
    const rows = await db.select().from(schema.releaseProposals)
      .where(and(eq(schema.releaseProposals.status, 'PROPOSED'), isNull(schema.releaseProposals.milestoneId)))
      .orderBy(asc(schema.releaseProposals.createdAt));
    return rows;
  }

  async findOperatorByEmail(email: string) {
    const [op] = await db.select().from(schema.operators)
      .where(eq(schema.operators.email, email.toLowerCase())).limit(1);
    return op ?? null;
  }

  async createOperator(email: string, passwordHash: string, institution: string, displayName?: string) {
    const [op] = await db.insert(schema.operators)
      .values({ email: email.toLowerCase(), passwordHash, institution, displayName })
      .onConflictDoNothing()
      .returning();
    return op ?? null;
  }

  async listContacts() {
    return db.select().from(schema.contacts)
      .orderBy(asc(schema.contacts.name));
  }

  async findContactByName(name: string) {
    const [c] = await db.select().from(schema.contacts)
      .where(eq(schema.contacts.name, name)).limit(1);
    return c ?? null;
  }

  // Rolling buyer/seller reputation — rated by inspectors on mission submission.
  // Sum+count (not a stored average) so it can always be recomputed exactly.
  async bumpContactRating(userId: string, rating: number) {
    await db.update(schema.contacts).set({
      ratingSum: sql`${schema.contacts.ratingSum} + ${rating}`,
      ratingCount: sql`${schema.contacts.ratingCount} + 1`,
    }).where(eq(schema.contacts.userId, userId));
  }

  async createContact(input: {
    userId: string; name: string; role: string; publicKey: string; country?: string;
  }) {
    const [c] = await db.insert(schema.contacts)
      .values(input)
      .onConflictDoNothing()   // idempotent on (name) / (user_id)
      .returning();
    return c ?? null;
  }

  async findCustomerByUserId(userId: string) {
    const [c] = await db.select().from(schema.customers)
      .where(eq(schema.customers.userId, userId)).limit(1);
    return c ?? null;
  }

  async findCustomerByEmail(email: string) {
    const [c] = await db.select().from(schema.customers)
      .where(eq(schema.customers.email, email.toLowerCase())).limit(1);
    return c ?? null;
  }

  async createCustomer(input: {
    email: string; passwordHash: string; userId: string; party: string; displayName?: string;
  }) {
    const [c] = await db.insert(schema.customers)
      .values({ ...input, email: input.email.toLowerCase() })
      .onConflictDoNothing()
      .returning();
    return c ?? null;
  }

  // Admin directory view (SettlX operator) — joins the contact "directory"
  // row with its login-capable customer row by the shared userId convention
  // (there's no real FK between them, see schema.ts comments).
  async listPeople() {
    const [contactsList, customersList] = await Promise.all([
      db.select().from(schema.contacts).orderBy(asc(schema.contacts.name)),
      db.select().from(schema.customers),
    ]);
    const byUserId = new Map(customersList.map((c) => [c.userId, c]));
    return contactsList.map((c) => ({
      userId: c.userId, name: c.name, role: c.role, country: c.country,
      publicKey: c.publicKey, ratingSum: c.ratingSum, ratingCount: c.ratingCount,
      email: byUserId.get(c.userId)?.email ?? null,
      createdAt: c.createdAt,
    }));
  }

  async addMilestone(dealId: string, m: { seq: number; title: string; description?: string; pct: number }) {
    const [row] = await db.insert(schema.milestones)
      .values({ dealId, seq: m.seq, title: m.title, description: m.description, pct: m.pct })
      .returning();
    return row;
  }
  // Consolidated on-chain transaction ledger for a deal: tx hashes live
  // scattered across release_proposals (FINALISE/RELEASE/REFUND, deal-wide or
  // per-milestone), milestones (per-milestone release), and inspection_missions
  // (controller fee payout) — this merges them into one timeline.
  async listTransactions(dealId: string) {
    const [proposals, milestones, missions, refundEvents] = await Promise.all([
      db.select().from(schema.releaseProposals)
        .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.status, 'EXECUTED'))),
      db.select().from(schema.milestones).where(eq(schema.milestones.dealId, dealId)),
      db.select().from(schema.inspectionMissions).where(eq(schema.inspectionMissions.dealId, dealId)),
      db.select().from(schema.auditEvents)
        .where(and(eq(schema.auditEvents.dealId, dealId), inArray(schema.auditEvents.eventType, ['REFUNDED_ONCHAIN', 'BUFFER_REFUNDED']))),
    ]);

    const rows: Array<{ type: string; label: string; amount?: string; currency?: string; txHash: string; at: string }> = [];
    for (const p of proposals) {
      if (!p.txHash) continue;
      const scope = p.milestoneId ? ` (milestone)` : '';
      rows.push({ type: p.kind, label: `${p.kind}${scope}`, txHash: p.txHash, at: (p.updatedAt as Date).toISOString() });
    }
    for (const m of milestones) {
      if (!m.txHash) continue;
      rows.push({
        type: 'MILESTONE_RELEASE', label: `Milestone #${m.seq} — ${m.title}`,
        amount: m.trancheAmount ?? undefined, txHash: m.txHash, at: (m.updatedAt as Date).toISOString(),
      });
    }
    for (const ms of missions) {
      if (!ms.paidTxHash) continue;
      rows.push({
        type: 'CONTROLLER_PAYMENT', label: 'Controller fee payment', amount: ms.feeAmount ?? undefined,
        txHash: ms.paidTxHash, at: (ms.paidAt as Date | null)?.toISOString() ?? (ms.assignedAt as Date).toISOString(),
      });
    }
    // Timelock refunds bypass the release_proposals table entirely (no propose/cosign
    // step), so they'd otherwise never show up here — dispute-mode refunds are already
    // covered above via their EXECUTED REFUND proposal row, skip those to avoid duplicates.
    for (const e of refundEvents) {
      const payload = e.payload as { mode?: string; amount?: string; currency?: string; txHash?: string };
      if (e.eventType === 'BUFFER_REFUNDED') {
        if (!payload.txHash) continue;
        rows.push({
          type: 'BUFFER_REFUND', label: 'Unused buffer refund', amount: payload.amount,
          txHash: payload.txHash, at: (e.createdAt as Date).toISOString(),
        });
        continue;
      }
      if (payload.mode !== 'TIMELOCK' || !payload.txHash) continue;
      rows.push({
        type: 'REFUND', label: 'REFUND (timelock)', amount: payload.amount, currency: payload.currency,
        txHash: payload.txHash, at: (e.createdAt as Date).toISOString(),
      });
    }
    return rows.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }

  async listMilestones(dealId: string) {
    return db.select().from(schema.milestones)
      .where(eq(schema.milestones.dealId, dealId))
      .orderBy(asc(schema.milestones.seq));
  }
  // Cross-deal triage view for operators: every milestone currently stuck in
  // DISPUTED, joined with the deal it belongs to.
  async listDisputes() {
    return db.select({
      milestoneId: schema.milestones.id,
      dealId: schema.milestones.dealId,
      seq: schema.milestones.seq,
      title: schema.milestones.title,
      disputeReason: schema.milestones.disputeReason,
      disputedAt: schema.milestones.disputedAt,
      trancheAmount: schema.milestones.trancheAmount,
      reference: schema.deals.reference,
      buyerId: schema.deals.buyerId,
      sellerId: schema.deals.sellerId,
      totalAmount: schema.deals.totalAmount,
      fundingCurrency: schema.deals.fundingCurrency,
    }).from(schema.milestones)
      .innerJoin(schema.deals, eq(schema.milestones.dealId, schema.deals.id))
      .where(eq(schema.milestones.state, 'DISPUTED'))
      .orderBy(desc(schema.milestones.disputedAt));
  }
  async replaceMilestones(dealId: string, items: Array<{ seq: number; title: string; description?: string; pct: number }>) {
    const sum = items.reduce((a, b) => a + b.pct, 0);
    if (sum !== 100) throw new Error(`milestones must sum to 100% (got ${sum})`);
    return db.transaction(async (tx) => {
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, dealId));
      for (const it of items) {
        await tx.insert(schema.milestones).values({ dealId, ...it });
      }
    });
  }

  // --- documents (hash-anchored) ---
  async addDocument(dealId: string, d: { filename: string; sha256: string; uploadedBy: string }) {
    const [row] = await db.insert(schema.dealDocuments).values({ dealId, ...d }).returning();
    await this.writeAudit(dealId, d.uploadedBy, 'DOCUMENT_ANCHORED', { filename: d.filename, sha256: d.sha256 });
    return row;
  }
  async listDocuments(dealId: string) {
    return db.select().from(schema.dealDocuments)
      .where(eq(schema.dealDocuments.dealId, dealId))
      .orderBy(asc(schema.dealDocuments.uploadedAt));
  }

  // --- handshake ---
  async submitProposal(dealId: string) {
    await db.update(schema.deals).set({ proposedAt: new Date(), updatedAt: new Date() }).where(eq(schema.deals.id, dealId));
    return this.apply(dealId, 'SUBMIT_PROPOSAL', 'buyer');
  }
  async sellerAccept(dealId: string) {
    await this.updateContext(dealId, { sellerAccepted: true });
    await db.update(schema.deals).set({ sellerAcceptedAt: new Date(), updatedAt: new Date() }).where(eq(schema.deals.id, dealId));
    return this.apply(dealId, 'SELLER_ACCEPT', 'seller');
  }
  async sellerReject(dealId: string) {
    await this.updateContext(dealId, { sellerAccepted: false });
    await db.update(schema.deals).set({ proposedAt: null, updatedAt: new Date() }).where(eq(schema.deals.id, dealId));
    return this.apply(dealId, 'SELLER_REJECT', 'seller');
  }
  // Timestamps for the deal lifecycle tracker — set right before the
  // corresponding apply() call, same pattern as proposedAt/sellerAcceptedAt.
  async markActivated(dealId: string) {
    await db.update(schema.deals).set({ activatedAt: new Date() }).where(eq(schema.deals.id, dealId));
  }
  async markCompleted(dealId: string) {
    await db.update(schema.deals).set({ completedAt: new Date() }).where(eq(schema.deals.id, dealId));
  }
  // Snapshot of the deadline as of funding — display-only (documents, "refund by"
  // field). The contract's rolling timelock is the actual source of truth for
  // enforcement, since each validated milestone pushes it forward on-chain.
  async setRefundDeadline(dealId: string, deadline: Date) {
    await db.update(schema.deals).set({ refundDeadline: deadline }).where(eq(schema.deals.id, dealId));
  }

  // Ancillary-cost buffer bookkeeping — tracked purely in the DB (never
  // actually held in the escrow contract, see release.orchestrator.ts).
  async addBufferUsage(dealId: string, amount: string) {
    await db.update(schema.deals).set({
      bufferUsed: sql`${schema.deals.bufferUsed} + ${amount}`,
    }).where(eq(schema.deals.id, dealId));
  }

  async recordBufferRefund(dealId: string, amount: string, txHash: string) {
    await this.writeAudit(dealId, 'settlement', 'BUFFER_REFUNDED', {
      amount, txHash, recipient: 'BUYER',
      explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
    });
  }

  async inviteSeller(input: { email: string; name: string; invitedBy?: string }) {
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();

    // 1. provision a wallet for the future seller now (idempotent)
    const userId = randomUUID(); 
    const publicKey = await this.provisionWalletForUser(userId);

    // 2. create the contact so the buyer can select them immediately
    await db.insert(schema.contacts).values({
      userId, name, role: 'SELLER', publicKey,
    }).onConflictDoNothing();

    // 3. create the single-use invite token
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 7 * 86400 * 1000); // 7 days
    await db.insert(schema.sellerInvites).values({
      token, email, name, userId, invitedBy: input.invitedBy, expiresAt,
    });

    return { token, userId, name, email, expiresAt };
  }

  async getInvite(token: string) {
    const [inv] = await db.select().from(schema.sellerInvites)
      .where(eq(schema.sellerInvites.token, token));
    return inv ?? null;
  }

  async acceptInvite(token: string, passwordHash: string) {
    const inv = await this.getInvite(token);
    if (!inv) throw new Error('invite not found');
    if (inv.status !== 'PENDING') throw new Error('invite already used');
    if (new Date(inv.expiresAt) < new Date()) throw new Error('invite expired');

    // create the customer login bound to the pre-provisioned userId
    await db.insert(schema.customers).values({
      email: inv.email, passwordHash, userId: inv.userId,
      party: 'SELLER', displayName: inv.name,
    }).onConflictDoNothing();

    await db.update(schema.sellerInvites)
      .set({ status: 'ACCEPTED' })
      .where(eq(schema.sellerInvites.token, token));

    return { email: inv.email, userId: inv.userId, party: 'SELLER' as const };
  }

  async registerSigningKey(input: {
    subjectId: string; subjectKind: string; dealId?: string | null;
    publicKeyJwk: unknown; label?: string;
  }) {
    const [row] = await db.insert(schema.signingKeys)
      .values({
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
        dealId: input.dealId ?? null,
        publicKeyJwk: input.publicKeyJwk as any,
        label: input.label,
      })
      .onConflictDoUpdate({
        target: [schema.signingKeys.subjectId, schema.signingKeys.dealId],
        set: { publicKeyJwk: input.publicKeyJwk as any, label: input.label },
      })
      .returning();
    return row;
  }

  async getSigningKey(subjectId: string, dealId?: string | null) {
    if (dealId) {
      const [perDeal] = await db.select().from(schema.signingKeys)
        .where(and(
          eq(schema.signingKeys.subjectId, subjectId),
          eq(schema.signingKeys.dealId, dealId),
        )).limit(1);
      if (perDeal) return perDeal;
    }
    const [acct] = await db.select().from(schema.signingKeys)
      .where(and(
        eq(schema.signingKeys.subjectId, subjectId),
        isNull(schema.signingKeys.dealId),
      )).limit(1);
    return acct ?? null;
  }

  async addPresentedDocument(input: {
    presentationId: string; requiredDocumentId?: string | null;
    filename: string; docType: string;
    cid: string; iv: string; authTag: string; sha256: string;
    signature?: string | null; signerSubjectId?: string | null;
  }) {
    const [row] = await db.insert(schema.lcPresentedDocuments)
      .values({
        presentationId: input.presentationId,
        requiredDocumentId: input.requiredDocumentId ?? null,
        filename: input.filename,
        docType: input.docType,
        cid: input.cid, iv: input.iv, authTag: input.authTag, sha256: input.sha256,
        signature: input.signature ?? null,
        signerSubjectId: input.signerSubjectId ?? null,
      })
      .returning();
    return row;
  }

  async getPresentedDocument(id: string) {
    const [row] = await db.select().from(schema.lcPresentedDocuments)   // was this.db
      .where(eq(schema.lcPresentedDocuments.id, id)).limit(1);
    return row ?? null;
  }

  async listPresentedDocuments(presentationId: string) {
    return db.select().from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.presentationId, presentationId));
  }

  async recordAudit(dealId: string, actor: string, eventType: string, payload: unknown) {
    return this.writeAudit(dealId, actor, eventType, payload);
  }

  // --- officially generated documents (contract, LC, deposit certificate) ---
  async addGeneratedDocument(input: {
    id: string; dealId: string; docType: string; lang: string; filename: string; sha256: string; generatedBy: string;
  }) {
    const [row] = await db.insert(schema.generatedDocuments).values(input).returning();
    await this.writeAudit(input.dealId, input.generatedBy, 'OFFICIAL_DOCUMENT_GENERATED', {
      docType: input.docType, lang: input.lang, filename: input.filename, sha256: input.sha256,
    });
    return row;
  }

  async listGeneratedDocuments(dealId: string) {
    return db.select().from(schema.generatedDocuments)
      .where(eq(schema.generatedDocuments.dealId, dealId))
      .orderBy(desc(schema.generatedDocuments.createdAt));
  }

  async getGeneratedDocument(id: string) {
    const [row] = await db.select().from(schema.generatedDocuments)
      .where(eq(schema.generatedDocuments.id, id)).limit(1);
    return row ?? null;
  }

  // --- bilateral contract amendments ---
  async proposeAmendment(dealId: string, proposedBy: 'BUYER' | 'SELLER', description: string, actorUserId: string) {
    const existing = await db.select().from(schema.dealAmendments).where(eq(schema.dealAmendments.dealId, dealId));
    const seq = existing.reduce((max, a) => Math.max(max, a.seq), 0) + 1;
    const [row] = await db.insert(schema.dealAmendments)
      .values({ dealId, seq, description, proposedBy, status: 'PROPOSED' })
      .returning();
    await this.writeAudit(dealId, actorUserId, 'AMENDMENT_PROPOSED', { amendmentId: row.id, seq, proposedBy, description });
    return row;
  }

  async listAmendments(dealId: string) {
    return db.select().from(schema.dealAmendments)
      .where(eq(schema.dealAmendments.dealId, dealId))
      .orderBy(desc(schema.dealAmendments.seq));
  }

  async getAmendment(dealId: string, amendmentId: string) {
    const [row] = await db.select().from(schema.dealAmendments)
      .where(and(eq(schema.dealAmendments.dealId, dealId), eq(schema.dealAmendments.id, amendmentId))).limit(1);
    return row ?? null;
  }

  async respondAmendment(dealId: string, amendmentId: string, status: 'ACCEPTED' | 'REJECTED', actorUserId: string) {
    const [row] = await db.update(schema.dealAmendments)
      .set({ status, respondedAt: new Date() })
      .where(and(eq(schema.dealAmendments.dealId, dealId), eq(schema.dealAmendments.id, amendmentId)))
      .returning();
    await this.writeAudit(dealId, actorUserId, status === 'ACCEPTED' ? 'AMENDMENT_ACCEPTED' : 'AMENDMENT_REJECTED', { amendmentId });
    return row;
  }

  // --- document templates (SettlX-maintained, per docType + optional country) ---
  async getTemplateByDocTypeCountry(docType: string, countryCode: string | null) {
    const conds = countryCode
      ? and(eq(schema.documentTemplates.docType, docType), eq(schema.documentTemplates.countryCode, countryCode))
      : and(eq(schema.documentTemplates.docType, docType), isNull(schema.documentTemplates.countryCode));
    const [row] = await db.select().from(schema.documentTemplates).where(conds).limit(1);
    return row ?? null;
  }

  /** Resolves a country-specific override first, else the docType-wide default (countryCode = null). */
  async resolveTemplate(docType: string, countryCode?: string | null) {
    if (countryCode) {
      const specific = await this.getTemplateByDocTypeCountry(docType, countryCode);
      if (specific) return specific;
    }
    return this.getTemplateByDocTypeCountry(docType, null);
  }

  async upsertTemplate(input: {
    docType: string; countryCode: string | null; label: string;
    extraClauseText?: string | null; extraFields?: Array<{ label: string; value: string }>;
    actorId: string;
  }) {
    const existing = await this.getTemplateByDocTypeCountry(input.docType, input.countryCode);
    if (existing) {
      const [row] = await db.update(schema.documentTemplates).set({
        label: input.label,
        extraClauseText: input.extraClauseText ?? null,
        extraFields: input.extraFields ?? [],
        updatedBy: input.actorId,
        updatedAt: new Date(),
      }).where(eq(schema.documentTemplates.id, existing.id)).returning();
      return row;
    }
    const [row] = await db.insert(schema.documentTemplates).values({
      docType: input.docType, countryCode: input.countryCode, label: input.label,
      extraClauseText: input.extraClauseText ?? null, extraFields: input.extraFields ?? [],
      createdBy: input.actorId,
    }).returning();
    return row;
  }

  async listTemplates() {
    return db.select().from(schema.documentTemplates).orderBy(asc(schema.documentTemplates.docType), asc(schema.documentTemplates.countryCode));
  }

  async getTemplate(id: string) {
    const [row] = await db.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.id, id)).limit(1);
    return row ?? null;
  }

  async deleteTemplate(id: string) {
    await db.delete(schema.documentTemplates).where(eq(schema.documentTemplates.id, id));
  }

  async setTemplateReferenceFile(id: string, filename: string, sha256: string, actorId: string, textPreview: string | null) {
    const [row] = await db.update(schema.documentTemplates)
      .set({
        referenceFilename: filename, referenceSha256: sha256, referenceTextPreview: textPreview,
        updatedBy: actorId, updatedAt: new Date(),
      })
      .where(eq(schema.documentTemplates.id, id)).returning();
    return row;
  }

}
