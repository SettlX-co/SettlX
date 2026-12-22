import { ethers } from 'ethers';
import { moneyAuditTarget } from '../b2b/view';
import { bitcoinNetwork } from '@settlx/shared';
import { walletValidForChain } from '../modes';
import { isBtcDeal } from '../modes-guards';
import { CurrencyTokenMissingError } from '../fiat/banks';
import { Alarms } from './bitcoin/alarms';
import { withdrawNet } from './fees';
import { withdrawalAmounts, type Redemption } from './rail';

/**
 * Paying a public crypto deal out to the parties' own wallets (platform
 * modes part B, spec section 4).
 *
 * A public party has no account. What the escrow releases to the seller's
 * deal address (a tranche), and what lands on the buyer's once the escrow is
 * funded (an over-payment, a refund, the unused buffer at the last release),
 * is collected into the hot wallet with the permit the party gave at accept
 * or finalise, and queued as a withdrawal to the wallet stamped on the deal
 * (`sellerPayoutWallet` / `buyerRefundWallet`), on the deal's own chain. The
 * withdrawal payer (rails/withdrawals.ts) burns it and pays it, less 0.2%.
 * It is never credited to an account.
 *
 * Crash-safe the way the account sweep is: each payout row is keyed by the
 * collecting transfer itself (`tx:logIndex`, read back from the chain), so a
 * crash between collecting and recording is repaired on the next pass, and a
 * transfer is never recorded twice.
 *
 * A key counts only as the deal's buyer or seller, matched on the deal's own
 * buyer_id / seller_id; any other key on the deal is ignored. A collecting
 * transfer already held elsewhere -- another deal's payout, or an account's
 * DEAL_RETURN credit -- is never paid again here: it raises an alarm (audit
 * PUBLIC_COLLECT_CONFLICT) and the address stays open for an operator.
 *
 * A back-to-back sale's seller address is the trader's, collected and paid
 * out as any seller's: the escrow paid the supplier's share straight to the
 * collection address (DealEscrow rider). Its payout events are written to the
 * platform log, never to the sale, whose history the end buyer reads
 * (b2b/view.ts moneyAuditTarget).
 *
 * What comes back to the buyer of a deal SettlX financed repays the loan
 * first (deps.loans, loans/repay.ts), once per collection; only the rest is
 * refunded, and a collection that went to the loan in full has no row. While
 * the loan is not seen on the buyer's deal address, the collection waits,
 * unrecorded, and the address stays open. A collection another deal already
 * holds (a payout row, or its loan's repayment: collectRefOwner) is never
 * paid out or repaid from, whichever party's address it left: the alarm
 * above is raised before anything is recorded.
 *
 * A DEAL IN BTC runs through the same pass in its own token: the balances, the
 * permit, the collection and its log are read and made in mBTC (deps.inDealToken),
 * and the row goes to the Bitcoin payer with the miner fee quoted now. What
 * differs, always towards keeping the money where it is:
 *   - a deal whose token cannot be told (its rail is off), or whose currency
 *     and chain do not go together, is left alone, its keys open;
 *   - a payout that does not cover the miner fee and the dust limit now, or for
 *     which no fee can be quoted, stays on the deal address and is tried again
 *     every pass (fees move), with an error-level alert at a limited rate;
 *   - an address is closed only once every payout of the deal is confirmed on
 *     Bitcoin (a row is PAID at its broadcast), and the buyer's only once no
 *     deposit of the deal can still be minted to it;
 *   - no loan is asked about it: loans are in USD and refuse it.
 */

export type PayoutPurpose = 'PUBLIC_PAYOUT' | 'PUBLIC_REFUND';
/** Why money came back to the buyer, best effort from the escrow's state when it was collected. */
export type RefundReason = 'OVERPAYMENT' | 'BUFFER' | 'REFUND';

/**
 * The reason for a refund collected now: while the escrow runs (Funded,
 * Active) it can only be what the buyer sent beyond the funding; once
 * Settled (or erased) it is the unused buffer the last release returned;
 * Refunded, Disputed (a ruling for the buyer) or a cancelled deal is a
 * refund. Null when the state says nothing.
 */
export function refundReason(onChain: string | null, dealState: string): RefundReason | null {
  if (dealState === 'CANCELLED' || onChain === 'Refunded' || onChain === 'Disputed') return 'REFUND';
  if (onChain === 'Settled' || onChain === 'Shredded') return 'BUFFER';
  if (onChain === 'Funded' || onChain === 'Active') return 'OVERPAYMENT';
  return null;
}

/**
 * A payout owed to a stamped wallet and to nobody else: a public deal's, or a back-to-back supplier's share of a
 * sale tranche (b2b/writers.ts, purpose B2B_SUPPLIER). The payer holds it rather than failing it, and burns it from
 * the hot wallet without a permit; nothing may return it to an account.
 */
export function isPublicPurpose(purpose: string | null | undefined): purpose is PayoutPurpose | 'B2B_SUPPLIER' {
  return purpose === 'PUBLIC_PAYOUT' || purpose === 'PUBLIC_REFUND' || purpose === 'B2B_SUPPLIER';
}

export interface PublicMove {
  dealId: string;
  party: 'SELLER' | 'BUYER';
  network: string;
  destination: string;
  gross: bigint;
  purpose: PayoutPurpose;
  milestoneSeq?: number;
}

export interface PublicPlanInput {
  deal: {
    id: string; privacy: string; rail: string; chain: string;
    sellerPayoutWallet: string | null; buyerRefundWallet: string | null; state: string;
  };
  sellerBalance: bigint;
  buyerBalance: bigint;
  /** The escrow has not taken the funding yet: the buyer's deposit is still building it up. */
  buyerStillFunding: boolean;
  /** The latest milestone released on this deal, if any: what a seller payout is attributed to. */
  latestReleasedSeq?: number | null;
}

/**
 * What to pay out of a public deal's deal addresses this pass: pure, from
 * balances and deal state. `missing` is told of a party whose stamped wallet
 * is missing (nothing is moved for them).
 */
export function planPublicMoves(
  input: PublicPlanInput,
  missing?: (dealId: string, party: 'SELLER' | 'BUYER') => void,
): PublicMove[] {
  const { deal } = input;
  if (deal.privacy !== 'PUBLIC' || deal.rail !== 'CRYPTO' || !deal.chain) return [];
  const moves: PublicMove[] = [];
  if (input.sellerBalance > 0n) {
    if (!deal.sellerPayoutWallet) missing?.(deal.id, 'SELLER');
    else {
      moves.push({
        dealId: deal.id, party: 'SELLER', network: deal.chain, destination: deal.sellerPayoutWallet,
        gross: input.sellerBalance, purpose: 'PUBLIC_PAYOUT',
        ...(input.latestReleasedSeq != null ? { milestoneSeq: input.latestReleasedSeq } : {}),
      });
    }
  }
  if (input.buyerBalance > 0n && !input.buyerStillFunding) {
    if (!deal.buyerRefundWallet) missing?.(deal.id, 'BUYER');
    else {
      moves.push({
        dealId: deal.id, party: 'BUYER', network: deal.chain, destination: deal.buyerRefundWallet,
        gross: input.buyerBalance, purpose: 'PUBLIC_REFUND',
      });
    }
  }
  return moves;
}

/**
 * Can `address` be paid on `chain` right now? Re-validated before every
 * payout: the format (EVM checksummed and not zero, Stellar StrKey, an
 * address of that Bitcoin network), on Stellar that the account exists and
 * trusts the asset, and on Bitcoin what the rail says of it (never SettlX's
 * own address, never an output under the dust limit). `null` when that cannot
 * be told now (Horizon or the explorer down, no such rail here): try again
 * later, blame nobody.
 */
export async function publicWalletReceives(
  chain: string, address: string, stellarReceives: ((account: string) => Promise<boolean>) | null,
  bitcoinReceives: ((address: string) => Promise<boolean | null>) | null = null,
): Promise<boolean | null> {
  if (!walletValidForChain(chain, address)) return false;
  const ask = bitcoinNetwork(chain) ? bitcoinReceives : chain.startsWith('stellar-') ? stellarReceives : async () => true;
  if (!ask) return null;
  try {
    return await ask(address);
  } catch {
    return null;
  }
}

/** One open deal key, as `repo.openSecurexDealKeys()` lists it. */
export interface PublicDealKey {
  id: string; subject_id: string; deal_id: string; public_key_jwk: unknown;
  state: string; buyer_id: string | null; seller_id: string | null; escrow_contract_id: string | null; privacy: string;
  rail?: string | null; chain?: string | null; currency?: string | null;
  seller_payout_wallet?: string | null; buyer_refund_wallet?: string | null;
  released_seq?: number | null;
  /** deals.b2b_role: where a SELLER payout event is written (b2b/view.ts moneyAuditTarget). */
  b2b_role?: string | null;
}

/** A payout row, as `repo.recordPublicPayout` inserts it into securex_withdrawals. */
export interface PublicPayoutRow {
  dealId: string; userId: string; party: 'SELLER' | 'BUYER'; holder: string; network: string;
  destination: string; gross: string; fee: string; net: string; redemptionRef: string;
  payoutNonce: string | null; permitDeadline: string; permitSignature: string; intentSignature: string;
  purpose: PayoutPurpose; milestoneSeq: number | null; reason: RefundReason | null; collectRef: string;
}

/** The hot wallet, in one mirror token. */
export interface PayoutHotWallet {
  address: string;
  /** Let the Issuer burn from the hot wallet (once per token, ever): the payer burns a public payout with no permit. */
  ensureIssuerApproval(): Promise<void>;
  canCollect(owner: string): Promise<boolean>;
  collect(from: string, amount: bigint): Promise<string>;
  /** Every transfer from `from` into the hot wallet, keyed `tx:logIndex`, with the block it was mined in. */
  collectedFrom(from: string): Promise<Array<{ ref: string; tx: string; amount: bigint; block: number }>>;
}

/** SecureX, in one mirror token. */
export interface PayoutChain { tokenBalance(address: string): Promise<bigint>; readDeal(id: string): Promise<{ state: string }> }

export interface PublicPayoutDeps {
  repo: {
    openSecurexDealKeys(): Promise<PublicDealKey[]>;
    /** The latest milestone recorded as released, read when a payout is recorded: a release can land after the pass listed the deals. */
    latestReleasedSeq(dealId: string): Promise<number | null>;
    /** The collect references this deal's payout rows already carry. */
    publicCollectRefs(dealId: string): Promise<string[]>;
    /** Insert, unless a row with the same collect reference exists; true when inserted. */
    recordPublicPayout(row: PublicPayoutRow): Promise<boolean>;
    /**
     * The deal that holds this collect reference, and in what: its payout row, or its loan's repayment (a public
     * buyer's collection that repaid a deal loan, in full with no payout row); null when none.
     */
    collectRefOwner(ref: string): Promise<{ dealId: string; heldBy: 'PUBLIC_PAYOUT' | 'LOAN_REPAYMENT' } | null>;
    /** Which of these transfer refs the account ledger holds as DEAL_RETURN credits. */
    dealReturnRefsAmong(refs: string[]): Promise<Set<string>>;
    closeDealKey(id: string): Promise<void>;
    /** Closes a BTC deal's buyer address unless a deposit of the deal can still be minted to it, decided as it closes. True if closed. */
    closeBtcBuyerDealKey(id: string, dealId: string): Promise<boolean>;
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
    /** A BTC deal's payouts not confirmed on Bitcoin yet, and its deposits that can still be minted (deal.repository.ts). */
    bitcoinMoneyMoving(dealId: string): Promise<{ payouts: number; deposits: number }>;
  };
  /** SecureX in the USD mirror. */
  sx: PayoutChain;
  /** The SecureX hot wallet in the USD mirror; null on a deployment without one (nothing is done). */
  hotWallet: PayoutHotWallet | null;
  /**
   * The two above in the deal's own token (securex/runtime.ts dealToken: mBTC for a BTC deal), or null for a deal in the
   * USD mirror. Throws CurrencyTokenMissingError while the token cannot be told: the deal is then left alone.
   */
  inDealToken(deal: PublicDealKey): Promise<{ token: string; sx: PayoutChain; hotWallet: PayoutHotWallet } | null>;
  /** The deal address a key controls. */
  addressOf(jwk: unknown): string | null;
  /** publicWalletReceives, wired to the live Stellar and Bitcoin rails, for a payout of `gross` (mirror units). */
  canReceive(chain: string, address: string, gross?: bigint): Promise<boolean | null>;
  /** The redemption reference (and EVM payout nonce) for a payout, deterministic in `collectRef`. */
  redemption(network: string, destination: string, gross: bigint, collectRef: string)
    : Promise<Redemption | null>;
  /**
   * Deal loans (loans/repay.ts): money returning to a financed deal's buyer
   * repays SettlX first, the rest is refunded. Absent: no loans here.
   */
  loans?: {
    /**
     * Repay from one collection, once (loan:<collectRef>); what it took, 0n when nothing. `buyerAddress` is where the
     * loan was paid in: 'waiting' while the loan is not seen there, and the collection then waits, unrecorded. Asked
     * only once the collection is known to be no other deal's.
     */
    repayFromReturn(dealId: string, collectRef: string, amount: bigint, buyerAddress: string): Promise<bigint | 'waiting'>;
    /** This deal's collections that went to the loan in full: they have no refund row. */
    collectRefsRepaid(dealId: string): Promise<string[]>;
  };
  log: (msg: string, detail?: unknown) => void;
  /** Error level: a BTC deal's money held. `log` when not given. */
  alert?: (msg: string, detail?: unknown) => void;
  /** What limits those alerts to one each per HELD_ALERT_EVERY_MS; the process's own when not given. */
  alarms?: Alarms;
  now?: () => number;
}

/**
 * How often a BTC deal's held money is raised again. Longer than the rail's own alarms: a leftover too small for
 * Bitcoin to carry can stay held for good, and it is not an incident.
 */
export const HELD_ALERT_EVERY_MS = 60 * 60_000;
const heldAlarms = new Alarms(Date.now, HELD_ALERT_EVERY_MS);

const CLOSED_ON_CHAIN = new Set(['Settled', 'Refunded', 'Shredded']);
/** A payout burns from the hot wallet, which has approved the Issuer: no permit expires. */
const NO_PERMIT_DAYS = 365;
/** What another deal holds a collection in, as the conflict alarm names it. */
const heldByLabel = (heldBy: 'PUBLIC_PAYOUT' | 'LOAN_REPAYMENT') =>
  heldBy === 'LOAN_REPAYMENT' ? 'a loan repayment of another deal' : 'PUBLIC_PAYOUT of another deal';

/** Said once per process, not every pass. */
const said = new Set<string>();
function once(key: string, say: () => void) {
  if (said.has(key)) return;
  said.add(key);
  say();
}

/** Deterministic per collected transfer: the same collection can never be paid under two references. */
export function publicRedemptionSeed(collectRef: string): string {
  return ethers.id(`settlx-public-payout:${collectRef}`);
}

/** The EVM payout contract's nonce for a collected transfer (64 bits of its seed). */
export function publicPayoutNonce(collectRef: string): bigint {
  return BigInt(publicRedemptionSeed(collectRef).slice(0, 18));
}

/**
 * One pass over the open public crypto deals: record every collection not
 * recorded yet, collect what planPublicMoves says is owed (only when the
 * stamped wallet can receive it now), queue it for the payer, and close a
 * deal address once its deal is over and it is empty.
 */
export async function publicPayoutsTick(deps: PublicPayoutDeps): Promise<{ queued: number }> {
  if (!deps.hotWallet) return { queued: 0 };
  const usd = { token: null, sx: deps.sx, hotWallet: deps.hotWallet };
  const { repo, log } = deps;
  const alarms = deps.alarms ?? heldAlarms;
  const held = (key: string, msg: string, detail: unknown) => { if (alarms.should(key)) (deps.alert ?? log)(msg, detail); };
  const now = deps.now ?? (() => Date.now());
  let queued = 0;

  /** The tokens (null: the USD mirror) the Issuer is known approved on this pass. */
  const approved = new Set<string | null>();
  const byDeal = new Map<string, PublicDealKey[]>();
  for (const k of await repo.openSecurexDealKeys()) {
    if (k.privacy !== 'PUBLIC' || k.rail !== 'CRYPTO') continue;
    byDeal.set(k.deal_id, [...(byDeal.get(k.deal_id) ?? []), k]);
  }

  for (const [dealId, keys] of byDeal) {
    try {
      const head = keys[0];
      const chain = head.chain ?? '';
      const btc = isBtcDeal(head);
      // A row burns and pays in the token of its network: a deal in the other currency would be converted one for one.
      if (btc !== !!bitcoinNetwork(chain)) {
        held(`chain:${dealId}`, "public payout: ALARM, the deal's currency and its chain do not go together; nothing read or moved, its addresses kept open", { dealId, currency: head.currency ?? null, chain });
        continue;
      }
      let own: Awaited<ReturnType<PublicPayoutDeps['inDealToken']>>;
      try {
        own = await deps.inDealToken(head);
      } catch (e) {
        if (!(e instanceof CurrencyTokenMissingError)) throw e;
        held(`token:${dealId}`, 'public payout: the token of a deal cannot be told now (a BTC deal, its rail off); left alone, retried every pass', { dealId, chain, error: e.message });
        continue;
      }
      if (btc && !own) {
        held(`token:${dealId}`, 'public payout: no token of its own for a BTC deal; left alone, never read in the USD token', { dealId, chain });
        continue;
      }
      const { token, sx, hotWallet: hw } = own ?? usd;
      const loans = btc ? undefined : deps.loans;
      const partyOf = (k: PublicDealKey): 'SELLER' | 'BUYER' | null =>
        k.buyer_id && k.subject_id === k.buyer_id ? 'BUYER' : k.seller_id && k.subject_id === k.seller_id ? 'SELLER' : null;
      const destinationOf = (party: 'SELLER' | 'BUYER') =>
        party === 'SELLER' ? head.seller_payout_wallet ?? null : head.buyer_refund_wallet ?? null;
      const parties = keys.flatMap((k) => {
        const party = partyOf(k);
        if (!party) {
          once(`stranger:${k.id}`, () => log('public payout: a key on the deal belongs to neither party of the deal; ignored', { dealId, keyId: k.id }));
          return [];
        }
        const address = deps.addressOf(k.public_key_jwk);
        return address ? [{ key: k, party, address }] : [];
      });
      // A party's money event, where moneyAuditTarget puts it: a back-to-back sale's trader's on the platform log.
      const audited = (party: string, type: string, payload: Record<string, unknown>) => {
        const t = moneyAuditTarget(dealId, head.b2b_role, party);
        return repo.recordAudit(t.dealId, 'system', type, { ...payload, ...t.extra });
      };
      const alarm = (ref: string, party: string, detail: Record<string, unknown>) => once(`conflict:${dealId}:${ref}`, () => {
        log('public payout: ALARM, a collection from this deal address is already held elsewhere; not paid, address kept open', { dealId, ref, ...detail });
        void audited(party, 'PUBLIC_COLLECT_CONFLICT', { ref, party, ...detail }).catch(() => {});
      });

      const escrowState = async () => (head.escrow_contract_id ? (await sx.readDeal(head.escrow_contract_id)).state : null);
      // As the pass begins: what may be moved. Why money came back is read again when it is recorded: the last release can
      // land in between, and what it returned would be called an over-payment.
      const onChain = await escrowState();
      const cancelled = head.state === 'CANCELLED';

      // Every transfer from a deal address into the hot wallet is a payout
      // owed to that party: recorded here, once, whatever pass collected it.
      // Answers how many it could not record (the address is then kept open).
      // `made`: the collection this pass just sent. The logs answered may be
      // those of before it (a node or a client a moment behind): it is then
      // one not recorded, or an empty address would be closed over it.
      const recordCollected = async (p: (typeof parties)[number], made?: string): Promise<number> => {
        let unrecorded = 0;
        const known = new Set([...await repo.publicCollectRefs(dealId), ...(loans ? await loans.collectRefsRepaid(dealId) : [])]);
        const all = await hw.collectedFrom(p.address);
        if (made && !all.some((t) => t.tx.toLowerCase() === made.toLowerCase())) {
          log('public payout: a collection is not in the logs yet; recorded on a later pass, its address kept open', { dealId, party: p.party, tx: made });
          unrecorded++;
        }
        const fresh = all.filter((t) => !known.has(t.ref) && t.amount > 0n);
        // Already an account's money: never paid a second time.
        const credited = fresh.length ? await repo.dealReturnRefsAmong(fresh.map((t) => t.ref)) : new Set<string>();
        for (const t of fresh) {
          if (credited.has(t.ref)) {
            alarm(t.ref, p.party, { heldBy: 'DEAL_RETURN', amount: t.amount.toString() });
            unrecorded++;
            continue;
          }
          // Never another deal's collection (one address shared by two deals), whichever party this is: checked before
          // anything goes to the loan or a payout row, so no transfer another deal's payout or loan already holds is
          // paid again. A collection repaid to a loan in full has no payout row: the insert alone would not see it.
          const owner = await repo.collectRefOwner(t.ref);
          if (owner !== null && owner.dealId !== dealId) {
            alarm(t.ref, p.party, { heldBy: heldByLabel(owner.heldBy), otherDealId: owner.dealId, amount: t.amount.toString() });
            unrecorded++;
            continue;
          }
          // A financed deal's buyer repays SettlX first from what comes back (spec §2.6); only the rest is refunded.
          // Never a seller's payout, a back-to-back sale's trader's included.
          let toLoan = 0n;
          if (p.party === 'BUYER' && loans) {
            let repaid: bigint | 'waiting';
            try {
              repaid = await loans.repayFromReturn(dealId, t.ref, t.amount, p.address);
            } catch (e) {
              once(`loan-failed:${dealId}:${t.ref}`, () => log('public payout: repaying the loan from a collection failed; not refunded yet, retried every pass', { dealId, ref: t.ref, error: String(e) }));
              unrecorded++;
              continue;
            }
            if (repaid === 'waiting') {
              once(`loan-wait:${dealId}:${t.ref}`, () => log("public payout: a financed deal's return waits on its loan, not seen on the buyer's deal address; not refunded yet, retried every pass", { dealId, ref: t.ref }));
              unrecorded++;
              continue;
            }
            toLoan = repaid;
          }
          const gross = t.amount - toLoan;
          if (gross <= 0n) { known.add(t.ref); continue; }
          const destination = destinationOf(p.party);
          if (!destination || !chain) {
            once(`unrecorded:${t.ref}`, () => log('public payout: collected money has no stamped wallet to go to', { dealId, party: p.party, ref: t.ref }));
            unrecorded++;
            continue;
          }
          let ref: Redemption | null;
          try {
            ref = await deps.redemption(chain, destination, gross, t.ref);
          } catch (e) {
            if (!btc) throw e;
            // Collected, and no miner fee it covers can be quoted any more: it waits in the hot wallet for the next pass.
            held(`unquoted:${t.ref}`, 'public payout: a BTC collection held in the hot wallet, not queued: its payment cannot be quoted now; retried every pass', { dealId, party: p.party, ref: t.ref, amount: gross.toString(), error: String((e as Error)?.message ?? e) });
            unrecorded++;
            continue;
          }
          if (!ref) {
            once(`norail:${dealId}:${chain}`, () => log('public payout: this deployment has no rail for the deal chain', { dealId, chain }));
            unrecorded++;
            continue;
          }
          const inserted = await repo.recordPublicPayout({
            dealId, userId: p.key.subject_id, party: p.party, holder: hw.address, network: chain, destination,
            // The rail's quote where it fixes one at the request (Bitcoin's miner fee), else the 0.2%.
            gross: gross.toString(), ...withdrawalAmounts(gross, ref, withdrawNet),
            redemptionRef: ref.redemptionRef, payoutNonce: ref.payoutNonce,
            permitDeadline: String(Math.floor(now() / 1000) + NO_PERMIT_DAYS * 86_400), permitSignature: '0x', intentSignature: '',
            purpose: p.party === 'SELLER' ? 'PUBLIC_PAYOUT' : 'PUBLIC_REFUND',
            milestoneSeq: p.party === 'SELLER' ? await repo.latestReleasedSeq(dealId) : null,
            reason: p.party === 'BUYER' ? refundReason(await escrowState(), head.state) : null,
            collectRef: t.ref,
          });
          if (!inserted) {
            const holder = await repo.collectRefOwner(t.ref);
            if (holder?.dealId !== dealId) {
              alarm(t.ref, p.party, {
                heldBy: holder ? heldByLabel(holder.heldBy) : 'PUBLIC_PAYOUT of another deal', otherDealId: holder?.dealId ?? null, amount: gross.toString(),
              });
              unrecorded++;
            }
            continue;
          }
          queued++;
          known.add(t.ref);
          await audited(p.party, p.party === 'SELLER' ? 'PUBLIC_PAYOUT_QUEUED' : 'PUBLIC_REFUND_QUEUED', {
            network: chain, destination, gross: gross.toString(), collectTx: t.tx,
          });
        }
        return unrecorded;
      };

      const seller = parties.find((p) => p.party === 'SELLER');
      const buyer = parties.find((p) => p.party === 'BUYER');
      const unrecorded = new Map<string, number>();
      for (const p of parties) unrecorded.set(p.address, await recordCollected(p));

      const over = cancelled || (onChain !== null && CLOSED_ON_CHAIN.has(onChain));
      // Read before the balances: a deposit that can no longer be minted now is in the balance read next, or nowhere.
      const depositsMoving = btc && over ? (await repo.bitcoinMoneyMoving(dealId)).deposits : 0;
      const buyerStillFunding = !(cancelled || (onChain !== null && onChain !== 'Created' && onChain !== 'None'));
      const balances = new Map<string, bigint>();
      for (const p of parties) balances.set(p.address, await sx.tokenBalance(p.address));

      const moves = planPublicMoves({
        deal: {
          id: dealId, privacy: head.privacy, rail: head.rail ?? '', chain, state: head.state,
          sellerPayoutWallet: head.seller_payout_wallet ?? null, buyerRefundWallet: head.buyer_refund_wallet ?? null,
        },
        sellerBalance: seller ? balances.get(seller.address)! : 0n,
        buyerBalance: buyer ? balances.get(buyer.address)! : 0n,
        buyerStillFunding,
        latestReleasedSeq: head.released_seq ?? null,
      }, (id, party) => once(`missing:${id}:${party}`, () => log('public payout: the deal has no stamped wallet for this party', { dealId: id, party })));

      for (const m of moves) {
        const p = m.party === 'SELLER' ? seller! : buyer!;
        const receives = await deps.canReceive(m.network, m.destination, m.gross);
        if (receives === null) {
          if (btc) {
            held(`unknown:${dealId}:${m.party}`, 'public payout: a BTC payout held on the deal address: no miner fee can be quoted now, or the rail cannot be asked; retried every pass', { dealId, party: m.party, gross: m.gross.toString() });
            continue;
          }
          once(`unknown:${dealId}:${m.party}`, () => log('public payout: cannot tell now whether the wallet can receive (or no rail for the chain); retried every pass', { dealId, party: m.party }));
          continue;
        }
        if (!receives) {
          // Left on the deal address, where it is still the party's: retried
          // every pass, and the deal is marked once for the operators. A BTC
          // one is said again at a limited rate: the fee it waits on moves.
          if (btc) {
            held(`blocked:${dealId}:${m.party}`, 'public payout: a BTC payout held on the deal address: it does not cover the miner fee and the dust limit now, or its wallet can never be paid; retried every pass', { dealId, party: m.party, gross: m.gross.toString() });
          }
          once(`blocked:${dealId}:${m.party}:${m.destination}`, () => {
            log('public payout: the stamped wallet cannot receive; left on the deal address', { dealId, party: m.party });
            void audited(m.party, 'PUBLIC_PAYOUT_BLOCKED', {
              party: m.party, network: m.network, destination: m.destination, gross: m.gross.toString(),
              reason: btc
                ? 'held, tried again every few seconds: the amount does not cover the Bitcoin miner fee of now and the least the network pays to this type of address, or the wallet cannot be paid on this network'
                : 'the wallet cannot receive on this chain (address, on Stellar the account and its USDC trustline, on Bitcoin an amount under the dust limit)',
            }).catch(() => {});
          });
          continue;
        }
        if (!(await hw.canCollect(p.address))) {
          once(`permit:${p.address}`, () => log('public payout: the party has not given the permit to collect from their deal address', { dealId, party: m.party }));
          continue;
        }
        if (!approved.has(token)) {
          await hw.ensureIssuerApproval();
          approved.add(token);
        }
        const made = await hw.collect(p.address, m.gross);
        unrecorded.set(p.address, await recordCollected(p, made));
        balances.set(p.address, await sx.tokenBalance(p.address));
      }

      if (over) {
        // A BTC payout is PAID at its broadcast, and over once it is confirmed: asked now, this pass's rows included.
        const payoutsMoving = btc ? (await repo.bitcoinMoneyMoving(dealId)).payouts : 0;
        for (const p of parties) {
          if (payoutsMoving || (p.party === 'BUYER' && depositsMoving)) continue;
          if (balances.get(p.address) !== 0n || unrecorded.get(p.address)) continue;
          // The logs once more, now that the address read empty: a collection that emptied it is in them, whichever pass
          // made it. One found now is recorded, and an address it could not be recorded for stays open; a BTC one's payout
          // is not over either.
          const before = queued;
          if (await recordCollected(p) || (btc && queued > before)) continue;
          // A BTC deal's buyer: only if no deposit was opened meanwhile, decided as it closes (closeBtcBuyerDealKey).
          if (btc && p.party === 'BUYER') {
            if (!(await repo.closeBtcBuyerDealKey(p.key.id, dealId))) log('public payout: a deposit was opened as the buyer address was closing; kept open', { dealId });
          } else await repo.closeDealKey(p.key.id);
        }
      }
    } catch (e) {
      log('public payout pass failed for a deal', { dealId, error: String(e) });
    }
  }
  if (queued) log('public payouts pass', { queued });
  return { queued };
}
