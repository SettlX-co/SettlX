import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { type EvmChainEntry, type TokenUnits } from '@settlx/shared';
import { newAccountRef } from '../deposit-intent';
import {
  devnetDeposit, evmOriginId, evmRail, evmRedemptionRef, maxPayoutOf, payoutFloat, tokenUnitsOf, type EvmRail,
} from './evm';
import type { PaymentQuery, RailAdapter, RailDescription, RailView, Redemption } from './rail';
import { BAD_ADDRESS } from './stellar-adapter';

/** What the payout contract says of a payout that cannot succeed however often it is tried. */
const EVM_PERMANENT = /DeclaredCompromised|NotADestination/i;

/** One EVM chain of the registry (@settlx/shared evm-chains.ts) behind the adapter interface; the rail is read when a call is made. */
export class EvmAdapter implements RailAdapter {
  readonly kind = 'evm' as const;
  readonly network: string;
  private readonly chain: EvmChainEntry;

  constructor(chain: EvmChainEntry) {
    this.chain = chain;
    this.network = chain.network;
  }

  /** Whether this deployment has the chain's environment. */
  configured(): boolean { return evmRail(this.network) !== null; }

  private rail(): EvmRail {
    const rail = evmRail(this.network);
    if (!rail) throw new Error(`this deployment has no ${this.network} rail`);
    return rail;
  }

  label(): string { return this.chain.label; }
  testnet(): boolean { return this.chain.testnet; }
  explorerTx(): string { return this.chain.explorerTx; }
  blockSeconds(): number { return this.chain.blockSeconds; }
  assetCode(): string { return 'USDC'; }
  originId(): string { return evmOriginId(this.rail().chainId); }
  units(): Promise<TokenUnits> { return Promise.resolve().then(() => tokenUnitsOf(this.rail())); }
  hotBalance(_decimals: number): Promise<bigint> { return Promise.resolve().then(() => payoutFloat(this.rail())); }
  maxPerWithdrawal(): Promise<bigint | null> { return Promise.resolve().then(() => maxPayoutOf(this.rail())); }

  validateDestination(dest: string): string | null {
    return ethers.isAddress(dest) ? null : 'the destination must be an Ethereum address (0x...)';
  }

  permanentPayoutError(msg: string): boolean {
    return EVM_PERMANENT.test(msg) || BAD_ADDRESS.test(msg);
  }

  describe(decimals?: number): RailDescription {
    const c = this.chain;
    return {
      network: this.network, kind: 'evm', label: c.label, testnet: c.testnet, explorerTx: c.explorerTx, chainId: c.chainId,
      ...(decimals === undefined ? {} : { decimals }),
    };
  }

  async view(devnet: boolean): Promise<RailView> {
    const rail = this.rail();
    // Known once read; a chain whose RPC is down must not fail every deal view, so it is described without.
    const decimals = await tokenUnitsOf(rail).then((u) => u.decimals, () => undefined);
    return {
      ...this.describe(decimals), asset: { code: this.assetCode(), token: await rail.token.getAddress() },
      escrow: await rail.escrow.getAddress(), devnet: devnet && rail.testToken, testToken: rail.testToken,
    };
  }

  /** A random reference for the deposit contract: the funds are told apart by it. */
  async openDeposit(): Promise<{ account: string; origin: string }> {
    return { account: newAccountRef(), origin: this.originId() };
  }

  devnetDeposit(accountRef: string, amount: bigint): Promise<string> {
    return devnetDeposit(this.rail(), amount, accountRef);
  }

  /** The payout contract derives the reference from destination, amount and a nonce, and honours only that one. */
  async prepareWithdrawal(destination: string, amount: bigint): Promise<Redemption | string> {
    const rail = this.rail();
    const payoutNonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
    return { redemptionRef: await evmRedemptionRef(rail, destination, amount, BigInt(payoutNonce)), payoutNonce };
  }

  async publicRedemption(destination: string, gross: bigint, _seed: string, nonce: bigint): Promise<Redemption> {
    return { redemptionRef: await evmRedemptionRef(this.rail(), destination, gross, nonce), payoutNonce: nonce.toString() };
  }

  async findPayment(w: PaymentQuery): Promise<string | null> {
    const rail = this.rail();
    const ref = await evmRedemptionRef(rail, w.destination, w.gross, BigInt(w.payoutNonce!));
    return (await rail.payout.paid(ref)) ? `paid:${ref}` : null;
  }
}
