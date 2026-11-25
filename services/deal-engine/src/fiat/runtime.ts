import type { DealRepository, FiatArrival, WireOrder } from '../deal.repository';
import { securex } from '../securex.service';
import { securexClient } from '../securex/runtime';
import { canCollect, collect, collectedFrom, ensureIssuerApproval, hotWallet, hotWalletFor } from '../accounts/hot-wallet';
import { liveSaleSplitChain, liveSaleSplitRepo } from '../b2b/live';
import { keyAddress } from '../securex/seats';
import { burnSentOrder, issueArrival, reissueReturnedOrder, type FiatChain } from './moves';
import { accountProblem, fiatPayoutsTick, wireOrderNext, type FiatPayoutDeps, type WireStatus } from './payouts';

type Log = (msg: string, detail?: unknown) => void;

/** The live FiatChain: the Issuer through the relay, in the given token. Null without SecureX. */
export function fiatChain(): FiatChain | null {
  if (!securex()) return null;
  return {
    // A view of the one client in the currency's token: same relay, same registrar nonce counter.
    issue: (token, to, amount, origin, depositRef) => securexClient(token).issueDeposit(to, amount, origin, depositRef),
    // A wire order's tokens sit in the hot wallet: the Issuer is approved on
    // it once per token, so the burn needs no permit ('0x' is never relayed).
    redeemFromHot: async (token, amount, origin, redemptionRef) => {
      const hw = hotWallet();
      if (!hw) throw new Error('this deployment has no hot wallet: a wire order is burned from it');
      await ensureIssuerApproval(hotWalletFor(hw, token), process.env.SECUREX_ISSUER!);
      return securexClient(token).redeemWithPermit(hw.address, amount, origin, redemptionRef, 0n, '0x');
    },
  };
}

/**
 * Issue one confirmed arrival now; recorded when done. Errors are logged:
 * fiatTick retries. Safe to run twice, here and in the pass at once: the
 * Issuer takes the arrival's depositRef once. Whatever the deal's state: an
 * arrival confirmed before its deal was cancelled is still the buyer's, and
 * once on the buyer's deal address the payout pass wires it back (REFUND).
 */
export async function issueConfirmedArrival(
  repo: DealRepository, arrival: FiatArrival, log: Log, chain: FiatChain | null = fiatChain(),
): Promise<void> {
  if (arrival.status !== 'CONFIRMED' || arrival.issuedAt) return;
  try {
    if (!chain) { log('a fiat arrival waits for SecureX to be issued', { arrivalId: arrival.id }); return; }
    const wire = arrival.expectedId ? await repo.getExpectedWire(arrival.expectedId) : null;
    if (!wire) throw new Error('the arrival has no expected wire to issue to');
    const token = (await repo.fiatCurrency(arrival.currency))?.token;
    if (!token) throw new Error(`no mirror token is recorded for ${arrival.currency}`);
    const bank = await repo.getBankPartner(arrival.bankId);
    if (!bank) throw new Error('the arrival\'s bank is not a partner bank');
    if (!arrival.issued) throw new Error('the arrival has no amount to issue');
    // The payout pass closes the buyer's deal address once nothing is left on
    // it, and walks open addresses only: tokens issued to a closed one would
    // never be refunded. Opened again first; the pass refunds them and closes it.
    const reopened = await repo.reopenDealKey(wire.dealId);
    if (reopened) {
      await repo.recordAudit(wire.dealId, 'system', 'FIAT_KEY_REOPENED', { arrivalId: arrival.id, keyId: reopened });
    }
    const { txHash } = await issueArrival(chain, {
      id: arrival.id, token, recipient: wire.recipient, issued: BigInt(arrival.issued), bankCode: bank.code,
    });
    await repo.setArrivalIssued(arrival.id, txHash);
  } catch (e) {
    log('could not issue a confirmed fiat arrival; the next pass tries again', { arrivalId: arrival.id, error: String(e) });
  }
}

/**
 * Move a sent or returned wire order's tokens on chain, as the bank's
 * operator said: a sent order's gross is burned from the hot wallet; a
 * returned one's is issued again to it (after its burn, if that never
 * happened, so the re-issue never mints beside tokens still there), and the
 * order is then held until SettlX verifies the account again. Each step is
 * recorded when done and keyed by the order and its attempt on chain, so
 * running it twice, from a route and the pass at once, moves nothing twice.
 * Errors are logged: fiatTick retries.
 */
export async function settleWireOrder(
  repo: DealRepository, o: WireOrder, log: Log,
  chain: FiatChain | null = fiatChain(), hot: string | null = hotWallet()?.address ?? null,
): Promise<void> {
  if (o.status !== 'SENT' && o.status !== 'RETURNED') return;
  try {
    if (!chain) { log('a wire order waits for SecureX to move its tokens', { orderId: o.id }); return; }
    const token = (await repo.fiatCurrency(o.currency))?.token;
    if (!token) throw new Error(`no mirror token is recorded for ${o.currency}`);
    const bank = await repo.getBankPartner(o.bankId);
    if (!bank) throw new Error('the wire order\'s bank is not a partner bank');
    const order = { id: o.id, token, gross: BigInt(o.gross), attempt: o.attempt, bankCode: bank.code };
    if (!o.burnedAt) {
      const { txHash } = await burnSentOrder(chain, order);
      await repo.setWireOrderBurned(o.id, o.attempt, txHash);
      await repo.recordAudit(o.dealId, 'system', 'FIAT_WIRE_BURNED', { orderId: o.id, attempt: o.attempt, gross: o.gross, txHash });
    }
    if (o.status === 'RETURNED' && !o.reissuedAt) {
      if (!hot) throw new Error('this deployment has no hot wallet to issue the returned wire to');
      const { txHash } = await reissueReturnedOrder(chain, { ...order, hotWallet: hot });
      await repo.setWireOrderReissued(o.id, txHash);
      await repo.recordAudit(o.dealId, 'system', 'FIAT_WIRE_REISSUED', { orderId: o.id, attempt: o.attempt, gross: o.gross, txHash });
    }
  } catch (e) {
    log('could not move a wire order\'s tokens; the next pass tries again', { orderId: o.id, error: String(e) });
  }
}

/** The payout pass (fiat/payouts.ts), wired to the live hot wallet and SecureX in each currency's token. Null without them. */
export function fiatPayoutDeps(repo: DealRepository, log: Log): FiatPayoutDeps | null {
  const hw = hotWallet();
  const cfg = securex();
  if (!cfg || !hw) return null;
  return {
    repo,
    forCurrency: async (currency) => {
      const token = (await repo.fiatCurrency(currency))?.token;
      if (!token) return null;
      const sx = securexClient(token);
      const h = hotWalletFor(hw, token);
      return {
        decimals: await sx.tokenDecimals(),
        sx: { tokenBalance: (a) => sx.tokenBalance(a), readDeal: (id) => sx.readDeal(id) },
        hotWallet: {
          address: h.address,
          canCollect: (owner) => canCollect(h, owner),
          collect: (from, amount) => collect(h, from, amount),
          collectedFrom: (from) => collectedFrom(h, from),
        },
        // A public fiat back-to-back sale's chain reads, in the currency's mirror token on the one escrow.
        saleChain: liveSaleSplitChain(h, cfg.escrow, token),
      };
    },
    // A public fiat back-to-back sale's split (b2b/): the repository's context and transaction.
    b2b: liveSaleSplitRepo(repo),
    addressOf: (jwk) => keyAddress(jwk as any),
    log,
  };
}

export interface FiatTickDeps {
  chain: FiatChain | null;
  /** The hot wallet a returned wire's tokens are issued back to. */
  hot: string | null;
  payouts: FiatPayoutDeps | null;
}

function liveFiatDeps(repo: DealRepository, log: Log): FiatTickDeps {
  return { chain: fiatChain(), hot: hotWallet()?.address ?? null, payouts: fiatPayoutDeps(repo, log) };
}

/**
 * One pass, in this order: issue every confirmed arrival not issued yet
 * (whatever its deal's state), wire out what the deals released or returned
 * (fiat/payouts.ts), move the tokens of the orders the banks marked sent or
 * returned, then hold or queue again each waiting order against its stamped
 * account. Each step on its own: one failing does not stop the next.
 */
export async function fiatTick(repo: DealRepository, log: Log, deps: FiatTickDeps = liveFiatDeps(repo, log)): Promise<void> {
  for (const arrival of await repo.arrivalsAwaitingIssue()) {
    await issueConfirmedArrival(repo, arrival, log, deps.chain);
  }
  if (deps.payouts) {
    try { await fiatPayoutsTick(deps.payouts); } catch (e) { log('fiat payouts pass failed', String(e)); }
  }
  for (const o of await repo.wireOrdersPendingChain()) {
    await settleWireOrder(repo, o, log, deps.chain, deps.hot);
  }
  for (const o of await repo.wireOrdersToRecheck()) {
    try {
      const account = await repo.getBankAccount(o.bankAccountId);
      const problem = accountProblem(account, o.userId, o.currency);
      const next = wireOrderNext({ status: o.status as WireStatus, returnedAt: o.returnedAt }, account, problem);
      if (!next || (next.status === o.status && next.heldReason === o.heldReason)) continue;
      // Only between QUEUED and HELD: an order sent meanwhile stays sent.
      if (!(await repo.setWireOrderState(o.id, next.status, next.heldReason))) continue;
      await repo.recordAudit(o.dealId, 'system', next.status === 'HELD' ? 'FIAT_WIRE_ORDER_HELD' : 'FIAT_WIRE_ORDER_REQUEUED', {
        orderId: o.id, party: o.party, ...(problem ? { problem } : {}),
      });
    } catch (e) {
      log('could not check a wire order against its bank account; the next pass tries again', { orderId: o.id, error: String(e) });
    }
  }
}
