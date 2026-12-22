import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { chainDealId } from '../securex/actions';
import {
  Session, dealWallet, newDeal, operatorSession, register, registerKey, signEscrow, signStep,
} from '../securex/e2e-helpers';
import { stellarRail } from './stellar';
import { sepoliaRail } from './sepolia';
import { sepoliaOrigin, stellarOrigin, type Network } from './runtime';
import { reserveDrivers } from './reserves';
import { readCompliance } from '../compliance/record';

/**
 * A SecureX deal funded by a real deposit on a test network, settled, and the
 * seller's money withdrawn back out to that network -- through the real
 * routes, with the running service's rails doing the watching, minting,
 * sweeping, burning and paying.
 *
 * Run ON THE HOST, against the running service, once per rail:
 *
 *   tsx src/rails/e2e-rails.ts stellar-testnet
 *   tsx src/rails/e2e-rails.ts ethereum-sepolia
 *
 * Exits non-zero on any failed check.
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 300_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 4000));
  }
}

async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return ''; } catch (e) { return String((e as Error).message); }
}

/** What differs between the rails, as far as checking them goes. */
interface RailView {
  origin: string;
  /** Where swept deposits end up: the hot wallet and every vault the reserves are spread over. */
  treasuryBalance(): Promise<bigint>;
  feeBalance(): Promise<bigint>;
  balanceOf(account: string): Promise<bigint>;
  /** A fresh place to withdraw to. */
  newDestination(seller: Session): Promise<string>;
  /** Somewhere else, to prove a signed withdrawal cannot be redirected. */
  elsewhere: string;
}

/**
 * What the rail holds in all its vaults (rails/reserves), the ones the engine cannot move included: deposits
 * may already have been parked there, and this is a devnet check of where they went, not a reserve figure.
 */
async function inVaults(network: Network, decimals: number): Promise<bigint> {
  const driver = reserveDrivers(decimals).find((d) => d.network === network);
  if (!driver) return 0n;
  const rows = (await new DealRepository().railVaults(network)).filter((v) => v.status !== 'RETIRED');
  return (await Promise.all(rows.map((v) => driver.vaultBalance(v.address)))).reduce((t, b) => t + b, 0n);
}

async function railView(network: Network, decimals: number): Promise<RailView> {
  if (network === 'stellar-testnet') {
    const rail = stellarRail()!;
    const bal = async (account: string) => {
      const a: any = await (await fetch(`${rail.horizonUrl}/accounts/${account}`)).json();
      const b = a.balances?.find((x: any) => x.asset_code === rail.asset.code && x.asset_issuer === rail.asset.issuer);
      return b ? ethers.parseUnits(Number(b.balance).toFixed(decimals), decimals) : 0n;
    };
    return {
      origin: stellarOrigin(rail),
      treasuryBalance: async () => (await bal(rail.treasury.publicKey())) + (await inVaults(network, decimals)),
      feeBalance: () => bal(rail.feeAccount),
      balanceOf: bal,
      newDestination: async (s) => (await s.call('POST', '/v1/rails/stellar/test-account', {})).account,
      elsewhere: rail.treasury.publicKey(),
    };
  }
  const rail = sepoliaRail()!;
  const tokenBal = async (who: string) => (await rail.token.balanceOf(who)) as bigint;
  const treasury = process.env.RAILS_SEPOLIA_TREASURY!;
  const feeVault = process.env.RAILS_SEPOLIA_FEE_VAULT!;
  return {
    origin: sepoliaOrigin(rail),
    treasuryBalance: async () => (await tokenBal(treasury)) + (await inVaults(network, decimals))
      + ((await sepoliaRail()!.token.balanceOf(await sepoliaRail()!.escrow.getAddress())) as bigint),
    feeBalance: () => tokenBal(feeVault),
    balanceOf: tokenBal,
    newDestination: async () => ethers.Wallet.createRandom().address,
    elsewhere: ethers.Wallet.createRandom().address,
  };
}

async function main() {
  const network = (process.argv[2] ?? 'stellar-testnet') as Network;
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  if (network === 'stellar-testnet' ? !stellarRail() : !sepoliaRail()) throw new Error(`this host has no ${network} rail`);
  console.log(`rail: ${network}`);
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const view = await railView(network, decimals);

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-rails.ts' });
  }
  const settlx = await operatorSession();
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);

  const id = await newDeal(buyer, seller);
  await registerKey(seller, sellerVault, id);
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: (await signStep(seller, sellerVault, id, 'activate')).signature });
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  console.log('deal created and accepted');

  // ---- the buyer opens a deposit for what the deal needs -----------------
  const backingBefore = await cfg.sx.backing(view.origin);
  const treasuryBefore = await view.treasuryBalance();
  const dep = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, { network });
  check('a deposit was opened on the chosen rail', dep.network === network, dep.network);
  check('it asks for just enough that, less 0.2%, the price and fund are covered',
    Number(dep.net) >= 1100 && Number(dep.net) < 1100.001, `${dep.amount} -> ${dep.net}`);

  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const early = await refusal(async () => {
    const p = await signStep(buyer, buyerVault, id, 'permit');
    return buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
      activateSignature: (await signStep(buyer, buyerVault, id, 'activate')).signature,
      permitSignature: p.signature, permitDeadline: p.deadline,
    });
  });
  check('finalising before the deposit arrives is refused', /DEPOSIT_PENDING/.test(early), early.slice(0, 160));

  const paid = await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${dep.id}/devnet-pay`, {});
  console.log(`  paid on ${network}: ${paid.txHash}`);
  const depositTx = paid.txHash as string;
  const funded = await until('the deposit to be credited',
    () => buyer.call('GET', `/v1/deals/${id}/securex/deposits`), (f: any) => f.deposits[0]?.status === 'CREDITED');
  check('the deposit was credited to the buyer\'s deal address, less 0.2%',
    funded.deposits[0].credited === funded.deposits[0].net && Number(funded.shortfall) === 0, JSON.stringify(funded.deposits[0]));
  const minted = ethers.parseUnits(funded.deposits[0].credited, decimals);
  check('the origin now backs what was minted', (await cfg.sx.backing(view.origin)) - backingBefore === minted);
  await until('the sweep to the treasury', async () => (await view.treasuryBalance()) - treasuryBefore, (d) => d === minted);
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

  // ---- the seller withdraws the price ------------------------------------
  const sellerW = await seller.call('GET', `/v1/deals/${id}/securex/withdrawals`);
  check('the seller holds the price', sellerW.balance === units(onChain.total), sellerW.balance);
  const dest = await view.newDestination(seller);
  const amount = sellerW.balance;

  const sellerWallet = await dealWallet(sellerVault, id);
  const signWithdrawal = async (s: Session, w: ethers.Wallet, amt: string, to: string, vault?: Uint8Array) => {
    const t = await s.call('GET', `/v1/deals/${id}/securex/withdrawals/sign?network=${network}&amount=${amt}&destination=${to}`);
    return {
      network, amount: amt, destination: to, permitDeadline: t.permitDeadline,
      permitSignature: await w.signTypedData(t.permit.domain, t.permit.types, t.permit.value),
      intentSignature: await w.signTypedData(t.intent.domain, t.intent.types, t.intent.value),
      ...(t.destroy ? { destroySignature: vault ? await signEscrow(s, vault, id, t.destroy) : await w.signTypedData(t.destroy.domain, t.destroy.types, t.destroy.value) } : {}),
    };
  };

  const forged = await signWithdrawal(seller, ethers.Wallet.createRandom() as unknown as ethers.Wallet, amount, dest);
  check('a withdrawal signed with another key is refused',
    /SIGNATURE_INVALID/.test(await refusal(() => seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, forged))));
  const redirected = { ...(await signWithdrawal(seller, sellerWallet, amount, dest, sellerVault)), destination: view.elsewhere };
  check('a signed withdrawal cannot be sent somewhere else',
    /SIGNATURE_INVALID/.test(await refusal(() => seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, redirected))));
  check('a withdrawal above the balance is refused',
    /holds/.test(await refusal(() => seller.call('GET', `/v1/deals/${id}/securex/withdrawals/sign?network=${network}&amount=999999&destination=${dest}`))));

  const feeBefore = await view.feeBalance();
  await seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, await signWithdrawal(seller, sellerWallet, amount, dest, sellerVault));
  const done = await until('the withdrawal to be paid',
    () => seller.call('GET', `/v1/deals/${id}/securex/withdrawals`), (r: any) => ['PAID', 'FAILED'].includes(r.withdrawals[0]?.status));
  const w = done.withdrawals[0];
  check('the withdrawal was paid', w.status === 'PAID', `${w.status} ${w.error ?? ''}`);
  check('the seller\'s SecureX balance was burned', done.balance === '0.0', done.balance);
  check('the destination received the price less 0.2%', units(await view.balanceOf(dest)) === w.net, `${units(await view.balanceOf(dest))} vs ${w.net}`);
  check('the fee went to the fee account', units((await view.feeBalance()) - feeBefore) === w.fee);
  check('the origin no longer backs the burned amount',
    (await cfg.sx.backing(view.origin)) - backingBefore === minted - ethers.parseUnits(w.amount, decimals));
  console.log(`  payout tx: ${w.payTx}`);

  // ---- the buyer takes back what is left of the fund ----------------------
  const buyerW = await buyer.call('GET', `/v1/deals/${id}/securex/withdrawals`);
  const buyerWallet = await dealWallet(buyerVault, id);
  if (Number(buyerW.balance) > 0) {
    await buyer.call('POST', `/v1/deals/${id}/securex/withdrawals`,
      await signWithdrawal(buyer, buyerWallet, buyerW.balance, await view.newDestination(buyer), buyerVault));
    await until("the buyer's withdrawal to be paid",
      () => buyer.call('GET', `/v1/deals/${id}/securex/withdrawals`), (r: any) => ['PAID', 'FAILED'].includes(r.withdrawals[0]?.status));
  }

  // ---- erased: nothing left of the deal, on SecureX or in SettlX ----------
  await until('the deal to be erased', async () => (await repo.get(id))?.erasedAt ?? null, (v) => !!v, 600_000);
  const purged = await cfg.sx.readDeal(chainDealId(id));
  check('the escrow record is shredded and purged',
    purged.state === 'Shredded' && /^0x0+$/.test(purged.buyer) && purged.total === 0n, `${purged.state} ${purged.buyer} ${purged.total}`);
  const row = await repo.get(id);
  check('SettlX keeps no amount and no parties',
    Number(row!.totalAmount) === 0 && row!.buyerId === null && row!.sellerId === null && row!.feeAmount === null);
  check("the deal's deposits, withdrawals and audit trail are gone",
    (await repo.dealDeposits(id)).length === 0 && (await repo.dealWithdrawals(id)).length === 0 && (await repo.getAudit(id)).length === 0);
  const asBuyer = await buyer.call('GET', `/v1/deals/${id}`);
  check('the buyer sees only that it was erased', !!asBuyer.erasedAt && asBuyer.totalAmount === undefined, JSON.stringify(asBuyer));
  const list = await buyer.call('GET', '/v1/deals');
  check("it is gone from the buyer's deals", !(Array.isArray(list) ? list : list.items ?? []).some((d: any) => d.id === id));

  // ---- what the law requires is kept: by compliance alone ------------------
  const kept: any = await readCompliance(id, 'SETTLX:e2e-rails', 'end-to-end check: the register outlives the erased deal');
  check('compliance still holds the record', kept.state === 'kept', kept.state);
  const rec = kept.record ?? {};
  const txs = [...(rec.transactions?.deposits ?? []).flatMap((d: any) => d.payments.map((p: any) => p.ref)),
    ...(rec.transactions?.withdrawals ?? []).map((x: any) => x.payTx)].join(' ');
  check('it says who: both parties, verified', rec.parties?.buyer?.kyc?.status === 'APPROVED' && rec.parties?.seller?.kyc?.status === 'APPROVED');
  check('it says how much', Number(rec.amounts?.total) > 0 && (rec.transactions?.withdrawals ?? []).length > 0);
  check('it holds the payout transaction', txs.includes(String(w.payTx)), txs);
  check('it says what and where, as HS code and countries only',
    !!rec.goods?.hsCode && !!rec.goods?.originCountry && !!rec.goods?.destinationCountry && !('description' in (rec.deal ?? {})));
  check('it is kept for the retention period', !!kept.retainUntil && new Date(kept.retainUntil).getFullYear() >= new Date().getFullYear() + 9, String(kept.retainUntil));
  console.log('\nCOMPLIANCE REGISTER (SettlX compliance only)');
  console.log(`  buyer        ${rec.parties.buyer.kyc.legalName} (${rec.parties.buyer.kyc.countryCode}), KYC ${rec.parties.buyer.kyc.status}`);
  console.log(`  seller       ${rec.parties.seller.kyc.legalName} (${rec.parties.seller.kyc.countryCode}), KYC ${rec.parties.seller.kyc.status}`);
  console.log(`  total        ${rec.amounts.total} ${rec.amounts.currency}`);
  console.log(`  goods        HS ${rec.goods.hsCode}, ${rec.goods.originCountry} -> ${rec.goods.destinationCountry}`);
  for (const d of rec.transactions.deposits) for (const x of d.payments) console.log(`  deposit      ${x.gross} on ${d.network}, ${x.ref}`);
  for (const x of rec.transactions.withdrawals) console.log(`  withdrawal   ${x.net} to ${x.destination} on ${x.network}, ${x.payTx}`);
  console.log(`  kept until   ${new Date(kept.retainUntil).toISOString().slice(0, 10)}`);

  // ---- and nobody outside the platform can read the ledger -----------------
  const outside = await fetch(process.env.PUBLIC_RPC_CHECK ?? 'https://secure.qwilon.com/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
  }).then((r) => r.status).catch(() => 0);
  check('the SecureX node is not reachable from outside', outside === 404, String(outside));
  console.log(`\nPUBLIC TRACES (${network})`);
  console.log(`  deposit ${depositTx}`);
  console.log(`  payout  ${w.payTx}`);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
