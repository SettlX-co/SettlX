import { hotWallet } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import { accountProblem } from '../fiat/payouts';
import { securex } from '../securex.service';
import { NONCE } from '../securex/nonces';
import { withTimeout, type SupplierPayDeps } from './supplier-pay';
import { RELEASE_READ_TIMEOUT_MS, type UnrecordedDeps } from './unrecorded';
import type { RedemptionOf } from './writers';

/**
 * The supplier payments wired to the live escrow, hot wallet and database. Null without a hot wallet or SecureX.
 *
 * The escrow reads are by deal id, whatever the deal's token, so the USDC mirror's client reads a fiat sale's too.
 * Every chain read (the escrow's, a payout's redemption) is bounded by `readTimeoutMs`: the release routes wait on
 * this payment, and a hung RPC must not hold them (the rails pass pays the row later).
 */
export function liveSupplierPayDeps(
  repo: DealRepository, log: (m: string, x?: unknown) => void, decimals: number, redemption: RedemptionOf, readTimeoutMs = 10_000,
): SupplierPayDeps | null {
  const hw = hotWallet();
  const sx = securex()?.sx;
  if (!hw || !sx) return null;
  return {
    context: (id) => repo.supplierPayContext(id),
    // Chain state, not logs (spec D10): the release nonce spent, its carve-out and the rider's payee.
    carveOut: async (escrowDealId, seq) => {
      const nonce = NONCE.release(seq);
      const [rider, used, carve] = await Promise.all([
        withTimeout(sx.riderOf(escrowDealId), readTimeoutMs, 'riderOf'),
        withTimeout(sx.nonceUsed(escrowDealId, 'Release', nonce), readTimeoutMs, 'nonceUsed'),
        withTimeout(sx.carveOut(escrowDealId, nonce), readTimeoutMs, 'carveOut'),
      ]);
      return { payee: rider.payee, releaseNonceUsed: used, carveOut: carve };
    },
    collectionAddress: hw.address,
    decimals,
    redemption: (network, destination, gross, collectRef) => withTimeout(redemption(network, destination, gross, collectRef), readTimeoutMs, 'redemption'),
    wireProblem: async (c) => (c.supplierBankAccountId && c.currency
      ? accountProblem(await repo.getBankAccount(c.supplierBankAccountId), c.supplierId, c.currency) : 'MISSING'),
    pay: (saleId, row, collectRef, write) => repo.paySupplierRow(saleId, row, collectRef, write),
    salesWithDue: () => repo.salesWithDueSupplierRows(),
    // The platform log: both events name the sale, and its own history is its end buyer's to read. Neither carries an
    // amount. A mismatch already logged for the same sale and milestone (another process, a restart) is not written again.
    mismatchAlarm: async (saleDealId, seq) => {
      const payload = { saleDealId, reason: 'CARVE_OUT', seq: String(seq) };
      if (await repo.platformAuditHas('B2B_CARVEOUT_MISMATCH', payload)) return;
      await repo.recordAudit(null, 'system', 'B2B_CARVEOUT_MISMATCH', payload);
    },
    // Once per row across processes: a row failing for good fails on every pass of every process.
    unpaidAlarm: async (saleDealId, seq, reason) => {
      const key = { saleDealId, seq: String(seq) };
      if (await repo.platformAuditHas('B2B_SUPPLIER_UNPAID', key)) return;
      await repo.recordAudit(null, 'system', 'B2B_SUPPLIER_UNPAID', { ...key, reason });
    },
    paidAudit: (c, row, ref) => repo.recordAudit(null, 'system', 'B2B_CARVE_OUT_PAID', {
      saleDealId: c.saleDealId, purchaseDealId: c.purchaseDealId, seq: row.seq, channel: c.channel, ref,
    }),
    log,
  };
}

/** The release-unrecorded watch on the live escrow (b2b/unrecorded.ts). Null without SecureX. */
export function liveUnrecordedDeps(
  repo: DealRepository, log: (m: string, x?: unknown) => void, readTimeoutMs = RELEASE_READ_TIMEOUT_MS,
): UnrecordedDeps | null {
  const sx = securex()?.sx;
  if (!sx) return null;
  return {
    salesToWatch: () => repo.salesToWatchForReleases(),
    // Bounded as the supplier payments' reads are: a hung node must not hold the rails pass behind it.
    releaseNonceUsed: (escrowDealId, seq) =>
      withTimeout(sx.nonceUsed(escrowDealId, 'Release', NONCE.release(seq)), readTimeoutMs, 'nonceUsed'),
    // The platform log, never the sale's own history, and no amount; the seq a number, as the operator's answer
    // (B2B_RELEASE_RECORDED_BY_OPERATOR) writes it. The count is in memory, so a restart counts again: an alarm already
    // logged for this release is not written twice.
    alarm: async (saleDealId, seq) => {
      const payload = { saleDealId, seq };
      if (await repo.platformAuditHas('B2B_RELEASE_UNRECORDED', payload)) return;
      await repo.recordAudit(null, 'system', 'B2B_RELEASE_UNRECORDED', payload);
    },
    log,
  };
}
