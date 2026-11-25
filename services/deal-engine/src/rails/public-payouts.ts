import { ethers } from 'ethers';
import { splitLinkedSale, type LinkedSaleOutcome, type SaleSplitChain, type SaleSplitRepo } from '../b2b/sale-split';
import { publicTraderWriter, type Redemption } from '../b2b/writers';
import { walletValidForChain } from '../modes';
import { withdrawNet } from './fees';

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
 * A back-to-back sale's seller address is the trader's (b2b/): what it
 * releases is split with the supplier (b2b/sale-split.ts) and never paid out
 * whole here, by the sale's role, which outlives its link.
 *
 * What comes back to the buyer of a deal SettlX financed repays the loan
 * first (deps.loans, loans/repay.ts), once per collection; only the rest is
 * refunded, and a collection that went to the loan in full has no row. While
 * the loan is not seen on the buyer's deal address, the collection waits,
 * unrecorded, and the address stays open. A collection another deal already
 * holds (a payout row, or its loan's repayment: collectRefOwner) is never
 * paid out, split or repaid from, whichever party's address it left: the
 * alarm above is raised before anything is recorded.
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
 * payout: the format (EVM checksummed and not zero, Stellar StrKey), and on
 * Stellar that the account exists and trusts the asset. `null` when that
 * cannot be told now (Horizon down, no Stellar rail here): try again later,
 * blame nobody.
 */
export async function publicWalletReceives(
  chain: string, address: string, stellarReceives: ((account: string) => Promise<boolean>) | null,
): Promise<boolean | null> {
  if (!walletValidForChain(chain, address)) return false;
  if (!chain.startsWith('stellar-')) return true;
  if (!stellarReceives) return null;
  try {
    return await stellarReceives(address);
  } catch {
    return null;
  }
}

/** One open deal key, as `repo.openSecurexDealKeys()` lists it. */
export interface PublicDealKey {
  id: string; subject_id: string; deal_id: string; public_key_jwk: unknown;
  state: string; buyer_id: string | null; seller_id: string | null; escrow_contract_id: string | null; privacy: string;
  rail?: string | null; chain?: string | null;
  seller_payout_wallet?: string | null; buyer_refund_wallet?: string | null;
  released_seq?: number | null;
  /** deals.b2b_role: 'SALE' for a back-to-back sale (b2b/), whose seller address is split, with its link or without. */
  b2b_role?: string | null;
}

/** A payout row, as `repo.recordPublicPayout` inserts it into securex_withdrawals. */
export interface PublicPayoutRow {
  dealId: string; userId: string; party: 'SELLER' | 'BUYER'; holder: string; network: string;
  destination: string; gross: string; fee: string; net: string; redemptionRef: string;
  payoutNonce: string | null; permitDeadline: string; permitSignature: string; intentSignature: string;
  purpose: PayoutPurpose; milestoneSeq: number | null; reason: RefundReason | null; collectRef: string;
}

export interface PublicPayoutDeps {
  repo: {
    openSecurexDealKeys(): Promise<PublicDealKey[]>;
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
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
  };
  sx: { tokenBalance(address: string): Promise<bigint>; readDeal(id: string): Promise<{ state: string }> };
  /** The SecureX hot wallet; null on a deployment without one (nothing is done). */
  hotWallet: {
    address: string;
    /** Let the Issuer burn from the hot wallet (once, ever): the payer burns a public payout with no permit. */
    ensureIssuerApproval(): Promise<void>;
    canCollect(owner: string): Promise<boolean>;
    collect(from: string, amount: bigint): Promise<string>;
    /** Every transfer from `from` into the hot wallet, keyed `tx:logIndex`, with the block it was mined in. */
    collectedFrom(from: string): Promise<Array<{ ref: string; tx: string; amount: bigint; block: number }>>;
  } | null;
  /** The deal address a key controls. */
  addressOf(jwk: unknown): string | null;
  /** publicWalletReceives, wired to the live Stellar rail. */
  canReceive(chain: string, address: string): Promise<boolean | null>;
  /** The redemption reference (and EVM payout nonce) for a payout, deterministic in `collectRef`. */
  redemption(network: string, destination: string, gross: bigint, collectRef: string)
    : Promise<{ redemptionRef: string; payoutNonce: string | null } | null>;
  /**
   * A back-to-back sale's split (b2b/sale-split.ts), its chain read in the USDC mirror. Without it a sale's seller
   * address is left as it is: never paid out whole.
   */
  b2b?: SaleSplitChain & SaleSplitRepo & { decimals: number };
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
  now?: () => number;
}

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
  const hw = deps.hotWallet;
  if (!hw) return { queued: 0 };
  const { repo, sx, log } = deps;
  const now = deps.now ?? (() => Date.now());
  let queued = 0;

  let approved = false;
  const byDeal = new Map<string, PublicDealKey[]>();
  for (const k of await repo.openSecurexDealKeys()) {
    if (k.privacy !== 'PUBLIC' || k.rail !== 'CRYPTO') continue;
    byDeal.set(k.deal_id, [...(byDeal.get(k.deal_id) ?? []), k]);
  }

  for (const [dealId, keys] of byDeal) {
    try {
      const head = keys[0];
      const chain = head.chain ?? '';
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
      const alarm = (ref: string, party: string, detail: Record<string, unknown>) => once(`conflict:${dealId}:${ref}`, () => {
        log('public payout: ALARM, a collection from this deal address is already held elsewhere; not paid, address kept open', { dealId, ref, ...detail });
        void repo.recordAudit(dealId, 'system', 'PUBLIC_COLLECT_CONFLICT', { ref, party, ...detail }).catch(() => {});
      });

      const onChain = head.escrow_contract_id ? (await sx.readDeal(head.escrow_contract_id)).state : null;
      const cancelled = head.state === 'CANCELLED';

      // Every transfer from a deal address into the hot wallet is a payout
      // owed to that party: recorded here, once, whatever pass collected it.
      // Answers how many it could not record (the address is then kept open).
      const recordCollected = async (p: (typeof parties)[number]): Promise<number> => {
        let unrecorded = 0;
        const known = new Set([...await repo.publicCollectRefs(dealId), ...(deps.loans ? await deps.loans.collectRefsRepaid(dealId) : [])]);
        const fresh = (await hw.collectedFrom(p.address)).filter((t) => !known.has(t.ref) && t.amount > 0n);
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
          // Never a seller's payout, nor a back-to-back sale's split (it never reaches here).
          let toLoan = 0n;
          if (p.party === 'BUYER' && deps.loans) {
            let repaid: bigint | 'waiting';
            try {
              repaid = await deps.loans.repayFromReturn(dealId, t.ref, t.amount, p.address);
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
          const ref = await deps.redemption(chain, destination, gross, t.ref);
          if (!ref) {
            once(`norail:${dealId}:${chain}`, () => log('public payout: this deployment has no rail for the deal chain', { dealId, chain }));
            unrecorded++;
            continue;
          }
          const inserted = await repo.recordPublicPayout({
            dealId, userId: p.key.subject_id, party: p.party, holder: hw.address, network: chain, destination,
            gross: gross.toString(), fee: (gross - withdrawNet(gross)).toString(), net: withdrawNet(gross).toString(),
            redemptionRef: ref.redemptionRef, payoutNonce: ref.payoutNonce,
            permitDeadline: String(Math.floor(now() / 1000) + NO_PERMIT_DAYS * 86_400), permitSignature: '0x', intentSignature: '',
            purpose: p.party === 'SELLER' ? 'PUBLIC_PAYOUT' : 'PUBLIC_REFUND',
            milestoneSeq: p.party === 'SELLER' ? head.released_seq ?? null : null,
            reason: p.party === 'BUYER' ? refundReason(onChain, head.state) : null,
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
          await repo.recordAudit(dealId, 'system', p.party === 'SELLER' ? 'PUBLIC_PAYOUT_QUEUED' : 'PUBLIC_REFUND_QUEUED', {
            network: chain, destination, gross: gross.toString(), collectTx: t.tx,
          });
        }
        return unrecorded;
      };

      // A back-to-back sale (b2b/): the trader's seller address is collected and split by b2b/sale-split.ts, the
      // supplier first, never recorded whole above. Nothing of the split goes into the sale's own history: its end
      // buyer reads that, and the trader's part would tell them the supplier's price.
      const splitSale = async (p: (typeof parties)[number]): Promise<LinkedSaleOutcome | null> => {
        const b2b = deps.b2b;
        if (!b2b) {
          once(`b2b:${dealId}`, () => log("public payout: a back-to-back sale's seller address is not paid out: the pass has no split", { dealId }));
          return null;
        }
        const wallet = head.seller_payout_wallet ?? null;
        return splitLinkedSale({
          ...b2b, hotWalletAddress: hw.address,
          collectedFrom: (a) => hw.collectedFrom(a), canCollect: (a) => hw.canCollect(a), collect: (a, amount) => hw.collect(a, amount),
          balance: (a) => sx.tokenBalance(a), redemption: deps.redemption, log, now,
        }, { dealId, escrowDealId: head.escrow_contract_id, state: head.state }, p.address, {
          recordedAmong: async (refs) => {
            const known = new Set(await repo.publicCollectRefs(dealId));
            return new Set(refs.filter((r) => known.has(r)));
          },
          // Another deal's payout or loan repayment (one address shared by two deals): never split, alarmed, kept open.
          heldElsewhere: async (refs) => {
            const held = new Set<string>();
            for (const ref of refs) {
              const owner = await repo.collectRefOwner(ref);
              if (owner === null || owner.dealId === dealId) continue;
              alarm(ref, p.party, { heldBy: heldByLabel(owner.heldBy), otherDealId: owner.dealId });
              held.add(ref);
            }
            return held;
          },
          // The trader's payout is planned on the split's own amount (the transfer and what the link held): its EVM
          // redemption depends on it.
          writers: async (t, plan) => {
            let redemption: { amount: bigint; value: Redemption } | null = null;
            if (plan.trader > 0n) {
              if (!wallet || !chain) throw new Error("the sale has no stamped wallet or chain for the trader's part");
              const value = await deps.redemption(chain, wallet, plan.trader, t.ref);
              if (!value) throw new Error(`this deployment has no rail for ${chain}`);
              redemption = { amount: plan.trader, value };
            }
            return publicTraderWriter({
              traderId: p.key.subject_id, saleDealId: dealId, t, hotWallet: hw.address, chain, wallet: wallet ?? '', nowMs: now(),
              milestoneSeq: head.released_seq ?? null, redemption,
            }, b2b.sink);
          },
          splitDone: (t, out) => repo.recordAudit(null, 'system', 'B2B_SPLIT', {
            saleDealId: dealId, collectTx: t.tx, gross: t.amount.toString(), supplierRows: out.paid.length, trader: out.trader.toString(),
          }),
          // As for any seller: a stamped wallet on a chain this deployment pays. One that cannot receive does not hold
          // the supplier's money back: the payer holds the trader's payout (rails/withdrawals.ts).
          mayCollect: async () => {
            if (!wallet || !chain) {
              once(`missing:${dealId}:SELLER`, () => log('public payout: the deal has no stamped wallet for this party', { dealId, party: 'SELLER' }));
              return false;
            }
            const receives = await deps.canReceive(chain, wallet);
            if (receives === null) {
              once(`unknown:${dealId}:SELLER`, () => log('public payout: cannot tell now whether the wallet can receive (or no rail for the chain); retried every pass', { dealId, party: 'SELLER' }));
              return false;
            }
            if (!receives) {
              once(`blocked:${dealId}:SELLER:${wallet}`, () => log("public payout: the trader's stamped wallet cannot receive; the supplier is paid first and the payer holds the trader's part", { dealId }));
            }
            if (!approved) {
              await hw.ensureIssuerApproval();
              approved = true;
            }
            return true;
          },
        });
      };

      const seller = parties.find((p) => p.party === 'SELLER');
      const buyer = parties.find((p) => p.party === 'BUYER');
      // By the sale's role, not its link: the link row goes with the purchase's erasure.
      const splitSeller = head.b2b_role === 'SALE' ? seller ?? null : null;
      const unrecorded = new Map<string, number>();
      for (const p of parties) if (p !== splitSeller) unrecorded.set(p.address, await recordCollected(p));
      const split = splitSeller ? await splitSale(splitSeller) : null;
      if (split) queued += split.credited;

      const buyerStillFunding = !(cancelled || (onChain !== null && onChain !== 'Created' && onChain !== 'None'));
      const balances = new Map<string, bigint>();
      for (const p of parties) if (p !== splitSeller) balances.set(p.address, await sx.tokenBalance(p.address));

      const moves = planPublicMoves({
        deal: {
          id: dealId, privacy: head.privacy, rail: head.rail ?? '', chain, state: head.state,
          sellerPayoutWallet: head.seller_payout_wallet ?? null, buyerRefundWallet: head.buyer_refund_wallet ?? null,
        },
        sellerBalance: seller && seller !== splitSeller ? balances.get(seller.address)! : 0n,
        buyerBalance: buyer ? balances.get(buyer.address)! : 0n,
        buyerStillFunding,
        latestReleasedSeq: head.released_seq ?? null,
      }, (id, party) => once(`missing:${id}:${party}`, () => log('public payout: the deal has no stamped wallet for this party', { dealId: id, party })));

      for (const m of moves) {
        const p = m.party === 'SELLER' ? seller! : buyer!;
        const receives = await deps.canReceive(m.network, m.destination);
        if (receives === null) {
          once(`unknown:${dealId}:${m.party}`, () => log('public payout: cannot tell now whether the wallet can receive (or no rail for the chain); retried every pass', { dealId, party: m.party }));
          continue;
        }
        if (!receives) {
          // Left on the deal address, where it is still the party's: retried
          // every pass, and the deal is marked once for the operators.
          once(`blocked:${dealId}:${m.party}:${m.destination}`, () => {
            log('public payout: the stamped wallet cannot receive; left on the deal address', { dealId, party: m.party });
            void repo.recordAudit(dealId, 'system', 'PUBLIC_PAYOUT_BLOCKED', {
              party: m.party, network: m.network, destination: m.destination, gross: m.gross.toString(),
              reason: 'the wallet cannot receive on this chain (address, or on Stellar the account and its USDC trustline)',
            }).catch(() => {});
          });
          continue;
        }
        if (!(await hw.canCollect(p.address))) {
          once(`permit:${p.address}`, () => log('public payout: the party has not given the permit to collect from their deal address', { dealId, party: m.party }));
          continue;
        }
        if (!approved) {
          await hw.ensureIssuerApproval();
          approved = true;
        }
        await hw.collect(p.address, m.gross);
        unrecorded.set(p.address, await recordCollected(p));
        balances.set(p.address, await sx.tokenBalance(p.address));
      }

      const over = cancelled || (onChain !== null && CLOSED_ON_CHAIN.has(onChain));
      if (over) {
        for (const p of parties) {
          // The sale's seller address: once empty and every transfer from it split; never while its chain read fails.
          const empty = p === splitSeller
            ? !!split && split.balance === 0n && !split.waiting
            : balances.get(p.address) === 0n && !unrecorded.get(p.address);
          if (empty) await repo.closeDealKey(p.key.id);
        }
      }
    } catch (e) {
      log('public payout pass failed for a deal', { dealId, error: String(e) });
    }
  }
  if (queued) log('public payouts pass', { queued });
  return { queued };
}
