import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { chainDealId } from '../securex/actions';
import {
  Session, dealWallet, newDeal, operatorSession, register, registerKey, signStep,
} from '../securex/e2e-helpers';
import { stellarRail } from '../rails/stellar';
import { sepoliaRail } from '../rails/sepolia';
import { sepoliaOrigin, stellarOrigin, type Network } from '../rails/runtime';
import { hotWallet, hotBalance } from './hot-wallet';

/**
 * Company accounts end to end, on the running service, through the real
 * routes (docs/superpowers/plans/2026-10-27-securex-accounts.md):
 *
 *   money in on a chain -> the buyer's account -> a deal funded from it ->
 *   released -> the seller's account credited by itself -> taken out to two
 *   wallets on the chain -> and the global map still reconciles.
 *
 *   tsx src/accounts/e2e-accounts.ts stellar-testnet
 *   tsx src/accounts/e2e-accounts.ts ethereum-sepolia
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};
async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 600_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return ''; } catch (e) { return String((e as Error).message); }
}

/** What the browser does once per deal address: let payouts return to the account. */
async function signReturnPermit(s: Session, vault: Uint8Array, dealId: string) {
  const r = await s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  if (!r.needed) return;
  const w = await dealWallet(vault, dealId);
  const sig = await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value);
  await s.call('POST', `/v1/deals/${dealId}/securex/return-permit`, { signature: sig, deadline: r.deadline });
}

async function destinationsFor(network: Network, s: Session): Promise<[string, string]> {
  if (network === 'stellar-testnet') {
    const a = (await s.call('POST', '/v1/rails/stellar/test-account', {})).account;
    const b = (await s.call('POST', '/v1/rails/stellar/test-account', {})).account;
    return [a, b];
  }
  return [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
}

async function paidTo(network: Network, who: string, decimals: number): Promise<bigint> {
  if (network === 'stellar-testnet') {
    const rail = stellarRail()!;
    const a: any = await (await fetch(`${rail.horizonUrl}/accounts/${who}`)).json();
    const b = a.balances?.find((x: any) => x.asset_code === rail.asset.code && x.asset_issuer === rail.asset.issuer);
    return b ? ethers.parseUnits(Number(b.balance).toFixed(decimals), decimals) : 0n;
  }
  return (await sepoliaRail()!.token.balanceOf(who)) as bigint;
}

async function main() {
  const network = (process.argv[2] ?? 'stellar-testnet') as Network;
  const cfg = securex();
  const hw = hotWallet();
  if (!cfg || !hw) throw new Error('this host has no SecureX accounts (SECUREX_HOT_WALLET_KEY)');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  console.log(`rail: ${network}`);

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-accounts.ts' });
  }
  const settlx = await operatorSession();

  // ---- money in: a deposit address on the chain, credited to the account -----
  const origin = network === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!);
  const originBefore = await cfg.sx.backing(origin);
  const hotBefore = await hotBalance(hw);
  const dep = await buyer.call('POST', '/v1/account/deposits', { network, amount: '1110' });
  check('a deposit address was opened on the chosen chain', dep.network === network && !!dep.address, JSON.stringify(dep));
  const paid = await buyer.call('POST', `/v1/account/deposits/${dep.id}/devnet-pay`, {});
  console.log(`  paid on ${network}: ${paid.txHash}`);
  const afterIn = await until('the deposit to reach the account', () => buyer.call('GET', '/v1/account'), (a: any) => Number(a.balance) > 0);
  const net = ethers.parseUnits('1110', decimals) * 998n / 1000n;
  check('the account is credited the deposit less 0.2%', afterIn.balance === units(net) || Number(afterIn.balance) === Number(units(net)), afterIn.balance);
  check('it shows as brought in', afterIn.entries.some((e: any) => e.kind === 'DEPOSIT' && e.network === network));
  check('the minted money is in the platform hot wallet, not on any deal', (await hotBalance(hw)) - hotBefore === net, units((await hotBalance(hw)) - hotBefore));

  // ---- a deal, funded from the account ----------------------------------------
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);
  const id = await newDeal(buyer, seller);
  await registerKey(seller, sellerVault, id);
  await signReturnPermit(seller, sellerVault, id);
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: (await signStep(seller, sellerVault, id, 'activate')).signature });
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  await signReturnPermit(buyer, buyerVault, id);
  check('both deal addresses let payouts return to their accounts',
    !(await buyer.call('GET', `/v1/deals/${id}/securex/return-permit`)).needed && !(await seller.call('GET', `/v1/deals/${id}/securex/return-permit`)).needed);

  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const act = await signStep(buyer, buyerVault, id, 'activate');
  const permit = await signStep(buyer, buyerVault, id, 'permit');
  await buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: permit.signature, permitDeadline: permit.deadline,
  });
  const onChain = await cfg.sx.readDeal(chainDealId(id));
  check('the deal is Active, funded from the buyer\'s account', onChain.state === 'Active', onChain.state);
  const afterFund = await buyer.call('GET', '/v1/account');
  const toFund = onChain.total + onChain.buffer;
  check('the account was debited the price and the fund', ethers.parseUnits(afterFund.balance, decimals) === net - toFund, afterFund.balance);
  check('the deal address keeps nothing', (await cfg.sx.tokenBalance(buyerAddr)) === 0n);

  for (const [seq, executor, vault] of [[1, seller, sellerVault], [2, buyer, buyerVault]] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await settlx.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: (await signStep(executor, vault, id, `release-${seq}`)).signature });
  }
  check('the deal settled', (await cfg.sx.readDeal(chainDealId(id))).state === 'Settled');

  // ---- payouts come back to the accounts by themselves ------------------------
  const sellerAcct = await until('the price to reach the seller\'s account', () => seller.call('GET', '/v1/account'),
    (a: any) => ethers.parseUnits(a.balance, decimals) === onChain.total);
  check('the seller\'s account holds the price', true, sellerAcct.balance);
  const returned = sellerAcct.entries.filter((e: any) => e.kind === 'DEAL_RETURN' && e.deal?.id === id);
  check('as payouts from the deal', returned.length >= 1
    && returned.reduce((t: bigint, e: any) => t + ethers.parseUnits(e.amount, decimals), 0n) === onChain.total, JSON.stringify(returned.map((e: any) => e.amount)));
  const fee = onChain.fee;
  const buyerAcct = await until('the unused fund to reach the buyer\'s account', () => buyer.call('GET', '/v1/account'),
    (a: any) => ethers.parseUnits(a.balance, decimals) === net - toFund + (onChain.buffer - fee));
  check('the buyer\'s account got the unused fund back', true, buyerAcct.balance);
  await until('the deal addresses to close', async () => (await repo.openSecurexDealKeys()).filter((k) => k.deal_id === id).length, (n) => n === 0, 120_000);
  check('both deal addresses are closed', true);

  // ---- money out: split over two wallets on the chain -------------------------
  const [a, b] = await destinationsFor(network, seller);
  const legs = [
    { network, destination: a, amount: '600' },
    { network, destination: b, amount: units(onChain.total - ethers.parseUnits('600', decimals)) },
  ];
  const tooMuch = await refusal(() => seller.call('POST', '/v1/account/withdrawals', { legs: [{ network, destination: a, amount: '5000' }] }));
  check('taking out more than the account holds is refused', tooMuch.length > 0, tooMuch.slice(0, 120));
  const out = await seller.call('POST', '/v1/account/withdrawals', { legs });
  check('the withdrawal was accepted, one per wallet', out.ids?.length === 2, JSON.stringify(out));
  check('the account is debited at once', Number((await seller.call('GET', '/v1/account')).balance) === 0);
  const done = await until('both legs to be paid', () => seller.call('GET', '/v1/account'),
    (x: any) => x.withdrawals.filter((w: any) => out.ids.includes(w.id)).every((w: any) => w.status === 'PAID' || w.status === 'FAILED'));
  const ws = done.withdrawals.filter((w: any) => out.ids.includes(w.id));
  check('both legs were paid', ws.every((w: any) => w.status === 'PAID'), JSON.stringify(ws.map((w: any) => [w.status, w.error])));
  for (const w of ws) {
    check(`${w.destination.slice(0, 8)}… received its part less 0.2%`, units(await paidTo(network, w.destination, decimals)) === w.net || Number(units(await paidTo(network, w.destination, decimals))) === Number(w.net));
  }

  // ---- and everything still adds up -------------------------------------------
  const map = await settlx.call('GET', '/v1/rails/map');
  const originNow = await cfg.sx.backing(origin);
  check("this run's money in and out moved the chain's backing by exactly what was minted and burned",
    originNow - originBefore === net - onChain.total, `${units(originBefore)} -> ${units(originNow)}`);
  if (!map.checks.everythingMintedIsBacked) {
    console.log(`  note: ${map.securex.mintedOutsideIssuer} on SecureX was minted outside the Issuer (the devnet faucet)`);
  }
  check('the hot wallet holds exactly what company accounts add up to', map.checks.hotWalletEqualsAccounts, map.checks.hotWalletMinusAccounts);
  console.log('\nMAP');
  for (const c of map.chains) console.log(`  ${c.network}: deposit addresses ${c.inDepositAddresses}, hot ${c.hot}, vaults ${c.inVaults}, owed ${c.owed}, minted ${c.mintedOnSecurex}`);
  console.log(`  securex: minted ${map.securex.minted}, hot ${map.securex.hotWallet.balance}, accounts ${map.securex.companyAccounts}, escrow ${map.securex.inEscrow}, deal addresses ${map.securex.onDealAddresses}`);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
