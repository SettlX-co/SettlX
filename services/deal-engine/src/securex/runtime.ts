import { ethers } from 'ethers';
import { makeProvider, type Securex } from '@settlx/securex';
import { hotWallet, transferFromHot } from '../accounts/hot-wallet';
import { debit } from '../accounts/ledger';
import { securex } from '../securex.service';
import type { DealRepository } from '../deal.repository';
import { getMission } from '../controller.service';
import { dealTokenOf } from '../fiat/banks';
import type { SecurexEnv } from './actions';
import { keyAddress, platformAddress, platformSigner } from './seats';
import { SecurexSettlement, type SettlementDeps } from './settlement';

/**
 * The live wiring for SecureX settlement: the deployment's chain client and
 * keys, the repository's stored keys and signatures. One place, so the
 * server's approval checks and the orchestrator's settlement steps build the
 * same messages from the same configuration.
 */

/**
 * The chain client in a mirror token: the deployment's USDC mirror when no
 * token is named (a crypto deal), otherwise a view of the same client in that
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

/** A deal's mirror token: null for a crypto deal (the USDC mirror), its currency's token for a fiat one. */
export async function dealToken(
  repo: DealRepository, deal: { rail?: string | null; currency?: string | null },
): Promise<string | null> {
  return dealTokenOf(deal, async (c) => (await repo.fiatCurrency(c))?.token ?? null);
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
    // for a deal in a currency's token: a fiat deal is public, and a public
    // deal is never funded from an account.
    fundFromAccount: !token && hotWallet() ? async (deal, buyerAddress, missing) => {
      const hw = hotWallet()!;
      const env = await securexEnv();
      if (!deal.buyerId) throw new Error('the deal has no buyer');
      // Debited once per deal (the ref is the deal); a retry after a crash
      // finds the debit done and only completes the transfer.
      await debit({ userId: deal.buyerId, kind: 'DEAL_FUND', amount: ethers.formatUnits(missing, env.decimals), ref: deal.id, dealId: deal.id });
      await transferFromHot(hw, buyerAddress, missing);
    } : undefined,
    ...overrides,
  });
}

/** The milestone an inspection mission belongs to, for charging its fee. */
export async function missionSeq(repo: DealRepository, dealId: string, missionId: string): Promise<number> {
  const mission = await getMission(missionId);
  if (!mission) throw new Error('inspection mission not found');
  const m = (await repo.listMilestones(dealId)).find((x: any) => x.id === mission.milestoneId);
  if (!m) throw new Error('the mission\'s milestone is not on this deal');
  return m.seq;
}
