import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  INSPECTION_FILE_KINDS, INSPECTION_ORDER_ENDED, INSPECTION_ORDER_STATUSES, inspectionSiteMissing, nextInspectionActor,
  parseInspectionSite, parseInspectionWindow, rankOffers,
} from '@settlx/shared';
import type { InspectionFileKind } from '@settlx/shared';
import type { DealRepository } from '../deal.repository';
import type { SecurexAction } from '../securex/actions';
import { keys } from '../crypto';
import { openDealDocument, sealDealDocument } from '../doc-crypto';
import { putBlob, getBlob } from '../blob-store';
import { btcProductRefusal, UUID_RE } from '../modes-guards';
import { InspectionRefused } from './refusals';
import * as machine from './order-machine';
import type { FundPort, MachineCtx } from './order-machine';
import { inboxItems, type InboxDeal } from './inbox';
import { outspectionRequest } from './summary';
import { toMilestoneInspection } from './milestone-terms';
import { feeBaseUnits } from './securex-fund';
import type { InspectionOrder, InspectionStore } from './types';

type Guard = (req: any, reply: any) => Promise<any>;

/** What the routes take from server.ts: its guards and the SecureX helpers that live there. */
export interface InspectionRouteDeps {
  repo: DealRepository;
  store: InspectionStore;
  ctx: MachineCtx;
  requireAuth: Guard;
  /** SettlX operators only: requireOperator would also admit a partner bank's read-only operators. */
  requireSettlx: Guard;
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  gateSecurexApproval: (reply: any, deal: any, approver: string, action: SecurexAction, body: any, extra?: { chargeAmount?: bigint }) => Promise<boolean>;
  chargeSignPayload: (deal: any, userId: string, action: SecurexAction, amount: bigint)
    => Promise<{ payload: unknown; address: string } | { refusal: { status: number; code: string; error: string } }>;
  fund: (deal: any) => Promise<FundPort>;
  isSecurex: (deal: any) => boolean;
  contentDisposition: (disposition: 'attachment' | 'inline', filename: string) => string;
}

const today = () => new Date().toISOString().slice(0, 10);
const actorOf = (u: any): string => String(u.userId ?? u.sub);
const isSettlx = (u: any): boolean => u?.role === 'OPERATOR' && u?.institution === 'SETTLX';

function partyOf(u: any, deal: any): 'BUYER' | 'SELLER' | null {
  if (u?.role !== 'CUSTOMER' || !u.userId) return null;
  if (u.userId === deal.buyerId) return 'BUYER';
  if (u.userId === deal.sellerId) return 'SELLER';
  return null;
}

/** The currency every offer is entered in: a fiat deal's own, otherwise the token the deal is funded in. */
export function dealCurrency(deal: { rail?: string | null; currency?: string | null; fundingCurrency: string }): string {
  return deal.rail === 'FIAT' && deal.currency ? deal.currency : deal.fundingCurrency;
}

/** The SecureX charge an order's fee is: its milestone, in its charge slot (securex/nonces.ts). */
function chargeAction(o: InspectionOrder): SecurexAction {
  return o.chargeSlot ? { kind: 'charge', seq: o.milestoneSeq, slot: o.chargeSlot } : { kind: 'charge', seq: o.milestoneSeq };
}

/** A typed payload carries uint256 values: JSON has no bigint, and a Number would lose precision. */
const plainJson = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

function sendRefusal(reply: any, e: unknown) {
  if (e instanceof InspectionRefused) return reply.code(e.status).send({ error: e.message, ...(e.code ? { code: e.code } : {}) });
  throw e;
}

function milestoneView(m: any) {
  return {
    seq: m.seq, title: m.title, state: m.state,
    scopes: m.inspectionScopes ?? [], criteria: m.inspectionCriteria ?? [], goods: m.inspectionGoods ?? null,
    site: m.inspectionSite ?? null, window: m.inspectionWindow ?? null, waivedAt: m.inspectionWaivedAt ?? null,
    siteMissing: inspectionSiteMissing(m),
  };
}

const frozen = (reply: any) => reply.code(409).send({
  error: 'the inspection terms are part of the deal: they are fixed once the seller has accepted', code: 'INSPECTION_TERMS_FROZEN',
});
const needsSecurex = (reply: any) => reply.code(409).send({
  error: 'inspections are available on deals that settle on SecureX only', code: 'INSPECTION_NEEDS_SECUREX',
});
/** No inspection on a deal in BTC: none can be charged to its fund (modes-guards.ts). True when it has answered. */
const refusedInBtc = (reply: any, deal: any): boolean => {
  const r = btcProductRefusal(deal, 'INSPECTION');
  if (r) reply.code(r.status).send({ error: r.error, code: r.code });
  return !!r;
};
const notFound = (reply: any, what = 'not_found') => reply.code(404).send({ error: what });

/** A milestone's number from the URL: 1 to 99, as the charge nonces allow (securex/nonces.ts); null for anything else. */
export function seqParam(raw: unknown): number | null {
  const s = String(raw);
  return /^\d{1,2}$/.test(s) && Number(s) >= 1 ? Number(s) : null;
}
const badSeq = (reply: any) => reply.code(400).send({ error: 'the milestone number is a whole number from 1 to 99' });

export function registerInspectionRoutes(app: FastifyInstance, d: InspectionRouteDeps): void {
  /**
   * An order as both screens show it: who acts next, its offers ranked, its results, its files without their storage fields.
   * `seesRefundRef`: the caller is the buyer or SettlX. The refund's bank reference names the buyer's account
   * movements (sealed for that reason, crypto/schema-map.ts): the seller sees that the refund was paid, not how.
   */
  /**
   * Whether the escrow took an order's charge nonce, and what that charge
   * took, for a cancellation (order-machine.ts cancelOrder). The fund is
   * built only when asked: most cancellations need no chain read.
   */
  const chargeCheck = (deal: any): machine.ChargeCheck => (d.isSecurex(deal)
    ? {
      chargeExecuted: async (seq, slot) => (await d.fund(deal)).chargeExecuted(seq, slot),
      chargedFee: async (seq, slot) => (await d.fund(deal)).chargedFee(seq, slot),
    }
    : null);

  const orderView = async (order: InspectionOrder, seesRefundRef: boolean) => {
    const [offers, results, files] = await Promise.all([
      machine.currentOffers(d.ctx, order.id), d.store.results(order.id), d.store.files(order.id),
    ]);
    return {
      ...order,
      refundRef: seesRefundRef ? order.refundRef : null,
      nextActor: nextInspectionActor(order),
      offers: rankOffers(offers),
      results,
      // A file is read through GET /v1/inspections/files/:fileId; where it is stored and its key material stay here.
      files: files.map(({ storageRef: _s, iv: _i, authTag: _a, wrappedKey: _w, ...f }) => f),
    };
  };

  /** The deal, if the caller may read its inspections: one of its parties, or a SettlX operator. Answers 404 otherwise. */
  const readableDeal = async (req: any, reply: any, dealId: string) => {
    if (!UUID_RE.test(String(dealId))) { notFound(reply); return null; }
    const deal = await d.loadDealForCaller(req, reply, dealId);
    if (!deal) return null;
    if (!partyOf(req.user, deal) && !isSettlx(req.user)) { notFound(reply); return null; }
    return deal;
  };

  /** One of this deal's orders: an order id names an order of the deal in the URL, or nothing. */
  const orderOfDeal = async (reply: any, dealId: string, orderId: string) => {
    const order = UUID_RE.test(String(orderId)) ? await d.store.order(orderId) : null;
    if (!order || order.dealId !== dealId) { notFound(reply, 'inspection order not found'); return null; }
    return order;
  };

  /**
   * The deal, order and offer an offer step names, for the deal's buyer, on a
   * SecureX deal, while the offer can still be accepted; null once it has
   * answered. Checked before the gate keeps any signature: a signature is
   * kept only for an offer the machine would take.
   */
  const buyerOffer = async (req: any, reply: any) => {
    const { id, oid, offerId } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return null;
    if (partyOf(req.user, deal) !== 'BUYER') { reply.code(403).send({ error: 'only the buyer accepts an inspection offer' }); return null; }
    if (!d.isSecurex(deal)) { needsSecurex(reply); return null; }
    if (refusedInBtc(reply, deal)) return null;
    // Inspections are ordered and paid while the deal is active: no fee is charged to a fund of a deal that has moved on.
    if (deal.state !== 'ACTIVE') { reply.code(409).send({ error: 'inspection offers are accepted while the deal is active', code: 'INSPECTION_DEAL_NOT_ACTIVE' }); return null; }
    const order = await orderOfDeal(reply, deal.id, oid);
    if (!order) return null;
    const m = await d.repo.getMilestone(deal.id, order.milestoneSeq);
    if (m?.inspectionWaivedAt) {
      reply.code(409).send({ error: 'you waived the inspection on this milestone: no offer can be accepted', code: 'INSPECTION_MILESTONE_WAIVED' });
      return null;
    }
    if (order.status !== 'QUOTED') {
      reply.code(409).send({ error: `the inspection order is ${order.status}: it cannot accept an offer now`, code: 'INSPECTION_WRONG_STATUS' });
      return null;
    }
    const offer = (await machine.currentOffers(d.ctx, order.id)).find((x) => x.id === offerId);
    if (!offer) { notFound(reply, 'offer not found on this order'); return null; }
    if (offer.status === 'EXPIRED') {
      reply.code(409).send({ error: `this offer was valid until ${offer.validUntil}: ask for a new one`, code: 'OFFER_EXPIRED' });
      return null;
    }
    if (offer.status !== 'OPEN') {
      reply.code(409).send({ error: `this offer is ${offer.status}`, code: 'INSPECTION_WRONG_STATUS' });
      return null;
    }
    return { deal, order, offer };
  };

  // ---- the parties ---------------------------------------------------------

  app.get('/v1/deals/:id/inspections', { preHandler: d.requireAuth }, async (req, reply) => {
    const deal = await readableDeal(req, reply, (req.params as any).id);
    if (!deal) return;
    const ms = (await d.repo.listMilestones(deal.id)).filter((m: any) => m.inspectionRequired);
    const orders = await d.store.ordersOf(deal.id);
    const seesRefundRef = partyOf((req as any).user, deal) === 'BUYER' || isSettlx((req as any).user);
    return reply.send({
      currency: dealCurrency(deal), milestones: ms.map(milestoneView), orders: await Promise.all(orders.map((o) => orderView(o, seesRefundRef))),
    });
  });

  // The seller names where and when the goods can be inspected while the deal is negotiated; the buyer may correct it too.
  app.put('/v1/deals/:id/milestones/:seq/inspection-site', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id } = req.params as any;
    const seq = seqParam((req.params as any).seq);
    if (seq === null) return badSeq(reply);
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    const party = partyOf(u, deal);
    if (!party) return reply.code(403).send({ error: 'only the buyer or the seller of this deal sets the inspection site' });
    if (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED') return frozen(reply);
    const body = (req.body as any) ?? {};
    const site = parseInspectionSite(body.site);
    if (!site.ok) return reply.code(400).send({ error: site.error });
    const window = parseInspectionWindow(body.window, today());
    if (!window.ok) return reply.code(400).send({ error: window.error });
    try {
      await d.repo.setInspectionSite(deal.id, seq, site.value, window.value);
    } catch (e: any) {
      if (e?.message === 'INSPECTION_TERMS_FROZEN') return frozen(reply);
      if (e?.message === 'MILESTONE_NOT_INSPECTED') return reply.code(409).send({ error: 'this milestone has no inspection' });
      throw e;
    }
    // The address and the contact stay out of the log: they are in the sealed milestone row.
    await d.repo.recordAudit(deal.id, actorOf(u), 'INSPECTION_SITE_SET', {
      seq, by: party, siteType: site.value.siteType, country: site.value.country, window: window.value,
    });
    return reply.send(milestoneView(await d.repo.getMilestone(deal.id, seq)));
  });

  // The exact message the buyer signs to accept an offer: a guaranty-fund charge of its price, in the order's charge slot.
  app.get('/v1/deals/:id/inspections/orders/:oid/offers/:offerId/sign', { preHandler: d.requireAuth }, async (req, reply) => {
    const found = await buyerOffer(req, reply);
    if (!found) return;
    const fund = await d.fund(found.deal);
    const r = await d.chargeSignPayload(found.deal, (req as any).user.userId, chargeAction(found.order),
      feeBaseUnits(found.offer.price, fund.decimals));
    if ('refusal' in r) return reply.code(r.refusal.status).send({ error: r.refusal.error, code: r.refusal.code });
    // The price and the token's decimals let the browser check the message's amount against the offer it clicked before signing.
    return reply.send(plainJson({ payload: r.payload, address: r.address, price: found.offer.price, decimals: fund.decimals }));
  });

  // Accepting is signing the fee: the signature is checked and kept, then the order machine charges the fund.
  app.post('/v1/deals/:id/inspections/orders/:oid/offers/:offerId/accept', { preHandler: d.requireAuth }, async (req, reply) => {
    const found = await buyerOffer(req, reply);
    if (!found) return;
    const fund = await d.fund(found.deal);
    // The offer's price, exactly: the fund port pays only a kept signature over the fee the order then records.
    const amount = feeBaseUnits(found.offer.price, fund.decimals);
    if (!(await d.gateSecurexApproval(reply, found.deal, 'BUYER', chargeAction(found.order), (req.body as any) ?? {}, { chargeAmount: amount }))) return;
    try {
      const order = await machine.acceptOffer(d.ctx, found.order.id, found.offer.id, fund, actorOf((req as any).user));
      return reply.send(await orderView(order, true));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/deals/:id/inspections/orders/:oid/accept-with-reserve', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, oid } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer accepts a conditional result' });
    const order = await orderOfDeal(reply, deal.id, oid);
    if (!order) return;
    const raw = (req.body as any)?.note;
    const note = typeof raw === 'string' ? raw.trim().slice(0, 1000) : '';
    try { return reply.send(await orderView(await machine.acceptWithReserve(d.ctx, order.id, actorOf(u), note), true)); }
    catch (e) { return sendRefusal(reply, e); }
  });

  // Once the deal is agreed. Before that, the buyer simply unticks the inspection on the milestone.
  app.post('/v1/deals/:id/milestones/:seq/inspection/waive', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id } = req.params as any;
    const seq = seqParam((req.params as any).seq);
    if (seq === null) return badSeq(reply);
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer waives an inspection' });
    if (deal.state !== 'ACCEPTED' && deal.state !== 'ACTIVE') {
      return reply.code(409).send({ error: 'an inspection is waived once the deal is agreed; before that, untick it on the milestone' });
    }
    const m = await d.repo.getMilestone(deal.id, seq);
    if (!m) return notFound(reply, 'milestone not found');
    if (m.state === 'RELEASED') return reply.code(409).send({ error: 'this milestone is already released' });
    try {
      await machine.waive(d.ctx, deal.id, toMilestoneInspection(m), actorOf(u), chargeCheck(deal));
      return reply.send({ ok: true });
    } catch (e) { return sendRefusal(reply, e); }
  });

  // A new order after a fail or a cancellation; SettlX also uses it to open an order validation could not.
  app.post('/v1/deals/:id/milestones/:seq/inspection/reopen', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id } = req.params as any;
    const seq = seqParam((req.params as any).seq);
    if (seq === null) return badSeq(reply);
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER' && !isSettlx(u)) return reply.code(403).send({ error: 'the buyer or SettlX orders a new inspection' });
    if (refusedInBtc(reply, deal)) return;
    if (deal.state !== 'ACTIVE') return reply.code(409).send({ error: 'inspections are ordered while the deal is active' });
    const m = await d.repo.getMilestone(deal.id, seq);
    if (!m) return notFound(reply, 'milestone not found');
    // A racing order on the milestone (its unique index) comes back as the machine's 409.
    try { return reply.send(await orderView(await machine.reopen(d.ctx, deal.id, toMilestoneInspection(m), actorOf(u)), true)); }
    catch (e) { return sendRefusal(reply, e); }
  });

  // The file's own deal decides who may read it: its parties and SettlX.
  app.get('/v1/inspections/files/:fileId', { preHandler: d.requireAuth }, async (req, reply) => {
    const { fileId } = req.params as any;
    const file = UUID_RE.test(String(fileId)) ? await d.store.file(fileId) : null;
    if (!file) return notFound(reply);
    if (!(await readableDeal(req, reply, file.dealId))) return;
    let plaintext: Buffer;
    try { plaintext = await openDealDocument(keys(), file, await getBlob(file.storageRef)); }
    catch { return reply.code(502).send({ error: 'decryption/integrity check failed' }); }
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Disposition', d.contentDisposition('attachment', file.filename));
    return reply.send(plaintext);
  });

  // What waits on the caller across their deals (inbox.ts): the app polls it, having no push channel.
  app.get('/v1/inspections/inbox', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    if (u.role !== 'CUSTOMER' || !u.userId || (u.party !== 'BUYER' && u.party !== 'SELLER')) return reply.send([]);
    const page = await d.repo.list(u.party === 'BUYER' ? { buyerId: u.userId, limit: 200 } : { sellerId: u.userId, limit: 200 });
    const deals: InboxDeal[] = [];
    for (const deal of page.items as any[]) {
      if (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED' && deal.state !== 'ACTIVE') continue;
      deals.push({
        id: deal.id, reference: deal.reference, state: deal.state, buyerId: deal.buyerId, sellerId: deal.sellerId,
        milestones: deal.state === 'ACTIVE' ? [] : await d.repo.listMilestones(deal.id),
        orders: deal.state === 'ACTIVE' ? await d.store.ordersOf(deal.id) : [],
      });
    }
    return reply.send(inboxItems(u.userId, deals));
  });

  // ---- the SettlX operator console ------------------------------------------

  app.get('/v1/inspections/queue', { preHandler: d.requireSettlx }, async (req, reply) => {
    const all = (req.query as any)?.all === '1';
    const statuses = all ? INSPECTION_ORDER_STATUSES : INSPECTION_ORDER_STATUSES.filter((s) => !INSPECTION_ORDER_ENDED.includes(s));
    const deals = new Map<string, any>();
    const rows = [];
    // A cancelled order that still owes the buyer a refund stays in the queue until SettlX records paying it.
    const openRefunds = all ? [] : (await d.store.listQueue(['CANCELLED'])).filter((o) => nextInspectionActor(o) === 'OPERATOR');
    for (const o of [...(await d.store.listQueue(statuses)), ...openRefunds]) {
      if (!deals.has(o.dealId)) deals.set(o.dealId, await d.repo.get(o.dealId));
      const m = await d.repo.getMilestone(o.dealId, o.milestoneSeq);
      rows.push({
        ...o, nextActor: nextInspectionActor(o),
        dealReference: deals.get(o.dealId)?.reference ?? o.dealId.slice(0, 8), milestoneTitle: m?.title ?? '',
      });
    }
    return reply.send(rows);
  });

  app.get('/v1/inspections/orders/:oid', { preHandler: d.requireSettlx }, async (req, reply) => {
    const { oid } = req.params as any;
    const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
    if (!order) return notFound(reply, 'inspection order not found');
    const deal = await d.repo.get(order.dealId);
    const m = await d.repo.getMilestone(order.dealId, order.milestoneSeq);
    if (!deal || !m) return notFound(reply, "the order's deal or milestone is gone");
    const mv = milestoneView(m);
    // Flagged when a chain read found the order's charge nonce spent paying someone else (order-machine.ts chargeOnChain),
    // while the order is live: what offers settle-foreign-charge, which proves it from the chain again. A yes or no, never the payee.
    const foreignPayee = !INSPECTION_ORDER_ENDED.includes(order.status) && (await d.repo.getAudit(order.dealId)).some((e: any) =>
      e.eventType === 'INSPECTION_CHARGE_AMOUNT_UNKNOWN' && e.payload?.orderId === order.id && e.payload?.foreignPayee === true);
    return reply.send({
      order: await orderView(order, true),
      foreignPayee,
      deal: { id: deal.id, reference: deal.reference, state: deal.state, currency: dealCurrency(deal) },
      milestone: mv,
      summary: outspectionRequest({
        deal: {
          reference: deal.reference, productType: deal.productType ?? null, assetDescription: deal.assetDescription ?? null,
          hsCode: deal.hsCode ?? null, incoterm: deal.incoterm ?? null,
          originCountry: deal.originCountry ?? null, destinationCountry: deal.destinationCountry ?? null,
        },
        milestone: {
          seq: m.seq, title: m.title, description: m.description ?? null, scopes: mv.scopes, criteria: mv.criteria,
          goods: mv.goods, site: mv.site, window: mv.window,
        },
        today: today(),
      }),
    });
  });

  /**
   * An operator step on an order: load it and its deal, run the machine,
   * answer with the order as the console shows it. SettlX may act on any
   * deal's order; the order names its deal, never the request.
   */
  const operatorStep = (path: string, step: (order: InspectionOrder, body: any, actor: string, deal: any) => Promise<unknown>) =>
    app.post(path, { preHandler: d.requireSettlx }, async (req, reply) => {
      const { oid } = req.params as any;
      const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
      if (!order) return notFound(reply, 'inspection order not found');
      const deal = await d.repo.get(order.dealId);
      if (!deal) return notFound(reply, "the order's deal is gone");
      try { await step(order, (req.body as any) ?? {}, actorOf((req as any).user), deal); }
      catch (e) { return sendRefusal(reply, e); }
      return reply.send(await orderView((await d.store.order(order.id))!, true));
    });

  operatorStep('/v1/inspections/orders/:oid/quoting', (o, b, actor) =>
    machine.markQuoting(d.ctx, o.id, String(b.externalRef ?? ''), actor));
  operatorStep('/v1/inspections/orders/:oid/offers', (o, b, actor, deal) =>
    machine.addOffer(d.ctx, o.id, b, dealCurrency(deal), actor));
  operatorStep('/v1/inspections/orders/:oid/schedule', (o, b, actor) =>
    machine.schedule(d.ctx, o.id, String(b.date ?? ''), actor));
  operatorStep('/v1/inspections/orders/:oid/report', async (o, b, actor) => {
    const m = await d.repo.getMilestone(o.dealId, o.milestoneSeq);
    if (!m) throw new InspectionRefused({ status: 404, message: "the order's milestone is gone" });
    return machine.publishReport(d.ctx, o.id, toMilestoneInspection(m).inspectionCriteria ?? [],
      { verdict: String(b.verdict ?? ''), results: Array.isArray(b.results) ? b.results : [] }, actor);
  });
  operatorStep('/v1/inspections/orders/:oid/cancel', (o, b, actor, deal) =>
    machine.cancelOrder(d.ctx, o.id, actor, b.cancellationFee === undefined || b.cancellationFee === null || b.cancellationFee === ''
      ? null : String(b.cancellationFee), chargeCheck(deal)));
  operatorStep('/v1/inspections/orders/:oid/close', async (o, _b, actor, deal) => {
    const m = await d.repo.getMilestone(o.dealId, o.milestoneSeq);
    return machine.closeOrder(d.ctx, o.id, actor, 'OPERATOR', {
      milestoneWaived: !!m?.inspectionWaivedAt, dealOver: deal.state !== 'ACTIVE' && deal.state !== 'DISPUTED',
    });
  });
  // SettlX paid the buyer back what a cancellation after acceptance left owing, outside the escrow.
  operatorStep('/v1/inspections/orders/:oid/refund-paid', (o, b, actor) =>
    machine.recordRefundPaid(d.ctx, o.id, String(b.reference ?? ''), actor));
  // An accepted order whose fee charge was left unconfirmed: asks the chain again, never charging (order-machine.ts reconcileCharge).
  operatorStep('/v1/inspections/orders/:oid/reconcile-charge', async (o, _b, actor, deal) => {
    if (!d.isSecurex(deal)) throw new InspectionRefused({ status: 409, code: 'INSPECTION_NEEDS_SECUREX', message: 'this deal does not settle on SecureX' });
    return machine.reconcileCharge(d.ctx, o.id, await d.fund(deal), actor);
  });
  // An order whose charge nonce the parties spent paying someone else: cancelled owing nothing once the chain shows it (order-machine.ts settleForeignCharge).
  operatorStep('/v1/inspections/orders/:oid/settle-foreign-charge', async (o, _b, actor, deal) => {
    const check = chargeCheck(deal);
    if (!check) throw new InspectionRefused({ status: 409, code: 'INSPECTION_NEEDS_SECUREX', message: 'this deal does not settle on SecureX' });
    return machine.settleForeignCharge(d.ctx, o.id, check, actor);
  });

  // The report, photos and certificates: each encrypted under its own key and stored like LC documents, each a new version, anchored by the machine.
  app.post('/v1/inspections/orders/:oid/files', { preHandler: d.requireSettlx }, async (req, reply) => {
    const { oid } = req.params as any;
    const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
    if (!order) return notFound(reply, 'inspection order not found');
    const kind = String((req.query as any)?.kind ?? '') as InspectionFileKind;
    if (!(INSPECTION_FILE_KINDS as readonly string[]).includes(kind)) {
      return reply.code(400).send({ error: 'kind is REPORT_PDF, PHOTO, LAB_CERT or OTHER' });
    }
    // Checked before anything is stored, so a refused upload leaves no blob behind.
    if (!machine.FILE_STATUSES.includes(order.status)) {
      return reply.code(409).send({ error: `the order is ${order.status}: files are added once an offer is accepted`, code: 'INSPECTION_WRONG_STATUS' });
    }
    if (order.status === 'ACCEPTED' && order.chargeTx === null) {
      return reply.code(409).send({
        error: 'the fee is not yet confirmed as charged to the guaranty fund: check the charge first', code: 'INSPECTION_CHARGE_UNCONFIRMED',
      });
    }
    const file = await (req as any).file();
    if (!file) return reply.code(400).send({ error: 'no file' });
    const id = randomUUID();
    const blob = await sealDealDocument(keys(), { id, dealId: order.dealId }, await file.toBuffer());
    const storageRef = await putBlob(blob.ciphertext);
    const actor = actorOf((req as any).user);
    try {
      const row = await machine.addFile(d.ctx, order.id, {
        id, kind, filename: String(file.filename ?? 'file'), storageRef, iv: blob.iv, authTag: blob.authTag, wrappedKey: blob.wrappedKey, sha256: blob.sha256, uploadedBy: actor,
      }, actor);
      const { storageRef: _s, iv: _i, authTag: _a, wrappedKey: _w, ...shown } = row;
      return reply.code(201).send(shown);
    } catch (e) { return sendRefusal(reply, e); }
  });
}
