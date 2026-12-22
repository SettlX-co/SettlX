import { depositChainRefused } from '../modes-guards';
import { dealRails, type Network } from './runtime';

/** Which rail a request names, among `have`; the first of them when it names none, null when it is not one of them. */
export function pickRail(asked: unknown, have: readonly Network[]): Network | null {
  if (asked === undefined || asked === null || asked === '') return have[0] ?? null;
  return have.includes(asked as Network) ? (asked as Network) : null;
}

/**
 * The rail a deposit for a deal is opened on (POST /v1/deals/:id/securex/deposits), from what the request asks: a
 * public deal's own chain, the default and the only one, and always a rail of the deal's currency (dealRails): never
 * Bitcoin for a deal in USD, whatever its chain says, nor a USD rail for one in BTC.
 */
export function dealDepositRail(
  deal: { privacy?: string | null; rail?: string | null; currency?: string | null; chain?: string | null }, asked: unknown,
): { network: Network } | { error: string; code: 'DEPOSIT_WRONG_CHAIN' | 'RAIL_UNAVAILABLE' } {
  const none = asked === undefined || asked === null || asked === '';
  const wanted = deal.privacy === 'PUBLIC' && none ? deal.chain : asked;
  if (depositChainRefused(deal, String(wanted ?? ''))) return { error: `this deal is funded on ${deal.chain} only`, code: 'DEPOSIT_WRONG_CHAIN' };
  const network = pickRail(wanted, dealRails(deal));
  return network ? { network } : { error: 'deposits are not available on this deployment', code: 'RAIL_UNAVAILABLE' };
}
