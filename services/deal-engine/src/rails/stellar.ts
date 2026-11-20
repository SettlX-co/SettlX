import { hkdfSync } from 'node:crypto';
import {
  Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, NotFoundError, Operation, TransactionBuilder, rpc, type Transaction,
} from '@stellar/stellar-sdk';
import { secretOrUndefined } from '../secrets';
import { toStellarAmount } from './fees';

/**
 * The Stellar side of the rails: the accounts, and the few transactions.
 *
 * Accounts (generated on the server by `stellar-setup.ts`, testnet only):
 *   - sponsor   pays the reserves and fees of every deposit account, which
 *               therefore hold no XLM of their own;
 *   - treasury  holds the collateral behind every mint on the Stellar origin,
 *               and pays withdrawals;
 *   - fee       receives the 0.2% in and out;
 *   - issuer    the test USDC itself (devnet only: it is what lets the app
 *               send a real testnet payment when there is no wallet to hand).
 * A deposit account's key is derived from a seed and the deposit's id, so
 * no per-deposit secret is ever stored.
 */

export interface StellarRail {
  horizon: Horizon.Server;
  horizonUrl: string;
  /** Soroban RPC (RAILS_STELLAR_SOROBAN_RPC): the reserve vault contracts (rails/soroban.ts). */
  soroban: rpc.Server;
  passphrase: string;
  network: 'stellar-testnet';
  asset: Asset;
  sponsor: Keypair;
  treasury: Keypair;
  feeAccount: string;
  /** Devnet only. */
  issuer: Keypair | null;
  depositSeed: Buffer;
}

let cached: StellarRail | null | undefined;

/** The rail, or null when this deployment has none configured. */
export function stellarRail(): StellarRail | null {
  if (cached !== undefined) return cached;
  const sponsor = secretOrUndefined('RAILS_STELLAR_SPONSOR_SECRET');
  const treasury = secretOrUndefined('RAILS_STELLAR_TREASURY_SECRET');
  const seed = secretOrUndefined('RAILS_STELLAR_DEPOSIT_SEED');
  const assetIssuer = process.env.RAILS_STELLAR_ASSET_ISSUER;
  const feeAccount = process.env.RAILS_STELLAR_FEE_ACCOUNT;
  if (!sponsor || !treasury || !seed || !assetIssuer || !feeAccount) {
    cached = null;
    return cached;
  }
  const issuerSecret = secretOrUndefined('RAILS_STELLAR_ISSUER_SECRET');
  const horizonUrl = process.env.RAILS_STELLAR_HORIZON ?? 'https://horizon-testnet.stellar.org';
  cached = {
    horizon: new Horizon.Server(horizonUrl),
    horizonUrl,
    soroban: new rpc.Server(process.env.RAILS_STELLAR_SOROBAN_RPC ?? 'https://soroban-testnet.stellar.org'),
    passphrase: Networks.TESTNET,
    network: 'stellar-testnet',
    asset: new Asset(process.env.RAILS_STELLAR_ASSET_CODE ?? 'USDC', assetIssuer),
    sponsor: Keypair.fromSecret(sponsor),
    treasury: Keypair.fromSecret(treasury),
    feeAccount,
    issuer: issuerSecret ? Keypair.fromSecret(issuerSecret) : null,
    depositSeed: Buffer.from(seed.replace(/^0x/, ''), 'hex'),
  };
  return cached;
}

/** The key of one deposit's account. Same id, same account, every time. */
export function depositKeypair(rail: StellarRail, depositId: string): Keypair {
  const raw = Buffer.from(hkdfSync('sha256', rail.depositSeed, 'settlx-stellar-deposit', depositId, 32));
  return Keypair.fromRawEd25519Seed(raw);
}

function fee(n: number): string {
  return String(Number(BASE_FEE) * n);
}

async function submit(rail: StellarRail, tx: Transaction, feePayer?: Keypair): Promise<string> {
  try {
    if (feePayer) {
      const bump = TransactionBuilder.buildFeeBumpTransaction(feePayer, fee(10), tx, rail.passphrase);
      bump.sign(feePayer);
      return (await rail.horizon.submitTransaction(bump)).hash;
    }
    return (await rail.horizon.submitTransaction(tx)).hash;
  } catch (e: any) {
    // Horizon's own reason (tx_failed, op_no_destination, op_no_trust...) is
    // in the response, not the message ("status code 400"). Carried up so a
    // payout that can never succeed is recognised at once (rails/withdrawals.ts).
    const codes = e?.response?.data?.extras?.result_codes;
    if (codes) throw new Error(`${e.message}: ${codes.transaction ?? ''} ${(codes.operations ?? []).join(' ')}`.trim());
    throw e;
  }
}

/** Does `account` exist and trust the rail's asset? */
export async function trustsAsset(rail: StellarRail, account: string): Promise<boolean> {
  try {
    const acc = await rail.horizon.loadAccount(account);
    return acc.balances.some((b: any) =>
      b.asset_code === rail.asset.code && b.asset_issuer === rail.asset.issuer);
  } catch {
    return false;
  }
}

/**
 * Can `account` be paid the rail's asset? Like trustsAsset, except that only
 * "no such account" (404) reads as no: any other Horizon failure throws, so a
 * caller can tell an outage from a wallet that cannot receive.
 */
export async function receivesAsset(rail: Pick<StellarRail, 'horizon' | 'asset'>, account: string): Promise<boolean> {
  let acc;
  try {
    acc = await rail.horizon.loadAccount(account);
  } catch (e: any) {
    if (e instanceof NotFoundError || e?.response?.status === 404) return false;
    throw e;
  }
  return acc.balances.some((b: any) => b.asset_code === rail.asset.code && b.asset_issuer === rail.asset.issuer);
}

/** The rail asset held by `account`, in mirror base units (6 places, truncated). */
export async function assetBalance(rail: StellarRail, account: string, decimals = 6): Promise<bigint> {
  const acc = await rail.horizon.loadAccount(account);
  const b = acc.balances.find((x: any) => x.asset_code === rail.asset.code && x.asset_issuer === rail.asset.issuer) as any;
  if (!b) return 0n;
  const [whole, frac = ''] = String(b.balance).split('.');
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

/**
 * Open a deposit account: created and given its trustline at the sponsor's
 * expense, in one transaction. Does nothing if it is already open.
 */
export async function openDepositAccount(rail: StellarRail, kp: Keypair): Promise<void> {
  if (await trustsAsset(rail, kp.publicKey())) return;
  const sponsor = await rail.horizon.loadAccount(rail.sponsor.publicKey());
  const tx = new TransactionBuilder(sponsor, { fee: fee(4), networkPassphrase: rail.passphrase })
    .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: kp.publicKey() }))
    .addOperation(Operation.createAccount({ destination: kp.publicKey(), startingBalance: '0' }))
    .addOperation(Operation.changeTrust({ asset: rail.asset, source: kp.publicKey() }))
    .addOperation(Operation.endSponsoringFutureReserves({ source: kp.publicKey() }))
    .setTimeout(120)
    .build();
  tx.sign(rail.sponsor, kp);
  await submit(rail, tx);
}

/**
 * The hash of a transaction from `account` whose memo is `refHex`, or null.
 * How a sweep or a payout is found before it is sent a second time.
 */
export async function findByMemo(rail: StellarRail, account: string, refHex: string): Promise<string | null> {
  const want = Buffer.from(refHex.replace(/^0x/, ''), 'hex').toString('base64');
  const page = await rail.horizon.transactions().forAccount(account).order('desc').limit(200).call();
  const hit = page.records.find((t: any) => t.memo_type === 'hash' && t.memo === want && t.source_account === account);
  return hit ? hit.hash : null;
}

/**
 * Pay `net` to `to` and `fee` to the fee account from `from`, memo `refHex`.
 * Looks for the memo first, so a retry after a crash does not pay twice.
 */
async function payOnce(
  rail: StellarRail, from: Keypair, to: string, net: bigint, feeAmount: bigint, refHex: string, feePayer?: Keypair,
): Promise<string> {
  const done = await findByMemo(rail, from.publicKey(), refHex);
  if (done) return done;
  const src = await rail.horizon.loadAccount(from.publicKey());
  const b = new TransactionBuilder(src, { fee: fee(2), networkPassphrase: rail.passphrase })
    .addMemo(Memo.hash(refHex.replace(/^0x/, '')))
    .addOperation(Operation.payment({ destination: to, asset: rail.asset, amount: toStellarAmount(net) }));
  if (feeAmount > 0n) {
    b.addOperation(Operation.payment({ destination: rail.feeAccount, asset: rail.asset, amount: toStellarAmount(feeAmount) }));
  }
  const tx = b.setTimeout(120).build();
  tx.sign(from);
  return submit(rail, tx, feePayer);
}

/** Sweep one credited payment: the net to the treasury, the fee to the fee account. */
export function sweepCredit(rail: StellarRail, kp: Keypair, net: bigint, feeAmount: bigint, depositRef: string) {
  return payOnce(rail, kp, rail.treasury.publicKey(), net, feeAmount, depositRef, rail.sponsor);
}

/** Pay a withdrawal out of the treasury. */
export function payWithdrawal(rail: StellarRail, to: string, net: bigint, feeAmount: bigint, redemptionRef: string) {
  return payOnce(rail, rail.treasury, to, net, feeAmount, redemptionRef, rail.sponsor);
}

/**
 * DEVNET: send `amount` of the test asset to `to` straight from its issuer.
 * A real testnet payment, made for the user when they have no wallet to hand.
 */
export async function devnetPay(rail: StellarRail, to: string, amount: bigint): Promise<string> {
  if (!rail.issuer) throw new Error('this deployment cannot send test payments');
  const src = await rail.horizon.loadAccount(rail.issuer.publicKey());
  const tx = new TransactionBuilder(src, { fee: fee(1), networkPassphrase: rail.passphrase })
    .addOperation(Operation.payment({ destination: to, asset: rail.asset, amount: toStellarAmount(amount) }))
    .setTimeout(120)
    .build();
  tx.sign(rail.issuer);
  return submit(rail, tx, rail.sponsor);
}

/**
 * DEVNET: a fresh testnet account that trusts the asset, to withdraw to.
 * Its key is thrown away: the money can be seen arriving on an explorer,
 * and on testnet there is nothing else to do with it.
 */
export async function devnetReceiver(rail: StellarRail): Promise<string> {
  const kp = Keypair.random();
  await openDepositAccount(rail, kp);
  return kp.publicKey();
}
