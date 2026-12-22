import { ethers } from 'ethers';
import { bitcoinNetwork } from '@settlx/shared';
import { creditWithin, type Entry, type LedgerTx } from '../accounts/ledger';
import { wireOrderAmounts } from '../fiat/amounts';
import { SYSTEM_SENT, type AccountProblem, type WireOrderRow } from '../fiat/payouts';
import { withdrawNet } from '../rails/fees';
import { withdrawalAmounts, type Redemption as RailRedemption } from '../rails/rail';
import type { DueRow, SupplierPayContext } from './supplier-pay';
import { insertWireOrderInTx, insertWithdrawalInTx, type WithdrawalInsert } from './tx-writes';

/**
 * What a back-to-back supplier is paid, by the channel fixed at acceptance, out of the carve-out the escrow paid into
 * the hot wallet with each release (spec 2026-11-26 §5.3; b2b/supplier-pay.ts). The trader is paid by the ordinary
 * passes, as the sale's mode pays any seller. Everything goes through a TxSink, the database in the passes and a
 * recorder in the tests.
 */
/** A payout's redemption (rails/rail.ts Redemption): with the fee and net a rail fixes at the request (Bitcoin), when it does. */
export type Redemption = RailRedemption;
export type RedemptionOf = (network: string, destination: string, gross: bigint, collectRef: string) => Promise<Redemption | null>;

export interface TxSink {
  credit(tx: LedgerTx, e: Entry): Promise<boolean>;
  insertWithdrawal(tx: LedgerTx, row: WithdrawalInsert): Promise<string | null>;
  insertWireOrder(tx: LedgerTx, row: WireOrderRow): Promise<string | null>;
}
export const DB_SINK: TxSink = { credit: creditWithin, insertWithdrawal: insertWithdrawalInTx, insertWireOrder: insertWireOrderInTx };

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

/**
 * WALLET: the redemption of a DUE row's payout, deterministic in its collect reference, read before the transaction.
 * None on a Bitcoin network: a supplier's share is in USD, and a payout there burns mBTC, so the row stays DUE.
 */
export async function supplierRedemption(ctx: SupplierPayContext, row: DueRow, collectRef: string, redemption: RedemptionOf): Promise<Redemption | null> {
  if (ctx.channel !== 'WALLET' || !ctx.supplierChain || !ctx.supplierWallet) return null;
  if (bitcoinNetwork(ctx.supplierChain)) return null;
  return redemption(ctx.supplierChain, ctx.supplierWallet, row.amount, collectRef);
}

const publicRow = (i: {
  dealId: string; userId: string; party: string; hotWallet: string; network: string; destination: string; gross: bigint;
  red: Redemption; nowMs: number; purpose: string; milestoneSeq: number | null; collectRef: string;
}): WithdrawalInsert => ({
  dealId: i.dealId, userId: i.userId, party: i.party, holder: i.hotWallet, network: i.network, destination: i.destination,
  gross: i.gross.toString(), ...withdrawalAmounts(i.gross, i.red, withdrawNet),
  redemptionRef: i.red.redemptionRef, payoutNonce: i.red.payoutNonce,
  permitDeadline: String(Math.floor(i.nowMs / 1000) + NO_PERMIT_SECS), permitSignature: '0x', intentSignature: '',
  purpose: i.purpose, milestoneSeq: i.milestoneSeq, reason: null, collectRef: i.collectRef,
});

const wireRow = (i: {
  dealId: string; bankId: string; currency: string; party: 'SUPPLIER'; userId: string; bankAccountId: string;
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
 *
 * Nothing the supplier can read names the sale's release transaction: it is the hash the end buyer sees on their sale's
 * milestone, and would tie the two deals together (final review M1). The carve-out reference (`env.collectRef`) names
 * the release instead, on a wire order's collect_tx; the account credit carries no transaction.
 */
export function supplierWriter(ctx: SupplierPayContext, env: SupplierEnv, sink: TxSink = DB_SINK): (tx: LedgerTx, row: DueRow) => Promise<string> {
  return async (tx, row) => {
    if (!row.releaseTx) throw new Error(`supplier payout ${row.id}: its sale milestone has no release transaction recorded`);
    if (ctx.channel === 'ACCOUNT') {
      const ref = `b2b:${row.id}`;
      await sink.credit(tx, {
        userId: ctx.supplierId, kind: 'B2B_SUPPLIER', amount: ethers.formatUnits(row.amount, env.decimals), ref, dealId: ctx.purchaseDealId, tx: null,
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
      milestoneSeq: row.seq, collectRef: env.collectRef, collectTx: env.collectRef,
    }));
    if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
    return id;
  };
}
