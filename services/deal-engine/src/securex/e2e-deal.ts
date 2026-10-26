import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { DealRepository } from '../deal.repository';
import { newDeal, operatorSession, register, registerKey, signStep } from './e2e-helpers';
import { securex } from '../securex.service';
import { platformAddress } from './seats';
import { chainDealId } from './actions';

/**
 * One SettlX deal settled on SecureX, end to end, through the real HTTP
 * routes -- and a second one refunded.
 *
 * Run ON THE HOST, against the running service:
 *
 *   tsx src/securex/e2e-deal.ts
 *
 * Two throwaway customers register, have their KYC approved the way
 * `kyc:approve` does it, and act as buyer and seller. Their deal keys are
 * derived exactly as the browser derives them -- HKDF from a vault secret --
 * from secrets this script makes up and forgets. The SettlX seat acts
 * through a session minted with the service's own signing secret, which is
 * why this runs on the host and nowhere else: it needs no one's password.
 *
 * Each money step is ordered so that the approval which EXECUTES it comes
 * from a customer. Customers here have no passkey, so the service's
 * step-up ceremony (passkey holders only, under grace) does not apply to
 * them; an operator's executing approval would need a passkey at the
 * keyboard.
 *
 * Exits non-zero on any failed check.
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};


async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-deal.ts' });
  }
  const settlx = await operatorSession();
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);
  console.log('two customers registered and verified');

  // ---- deal 1: created, accepted, funded, two milestones released ---------
  const id = await newDeal(buyer, seller);
  // The buyer's company account funds the deal: test money into it first (never straight to a deal).
  await buyer.call('POST', '/v1/account/devnet-topup', {});
  check('the deal settles on SecureX', (await repo.get(id))!.settlementChain === 'securex');

  const sellerAddr = await registerKey(seller, sellerVault, id);
  const sAct = await signStep(seller, sellerVault, id, 'activate');
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: sAct.signature });
  check('the seller accepted, signing activation', (await repo.get(id))!.state === 'ACCEPTED');

  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  const bAct = await signStep(buyer, buyerVault, id, 'activate');
  const bPermit = await signStep(buyer, buyerVault, id, 'permit');
  await buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: bAct.signature, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
  });
  const chainId = chainDealId(id);
  const onChain = await cfg.sx.readDeal(chainId);
  check('the escrow holds the deal, Active', onChain.state === 'Active', onChain.state);
  check('with the parties\' own deal addresses', onChain.buyer === buyerAddr && onChain.seller === sellerAddr);
  const rpc = new ethers.JsonRpcProvider(process.env.SECUREX_RPC);
  check('neither party sent a transaction',
    (await rpc.getTransactionCount(buyerAddr)) === 0 && (await rpc.getTransactionCount(sellerAddr)) === 0);
  const platformBefore = await cfg.sx.tokenBalance(platformAddress());
  check('SettlX\'s fee was paid out of the fund at activation', onChain.bufferSpent === onChain.fee, `${units(onChain.bufferSpent)} vs ${units(onChain.fee)}`);
  check('the deal is ACTIVE in SettlX', (await repo.get(id))!.state === 'ACTIVE');

  for (const [seq, proposer, executor, vault, who] of [
    [1, settlx, seller, sellerVault, 'seller'],
    [2, settlx, buyer, buyerVault, 'buyer'],
  ] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await proposer.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    const sig = await signStep(executor, vault, id, `release-${seq}`);
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: sig.signature });
    console.log(`  milestone ${seq} released by SettlX + ${who}`);
  }

  const done = await cfg.sx.readDeal(chainId);
  check('the escrow settled the deal', done.state === 'Settled', done.state);
  check('the seller received the full price', (await cfg.sx.tokenBalance(sellerAddr)) === done.total, units(await cfg.sx.tokenBalance(sellerAddr)));
  check('the buyer got back the fund less the fee', (await cfg.sx.tokenBalance(buyerAddr)) === done.buffer - done.fee, units(await cfg.sx.tokenBalance(buyerAddr)));
  check('SettlX holds its fee', (await cfg.sx.tokenBalance(platformAddress())) >= done.fee && platformBefore >= done.fee);
  check('the deal is COMPLETED in SettlX', ['COMPLETED', 'RELEASED', 'SETTLED'].includes((await repo.get(id))!.state), (await repo.get(id))!.state);

  // ---- deal 2: funded, then refunded by SettlX + buyer -------------------
  const id2 = await newDeal(buyer, seller);
  await registerKey(seller, sellerVault, id2);
  await seller.call('POST', `/v1/deals/${id2}/accept`, { signature: (await signStep(seller, sellerVault, id2, 'activate')).signature });
  await settlx.call('POST', `/v1/deals/${id2}/finalise/propose`, {});
  const buyer2 = await registerKey(buyer, buyerVault, id2);
  const a2 = await signStep(buyer, buyerVault, id2, 'activate');
  const p2 = await signStep(buyer, buyerVault, id2, 'permit');
  await buyer.call('POST', `/v1/deals/${id2}/finalise/cosign`, { activateSignature: a2.signature, permitSignature: p2.signature, permitDeadline: p2.deadline });
  await settlx.call('POST', `/v1/deals/${id2}/refund/propose`, {});
  await buyer.call('POST', `/v1/deals/${id2}/refund/cosign`, { signature: (await signStep(buyer, buyerVault, id2, 'refund')).signature });
  const r2 = await cfg.sx.readDeal(chainDealId(id2));
  check('the second deal was refunded', r2.state === 'Refunded', r2.state);
  check('the buyer got everything back but the fee', (await cfg.sx.tokenBalance(buyer2)) === r2.total + r2.buffer - r2.fee, units(await cfg.sx.tokenBalance(buyer2)));

  // ---- what must be refused --------------------------------------------
  let refused = '';
  try { await buyer.call('POST', `/v1/deals/${id2}/refund/timelock`, {}); } catch (e) { refused = String((e as Error).message); }
  check('the buyer\'s timelock refund is refused on SecureX', /NO_UNILATERAL_REFUND/.test(refused), refused.slice(0, 120));
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
