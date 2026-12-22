import {
  Keypair,
  Asset,
  Operation,
  TransactionBuilder,
  Horizon,
  Networks,
  BASE_FEE,
} from '@stellar/stellar-sdk';
import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import { fundingBlocked, isBtcDeal, publicOffSecurex } from './modes-guards';
import {
  deployEscrowInstance,
  mintToContract,
  mintToAccount,
  transferToContract,
  releaseTranche,
  refundTimelock,
  refundEarly,
  payPlatformFee,
  payThirdParty,
  isSettled,
  releasedStroops,
  totalStroops,
  tokenBalance,
  loadSponsorAccount,
  ensureTrustline,
  sacFor,
  sponsorKeypair,
  issuerKeypair,
  toI128Stroops,
  fromI128Stroops,
  platformFeeBalances,
  escrowDeadline,
  escrowSigners,
  type AuthSigner,
} from '@settlx/settlement';
import { DealRepository } from './deal.repository.js';
import { resolvePartyAddress } from './party-address';
import { secretOrUndefined } from './secrets';
import { activeChain, chainOf } from './chain-wallets';
import { securexSettlement, dealToken } from './securex/runtime';
import { securex } from './securex.service';
import { runningBtcMirror } from './rails/rail-of';

function settlxKey(): Keypair {
  return Keypair.fromSecret(reqEnv('SETTLX_SECRET'));
}
function bufferAccountKeypair(): Keypair {
  return Keypair.fromSecret(reqEnv('BUFFER_ACCOUNT_SECRET'));
}
function arbitrationKey(): Keypair {
  return Keypair.fromSecret(reqEnv('ARBITRATION_SECRET'));
}
/**
 * Signing keys and account addresses alike. `secretOrUndefined` serves whatever
 * the configured provider resolved at boot and falls back to the environment,
 * so a host using a secrets file keeps its keys out of `process.env` while
 * plain public keys (FEE_ACCOUNT_PUBKEY and friends) continue to come from
 * config as before.
 */
function reqEnv(k: string): string {
  const v = secretOrUndefined(k);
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

  // treasuryOverview() prices every active escrow live off Stellar testnet —
  // real network latency that only gets worse as more deals go ACTIVE. A
  // dashboard tile doesn't need per-request accuracy, so short-lived callers
  // (the KPI dashboard, repeated refresh clicks) share one in-flight/cached
  // result instead of each paying for their own round trip.
  private treasuryCache: { promise: Promise<Awaited<ReturnType<ReleaseOrchestrator['treasuryOverviewLive']>>>; expiresAt: number } | null = null;
  private static readonly TREASURY_CACHE_MS = 10_000;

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
    // Platform modes: a public deal is funded on its rail, through SecureX
    // only: crypto from its deposit on its chain, fiat from what its wires
    // issued to the buyer's deal address (part C); one with no rail is not.
    if (fundingBlocked(deal)) throw new Error('a public deal with no rail is not funded');
    if (publicOffSecurex(deal, chainOf(deal))) throw new Error('a public deal is funded through SecureX only');

    // A SecureX deal is a record inside the one shared escrow, created with
    // the parties' own deal addresses. Same idempotence as below: a deal that
    // has its escrow id already keeps it.
    if (chainOf(deal) === 'securex') {
      if (deal.escrowContractId) {
        return { contractId: deal.escrowContractId, timelockWindowSecs: deal.timelockWindowSecs ?? 60 * 24 * 3600 };
      }
      const sx = securexSettlement(this.repo, await dealToken(this.repo, deal));
      const r = await sx.provision(deal as any);
      await this.repo.setEscrowContract(dealId, r.contractId, r.timelockWindowSecs, 'ESCROW');
      await this.repo.attachSecurexEscrow(dealId, securex()!.escrow, r.contractId);
      return { contractId: r.contractId, timelockWindowSecs: r.timelockWindowSecs };
    }

    // IDEMPOTENT. A deal that already has a contract must never get a second
    // one: the existing instance is the one the buyer's deposit certificate
    // names, it may already hold funds, and its buyer/seller/signers are
    // immutable. Deploying again would strand it and repoint the database at a
    // fresh empty contract.
    //
    // This is reachable. finalise/cosign provisions and then does more work; if
    // a later step throws, the proposal is left un-executed with the contract
    // already deployed, and the obvious recovery — co-sign again — came back
    // through here.
    if (deal.escrowContractId) {
      return {
        contractId: deal.escrowContractId,
        timelockWindowSecs: deal.timelockWindowSecs ?? 60 * 24 * 3600,
      };
    }

    const fundingCurrency = (deal.fundingCurrency as Currency) ?? 'USDC';
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const tokenSac = sacFor(payoutCurrency);

    const cross = fundingCurrency !== payoutCurrency;
    const totalPayout = cross ? Number(deal.totalAmount) * FX_RATE : Number(deal.totalAmount);

    const timelockWindowSecs = deal.timelockWindowSecs ?? 60 * 24 * 3600;

    // The ancillary-cost buffer is held BY THE CONTRACT, alongside the invoice
    // (contracts/escrow/src/lib.rs: buffer_total). It is part of the deal
    // amount the buyer funds, but it is spendable only through
    // pay_platform_fee / pay_third_party — never by a seller release — and
    // whatever is left returns to the buyer when the escrow closes.
    //
    // It used to sit in one pooled classic account shared by every deal, with
    // ownership tracked only in the database. That was the compromise forced by
    // the v1 contract auto-settling once Total was fully released, which would
    // have stranded any leftover buffer inside a locked contract. v2 does not
    // auto-settle, so the compromise is gone.
    //
    // The WASM hash and this code must move together. Pointing the hash at the
    // older 8-argument contract while sending 11 constructor args fails at
    // simulation — the contract is not a version the deployer can choose
    // independently of the arguments it sends.
    const bufferPayout = this.bufferAmountPayout(deal);
    const platformFeePayout = this.platformFeePayout(deal);

    // Refused at provisioning, before any money moves. The platform fee is
    // drawn FROM the buffer (charge_buffer in pay_platform_fee), so a fee
    // larger than the buffer is a deal that cannot be closed: the fee payment
    // would panic and the surplus refund would never run. Better to reject the
    // configuration here than to discover it at completion with the invoice
    // already funded.
    if (platformFeePayout > bufferPayout) {
      throw new Error(
        `platform fee (${dp7(platformFeePayout)}) exceeds the ancillary buffer (${dp7(bufferPayout)}); ` +
          'the fee is paid out of the buffer, so it cannot be larger',
      );
    }

    const contractId = await deployEscrowInstance({
      buyer: await this.buyerAddress(deal),
      seller: await this.sellerAddress(deal),
      platform: reqEnv('FEE_ACCOUNT_PUBKEY'),
      tokenSac,
      // The three parties to the trade: buyer, seller and SettlX. Any two of
      // them move funds.
      //
      // That is what makes this an escrow rather than a platform wallet. Buyer
      // and seller can settle between themselves with no involvement from
      // SettlX at all; SettlX is the tie-breaker that unlocks a deal when one
      // side stalls or a dispute is resolved. No single party can move
      // anything, and the platform is not on the critical path for a
      // cooperative settlement.
      //
      // Banque Delubac holds no key: it is the fiat custodian and executes the
      // payment instructions SettlX sends it.
      signers: [
        await this.buyerAddress(deal),
        await this.sellerAddress(deal),
        settlxKey().publicKey(),
      ],
      threshold: 2,
      timelockWindowSecs,
      totalDecimal: dp7(totalPayout),
      bufferTotalDecimal: dp7(bufferPayout),
      platformFeeDecimal: dp7(platformFeePayout),
    });

    // 'ESCROW' is written in the same statement as the contract id, because it
    // describes how THIS instance was constructed. Deals provisioned before the
    // switchover keep 'POOLED' (the column default) and stay on the pooled
    // paths until they close — their contracts hold no buffer at all.
    await this.repo.setEscrowContract(dealId, contractId, timelockWindowSecs, 'ESCROW');

    return { contractId, timelockWindowSecs };
  }


  /**
   * The two signers that will authorise an on-chain action for this deal.
   *
   * `approved` is who agreed in the platform — 'BUYER', 'SELLER' or 'SETTLX'.
   * Any two of the three can move funds, so the signature set must reflect the
   * two that actually approved rather than a fixed pair: a release the buyer
   * and seller agreed between themselves should be signed by them, not by the
   * platform on their behalf.
   *
   * Buyer and seller wallets are custodial, so the signing key for those
   * addresses is PLATFORM_SIGNER while the authorising address stays theirs.
   * That is the honest limit of the current arrangement — the separation is
   * structural, not cryptographic, until wallets become non-custodial — and it
   * is the same limit pay_third_party already has.
   *
   * ESCROWS DEPLOYED BEFORE 2026-09-18 have a different signer set: SettlX,
   * Banque Delubac and an arbitration key, fixed at deployment and unchangeable.
   * Their buyer and seller cannot satisfy the threshold at all, so those fall
   * back to the platform keys. Read from the contract rather than inferred from
   * a column, because the contract is the only source that cannot drift.
   */
  private async approverSigners(deal: any, approved?: string[]): Promise<AuthSigner[]> {
    const buyer = await this.buyerAddress(deal);
    const seller = await this.sellerAddress(deal);
    const settlx = settlxKey();

    const signers = await escrowSigners(deal.escrowContractId).catch(() => [] as string[]);
    const partyEra = signers.includes(buyer);

    if (!partyEra) {
      // Legacy instance: the parties are not signers on it. SettlX plus the
      // arbitration key satisfies its 2-of-3 exactly as SettlX plus Delubac
      // did, and needs no migration.
      return [
        { address: settlx.publicKey(), key: settlx },
        { address: arbitrationKey().publicKey(), key: arbitrationKey() },
      ];
    }

    const byIdentity: Record<string, AuthSigner> = {
      BUYER: { address: buyer, key: platformSigner() },
      SELLER: { address: seller, key: platformSigner() },
      SETTLX: { address: settlx.publicKey(), key: settlx },
    };
    const chosen = (approved ?? [])
      .map((a) => byIdentity[a])
      .filter(Boolean)
      .slice(0, 2);
    // Falling back to buyer + SettlX rather than throwing: an older proposal
    // may carry approver labels this mapping does not know, and refusing to
    // release money the parties have already agreed to release would be the
    // worse failure.
    return chosen.length === 2 ? chosen : [byIdentity.BUYER, byIdentity.SETTLX];
  }

  /** True once this deal's buffer is held by its own escrow contract. */
  private inEscrow(deal: any): boolean {
    return deal.bufferLocation === 'ESCROW';
  }

  private isCrossCurrency(deal: any): boolean {
    return ((deal.fundingCurrency as Currency) ?? 'USDC') !== ((deal.payoutCurrency as Currency) ?? 'USDC');
  }

  /**
   * The buffer ceiling expressed in the deal's PAYOUT currency — the currency
   * the escrow contract actually holds. `bufferAmount` is denominated in the
   * funding currency (it is a percentage of `totalAmount`), so a cross-currency
   * deal converts at the same rate the invoice itself does.
   */
  private bufferAmountPayout(deal: any): number {
    const raw = Number(deal.bufferAmount ?? 0);
    return this.isCrossCurrency(deal) ? raw * FX_RATE : raw;
  }

  /** The platform fee in the payout currency, for the same reason. */
  private platformFeePayout(deal: any): number {
    const raw =
      deal.feeAmount != null
        ? Number(deal.feeAmount)
        : (Number(deal.totalAmount) * (deal.feeBps ?? 0)) / 10_000;
    return this.isCrossCurrency(deal) ? raw * FX_RATE : raw;
  }

  /**
   * Ancillary costs are quoted in USDC everywhere (inspector mission fees, the
   * third-party amounts declared in a milestone), but an escrow-held buffer is
   * denominated in the deal's payout currency. Converting here keeps the
   * ceiling check and the on-chain transfer in the same unit — comparing a USDC
   * amount against a EURC ceiling would silently authorise the wrong number.
   */
  private usdcToPayout(deal: any, amountUsdc: number): number {
    const payout = (deal.payoutCurrency as Currency) ?? 'USDC';
    return payout === 'USDC' ? amountUsdc : amountUsdc / FX_RATE;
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
    // Platform modes: a public deal is funded on its rail, through SecureX
    // only: crypto from its deposit on its chain, fiat from what its wires
    // issued to the buyer's deal address (part C); one with no rail is not.
    if (fundingBlocked(deal)) throw new Error('a public deal with no rail is not funded');
    if (publicOffSecurex(deal, chainOf(deal))) throw new Error('a public deal is funded through SecureX only');
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    if (chainOf(deal) === 'securex') {
      const r = await securexSettlement(this.repo, await dealToken(this.repo, deal)).fund(deal as any);
      return { invoiceFunded: r.invoiceFunded, feeCollected: r.feeCollected, fundTxHash: r.fundTxHash, feeTxHash: r.activateTxHash };
    }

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

    if (this.inEscrow(deal)) {
      // ONE mint, for invoice + buffer together, into the contract that holds
      // both. The platform fee is not collected here at all: it is drawn from
      // the buffer at completion (closeEscrow), which is what makes "if
      // litigation is accepted, everything goes back to the buyer" true of the
      // fee as well. Under the pooled scheme the fee was minted to
      // FEE_ACCOUNT at funding and was gone regardless of how the deal ended.
      const buffer = this.bufferAmountPayout(deal);
      const fundTxHash = await mintToContract(
        tokenSac,
        deal.escrowContractId,
        dp7(Number(invoice) + buffer),
      );
      return { invoiceFunded: invoice, feeCollected: '0', fundTxHash };
    }

    // --- legacy pooled path, for deals provisioned before the switchover ---
    // Their contracts were constructed with buffer_total = 0, so the buffer has
    // nowhere to live on chain and must keep flowing through BUFFER_ACCOUNT
    // until they close.
    const fundTxHash = await mintToContract(tokenSac, deal.escrowContractId, invoice);

    const feeTxHash = await mintToAccount(tokenSac, reqEnv('FEE_ACCOUNT_PUBKEY'), fee);
    await this.fundBufferPool(deal);

    return { invoiceFunded: invoice, feeCollected: fee, feeTxHash, fundTxHash };
  }

  /**
   * Mints this deal's buffer slice into the pooled BUFFER_ACCOUNT. Inspector
   * fees are hardcoded in USDC (see payFromBuffer), so the buffer is
   * collected and tracked in USDC too —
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
    {
      const deal = await this.repo.get(dealId);
      if (deal && chainOf(deal) === 'securex') {
        // A SecureX guaranty fund is charged by the inspection fund port alone
        // (inspections/securex-fund.ts): it pays an accepted offer's fee with
        // the buyer's signature over exactly that fee and records the charge
        // on its order. A charge from here would pay a kept charge signature
        // with no order to record it on.
        throw new Error('a SecureX guaranty fund is charged through the inspection fund only');
      }
    }
    // `Number('abc') > remaining` is false, so a non-numeric amount used to
    // sail past the ceiling check entirely. Validate the shape up front.
    const amt = Number(amountUsdc);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new Error(`buffer payment amount must be a positive number, got ${JSON.stringify(amountUsdc)}`);
    }

    const deal = await this.repo.get(dealId);
    if (!deal) throw new Error('deal not found');
    const escrow = this.inEscrow(deal);

    // `bufferLocation` is immutable once provisionEscrow has written it, so
    // reading it outside the reservation's lock cannot go stale.
    //
    // Ancillary costs are quoted in USDC; an escrow-held buffer is denominated
    // in the payout currency. Convert BEFORE reserving so the ceiling check and
    // the on-chain transfer agree on the unit.
    const amount = escrow ? dp7(this.usdcToPayout(deal, amt)) : amountUsdc;

    const { reservationId, payoutRef } = await this.repo.reserveBufferSpend({
      dealId,
      missionId,
      amountUsdc: amount,
      ceilingUsdcFor: (d) =>
        dp7(escrow ? this.thirdPartyCeilingPayout(d) : this.bufferAmountUsdc(d)),
      kind: 'THIRD_PARTY',
    });

    let txHash: string;
    try {
      txHash = escrow
        ? // 2-of-3 AND the buyer's own signature. The payee is not fixed
          // anywhere in the config, so the buyer signing is what makes
          // "declared in the milestone and validated by the buyer" enforceable
          // on chain rather than a convention the platform could ignore. Buyer
          // wallets are custodial, so the signing key is PLATFORM_SIGNER while
          // the authorising address stays the buyer's.
          //
          // `payoutRef` makes the call idempotent at the CONTRACT: a resubmitted
          // reservation cannot pay twice. The mission-level unique index in
          // reserveBufferSpend is still the primary guard — this backs it for
          // the case where the same reservation is retried directly.
          await payThirdParty(
            deal.escrowContractId!,
            await this.approverSigners(deal, ['SETTLX', 'BUYER']),
            { address: await this.buyerAddress(deal), signer: platformSigner() },
            toWallet,
            amount,
            payoutRef,
          )
        : await transferToContract(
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
   * How much of an escrow-held buffer third parties may draw: the buffer NET of
   * the platform fee.
   *
   * The fee is a first claim on the buffer and is paid last (at close), so
   * without this a deal whose inspector fees consumed the whole buffer would
   * reach completion unable to pay the fee — and since the fee payment precedes
   * the surplus refund, the escrow would not close either. The contract would
   * panic on the same condition; this just fails earlier, with a ceiling the
   * buyer can see, instead of stranding a completed deal.
   */
  private thirdPartyCeilingPayout(deal: any): number {
    return Math.max(0, this.bufferAmountPayout(deal) - this.platformFeePayout(deal));
  }

  /**
   * Close a completed deal's escrow: pay the platform fee out of the buffer,
   * then return everything left to the buyer.
   *
   * The fee is collected HERE rather than at funding, and that is the point.
   * Under the pooled scheme the fee was minted to FEE_ACCOUNT the moment the
   * deal was funded, so it was gone however the deal ended. Drawing it from the
   * escrowed buffer at completion is what makes the stated rule true of the fee
   * as well: if litigation is accepted, `refund` returns EVERYTHING — invoice,
   * buffer and unpaid fee — to the buyer, and this method never runs.
   *
   * The contract's `refund` is the closing operation for both the surplus and
   * the litigation-accepted case: same destination, same "whatever is left"
   * amount, one code path (see lib.rs). Litigation-accepted therefore goes
   * through `refund()` directly and deliberately skips the fee.
   *
   * Deals still on the pooled buffer transfer their unused slice out of
   * BUFFER_ACCOUNT exactly as before — their contracts hold no buffer to close.
   */
  async closeEscrow(dealId: string): Promise<{
    txHash: string;
    amount: string;
    feeTxHash?: string;
    feePaid?: string;
  } | null> {
    const deal = await this.repo.get(dealId);
    if (!deal) return null;
    if (chainOf(deal) === 'securex') return securexSettlement(this.repo, await dealToken(this.repo, deal)).close(deal as any);

    if (!this.inEscrow(deal)) {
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

    if (!deal.escrowContractId) return null;
    const approvers = await this.approverSigners(deal, ['SETTLX', 'BUYER']);

    // 1) The platform fee. Threshold signers only — both the destination and
    //    the ceiling were fixed at construction, so there is nothing
    //    per-payment for the buyer to validate. Reserved through the same
    //    ledger as third-party payments so `bufferUsed` stays a complete
    //    account of what the buffer paid for.
    let feeTxHash: string | undefined;
    let feePaid: string | undefined;
    const fee = this.platformFeePayout(deal);
    if (fee > 0) {
      const { reservationId, payoutRef } = await this.repo.reserveBufferSpend({
        dealId,
        missionId: null,
        amountUsdc: dp7(fee),
        ceilingUsdcFor: (d) => dp7(this.bufferAmountPayout(d)),
        kind: 'PLATFORM_FEE',
      });
      try {
        feeTxHash = await payPlatformFee(deal.escrowContractId, approvers, dp7(fee), payoutRef);
      } catch (e: any) {
        // Same reasoning as payFromBuffer: an errored submission cannot be
        // distinguished from one whose confirmation was lost, so the
        // reservation stays consuming the ceiling rather than freeing a retry
        // to pay twice.
        await this.repo
          .markBufferSpendUnconfirmed(reservationId, e?.message ?? 'platform fee payment failed')
          .catch(() => undefined);
        throw e;
      }
      await this.repo.settleBufferSpend(reservationId, feeTxHash);
      feePaid = dp7(fee);
    }

    // 2) Everything left goes back to the buyer and the escrow closes. Read the
    //    balance BEFORE refunding — afterwards the contract holds nothing and
    //    there is no amount left to report.
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const balBefore = await tokenBalance(sacFor(payoutCurrency), deal.escrowContractId);
    const txHash = await refundEarly(deal.escrowContractId, approvers);

    return { txHash, amount: fromI128Stroops(balBefore), feeTxHash, feePaid };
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
   * Release a single milestone's tranche: any two of buyer, seller, SettlX.
   * Escrow holds the payout currency; transfers pct% of total to the seller.
   * The contract enforces cumulative released <= total and resets the rolling
   * timelock on each release. The final milestone absorbs the rounding remainder.
   */
  async releaseMilestone(
    dealId: string,
    milestoneId: string,
    // Who approved, so the on-chain signature is cast by the two parties that
    // actually agreed rather than by a fixed pair.
    approved?: string[],
  ): Promise<{ txHash: string; payout: string; allReleased: boolean }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');
    if (chainOf(deal) === 'securex') {
      return securexSettlement(this.repo, await dealToken(this.repo, deal)).releaseMilestone(deal as any, milestoneId, approved ?? []);
    }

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
      await this.approverSigners(deal, approved),
      dp7(tranche),
    );

    // "Every milestone is paid", NOT "the contract is closed".
    //
    // This used to read `isSettled`, which was the same thing under v1 because
    // fully releasing Total auto-settled the contract. v2 deliberately does not
    // auto-settle — the buffer may still hold unspent funds, and settling would
    // strand them — so `isSettled` stays false after the final tranche. Left as
    // it was, the caller's completion branch would never fire: the deal would
    // never be marked COMPLETED and the buyer's surplus would never come back.
    const [released, total] = await Promise.all([
      releasedStroops(deal.escrowContractId),
      totalStroops(deal.escrowContractId),
    ]);
    const allReleased = released >= total;
    return { txHash, payout: dp7(tranche), allReleased };
  }

  /**
   * Refund. After the rolling window lapses -> timelock (no approvers).
   * Otherwise -> any two of buyer, seller, SettlX (dispute / mutual cancel).
   * Refunds the
   * remaining (undistributed) balance in the payout currency to the buyer.
   */
  async refund(
    dealId: string,
    opts?: { force?: boolean },
    approved?: string[],
  ): Promise<{ txHash: string; refunded: string }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');
    if (chainOf(deal) === 'securex') {
      // No unilateral path: the SecureX escrow refunds on two signatures only.
      return securexSettlement(this.repo, await dealToken(this.repo, deal)).refund(deal as any, approved ?? []);
    }

    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const balBefore = await tokenBalance(sacFor(payoutCurrency), deal.escrowContractId);

    // With the rolling timelock the contract enforces the deadline itself; we
    // try the no-signer timelock path first when forced=false, else 2-of-3.
    const signers = await this.approverSigners(deal, approved);
    const txHash = !opts?.force
      ? await refundTimelock(deal.escrowContractId).catch(() =>
          refundEarly(deal.escrowContractId!, signers),
        )
      : await refundEarly(deal.escrowContractId, signers);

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
    if (chainOf(deal) === 'securex') return securexSettlement(this.repo, await dealToken(this.repo, deal)).deadline(deal as any);
    return escrowDeadline(deal.escrowContractId);
  }

  async executeRefund(dealId: string, force: boolean, approved?: string[]) {
    return this.refund(dealId, { force }, approved);
  }

  /**
   * Live TVL snapshot: sums each ACTIVE deal's *current* escrow balance
   * (read straight off the SAC token, not the static `fundedAmount` DB
   * column — that column is a creation-time snapshot and never reflects
   * milestone releases or the actual FX-adjusted funded amount), plus the
   * platform fee account's balance. One RPC round-trip per active escrow —
   * fine at current demo volume, would need batching/caching at scale.
   */
  async treasuryOverviewLive(): Promise<{
    escrowTvl: { USDC: string; EURC: string };
    activeDealCount: number;
    feeAccount: { USDC: string; EURC: string };
  }> {
    const { items: activeDeals } = await this.repo.list({ state: 'ACTIVE', limit: 1000 });
    const withEscrow = activeDeals.filter((d) => d.escrowContractId);

    // Every deal's balance check is its own simulated (never submitted) call,
    // so they can all share one fetched sponsor account instead of each
    // re-fetching it — halves the network round trips for this fan-out.
    const [sponsorAccount, feeAccount] = await Promise.all([
      loadSponsorAccount(),
      platformFeeBalances().catch(() => ({ USDC: '0', EURC: '0' })),
    ]);

    const balances = await Promise.all(
      withEscrow.map(async (d) => {
        const currency = (d.payoutCurrency as Currency) ?? 'USDC';
        const bal = await tokenBalance(sacFor(currency), d.escrowContractId!, sponsorAccount).catch(() => 0n);
        return { currency, amount: fromI128Stroops(bal) };
      }),
    );

    const escrowTvl = { USDC: 0, EURC: 0 };
    for (const b of balances) escrowTvl[b.currency] += Number(b.amount);

    return {
      escrowTvl: { USDC: escrowTvl.USDC.toFixed(7), EURC: escrowTvl.EURC.toFixed(7) },
      activeDealCount: withEscrow.length,
      feeAccount,
    };
  }

  /**
   * The same overview, read off SecureX.
   *
   * Stellar prices each escrow by simulating a contract call against a
   * sponsor account, which is why `treasuryOverviewLive` needs a
   * SPONSOR_SECRET. SecureX has one escrow holding every deal, gas is zero
   * and there is no sponsorship, so the whole balance is a single ERC-20
   * `balanceOf` -- no fan-out, no simulation, no secret.
   *
   * `feeAccount` is reported as UNAVAILABLE rather than zero. Fees on this
   * design are taken on the ORIGIN chain, into a FeeVault per chain, and the
   * private chain has no view of them. Returning zeros would put "0.00" on an
   * operator's dashboard next to the word "fees", which reads as "none
   * collected" rather than "not measured here" -- and the difference matters
   * to the person deciding whether something is wrong.
   */
  private async securexTreasuryOverview() {
    const { items: activeDeals } = await this.repo.list({ state: 'ACTIVE', limit: 1000 });
    // The balance below is the escrow's in the USDC mirror: the deals counted
    // are those funded in it. A fiat deal's escrow is in its currency's token
    // (fiat/banks.ts dealTokenOf), which the bank desk's backing check covers; a
    // BTC deal's is in mBTC, which is never counted as dollars: it is told apart (btcEscrowOverview).
    const withEscrow = activeDeals.filter((d) => d.escrowContractId && d.rail !== 'FIAT' && !isBtcDeal(d));

    const cfg = securex();
    if (!cfg) throw new Error('CHAIN=securex but SecureX is not configured');

    const held = await cfg.sx.tokenBalance(cfg.escrow);
    const decimals = await cfg.sx.tokenDecimals();
    const asUnits = (Number(held) / 10 ** decimals).toFixed(7);

    return {
      // One escrow, one balance. EURC has no SecureX deployment, so it is
      // zero because there is none -- not because none was found.
      escrowTvl: { USDC: asUnits, EURC: '0.0000000' },
      activeDealCount: withEscrow.length,
      ...(await this.btcEscrowOverview(cfg, activeDeals.filter((d) => d.escrowContractId && isBtcDeal(d)).length)),
      feeAccount: { USDC: '0', EURC: '0' },
      feeAccountUnavailable:
        'fees are taken on the origin chain, into a FeeVault per chain; the private chain cannot see them',
    };
  }

  /**
   * What the escrow holds in mBTC, and the active deals it is for, in `btc`: apart from the dollars, never added to them.
   * Absent with no Bitcoin rail and no BTC deal; `escrowTvl` null when it cannot be read (the rail off, the token not
   * answering), which never takes the USD figure with it.
   */
  private async btcEscrowOverview(cfg: NonNullable<ReturnType<typeof securex>>, activeDealCount: number)
    : Promise<{ btc?: { escrowTvl: string | null; activeDealCount: number } }> {
    const mirror = runningBtcMirror();
    if (!mirror && !activeDealCount) return {};
    const held = mirror ? await cfg.sx.withToken(mirror).tokenBalance(cfg.escrow).catch(() => null) : null;
    return { btc: { escrowTvl: held === null ? null : ethers.formatUnits(held, BTC.mirrorDecimals), activeDealCount } };
  }

  /** Cached view of {@link treasuryOverviewLive} — see `treasuryCache` for why. */
  treasuryOverview(): Promise<Awaited<ReturnType<ReleaseOrchestrator['treasuryOverviewLive']>>> {
    const now = Date.now();
    if (!this.treasuryCache || this.treasuryCache.expiresAt < now) {
      // Which chain this deployment settles on decides which reader runs.
      // Calling the Stellar one on a SecureX deployment is not a degraded
      // read, it is the wrong question -- and it fails on a missing
      // SPONSOR_SECRET, which tells an operator nothing about the cause.
      const live = activeChain() === 'securex'
        ? this.securexTreasuryOverview()
        : this.treasuryOverviewLive();
      const promise = live.catch((e) => {
        this.treasuryCache = null; // don't cache a failure
        throw e;
      });
      this.treasuryCache = { promise, expiresAt: now + ReleaseOrchestrator.TREASURY_CACHE_MS };
    }
    return this.treasuryCache.promise;
  }

  async settled(dealId: string): Promise<boolean> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) return false;
    if (chainOf(deal) === 'securex') {
      return (await securex()!.sx.readDeal(deal.escrowContractId)).state === 'Settled';
    }
    return isSettled(deal.escrowContractId);
  }

  /**
   * Withdraw to an external destination, drawing across every address this user
   * controls.
   *
   * Deliberately does NOT sweep into one wallet first. Payouts land in per-deal
   * addresses (§R10), and a consolidating transfer would put all of a party's
   * per-deal addresses into one transaction graph — undoing precisely the
   * unlinkability those addresses exist to provide. For the same reason each
   * source pays in its OWN transaction: a single transaction with several
   * source accounts would link them just as effectively.
   *
   * The cost is that a withdrawal spanning several addresses is not atomic. If
   * a later leg fails the earlier ones have already paid, so the result reports
   * every leg that settled — the destination is the user's own registered
   * address, so a partial withdrawal is an inconvenience, not a loss.
   */
  async withdraw(
    userId: string,
    destination: string,
    currency: Currency,
    amount: string,
  ): Promise<{
    txHash: string;
    from: string;
    to: string;
    asset: Currency;
    amount: string;
    legs: Array<{ from: string; amount: string; txHash: string }>;
  }> {
    const wallets = await this.repo.walletsForUser(userId);
    if (!wallets.length) throw new Error(`no wallet provisioned for user ${userId}`);

    const asset = fxAsset(currency);
    const sac = sacFor(currency);
    let remaining = toI128Stroops(amount);
    const legs: Array<{ from: string; amount: string; txHash: string }> = [];

    for (const w of wallets) {
      if (remaining <= 0n) break;
      const balance = await tokenBalance(sac, w.publicKey).catch(() => 0n);
      if (balance <= 0n) continue;
      const take = balance < remaining ? balance : remaining;
      const takeDecimal = fromI128Stroops(take);

      const txHash = await submitClassic(w.publicKey, platformSigner(), [
        Operation.payment({ destination, asset, amount: takeDecimal }),
      ]);
      legs.push({ from: w.publicKey, amount: takeDecimal, txHash });
      remaining -= take;
    }

    if (remaining > 0n) {
      throw new Error(
        `insufficient ${currency} balance: ${fromI128Stroops(remaining)} short across ${wallets.length} address(es)`,
      );
    }

    // `txHash`/`from` describe the first leg, so a single-address withdrawal —
    // still the common case — reports exactly what it always did.
    return {
      txHash: legs[0].txHash, from: legs[0].from,
      to: destination, asset: currency, amount, legs,
    };
  }

  /**
   * A party's address FOR THIS DEAL (§R10). `mayCreate` is true only before the
   * escrow exists: once the contract is deployed its buyer and seller are
   * immutable config, so minting a fresh address afterwards would have the
   * service funding one address while the contract paid another.
   */
  // Both go through `resolvePartyAddress`, which is the one place that decides
  // between a custodial wallet and an address the party derived themselves.
  // `mayCreate` is false once an escrow exists: the signer set is fixed at
  // deployment, so minting a wallet afterwards could only produce an address
  // the contract has never heard of.
  private async buyerAddress(deal: any): Promise<string> {
    if (!deal.buyerId) throw new Error('deal has no buyerId');
    return resolvePartyAddress(this.repo as any, deal.buyerId, deal.id, {
      mayCreate: !deal.escrowContractId,
    });
  }
  private async sellerAddress(deal: any): Promise<string> {
    if (!deal.sellerId) throw new Error('deal has no sellerId');
    return resolvePartyAddress(this.repo as any, deal.sellerId, deal.id, {
      mayCreate: !deal.escrowContractId,
    });
  }

  async releaseAll(dealId: string, approved?: string[]): Promise<{ txHash: string; payout: string }> {
    const deal = await this.repo.get(dealId);
    if (!deal?.escrowContractId) throw new Error('escrow not provisioned');
    const payoutCurrency = (deal.payoutCurrency as Currency) ?? 'USDC';
    const bal = await tokenBalance(sacFor(payoutCurrency), deal.escrowContractId);
    const remaining = fromI128Stroops(bal);
    const txHash = await releaseTranche(deal.escrowContractId, await this.approverSigners(deal, approved), remaining);
    return { txHash, payout: remaining };
  }

  async executeRelease(dealId: string, approved?: string[]) {
    return this.releaseAll(dealId, approved);
  }
}
