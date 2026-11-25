import { hotWallet } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import { accountProblem } from '../fiat/payouts';
import { securex } from '../securex.service';
import { NONCE } from '../securex/nonces';
import type { SupplierPayDeps } from './supplier-pay';
import type { RedemptionOf } from './writers';

/**
 * The supplier payments wired to the live escrow, hot wallet and database. Null without a hot wallet or SecureX.
 *
 * The escrow reads are by deal id, whatever the deal's token, so the USDC mirror's client reads a fiat sale's too.
 */
export function liveSupplierPayDeps(repo: DealRepository, log: (m: string, x?: unknown) => void, decimals: number, redemption: RedemptionOf): SupplierPayDeps | null {
  const hw = hotWallet();
  const sx = securex()?.sx;
  if (!hw || !sx) return null;
  return {
    context: (id) => repo.supplierPayContext(id),
    // Chain state, not logs (spec D10): the release nonce spent, its carve-out and the rider's payee.
    carveOut: async (escrowDealId, seq) => {
      const nonce = NONCE.release(seq);
      const [rider, used, carve] = await Promise.all([sx.riderOf(escrowDealId), sx.nonceUsed(escrowDealId, 'Release', nonce), sx.carveOut(escrowDealId, nonce)]);
      return { payee: rider.payee, releaseNonceUsed: used, carveOut: carve };
    },
    collectionAddress: hw.address,
    decimals,
    redemption,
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
    paidAudit: (c, row, ref) => repo.recordAudit(null, 'system', 'B2B_CARVE_OUT_PAID', {
      saleDealId: c.saleDealId, purchaseDealId: c.purchaseDealId, seq: row.seq, channel: c.channel, ref,
    }),
    log,
  };
}
