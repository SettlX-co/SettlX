import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';
import { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { register } from '../securex/e2e-helpers';
import { stellarRail } from '../rails/stellar';
import { stellarOrigin } from '../rails/runtime';
import { withdrawNet } from '../rails/fees';
import { ensureIssuerApproval, hotBalance, hotWallet } from './hot-wallet';
import { balanceOf, debit, totalBalances } from './ledger';
import { returnStuckPayout } from './returns';

/**
 * A payout that cannot be made, end to end, on the running service: the
 * account is debited and the amount really burned on SecureX, the Stellar
 * payment fails for good (the destination does not exist), the leg goes
 * STUCK, and returning it gives the account back exactly what it lost,
 * minted again against the collateral that never left Stellar.
 *
 *   tsx src/accounts/e2e-stuck.ts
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
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  const cfg = securex();
  const hw = hotWallet();
  const rail = stellarRail();
  if (!cfg || !hw || !rail) throw new Error('this host needs SecureX accounts and the Stellar rail');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);

  const company = await register('SELLER');
  await company.call('POST', '/v1/account/devnet-topup', {});
  const start = await balanceOf(company.userId!);
  check('the account holds test money', Number(start) === 10_000, start);
  const origin = stellarOrigin(rail);
  const backingBefore = await cfg.sx.backing(origin);

  // What POST /v1/account/withdrawals records, to a Stellar address that does not exist.
  const amount = ethers.parseUnits('1234.5', decimals);
  const id = randomUUID();
  const nowhere = Keypair.random().publicKey();
  await ensureIssuerApproval(hw, process.env.SECUREX_ISSUER!);
  await debit({ userId: company.userId!, kind: 'WITHDRAW', amount: units(amount), ref: id, network: 'stellar-testnet' });
  await repo.createWithdrawal({
    id, dealId: null, userId: company.userId!, party: 'ACCOUNT', holder: hw.address, network: 'stellar-testnet',
    destination: nowhere, gross: amount.toString(), fee: (amount - withdrawNet(amount)).toString(), net: withdrawNet(amount).toString(),
    redemptionRef: ethers.id(`settlx-withdrawal:${randomUUID()}`), payoutNonce: null,
    permitDeadline: String(Math.floor(Date.now() / 1000) + 30 * 86_400), permitSignature: '0x', intentSignature: '',
    batchId: null, permitValue: null,
  });
  check('the account is debited', Number(await balanceOf(company.userId!)) === 10_000 - 1234.5);

  const w = await until('the payout to get stuck', () => repo.withdrawalById(id), (r) => r?.status === 'STUCK' || r?.status === 'PAID');
  check('the leg was burned on SecureX', !!w!.burnTx, String(w!.burnTx));
  check('the payout is STUCK, not retried forever', w!.status === 'STUCK', `${w!.status} ${w!.error}`);
  check('it says why', /no_destination|op_/i.test(w!.error ?? ''), w!.error ?? '');
  check('the burn took it off the Stellar backing', backingBefore - (await cfg.sx.backing(origin)) === amount);
  const map1 = await repo.railOwed('stellar-testnet');
  check('it is still counted as owed on Stellar', map1 >= amount, units(map1));

  const r = await returnStuckPayout(repo, id, 'e2e-stuck');
  check('it was not paid, so it is returned', !r.alreadyPaid && !!r.txHash, JSON.stringify(r));
  check('the leg is closed for good', (await repo.withdrawalById(id))!.status === 'RETURNED');
  check('the account has exactly what it had', Number(await balanceOf(company.userId!)) === 10_000, await balanceOf(company.userId!));
  check('the Stellar backing is whole again', (await cfg.sx.backing(origin)) === backingBefore, `${units(backingBefore)} -> ${units(await cfg.sx.backing(origin))}`);
  check('the hot wallet still equals company accounts',
    (await hotBalance(hw)) === ethers.parseUnits(await totalBalances(), decimals), `${units(await hotBalance(hw))} vs ${await totalBalances()}`);
  const again = await returnStuckPayout(repo, id, 'e2e-stuck').then(() => 'returned twice').catch((e) => String(e.message));
  check('it cannot be returned twice', /only a stuck payout/.test(again), again);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
