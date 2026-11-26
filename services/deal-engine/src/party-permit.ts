/**
 * Platform modes: the payout and refund permits on a public deal (spec
 * section 4; part C adds fiat deals). The seller gives a payout permit when
 * accepting, the buyer a refund permit when approving funding. Both are the
 * return permit on chain: an unlimited allowance from the party's deal
 * address to the hot wallet, applied at once (accounts/hot-wallet.ts
 * applyReturnPermit), so the engine can pay what the escrow releases to that
 * address on to the party's stamped wallet on the deal's chain, or for a fiat
 * deal to their bank account by wire.
 *
 * The chain is reached only through the injected deps, so the decision is
 * tested with fakes; server.ts wires the hot wallet in.
 */
import { permitRequired } from './modes-guards';

export interface PermitGateDeps {
  /** The deal settles on SecureX and this deployment has a hot wallet: a public deal can be paid out. */
  payoutReady: boolean;
  /** The party's deal address, or null before they registered a key. */
  holder: () => Promise<string | null>;
  /** May the hot wallet already collect from the address? */
  canCollect: (holder: string) => Promise<boolean>;
  /** Verify the signed permit against the holder's key and apply it on chain. */
  apply: (holder: string, given: { signature?: unknown; deadline?: unknown }) =>
    Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }>;
}

export type PermitGate = { ok: true } | { ok: false; status: number; code: string; error: string };

export async function checkPartyPermit(
  deal: { privacy?: string | null; rail?: string | null; chain?: string | null; b2bRole?: string | null },
  party: 'BUYER' | 'SELLER', given: unknown, d: PermitGateDeps,
): Promise<PermitGate> {
  const asked = permitRequired(deal, party, false);
  if (!asked) return { ok: true };
  // A secure back-to-back sale: the trader's return permit, which SettlX's collection needs (modes-guards.ts).
  const b2b = asked === 'B2B_RETURN_PERMIT_REQUIRED';
  const what = b2b ? 'return' : party === 'SELLER' ? 'payout' : 'refund';
  if (!d.payoutReady) {
    // Not the party's to fix: nothing here can pay a public deal out, or collect a back-to-back sale's tranches.
    return {
      ok: false, status: 409, code: 'PUBLIC_FUNDING_NOT_READY',
      error: b2b ? "this deployment cannot collect a back-to-back sale's tranches yet" : 'this deployment cannot pay out a public deal yet',
    };
  }
  const holder = await d.holder();
  if (!holder) return { ok: false, status: 409, code: 'DEAL_KEY_REQUIRED', error: 'register your key for this deal first' };
  let collectable = await d.canCollect(holder);
  // Given means a signature came with the request; anything else is no permit.
  if (!collectable && given && typeof given === 'object' && typeof (given as { signature?: unknown }).signature === 'string') {
    const applied = await d.apply(holder, given as { signature?: unknown; deadline?: unknown });
    if (!applied.ok) return { ok: false, status: applied.status, code: applied.code, error: `${what} permit: ${applied.error}` };
    collectable = await d.canCollect(holder);
  }
  const missing = permitRequired(deal, party, collectable);
  if (!missing) return { ok: true };
  if (b2b) {
    return {
      ok: false, status: 409, code: missing,
      // The trader's share leaves the sale address only by this collection, never by a withdrawal (spec 2026-11-26 D15).
      error: 'sign the return permit before accepting: it lets SettlX collect your share of each tranche of this sale and pay it to you',
    };
  }
  const onward = deal.rail === 'FIAT'
    ? 'to your bank account by wire'
    : `to your ${party === 'SELLER' ? 'payout wallet' : 'refund wallet'} on ${deal.chain}`;
  return {
    ok: false, status: 409, code: missing,
    error: `sign the ${what} permit with your key vault first: it lets SettlX pay what the deal releases to you on ${onward}`,
  };
}
