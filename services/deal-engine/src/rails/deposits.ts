import { runStellarOnce, type PaymentSource } from '@securex/core';
import { DEPOSIT_FEE_BPS, feeOf } from './fees';

/**
 * Crediting Stellar deposits to SecureX.
 *
 * Each deposit SettlX opens is its own Stellar account, so a payment is
 * attributed by where it landed and never by a memo the sender could forget.
 * For each open deposit the chain repo's watcher reads that account's
 * payments from its cursor; every payment of the right asset mints its value
 * less 0.2% to the deposit's recipient (the buyer's deal address) under the
 * Stellar origin. Then the money is swept: the net to the bridge treasury,
 * which is what backs the mint, and the fee to the fee account.
 *
 * Exactly once, at every step. The mint is keyed by the payment, so the
 * Issuer refuses a second one; the credit row is keyed the same way; and a
 * sweep carries the payment's reference as its memo, so it is looked for
 * before it is sent again.
 */

export interface WatchedDeposit {
  id: string;
  /** The Stellar account the depositor pays. */
  account: string;
  /** The SecureX address the mint goes to. */
  recipient: string;
  /** The Issuer's bucket for this network. */
  origin: string;
  cursor: string | null;
}

export interface Credit {
  intentId: string;
  depositRef: string;
  gross: bigint;
  fee: bigint;
  net: bigint;
  mintTx: string | null;
}

export interface UnsweptCredit extends Credit {
  id: string;
  /** The deposit account the money still sits in. */
  account: string;
}

export interface DepositDeps {
  open(): Promise<WatchedDeposit[]>;
  saveCursor(intentId: string, cursor: string): Promise<void>;
  source(account: string): PaymentSource;
  issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
  /** Idempotent on `depositRef`. */
  recordCredit(c: Credit): Promise<void>;
  unswept(): Promise<UnsweptCredit[]>;
  /** Move a credit's money out of its deposit account; idempotent on `depositRef`. */
  sweep(c: UnsweptCredit): Promise<string>;
  markSwept(creditId: string, txHash: string): Promise<void>;
  asset: { code: string; issuer: string };
  networkId: string;
  decimals: number;
  log?: (msg: string, detail?: unknown) => void;
}

export async function creditStellarDeposits(d: DepositDeps): Promise<{ minted: number; swept: number }> {
  const log = d.log ?? (() => {});
  let minted = 0;
  for (const dep of await d.open()) {
    let cursor = dep.cursor;
    // The watcher speaks to an Issuer contract; this stands in for it, takes
    // the fee off, and mints the rest through the platform's relay.
    const issuer = {
      issue: async (_token: string, to: string, gross: bigint, origin: string, depositRef: string) => {
        const fee = feeOf(gross, DEPOSIT_FEE_BPS);
        const net = gross - fee;
        const r = net > 0n ? await d.issueDeposit(to, net, origin, depositRef) : { txHash: null };
        await d.recordCredit({ intentId: dep.id, depositRef, gross, fee, net, mintTx: r.txHash });
        if (r.txHash) minted++;
        return { hash: r.txHash ?? '', wait: async () => undefined };
      },
    };
    try {
      await runStellarOnce({
        source: d.source(dep.account),
        cursor: {
          read: async () => cursor,
          write: async (t: string) => { cursor = t; await d.saveCursor(dep.id, t); },
        },
        account: dep.account,
        assetCode: d.asset.code,
        assetIssuer: d.asset.issuer,
        networkId: d.networkId,
        issuer: issuer as any,
        mirrorToken: 'mirror',
        originId: dep.origin,
        mirrorDecimals: d.decimals,
        recipientFor: async () => dep.recipient,
        log: (m, detail) => log(`deposit ${dep.id}: ${m}`, detail),
      });
    } catch (e) {
      // One deposit's trouble (Horizon failing for it, say) is not the others'.
      log(`deposit ${dep.id}: could not be read`, String(e));
    }
  }

  let swept = 0;
  for (const c of await d.unswept()) {
    try {
      await d.markSwept(c.id, await d.sweep(c));
      swept++;
    } catch (e) {
      log(`credit ${c.depositRef}: sweep failed, will retry`, String(e));
    }
  }
  return { minted, swept };
}
