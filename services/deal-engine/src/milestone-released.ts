/**
 * What SettlX records once a milestone's tranche has been released on chain,
 * whichever route released it: the 2-of-3 co-signature
 * (POST /v1/deals/:id/milestones/:seq/release/cosign) or the SecureX relay of
 * signatures the parties gathered themselves
 * (POST /v1/securex/deals/:dealId/release), or an operator recording a
 * release whose bookkeeping failed (b2b/routes.ts record-release).
 *
 * Both pay the milestone's one release nonce, so only one of them lands, and
 * whichever does must leave the database where the other would have. A
 * release recorded by one route only left the milestone ACCEPTED after the
 * other (every later co-signature reverting "nonce used"), its inspection
 * order open, and the deal ACTIVE although its escrow was Settled: never
 * completed, so never erased.
 *
 * Pure of the server, so it is tested without one; server.ts hands it the
 * repository, the orchestrator and its inspection close.
 */

export interface MilestoneReleasedDeps {
  repo: {
    /**
     * The milestone RELEASED and, on a back-to-back sale, the supplier's payout for the matching purchase milestone
     * DUE and that purchase milestone RELEASED, in one database step (deal.repository.ts markMilestoneReleased; b2b/).
     */
    markMilestoneReleased(dealId: string, m: { id: string; seq: number }, patch: { txHash: string; releasedAt: Date }): Promise<unknown>;
    markMilestoneProposalExecuted(dealId: string, milestoneId: string, txHash: string): Promise<unknown>;
    recordSettlement(dealId: string, txHash: string): Promise<unknown>;
    maybeComplete(dealId: string): Promise<unknown>;
    /**
     * A back-to-back sale just completed: its purchase completes too if the supplier was already paid for every
     * milestone (deal.repository.ts completePurchaseOfSale; nothing on any other deal).
     */
    completePurchaseOfSale(dealId: string): Promise<unknown>;
    recordBufferRefund(dealId: string, amount: string, txHash: string): Promise<unknown>;
    setRefundDeadline(dealId: string, deadline: Date): Promise<unknown>;
  };
  orch: {
    closeEscrow(dealId: string): Promise<{ txHash: string; amount: string } | null>;
    refundDeadline(dealId: string): Promise<Date | null>;
  };
  /**
   * A back-to-back sale's release paid its supplier's carve-out into the hot wallet: pay the supplier's DUE row once
   * the release is recorded (b2b/supplier-pay.ts), its chain reads bounded. Best effort: the rails pass pays whatever
   * is left DUE. Absent: no back-to-back pairs here.
   */
  paySupplier?(dealId: string, seq: number): Promise<unknown>;
  /** Closes the milestone's reported inspection order; best effort, never throws (server.ts). */
  closeInspectionOnRelease(dealId: string, seq: number): Promise<void>;
  warn(detail: Record<string, unknown>, message: string): void;
}

/** `allReleased`: the escrow reads Settled after this release, so it paid the last tranche. */
export async function recordMilestoneReleased(
  d: MilestoneReleasedDeps, dealId: string, m: { id: string; seq: number }, txHash: string, allReleased: boolean,
): Promise<void> {
  await d.repo.markMilestoneReleased(dealId, m, { txHash, releasedAt: new Date() });
  await d.repo.markMilestoneProposalExecuted(dealId, m.id, txHash);
  await d.closeInspectionOnRelease(dealId, m.seq);
  await d.repo.recordSettlement(dealId, txHash);
  if (allReleased) {
    await d.repo.maybeComplete(dealId);
    // Best effort: the money moved already and the escrow must still close. A supplier payment made after this
    // completes the purchase on its own (repo.paySupplierRow).
    await d.repo.completePurchaseOfSale(dealId).catch((e: any) => {
      d.warn({ dealId, err: e?.message }, 'back-to-back purchase completion skipped');
    });
    // Every milestone is paid, so close the escrow: the platform fee is drawn
    // from the ancillary buffer and whatever is left (an unused buffer, e.g. no
    // inspector fee incurred) goes back to the buyer.
    //
    // Note this runs on "all tranches released", not "contract settled" — the
    // v2 contract deliberately stays open after the final release so the buffer
    // is not stranded, and closing it is exactly what this call does.
    const closed = await d.orch.closeEscrow(dealId).catch((e: any) => {
      d.warn({ dealId, err: e?.message }, 'escrow close skipped');
      return null;
    });
    if (closed && Number(closed.amount) > 0) {
      await d.repo.recordBufferRefund(dealId, closed.amount, closed.txHash);
    }
  }
  // Each validated milestone pushes the contract's rolling timelock forward —
  // refresh the display snapshot to match ("refund by" field, LC document).
  const newDeadline = await d.orch.refundDeadline(dealId).catch(() => null);
  if (newDeadline) await d.repo.setRefundDeadline(dealId, newDeadline);
  // Last, so chain reads never hold the release's own bookkeeping: a payment made after the sale completed completes
  // its purchase itself (repo.paySupplierRow).
  await d.paySupplier?.(dealId, m.seq).catch((e: any) => {
    d.warn({ dealId, seq: m.seq, err: e?.message }, 'back-to-back supplier payment deferred to the rails pass');
  });
}
