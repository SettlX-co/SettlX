import type { FastifyInstance } from 'fastify';
import { ethers } from 'ethers';
import { AccountShortError } from '../accounts/ledger';
import { isBtcDeal } from '../modes-guards';
import { amountsOf, displayToBase } from '../securex/actions';
import { LENDING_BOUNDS, LENDING_KEYS, validLendingSetting, type LendingKey } from '../settings';
import type { StepUpOperation } from '../step-up';
import { loanPosition, maxPrincipal } from './interest';
import { LoanRefused, fundingStartedRefusal, offerRefusal, requestRefusal, type LendingSettings } from './refusals';
import type { LoanStore } from './store';
import { CANCELLABLE, FINANCEABLE_DEAL_STATES, LOAN_STATUSES, OUTSTANDING, isStatus, type DealLoan, type LoanRepayment, type LoanStatus } from './types';
import { loanView } from './view';

type Guard = (req: any, reply: any) => Promise<any>;
type Answer = { status: number; body: unknown };

/** What the loan routes take from server.ts and the loans module (spec §2, §3). */
export interface LoanRouteDeps {
  store: LoanStore;
  repo: {
    isKycApproved(userId: string): Promise<boolean>;
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
    dealRefsFor(ids: string[]): Promise<Record<string, string>>;
    partyNames(userIds: string[]): Promise<Record<string, string>>;
  };
  requireAuth: Guard;
  requireSettlx: Guard;
  requireStepUp: (req: any, reply: any, op: StepUpOperation) => Promise<boolean>;
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  /** Answers 403 ACCOUNT_SECURE_ONLY for a public customer and returns true. */
  refusePublicAccount: (req: any, reply: any) => Promise<boolean>;
  decimals: () => Promise<number>;
  /** A lender wallet is configured (loans/lender-wallet.ts). */
  enabled: () => boolean;
  settings: { get(): Promise<LendingSettings>; set(key: LendingKey, value: number, operatorId: string): Promise<{ from: number; to: number }> };
  repayFromAccount: (i: { loanId: string; userId: string; amount: bigint; decimals: number }) => Promise<LoanRepayment>;
  /** The overdue mark, run now (loans/tick.ts markOverdueLoans). */
  markOverdue: () => Promise<number>;
  /** devnetFund: the issue's transaction; null when one was issued under that reference already (never, under a fresh one). */
  lender: { address(): string | null; balance(): Promise<bigint>; devnetFund(amount: bigint): Promise<string | null> };
  isDevnet: () => Promise<boolean>;
  /** The rails a repayment deposit can be made on. */
  networks: () => string[];
  /** Sanctions screening before money comes in (server.ts screenUserBeforeMoney): answers the refusal and returns false. */
  screenBeforeMoney: (reply: any, userId: string) => Promise<boolean>;
  /** Opens a deposit repaying `loan`, audited as the caller's session. */
  openRepayDeposit: (loan: DealLoan, caller: { userId: string; sub: string }, network: unknown, amount: bigint) => Promise<Answer>;
  devnetPayRepayDeposit: (loan: DealLoan, depositId: string) => Promise<Answer>;
  loanDeposits: (loanId: string) => Promise<unknown[]>;
  now?: () => Date;
}

const isSettlx = (u: any): boolean => u?.role === 'OPERATOR' && u?.institution === 'SETTLX';
const isBorrowerOf = (u: any, deal: { buyerId?: string | null }) => u?.role === 'CUSTOMER' && !!u.userId && u.userId === deal.buyerId;
/** Who sees a deal's loan, here and on the deal page (server.ts GET /v1/deals/:id): its buyer and SettlX's operators. */
export const seesLoan = (u: any, deal: { buyerId?: string | null }): boolean => isSettlx(u) || isBorrowerOf(u, deal);

function sendRefusal(reply: any, e: unknown) {
  if (e instanceof LoanRefused) return reply.code(e.status).send(e.body);
  if (e instanceof AccountShortError) return reply.code(409).send({ error: e.message, code: 'ACCOUNT_SHORT' });
  throw e;
}
const amountInvalid = (reply: any) => reply.code(400).send({ error: 'the amount must be a number above zero', code: 'LOAN_AMOUNT_INVALID' });
const disabled = (reply: any) => reply.code(503).send({ error: 'lending is not available on this deployment', code: 'LENDING_DISABLED' });
const noteOf = (raw: unknown): string | null => {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s && s.length <= 1000 ? s : null;
};

export function registerLoanRoutes(app: FastifyInstance, d: LoanRouteDeps): void {
  const now = d.now ?? (() => new Date());
  const amountOf = (raw: unknown, decimals: number): bigint | null => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    if (!/^\d{1,14}(\.\d{1,18})?$/.test(String(raw).trim())) return null;
    try { return displayToBase(String(raw), decimals); } catch { return null; }
  };
  const view = async (loan: DealLoan, decimals: number, operator: boolean) =>
    loanView(loan, await d.store.repayments(loan.id), now(), decimals, operator || loan.status === 'DECLINED');
  // A back-to-back purchase deal holds no money: never financed. Its role is on the deal; its link in deal_links.
  const isPurchase = async (deal: any): Promise<boolean> => deal.b2bRole === 'PURCHASE' || (await d.store.isPurchaseDeal(deal.id));

  // ---- the buyer -------------------------------------------------------------

  app.get('/v1/deals/:id/loan', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    const operator = isSettlx(u);
    if (!operator && !isBorrowerOf(u, deal)) return reply.code(403).send({ error: 'a loan is between the buyer and SettlX' });
    const decimals = await d.decimals();
    const settings = await d.settings.get();
    const live = await d.store.ofDeal(deal.id);
    // With no live loan, a declined one is shown, with SettlX's reason (interpretation 13); a withdrawn one is not.
    const last = live ? null : (await d.store.allOfDeal(deal.id)).at(-1) ?? null;
    const loan = live ?? (last?.status === 'DECLINED' ? last : null);
    const financeable = deal.rail !== 'FIAT' && !isBtcDeal(deal) && deal.settlementChain === 'securex' && FINANCEABLE_DEAL_STATES.includes(deal.state);
    return reply.send({
      enabled: d.enabled(),
      canRequest: d.enabled() && !live && financeable && !(await isPurchase(deal)) && !(await d.store.fundingStarted(deal.id)),
      maxAmount: ethers.formatUnits(maxPrincipal(amountsOf(deal, decimals).total, settings.loanMaxPct), decimals),
      maxPct: settings.loanMaxPct, maxTermDays: settings.loanMaxTermDays,
      networks: d.networks(), devnet: await d.isDevnet(),
      loan: loan ? await view(loan, decimals, operator) : null,
      deposits: live ? await d.loanDeposits(live.id) : [],
    });
  });

  app.post('/v1/deals/:id/loan', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can ask SettlX to finance it" });
    const b = (req.body as any) ?? {};
    const decimals = await d.decimals();
    // Missing, not a plain number, or not above zero: refused with the code the app reads, as the repayments are.
    const amount = amountOf(b.amount, decimals);
    if (amount === null || amount <= 0n) return amountInvalid(reply);
    const settings = await d.settings.get();
    const refusal = requestRefusal({
      deal, isPurchase: await isPurchase(deal), kycApproved: await d.repo.isKycApproved(u.userId),
      fundingStarted: await d.store.fundingStarted(deal.id),
      priceBase: amountsOf(deal, decimals).total, amount, termDays: b.termDays,
      hasLiveLoan: !!(await d.store.ofDeal(deal.id)), hasOverdueLoan: await d.store.hasOverdue(u.userId), settings,
    });
    if (refusal) return sendRefusal(reply, refusal);
    try {
      const loan = await d.store.request({ dealId: deal.id, borrowerId: u.userId, requestedAmount: amount, termDays: b.termDays });
      await d.repo.recordAudit(null, u.sub, 'LOAN_REQUESTED', { loanId: loan.id, dealId: deal.id, amount: loan.requestedAmount.toString(), termDays: loan.termDays });
      return reply.code(201).send(await view(loan, decimals, false));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/deals/:id/loan/accept', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can accept SettlX's offer" });
    const loan = await d.store.ofDeal(deal.id);
    if (!loan || loan.status !== 'OFFERED' || loan.principal == null || loan.aprBps == null) {
      return reply.code(409).send({ error: 'there is no offer to accept on this deal' });
    }
    if (!FINANCEABLE_DEAL_STATES.includes(deal.state)) return reply.code(409).send({ error: 'the deal is funded already: the offer can no longer be accepted' });
    // A funding begun may have brought the whole price from the account already: a loan accepted now would be paid in on top.
    const started = fundingStartedRefusal(await d.store.fundingStarted(deal.id));
    if (started) return sendRefusal(reply, started);
    const decimals = await d.decimals();
    const terms = { principal: ethers.formatUnits(loan.principal, decimals), aprBps: loan.aprBps, termDays: loan.termDays };
    const b = (req.body as any) ?? {};
    const changed = { error: 'the offer changed since you read it: read it again', code: 'LOAN_OFFER_CHANGED' };
    if (String(b.principal) !== terms.principal || Number(b.aprBps) !== terms.aprBps || Number(b.termDays) !== terms.termDays) {
      return reply.code(409).send(changed);
    }
    if (!(await d.requireStepUp(req, reply, { op: 'loan-accept', loanId: loan.id, ...terms }))) return;
    // Read again, under the deal row's lock, with the write: the passkey ceremony takes a while, and a funding
    // claimed meanwhile would never count a loan accepted after it read the deal's loan.
    const accepted = await d.store.transitionBeforeFunding(loan.id, deal.id, ['OFFERED'], { status: 'ACCEPTED', acceptedAt: now() },
      { principal: loan.principal, aprBps: loan.aprBps, termDays: loan.termDays });
    if (accepted === 'started') return sendRefusal(reply, fundingStartedRefusal(true));
    if (!accepted) return reply.code(409).send(changed);
    await d.repo.recordAudit(null, u.sub, 'LOAN_ACCEPTED', { loanId: loan.id, dealId: deal.id, ...terms });
    return reply.send(await view(accepted, decimals, false));
  });

  app.post('/v1/deals/:id/loan/cancel', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can withdraw its loan" });
    const loan = await d.store.ofDeal(deal.id);
    if (!loan || !isStatus(loan.status, CANCELLABLE)) return reply.code(409).send({ error: 'this loan can no longer be withdrawn' });
    // An accepted loan is counted on by a funding that began: its account debit and the loan's disbursement were sized
    // with it. Withdrawn now, the funding would find the buyer short of an amount already debited at another. Read
    // first, and again under the deal row's lock with the write, so a claim cannot land in between.
    const started = { error: 'this deal\'s funding has begun with the loan: it can no longer be withdrawn', code: 'LOAN_FUNDING_STARTED' };
    if (loan.status === 'ACCEPTED' && (await d.store.fundingStarted(deal.id))) return reply.code(409).send(started);
    const patch = { status: 'CANCELLED' as const, closedAt: now() };
    // One asked for or offered is never counted by a funding: withdrawn at any time, and never from ACCEPTED this way.
    const cancelled = loan.status === 'ACCEPTED'
      ? await d.store.transitionBeforeFunding(loan.id, deal.id, ['ACCEPTED'], patch)
      : await d.store.transition(loan.id, ['REQUESTED', 'OFFERED'], patch);
    if (cancelled === 'started') return reply.code(409).send(started);
    if (!cancelled) return reply.code(409).send({ error: 'this loan can no longer be withdrawn' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_CANCELLED', { loanId: loan.id, dealId: deal.id, from: loan.status });
    return reply.send(await view(cancelled, await d.decimals(), false));
  });

  /**
   * The borrower's own loan with money out and owed. One whose transfer is not seen reaching the deal address
   * (delivered_at, written once and never cleared) is not repaid yet: the loans pass may still cancel it as never
   * lent, and a repayment would then be money taken for nothing.
   */
  const borrowersLoan = async (req: any, reply: any, delivered: boolean): Promise<DealLoan | null> => {
    const u = req.user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan || u?.role !== 'CUSTOMER' || loan.borrowerId !== u.userId) { reply.code(404).send({ error: 'no such loan' }); return null; }
    if (!isStatus(loan.status, OUTSTANDING)) { reply.code(409).send({ error: 'this loan has nothing to repay' }); return null; }
    if (delivered && !loan.deliveredAt) {
      reply.code(409).send({
        error: "SettlX's loan has not been seen reaching your deal address yet: it can be repaid once it has", code: 'LOAN_NOT_DELIVERED',
      });
      return null;
    }
    return loan;
  };

  app.post('/v1/loans/:id/repay', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    if (await d.refusePublicAccount(req, reply)) return;
    const loan = await borrowersLoan(req, reply, true);
    if (!loan) return;
    const decimals = await d.decimals();
    const amount = amountOf((req.body as any)?.amount, decimals);
    if (!amount || amount <= 0n) return amountInvalid(reply);
    const u = (req as any).user;
    if (!(await d.requireStepUp(req, reply, { op: 'loan-repay', loanId: loan.id, amount: ethers.formatUnits(amount, decimals) }))) return;
    try {
      const r = await d.repayFromAccount({ loanId: loan.id, userId: u.userId, amount, decimals });
      await d.repo.recordAudit(null, u.sub, 'LOAN_REPAID', { loanId: loan.id, dealId: loan.dealId, source: 'ACCOUNT', amount: r.amount.toString() });
      return reply.send(await view((await d.store.byId(loan.id))!, decimals, false));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/loans/:id/repay/deposit', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const loan = await borrowersLoan(req, reply, true);
    if (!loan) return;
    const decimals = await d.decimals();
    // What is owed a day from now: a deposit paid within the day closes the loan (interpretation 7).
    const cap = loanPosition(loan, await d.store.repayments(loan.id), new Date(now().getTime() + 86_400_000)).owed;
    // No amount: what is owed. One given that is not a number above zero is refused, never read as "all of it".
    const raw = (req.body as any)?.amount;
    const given = !(raw === undefined || raw === null || String(raw).trim() === '');
    const asked = amountOf(raw, decimals);
    if (given && (!asked || asked <= 0n)) return amountInvalid(reply);
    const want = asked ?? cap;
    if (want <= 0n) return reply.code(409).send({ error: 'this loan has nothing left to repay' });
    if (want > cap) return reply.code(409).send({ error: `the loan owes at most ${ethers.formatUnits(cap, decimals)} by tomorrow`, code: 'LOAN_OVERPAY' });
    const u = (req as any).user;
    // Money coming in from outside is screened first, as an account deposit is.
    if (!(await d.screenBeforeMoney(reply, u.userId))) return;
    const r = await d.openRepayDeposit(loan, { userId: u.userId, sub: u.sub }, (req.body as any)?.network, want);
    return reply.code(r.status).send(r.body);
  });

  app.post('/v1/loans/:id/repay/deposit/:depositId/devnet-pay', { preHandler: d.requireAuth }, async (req, reply) => {
    // A deposit is opened only on a loan seen delivered: paying one already open needs no second look.
    const loan = await borrowersLoan(req, reply, false);
    if (!loan) return;
    const r = await d.devnetPayRepayDeposit(loan, String((req.params as any).depositId));
    return reply.code(r.status).send(r.body);
  });

  // ---- SettlX ----------------------------------------------------------------

  app.get('/v1/admin/loans', { preHandler: d.requireSettlx }, async (req, reply) => {
    // The queue is always current: loans past their due date are marked first (interpretation 6).
    await d.markOverdue();
    const asked = String((req.query as any)?.status ?? '').split(',').filter((s) => (LOAN_STATUSES as readonly string[]).includes(s)) as LoanStatus[];
    const loans = await d.store.list(asked.length ? asked : undefined);
    const decimals = await d.decimals();
    const refs = await d.repo.dealRefsFor(loans.map((l) => l.dealId));
    const names = await d.repo.partyNames(loans.map((l) => l.borrowerId));
    return reply.send({
      loans: await Promise.all(loans.map(async (l) => ({
        ...(await view(l, decimals, true)), dealReference: refs[l.dealId] ?? null, borrowerName: names[l.borrowerId] ?? null,
      }))),
    });
  });

  app.post('/v1/admin/loans/:id/offer', { preHandler: d.requireSettlx }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const b = (req.body as any) ?? {};
    const decimals = await d.decimals();
    const principal = amountOf(b.principal, decimals) ?? 0n;
    // The deal's price: the offer is held to the most SettlX finances as the setting reads now, not at the request.
    const deal = await d.loadDealForCaller(req, reply, loan.dealId);
    if (!deal) return;
    const refusal = offerRefusal({
      status: loan.status, requested: loan.requestedAmount, principal, aprBps: b.aprBps, termDays: b.termDays,
      fundingStarted: await d.store.fundingStarted(loan.dealId), priceBase: amountsOf(deal, decimals).total, settings: await d.settings.get(),
    });
    if (refusal) return sendRefusal(reply, refusal);
    const terms = { principal: ethers.formatUnits(principal, decimals), aprBps: b.aprBps as number, termDays: b.termDays as number };
    if (!(await d.requireStepUp(req, reply, { op: 'loan-offer', loanId: loan.id, ...terms }))) return;
    const offered = await d.store.transition(loan.id, ['REQUESTED', 'OFFERED'], {
      status: 'OFFERED', principal, aprBps: terms.aprBps, termDays: terms.termDays, offeredAt: now(), offeredBy: u.sub,
      ...(b.note !== undefined ? { note: noteOf(b.note) } : {}),
    });
    if (!offered) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_OFFERED', { loanId: loan.id, dealId: loan.dealId, ...terms });
    return reply.send(await view(offered, decimals, true));
  });

  app.post('/v1/admin/loans/:id/decline', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const note = noteOf((req.body as any)?.note);
    if (!note) return reply.code(400).send({ error: 'say why, in at most 1000 characters: the buyer reads it' });
    if (loan.status !== 'REQUESTED' && loan.status !== 'OFFERED') return reply.code(409).send({ error: `a loan that is ${loan.status} cannot be declined` });
    if (!(await d.requireStepUp(req, reply, { op: 'loan-decline', loanId: loan.id }))) return;
    const declined = await d.store.transition(loan.id, ['REQUESTED', 'OFFERED'], { status: 'DECLINED', closedAt: now(), note });
    if (!declined) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_DECLINED', { loanId: loan.id, dealId: loan.dealId });
    return reply.send(await view(declined, await d.decimals(), true));
  });

  app.post('/v1/admin/loans/:id/write-off', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const note = noteOf((req.body as any)?.note);
    if (!note) return reply.code(400).send({ error: 'a write-off needs a note, in at most 1000 characters' });
    if (!isStatus(loan.status, OUTSTANDING)) return reply.code(409).send({ error: 'only a loan paid in and not repaid can be written off' });
    // Claimed by a funding still under way (its deal not funded yet, its transfer not seen delivered): no money is out
    // to write off yet, and the funding may still send it. It is resolved by that funding, or closed by the loans pass.
    if (!loan.deliveredAt && (await d.store.dealState(loan.dealId)) === 'ACCEPTED') {
      return reply.code(409).send({ error: 'this loan is still being paid in: it cannot be written off until its funding is settled' });
    }
    if (!(await d.requireStepUp(req, reply, { op: 'loan-write-off', loanId: loan.id }))) return;
    const off = await d.store.transition(loan.id, OUTSTANDING, { status: 'WRITTEN_OFF', closedAt: now(), note });
    if (!off) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    const decimals = await d.decimals();
    const pos = loanPosition(loan, await d.store.repayments(loan.id), now());
    await d.repo.recordAudit(null, u.sub, 'LOAN_WRITTEN_OFF', { loanId: loan.id, dealId: loan.dealId, owed: pos.owed.toString() });
    return reply.send(await view(off, decimals, true));
  });

  app.get('/v1/admin/lending', { preHandler: d.requireSettlx }, async (_req, reply) => {
    const decimals = await d.decimals();
    const f = (v: bigint) => ethers.formatUnits(v, decimals);
    const t = await d.store.totals();
    return reply.send({
      enabled: d.enabled(), devnet: await d.isDevnet(), lenderAddress: d.lender.address(),
      lenderBalance: f(d.enabled() ? await d.lender.balance() : 0n),
      outstandingPrincipal: f(t.outstandingPrincipal), interestEarned: f(t.interestEarned),
      acceptedPrincipal: f(t.acceptedPrincipal), depositExcess: f(t.depositExcess),
    });
  });

  const settingsView = async () => ({ ...(await d.settings.get()), bounds: LENDING_BOUNDS });

  app.get('/v1/admin/lending/settings', { preHandler: d.requireSettlx }, async (_req, reply) => reply.send(await settingsView()));

  app.put('/v1/admin/lending/settings', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { key, value } = ((req.body as any) ?? {}) as { key?: unknown; value?: unknown };
    if (typeof key !== 'string' || !(LENDING_KEYS as string[]).includes(key)) {
      return reply.code(400).send({ error: `key must be one of ${LENDING_KEYS.join(', ')}` });
    }
    if (!validLendingSetting(key as LendingKey, value)) {
      const b = LENDING_BOUNDS[key as LendingKey];
      return reply.code(400).send({ error: `${key} is a whole number from ${b.min} to ${b.max}` });
    }
    const { from, to } = await d.settings.set(key as LendingKey, value, u.sub);
    if (from !== to) await d.repo.recordAudit(null, u.sub, 'LENDING_SETTING_CHANGED', { key, from, to });
    return reply.send(await settingsView());
  });

  app.post('/v1/admin/lending/devnet-fund', { preHandler: d.requireSettlx }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    if (!(await d.isDevnet())) return reply.code(409).send({ error: 'test money exists on the devnet only', code: 'RAIL_UNAVAILABLE' });
    const decimals = await d.decimals();
    const asked = amountOf((req.body as any)?.amount, decimals);
    const amount = asked && asked > 0n ? asked : 100_000n * 10n ** BigInt(decimals);
    const txHash = await d.lender.devnetFund(amount);
    await d.repo.recordAudit(null, (req as any).user.sub, 'LENDER_DEVNET_FUNDED', { amount: amount.toString(), txHash });
    return reply.send({ amount: ethers.formatUnits(amount, decimals), txHash });
  });
}
