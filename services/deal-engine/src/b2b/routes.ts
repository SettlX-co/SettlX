import type { FastifyInstance } from 'fastify';
import type { DealRepository } from '../deal.repository';
import type { StepUpOperation } from '../step-up';
import { UUID_RE } from '../modes-guards';
import { sendRefusal } from './refusals';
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
}
