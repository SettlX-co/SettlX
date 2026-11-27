import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { MIRROR_UNITS, type TokenUnits } from '@settlx/shared';
import { stellarOriginId } from './fees';
import type { PaymentQuery, RailAdapter, RailDescription, RailView, Redemption } from './rail';
import {
  assetBalance, depositKeypair, devnetPay, findByMemo, openDepositAccount, stellarRail, trustsAsset, type StellarRail,
} from './stellar';

export const STELLAR_NETWORK = 'stellar-testnet';
const STELLAR_EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/{tx}';
/** A Stellar ledger closes about every 5 s. */
export const STELLAR_BLOCK_SECONDS = 5;

/** What Horizon says of a payout that cannot succeed however often it is tried. */
const STELLAR_PERMANENT = /op_no_trust|op_no_destination|op_line_full|op_not_authorized/i;
/** What any rail says of an address that cannot be paid. */
export const BAD_ADDRESS = /invalid address|bad address/i;

/** The Stellar rail behind the adapter interface: every call reaches the configured rail (stellar.ts) when it is made. */
export class StellarAdapter implements RailAdapter {
  readonly kind = 'stellar' as const;
  readonly network = STELLAR_NETWORK;

  /** Whether this deployment has the Stellar environment. */
  configured(): boolean { return stellarRail() !== null; }

  private rail(): StellarRail {
    const rail = stellarRail();
    if (!rail) throw new Error(`this deployment has no ${STELLAR_NETWORK} rail`);
    return rail;
  }

  label(): string { return 'Stellar'; }
  testnet(): boolean { return true; }
  explorerTx(): string { return STELLAR_EXPLORER_TX; }
  blockSeconds(): number { return STELLAR_BLOCK_SECONDS; }
  assetCode(): string { return stellarRail()?.asset.code ?? 'USDC'; }
  originId(): string { return stellarOriginId(this.rail().passphrase); }

  async units(): Promise<TokenUnits> { this.rail(); return MIRROR_UNITS; }

  async hotBalance(decimals: number): Promise<bigint> {
    const rail = this.rail();
    return assetBalance(rail, rail.treasury.publicKey(), decimals);
  }

  async maxPerWithdrawal(): Promise<bigint | null> { this.rail(); return null; }

  validateDestination(dest: string): string | null {
    return /^G[A-Z2-7]{55}$/.test(dest) ? null : 'the destination must be a Stellar account (G...)';
  }

  permanentPayoutError(msg: string): boolean {
    return STELLAR_PERMANENT.test(msg) || BAD_ADDRESS.test(msg);
  }

  describe(): RailDescription {
    return { network: this.network, kind: 'stellar', label: this.label(), testnet: this.testnet(), explorerTx: this.explorerTx() };
  }

  async view(devnet: boolean): Promise<RailView> {
    const rail = this.rail();
    return { ...this.describe(), asset: { code: this.assetCode(), issuer: rail.asset.issuer! }, devnet: devnet && !!rail.issuer };
  }

  /** A fresh Stellar account for the deposit, opened with its trustline at the sponsor's expense. */
  async openDeposit(depositId: string): Promise<{ account: string; origin: string }> {
    const rail = this.rail();
    const kp = depositKeypair(rail, depositId);
    await openDepositAccount(rail, kp);
    return { account: kp.publicKey(), origin: this.originId() };
  }

  devnetDeposit(accountRef: string, amount: bigint): Promise<string> {
    return devnetPay(this.rail(), accountRef, amount);
  }

  /** The destination must exist and trust the asset; Stellar carries the reference as a memo. */
  async prepareWithdrawal(destination: string): Promise<Redemption | string> {
    const rail = this.rail();
    if (!(await trustsAsset(rail, destination))) {
      return `that Stellar account does not exist or does not accept ${rail.asset.code} from this issuer`;
    }
    return { redemptionRef: ethers.id(`settlx-withdrawal:${randomUUID()}`), payoutNonce: null };
  }

  async publicRedemption(_destination: string, _gross: bigint, seed: string): Promise<Redemption> {
    this.rail();
    return { redemptionRef: seed, payoutNonce: null };
  }

  findPayment(w: PaymentQuery): Promise<string | null> {
    const rail = this.rail();
    return findByMemo(rail, rail.treasury.publicKey(), w.redemptionRef);
  }
}
