import { ethers } from 'ethers';
import { api } from './api';
import type { RailNetwork, WithdrawalLeg } from './api';
import { LockedError, PqBindingError, isUnlocked, registrationFor, signTypedDataForDeal as signRaw } from './signing';
import { RiderMismatchError, checkRider, refuseRiderMessage, riderDecimals } from './rider-check';
import type { RiderContext, RiderSummary } from './rider-check';

/**
 * Every signer in this file signs through this, which refuses the supplier's carve-out (ApproveRider): that message
 * is signed only by signRider, after checkRider, so a server answering another step with it gets nothing signed.
 */
function signTypedDataForDeal(
  dealId: string, domain: any, types: Record<string, Array<{ name: string; type: string }>>, value: Record<string, any>,
): Promise<string> {
  refuseRiderMessage(types);
  return signRaw(dealId, domain, types, value);
}

/**
 * Sign one step of a SecureX deal in this browser.
 *
 * On a SecureX deal the escrow counts the buyer's and seller's own
 * signatures, made with the key their vault derives for that deal. So before
 * an approval is sent, this:
 *
 *   1. needs the vault open (it throws `LockedError`; the caller says
 *      "unlock your key vault" and links to it);
 *   2. registers this deal's key with the server, once -- the address the
 *      escrow will check;
 *   3. fetches the exact message for the step, built by the server from the
 *      deal as stored;
 *   4. signs it, here, and returns the signature for the approval to carry.
 *
 * The server checks the signature against the registered key as the approval
 * arrives, so a wrong one is refused at once rather than surfacing later as a
 * reverted settlement.
 */

export type SecurexStep = 'activate' | 'permit' | 'refund' | `release-${number}` | `charge-${number}`;

export interface SignedStep {
  signature: string;
  /** For a permit: the deadline the signed message carries, which the server needs to rebuild it. */
  permitDeadline?: number;
}

/**
 * Once per deal address: let the platform's hot wallet collect what the deal
 * pays to it (each tranche, a refund, the unused fund) back into my SecureX
 * account. Signed before any other permit on the address, because the
 * platform applies it at once and so uses the address's first permit nonce.
 */
const returnPermitDone = new Set<string>();
/** Signed out: the next person in this tab has given none of these permits. */
export function forgetPermits(): void { returnPermitDone.clear(); }
export async function ensureReturnPermit(dealId: string): Promise<void> {
  if (returnPermitDone.has(dealId)) return;
  const r = await withDealKey(dealId, () => api.returnPermit(dealId));
  if (r.needed && r.payload && r.deadline) {
    const sig = await signTypedDataForDeal(dealId, r.payload.domain, r.payload.types, r.payload.value);
    await api.sendReturnPermit(dealId, sig, r.deadline);
  }
  returnPermitDone.add(dealId);
}

export async function signSecurexStep(dealId: string, step: SecurexStep): Promise<SignedStep> {
  if (!isUnlocked()) throw new LockedError();
  await ensureReturnPermit(dealId);
  let got;
  try {
    got = await api.securexSignPayload(dealId, step);
  } catch (e: any) {
    if (e?.body?.code !== 'DEAL_KEY_REQUIRED') throw e;
    // First step this browser takes on the deal: register the key it derives.
    const r = await registrationFor(dealId);
    await api.registerDealKey(dealId, r.publicKeyJwk, r.pqProof);
    got = await api.securexSignPayload(dealId, step);
  }
  const { domain, types, value } = got.payload;
  const signature = await signTypedDataForDeal(dealId, domain, types, value);
  return step === 'permit' ? { signature, permitDeadline: Number(value.deadline) } : { signature };
}

/**
 * Accepting an inspection offer: sign the guaranty-fund charge of exactly
 * its price, with this deal's key, in this browser. The server builds the
 * message from the offer as stored and charges the fund on this signature at
 * once, so the buyer never signs a figure they were not shown.
 */
export async function signOfferFee(dealId: string, orderId: string, offerId: string, shownPrice: string): Promise<string> {
  if (!isUnlocked()) throw new LockedError();
  await ensureReturnPermit(dealId);
  const { payload, price, decimals } = await withDealKey(dealId, () => api.inspectionOfferSignPayload(dealId, orderId, offerId));
  // Money is charged on this signature: refuse unless the message's amount is exactly the price the buyer was shown.
  const bad = () => new Error('the fee to sign does not match the offer chosen');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw bad();
  let shown: bigint, said: bigint, signed: bigint;
  try {
    shown = ethers.parseUnits(shownPrice.trim().replace(',', '.'), decimals);
    said = ethers.parseUnits(price, decimals);
    signed = BigInt(payload.value.amount);
  } catch { throw bad(); }
  if (shown !== said || signed !== shown) throw bad();
  return signTypedDataForDeal(dealId, payload.domain, payload.types, payload.value);
}

/**
 * What the browser knows of a carve-out apart from the server's answer (rider-check.ts RiderContext). The collection
 * address pin is the web build's: VITE_SETTLX_COLLECTION_ADDRESSES, "chainId:0xaddress" entries, comma separated;
 * unset on the devnet, where the check only compares the payee and the dialog shows it.
 */
function riderContext(deal: { id: string; fundingCurrency?: string }): RiderContext {
  return {
    dealId: deal.id,
    decimals: riderDecimals(deal.fundingCurrency),
    pins: import.meta.env.VITE_SETTLX_COLLECTION_ADDRESSES as string | undefined,
  };
}

/**
 * The supplier's carve-out as the trader will sign it, fetched and checked against the purchase amounts on the page
 * (checkRider): where it is paid and what it adds up to, for the accept dialog. Signs and sends nothing.
 */
export async function previewRider(
  deal: { id: string; fundingCurrency?: string }, purchase: Array<{ seq: number; purchase: string }>,
): Promise<RiderSummary> {
  if (!isUnlocked()) throw new LockedError();
  const got = await withDealKey(deal.id, () => api.securexSignPayload(deal.id, 'rider'));
  return checkRider(got, purchase, riderContext(deal));
}

/**
 * Accepting a back-to-back sale: approve the supplier's carve-out, the share of each tranche the escrow will pay
 * straight to SettlX for the supplier (DealEscrow rider). The server sends the message and the table it hashes;
 * checkRider refuses to sign unless the table hashes to the message, is this deal's, names exactly this sale's
 * milestones, and carries the purchase amounts the trader sees on the page: the browser never signs a figure it was
 * not shown. `shown` is what the dialog displayed (previewRider): the table fetched now must pay the same payee the same
 * total. Not a SecurexStep, and the generic signer refuses its message: no other path signs it.
 */
export async function signRider(
  deal: { id: string; fundingCurrency?: string }, purchase: Array<{ seq: number; purchase: string }>, shown?: RiderSummary,
): Promise<string> {
  if (!isUnlocked()) throw new LockedError();
  await ensureReturnPermit(deal.id);
  const got = await withDealKey(deal.id, () => api.securexSignPayload(deal.id, 'rider'));
  const sum = checkRider(got, purchase, riderContext(deal));
  if (shown && (shown.payee !== sum.payee || shown.total !== sum.total)) throw new RiderMismatchError();
  return signRaw(deal.id, got.payload.domain, got.payload.types, got.payload.value);
}

/**
 * Add to the guaranty fund: sign, with this deal's key, the permit for
 * exactly the amount and the TopUpBuffer message the escrow checks, both as
 * the server returns them (GET .../top-ups/sign) and verifies on the POST.
 * The server relays both; the buyer sends nothing from this browser.
 */
export async function signTopUp(dealId: string, amount: string) {
  if (!isUnlocked()) throw new LockedError();
  // The return permit takes the address's first permit nonce, as for every other step.
  await ensureReturnPermit(dealId);
  const p = await withDealKey(dealId, () => api.topUpSignPayload(dealId, amount));
  // Money is pulled on these two signatures: refuse unless the permit, the TopUpBuffer message and the
  // server's own figure all equal, exactly in the token's units, the amount the buyer asked for.
  const bad = () => new Error('the top-up to sign does not match the amount asked for');
  if (!Number.isInteger(p.decimals) || p.decimals < 0 || p.decimals > 36) throw bad();
  let asked: bigint, permitValue: bigint, topUpValue: bigint, said: bigint;
  try {
    asked = ethers.parseUnits(amount.trim().replace(',', '.'), p.decimals);
    permitValue = BigInt(p.permit.value.value);
    topUpValue = BigInt(p.topUp.value.amount);
    said = ethers.parseUnits(p.amount, p.decimals);
  } catch { throw bad(); }
  if (permitValue !== asked || topUpValue !== asked || said !== asked) throw bad();
  const permitSignature = await signTypedDataForDeal(dealId, p.permit.domain, p.permit.types, p.permit.value);
  const topUpSignature = await signTypedDataForDeal(dealId, p.topUp.domain, p.topUp.types, p.topUp.value);
  return { amount: p.amount, seq: p.seq, permitDeadline: Number(p.permitDeadline), permitSignature, topUpSignature };
}

/**
 * Run `fn`, registering this deal's key first if the server asks for it.
 * For the steps that need the key's address before anything is signed:
 * opening a deposit, reading a balance.
 */
export async function withDealKey<T>(dealId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e?.body?.code !== 'DEAL_KEY_REQUIRED') throw e;
    if (!isUnlocked()) throw new LockedError();
    const r = await registrationFor(dealId);
    await api.registerDealKey(dealId, r.publicKeyJwk, r.pqProof);
    return fn();
  }
}

/**
 * Sign a withdrawal of one or several legs (a split across rails): one permit
 * for the total, one destination message per leg, and -- once the deal is
 * closed -- the erase attestation. All with this deal's key, in this browser.
 */
export async function signWithdrawalLegs(dealId: string, legs: WithdrawalLeg[]) {
  if (!isUnlocked()) throw new LockedError();
  const terms = await withDealKey(dealId, () => api.withdrawalTerms(dealId, legs));
  const permitSignature = await signTypedDataForDeal(dealId, terms.permit.domain, terms.permit.types, terms.permit.value);
  const intentSignatures: string[] = [];
  for (const i of terms.intents) intentSignatures.push(await signTypedDataForDeal(dealId, i.domain, i.types, i.value));
  const destroySignature = terms.destroy
    ? await signTypedDataForDeal(dealId, terms.destroy.domain, terms.destroy.types, terms.destroy.value)
    : undefined;
  return { terms, body: { legs, permitDeadline: terms.permitDeadline, permitSignature, intentSignatures, destroySignature } };
}

/**
 * Sign a withdrawal: the permit that lets the Issuer burn the amount, and the
 * message naming where it goes. Both with this deal's key, in this browser.
 */
export async function signWithdrawal(dealId: string, network: RailNetwork, amount: string, destination: string) {
  if (!isUnlocked()) throw new LockedError();
  const terms = await withDealKey(dealId, () => api.withdrawalSignPayload(dealId, network, amount, destination));
  const permitSignature = await signTypedDataForDeal(dealId, terms.permit.domain, terms.permit.types, terms.permit.value);
  const intentSignature = await signTypedDataForDeal(dealId, terms.intent.domain, terms.intent.types, terms.intent.value);
  // Once the deal is closed, the same withdrawal also attests this browser's
  // share destroyed, so the deal can be erased when nothing is left on it.
  const destroySignature = terms.destroy
    ? await signTypedDataForDeal(dealId, terms.destroy.domain, terms.destroy.types, terms.destroy.value)
    : undefined;
  return { terms, body: { network, amount, destination, permitDeadline: terms.permitDeadline, permitSignature, intentSignature, destroySignature } };
}

/** Ask for a closed deal to be erased: sign this browser's share destroyed. */
export async function signErase(dealId: string) {
  if (!isUnlocked()) throw new LockedError();
  const { payload } = await withDealKey(dealId, () => api.securexErasePayload(dealId));
  const signature = await signTypedDataForDeal(dealId, payload.domain, payload.types, payload.value);
  return api.securexErase(dealId, signature);
}

/**
 * The signatures a party's approval of `step` carries, or nothing.
 *
 * Nothing on a Stellar deal, and nothing for an operator: SettlX signs at
 * execution with its own key and Delubac has no seat. Finalisation is two
 * signatures for the buyer -- activation, and the permit that funds the deal.
 */
export async function signedBody(
  deal: { id: string; settlementChain?: string },
  me: string | undefined,
  step: SecurexStep | 'finalise',
): Promise<Record<string, unknown>> {
  if (deal.settlementChain !== 'securex' || (me !== 'BUYER' && me !== 'SELLER')) return {};
  if (step === 'finalise') {
    if (me !== 'BUYER') return {};
    const activate = await signSecurexStep(deal.id, 'activate');
    const permit = await signSecurexStep(deal.id, 'permit');
    return { activateSignature: activate.signature, permitSignature: permit.signature, permitDeadline: permit.permitDeadline };
  }
  const s = await signSecurexStep(deal.id, step);
  return { signature: s.signature };
}

/**
 * Plain words for a refusal of a SecureX step, or null when the error is not
 * one of these and its own message should be shown.
 */
export function securexRefusal(e: any): string | null {
  if (e instanceof LockedError) return 'Unlock your key vault to sign this step. Open Key vault, then try again.';
  if (e instanceof PqBindingError) return `This deal's escrow does not match your keys (${e.message}). Do not fund or sign it; contact SettlX.`;
  switch (e?.body?.code) {
    case 'DEAL_KEY_REQUIRED':
      return 'The other party has not taken their first step on this deal yet, so this step cannot be signed. Try again once they have.';
    case 'SIGNATURE_REQUIRED':
    case 'SIGNATURE_INVALID':
      return 'Your signature for this step was not accepted. Unlock your key vault on the device you used for this deal and try again.';
    case 'PQ_KEY_REQUIRED':
    case 'PQ_PROOF_INVALID':
      return 'This deal is signed with a post-quantum key as well. Reload the page so your browser registers it, then try again.';
    case 'PQ_KEY_LOCKED':
      return 'Your keys for this deal are already fixed and cannot change. Use the device and key vault you started this deal with.';
    case 'PQ_BINDING_MISMATCH':
      return 'SettlX stopped this funding: the escrow does not hold the keys registered for this deal. Nothing was taken. SettlX will contact you.';
    case 'NO_SECUREX_SEAT':
      return 'Banque Delubac does not take part in approvals on a SecureX deal.';
    case 'NO_UNILATERAL_REFUND':
      return 'On SecureX a refund needs two signatures, even after the deadline. Ask the seller to approve the refund.';
    case 'RELEASE_BY_MILESTONE':
      return 'A SecureX deal is paid milestone by milestone. Approve each milestone instead.';
    case 'DEPOSIT_PENDING':
      return e.body.error ?? 'Your deposit has not arrived yet. Approve once it has.';
    case 'RAIL_SHORT':
      return e.body.error ?? 'That rail cannot pay that much right now.';
    case 'SCREENING_REVIEW':
      return 'Funding is on hold: one of the parties is under sanctions review. SettlX compliance will clear it or contact you.';
    case 'SCREENING_UNAVAILABLE':
      return 'Funding waits until both parties are screened against the sanctions lists. Try again in a few minutes.';
    case 'ACCOUNT_SHORT':
      return e.body.error ?? 'Your SecureX account does not hold enough for this. Bring money in from your Wallet first.';
    case 'RAIL_UNAVAILABLE':
      // The server says which: this deployment has no such rail, or the network did not answer.
      return e.body.error ?? 'Deposits and withdrawals are not available right now. Try again later.';
    default:
      return null;
  }
}
