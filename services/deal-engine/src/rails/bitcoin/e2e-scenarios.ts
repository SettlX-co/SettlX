import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { p2tr, Transaction, utils } from '@scure/btc-signer';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from '../../securex/e2e-helpers';
import { hashPassword, keys } from '../../crypto';
import { pg } from '../../db/client';
import { DealRepository } from '../../deal.repository';
import { securex } from '../../securex.service';
import { amountsOf, chainDealId, trancheOf } from '../../securex/actions';
import { depositNet, feeOf, WITHDRAW_FEE_BPS, withdrawNet } from '../fees';
import { bitcoinAddressParams } from './address';
import { bitcoinRailConfig, DEFAULT_MAX_PLATFORM_FEE } from './config';
import { btcDepositSats, btcDepositSplit } from './fees';
import { treasuryAddress } from './sweep';
import {
  btc, explorerCaughtUp, mine, PAYER, pauseEsplora, pqVerifier, replaceFrom, satsAt, toBtc, toSats, unpauseEsplora, until, type Stack,
} from './e2e-stack';

/**
 * The scenarios of rails/e2e-bitcoin.ts, each on its own deals, through the real routes of the running engine. What is
 * asserted about Bitcoin is read from the node itself (its UTXO set, its transactions), never from the explorer the
 * engine reads or from the engine; what is asserted about mBTC is read from the SecureX contracts.
 */

const NET = 'bitcoin-regtest';
const USD_NET = 'ethereum-sepolia';
/** Mirror units in satoshis (D4). */
const SAT = 100n;
const units = (v: string | number) => ethers.parseUnits(String(v), 6);
const show = (v: bigint) => ethers.formatUnits(v, 6);

/** What came to the treasury, or left it, by this script's hand rather than the engine's, in satoshis. */
let byHand = 0n;

let failures = 0;
export const failed = () => failures;
export const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
  return ok;
};
const same = (what: string, got: unknown, want: unknown) => {
  const s = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  return check(what, s(got) === s(want), `got ${s(got)}, expected ${s(want)}`);
};

const repo = new DealRepository();
const sx = () => securex()!.sx;
const mbtcToken = () => process.env.SECUREX_BTC_TOKEN!;
const mbtc = (who: string) => sx().withToken(mbtcToken()).tokenBalance(who);
const mbtcContract = () => new ethers.Contract(mbtcToken(), ['function totalSupply() view returns (uint256)'], new ethers.JsonRpcProvider(process.env.SECUREX_RPC));
const mbtcSupply = async () => await mbtcContract().totalSupply() as bigint;
const treasury = () => treasuryAddress(bitcoinRailConfig()!);

/** Every mint the Issuer ever made in mBTC on this deployment: one per payment, or money was made twice. */
async function mints(): Promise<{ ref: string; to: string; amount: bigint }[]> {
  const provider = new ethers.JsonRpcProvider(process.env.SECUREX_RPC);
  const issuer = new ethers.Contract(process.env.SECUREX_ISSUER!, [
    'event Issued(address indexed token, address indexed to, uint256 amount, bytes32 indexed depositRef, bytes32 origin)',
  ], provider);
  return (await issuer.queryFilter(issuer.filters.Issued(mbtcToken()), 0, 'latest')).map((l) => {
    const a = (l as ethers.EventLog).args;
    return { ref: String(a.depositRef), to: String(a.to), amount: a.amount as bigint };
  });
}

async function answer(s: Session, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${API}${path}`, {
    method, headers: { cookie: `settlx_session=${s.cookie}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/** Once per deployment: the operator the admin routes and the releases need. */
export async function seedOperator(): Promise<void> {
  await repo.createOperator('operator@example.test', await hashPassword(keys(), randomBytes(24).toString('base64url')), 'SETTLX', 'E2E operator', false);
}

/** A public customer made by SettlX, signed in, their identity approved. */
async function person(op: Session, party: 'BUYER' | 'SELLER'): Promise<Session> {
  const tag = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-btc-${party.toLowerCase()}-${tag}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E btc ${party} ${tag}`, party, country: 'FR' });
  const res = await fetch(`${API}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: made.password }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  if (!res.ok || !cookie) throw new Error(`login ${email}: ${res.status} ${await res.text()}`);
  const s = new Session(cookie, made.userId);
  const k = await repo.upsertKyc({ userId: made.userId, legalName: 'E2E Bitcoin Trading', countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-bitcoin.ts' });
  return s;
}

interface Deal {
  id: string; currency: 'BTC' | 'USD'; op: Session; buyer: Session; seller: Session;
  buyerVault: Uint8Array; sellerVault: Uint8Array; buyerAddress: string; sellerAddress: string;
  refundWallet: string; payoutWallet: string;
  total: bigint; buffer: bigint; fee: bigint; toFund: bigint; milestones: { id: string; seq: number; pct: number }[];
}

const MILESTONES = [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }];

/** The return permit a party signs over their deal address, as the browser does. */
async function returnPermit(s: Session, vault: Uint8Array, id: string) {
  const p = await s.call('GET', `/v1/deals/${id}/securex/return-permit`);
  const w = await dealWallet(vault, id);
  return { signature: await w.signTypedData(p.payload.domain, p.payload.types, p.payload.value), deadline: p.deadline };
}

/** A public deal, created by its buyer and accepted by its seller, each with a wallet of their own on its chain. */
async function openDeal(op: Session, currency: 'BTC' | 'USD', totalAmount: string): Promise<Deal> {
  const [buyer, seller] = [await person(op, 'BUYER'), await person(op, 'SELLER')];
  const isBtc = currency === 'BTC';
  const refundWallet = isBtc ? await btc<string>('getnewaddress', ['', 'bech32m'], PAYER) : ethers.Wallet.createRandom().address;
  const payoutWallet = isBtc ? await btc<string>('getnewaddress', ['', 'bech32'], PAYER) : ethers.Wallet.createRandom().address;
  const created = await answer(buyer, 'POST', '/v1/deals', {
    sellerId: seller.userId, totalAmount, buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
    assetDescription: 'E2E cashew, 1 t', rail: 'CRYPTO', chain: isBtc ? NET : USD_NET, buyerRefundWallet: refundWallet,
    ...(isBtc ? { currency: 'BTC' } : {}),
  });
  if (created.status !== 201) throw new Error(`the ${currency} deal was not created: ${created.status} ${JSON.stringify(created.body)}`);
  const id: string = created.body.id;
  await buyer.call('PUT', `/v1/deals/${id}/milestones`, { milestones: MILESTONES });
  await buyer.call('POST', `/v1/deals/${id}/submit`);
  const [buyerVault, sellerVault] = [randomBytes(32), randomBytes(32)];
  const sellerAddress = await registerKey(seller, sellerVault, id);
  const signed = await signStep(seller, sellerVault, id, 'activate');
  const accepted = await answer(seller, 'POST', `/v1/deals/${id}/accept`, {
    sellerPayoutWallet: payoutWallet, signature: signed.signature, payoutPermit: await returnPermit(seller, sellerVault, id),
  });
  if (accepted.status !== 200) throw new Error(`the ${currency} deal was not accepted: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  const buyerAddress = await registerKey(buyer, buyerVault, id);
  const deal = (await repo.get(id))!;
  check(`a public ${currency} deal of ${totalAmount} is created and accepted, on ${isBtc ? NET : USD_NET}`,
    deal.state === 'ACCEPTED' && deal.privacy === 'PUBLIC' && deal.chain === (isBtc ? NET : USD_NET) && (deal.currency === 'BTC') === isBtc,
    JSON.stringify({ state: deal.state, privacy: deal.privacy, chain: deal.chain, currency: deal.currency }));
  return {
    id, currency, op, buyer, seller, buyerVault, sellerVault, buyerAddress, sellerAddress, refundWallet, payoutWallet,
    ...amountsOf({ totalAmount: deal.totalAmount, feeBps: Number(deal.feeBps) }, 6),
    milestones: (await repo.listMilestones(id)).map((m: any) => ({ id: m.id, seq: m.seq, pct: Number(m.pct) })),
  };
}

const depositsOf = (d: Deal) => d.buyer.call('GET', `/v1/deals/${d.id}/securex/deposits`).then((r) => r.deposits as any[]);
const openDeposit = (d: Deal, amount?: bigint) => d.buyer.call('POST', `/v1/deals/${d.id}/securex/deposits`, amount === undefined ? {} : { amount: show(amount) });
const credited = (d: Deal, depositId: string, ms = 60_000) => until(`deposit ${depositId} to be credited`, async () =>
  (await depositsOf(d)).find((x) => x.id === depositId && x.status === 'CREDITED'), ms);

/** Pay a Bitcoin address from the depositor's own wallet; the txid. */
const pay = (address: string, sats: bigint) => btc<string>('sendtoaddress', [address, toBtc(sats)], PAYER);

async function creditRow(depositId: string) {
  const rows = await pg`select state, txid, vout, sats::text as sats, block_hash, mint_tx, deposit_ref, sweep_id from bitcoin_deposit_credits where deposit_id = ${depositId}`;
  if (rows.length > 1) throw new Error(`deposit ${depositId} has ${rows.length} payments`);
  return rows[0] ?? null;
}
const creditState = async (depositId: string) => (await creditRow(depositId))?.state ?? null;

/** Fund a deal whole and activate it: the deposit, then the buyer's signatures. */
async function fundAndActivate(st: Stack, d: Deal): Promise<{ paid: bigint; credited: bigint }> {
  await d.op.call('POST', `/v1/deals/${d.id}/finalise/propose`, {});
  const dep = await openDeposit(d);
  let paid: bigint;
  if (d.currency === 'BTC') {
    paid = BigInt(dep.sats);
    await pay(dep.address, paid);
    await mine(1);
  } else {
    paid = BigInt(dep.amountUnits);
    await st.origin.deposit(paid, dep.address);
  }
  const net = units((await credited(d, dep.id)).credited);
  await activate(d);
  return { paid, credited: net };
}

async function activate(d: Deal) {
  const activateSignature = (await signStep(d.buyer, d.buyerVault, d.id, 'activate')).signature;
  const refundPermit = await returnPermit(d.buyer, d.buyerVault, d.id);
  // Given first, as the app does: the funding permit is signed on the nonce after it.
  await d.buyer.call('POST', `/v1/deals/${d.id}/securex/return-permit`, refundPermit);
  const permit = await signStep(d.buyer, d.buyerVault, d.id, 'permit');
  const fin = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/finalise/cosign`, {
    activateSignature, refundPermit, permitSignature: permit.signature, permitDeadline: permit.deadline,
  });
  const state = (await sx().readDeal(chainDealId(d.id))).state;
  if (!check(`the ${d.currency} deal is funded from its deposit and active in the escrow`, fin.status === 200 && state === 'Active', `${fin.status} ${state} ${JSON.stringify(fin.body).slice(0, 300)}`)) {
    throw new Error('not activated');
  }
}

async function release(d: Deal, seq: number) {
  await d.seller.call('POST', `/v1/deals/${d.id}/milestones/${seq}/claim`, {});
  await d.buyer.call('POST', `/v1/deals/${d.id}/milestones/${seq}/accept`, {});
  await d.op.call('POST', `/v1/deals/${d.id}/milestones/${seq}/release/propose`, {});
  await d.seller.call('POST', `/v1/deals/${d.id}/milestones/${seq}/release/cosign`, { signature: (await signStep(d.seller, d.sellerVault, d.id, `release-${seq}`)).signature });
}
const tranche = (d: Deal, seq: number) => trancheOf({ milestones: d.milestones }, d.total, seq);

type Payout = { id: string; purpose: string; milestoneSeq: number | null; reason: string | null; network: string; destination: string; gross: string; fee: string; net: string; status: string; payTx: string | null; error: string | null };
const payoutsOf = (d: Deal) => d.buyer.call('GET', `/v1/deals/${d.id}/payouts`).then((r) => r.payouts as Payout[]);
const showRows = (rows: Payout[]) => rows.map((r) => `${r.purpose} m${r.milestoneSeq ?? '-'} ${r.reason ?? ''} ${r.gross} ${r.status} ${r.error ?? ''}`).join('; ') || 'none';
const payoutOf = (match: (p: Payout) => boolean) => (rows: Payout[]) => rows.find(match);
const forMilestone = (seq: number) => payoutOf((p) => p.purpose === 'PUBLIC_PAYOUT' && p.milestoneSeq === seq);
const refundFor = (reason: string) => payoutOf((p) => p.purpose === 'PUBLIC_REFUND' && p.reason === reason);

/**
 * A payout paid. Not started, it may be waiting for the treasury's own coins (a sweep, the change of the payment before
 * it) to be mined: a block then, as time would bring.
 */
async function paid(d: Deal, find: (rows: Payout[]) => Payout | undefined, what: string, ms = 60_000): Promise<Payout> {
  let rows: Payout[] = [];
  try {
    return await until(`${what} to be paid`, async () => {
      rows = await payoutsOf(d);
      const r = find(rows);
      if (r?.status === 'PAID') return r;
      if (r && ['REQUESTED', 'BURNED'].includes(r.status) && r.network === NET && (await count(pg`select count(*) as n from bitcoin_payments where withdrawal_id = ${r.id}`)) === 0) await mine(1);
      return null;
    }, ms, 1_000);
  } catch (e) { throw new Error(`${(e as Error).message}; its rows: ${showRows(rows)}`); }
}

/** One Bitcoin payout against what it states: the 0.2%, a miner fee within the cap, and the net in the payee's wallet. */
async function checkPayout(d: Deal, p: Payout, gross: bigint, wallet: string, what: string, platformPays = 0n): Promise<bigint> {
  const [g, fee, net] = [units(p.gross), units(p.fee), units(p.net)];
  const minerFee = fee - feeOf(gross, WITHDRAW_FEE_BPS);
  check(`${what}: ${show(gross)} BTC, less 0.2% and a miner fee of ${show(minerFee)}, to the stamped wallet on ${NET}`,
    g === gross && net === gross - fee && p.destination === wallet && p.network === NET, JSON.stringify(p));
  // The payment as the node has it, with the outputs it spends: its real miner fee.
  const tx = await btc<any>('getrawtransaction', [p.payTx, 1]);
  let spent = 0n;
  for (const i of tx.vin) spent += toSats((await btc<any>('getrawtransaction', [i.txid, 1])).vout[i.vout].value);
  const took = spent - tx.vout.reduce((t: bigint, o: any) => t + toSats(o.value), 0n);
  if (platformPays > 0n) {
    check(`${what}: miners took ${took} sat, more than the ${minerFee * SAT} stated, the rest within the ${platformPays} the platform may add`,
      took > minerFee * SAT && took <= minerFee * SAT + platformPays);
  } else check(`${what}: miners took ${took} sat, within the ${minerFee * SAT} stated (half as much again, for one input more)`, took > 0n && took <= minerFee * SAT && minerFee * SAT <= took * 3n);
  const toPayee = tx.vout.filter((o: any) => o.scriptPubKey.address === wallet).map((o: any) => toSats(o.value));
  same(`${what}: its transaction pays that wallet the net, to the satoshi, once`, toPayee, [net * SAT]);
  return net;
}

const count = async (q: Promise<readonly any[]>) => Number((await q)[0].n);

/** Nothing moves any more on this deployment: every sweep, payment and withdrawal has reached its end. Mines while something waits for one. */
async function settleBitcoin(ms = 90_000): Promise<void> {
  await until('every sweep and payment to confirm', async () => {
    const open = await count(pg`select (select count(*) from bitcoin_sweeps where state <> 'CONFIRMED')
      + (select count(*) from bitcoin_payments where state <> 'CONFIRMED')
      + (select count(*) from securex_withdrawals where status <> 'PAID')
      + (select count(*) from bitcoin_deposit_credits where state <> 'CREDITED' or sweep_id is null) as n`);
    if (open === 0) return true;
    // Sent and not deep enough yet: a block.
    if (await count(pg`select (select count(*) from bitcoin_sweeps where state = 'BROADCAST') + (select count(*) from bitcoin_payments where state = 'BROADCAST') as n`)) await mine(1);
    return false;
  }, ms, 2_000);
}

/** How every scenario ends: the money is where it is said to be, and nothing is left for nobody to move. */
async function closeBooks(): Promise<void> {
  try { await settleBitcoin(); } catch (e) { check('everything on Bitcoin reaches its end', false, (e as Error).message); }
  const op = await operatorSession();
  const states = async (q: Promise<readonly any[]>) => (await q).map((r) => `${r.state}:${r.n}`).join(' ') || 'none';
  const withdrawals = await states(pg`select network || ' ' || status as state, count(*) as n from securex_withdrawals group by 1 order by 1`);
  const stuck = await count(pg`select count(*) as n from securex_withdrawals where status <> 'PAID'`);
  check(`no payout is left unpaid (${withdrawals})`, stuck === 0);
  const payments = await states(pg`select state, count(*) as n from bitcoin_payments group by 1`);
  check(`every Bitcoin payment is confirmed (${payments})`, (await count(pg`select count(*) as n from bitcoin_payments where state <> 'CONFIRMED'`)) === 0);
  check('one payment for each Bitcoin payout, no more', (await count(pg`select count(*) as n from bitcoin_payments`)) === (await count(pg`select count(*) as n from securex_withdrawals where network = ${NET}`)));
  check('every deposit is credited and swept into the treasury', (await count(pg`select (select count(*) from bitcoin_deposit_credits where state <> 'CREDITED' or sweep_id is null)
    + (select count(*) from bitcoin_sweeps where state <> 'CONFIRMED') + (select count(*) from rail_deposit_credits where sweep_tx is null) as n`)) === 0);

  // Minted once per payment.
  const all = await mints();
  const rows = await pg`select deposit_ref, sats::text as sats from bitcoin_deposit_credits`;
  same('each payment on Bitcoin was minted once, for its amount less 0.2%',
    all.map((m) => `${m.ref} ${m.amount}`).sort(), rows.map((r) => `${r.deposit_ref} ${btcDepositSplit(BigInt(r.sats)).net}`).sort());

  // The treasury, from the node's UTXO set: all that was swept, less all that was paid and what miners took.
  const inTreasury = await satsAt(treasury());
  const [flow] = await pg`select (select coalesce(sum(amount_sats), 0) from bitcoin_sweeps where state = 'CONFIRMED')::text as swept,
    (select coalesce(sum(net_sats + fee_sats), 0) from bitcoin_payments where state = 'CONFIRMED')::text as paid`;
  same('the treasury holds, to the satoshi, what was swept less what was paid and its miner fees', inTreasury, BigInt(flow.swept) - BigInt(flow.paid) + byHand);
  const supply = await mbtcSupply();
  check(`every mBTC is backed by bitcoin in the treasury (${toBtc(inTreasury)} BTC for ${show(supply)} mBTC)`, inTreasury >= supply * SAT);

  // And as the engine itself reports it.
  const map = await op.call('GET', '/v1/rails/map');
  const c = map.checks;
  check('the map: everythingMintedIsBacked, in the USD mirror and in mBTC', c.everythingMintedIsBacked === true && c.btcMintedIsBacked === true, JSON.stringify(c));
  check('the map: the hot wallet holds no money that is nobody\'s, in either', c.btcHotWalletEqualsPayouts === true && c.hotWalletEqualsAccounts === true, JSON.stringify(c));
  check('the map: no payout stuck or held', c.noStuckPayouts === true && c.heldPublicPayouts === 0, JSON.stringify(c));
  const r = (await op.call('GET', '/v1/rails/reserves')).find((x: any) => x.network === NET);
  const [over] = await pg`select coalesce(sum(greatest(0, fee_sats - (ceiling_sats - platform_fee_sats))), 0)::text as n from bitcoin_payments where state = 'CONFIRMED'`;
  same('the reserve report counts the miner fee the platform paid above the quotes', String(r?.platformFeeSats), over.n);
  check('the reserve report covers mBTC', r?.covered === true && r.currency === 'BTC' && units(r.backing) === supply && units(r.owed) === 0n && units(r.held) === inTreasury / SAT, JSON.stringify(r));
}

// ---------------------------------------------------------------------------

/** 1. A deposit: seen, credited at one confirmation, minted once in mBTC, swept. The deal is then called off, so its money goes back. */
async function deposit(_st: Stack, op: Session) {
  const d = await openDeal(op, 'BTC', '0.02');
  const supply = await mbtcSupply();
  const dep = await openDeposit(d);
  const sats = BigInt(dep.sats);
  same('the deposit asks for the fewest satoshis that cover the deal after the 0.2%', sats, btcDepositSats(d.toFund));
  check('at an address of its own, with a BIP-21 request for that amount', dep.paymentRequest === `bitcoin:${dep.address}?amount=${toBtc(sats)}`, dep.paymentRequest);
  const txid = await pay(dep.address, sats);
  await until('the engine to see the payment', async () => (await creditState(dep.id)) === 'PENDING');
  // Two more passes over an unmined payment.
  const readAt = async () => Number((await pg`select extract(epoch from last_read_at) * 1000 as at from bitcoin_deposit_addresses where deposit_id = ${dep.id}`)[0].at);
  const first = await readAt();
  await until('two more passes', async () => (await readAt()) > first + 2_000);
  check('in the mempool it is pending: nothing minted', (await creditState(dep.id)) === 'PENDING' && (await mbtcSupply()) === supply);
  await mine(1);
  const view = await credited(d, dep.id);
  const net = depositNet(sats / SAT);
  const row = (await creditRow(dep.id))!;
  check('at one confirmation it is credited, less 0.2%', units(view.credited) === net && row.txid === txid && row.state === 'CREDITED', JSON.stringify({ view, row }));
  same('in mBTC, on the buyer\'s deal address, and nowhere else', [await mbtc(d.buyerAddress), await mbtcSupply()], [net, supply + net]);
  same('and not a unit of the USD mirror', await sx().tokenBalance(d.buyerAddress), 0n);
  await until('the sweep to be sent', async () => (await creditRow(dep.id))?.sweep_id);
  await mine(1);
  await until('the sweep to confirm', async () => (await pg`select state from bitcoin_sweeps where id = ${(await creditRow(dep.id))!.sweep_id}`)[0].state === 'CONFIRMED');
  same('the sweep emptied the deposit address into the treasury', await satsAt(dep.address), 0n);
  const swept = (await depositsOf(d)).find((x) => x.id === dep.id);
  check('the deposit shows its payment as swept', swept.payments.length === 1 && swept.payments[0].swept === true, JSON.stringify(swept));
  await cancelAndRefund(d, net);
}

/** The buyer calls the deal off, and what they paid in comes back to their wallet, on Bitcoin. */
async function cancelAndRefund(d: Deal, credited: bigint) {
  const c = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/cancel`, { refundPermit: await returnPermit(d.buyer, d.buyerVault, d.id) });
  check('the buyer cancels the deal', c.status === 200 && c.body?.state === 'CANCELLED', `${c.status} ${JSON.stringify(c.body).slice(0, 300)}`);
  const p = await paid(d, refundFor('REFUND'), 'the refund');
  const net = await checkPayout(d, p, credited, d.refundWallet, 'the deposit returned');
  await until('the refund to be mined', async () => { await mine(1); return (await satsAt(d.refundWallet)) > 0n; });
  same('the buyer\'s wallet holds it', await satsAt(d.refundWallet), net * SAT);
  same('one movement, and nothing left on the deal address', [(await payoutsOf(d)).length, await mbtc(d.buyerAddress)], [1, 0n]);
}

/** What a deal is worth in every place it can be: what must not move when another deal does. */
async function snapshot(st: Stack, d: Deal) {
  const e = await sx().readDeal(chainDealId(d.id));
  return {
    state: (await repo.get(d.id))!.state, escrow: e.state, released: String(e.released),
    onAddresses: [String(await sx().tokenBalance(d.buyerAddress)), String(await sx().tokenBalance(d.sellerAddress))],
    mbtcOnAddresses: [String(await mbtc(d.buyerAddress)), String(await mbtc(d.sellerAddress))],
    payouts: (await payoutsOf(d)).length, deposits: (await depositsOf(d)).map((x) => [x.network, x.status, x.credited]),
    wallets: d.currency === 'USD' ? [String(await st.origin.balance(d.refundWallet)), String(await st.origin.balance(d.payoutWallet))] : [],
  };
}

/** The USD deal's own way out, on its own rail: both milestones paid and the rest of the fund returned. */
async function finishUsd(st: Stack, d: Deal, from = 1) {
  for (const seq of [1, 2].filter((s) => s >= from)) { await release(d, seq); await paid(d, forMilestone(seq), `USD milestone ${seq}`); }
  await paid(d, refundFor('BUFFER'), 'the rest of the USD guaranty fund');
  same('the USD deal is paid out in full on its own chain, less 0.2%', [await st.origin.balance(d.payoutWallet), await st.origin.balance(d.refundWallet)],
    [withdrawNet(tranche(d, 1)) + withdrawNet(tranche(d, 2)), withdrawNet(d.buffer - d.fee)]);
}

/** 2. A whole BTC deal, beside a USD one that must not notice. */
async function deal(st: Stack, op: Session) {
  const usd = await openDeal(op, 'USD', '100.00');
  await fundAndActivate(st, usd);
  const before = await snapshot(st, usd);

  const d = await openDeal(op, 'BTC', '0.05');
  const wrong = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/securex/deposits`, { network: USD_NET });
  check('the BTC deal takes no deposit on a USD rail', wrong.status === 409 && wrong.body.code === 'DEPOSIT_WRONG_CHAIN', JSON.stringify(wrong));
  const other = await answer(usd.buyer, 'POST', `/v1/deals/${usd.id}/securex/deposits`, { network: NET });
  check('nor the USD deal one on Bitcoin', other.status === 409, JSON.stringify(other));
  const platform = new ethers.Wallet(process.env.SECUREX_PLATFORM_KEY!).address;
  const feesBefore = await mbtc(platform);
  const f = await fundAndActivate(st, d);
  const over = f.credited - d.toFund;
  same('the escrow took the price and the fund, and the platform its fee, in mBTC', await mbtc(platform), feesBefore + d.fee);

  const nets: bigint[] = [];
  for (const seq of [1, 2]) {
    await release(d, seq);
    const p = await paid(d, forMilestone(seq), `milestone ${seq}`);
    nets.push(await checkPayout(d, p, tranche(d, seq), d.payoutWallet, `milestone ${seq}`));
    // Its change is spendable once mined: the next payout spends it.
    await mine(1);
  }
  const back = await paid(d, refundFor('BUFFER'), 'the rest of the guaranty fund');
  const backNet = await checkPayout(d, back, d.buffer - d.fee + over, d.refundWallet, 'the rest of the guaranty fund');
  same('the escrow is settled', (await sx().readDeal(chainDealId(d.id))).state, 'Settled');
  await mine(1);
  same('the seller\'s wallet holds the two payouts, to the satoshi', await satsAt(d.payoutWallet), (nets[0] + nets[1]) * SAT);
  same('the buyer\'s wallet holds the rest of the fund, to the satoshi', await satsAt(d.refundWallet), backNet * SAT);
  same('three payouts and no more; nothing left on the deal addresses', [(await payoutsOf(d)).length, await mbtc(d.buyerAddress), await mbtc(d.sellerAddress)], [3, 0n, 0n]);
  await settleBitcoin();
  await until('the deal addresses to be closed', async () => (await count(pg`select count(*) as n from signing_keys where deal_id = ${d.id} and closed_at is null and subject_id = ${d.seller.userId}`)) === 0);
  check('the seller\'s deal address is closed once the payouts are confirmed', true);

  same('the USD deal beside it did not move', await snapshot(st, usd), before);
  await finishUsd(st, usd);
}

/** 3. A part-funded deal, cancelled. */
async function cancel(_st: Stack, op: Session) {
  const d = await openDeal(op, 'BTC', '0.04');
  const tiny = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/securex/deposits`, { amount: '0.000003' });
  check('a part deposit Bitcoin could not pay back is refused', tiny.status === 409 && tiny.body.code === 'BTC_AMOUNT_TOO_SMALL', JSON.stringify(tiny));
  const dep = await openDeposit(d, units('0.015'));
  await pay(dep.address, BigInt(dep.sats));
  await mine(1);
  const got = units((await credited(d, dep.id)).credited);
  check(`${show(got)} BTC of the ${show(d.toFund)} the deal needs is credited`, got >= units('0.015') && got < d.toFund);
  await cancelAndRefund(d, got);
  const late = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/securex/deposits`, {});
  check('no new deposit opens on it', late.status === 409, JSON.stringify(late));
}

/** How many times the engine's log says `text`. */
const said = (st: Stack, text: string) => st.engine.log().split(text).length - 1;

/** 4. Reorgs, with two confirmations asked, so that a payment can be mined and not yet credited. */
async function reorg(st: Stack, op: Session) {
  await st.engine.kill();
  await st.engine.start({ RAILS_BITCOIN_CONFIRMATIONS: '2' });
  try { await reorgs(st, op); } finally {
    // Back to one, for what comes after; a failure to start says so there, and does not hide what failed here.
    await st.engine.kill();
    await st.engine.start().catch((e) => check('the engine starts again at one confirmation', false, String(e)));
  }
}

async function reorgs(st: Stack, op: Session) {
  // --- before the credit: mined once, taken back, mined again.
  const a = await openDeal(op, 'BTC', '0.03');
  const supply = await mbtcSupply();
  const dep = await openDeposit(a);
  await pay(dep.address, BigInt(dep.sats));
  const [b1] = await mine(1);
  await until('the engine to see it one deep', async () => (await creditRow(dep.id))?.block_hash === b1);
  same('one deep of two, it is pending and nothing is minted', [await creditState(dep.id), await mbtcSupply()], ['PENDING', supply]);
  await replaceFrom(b1, 3);
  await until('the engine to see it back in the mempool', async () => { const r = await creditRow(dep.id); return r?.state === 'PENDING' && r.block_hash === null; });
  same('its block invalidated, three others in its place: still nothing minted', await mbtcSupply(), supply);
  await mine(2);
  const got = units((await credited(a, dep.id)).credited);
  same('mined again and two deep, it is minted, once', [await mbtcSupply(), await mbtc(a.buyerAddress)], [supply + got, got]);

  // --- before the credit, and never back: the depositor's coins spent elsewhere in the winning chain.
  const lost = await openDeposit(a, units('0.001')).catch((e) => e);
  check('the deal is funded: a second deposit is refused', lost instanceof Error && /already holds/.test(lost.message), String(lost?.message ?? JSON.stringify(lost)));
  const b = await openDeal(op, 'BTC', '0.03');
  const gone = await openDeposit(b, units('0.01'));
  const goneTx = await pay(gone.address, BigInt(gone.sats));
  const raw = await btc<any>('getrawtransaction', [goneTx, 1]);
  const [b2] = await mine(1);
  await until('the engine to see it one deep', async () => (await creditRow(gone.id))?.block_hash === b2);
  const prev = await btc<any>('getrawtransaction', [raw.vin[0].txid, 1]);
  const value = toSats(prev.vout[raw.vin[0].vout].value);
  const spend = await btc<string>('createrawtransaction', [[{ txid: raw.vin[0].txid, vout: raw.vin[0].vout }], { [await btc<string>('getnewaddress', [], PAYER)]: toBtc(value - 2_000n) }]);
  const { hex } = await btc<{ hex: string }>('signrawtransactionwithwallet', [spend, [{
    txid: raw.vin[0].txid, vout: raw.vin[0].vout, scriptPubKey: prev.vout[raw.vin[0].vout].scriptPubKey.hex, amount: toBtc(value),
  }]], PAYER);
  await replaceFrom(b2, 4, [hex]);
  await until('the engine to drop it', async () => (await creditRow(gone.id)) === null);
  same('a payment double-spent in the reorg is dropped, never minted', [await mbtcSupply(), await mbtc(b.buyerAddress)], [supply + got, 0n]);
  const cb = await answer(b.buyer, 'POST', `/v1/deals/${b.id}/cancel`, { refundPermit: await returnPermit(b.buyer, b.buyerVault, b.id) });
  check('its deal is cancelled, with nothing to give back', cb.status === 200, JSON.stringify(cb.body).slice(0, 200));

  // --- after the credit.
  const credit = (await creditRow(dep.id))!;
  const depth = (await btc<number>('getblockcount')) - (await btc<any>('getblock', [credit.block_hash])).height + 1;
  const c = await openDeal(op, 'BTC', '0.03');
  const cd = await openDeposit(c);
  await pay(cd.address, BigInt(cd.sats));
  const [b3] = await mine(2);
  const cGot = units((await credited(c, cd.id)).credited);
  const minted = await mbtcSupply();
  check(`(the first credit is ${depth} deep, past the re-check)`, depth > 4);
  const alarms = said(st, 'REORGED_AFTER_CREDIT');
  await replaceFrom(b3, 4);
  await until('the engine to flag it', async () => (await creditState(cd.id)) === 'REORGED_AFTER_CREDIT');
  check('a credited deposit that leaves the chain is REORGED_AFTER_CREDIT, raised in the error log', said(st, 'REORGED_AFTER_CREDIT') > alarms);
  same('nothing burned, nothing minted', [await mbtcSupply(), await mbtc(c.buyerAddress)], [minted, cGot]);
  await mine(2);
  await until('it to be credited again', async () => (await creditState(cd.id)) === 'CREDITED');
  same('two deep again it is CREDITED, and was not minted twice', [await mbtcSupply(), (await mints()).filter((m) => m.to.toLowerCase() === c.buyerAddress.toLowerCase()).length], [minted, 1]);

  // --- a payout reorged out after it confirmed: never paid again.
  await settleBitcoin();
  const r = await answer(c.buyer, 'POST', `/v1/deals/${c.id}/cancel`, { refundPermit: await returnPermit(c.buyer, c.buyerVault, c.id) });
  if (r.status !== 200) throw new Error(`not cancelled: ${r.status} ${JSON.stringify(r.body)}`);
  const p = await paid(c, refundFor('REFUND'), 'the refund');
  const net = await checkPayout(c, p, cGot, c.refundWallet, 'the refund');
  await mine(2);
  const paymentState = async () => (await pg`select state from bitcoin_payments where withdrawal_id = ${p.id}`)[0].state;
  await until('the refund to confirm', async () => (await paymentState()) === 'CONFIRMED');
  const paidIn = await btc<any>('getrawtransaction', [p.payTx, 1]);
  await replaceFrom(paidIn.blockhash, paidIn.confirmations + 2);
  await until('the engine to flag it', async () => (await paymentState()) === 'REORGED_AFTER_PAY');
  await mine(2);
  await until('the refund to confirm again', async () => (await paymentState()) === 'CONFIRMED');
  same('a payout reorged out and mined again was made once', await satsAt(c.refundWallet), net * SAT);

  await cancelAndRefund(a, got);
  await settleBitcoin();
}

/** 5. The engine killed around a payout's broadcast. */
async function crash(st: Stack, op: Session) {
  const d = await openDeal(op, 'BTC', '0.05');
  await fundAndActivate(st, d);
  await settleBitcoin();
  const payment = async (seq: number) => (await pg`select p.state, p.txid, p.raw_tx from bitcoin_payments p join securex_withdrawals w on w.id::text = p.withdrawal_id
    where w.deal_id = ${d.id} and w.purpose = 'PUBLIC_PAYOUT' and w.milestone_seq = ${seq}`)[0] ?? null;
  const known = (txid: string) => btc('getrawtransaction', [txid, 1]).then(() => true, () => false);

  // --- signed and recorded, not sent.
  const held = st.door.hold((m, path) => m === 'POST' && path === '/tx');
  await release(d, 1);
  await Promise.race([held.caught, until('the payout to reach its broadcast', async () => false, 60_000)]);
  const first = await payment(1);
  check('the engine is stopped at the broadcast: the payment is SIGNED, and no node has it', first?.state === 'SIGNED' && !!first.txid && !(await known(first.txid)), JSON.stringify(first?.state));
  await st.engine.kill();
  held.end('drop');
  check('killed there, the payment was never sent', !(await known(first.txid)));
  const sent = st.door.broadcast.length;
  await st.engine.start();
  const p1 = await paid(d, forMilestone(1), 'milestone 1');
  same('restarted, it sends the payment it had signed, not another', p1.payTx, first.txid);
  const net1 = await checkPayout(d, p1, tranche(d, 1), d.payoutWallet, 'milestone 1');
  await mine(2);
  same('sent once; the seller is paid once', [st.door.broadcast.slice(sent).filter((x) => x === first.raw_tx).length, await satsAt(d.payoutWallet)], [1, net1 * SAT]);
  await settleBitcoin();

  // --- sent, and killed before it knew.
  const held2 = st.door.hold((m, path) => m === 'POST' && path === '/tx');
  await release(d, 2);
  await Promise.race([held2.caught, until('the payout to reach its broadcast', async () => false, 60_000)]);
  const second = (await pg`select state, txid, raw_tx from bitcoin_payments where state = 'SIGNED'`)[0];
  await st.engine.kill();
  held2.end('drop');
  await btc('sendrawtransaction', [second.raw_tx]);
  await explorerCaughtUp();
  await st.engine.start();
  const p2 = await paid(d, forMilestone(2), 'milestone 2');
  // Its change is what the rest of the fund is paid from.
  await mine(1);
  await paid(d, refundFor('BUFFER'), 'the rest of the guaranty fund');
  await settleBitcoin();
  const net2 = await checkPayout(d, p2, tranche(d, 2), d.payoutWallet, 'milestone 2');
  check('killed after a node had it and before the record said so, it is recognised, not paid again', [p2.payTx, (await payoutsOf(d)).find((x) => x.reason === 'BUFFER')!.payTx].includes(second.txid), second.txid);
  same('the seller\'s wallet holds the two payouts, to the satoshi', await satsAt(d.payoutWallet), (net1 + net2) * SAT);
  same('three payouts, three payments', [(await payoutsOf(d)).length, await count(pg`select count(*) as n from bitcoin_payments p join securex_withdrawals w on w.id::text = p.withdrawal_id where w.deal_id = ${d.id}`)], [3, 3]);
}

/** 6. The explorer gone in the middle of a pass: hung, then refusing connections, then back. */
async function explorer(st: Stack, op: Session) {
  const usd = await openDeal(op, 'USD', '100.00');
  await fundAndActivate(st, usd);
  const d = await openDeal(op, 'BTC', '0.05');
  await fundAndActivate(st, d);
  await settleBitcoin();

  // Stopped while the pass is reading it: that very request never gets its answer.
  const held = st.door.hold((m, path) => m === 'GET' && path === '/blocks/tip/height');
  await held.caught;
  pauseEsplora();
  try {
    held.end('pass');
    await release(d, 1);
    let t0 = Date.now();
    await release(usd, 1);
    await paid(usd, forMilestone(1), 'USD milestone 1, the explorer hung', 120_000);
    check(`the explorer hung in the middle of a pass: the USD rail pays its milestone (${Math.round((Date.now() - t0) / 1000)} s)`, true);
    const unpaid = async () => (await payoutsOf(d)).filter((p) => p.status === 'PAID').length === 0 && (await count(pg`select count(*) as n from bitcoin_payments where state <> 'CONFIRMED'`)) === 0;
    check('and no Bitcoin payout is made or half made', await unpaid(), showRows(await payoutsOf(d)));
    const map = (await op.call('GET', '/v1/rails/map')).chains;
    check('the map shows Bitcoin unavailable and the USD rail as it is', map.find((c: any) => c.network === NET)?.unavailable === true && map.some((c: any) => c.network === USD_NET && !c.unavailable), JSON.stringify(map));

    // And refusing connections, as a stopped service does.
    await st.door.shut();
    t0 = Date.now();
    await release(usd, 2);
    await paid(usd, forMilestone(2), 'USD milestone 2, the explorer refusing', 120_000);
    check(`refusing connections: the USD rail pays the next one (${Math.round((Date.now() - t0) / 1000)} s)`, true);
    check('still no Bitcoin payout', await unpaid(), showRows(await payoutsOf(d)));
    same('the seller\'s tranche is where it was, or collected, but not burned', (await mbtc(d.sellerAddress)) + (await mbtc(new ethers.Wallet(process.env.SECUREX_HOT_WALLET_KEY!).address)), tranche(d, 1));
  } finally {
    unpauseEsplora();
    await st.door.open();
  }
  await explorerCaughtUp();
  const p1 = await paid(d, forMilestone(1), 'milestone 1, the explorer back');
  await checkPayout(d, p1, tranche(d, 1), d.payoutWallet, 'the explorer back, milestone 1');
  await mine(1);
  await release(d, 2);
  await paid(d, forMilestone(2), 'milestone 2');
  await mine(1);
  await paid(d, refundFor('BUFFER'), 'the rest of the guaranty fund');
  await paid(usd, refundFor('BUFFER'), 'the rest of the USD guaranty fund');
}

/** The treasury's own key, which this script gave the engine: all it holds, split into outputs of `each` satoshis (the last takes the rest). */
async function splitTreasury(each: bigint): Promise<number> {
  const cfg = bitcoinRailConfig()!;
  const params = bitcoinAddressParams(cfg.network);
  const script = p2tr(utils.pubSchnorr(cfg.treasuryKey), undefined, params).script;
  const coins = (await btc<any>('scantxoutset', ['start', [`addr(${treasury()})`]])).unspents as Array<{ txid: string; vout: number; amount: number }>;
  const total = coins.reduce((t, c) => t + toSats(c.amount), 0n);
  const n = Number(total / each) - 1;
  const fee = BigInt(58 * coins.length + 43 * n + 50) * 3n;
  const tx = new Transaction();
  for (const c of coins) tx.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script, amount: toSats(c.amount) }, tapInternalKey: utils.pubSchnorr(cfg.treasuryKey) });
  for (let i = 0; i < n; i++) tx.addOutputAddress(treasury(), i === n - 1 ? total - fee - each * BigInt(n - 1) : each, params);
  tx.sign(cfg.treasuryKey);
  tx.finalize();
  await btc('sendrawtransaction', [tx.hex]);
  byHand -= fee;
  await mine(1);
  return n;
}

/** 7. A treasury in many small outputs: a payout is paid with the platform's allowance, not started beyond it, and paid once a larger output comes. */
async function outputs(st: Stack, op: Session) {
  const d = await openDeal(op, 'BTC', '0.05');
  await fundAndActivate(st, d);
  await settleBitcoin();
  const hot = new ethers.Wallet(process.env.SECUREX_HOT_WALLET_KEY!).address;
  const row = async (seq: number) => (await pg`select id, status, burn_tx, redemption_ref from securex_withdrawals where deal_id = ${d.id} and purpose = 'PUBLIC_PAYOUT' and milestone_seq = ${seq}`)[0] ?? null;

  // --- its quote does not cover the outputs it needs, and the allowance does.
  console.log(`  the treasury is split into ${await splitTreasury(200_000n)} outputs`);
  const used = said(st, 'sat of miner fee above the quote of a payout');
  await release(d, 1);
  const p1 = await paid(d, forMilestone(1), 'milestone 1, with the allowance');
  const net1 = await checkPayout(d, p1, tranche(d, 1), d.payoutWallet, 'with the allowance, milestone 1', DEFAULT_MAX_PLATFORM_FEE);
  check('the platform\'s share is raised in the error log', said(st, 'sat of miner fee above the quote of a payout') > used);
  await settleBitcoin();

  // --- an allowance too small for it: held, nothing burned.
  const held = 'a payout is not started, nothing of it is burned';
  await st.engine.kill();
  await st.engine.start({ RAILS_BITCOIN_MAX_PLATFORM_FEE: '10' });
  let net2: bigint;
  try {
    console.log(`  the treasury is split into ${await splitTreasury(150_000n)} outputs, and the allowance is 10 sat`);
    const before = said(st, held);
    await release(d, 2);
    await until('the payout to be recorded', () => row(2));
    await until('the engine to say it is not started', async () => said(st, held) > before);
    const passes = () => count(pg`select extract(epoch from updated_at) * 1000 as n from rail_cursors where name = ${`bitcoin:${NET}`}`);
    const at = await passes();
    await until('two more passes', async () => (await passes()) > at + 4_000);
    const waiting = (await row(2))!;
    check('beyond the allowance a payout is not started: requested, nothing burned', waiting.status === 'REQUESTED' && waiting.burn_tx === null, JSON.stringify(waiting));
    const rest = await payoutsOf(d).then(refundFor('BUFFER'));
    same('its mBTC is still in the hot wallet, and no payment is planned', [(await mbtc(hot)) - (rest?.status === 'REQUESTED' ? units(rest.gross) : 0n), await count(pg`select count(*) as n from bitcoin_payments where redemption_ref = ${waiting.redemption_ref}`)], [tranche(d, 2), 0]);

    // --- one output large enough, as an operator would send.
    await pay(treasury(), 2_200_000n);
    byHand += 2_200_000n;
    const p2 = await paid(d, forMilestone(2), 'milestone 2, one large output sent');
    net2 = await checkPayout(d, p2, tranche(d, 2), d.payoutWallet, 'one large output sent, milestone 2');
    await paid(d, refundFor('BUFFER'), 'the rest of the guaranty fund');
    await settleBitcoin();
  } finally {
    await st.engine.kill();
    await st.engine.start().catch((e) => check('the engine starts again with the allowance of always', false, String(e)));
  }
  same('the seller\'s wallet holds the two payouts, to the satoshi: the customer paid none of it', await satsAt(d.payoutWallet), (net1 + net2) * SAT);
}

/** 8. A deposit opened while its buyer's address closes: whichever is first, no deposit is left on a closed address. */
async function closing(st: Stack, op: Session) {
  const key = async (d: Deal) => (await pg`select closed_at from signing_keys where deal_id = ${d.id} and subject_id = ${d.buyer.userId}`)[0].closed_at;
  const intents = (d: Deal) => count(pg`select count(*) as n from deposit_intents where deal_id = ${d.id}`);
  const callOff = async (d: Deal) => {
    const r = await answer(d.buyer, 'POST', `/v1/deals/${d.id}/cancel`, { refundPermit: await returnPermit(d.buyer, d.buyerVault, d.id) });
    if (r.status !== 200) throw new Error(`not cancelled: ${r.status} ${JSON.stringify(r.body)}`);
  };

  // --- opened first: the deal is over, and its buyer's address stays open for what the deposit may still bring.
  const a = await openDeal(op, 'BTC', '0.02');
  const dep = await openDeposit(a);
  await callOff(a);
  await until('its seller\'s address to be closed', async () => (await pg`select closed_at from signing_keys where deal_id = ${a.id} and subject_id = ${a.seller.userId}`)[0].closed_at !== null);
  check('a deposit opened before the deal was called off keeps the buyer\'s address open', (await key(a)) === null);
  await pay(dep.address, BigInt(dep.sats));
  await mine(1);
  const back = await paid(a, refundFor('REFUND'), 'what came after the deal was over');
  await checkPayout(a, back, depositNet(BigInt(dep.sats) / SAT), a.refundWallet, 'paid after the deal was over, the deposit');

  // --- closed first: the route is stopped at the explorer, past its own checks; the deal is called off and its address closed.
  let caught: Awaited<ReturnType<typeof answer>> | null = null;
  let d!: Deal;
  for (let i = 0; i < 6 && !caught; i++) {
    d = await openDeal(op, 'BTC', '0.02');
    // Just after a pass, so the next question to the explorer is the route's and not the next pass's.
    const asked = st.door.seen.length;
    await until('a pass', async () => st.door.seen.length > asked, 30_000, 20);
    await until('its end', async () => Date.now() - st.door.seen[st.door.seen.length - 1].at > 250, 30_000, 20);
    const held = st.door.hold((m, path) => m === 'GET' && path === '/block-height/0');
    const opening = answer(d.buyer, 'POST', `/v1/deals/${d.id}/securex/deposits`, { amount: '0.01' });
    await held.caught;
    try {
      await callOff(d);
      await until('the buyer\'s address to be closed', async () => (await key(d)) !== null, 6_000);
    } catch { held.end('pass'); await opening; continue; } // it was a pass that was held: another try
    held.end('pass');
    caught = await opening;
  }
  check('a deposit being opened as the address closed is refused, and nothing is written', caught?.status === 409 && caught.body.code === 'DEAL_CLOSED' && (await intents(d)) === 0, JSON.stringify(caught));
}

/** 9. A BTC deal signed hybrid, ECDSA and ML-DSA-65, as the devnet signs: created, funded, released and paid. */
async function hybrid(st: Stack, op: Session) {
  const verifier = await pqVerifier(process.env.SECUREX_ESCROW!);
  await st.engine.kill();
  await st.engine.start({ SECUREX_HYBRID: 'ml-dsa-65', SECUREX_PQ_VERIFIER: verifier });
  // Kept on for what follows in this run: an open hybrid deal needs its verifier.
  const d = await openDeal(op, 'BTC', '0.05');
  same('the deal is hybrid', (await d.buyer.call('GET', `/v1/deals/${d.id}/securex/pq`)).scheme, 2);
  const f = await fundAndActivate(st, d);
  const binding = await sx().pqBindingOf(chainDealId(d.id));
  check('and so is its escrow: bound to the ML-DSA-65 verifier and the three seats\' keys', binding.verifier.toLowerCase() === verifier.toLowerCase() && binding.commitments.every((x: string) => BigInt(x) !== 0n), JSON.stringify(binding));
  const nets: bigint[] = [];
  for (const seq of [1, 2]) {
    await release(d, seq);
    nets.push(await checkPayout(d, await paid(d, forMilestone(seq), `milestone ${seq}`), tranche(d, seq), d.payoutWallet, `hybrid, milestone ${seq}`));
    await mine(1);
  }
  const rest = await checkPayout(d, await paid(d, refundFor('BUFFER'), 'the rest of the guaranty fund'), d.buffer - d.fee + f.credited - d.toFund, d.refundWallet, 'hybrid, the rest of the guaranty fund');
  await mine(1);
  same('both wallets hold what they are owed, to the satoshi', [await satsAt(d.payoutWallet), await satsAt(d.refundWallet)], [(nets[0] + nets[1]) * SAT, rest * SAT]);
}

const SCENARIOS = { deposit, deal, cancel, reorg, crash, explorer, outputs, closing, hybrid } as const;
export type ScenarioName = keyof typeof SCENARIOS;

/** Run one scenario and close the books after it. True when every check of it passed. */
export async function runScenario(name: ScenarioName, st: Stack): Promise<boolean> {
  const before = failures;
  try {
    await SCENARIOS[name](st, await operatorSession());
  } catch (e) {
    check(`${name}: the scenario went to its end`, false, (e as Error).stack ?? String(e));
  }
  try { await closeBooks(); } catch (e) { check(`${name}: the books could be read`, false, (e as Error).stack ?? String(e)); }
  return failures === before;
}

export const closeDb = () => pg.end({ timeout: 5 });
