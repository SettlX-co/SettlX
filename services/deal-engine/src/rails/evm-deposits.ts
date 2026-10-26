import { runEvmDepositsOnce, type Checkpoint } from '@securex/core';
import type { Credit } from './deposits';

/**
 * Crediting deposits made on an EVM chain's DepositEscrow.
 *
 * The chain repo's watcher reads `Deposited` events past a confirmation depth
 * and rewinds on a reorg; this tells it who each deposit is for (the buyer's
 * deal address, by the deposit's reference) and mints what the escrow
 * recorded as net -- it took its 0.2% on the spot. A reference nobody opened
 * is somebody's mistake or somebody's dust: it is logged and passed over,
 * because a watcher that waits for it waits forever.
 *
 * The escrow is then swept to the treasury as a whole, not deposit by deposit.
 */

/** Stands for "no deposit has this reference". Never minted to. */
const NOBODY = '0x000000000000000000000000000000000000dEaD';

export interface EvmDepositDeps {
  /** The watcher's view of the chain: provider and escrow contract. */
  origin: any;
  escrow: any;
  confirmations: number;
  startBlock: number;
  originId: string;
  cursor: { read(): Promise<Checkpoint | null>; write(cp: Checkpoint): Promise<void> };
  /** The open deposit with this reference, if any. */
  intentFor(accountRef: string): Promise<{ id: string; recipient: string } | null>;
  /** The deposit as the escrow recorded it: its reference, gross, fee and net. */
  deposit(depositRef: string): Promise<{ accountRef: string; gross: bigint; fee: bigint; net: bigint } | null>;
  issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
  recordCredit(c: Credit): Promise<void>;
  /** Sweep the escrow; mark this network's credits swept. */
  sweep(): Promise<string | null>;
  log?: (msg: string, detail?: unknown) => void;
}

export async function creditEvmDeposits(d: EvmDepositDeps): Promise<{ minted: number; swept: boolean }> {
  const log = d.log ?? (() => {});
  let minted = 0;
  const issuer = {
    issue: async (_token: string, to: string, net: bigint, origin: string, depositRef: string) => {
      if (to === NOBODY) return { hash: '', wait: async () => undefined };
      // Read back by the deposit's own reference, so the credit is filed
      // under the right deposit even when one buyer has several.
      const dep = await d.deposit(depositRef);
      const intent = dep && await d.intentFor(dep.accountRef);
      if (!dep || !intent) throw new Error(`deposit ${depositRef} could not be read back`);
      const r = await d.issueDeposit(to, net, origin, depositRef);
      await d.recordCredit({
        intentId: intent.id, depositRef, gross: dep.gross, fee: dep.fee, net, mintTx: r.txHash,
      });
      if (r.txHash) minted++;
      return { hash: r.txHash ?? '', wait: async () => undefined };
    },
  };
  await runEvmDepositsOnce({
    origin: d.origin,
    escrow: d.escrow,
    confirmations: d.confirmations,
    startBlock: d.startBlock,
    maxRange: 1000,
    issuer: issuer as any,
    mirrorToken: 'mirror',
    originId: d.originId,
    cursor: d.cursor,
    recipientFor: async (accountRef: string) => {
      const intent = await d.intentFor(accountRef);
      if (!intent) {
        log('a deposit carries a reference nobody opened; not credited', { accountRef });
        return NOBODY;
      }
      return intent.recipient;
    },
    log,
  });
  let swept = false;
  try {
    swept = !!(await d.sweep());
  } catch (e) {
    log('escrow sweep failed, will retry', String(e));
  }
  return { minted, swept };
}
