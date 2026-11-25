import type { FastifyInstance } from 'fastify';
import type { DealContext } from '@settlx/shared';
import { ethers } from 'ethers';
import { pgErrorCode, type DealRepository } from '../deal.repository';
import type { StepUpOperation } from '../step-up';
import { UUID_RE } from '../modes-guards';
import { seqParam } from '../inspections/routes';
import { trancheOf } from '../securex/actions';
import { b2bFeeFor, checkAmounts, checkPurchase, type SaleForPurchase } from './purchase';
import { NOT_DISPUTED, RELEASE_NOT_ON_CHAIN, RELEASE_TX_MISMATCH, SALE_NOT_LINKABLE, sendRefusal } from './refusals';
import { releasedInDb } from './split';
import { traderChangeRefusal } from './trader';

type Guard = (req: any, reply: any) => Promise<any>;

/**
 * What the back-to-back routes take from server.ts: its guards and helpers. Tests hand in fakes
 * (routes.test.ts), so the repository is typed loosely there.
 */
export interface B2bRouteDeps {
  repo: DealRepository;
  requireAuth: Guard;
  /** SettlX operators only. */
  requireSettlx: Guard;
  requireStepUp: (req: any, reply: any, op: StepUpOperation) => Promise<boolean>;
  /** The admin person view (server.ts adminPersonView), what the person page shows after a change. */
  personView: (userId: string) => Promise<unknown>;
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  /** The deal token's decimals (mirror tokens share the USDC mirror's). */
  decimals: (deal: any) => Promise<number>;
  /** A new deal reference, as POST /v1/deals makes one. */
  newReference: () => string;
  emptyContext: DealContext;
  /**
   * What the sale's escrow released to its seller, in base units (b2b/released.ts, the split's own read). Throws when
   * the chain cannot be read or does not add up: the caller records nothing then.
   */
  releasedToSeller: (sale: any) => Promise<bigint>;
  /**
   * Whether the sale's escrow consumed milestone `seq`'s release nonce (securex/nonces.ts NONCE.release, the Release
   * domain): the escrow's own record that this milestone, not another of the same tranche, was released. Throws when
   * it cannot be read.
   */
  releaseNonceUsed: (sale: any, seq: number) => Promise<boolean>;
  /**
   * Why `txHash` is not milestone `seq`'s release of the sale (b2b/release-proof.ts), or null when it is. Throws when
   * the transaction cannot be read.
   */
  releaseTxRefusal: (sale: any, seq: number, txHash: string) => Promise<string | null>;
  /** What the release routes record after a release on chain (milestone-released.ts recordMilestoneReleased). */
  recordRelease: (sale: any, m: { id: string; seq: number }, txHash: string) => Promise<void>;
}

const actorOf = (u: any): string => String(u?.userId ?? u?.sub);

/** The sale as the purchase rules read it, with its milestones. */
async function saleForPurchase(d: B2bRouteDeps, sale: any): Promise<SaleForPurchase> {
  const ms = await d.repo.listMilestones(sale.id);
  return {
    state: sale.state, settlementChain: sale.settlementChain ?? null, buyerId: sale.buyerId, sellerId: sale.sellerId,
    rail: sale.rail, currency: sale.currency ?? null, totalAmount: String(sale.totalAmount), feeBps: Number(sale.feeBps),
    b2bRole: sale.b2bRole ?? null,
    milestones: ms.map((m: any) => ({ seq: m.seq, pct: Number(m.pct), title: m.title })),
  };
}

/** The sale, if the caller is its seller (404 otherwise: a deal id is not confirmed to anyone else). */
async function saleOfCaller(d: B2bRouteDeps, req: any, reply: any): Promise<any | null> {
  const { id } = req.params as any;
  if (!UUID_RE.test(String(id))) { reply.code(404).send({ error: 'not_found' }); return null; }
  const sale = await d.loadDealForCaller(req, reply, String(id));
  if (!sale) return null;
  if (req.user?.role !== 'CUSTOMER' || req.user.userId !== sale.sellerId) { reply.code(404).send({ error: 'not_found' }); return null; }
  return sale;
}

export function registerB2bRoutes(app: FastifyInstance, d: B2bRouteDeps): void {
  /**
   * Grant or revoke the trader status (spec §1). Only SettlX, with a step-up bound to the person and the
   * direction; each change is in the platform log as CUSTOMER_TRADER_CHANGED.
   */
  app.put('/v1/admin/people/:userId/trader', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { userId } = req.params as any;
    const want = (req.body as any)?.trader;
    if (typeof want !== 'boolean') return reply.code(400).send({ error: 'trader must be true or false' });
    const before = UUID_RE.test(String(userId)) ? await d.repo.customerByUserId(String(userId)) : null;
    if (!before) return reply.code(404).send({ error: 'this person has no customer account' });
    const refusal = traderChangeRefusal({
      from: before.trader, to: want,
      kycApproved: want && !before.trader ? await d.repo.isKycApproved(before.userId) : true,
      openPairs: !want && before.trader ? await d.repo.openPairCountOfTrader(before.userId) : 0,
    });
    if (refusal) return sendRefusal(reply, refusal);
    if (before.trader !== want) {
      if (!(await d.requireStepUp(req, reply, { op: 'admin-trader', userId: before.userId, trader: String(want) }))) return;
      await d.repo.setCustomerTrader(before.userId, want);
      await d.repo.recordAudit(null, u.sub, 'CUSTOMER_TRADER_CHANGED', { userId: before.userId, from: before.trader, to: want });
    }
    return reply.send(await d.personView(before.userId));
  });

  /**
   * The trader buys for a sale proposed to them (spec §2): a private purchase deal with the supplier, one amount per
   * sale milestone, created DRAFT and linked to the sale, whose fee then carries the back-to-back part. The trader
   * submits it with POST /v1/deals/:id/submit, as any deal.
   */
  app.post('/v1/deals/:id/purchase', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const sale = await saleOfCaller(d, req, reply);
    if (!sale) return;
    const body = (req.body as any) ?? {};
    // Not a uuid: no such supplier (and never a raw database error on the cast).
    const supplierId: string | null = typeof body.supplierId === 'string' && UUID_RE.test(body.supplierId) ? body.supplierId : null;
    const [shape, live, isTrader, supplierRow, invites, decimals] = await Promise.all([
      saleForPurchase(d, sale), d.repo.liveLinkOfSale(sale.id), d.repo.isTrader(u.userId),
      supplierId ? d.repo.customerByUserId(supplierId) : Promise.resolve(null),
      supplierId ? d.repo.invitesFor([supplierId]) : Promise.resolve(new Map()),
      d.decimals(sale),
    ]);
    // An invited supplier who has not registered yet deals as the account the invitation opens: public, crypto.
    const invited = !!supplierId && invites.get(supplierId)?.status === 'PENDING';
    const supplier = supplierRow
      ? { userId: supplierRow.userId, rails: supplierRow.rails, currencies: (await d.repo.listBankAccounts(supplierRow.userId)).map((a: any) => a.currency) }
      : invited ? { userId: supplierId!, rails: 'CRYPTO' as const, currencies: [] } : null;
    const checked = checkPurchase({
      sale: shape, hasLiveLink: !!live, callerIsTrader: isTrader, callerId: u.userId, supplier, amounts: body.amounts, decimals,
    });
    if (!checked.ok) return sendRefusal(reply, checked.refusal);

    const contacts = await d.repo.listContacts();
    const supplierCountry = contacts.find((c: any) => c.userId === supplierId)?.country ?? undefined;
    let purchase: any;
    for (let attempt = 1; ; attempt++) {
      try {
        purchase = await d.repo.create({
          reference: d.newReference(),
          buyerId: u.userId, sellerId: supplierId!,
          fundingCurrency: sale.fundingCurrency, payoutCurrency: sale.payoutCurrency,
          totalAmount: checked.total, fundedAmount: checked.total,
          // A purchase holds no money and pays no fee: only the sale's escrow moves anything.
          feeBps: 0, feeAmount: '0', feePayer: 'BUYER',
          context: d.emptyContext,
          privacy: 'SECURE', rail: sale.rail, currency: sale.currency ?? undefined, bankId: sale.bankId ?? undefined,
          settlementChain: 'securex', b2bRole: 'PURCHASE',
          assetDescription: typeof body.assetDescription === 'string' ? body.assetDescription : sale.assetDescription ?? undefined,
          productType: sale.productType ?? undefined,
          // The trader buys: their country is the one the sale's seller was given.
          buyerCountry: sale.sellerCountry ?? undefined, sellerCountry: supplierCountry, governingLawCountry: supplierCountry,
          hsCode: sale.hsCode ?? undefined, originCountry: sale.originCountry ?? undefined, destinationCountry: sale.destinationCountry ?? undefined,
        });
        break;
      } catch (e) {
        if (pgErrorCode(e) !== '23505' || attempt >= 5) throw e;
      }
    }
    await d.repo.createPurchaseMilestones(purchase.id, checked.lines);
    const fees = await d.repo.getFeeSettings();
    const b2bFeeBps = b2bFeeFor(fees.b2bFeeBps, Number(sale.feeBps) - Number(sale.b2bFeeBps ?? 0));
    if (!(await d.repo.linkPurchase({ saleId: sale.id, purchaseId: purchase.id, traderId: u.userId, b2bFeeBps }))) {
      await d.repo.cancelDeal(purchase.id, 'system');
      return sendRefusal(reply, SALE_NOT_LINKABLE);
    }
    // Both deals in one line: the platform log only, never either deal's own history (each party reads theirs).
    await d.repo.recordAudit(null, actorOf(u), 'B2B_LINKED', { saleDealId: sale.id, purchaseDealId: purchase.id, traderId: u.userId, b2bFeeBps });
    return reply.code(201).send(await d.repo.get(purchase.id));
  });

  /** New amounts for a purchase the supplier sent back to DRAFT (spec §2 "Supplier rejects"), checked as at creation. */
  app.put('/v1/deals/:id/purchase', { preHandler: d.requireAuth }, async (req, reply) => {
    const sale = await saleOfCaller(d, req, reply);
    if (!sale) return;
    // The trader's rider signature, given when they accept the sale, is over the purchase amounts as they are then;
    // the escrow is given the table rebuilt from them (b2b/rider.ts). Past PROPOSED they are fixed. The purchase's own
    // DRAFT check (replacePurchaseAmounts) holds this too today; this does not lean on it.
    if (sale.state !== 'PROPOSED') {
      return reply.code(409).send({ error: 'the purchase can no longer be changed: the sale was accepted' });
    }
    const link = await d.repo.liveLinkOfSale(sale.id);
    if (!link || link.state !== 'LINKED') return sendRefusal(reply, SALE_NOT_LINKABLE);
    const checked = checkAmounts(await saleForPurchase(d, sale), ((req.body as any) ?? {}).amounts, await d.decimals(sale));
    if (!checked.ok) return sendRefusal(reply, checked.refusal);
    if (!(await d.repo.replacePurchaseAmounts(link.purchaseDealId, checked.lines, checked.total))) {
      return reply.code(409).send({ error: 'the purchase can be changed only while it is a draft: your supplier has it' });
    }
    return reply.send(await d.repo.get(link.purchaseDealId));
  });

  /**
   * The trader forwards a purchase document to the sale (spec §3): the web app warns first that it may name the
   * supplier. Only the purchase's buyer (the trader), only while the link stands.
   */
  app.post('/v1/deals/:id/documents/:docId/forward', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, docId } = req.params as any;
    if (!UUID_RE.test(String(id)) || !UUID_RE.test(String(docId))) return reply.code(404).send({ error: 'not_found' });
    const purchase = await d.loadDealForCaller(req, reply, String(id));
    if (!purchase) return;
    if (purchase.b2bRole !== 'PURCHASE' || u?.role !== 'CUSTOMER' || u.userId !== purchase.buyerId) return reply.code(404).send({ error: 'not_found' });
    const link = await d.repo.linkOfPurchase(purchase.id);
    if (!link || link.state === 'CANCELLED') return reply.code(404).send({ error: 'not_found' });
    const copy = await d.repo.forwardDocument(purchase.id, String(docId), link.saleDealId, u.userId);
    if (!copy) return reply.code(404).send({ error: 'document not found' });
    return reply.code(201).send(copy);
  });

  /**
   * SettlX closes a dispute on a purchase milestone (spec §4): the milestone goes back to its earlier state. No
   * money moves: a purchase holds none.
   */
  app.post('/v1/deals/:id/milestones/:seq/resolve', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const n = seqParam(seq);
    if (n === null) return reply.code(400).send({ error: 'the milestone number is a whole number from 1 to 99' });
    const deal = UUID_RE.test(String(id)) ? await d.repo.get(String(id)) : null;
    if (!deal || deal.b2bRole !== 'PURCHASE') return reply.code(404).send({ error: 'not_found' });
    const m = await d.repo.getMilestone(deal.id, n);
    if (!m || m.state !== 'DISPUTED') return sendRefusal(reply, NOT_DISPUTED);
    if (!(await d.requireStepUp(req, reply, { op: 'b2b-resolve', dealId: deal.id, milestoneSeq: n }))) return;
    const to = await d.repo.resolvePurchaseDispute(deal.id, n);
    if (!to) return sendRefusal(reply, NOT_DISPUTED);
    await d.repo.recordAudit(deal.id, u.sub, 'B2B_DISPUTE_RESOLVED', { seq: n, to });
    return reply.send({ seq: n, state: to });
  });

  /**
   * SettlX records a sale release the escrow made whose bookkeeping failed afterwards (the platform alarm
   * B2B_RELEASE_UNRECORDED, b2b/sale-split.ts). Nothing else ever records it: the release nonce is spent, so the release
   * routes cannot run again, and the split holds the sale (chain ahead of the database) until it is recorded. The
   * bookkeeping is the release routes' own (recordMilestoneReleased: the milestone RELEASED and the supplier's payout
   * DUE), run only for a milestone not recorded as released, and only when the chain, read failing closed, shows it:
   * the escrow consumed that milestone's release nonce, what it released to the seller covers every recorded release
   * and this tranche, and the operator's transaction is that release (b2b/release-proof.ts).
   */
  app.post('/v1/admin/deals/:id/milestones/:seq/record-release', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const n = seqParam(seq);
    if (n === null) return reply.code(400).send({ error: 'the milestone number is a whole number from 1 to 99' });
    const txHash = (req.body as any)?.txHash;
    if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return reply.code(400).send({ error: "txHash is the release's transaction hash on the SecureX chain (0x and 64 hex digits)" });
    }
    const sale = UUID_RE.test(String(id)) ? await d.repo.get(String(id)) : null;
    if (!sale || sale.b2bRole !== 'SALE') return reply.code(404).send({ error: 'not_found' });
    const m = await d.repo.getMilestone(sale.id, n);
    if (!m) return reply.code(404).send({ error: 'milestone not found' });
    if (m.state === 'RELEASED') return reply.code(409).send({ error: 'this milestone is already recorded as released' });
    // Which milestone the escrow released, not only how much: on equal tranches the sum below cannot tell them apart,
    // and recording the wrong one would leave the real release unrecorded for good and the other one unreleasable.
    let spent: boolean;
    try {
      spent = await d.releaseNonceUsed(sale, n);
    } catch (e) {
      (req as any).log?.warn?.({ dealId: sale.id, seq: n, err: (e as Error).message }, 'record-release: the release nonce could not be read');
      return reply.code(502).send({ error: 'the escrow could not be read to check this release: nothing was recorded, try again' });
    }
    if (!spent) return sendRefusal(reply, RELEASE_NOT_ON_CHAIN);
    const ms = await d.repo.listMilestones(sale.id);
    const shape = {
      total: ethers.parseUnits(String(sale.totalAmount), await d.decimals(sale)),
      milestones: ms.map((x: any) => ({ seq: x.seq, pct: Number(x.pct), state: x.state })),
    };
    const dbReleased = releasedInDb(shape);
    let chainReleased: bigint;
    try {
      chainReleased = await d.releasedToSeller(sale);
    } catch (e) {
      (req as any).log?.warn?.({ dealId: sale.id, err: (e as Error).message }, 'record-release: the escrow could not be read');
      return reply.code(502).send({ error: 'the escrow could not be read to check this release: nothing was recorded, try again' });
    }
    if (chainReleased < dbReleased + trancheOf(shape, shape.total, n)) {
      return sendRefusal(reply, { ...RELEASE_NOT_ON_CHAIN, error: "the escrow has not released this milestone's tranche to the seller: there is no release to record" });
    }
    // The hash goes into the milestone, its proposal, the settlement and the compliance record: it must be this release,
    // read from the chain (failing closed), never taken on the operator's word.
    let notThis: string | null;
    try {
      notThis = await d.releaseTxRefusal(sale, n, txHash);
    } catch (e) {
      (req as any).log?.warn?.({ dealId: sale.id, seq: n, err: (e as Error).message }, 'record-release: the transaction could not be read');
      return reply.code(502).send({ error: 'the transaction could not be read from the chain: nothing was recorded, try again' });
    }
    if (notThis) return sendRefusal(reply, { ...RELEASE_TX_MISMATCH, error: notThis });
    if (!(await d.requireStepUp(req, reply, { op: 'b2b-record-release', dealId: sale.id, milestoneSeq: n }))) return;
    try {
      await d.recordRelease(sale, { id: m.id, seq: m.seq }, txHash);
    } catch (e) {
      (req as any).log?.warn?.({ dealId: sale.id, seq: n, err: (e as Error).message }, 'record-release: the bookkeeping failed');
      return reply.code(502).send({ error: `the release could not be recorded: ${(e as Error).message}` });
    }
    // The platform log, beside the alarm it answers.
    await d.repo.recordAudit(null, actorOf(u), 'B2B_RELEASE_RECORDED_BY_OPERATOR', {
      saleDealId: sale.id, seq: n, txHash, chainReleased: chainReleased.toString(), dbReleased: dbReleased.toString(),
    });
    return reply.send({ seq: n, state: 'RELEASED' });
  });
}
