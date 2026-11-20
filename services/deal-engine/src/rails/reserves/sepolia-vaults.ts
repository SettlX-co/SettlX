/**
 * Sepolia's reserve driver by its names from before the chain registry (the
 * tests and scripts that name it). The driver is the generic EVM one
 * (evm-vaults.ts).
 */
import type { EvmRail } from '../evm';
import { evmReserveDriver, evmVaultDeps, type EvmVaultDeps } from './evm-vaults';
import type { ExpectedKeys } from './stamped-keys';

export { ownerZeroWallet, TX_WAIT_MS, txWaitMsOf } from './evm-vaults';
export type SepoliaVaultDeps = EvmVaultDeps;

export const sepoliaVaultDeps = (rail: EvmRail, factory: string, registry: string) => evmVaultDeps(rail, factory, registry);

export const sepoliaReserveDriver = (rail: EvmRail, deps: EvmVaultDeps, expected: ExpectedKeys) =>
  evmReserveDriver(rail, deps, expected, { network: 'ethereum-sepolia' });
