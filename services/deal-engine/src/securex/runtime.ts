import { ethers } from 'ethers';
import { makeProvider, type Securex } from '@settlx/securex';
import { hotWallet, transferFromHotRecorded, transferStanding, walletPaidIn } from '../accounts/hot-wallet';
import { credit, debit, entryAmount, entryTransfer, recordEntryTransfer, type LedgerGuard } from '../accounts/ledger';
import { securex } from '../securex.service';
import type { DealRepository } from '../deal.repository';
import { dealTokenOf } from '../fiat/banks';
import { btcMirrorOn } from '../rails/rail-of';
import { fundDealFromAccount } from '../accounts/deal-fund';
import { disburseLoan, loanStillToPayIn } from '../loans/disburse';
import { liveDisburseDeps } from '../loans/live';
import { displayToBase, type SecurexEnv } from './actions';
import { keyAddress, platformAddress, platformPqCommitments, platformPqKey, platformSigner, platformSign, type PartyKey } from './seats';
import { hybridSetting, pqVerifierSetting, securexPqOf, type DealPq } from './pq-deal';
import { SecurexSettlement, type SettlementDeal, type SettlementDeps, type TopUpAccount } from './settlement';
import { topUpRef } from './top-up';
import { riderMismatchAlarm, riderPlanOf } from '../b2b/rider';

/**
 * The live wiring for SecureX settlement: the deployment's chain client and
 * keys, the repository's stored keys and signatures. One place, so the
 * server's approval checks and the orchestrator's settlement steps build the
 * same messages from the same configuration.
 */

/**
 * The chain client in a mirror token: the deployment's USDC mirror when no
 * token is named (a crypto deal in USD), otherwise a view of the same client in that
 * token, sharing its provider and its one registrar nonce counter.
 */
export function securexClient(token?: string | null): Securex {
  const cfg = securex();
  if (!cfg) throw new Error('this deployment has no SecureX configuration');
  return token ? cfg.sx.withToken(token) : cfg.sx;
}

let reader: ethers.JsonRpcProvider | undefined;

/**
 * A read-only view of the chain, for what became of a transaction (an
 * inspection fee charge left unconfirmed). One per process: every live
 * provider polls the node on a timer.
 */
export function securexReader(): ethers.JsonRpcProvider {
  const cfg = securex();
  const rpc = process.env.SECUREX_RPC;
  if (!cfg || !rpc) throw new Error('this deployment has no SecureX configuration');
  return (reader ??= makeProvider(rpc, cfg.chainId));
}

export async function securexEnv(token?: string | null): Promise<SecurexEnv> {
  const cfg = securex();
  if (!cfg) throw new Error('this deployment has no SecureX configuration');
  const sx = securexClient(token);
  return {
    chainId: await sx.chainId(),
    escrow: cfg.escrow,
    decimals: await sx.tokenDecimals(),
    platform: platformAddress(),
    permitPayload: (owner, value, deadline) => sx.permitDigest(owner, value, deadline),
  };
}

/** A deal's mirror token: null for a crypto deal in USD (the USDC mirror), mBTC for a BTC one, its currency's token for a fiat one. */
export async function dealToken(
  repo: DealRepository, deal: { rail?: string | null; currency?: string | null; privacy?: string | null; chain?: string | null },
): Promise<string | null> {
  return dealTokenOf(deal, async (c) => (await repo.fiatCurrency(c))?.token ?? null, btcMirrorOn);
}

export function dealKeyLookup(repo: DealRepository) {
  return async (userId: string, dealId: string): Promise<string | null> =>
    keyAddress((await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any);
}

/**
 * `overrides` replaces some of the live wiring for one use: the inspection
 * fee's charge (inspections/securex-fund.ts) pays with the one buyer
 * signature it checked, and through a client that marks the hand-off.
 */
export function securexSettlement(
  repo: DealRepository, token?: string | null, overrides: Partial<SettlementDeps> = {},
): SecurexSettlement {
  return new SecurexSettlement({
    sx: securexClient(token),
    env: () => securexEnv(token),
    dealKey: dealKeyLookup(repo),
    signatures: (dealId, action) => repo.partySignatures(dealId, action),
    platform: platformSigner,
    milestones: async (dealId) => (await repo.listMilestones(dealId)).map((m: any) => ({ id: m.id, seq: m.seq, pct: m.pct })),
    depositOpened: async (dealId) => (await repo.dealDeposits(dealId)).length > 0,
    // The company's account pays, when this deployment has accounts. Never
    // for a deal in a currency's token: a fiat or a BTC deal is public, and a
    // public deal is never funded from an account.
    fundFromAccount: !token && hotWallet() ? async (deal, buyerAddress, missing) => {
      const hw = hotWallet()!;
      const { decimals } = await securexEnv();
      // Debited once per deal (the ref is the deal); the transfer is written on
      // that debit before it is broadcast, so a retry after a crash resolves it
      // first and sends the very amount debited at most once (accounts/deal-fund.ts).
      await fundDealFromAccount({
        debited: async () => {
          const stored = await entryAmount('DEAL_FUND', deal.id);
          return stored === null ? null : displayToBase(stored.replace(/^-/, ''), decimals);
        },
        debit: (amount) => debitBuyer(deal, 'DEAL_FUND', deal.id, amount),
        sent: () => entryTransfer('DEAL_FUND', deal.id),
        paid: (tx) => walletPaidIn(hw, tx, buyerAddress),
        standing: (s) => transferStanding(hw, s),
        record: (s, previous) => recordEntryTransfer('DEAL_FUND', deal.id, s, previous),
        transfer: async (amount, record) => { await transferFromHotRecorded(hw, buyerAddress, amount, record); },
        pause: (ms) => new Promise((r) => setTimeout(r, ms)),
        format: (amount) => ethers.formatUnits(amount, decimals),
      }, missing);
    } : undefined,
    topUpAccount: !token && hotWallet() ? topUpAccount(repo) : undefined,
    // A USD crypto deal's loan is paid in from the lender wallet (loans/); a fiat or BTC deal is never financed. A
    // back-to-back purchase with a loan on it is refused there (it holds no money).
    loanToPayIn: !token ? (deal, buyer) => loanStillToPayIn(liveDisburseDeps(repo), deal.id, buyer) : undefined,
    disburseLoan: !token ? async (deal, buyer, short) => { await disburseLoan(liveDisburseDeps(repo), deal.id, buyer, short); } : undefined,
    // A linked sale's rider, rebuilt as acceptance built it (server.ts riderTableOf) and checked against the
    // trader's stored signature (b2b/rider.ts).
    riderPlan: (deal) => riderPlanOf({
      liveLink: (id) => repo.liveLinkOfSale(id),
      purchaseMilestones: async (id) => (await repo.listMilestones(id)).map((m: any) => ({ seq: m.seq, trancheAmount: m.trancheAmount })),
      collectionAddress: () => hotWallet()?.address ?? null,
      env: () => securexEnv(token),
      // The DUE rows' decimals (server.ts supplierRowDecimals): the USDC mirror's.
      dueRowDecimals: () => securexClient().tokenDecimals(),
      signature: async (id) => (await repo.partySignatures(id, 'rider')).SELLER?.signature ?? null,
      sellerAddress: async () => (deal.sellerId ? dealKeyLookup(repo)(deal.sellerId, deal.id) : null),
      sellerPqKey: async () => (deal.sellerId ? (await dealPartyKey(repo)(deal.sellerId, deal.id))?.pqPublicKey ?? null : null),
      hybrid: async () => (await dealPqLive(repo)(await repo.get(deal.id) as any)) !== null,
    }, deal),
    // On the platform log (dealId null): the sale's own history is its end buyer's to read, and the rider's
    // transaction carries the supplier's amounts.
    riderSet: (deal, txHash) => repo.recordAudit(null, 'system', 'B2B_RIDER_SET', { saleDealId: deal.id, txHash }),
    riderMismatch: (deal, reason) => riderMismatchAlarm(repo)(deal.id, reason),
    dealPq: async (deal) => dealPqLive(repo)((await repo.get(deal.id)) as any),
    partyKey: dealPartyKey(repo),
    platformSign,
    platformPqPublicKey: () => platformPqKey().publicKey,
    platformPqCommitments,
    // Whatever the switch: a deal already hybrid is still checked and funded with SECUREX_HYBRID unset.
    pqVerifier: pqVerifierSetting,
    pqBindingMismatch: (deal, reason) => repo.recordAudit(deal.id, 'system', 'SECUREX_PQ_BINDING_MISMATCH', { reason }),
    ...overrides,
  });
}

async function debitBuyer(
  deal: SettlementDeal, kind: 'DEAL_FUND' | 'DEAL_TOPUP', ref: string, amount: bigint, guard?: LedgerGuard,
): Promise<void> {
  if (!deal.buyerId) throw new Error('the deal has no buyer');
  const env = await securexEnv();
  await debit({ userId: deal.buyerId, kind, amount: ethers.formatUnits(amount, env.decimals), ref, dealId: deal.id }, guard);
}

/**
 * The buyer's account paying for a top-up: the ledger under the top-up's
 * reference, and hot-wallet transfers written on its row before they are
 * broadcast (fund_top_ups.hot_transfers), each read back from the chain.
 * Every write checks the caller's hold on the row in the same statement or
 * transaction (deal.repository.ts lockFundTopUpHold, recordFundTopUpTransfer).
 */
function topUpAccount(repo: DealRepository): TopUpAccount {
  return {
    debited: async (deal, seq) => {
      const stored = await entryAmount('DEAL_TOPUP', topUpRef(deal.id, seq));
      if (stored === null) return 0n;
      return displayToBase(stored.replace(/^-/, ''), (await securexEnv()).decimals);
    },
    debit: (deal, seq, amount, hold) =>
      debitBuyer(deal, 'DEAL_TOPUP', topUpRef(deal.id, seq), amount, (tx) => repo.lockFundTopUpHold(tx, hold)),
    transfers: async (deal, seq) => {
      const hw = hotWallet()!;
      const sent = await repo.fundTopUpTransfers(deal.id, seq);
      return Promise.all(sent.map(async (s) => ({ amount: BigInt(s.amount), standing: await transferStanding(hw, s) })));
    },
    transfer: async (_deal, _seq, to, amount, hold) => {
      await transferFromHotRecorded(hotWallet()!, to, amount, (s) =>
        repo.recordFundTopUpTransfer(hold, { ...s, amount: amount.toString() }));
    },
    reverse: async (deal, seq, amount, hold) => {
      if (!deal.buyerId) throw new Error('the deal has no buyer');
      const env = await securexEnv();
      await credit({
        userId: deal.buyerId, kind: 'DEAL_TOPUP_REVERSED', amount: ethers.formatUnits(amount, env.decimals),
        ref: topUpRef(deal.id, seq), dealId: deal.id,
      }, (tx) => repo.lockFundTopUpHold(tx, hold));
    },
  };
}

/** A party's registered keys on a deal: its address and, when registered, its ML-DSA-65 public key. */
export function dealPartyKey(repo: DealRepository) {
  return async (userId: string, dealId: string): Promise<PartyKey | null> => {
    const jwk = (await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any;
    const address = keyAddress(jwk);
    return address ? { address, pqPublicKey: jwk?.pq?.publicKey ?? null } : null;
  };
}

/**
 * The live per-deal decision (pq-deal.ts), stored in the deal's context first-writer-wins
 * (repo.setSecurexPqOnce); a deal whose escrow exists and holds no decision is decided from the escrow's binding.
 */
export function dealPqLive(repo: DealRepository) {
  return (deal: { id: string; buyerId: string | null; sellerId: string | null; escrowContractId?: string | null; context?: any }): Promise<DealPq> =>
    securexPqOf({
      hybridOn: () => hybridSetting() !== null,
      keyOf: async (userId, dealId) => ((await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any) ?? null,
      // The binding is the escrow's, whatever the deal's token: the default client reads it.
      chainBinding: (escrowContractId) => securexClient().pqBindingOf(escrowContractId),
      save: (dealId, pq) => repo.setSecurexPqOnce(dealId, pq),
    }, deal);
}
