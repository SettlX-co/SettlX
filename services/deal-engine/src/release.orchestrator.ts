import {
  Keypair,
  Asset,
  Operation,
  TransactionBuilder,
  Horizon,
  Networks,
  BASE_FEE,
} from '@stellar/stellar-sdk';
import {
  deployEscrowInstance,
  mintToContract,
  mintToAccount,
  transferToContract,
  releaseTranche,
  refundTimelock,
  refundEarly,
  isSettled,
  tokenBalance,
  ensureTrustline,
  sacFor,
  sponsorKeypair,
  issuerKeypair,
  toI128Stroops,
  fromI128Stroops,
  platformFeeBalances,
  escrowDeadline,
} from '@settlx/settlement';
import { DealRepository } from './deal.repository.js';

function settlxKey(): Keypair {
  return Keypair.fromSecret(reqEnv('SETTLX_SECRET'));
}
function bufferAccountKeypair(): Keypair {
  return Keypair.fromSecret(reqEnv('BUFFER_ACCOUNT_SECRET'));
}
function delubacKey(): Keypair {
  return Keypair.fromSecret(reqEnv('DELUBAC_SECRET'));
}
function arbitrationKey(): Keypair {
  return Keypair.fromSecret(reqEnv('ARBITRATION_SECRET'));
}
function reqEnv(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}

type Currency = 'USDC' | 'EURC';

const HORIZON = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const FX_RATE = Number(process.env.FX_RATE_USDC_PER_EURC ?? '1.10'); // USDC per EURC
const horizon = new Horizon.Server(HORIZON);

function platformSigner(): Keypair {
  return Keypair.fromSecret(reqEnv('PLATFORM_SIGNER_SECRET'));
}

function fxAsset(code: Currency): Asset {
  return new Asset(code, reqEnv('ASSET_ISSUER_PUBKEY'));
}

function dp7(n: number): string {
  return n.toFixed(7);
}

async function submitClassic(
  sourcePublicKey: string,
  signer: Keypair,
  ops: any[],
): Promise<string> {
  const acc = await horizon.loadAccount(sourcePublicKey);
  let b = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: PASSPHRASE });
  for (const op of ops) b = b.addOperation(op);
  const tx = b.setTimeout(120).build();
  tx.sign(signer);
  const res = await horizon.submitTransaction(tx);
  return res.hash;
}

export class ReleaseOrchestrator {
  constructor(private repo: DealRepository) {}

  /**
   * Provision a fresh per-deal escrow contract (tranche-aware):
   *  - deploy instance (sponsor pays gas)
   *  - init with buyer/seller/token/signers/threshold/total/timelockWindow
   * Stores escrowContractId + timelockWindowSecs on the deal.
   *
   * The escrow always holds the PAYOUT currency. For cross-currency deals the
   * funding currency is swapped to the payout currency at the deposit edge,
   * so the contract token is payoutCurrency and `total` is the invoice value
   * expressed in the payout currency.
   */
  async provisionEscrow(dealId: string): Promise<{
    contractId: string;
    timelockWindowSecs: number;
  }> {
    const deal = await this.repo.get(dealId);
    if (!deal) throw new Error('deal not found');

    const fundingCurrency = (deal.fundingCurrency as Currency) ?? 'USDC';
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const tokenSac = sacFor(payoutCurrency);

    const cross = fundingCurrency !== payoutCurrency;
    const totalPayout = cross ? Number(deal.totalAmount) * FX_RATE : Number(deal.totalAmount);

    const timelockWindowSecs = deal.timelockWindowSecs ?? 60 * 24 * 3600;

    // Deploy and configure in one atomic step (constructor args on the
    // deploy op itself) — see the comment on deployEscrowInstance for why
    // this replaced the old separate deploy-then-init call pair.
    // Deploys the escrow v2 WASM (ESCROW_WASM_HASH must be the 11-argument
    // contract — see contracts/escrow/src/lib.rs), but with a ZERO in-contract
    // buffer for now: the ancillary buffer is still collected in the pooled
    // BUFFER_ACCOUNT and the platform fee still goes to FEE_ACCOUNT at funding
    // time. bufferTotal = 0 makes v2 behave exactly like v1 on the money paths.
    //
    // The WASM hash and this code must move together. Pointing the hash at the
    // older 8-argument contract while sending 11 constructor args fails at
    // simulation — the contract is not a version the deployer can choose
    // independently of the arguments it sends.
    //
    // The contract itself now supports holding the buffer (see
    // contracts/escrow/src/lib.rs: buffer_total / platform_fee /
    // pay_platform_fee / pay_third_party). Switching it on is a THREE-part
    // change that must land together, or money will be minted to one place and
    // spent from another:
    //   1. pass the real bufferTotalDecimal + platformFeeDecimal here;
    //   2. fundEscrow mints total + buffer INTO the contract, and stops minting
    //      to BUFFER_ACCOUNT and FEE_ACCOUNT;
    //   3. payFromBuffer becomes payThirdParty/payPlatformFee against the
    //      contract, and sweepBuffer disappears (refund already returns the
    //      surplus to the buyer).
    // In-flight deals keep their old instances and must stay on the pooled path
    // until they close.
    const contractId = await deployEscrowInstance({
      buyer: await this.buyerAddress(deal),
      seller: await this.sellerAddress(deal),
      platform: reqEnv('FEE_ACCOUNT_PUBKEY'),
      tokenSac,
      signers: [settlxKey().publicKey(), delubacKey().publicKey(), arbitrationKey().publicKey()],
      threshold: 2,
      timelockWindowSecs,
      totalDecimal: dp7(totalPayout),
      bufferTotalDecimal: '0',
      platformFeeDecimal: '0',
    });

    await this.repo.setEscrowContract(dealId, contractId, timelockWindowSecs);

    return { contractId, timelockWindowSecs };
  }

  async fundEscrow(dealId: string): Promise<{
    invoiceFunded: string;
    feeCollected: string;
    feeTxHash?: string;
    fundTxHash?: string;
    swapTxHash?: string;
    swapRate?: number;
    swapSourceMax?: string;
  }> {
    const deal = await this.repo.get(dealId);
    if (!deal) throw new Error('deal not found');
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');

    const fundingCurrency = (deal.fundingCurrency as Currency) ?? 'USDC';
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';

    if (fundingCurrency !== payoutCurrency) {
      return this.fundEscrowCrossCurrency(dealId);
    }

    const tokenSac = sacFor(fundingCurrency);
    const invoice = String(deal.totalAmount);
    const fee = String(deal.feeAmount ?? '0');

    await ensureTrustline(Keypair.fromSecret(reqEnv('FEE_ACCOUNT_SECRET')), fundingCurrency).catch(
      () => undefined,
    );

    // The ancillary-cost buffer is NOT funded into the escrow contract: once
    // milestones cumulatively release 100% of Total, the contract sets
    // Settled=true itself (lib.rs release_amount) and permanently locks out
    // any further release_amount/refund call — a leftover buffer balance
    // would be stuck forever. Instead it's minted into a dedicated pooled
    // BUFFER_ACCOUNT (same pattern as FEE_ACCOUNT), with this deal's slice of
    // that pool tracked in the DB (bufferAmount/bufferUsed) — inspector fees
    // are then real transfers OUT of that pool (see payFromBuffer), and
    // whatever's left is transferred back to the buyer at completion (see
    // sweepBuffer), instead of both being separately-minted amounts that
    // never actually passed through a held balance.
    const fundTxHash = await mintToContract(tokenSac, deal.escrowContractId, invoice);

    const feeTxHash = await mintToAccount(tokenSac, reqEnv('FEE_ACCOUNT_PUBKEY'), fee);
    await this.fundBufferPool(deal);

    return { invoiceFunded: invoice, feeCollected: fee, feeTxHash, fundTxHash };
  }

  /**
   * Mints this deal's buffer slice into the pooled BUFFER_ACCOUNT. Inspector
   * fees are hardcoded in USDC (see payFromBuffer / server.ts controller
   * payment route), so the buffer is collected and tracked in USDC too —
   * `bufferAmount` is computed off `totalAmount` in the deal's funding
   * currency, converted here via the same FX_RATE used for the invoice
   * itself when funding currency isn't already USDC.
   */
  private async fundBufferPool(deal: any): Promise<void> {
    const bufferUsdc = this.bufferAmountUsdc(deal);
    if (bufferUsdc <= 0) return;
    await ensureTrustline(bufferAccountKeypair(), 'USDC').catch(() => undefined);
    await mintToAccount(sacFor('USDC'), reqEnv('BUFFER_ACCOUNT_PUBKEY'), dp7(bufferUsdc));
  }

  /** Buffer ceiling for this deal, expressed in USDC (see fundBufferPool). */
  private bufferAmountUsdc(deal: any): number {
    const fundingCurrency = (deal.fundingCurrency as Currency) ?? 'USDC';
    const raw = Number(deal.bufferAmount ?? 0);
    return fundingCurrency === 'USDC' ? raw : raw * FX_RATE;
  }

  /**
   * Pay an ancillary cost (inspector fee) OUT of this deal's slice of the
   * pooled buffer, as a real transfer — not a fresh mint. Enforces the
   * per-deal ceiling itself (`bufferAmountUsdc - bufferUsed`) rather than
   * relying on the pool's on-chain balance to reject overspend: the pool is
   * shared across every active deal, so a purely on-chain check would let
   * one deal's inspector fees dip into another deal's reserve as long as the
   * pool as a whole still had funds.
   *
   * RESERVE, then move. The debit is committed to the DB — atomically with the
   * ceiling check, under a row lock — BEFORE the transfer is submitted.
   *
   * This ordering is the whole point. The previous version checked the ceiling,
   * transferred, and left the caller to increment `bufferUsed` three awaits
   * later, so:
   *   - two concurrent mission payments both read `bufferUsed = 0`, both passed
   *     the check, and both paid out; and
   *   - if any step between the transfer and the increment threw, the payment
   *     had happened but was never recorded, freeing the slice to be spent again.
   * Either way the excess came out of OTHER deals' reserves, because
   * BUFFER_ACCOUNT is one pooled account. Reserving first makes the worst case
   * an over-reservation (recoverable, visible) instead of an over-payment
   * (irreversible, invisible).
   */
  async payFromBuffer(
    dealId: string,
    missionId: string | null,
    toWallet: string,
    amountUsdc: string,
  ): Promise<{ txHash: string }> {
    // `Number('abc') > remaining` is false, so a non-numeric amount used to
    // sail past the ceiling check entirely. Validate the shape up front.
    const amt = Number(amountUsdc);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new Error(`buffer payment amount must be a positive number, got ${JSON.stringify(amountUsdc)}`);
    }

    const { reservationId } = await this.repo.reserveBufferSpend({
      dealId,
      missionId,
      amountUsdc,
      ceilingUsdcFor: (deal) => dp7(this.bufferAmountUsdc(deal)),
    });

    let txHash: string;
    try {
      txHash = await transferToContract(
        sacFor('USDC'),
        reqEnv('BUFFER_ACCOUNT_PUBKEY'),
        bufferAccountKeypair(),
        toWallet,
        amountUsdc,
      );
    } catch (e: any) {
      // We cannot distinguish "rejected" from "submitted but the confirmation
      // was lost" here, so the reservation is NOT released — see
      // markBufferSpendUnconfirmed. Releasing it would let a retry pay twice.
      await this.repo
        .markBufferSpendUnconfirmed(reservationId, e?.message ?? 'transfer failed')
        .catch(() => undefined);
      throw e;
    }

    await this.repo.settleBufferSpend(reservationId, txHash);
    return { txHash };
  }

  /**
   * Whatever's left of this deal's buffer slice, transferred back to the
   * buyer from the pooled BUFFER_ACCOUNT (not minted fresh) once the deal
   * completes with money unused.
   */
  async sweepBuffer(dealId: string): Promise<{ txHash: string; amount: string } | null> {
    const deal = await this.repo.get(dealId);
    if (!deal) return null;
    const remaining = (this.bufferAmountUsdc(deal) - Number(deal.bufferUsed ?? 0)).toFixed(7);
    if (Number(remaining) <= 0) return null;
    const buyerPub = await this.buyerAddress(deal);
    const txHash = await transferToContract(
      sacFor('USDC'),
      reqEnv('BUFFER_ACCOUNT_PUBKEY'),
      bufferAccountKeypair(),
      buyerPub,
      remaining,
    );
    return { txHash, amount: remaining };
  }

  private async fundEscrowCrossCurrency(dealId: string): Promise<{
    invoiceFunded: string;
    feeCollected: string;
    feeTxHash: string;
    swapTxHash: string;
    fundTxHash: string;
    swapRate: number;
    swapSourceMax: string;
  }> {
    const deal = await this.repo.get(dealId);
    if (!deal) throw new Error('deal not found');
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');

    const fundingCurrency = (deal.fundingCurrency as Currency) ?? 'EURC';
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const fundingAsset = fxAsset(fundingCurrency);
    const payoutAsset = fxAsset(payoutCurrency);

    const buyerPub = await this.buyerAddress(deal);
    const platform = platformSigner();
    const feeAccount = reqEnv('FEE_ACCOUNT_PUBKEY');

    const invoiceFunding = Number(deal.totalAmount);
    const feeFunding = (invoiceFunding * (deal.feeBps ?? 0)) / 10_000;
    const buyerOutlay = invoiceFunding + feeFunding;
    const payoutAmount = invoiceFunding * FX_RATE;
    const slipBps = deal.maxSlippageBps ?? 50;
    const sendMax = invoiceFunding * (1 + slipBps / 10_000);

    await ensureTrustline(Keypair.fromSecret(reqEnv('FEE_ACCOUNT_SECRET')), fundingCurrency).catch(
      () => undefined,
    );

    await mintToAccount(sacFor(fundingCurrency), buyerPub, dp7(buyerOutlay));

    const feeTxHash = await submitClassic(buyerPub, platform, [
      Operation.payment({
        destination: feeAccount,
        asset: fundingAsset,
        amount: dp7(feeFunding),
      }),
    ]);

    const swapTxHash = await submitClassic(buyerPub, platform, [
      Operation.pathPaymentStrictReceive({
        sendAsset: fundingAsset,
        sendMax: dp7(sendMax),
        destination: buyerPub,
        destAsset: payoutAsset,
        destAmount: dp7(payoutAmount),
        path: [],
      }),
    ]);

    const fundTxHash = await transferToContract(
      sacFor(payoutCurrency),
      buyerPub,
      platform,
      deal.escrowContractId,
      dp7(payoutAmount),
    );
    await this.fundBufferPool(deal);

    return {
      invoiceFunded: dp7(payoutAmount),
      feeCollected: dp7(feeFunding),
      feeTxHash,
      swapTxHash,
      fundTxHash,
      swapRate: FX_RATE,
      swapSourceMax: dp7(sendMax),
    };
  }

  /**
   * Release a single milestone's tranche: 2-of-3 (SettlX + Delubac).
   * Escrow holds the payout currency; transfers pct% of total to the seller.
   * The contract enforces cumulative released <= total and resets the rolling
   * timelock on each release. The final milestone absorbs the rounding remainder.
   */
  async releaseMilestone(
    dealId: string,
    milestoneId: string,
  ): Promise<{ txHash: string; payout: string; allReleased: boolean }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');

    const milestones = await this.repo.listMilestones(dealId);
    const m = milestones.find((x) => x.id === milestoneId);
    if (!m) throw new Error('milestone not found');

    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const cross = (deal.fundingCurrency as Currency) !== payoutCurrency;
    const totalPayout = cross ? Number(deal.totalAmount) * FX_RATE : Number(deal.totalAmount);

    const sorted = [...milestones].sort((a, b) => a.seq - b.seq);
    const isLast = sorted[sorted.length - 1].id === m.id;
    let tranche: number;
    if (isLast) {
      const others = sorted
        .filter((x) => x.id !== m.id)
        .reduce((s, x) => s + (x.pct / 100) * totalPayout, 0);
      tranche = totalPayout - others;
    } else {
      tranche = (m.pct / 100) * totalPayout;
    }

    const txHash = await releaseTranche(
      deal.escrowContractId,
      [settlxKey(), delubacKey()],
      dp7(tranche),
    );

    const allReleased = await isSettled(deal.escrowContractId);
    return { txHash, payout: dp7(tranche), allReleased };
  }

  /**
   * Refund. After the rolling window lapses -> timelock (no approvers).
   * Otherwise -> requires 2-of-3 (dispute / mutual cancel). Refunds the
   * remaining (undistributed) balance in the payout currency to the buyer.
   */
  async refund(
    dealId: string,
    opts?: { force?: boolean },
  ): Promise<{ txHash: string; refunded: string }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');

    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const balBefore = await tokenBalance(sacFor(payoutCurrency), deal.escrowContractId);

    // With the rolling timelock the contract enforces the deadline itself; we
    // try the no-signer timelock path first when forced=false, else 2-of-3.
    const txHash = !opts?.force
      ? await refundTimelock(deal.escrowContractId).catch(() =>
          refundEarly(deal.escrowContractId!, [settlxKey(), delubacKey()]),
        )
      : await refundEarly(deal.escrowContractId, [settlxKey(), delubacKey()]);

    return { txHash, refunded: fromI128Stroops(balBefore) };
  }

  /**
   * The live rolling refund deadline, read straight from the escrow contract
   * (last validated milestone + timelock window) — the deal-level record
   * has no fixed deadline column worth trusting since it moves on-chain.
   */
  async refundDeadline(dealId: string): Promise<Date | null> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) return null;
    return escrowDeadline(deal.escrowContractId);
  }

  async executeRefund(dealId: string, force: boolean) {
    return this.refund(dealId, { force });
  }

  /**
   * Live TVL snapshot: sums each ACTIVE deal's *current* escrow balance
   * (read straight off the SAC token, not the static `fundedAmount` DB
   * column — that column is a creation-time snapshot and never reflects
   * milestone releases or the actual FX-adjusted funded amount), plus the
   * platform fee account's balance. One RPC round-trip per active escrow —
   * fine at current demo volume, would need batching/caching at scale.
   */
  async treasuryOverview(): Promise<{
    escrowTvl: { USDC: string; EURC: string };
    activeDealCount: number;
    feeAccount: { USDC: string; EURC: string };
  }> {
    const { items: activeDeals } = await this.repo.list({ state: 'ACTIVE', limit: 1000 });
    const withEscrow = activeDeals.filter((d) => d.escrowContractId);

    const balances = await Promise.all(
      withEscrow.map(async (d) => {
        const currency = (d.payoutCurrency as Currency) ?? 'USDC';
        const bal = await tokenBalance(sacFor(currency), d.escrowContractId!).catch(() => 0n);
        return { currency, amount: fromI128Stroops(bal) };
      }),
    );

    const escrowTvl = { USDC: 0, EURC: 0 };
    for (const b of balances) escrowTvl[b.currency] += Number(b.amount);

    const feeAccount = await platformFeeBalances().catch(() => ({ USDC: '0', EURC: '0' }));

    return {
      escrowTvl: { USDC: escrowTvl.USDC.toFixed(7), EURC: escrowTvl.EURC.toFixed(7) },
      activeDealCount: withEscrow.length,
      feeAccount,
    };
  }

  async settled(dealId: string): Promise<boolean> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) return false;
    return isSettled(deal.escrowContractId);
  }

  async withdraw(
    userId: string,
    destination: string,
    currency: Currency,
    amount: string,
  ): Promise<{ txHash: string; from: string; to: string; asset: Currency; amount: string }> {
    const from = await this.repo.walletForUser(userId);
    const txHash = await submitClassic(from, platformSigner(), [
      Operation.payment({
        destination,
        asset: fxAsset(currency),
        amount,
      }),
    ]);
    return { txHash, from, to: destination, asset: currency, amount };
  }

  private async buyerAddress(deal: any): Promise<string> {
    if (!deal.buyerId) throw new Error('deal has no buyerId');
    return this.repo.walletForUser(deal.buyerId);
  }
  private async sellerAddress(deal: any): Promise<string> {
    if (!deal.sellerId) throw new Error('deal has no sellerId');
    return this.repo.walletForUser(deal.sellerId);
  }

  async releaseAll(dealId: string): Promise<{ txHash: string; payout: string }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const bal = await tokenBalance(sacFor(payoutCurrency), deal.escrowContractId);
    const remaining = fromI128Stroops(bal);
    const txHash = await releaseTranche(deal.escrowContractId, [settlxKey(), delubacKey()], remaining);
    return { txHash, payout: remaining };
  }

  async executeRelease(dealId: string) {
    return this.releaseAll(dealId);
  }
}
