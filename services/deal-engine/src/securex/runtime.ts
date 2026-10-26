import { ethers } from 'ethers';
import { hotWallet, transferFromHot } from '../accounts/hot-wallet';
import { debit } from '../accounts/ledger';
import { securex } from '../securex.service';
import type { DealRepository } from '../deal.repository';
import { getMission } from '../controller.service';
import type { SecurexEnv } from './actions';
import { keyAddress, platformAddress, platformSigner } from './seats';
import { SecurexSettlement } from './settlement';

/**
 * The live wiring for SecureX settlement: the deployment's chain client and
 * keys, the repository's stored keys and signatures. One place, so the
 * server's approval checks and the orchestrator's settlement steps build the
 * same messages from the same configuration.
 */

export async function securexEnv(): Promise<SecurexEnv> {
  const cfg = securex();
  if (!cfg) throw new Error('this deployment has no SecureX configuration');
  return {
    chainId: await cfg.sx.chainId(),
    escrow: cfg.escrow,
    decimals: await cfg.sx.tokenDecimals(),
    platform: platformAddress(),
    permitPayload: (owner, value, deadline) => cfg.sx.permitDigest(owner, value, deadline),
  };
}

export function dealKeyLookup(repo: DealRepository) {
  return async (userId: string, dealId: string): Promise<string | null> =>
    keyAddress((await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any);
}

export function securexSettlement(repo: DealRepository): SecurexSettlement {
  const cfg = securex();
  if (!cfg) throw new Error('this deployment has no SecureX configuration');
  return new SecurexSettlement({
    sx: cfg.sx,
    env: securexEnv,
    dealKey: dealKeyLookup(repo),
    signatures: (dealId, action) => repo.partySignatures(dealId, action),
    platform: platformSigner,
    milestones: async (dealId) => (await repo.listMilestones(dealId)).map((m: any) => ({ id: m.id, seq: m.seq, pct: m.pct })),
    depositOpened: async (dealId) => (await repo.dealDeposits(dealId)).length > 0,
    // The company's account pays, when this deployment has accounts.
    fundFromAccount: hotWallet() ? async (deal, buyerAddress, missing) => {
      const hw = hotWallet()!;
      const env = await securexEnv();
      if (!deal.buyerId) throw new Error('the deal has no buyer');
      // Debited once per deal (the ref is the deal); a retry after a crash
      // finds the debit done and only completes the transfer.
      await debit({ userId: deal.buyerId, kind: 'DEAL_FUND', amount: ethers.formatUnits(missing, env.decimals), ref: deal.id, dealId: deal.id });
      await transferFromHot(hw, buyerAddress, missing);
    } : undefined,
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
