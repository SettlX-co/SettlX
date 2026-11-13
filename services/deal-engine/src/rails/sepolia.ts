/**
 * Ethereum Sepolia's rail by the names it had before the chain registry, for
 * the scripts and tests that name it (e2e-*.ts, migrate-custody-v2.ts). The
 * rail itself is the generic EVM rail (rails/evm.ts); new code uses that.
 */
import { evmRail, type EvmRail } from './evm';

export {
  depositEvent, depositWallet, devnetDeposit, devnetMintTo, evmOriginId, evmRedemptionRef, forwardReceived,
  payEvmWithdrawal, payoutFloat, sweepEscrow, transfersInto,
} from './evm';

export const SEPOLIA_CHAIN_ID = 11155111n;
export type SepoliaRail = EvmRail;

export function sepoliaRail(): EvmRail | null {
  return evmRail('ethereum-sepolia');
}
