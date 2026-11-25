import { ethers } from 'ethers';
import { creditWithin, hasEntryInTx, type Entry, type EntryKind, type LedgerTx } from '../accounts/ledger';
import { wireOrderAmounts } from '../fiat/amounts';
import { SYSTEM_SENT, type AccountProblem, type WireOrderRow } from '../fiat/payouts';
import { withdrawNet } from '../rails/fees';
import { supplierCollectRef, type CollectedTransfer, type DueRow as SplitDueRow, type SplitContext, type SplitWriters } from './split';
import type { DueRow, SupplierPayContext } from './supplier-pay';
import {
  insertWireOrderInTx, insertWithdrawalInTx, wireOrderRecordedInTx, withdrawalRecordedInTx, type WithdrawalInsert,
} from './tx-writes';

/**
 * What a back-to-back pair pays, by channel. The supplier is paid by the channel fixed at acceptance, out of the
 * carve-out the escrow paid into the hot wallet with each release (spec 2026-11-26 §5.3; b2b/supplier-pay.ts); the
 * trader is paid by the ordinary passes, as the sale's mode pays any seller. The split's writers (the trader's, and
 * the supplier's from a collected transfer) stay until the split is removed. Everything goes through a TxSink, the
 * database in the passes and a recorder in the tests.
 */
export interface Redemption { redemptionRef: string; payoutNonce: string | null }
export type RedemptionOf = (network: string, destination: string, gross: bigint, collectRef: string) => Promise<Redemption | null>;

export interface TxSink {
  credit(tx: LedgerTx, e: Entry): Promise<boolean>;
  hasEntry(tx: LedgerTx, kind: EntryKind, ref: string): Promise<boolean>;
  insertWithdrawal(tx: LedgerTx, row: WithdrawalInsert): Promise<string | null>;
  withdrawalRecorded(tx: LedgerTx, collectRef: string): Promise<boolean>;
  insertWireOrder(tx: LedgerTx, row: WireOrderRow): Promise<string | null>;
  wireOrderRecorded(tx: LedgerTx, collectRef: string): Promise<boolean>;
}
export const DB_SINK: TxSink = {
  credit: creditWithin, hasEntry: hasEntryInTx,
  insertWithdrawal: insertWithdrawalInTx, withdrawalRecorded: withdrawalRecordedInTx,
  insertWireOrder: insertWireOrderInTx, wireOrderRecorded: wireOrderRecordedInTx,
};

/** A payout burns from the hot wallet, which has approved the Issuer: no permit expires (as rails/public-payouts.ts). */
const NO_PERMIT_SECS = 365 * 86_400;

/**
 * Why a supplier's DUE row could not be paid on a pass (b2b/supplier-pay.ts): the reason its platform alarm names
 * once the row has failed for UNPAID_PASSES passes in a row. ERROR is any other failure (the database, a bug).
 */
export type UnpaidReason = 'NOT_RELEASED' | 'MISSING_WALLET' | 'MISSING_REDEMPTION' | 'MISSING_BANK' | 'CHAIN_READ' | 'MISMATCH' | 'ERROR';

/** A supplier payment refused for a reason an operator can act on; the transaction rolls back and the row stays DUE. */
export class SupplierUnpayableError extends Error {
  constructor(readonly reason: UnpaidReason, message: string) { super(message); }
}

export interface SupplierEnv {
  decimals: number;
  hotWallet: string;
  nowMs: number;
  /** WALLET: the payout's redemption, computed before the transaction (it may read the rail). */
  redemption: Redemption | null;
  /** WIRE: why the supplier's stamped account cannot be paid now, or null (fiat/payouts.ts accountProblem). */
  wireProblem: AccountProblem | null;
  /** The carve-out's reference (b2b/carve-out.ts carveOutRef): the withdrawal's or wire order's unique collect_ref. */
  collectRef: string;
}

/** WALLET: the redemption of a DUE row's payout, deterministic in its collect reference, read before the transaction. */
export async function supplierRedemption(ctx: SupplierPayContext, row: DueRow, collectRef: string, redemption: RedemptionOf): Promise<Redemption | null> {
  if (ctx.channel !== 'WALLET' || !ctx.supplierChain || !ctx.supplierWallet) return null;
  return redemption(ctx.supplierChain, ctx.supplierWallet, row.amount, collectRef);
}

/** What the split's supplier writer is given (b2b/sale-split.ts, paying a DUE row from a collected transfer): removed with the split. */
export interface SplitSupplierEnv {
  decimals: number;
  hotWallet: string;
  nowMs: number;
  /** WALLET: each DUE row's redemption, computed before the transaction (it may read the rail). */
  redemptions: Map<string, Redemption>;
  /** WIRE: why the supplier's stamped account cannot be paid now, or null (fiat/payouts.ts accountProblem). */
  wireProblem: AccountProblem | null;
}

/** WALLET: the redemption of each DUE row, deterministic in its collect reference, read before the split's transaction. */
export async function splitSupplierRedemptions(ctx: SplitContext, t: CollectedTransfer, redemption: RedemptionOf): Promise<Map<string, Redemption>> {
  const out = new Map<string, Redemption>();
  if (ctx.channel !== 'WALLET' || !ctx.supplierChain || !ctx.supplierWallet) return out;
  for (const row of ctx.due) {
    const r = await redemption(ctx.supplierChain, ctx.supplierWallet, row.amount, supplierCollectRef(t, row));
    if (r) out.set(row.id, r);
  }
  return out;
}

const publicRow = (i: {
  dealId: string; userId: string; party: string; hotWallet: string; network: string; destination: string; gross: bigint;
  red: Redemption; nowMs: number; purpose: string; milestoneSeq: number | null; collectRef: string;
}): WithdrawalInsert => ({
  dealId: i.dealId, userId: i.userId, party: i.party, holder: i.hotWallet, network: i.network, destination: i.destination,
  gross: i.gross.toString(), fee: (i.gross - withdrawNet(i.gross)).toString(), net: withdrawNet(i.gross).toString(),
  redemptionRef: i.red.redemptionRef, payoutNonce: i.red.payoutNonce,
  permitDeadline: String(Math.floor(i.nowMs / 1000) + NO_PERMIT_SECS), permitSignature: '0x', intentSignature: '',
  purpose: i.purpose, milestoneSeq: i.milestoneSeq, reason: null, collectRef: i.collectRef,
});

const wireRow = (i: {
  dealId: string; bankId: string; currency: string; party: 'SELLER' | 'SUPPLIER'; userId: string; bankAccountId: string;
  gross: bigint; decimals: number; problem: AccountProblem | null; milestoneSeq: number | null; collectRef: string; collectTx: string;
}): WireOrderRow => {
  const a = wireOrderAmounts(i.gross, i.decimals);
  // Dust (under a cent once 0.2% is taken) is settled at once, as fiat/payouts.ts settles it.
  const dust = a.net === 0n;
  return {
    dealId: i.dealId, bankId: i.bankId, currency: i.currency, party: i.party, userId: i.userId, bankAccountId: i.bankAccountId,
    purpose: 'PAYOUT', reason: null, milestoneSeq: i.milestoneSeq,
    gross: a.gross.toString(), fee: a.fee.toString(), net: a.net.toString(),
    status: dust ? 'SENT' : i.problem ? 'HELD' : 'QUEUED', heldReason: !dust && i.problem ? 'ACCOUNT' : null,
    attempt: dust ? 1 : 0, sentBy: dust ? SYSTEM_SENT : null, collectRef: i.collectRef, collectTx: i.collectTx,
  };
};

/**
 * The supplier's money for one DUE row, by their channel, out of the carve-out the escrow paid into the hot wallet
 * (spec 2026-11-26 §5.3); answers the ref the payout row keeps.
 */
export function supplierWriter(ctx: SupplierPayContext, env: SupplierEnv, sink: TxSink = DB_SINK): (tx: LedgerTx, row: DueRow) => Promise<string> {
  return async (tx, row) => {
    if (!row.releaseTx) throw new Error(`supplier payout ${row.id}: its sale milestone has no release transaction recorded`);
    if (ctx.channel === 'ACCOUNT') {
      const ref = `b2b:${row.id}`;
      await sink.credit(tx, {
        userId: ctx.supplierId, kind: 'B2B_SUPPLIER', amount: ethers.formatUnits(row.amount, env.decimals), ref, dealId: ctx.purchaseDealId, tx: row.releaseTx,
      });
      return ref;
    }
    if (ctx.channel === 'WALLET') {
      if (!ctx.supplierWallet || !ctx.supplierChain) {
        throw new SupplierUnpayableError('MISSING_WALLET', `supplier payout ${row.id}: the purchase has no stamped wallet or chain`);
      }
      if (!env.redemption) throw new SupplierUnpayableError('MISSING_REDEMPTION', `no redemption for supplier payout ${row.id} yet: retried next pass`);
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: ctx.purchaseDealId, userId: ctx.supplierId, party: 'SUPPLIER', hotWallet: env.hotWallet, network: ctx.supplierChain,
        destination: ctx.supplierWallet, gross: row.amount, red: env.redemption, nowMs: env.nowMs, purpose: 'B2B_SUPPLIER',
        milestoneSeq: row.seq, collectRef: env.collectRef,
      }));
      if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
      return id;
    }
    if (!ctx.supplierBankAccountId || !ctx.bankId || !ctx.currency) {
      throw new SupplierUnpayableError('MISSING_BANK', `supplier payout ${row.id}: the purchase has no stamped account, bank or currency`);
    }
    const id = await sink.insertWireOrder(tx, wireRow({
      dealId: ctx.purchaseDealId, bankId: ctx.bankId, currency: ctx.currency, party: 'SUPPLIER', userId: ctx.supplierId,
      bankAccountId: ctx.supplierBankAccountId, gross: row.amount, decimals: env.decimals, problem: env.wireProblem,
      milestoneSeq: row.seq, collectRef: env.collectRef, collectTx: row.releaseTx,
    }));
    if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
    return id;
  };
}

/** The split's supplier writer (b2b/sale-split.ts): a DUE row paid from a collected transfer. Removed with the split. */
export function splitSupplierWriter(ctx: SplitContext, t: CollectedTransfer, env: SplitSupplierEnv, sink: TxSink = DB_SINK): SplitWriters['supplier'] {
  return async (tx, row: SplitDueRow) => {
    if (ctx.channel === 'ACCOUNT') {
      const ref = `b2b:${row.id}`;
      await sink.credit(tx, {
        userId: ctx.supplierId, kind: 'B2B_SUPPLIER', amount: ethers.formatUnits(row.amount, env.decimals), ref, dealId: ctx.purchaseDealId, tx: t.tx,
      });
      return ref;
    }
    const collectRef = supplierCollectRef(t, row);
    if (ctx.channel === 'WALLET') {
      const red = env.redemptions.get(row.id);
      if (!red || !ctx.supplierWallet || !ctx.supplierChain) throw new Error(`no redemption for supplier payout ${row.id} yet: retried next pass`);
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: ctx.purchaseDealId, userId: ctx.supplierId, party: 'SUPPLIER', hotWallet: env.hotWallet, network: ctx.supplierChain,
        destination: ctx.supplierWallet, gross: row.amount, red, nowMs: env.nowMs, purpose: 'B2B_SUPPLIER', milestoneSeq: row.seq, collectRef,
      }));
      if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
      return id;
    }
    if (!ctx.supplierBankAccountId || !ctx.bankId || !ctx.currency) throw new Error(`supplier payout ${row.id}: the purchase has no stamped account, bank or currency`);
    const id = await sink.insertWireOrder(tx, wireRow({
      dealId: ctx.purchaseDealId, bankId: ctx.bankId, currency: ctx.currency, party: 'SUPPLIER', userId: ctx.supplierId,
      bankAccountId: ctx.supplierBankAccountId, gross: row.amount, decimals: env.decimals, problem: env.wireProblem,
      milestoneSeq: row.seq, collectRef, collectTx: t.tx,
    }));
    if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
    return id;
  };
}

/** Secure sale: the trader's part credited as DEAL_RETURN under the collecting transfer, as the sweep credits any. */
export function accountTraderWriter(i: { traderId: string; saleDealId: string; t: CollectedTransfer; decimals: number }, sink: TxSink = DB_SINK)
  : Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.hasEntry(tx, 'DEAL_RETURN', i.t.ref),
    trader: async (tx, amount) => {
      const credited = await sink.credit(tx, {
        userId: i.traderId, kind: 'DEAL_RETURN', amount: ethers.formatUnits(amount, i.decimals), ref: i.t.ref, dealId: i.saleDealId, tx: i.t.tx,
      });
      // Another path credited this transfer meanwhile: rolling back keeps it from being paid twice.
      if (!credited) throw new Error(`the trader's credit for ${i.t.ref} is already recorded`);
    },
  };
}

/**
 * Public crypto sale: the trader's part as a PUBLIC_PAYOUT to their stamped wallet. Its redemption depends on the
 * amount (EVM), computed before the transaction from the same plan: a different amount inside it means the DUE
 * rows changed meanwhile, and the split runs again next pass.
 */
export function publicTraderWriter(i: {
  traderId: string; saleDealId: string; t: CollectedTransfer; hotWallet: string; chain: string; wallet: string; nowMs: number;
  milestoneSeq: number | null; redemption: { amount: bigint; value: Redemption } | null;
}, sink: TxSink = DB_SINK): Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.withdrawalRecorded(tx, i.t.ref),
    trader: async (tx, amount) => {
      if (!i.redemption || i.redemption.amount !== amount) throw new Error("the trader's part changed since its redemption was computed: retried next pass");
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: i.saleDealId, userId: i.traderId, party: 'SELLER', hotWallet: i.hotWallet, network: i.chain, destination: i.wallet,
        gross: amount, red: i.redemption.value, nowMs: i.nowMs, purpose: 'PUBLIC_PAYOUT', milestoneSeq: i.milestoneSeq, collectRef: i.t.ref,
      }));
      if (!id) throw new Error(`the trader's payout for ${i.t.ref} is already recorded`);
    },
  };
}

/** Public fiat sale: the trader's part as a PAYOUT wire order to their stamped account. */
export function wireTraderWriter(i: {
  traderId: string; saleDealId: string; t: CollectedTransfer; bankId: string; currency: string; bankAccountId: string;
  decimals: number; problem: AccountProblem | null; milestoneSeq: number | null;
}, sink: TxSink = DB_SINK): Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.wireOrderRecorded(tx, i.t.ref),
    trader: async (tx, amount) => {
      const id = await sink.insertWireOrder(tx, wireRow({
        dealId: i.saleDealId, bankId: i.bankId, currency: i.currency, party: 'SELLER', userId: i.traderId, bankAccountId: i.bankAccountId,
        gross: amount, decimals: i.decimals, problem: i.problem, milestoneSeq: i.milestoneSeq, collectRef: i.t.ref, collectTx: i.t.tx,
      }));
      if (!id) throw new Error(`the trader's wire order for ${i.t.ref} is already recorded`);
    },
  };
}
