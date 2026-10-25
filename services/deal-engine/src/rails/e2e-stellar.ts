import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { chainDealId } from '../securex/actions';
import {
  Session, dealWallet, newDeal, operatorSession, register, registerKey, signStep,
} from '../securex/e2e-helpers';
import { stellarRail } from './stellar';
import { stellarOrigin } from './runtime';

/**
 * A SecureX deal funded by a real Stellar testnet payment, settled, and the
 * seller's money withdrawn back out to Stellar -- through the real routes,
 * with the running service's rails doing the watching, minting, sweeping,
 * burning and paying.
 *
 * Run ON THE HOST, against the running service:
 *
 *   tsx src/rails/e2e-stellar.ts
 *
 * Exits non-zero on any failed check.
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return ''; } catch (e) { return String((e as Error).message); }
}

async function main() {
  const cfg = securex();
  const rail = stellarRail();
  if (!cfg || !rail) throw new Error('this host has no SecureX or no Stellar rail configured');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const origin = stellarOrigin(rail);
  const stellarBalance = async (account: string) => {
    const res = await fetch(`${rail.horizonUrl}/accounts/${account}`);
    const a: any = await res.json();
    const b = a.balances?.find((x: any) => x.asset_code === rail.asset.code && x.asset_issuer === rail.asset.issuer);
    return b ? ethers.parseUnits(Number(b.balance).toFixed(decimals), decimals) : 0n;
  };

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-stellar.ts' });
  }
  const settlx = await operatorSession();
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);

  const id = await newDeal(buyer, seller);
  await registerKey(seller, sellerVault, id);
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: (await signStep(seller, sellerVault, id, 'activate')).signature });
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  console.log('deal created and accepted');

  // ---- the buyer opens a Stellar deposit for what the deal needs ---------
  const backingBefore = await cfg.sx.backing(origin);
  const treasuryBefore = await stellarBalance(rail.treasury.publicKey());
  const dep = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, {});
  check('a Stellar deposit account was opened', /^G[A-Z2-7]{55}$/.test(dep.address), dep.address);
  check('it asks for just enough that, less 0.2%, the price and fund are covered', Number(dep.net) >= 1100 && Number(dep.net) < 1100.001, `${dep.amount} -> ${dep.net}`);

  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const early = await refusal(async () => buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: (await signStep(buyer, buyerVault, id, 'activate')).signature,
    ...await (async () => { const p = await signStep(buyer, buyerVault, id, 'permit'); return { permitSignature: p.signature, permitDeadline: p.deadline }; })(),
  }));
  check('finalising before the deposit arrives is refused', /DEPOSIT_PENDING/.test(early), early.slice(0, 160));

  const paid = await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${dep.id}/devnet-pay`, {});
  console.log(`  paid on Stellar testnet: ${paid.txHash}`);
  const funded = await until('the deposit to be credited',
    () => buyer.call('GET', `/v1/deals/${id}/securex/deposits`), (f: any) => f.deposits[0]?.status === 'CREDITED');
  check('the deposit was credited to the buyer\'s deal address, less 0.2%',
    funded.deposits[0].credited === funded.deposits[0].net && Number(funded.shortfall) === 0, JSON.stringify(funded.deposits[0]));
  const minted = ethers.parseUnits(funded.deposits[0].credited, decimals);
  check('the Stellar origin now backs what was minted', (await cfg.sx.backing(origin)) - backingBefore === minted);
  await until('the sweep to the treasury', async () => (await stellarBalance(rail.treasury.publicKey())) - treasuryBefore, (d) => d === minted);
  check('the treasury holds the deposit, less the fee', true);

  // ---- finalise: funded from the deposit, no test money ------------------
  const act = await signStep(buyer, buyerVault, id, 'activate');
  const permit = await signStep(buyer, buyerVault, id, 'permit');
  await buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: permit.signature, permitDeadline: permit.deadline,
  });
  const onChain = await cfg.sx.readDeal(chainDealId(id));
  check('the deal is Active, funded from the deposit', onChain.state === 'Active', onChain.state);
  check('no test money was issued',
    (await cfg.sx.tokenBalance(buyerAddr)) === minted - onChain.total - onChain.buffer, units(await cfg.sx.tokenBalance(buyerAddr)));

  for (const [seq, executor, vault] of [[1, seller, sellerVault], [2, buyer, buyerVault]] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await settlx.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: (await signStep(executor, vault, id, `release-${seq}`)).signature });
  }
  check('the deal settled', (await cfg.sx.readDeal(chainDealId(id))).state === 'Settled');

  // ---- the seller withdraws the price to Stellar --------------------------
  const sellerW = await seller.call('GET', `/v1/deals/${id}/securex/withdrawals`);
  check('the seller holds the price', sellerW.balance === units(onChain.total), sellerW.balance);
  const { account: dest } = await seller.call('POST', '/v1/rails/stellar/test-account', {});
  const amount = sellerW.balance;

  const sellerWallet = await dealWallet(sellerVault, id);
  const signWithdrawal = async (s: Session, w: ethers.Wallet, amt: string, to: string) => {
    const t = await s.call('GET', `/v1/deals/${id}/securex/withdrawals/sign?amount=${amt}&destination=${to}`);
    return {
      amount: amt, destination: to, permitDeadline: t.permitDeadline,
      permitSignature: await w.signTypedData(t.permit.domain, t.permit.types, t.permit.value),
      intentSignature: await w.signTypedData(t.intent.domain, t.intent.types, t.intent.value),
    };
  };

  const forged = await signWithdrawal(seller, ethers.Wallet.createRandom() as unknown as ethers.Wallet, amount, dest);
  check('a withdrawal signed with another key is refused',
    /SIGNATURE_INVALID/.test(await refusal(() => seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, forged))));
  const elsewhere = { ...(await signWithdrawal(seller, sellerWallet, amount, dest)), destination: rail.treasury.publicKey() };
  check('a signed withdrawal cannot be sent somewhere else',
    /SIGNATURE_INVALID/.test(await refusal(() => seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, elsewhere))));
  check('a withdrawal above the balance is refused',
    /holds/.test(await refusal(() => seller.call('GET', `/v1/deals/${id}/securex/withdrawals/sign?amount=999999&destination=${dest}`))));

  const feeBefore = await stellarBalance(rail.feeAccount);
  await seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, await signWithdrawal(seller, sellerWallet, amount, dest));
  const done = await until('the withdrawal to be paid',
    () => seller.call('GET', `/v1/deals/${id}/securex/withdrawals`), (r: any) => ['PAID', 'FAILED'].includes(r.withdrawals[0]?.status));
  const w = done.withdrawals[0];
  check('the withdrawal was paid', w.status === 'PAID', `${w.status} ${w.error ?? ''}`);
  check('the seller\'s SecureX balance was burned', done.balance === '0.0', done.balance);
  check('the destination received the price less 0.2%', units(await stellarBalance(dest)) === w.net, `${units(await stellarBalance(dest))} vs ${w.net}`);
  check('the fee account received the 0.2%', units((await stellarBalance(rail.feeAccount)) - feeBefore) === w.fee);
  check('the Stellar origin no longer backs the burned amount',
    (await cfg.sx.backing(origin)) - backingBefore === minted - ethers.parseUnits(w.amount, decimals));
  console.log(`  payout: https://stellar.expert/explorer/testnet/tx/${w.payTx}`);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
