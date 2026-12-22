import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import {
  Session, dealWallet, newDeal, operatorSession, register, registerKey, signEscrow, signStep,
} from '../securex/e2e-helpers';
import { stellarRail } from './stellar';
import { sepoliaRail } from './sepolia';

/**
 * One deal fed from two rails, and paid out through the same two.
 *
 * A 2,000,000 deal: the buyer brings 1,000,000 through Stellar and the rest
 * (with the guaranty fund) through Sepolia. Once settled, the seller is
 * proposed a split of their whole balance across exactly the rails that can
 * pay it, each leg within what its rail holds; asking one rail for more than
 * it holds is refused. Then both legs are paid, and the buyer takes back
 * the rest of the fund the same way.
 *
 *   tsx src/rails/e2e-split.ts        (on the host, against the running service)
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
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  const cfg = securex();
  const stellar = stellarRail();
  const sepolia = sepoliaRail();
  if (!cfg || !stellar || !sepolia) throw new Error('this host needs SecureX and both rails');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: string) => ethers.parseUnits(v, decimals);

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-split.ts' });
  }
  const settlx = await operatorSession();
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);
  const id = await newDeal(buyer, seller, '2000000.00');
  await registerKey(seller, sellerVault, id);
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: (await signStep(seller, sellerVault, id, 'activate')).signature });
  await registerKey(buyer, buyerVault, id);
  console.log('2,000,000 deal created and accepted');

  // ---- fed from two rails ---------------------------------------------------
  const viaStellar = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, { network: 'stellar-testnet', amount: '1000000' });
  check('the buyer brings 1,000,000 through Stellar', viaStellar.net === '1000000.0', viaStellar.net);
  const before = await buyer.call('GET', `/v1/deals/${id}/securex/deposits`);
  check('the rest is still missing while it is on its way', before.missing === '1200000.0', before.missing);
  const viaSepolia = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, { network: 'ethereum-sepolia' });
  check('Sepolia is asked only for what is still missing', viaSepolia.net === '1200000.0', viaSepolia.net);
  await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${viaStellar.id}/devnet-pay`, {});
  await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${viaSepolia.id}/devnet-pay`, {});
  const funded = await until('both deposits to be credited',
    () => buyer.call('GET', `/v1/deals/${id}/securex/deposits`), (f: any) => f.deposits.every((d: any) => d.status === 'CREDITED'));
  check('both rails credited, nothing missing', Number(funded.shortfall) === 0 && funded.deposits.length === 2);

  // ---- settle -----------------------------------------------------------------
  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const act = await signStep(buyer, buyerVault, id, 'activate');
  const permit = await signStep(buyer, buyerVault, id, 'permit');
  await buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: permit.signature, permitDeadline: permit.deadline,
  });
  for (const [seq, executor, vault] of [[1, seller, sellerVault], [2, buyer, buyerVault]] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await settlx.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: (await signStep(executor, vault, id, `release-${seq}`)).signature });
  }
  console.log('settled');

  // ---- the seller is proposed the two fed rails -----------------------------
  const sw = await seller.call('GET', `/v1/deals/${id}/securex/withdrawals`);
  const avail = Object.fromEntries(sw.availability.map((a: any) => [a.network, units(a.available)]));
  console.log(`  seller holds ${sw.balance}; available: ${sw.availability.map((a: any) => `${a.network} ${a.available}`).join(', ')}`);
  console.log(`  proposed: ${JSON.stringify(sw.proposal)}`);
  check('the seller holds the price', sw.balance === '2000000.0', sw.balance);
  check('the proposal uses both rails, and only them',
    !!sw.proposal && sw.proposal.length === 2 && new Set(sw.proposal.map((l: any) => l.network)).size === 2);
  check('it takes out the whole balance',
    sw.proposal.reduce((s: bigint, l: any) => s + units(l.amount), 0n) === units(sw.balance));
  check('no leg exceeds what its rail holds', sw.proposal.every((l: any) => units(l.amount) <= avail[l.network]));

  const tooMuch = await seller.call('POST', `/v1/deals/${id}/securex/withdrawals/terms`, {
    legs: [{ network: 'stellar-testnet', destination: stellar.treasury.publicKey(), amount: sw.balance }],
  }).then(() => '', (e: Error) => e.message);
  check('one rail cannot be asked for more than it holds', /RAIL_SHORT/.test(tooMuch), tooMuch.slice(0, 200));

  const stellarDest = (await seller.call('POST', '/v1/rails/stellar/test-account', {})).account;
  const evmDest = ethers.Wallet.createRandom().address;
  const legs = sw.proposal.map((l: any) => ({
    network: l.network, amount: l.amount, destination: l.network === 'stellar-testnet' ? stellarDest : evmDest,
  }));
  const sellerWallet = await dealWallet(sellerVault, id);
  const signLegs = async (s: Session, w: ethers.Wallet, ls: any[], vault: Uint8Array) => {
    const t = await s.call('POST', `/v1/deals/${id}/securex/withdrawals/terms`, { legs: ls });
    return {
      legs: ls, permitDeadline: t.permitDeadline,
      permitSignature: await w.signTypedData(t.permit.domain, t.permit.types, t.permit.value),
      intentSignatures: await Promise.all(t.intents.map((i: any) => w.signTypedData(i.domain, i.types, i.value))),
      ...(t.destroy ? { destroySignature: await signEscrow(s, vault, id, t.destroy) } : {}),
    };
  };
  const posted = await seller.call('POST', `/v1/deals/${id}/securex/withdrawals`, await signLegs(seller, sellerWallet, legs, sellerVault));
  check('one signing, two legs', posted.ids.length === 2);

  const paid = await until('both legs to be paid',
    () => seller.call('GET', `/v1/deals/${id}/securex/withdrawals`),
    (r: any) => r.withdrawals.length === 2 && r.withdrawals.every((w: any) => ['PAID', 'FAILED'].includes(w.status)));
  check('both legs paid', paid.withdrawals.every((w: any) => w.status === 'PAID'), JSON.stringify(paid.withdrawals.map((w: any) => [w.network, w.status, w.error])));
  check('the seller holds nothing more', paid.balance === '0.0', paid.balance);
  const stellarBal = async (a: string) => {
    const acc: any = await (await fetch(`${stellar.horizonUrl}/accounts/${a}`)).json();
    const b = acc.balances?.find((x: any) => x.asset_code === stellar.asset.code && x.asset_issuer === stellar.asset.issuer);
    return b ? ethers.parseUnits(Number(b.balance).toFixed(decimals), decimals) : 0n;
  };
  for (const w of paid.withdrawals) {
    const got = w.network === 'stellar-testnet' ? await stellarBal(w.destination) : ((await sepolia.token.balanceOf(w.destination)) as bigint);
    check(`${w.network} paid ${w.net} to the seller`, got === units(w.net), `${ethers.formatUnits(got, decimals)} vs ${w.net}`);
  }

  // ---- the buyer takes back the rest of the fund, then the deal is erased ----
  const bw = await buyer.call('GET', `/v1/deals/${id}/securex/withdrawals`);
  if (bw.proposal) {
    const buyerWallet = await dealWallet(buyerVault, id);
    const bLegs = bw.proposal.map((l: any) => ({
      network: l.network, amount: l.amount,
      destination: l.network === 'stellar-testnet' ? stellarDest : ethers.Wallet.createRandom().address,
    }));
    await buyer.call('POST', `/v1/deals/${id}/securex/withdrawals`, await signLegs(buyer, buyerWallet, bLegs, buyerVault));
    await until('the buyer’s legs to be paid', () => buyer.call('GET', `/v1/deals/${id}/securex/withdrawals`),
      (r: any) => r.withdrawals.length > 0 && r.withdrawals.every((w: any) => ['PAID', 'FAILED'].includes(w.status)));
    console.log(`  buyer took back ${bw.balance} via ${bw.proposal.map((l: any) => l.network).join(' + ')}`);
  }
  await until('the deal to be erased', async () => (await repo.get(id))?.erasedAt ?? null, (v) => !!v);
  check('then the deal was erased', true);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
