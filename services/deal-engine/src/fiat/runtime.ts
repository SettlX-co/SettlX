import type { DealRepository, FiatArrival } from '../deal.repository';
import { securex } from '../securex.service';
import { securexClient } from '../securex/runtime';
import { issueArrival, type FiatChain } from './moves';

type Log = (msg: string, detail?: unknown) => void;

/** The live FiatChain: the Issuer through the relay, in the given token. Null without SecureX. */
export function fiatChain(): FiatChain | null {
  if (!securex()) return null;
  return {
    // A view of the one client in the currency's token: same relay, same registrar nonce counter.
    issue: (token, to, amount, origin, depositRef) => securexClient(token).issueDeposit(to, amount, origin, depositRef),
  };
}

/**
 * Issue one confirmed arrival now; recorded when done. Errors are logged:
 * fiatTick retries. Safe to run twice, here and in the pass at once: the
 * Issuer takes the arrival's depositRef once.
 */
export async function issueConfirmedArrival(repo: DealRepository, arrival: FiatArrival, log: Log): Promise<void> {
  if (arrival.status !== 'CONFIRMED' || arrival.issuedAt) return;
  try {
    const chain = fiatChain();
    if (!chain) { log('a fiat arrival waits for SecureX to be issued', { arrivalId: arrival.id }); return; }
    const wire = arrival.expectedId ? await repo.getExpectedWire(arrival.expectedId) : null;
    if (!wire) throw new Error('the arrival has no expected wire to issue to');
    const token = (await repo.fiatCurrency(arrival.currency))?.token;
    if (!token) throw new Error(`no mirror token is recorded for ${arrival.currency}`);
    const bank = await repo.getBankPartner(arrival.bankId);
    if (!bank) throw new Error('the arrival\'s bank is not a partner bank');
    if (!arrival.issued) throw new Error('the arrival has no amount to issue');
    const { txHash } = await issueArrival(chain, {
      id: arrival.id, token, recipient: wire.recipient, issued: BigInt(arrival.issued), bankCode: bank.code,
    });
    await repo.setArrivalIssued(arrival.id, txHash);
  } catch (e) {
    log('could not issue a confirmed fiat arrival; the next pass tries again', { arrivalId: arrival.id, error: String(e) });
  }
}

/** One pass: issue every confirmed arrival not issued yet (Task 5 and 6 add their passes here). */
export async function fiatTick(repo: DealRepository, log: Log): Promise<void> {
  for (const arrival of await repo.arrivalsAwaitingIssue()) {
    await issueConfirmedArrival(repo, arrival, log);
  }
}
