import { splitLinkedSale, type LinkedSaleOutcome, type SaleSplitChain, type SaleSplitRepo } from '../b2b/sale-split';
import { wireTraderWriter } from '../b2b/writers';
import { refundReason, type PublicDealKey, type RefundReason } from '../rails/public-payouts';
import { wireOrderAmounts } from './amounts';

/**
 * Paying a public fiat deal out by wire (platform modes part C, spec section 3).
 *
 * The sibling of rails/public-payouts.ts for a deal in a currency's mirror
 * token. What the escrow releases to the seller's deal address, and what lands
 * on the buyer's once the escrow is funded (an over-payment, a refund, the
 * unused buffer at the last release, or what arrived on a deal cancelled before
 * funding), is collected into the hot wallet with the permit the party gave,
 * and recorded as a wire order to the bank account stamped on the deal
 * (`sellerBankAccountId` / `buyerBankAccountId`), less 0.2% down to a whole
 * cent. The bank's operator sends it (fiat/desk.ts, server.ts): only then are
 * the tokens burned. Nothing is ever credited to an account.
 *
 * The stamped account is checked again before every order: it must exist,
 * belong to that party, be verified and be in the deal's currency. Otherwise
 * nothing is collected: the money stays on the deal address, where it is still
 * the party's, the deal is marked once "waiting for your bank account", and it
 * is tried again on every pass.
 *
 * Dust: what the bank cannot wire (a collection whose net, less 0.2%, is under
 * a cent -- typically the buyer's funding wire rounded up to the cent) is
 * still collected and recorded, but settled at once: SENT by the system
 * (`sentBy` SYSTEM_SENT, no bank reference), its gross burned by the pass like
 * any sent order, the money kept at the bank as fee. It never reaches the bank
 * desk and needs no bank account.
 *
 * Crash-safe as the crypto pass is: each order is keyed by the collecting
 * transfer itself (`tx:logIndex`, read back from the chain, unique in the
 * database), so a crash between collecting and recording is repaired on the
 * next pass, and a collection never becomes two orders.
 *
 * A back-to-back sale's seller address is the trader's (b2b/): what it
 * releases is split with the supplier (b2b/sale-split.ts), the supplier's wire
 * order first, and never ordered whole here, by the sale's role, which
 * outlives its link. b2b/writers.ts imports from this file and this file from
 * it: each uses the other's exports only inside functions, which CommonJS
 * resolves at call time. Keep it that way.
 */

export type WirePurpose = 'PAYOUT' | 'REFUND';
export type WireStatus = 'QUEUED' | 'SENT' | 'RETURNED' | 'HELD';
/** ACCOUNT: the stamped account cannot be paid now. RETURNED: the wire came back; the account must be verified again. */
export type HeldReason = 'ACCOUNT' | 'RETURNED';
export type AccountProblem = 'MISSING' | 'NOT_OWNER' | 'UNVERIFIED' | 'WRONG_CURRENCY';

/** `sentBy` of an order the system settled itself: dust under a cent, kept as fee, never wired. */
export const SYSTEM_SENT = 'SYSTEM';

/** Would a wire order of `gross` send nothing (under a cent once 0.2% is taken)? */
export function isDust(gross: bigint, decimals: number): boolean {
  return wireOrderAmounts(gross, decimals).net === 0n;
}

export interface FiatMove {
  dealId: string; party: 'SELLER' | 'BUYER'; bankAccountId: string; gross: bigint; purpose: WirePurpose; milestoneSeq?: number;
}

export interface FiatPlanInput {
  deal: {
    id: string; privacy: string; rail: string; currency: string | null; state: string;
    sellerBankAccountId: string | null; buyerBankAccountId: string | null;
  };
  sellerBalance: bigint;
  buyerBalance: bigint;
  /** The escrow has not taken the funding yet: the buyer's deal address is still building it up. */
  buyerStillFunding: boolean;
  /** The latest milestone released on this deal, if any: what a seller payout is attributed to. */
  latestReleasedSeq?: number | null;
}

/**
 * What to pay out of a public fiat deal's deal addresses this pass: pure, from
 * balances and deal state. `missing` is told of a party with no stamped
 * account (nothing is moved for them).
 */
export function planFiatMoves(
  input: FiatPlanInput,
  missing?: (dealId: string, party: 'SELLER' | 'BUYER') => void,
): FiatMove[] {
  const { deal } = input;
  if (deal.privacy !== 'PUBLIC' || deal.rail !== 'FIAT' || !deal.currency) return [];
  const moves: FiatMove[] = [];
  if (input.sellerBalance > 0n) {
    if (!deal.sellerBankAccountId) missing?.(deal.id, 'SELLER');
    else {
      moves.push({
        dealId: deal.id, party: 'SELLER', bankAccountId: deal.sellerBankAccountId, gross: input.sellerBalance, purpose: 'PAYOUT',
        ...(input.latestReleasedSeq != null ? { milestoneSeq: input.latestReleasedSeq } : {}),
      });
    }
  }
  if (input.buyerBalance > 0n && !input.buyerStillFunding) {
    if (!deal.buyerBankAccountId) missing?.(deal.id, 'BUYER');
    else moves.push({ dealId: deal.id, party: 'BUYER', bankAccountId: deal.buyerBankAccountId, gross: input.buyerBalance, purpose: 'REFUND' });
  }
  return moves;
}

/** Why a stamped account cannot be paid now, or null when it can. */
export function accountProblem(
  account: { userId: string; currency: string; verifiedAt: Date | null } | null, owner: string, currency: string,
): AccountProblem | null {
  if (!account) return 'MISSING';
  if (account.userId !== owner) return 'NOT_OWNER';
  if (account.currency.toUpperCase() !== currency.toUpperCase()) return 'WRONG_CURRENCY';
  if (!account.verifiedAt) return 'UNVERIFIED';
  return null;
}

/**
 * Where a QUEUED or HELD order goes this pass, or null for no change. A queued
 * order whose account cannot be paid now is held; a held one is queued again
 * once it can, and, after a returned wire, only once SettlX has verified the
 * account after the return. SENT and RETURNED orders are the bank's: never
 * moved here.
 */
export function wireOrderNext(
  o: { status: WireStatus; returnedAt: Date | null },
  account: { verifiedAt: Date | null } | null,
  problem: AccountProblem | null,
): { status: 'QUEUED' | 'HELD'; heldReason: HeldReason | null } | null {
  if (o.status === 'QUEUED') return problem ? { status: 'HELD', heldReason: 'ACCOUNT' } : null;
  if (o.status !== 'HELD' || problem) return null;
  if (o.returnedAt) {
    const verifiedAt = account?.verifiedAt ? new Date(account.verifiedAt).getTime() : null;
    if (verifiedAt === null || verifiedAt <= new Date(o.returnedAt).getTime()) return null;
  }
  return { status: 'QUEUED', heldReason: null };
}

/** One open deal key, as `repo.openSecurexDealKeys()` lists it, with the fiat columns. */
/** A deal's confirmed arrivals, counted: not issued yet, and issued. */
export interface ArrivalReading { unissued: number; issued: number }

/**
 * Whether the buyer's deal address may close, given the pass's reading of the
 * deal's arrivals taken before it read the address's balance (`seen`) and the
 * arrivals as they are when it closes (`now`). Tokens only reach the buyer's
 * address through an arrival's issue, recorded (issued_at) after it happened
 * on chain: an arrival not issued yet may still land, and one issued since the
 * reading may have landed after the balance was read. Either keeps it open.
 * Counted, not timed: the database, the service and the chain need not agree
 * on the clock. closeBuyerDealKey decides this in the same statement as the close.
 */
export function buyerKeyMayClose(seen: ArrivalReading, now: ArrivalReading): boolean {
  return seen.unissued === 0 && now.unissued === 0 && now.issued === seen.issued;
}

export interface FiatDealKey extends PublicDealKey {
  currency: string | null; bank_id: string | null; seller_bank_account_id: string | null; buyer_bank_account_id: string | null;
}

/**
 * A wire order, as `repo.recordWireOrder` inserts it into fiat_wire_orders.
 * Amounts in the token's base units. A dust order is inserted SENT, attempt 1,
 * by SYSTEM_SENT; any other QUEUED or HELD, attempt 0, sent by nobody yet.
 */
export interface WireOrderRow {
  dealId: string; bankId: string; currency: string;
  /** SUPPLIER: a back-to-back supplier's share of a sale's tranche, on the purchase deal (b2b/writers.ts). */
  party: 'SELLER' | 'BUYER' | 'SUPPLIER';
  userId: string; bankAccountId: string;
  purpose: WirePurpose; reason: RefundReason | null; milestoneSeq: number | null;
  gross: string; fee: string; net: string; status: 'QUEUED' | 'HELD' | 'SENT'; heldReason: HeldReason | null;
  attempt: number; sentBy: string | null; collectRef: string; collectTx: string;
}

export interface FiatPayoutDeps {
  repo: {
    openSecurexDealKeys(): Promise<FiatDealKey[]>;
    /** The collect references this deal's wire orders already carry. */
    wireCollectRefs(dealId: string): Promise<string[]>;
    /** Insert, unless an order with the same collect reference exists; the new order's id, or null. */
    recordWireOrder(row: WireOrderRow): Promise<string | null>;
    /** The deal whose wire order holds this collect reference, if any. */
    wireCollectRefOwner(ref: string): Promise<string | null>;
    getBankAccount(id: string): Promise<{ id: string; userId: string; currency: string; verifiedAt: Date | null } | null>;
    /** The deal's confirmed arrivals, counted, read before the buyer's balance is. */
    arrivalReading(dealId: string): Promise<ArrivalReading>;
    closeDealKey(id: string): Promise<void>;
    /**
     * Closes the buyer's deal address only if, as it closes, buyerKeyMayClose
     * holds against `issuedSeen` (the reading's issued count): one statement,
     * so an arrival recorded or issued meanwhile keeps it open. True if closed.
     */
    closeBuyerDealKey(id: string, dealId: string, issuedSeen: number): Promise<boolean>;
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
  };
  /** The currency's token-bound SecureX reads and hot wallet; null when it has no token or no hot wallet (nothing is done). */
  forCurrency(currency: string): Promise<{
    decimals: number;
    sx: { tokenBalance(address: string): Promise<bigint>; readDeal(id: string): Promise<{ state: string }> };
    hotWallet: {
      address: string;
      canCollect(owner: string): Promise<boolean>;
      collect(from: string, amount: bigint): Promise<string>;
      /** Every transfer from `from` into the hot wallet in this token, keyed `tx:logIndex`, with the block it was mined in. */
      collectedFrom(from: string): Promise<Array<{ ref: string; tx: string; amount: bigint; block: number }>>;
    };
    /** A back-to-back sale's chain reads in this token (b2b/sale-split.ts). */
    saleChain?: SaleSplitChain;
  } | null>;
  /**
   * A back-to-back sale's split (b2b/sale-split.ts). Without it, or without the currency's `saleChain`, a sale's
   * seller address is left as it is: never ordered whole.
   */
  b2b?: SaleSplitRepo;
  /** The deal address a key controls. */
  addressOf(jwk: unknown): string | null;
  log: (msg: string, detail?: unknown) => void;
}

const CLOSED_ON_CHAIN = new Set(['Settled', 'Refunded', 'Shredded']);
/** Said once per process, not every pass. */
const said = new Set<string>();
function once(key: string, say: () => void) {
  if (said.has(key)) return;
  said.add(key);
  say();
}

/**
 * One pass over the open public fiat deals: record every collection not
 * recorded yet as a wire order, collect what planFiatMoves says is owed (only
 * when the stamped account can be paid now), and close a deal address once its
 * deal is over, it is empty, and nothing more is due to arrive on it.
 */
export async function fiatPayoutsTick(deps: FiatPayoutDeps): Promise<{ queued: number }> {
  const { repo, log } = deps;
  let queued = 0;

  const byDeal = new Map<string, FiatDealKey[]>();
  for (const k of await repo.openSecurexDealKeys()) {
    if (k.privacy !== 'PUBLIC' || k.rail !== 'FIAT') continue;
    byDeal.set(k.deal_id, [...(byDeal.get(k.deal_id) ?? []), k]);
  }

  for (const [dealId, keys] of byDeal) {
    try {
      const head = keys[0];
      const currency = head.currency;
      if (!currency) {
        once(`nocurrency:${dealId}`, () => log('fiat payout: the deal has no currency; nothing is moved', { dealId }));
        continue;
      }
      const cur = await deps.forCurrency(currency);
      if (!cur) {
        once(`notoken:${dealId}`, () => log('fiat payout: no mirror token or no hot wallet for the deal currency; nothing is moved', { dealId, currency }));
        continue;
      }
      const { sx, hotWallet: hw, decimals } = cur;
      const partyOf = (k: FiatDealKey): 'SELLER' | 'BUYER' | null =>
        k.buyer_id && k.subject_id === k.buyer_id ? 'BUYER' : k.seller_id && k.subject_id === k.seller_id ? 'SELLER' : null;
      const stampedOf = (party: 'SELLER' | 'BUYER') =>
        party === 'SELLER' ? head.seller_bank_account_id ?? null : head.buyer_bank_account_id ?? null;
      const parties = keys.flatMap((k) => {
        const party = partyOf(k);
        if (!party) {
          once(`stranger:${k.id}`, () => log('fiat payout: a key on the deal belongs to neither party of the deal; ignored', { dealId, keyId: k.id }));
          return [];
        }
        const address = deps.addressOf(k.public_key_jwk);
        return address ? [{ key: k, party, address }] : [];
      });
      const alarm = (ref: string, party: string, detail: Record<string, unknown>) => once(`conflict:${dealId}:${ref}`, () => {
        log('fiat payout: ALARM, a collection from this deal address is already another deal\'s wire order; not recorded, address kept open', { dealId, ref, ...detail });
        void repo.recordAudit(dealId, 'system', 'FIAT_COLLECT_CONFLICT', { ref, party, ...detail }).catch(() => {});
      });
      /** The stamped account and why it cannot be paid now (null: it can). */
      const stampedProblem = async (accountId: string, owner: string) =>
        accountProblem(await repo.getBankAccount(accountId), owner, currency);

      const onChain = head.escrow_contract_id ? (await sx.readDeal(head.escrow_contract_id)).state : null;
      const cancelled = head.state === 'CANCELLED';

      // Every transfer from a deal address into the hot wallet is a wire owed
      // to that party: recorded here, once, whatever pass collected it.
      // Answers how many it could not record (the address is then kept open).
      const recordCollected = async (p: (typeof parties)[number]): Promise<number> => {
        let unrecorded = 0;
        const known = new Set(await repo.wireCollectRefs(dealId));
        const fresh = (await hw.collectedFrom(p.address)).filter((t) => !known.has(t.ref) && t.amount > 0n);
        for (const t of fresh) {
          const bankAccountId = stampedOf(p.party);
          if (!bankAccountId || !head.bank_id) {
            once(`unrecorded:${t.ref}`, () => log('fiat payout: collected money has no stamped account or bank to go to', { dealId, party: p.party, ref: t.ref }));
            unrecorded++;
            continue;
          }
          const a = wireOrderAmounts(t.amount, decimals);
          const dust = a.net === 0n;
          // Collected while the account could be paid; it may not be any
          // more. Dust is never wired, so its account does not matter.
          const problem = dust ? null : await stampedProblem(bankAccountId, p.key.subject_id);
          const inserted = await repo.recordWireOrder({
            dealId, bankId: head.bank_id, currency, party: p.party, userId: p.key.subject_id, bankAccountId,
            purpose: p.party === 'SELLER' ? 'PAYOUT' : 'REFUND',
            reason: p.party === 'BUYER' ? refundReason(onChain, head.state) : null,
            milestoneSeq: p.party === 'SELLER' ? head.released_seq ?? null : null,
            gross: a.gross.toString(), fee: a.fee.toString(), net: a.net.toString(),
            status: dust ? 'SENT' : problem ? 'HELD' : 'QUEUED', heldReason: problem ? 'ACCOUNT' : null,
            attempt: dust ? 1 : 0, sentBy: dust ? SYSTEM_SENT : null,
            collectRef: t.ref, collectTx: t.tx,
          });
          if (!inserted) {
            const owner = await repo.wireCollectRefOwner(t.ref);
            if (owner !== dealId) {
              alarm(t.ref, p.party, { otherDealId: owner, amount: t.amount.toString() });
              unrecorded++;
            }
            continue;
          }
          known.add(t.ref);
          if (dust) {
            // Burned by the pass (fiat/runtime.ts settleWireOrder), as any sent order.
            await repo.recordAudit(dealId, 'system', 'FIAT_WIRE_DUST_KEPT', { orderId: inserted, gross: a.gross.toString() });
            continue;
          }
          queued++;
          await repo.recordAudit(dealId, 'system', p.party === 'SELLER' ? 'FIAT_PAYOUT_QUEUED' : 'FIAT_REFUND_QUEUED', {
            bankAccountId, gross: a.gross.toString(), net: a.net.toString(), status: problem ? 'HELD' : 'QUEUED', collectTx: t.tx,
          });
        }
        return unrecorded;
      };

      // A back-to-back sale (b2b/): the trader's seller address is collected and split by b2b/sale-split.ts, each
      // collection becoming the supplier's wire order(s) and the trader's in one transaction, never ordered whole
      // above. Nothing of it goes into the sale's own history: its end buyer reads that. An account that cannot be
      // paid now holds its order (fiatTick queues it again once it can) rather than the supplier's money.
      const splitSale = async (p: (typeof parties)[number]): Promise<LinkedSaleOutcome | null> => {
        const b2b = deps.b2b;
        if (!b2b || !cur.saleChain) {
          once(`b2b:${dealId}`, () => log("fiat payout: a back-to-back sale's seller address is not paid out: the pass has no split", { dealId }));
          return null;
        }
        const stamped = head.seller_bank_account_id ?? null;
        const bankId = head.bank_id ?? null;
        return splitLinkedSale({
          ...b2b, ...cur.saleChain, decimals, hotWalletAddress: hw.address,
          collectedFrom: (a) => hw.collectedFrom(a), canCollect: (a) => hw.canCollect(a), collect: (a, amount) => hw.collect(a, amount),
          balance: (a) => sx.tokenBalance(a),
          // A fiat sale's supplier is paid by wire (b2b/lifecycle.ts checkPurchaseAccept): no wallet payout to redeem.
          redemption: async () => null,
          log,
        }, { dealId, escrowDealId: head.escrow_contract_id, state: head.state }, p.address, {
          recordedAmong: async (refs) => {
            const known = new Set(await repo.wireCollectRefs(dealId));
            return new Set(refs.filter((r) => known.has(r)));
          },
          writers: async (t, plan) => {
            if (plan.trader > 0n && (!stamped || !bankId)) throw new Error("the sale has no stamped account or bank for the trader's part");
            // Read whatever the amount: the order settles dust at once whatever its account (b2b/writers.ts).
            const problem = plan.trader > 0n && stamped ? await stampedProblem(stamped, p.key.subject_id) : null;
            return wireTraderWriter({
              traderId: p.key.subject_id, saleDealId: dealId, t, bankId: bankId ?? '', currency, bankAccountId: stamped ?? '',
              decimals, problem, milestoneSeq: head.released_seq ?? null,
            }, b2b.sink);
          },
          supplierWireProblem: async (c) => (c.supplierBankAccountId
            ? accountProblem(await repo.getBankAccount(c.supplierBankAccountId), c.supplierId, currency) : 'MISSING'),
          splitDone: (t, out) => repo.recordAudit(null, 'system', 'B2B_SPLIT', {
            saleDealId: dealId, collectTx: t.tx, gross: t.amount.toString(), supplierRows: out.paid.length, trader: out.trader.toString(),
          }),
          mayCollect: async () => {
            if (stamped && bankId) return true;
            once(`missing:${dealId}:SELLER`, () => log('fiat payout: the deal has no stamped bank account for this party', { dealId, party: 'SELLER' }));
            return false;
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
      // Read before the balances: what the buyer's address may still be
      // issued is judged against this when it closes (buyerKeyMayClose).
      const reading = buyer ? await repo.arrivalReading(dealId) : null;
      const balances = new Map<string, bigint>();
      for (const p of parties) if (p !== splitSeller) balances.set(p.address, await sx.tokenBalance(p.address));

      const moves = planFiatMoves({
        deal: {
          id: dealId, privacy: head.privacy, rail: head.rail ?? '', currency, state: head.state,
          sellerBankAccountId: head.seller_bank_account_id ?? null, buyerBankAccountId: head.buyer_bank_account_id ?? null,
        },
        sellerBalance: seller && seller !== splitSeller ? balances.get(seller.address)! : 0n,
        buyerBalance: buyer ? balances.get(buyer.address)! : 0n,
        buyerStillFunding,
        latestReleasedSeq: head.released_seq ?? null,
      }, (id, party) => once(`missing:${id}:${party}`, () => log('fiat payout: the deal has no stamped bank account for this party', { dealId: id, party })));

      for (const m of moves) {
        const p = m.party === 'SELLER' ? seller! : buyer!;
        // Dust is kept as fee, never wired: it waits for no account.
        const problem = isDust(m.gross, decimals) ? null : await stampedProblem(m.bankAccountId, p.key.subject_id);
        if (problem) {
          // Left on the deal address, where it is still the party's: tried
          // again every pass, and the deal is marked once.
          once(`waiting:${dealId}:${m.party}:${problem}`, () => {
            log('fiat payout: the stamped bank account cannot be paid now; left on the deal address', { dealId, party: m.party, problem });
            void repo.recordAudit(dealId, 'system', 'FIAT_PAYOUT_WAITING_FOR_ACCOUNT', { party: m.party, problem }).catch(() => {});
          });
          continue;
        }
        if (!(await hw.canCollect(p.address))) {
          once(`permit:${currency}:${p.address}`, () => log('fiat payout: the party has not given the permit to collect from their deal address', { dealId, party: m.party }));
          continue;
        }
        await hw.collect(p.address, m.gross);
        unrecorded.set(p.address, await recordCollected(p));
        balances.set(p.address, await sx.tokenBalance(p.address));
      }

      const over = cancelled || (onChain !== null && CLOSED_ON_CHAIN.has(onChain));
      if (over) {
        // A confirmed arrival not issued yet is still coming to the buyer's
        // address (fiat/runtime.ts issues it whatever the deal's state), and
        // one issued since the reading may have landed after the balance was
        // read: the address stays open so a later pass refunds it.
        for (const p of parties) {
          // The sale's seller address: once empty and every transfer from it split; never while its chain read fails.
          if (p === splitSeller) {
            if (split && split.balance === 0n && !split.waiting) await repo.closeDealKey(p.key.id);
            continue;
          }
          if (balances.get(p.address) !== 0n || unrecorded.get(p.address)) continue;
          if (p.party === 'SELLER') { await repo.closeDealKey(p.key.id); continue; }
          if (!reading || reading.unissued > 0) continue;
          if (!(await repo.closeBuyerDealKey(p.key.id, dealId, reading.issued))) {
            once(`arrived:${dealId}:${reading.issued}`, () => log('fiat payout: an arrival came to the buyer address since it was read; kept open for the next pass', { dealId }));
          }
        }
      }
    } catch (e) {
      log('fiat payout pass failed for a deal', { dealId, error: String(e) });
    }
  }
  if (queued) log('fiat payouts pass', { queued });
  return { queued };
}
