import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { amountsOf, chainDealId } from './securex/actions';
import { availableRails, type Network } from './rails/runtime';
import { stellarRail, devnetReceiver, assetBalance } from './rails/stellar';
import { sepoliaRail } from './rails/sepolia';
import { depositNet, withdrawNet } from './rails/fees';
import { publicFundedNet } from './rails/reserve';

/**
 * Platform modes, part B, end to end: a public crypto deal on each test
 * chain, funded on its own chain, paid out to the seller's wallet milestone
 * by milestone, the over-payment and the unused buffer back to the buyer's
 * wallet, its money set aside on its chain while it runs -- through the real
 * routes, with the running service's rails watching, minting, collecting,
 * burning and paying.
 *
 *   tsx src/e2e-public-crypto.ts                       (every rail configured here)
 *   tsx src/e2e-public-crypto.ts stellar-testnet       (one of them)
 *
 * For each of ethereum-sepolia and stellar-testnet that this deployment runs:
 *
 *   two public crypto users, KYC approved -> a public crypto deal on that
 *   chain, carrying the public fee (1%), with a refund wallet this script
 *   made -> on Stellar a payout wallet that cannot receive is refused at
 *   accept -> the seller accepts with a payout wallet and the payout permit
 *   -> a deal-address withdrawal is refused -> a deposit on another chain is
 *   refused -> the buyer opens the deal's deposit and pays a little MORE than
 *   asked with the devnet helpers -> while it is credited and once funded,
 *   the chain's reserve holds it and a secure user's withdrawal capacity
 *   there leaves it alone -> finalise needs the refund permit -> activation
 *   -> the over-payment comes back (OVERPAYMENT) -> milestone 1, then 2 ->
 *   each tranche paid to the seller's wallet, the unused buffer back to the
 *   buyer's (BUFFER), all less 0.2%, PAID, the wallets' balances on the
 *   chain matching -> the reserve is released.
 *
 *   Then, on the same chain, a deal cancelled before funding: the buyer
 *   deposits, the seller cannot cancel, the buyer cancels (asked first for
 *   the refund permit) -> CANCELLED, audited, not cancellable again, its
 *   finalisation and deposits closed -> the deposit refunded to the refund
 *   wallet (REFUND), less 0.2%, PAID -> nothing left reserved.
 *
 * Once: a secure deal carries the secure fee (2%), and a public fiat deal is
 * still refused PUBLIC_FUNDING_NOT_READY.
 *
 * Run ON THE HOST, against the running service, with the service's .env (it
 * reads the database, mints operator sessions and pays test deposits with
 * the rails' own devnet keys, as the other e2e scripts do). Payouts wait for
 * the chain's hot wallet: if a vault refill is needed, a payout stays queued
 * (REQUESTED / BURNED) and the wait ends at E2E_PAYOUT_WAIT_MS with the rows
 * printed.
 *
 * Exits non-zero on any failed check.
 */

const CHAINS: Network[] = ['ethereum-sepolia', 'stellar-testnet'];
const TOTAL = process.env.E2E_PUBLIC_AMOUNT ?? '100.00';
/** What the buyer sends beyond what the deposit asks: comes back as OVERPAYMENT. */
const EXTRA = process.env.E2E_PUBLIC_EXTRA ?? '2.50';
const minutes = (v: string | undefined, d: number) => (v ? Number(v) : d * 60_000);
const CREDIT_WAIT_MS = minutes(process.env.E2E_CREDIT_WAIT_MS, 15);
const ROW_WAIT_MS = minutes(process.env.E2E_ROW_WAIT_MS, 10);
const PAYOUT_WAIT_MS = minutes(process.env.E2E_PAYOUT_WAIT_MS, 30);

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  if (s instanceof Renewing) await s.fresh();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(s ? { cookie: `settlx_session=${s.cookie}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

async function refusedWith(what: string, status: number, code: string | null, p: Promise<{ status: number; body: any }>) {
  const r = await p;
  check(what, r.status === status && (code === null || r.body?.code === code), `${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

/** Poll `fn` every 5 s until `ok`, or until `ms` has passed: then the last value, and `timedOut`. */
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<{ value: T; timedOut: boolean }> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (ok(value)) return { value, timedOut: false };
    if (Date.now() > end) return { value, timedOut: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/**
 * A session renewed before it can expire: a run takes 30-40 minutes, longer
 * than an operator session (15 min) or a customer's. Renewed through the same
 * helper that made it, every RENEW_MS.
 */
const RENEW_MS = 8 * 60_000;
class Renewing extends Session {
  private at = Date.now();
  constructor(s: Session, private renew: () => Promise<Session>) { super(s.cookie, s.userId); }
  async fresh(): Promise<void> {
    if (Date.now() - this.at < RENEW_MS) return;
    this.cookie = (await this.renew()).cookie;
    this.at = Date.now();
  }
  async call(method: string, path: string, body?: unknown): Promise<any> {
    await this.fresh();
    return super.call(method, path, body);
  }
}

async function login(email: string, password: string, userId: string): Promise<Session> {
  const res = await fetch(`${API}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie || body.mfaRequired) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, userId);
}

const repo = new DealRepository();

/**
 * A customer made by SettlX (no signup limit), signed in, KYC approved, in
 * the mode asked. SettlX makes people public and crypto by default; made
 * public again through the admin route if that ever changes.
 */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string, mode: 'PUBLIC' | 'SECURE' = 'PUBLIC'): Promise<Session> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-public-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E public ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Public Trading', countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-public-crypto.ts' });
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== mode) await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: mode.toLowerCase() });
  return s;
}

const DEAL = {
  totalAmount: TOTAL, buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
  assetDescription: 'E2E public crypto cashew, 1 t',
};
const createDeal = (buyer: Session, sellerId: string, extra: Record<string, unknown>) =>
  answer(buyer, 'POST', '/v1/deals', { ...DEAL, sellerId, ...extra });

async function submit(buyer: Session, dealId: string, milestones = [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }]) {
  await buyer.call('PUT', `/v1/deals/${dealId}/milestones`, { milestones });
  await buyer.call('POST', `/v1/deals/${dealId}/submit`);
}

/** A wallet on `chain` that can be paid (on Stellar: an account trusting USDC), and its balance in SecureX units. */
async function walletOn(chain: Network): Promise<string> {
  return chain === 'stellar-testnet' ? devnetReceiver(stellarRail()!) : ethers.Wallet.createRandom().address;
}
async function walletBalance(chain: Network, address: string, decimals: number): Promise<bigint> {
  if (chain === 'stellar-testnet') return assetBalance(stellarRail()!, address, decimals);
  return (await sepoliaRail()!.token.balanceOf(address)) as bigint;
}

/** What the operator's bridge map says one chain reserves, holds and owes. */
async function mapOf(op: Session, chain: Network, decimals: number) {
  const m = await op.call('GET', '/v1/rails/map');
  const c = (m.chains ?? []).find((x: any) => x.network === chain);
  if (!c) throw new Error(`the bridge map has no ${chain}`);
  const u = (v: string) => ethers.parseUnits(String(v), decimals);
  return { reserved: u(c.reserved), held: u(c.held), owed: u(c.owed), minted: u(c.mintedOnSecurex) };
}

type Payout = {
  id: string; purpose: string; party: string; milestoneSeq: number | null; reason: string | null; network: string;
  destination: string; gross: string; fee: string; net: string; status: string; payTx: string | null;
  error: string | null; heldReason: string | null;
};

const showRows = (rows: Payout[]) => rows.map((r) =>
  `${r.purpose}${r.milestoneSeq ? ` m${r.milestoneSeq}` : ''}${r.reason ? ` ${r.reason}` : ''} ${r.gross} -> ${r.status}`
  + `${r.heldReason ? ` (held: ${r.heldReason})` : ''}${r.error ? ` [${r.error}]` : ''}`).join('; ') || 'no rows';

/** Why a wait for payouts ended without them PAID, said plainly. */
function explainUnpaid(chain: Network, rows: Payout[]) {
  for (const r of rows.filter((x) => x.status !== 'PAID')) {
    const what = `${r.purpose}${r.milestoneSeq ? ` milestone ${r.milestoneSeq}` : ''}${r.reason ? ` ${r.reason}` : ''} of ${r.gross}`;
    if (r.status === 'REQUESTED' || r.status === 'BURNED') {
      console.error(`       QUEUED ${what}: ${r.status}; the ${chain} hot wallet is probably short and waiting for a vault refill (see /v1/rails/reserves), not a failure of the deal`);
    } else if (r.status === 'HELD') {
      console.error(`       HELD ${what}: ${r.heldReason ?? r.error ?? 'no reason given'}`);
    } else {
      console.error(`       ${r.status} ${what}: ${r.error ?? ''}`);
    }
  }
}

interface Secure {
  holder: Session;
}

async function runChain(chain: Network, op: Session, secure: Secure | null, decimals: number) {
  console.log(`\n== ${chain} ==`);
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const base = (v: string) => ethers.parseUnits(String(v), decimals);
  const cfg = securex()!;

  const buyer = await person(op, 'BUYER', `${chain}-buyer`);
  const seller = await person(op, 'SELLER', `${chain}-seller`);
  const [bp, sp] = [await buyer.call('GET', '/v1/me/profile'), await seller.call('GET', '/v1/me/profile')];
  check('buyer and seller are public, on crypto rails', bp.mode === 'PUBLIC' && sp.mode === 'PUBLIC' && bp.rails !== 'FIAT' && sp.rails !== 'FIAT',
    `${bp.mode}/${bp.rails} ${sp.mode}/${sp.rails}`);
  check(`${chain} is a chain a public crypto deal can use`, (bp.availableChains ?? []).includes(chain), JSON.stringify(bp.availableChains));

  // ---- the deal: public, crypto, on this chain, the public fee -------------
  const refundWallet = await walletOn(chain);
  const payoutWallet = await walletOn(chain);
  const fees = await op.call('GET', '/v1/admin/fees');
  const c = await createDeal(buyer, seller.userId!, { rail: 'CRYPTO', chain, buyerRefundWallet: refundWallet });
  check('a public crypto deal is created on this chain', c.status === 201, `${c.status} ${JSON.stringify(c.body)}`);
  const id: string | undefined = c.body?.id;
  if (!id) throw new Error('no deal to go on with');
  let deal = await repo.get(id);
  check('stamped public, crypto, its chain, the refund wallet',
    deal?.privacy === 'PUBLIC' && deal?.rail === 'CRYPTO' && deal?.chain === chain && deal?.buyerRefundWallet === refundWallet,
    JSON.stringify(deal && { p: deal.privacy, r: deal.rail, c: deal.chain, w: deal.buyerRefundWallet }));
  check('it carries the public deal fee, 1% (the setting)', deal?.feeBps === 100 && fees.dealFeePublicBps === 100,
    `deal ${deal?.feeBps}, setting ${fees.dealFeePublicBps}`);
  await submit(buyer, id);
  deal = await repo.get(id);
  if (deal?.settlementChain !== 'securex') {
    check('the deal settles on SecureX (public payouts run there only)', false, String(deal?.settlementChain));
    return;
  }

  // ---- accept: a wallet that can receive, and the payout permit ------------
  if (chain === 'stellar-testnet') {
    await refusedWith('a Stellar payout wallet with no account and no USDC trustline is refused at accept', 409, 'WALLET_CANNOT_RECEIVE',
      answer(seller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: Keypair.random().publicKey() }));
  }
  const sellerVault = randomBytes(32);
  await registerKey(seller, sellerVault, id);
  const sAct = await signStep(seller, sellerVault, id, 'activate');
  const pp = await seller.call('GET', `/v1/deals/${id}/securex/return-permit`);
  check('the seller is asked for a payout permit', pp.needed === true && pp.kind === 'PAYOUT', JSON.stringify({ needed: pp.needed, kind: pp.kind }));
  await refusedWith('accepting without the payout permit is refused', 409, 'PAYOUT_PERMIT_REQUIRED',
    answer(seller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: payoutWallet, signature: sAct.signature }));
  const sw = await dealWallet(sellerVault, id);
  const payoutPermit = { signature: await sw.signTypedData(pp.payload.domain, pp.payload.types, pp.payload.value), deadline: pp.deadline };
  const acc = await answer(seller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: payoutWallet, signature: sAct.signature, payoutPermit });
  deal = await repo.get(id);
  check('the seller accepts with a payout wallet on the deal\'s chain and the payout permit',
    acc.status === 200 && deal?.state === 'ACCEPTED' && deal?.sellerPayoutWallet === payoutWallet, `${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);
  if (deal?.state !== 'ACCEPTED') throw new Error('not accepted');

  // ---- what a public deal never does ---------------------------------------
  await refusedWith('the seller cannot withdraw from their deal address (read)', 403, 'ACCOUNT_SECURE_ONLY',
    answer(seller, 'GET', `/v1/deals/${id}/securex/withdrawals`));
  await refusedWith('nor ask to (a withdrawal to a destination of their choosing)', 403, 'ACCOUNT_SECURE_ONLY',
    answer(seller, 'POST', `/v1/deals/${id}/securex/withdrawals`, { network: chain, amount: '1', destination: payoutWallet }));
  const buyerVault = randomBytes(32);
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  const other = availableRails().find((n) => n !== chain) ?? 'bnb-testnet';
  await refusedWith(`a deposit on another chain (${other}) is refused`, 409, 'DEPOSIT_WRONG_CHAIN',
    answer(buyer, 'POST', `/v1/deals/${id}/securex/deposits`, { network: other }));
  const view = await buyer.call('GET', `/v1/deals/${id}/securex/deposits`);
  check('the deposits view offers the deal\'s chain only',
    JSON.stringify((view.rails ?? []).map((r: any) => r.network)) === JSON.stringify([chain]), JSON.stringify(view.rails));

  // ---- the deposit: on its chain, a little more than asked -----------------
  const reservedBefore = (await mapOf(op, chain, decimals)).reserved;
  await op.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const dep = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, {});
  check('the deal\'s deposit opens on its own chain', dep.network === chain, dep.network);
  const { toFund } = amountsOf({ totalAmount: deal.totalAmount, feeBps: Number(deal.feeBps) }, decimals);
  check('it asks for just enough that, less 0.2%, the price and the buffer are covered',
    base(dep.net) >= toFund && base(dep.net) - toFund < 10n ** BigInt(Math.max(decimals - 3, 0)), `${dep.amount} -> ${dep.net} for ${units(toFund)}`);
  // The over-payment: a second deposit for EXTRA, opened while the first is
  // still open (a buyer may bring up to the whole shortfall another way), so
  // together they bring more than the deal needs. Both are paid through the
  // engine's own devnet route: its rail and its nonce manager on the shared
  // operator key, never a second one in this process.
  const extra = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, { amount: EXTRA });
  const paidGross = BigInt(dep.amountUnits) + BigInt(extra.amountUnits);
  for (const d of [dep, extra]) {
    const paid = await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${d.id}/devnet-pay`, {});
    console.log(`  paid ${d.amount} on ${chain}: ${paid.txHash}`);
  }
  console.log(`  paid ${units(paidGross)} in all (the deal asked ${dep.amount})`);

  const ours = (f: any) => (f.deposits ?? []).filter((x: any) => x.id === dep.id || x.id === extra.id);
  const credited = await waitFor(() => buyer.call('GET', `/v1/deals/${id}/securex/deposits`),
    (f: any) => ours(f).length === 2 && ours(f).every((x: any) => x.status === 'CREDITED'), CREDIT_WAIT_MS);
  const both = ours(credited.value);
  const creditedNet: bigint = both.reduce((t: bigint, x: any) => t + base(x.credited), 0n);
  check('both payments were credited to the buyer\'s deal address, each less 0.2%',
    !credited.timedOut && creditedNet === depositNet(BigInt(dep.amountUnits)) + depositNet(BigInt(extra.amountUnits)),
    credited.timedOut ? `timed out: ${JSON.stringify(both)}` : JSON.stringify(both));
  if (credited.timedOut) throw new Error('the deposits were not credited');
  check('together more than the deal needs', creditedNet > toFund, `${units(creditedNet)} vs ${units(toFund)}`);
  const reservedFunding = (await mapOf(op, chain, decimals)).reserved - reservedBefore;
  check('while it waits for finalise, the chain reserves what the deposit brought', reservedFunding === creditedNet,
    `${units(reservedFunding)} vs ${units(creditedNet)}`);

  // ---- finalise: the refund permit, then activation -------------------------
  const bAct = await signStep(buyer, buyerVault, id, 'activate');
  await refusedWith('finalising without the refund permit is refused', 409, 'REFUND_PERMIT_REQUIRED',
    answer(buyer, 'POST', `/v1/deals/${id}/finalise/cosign`, { activateSignature: bAct.signature }));
  const rp = await buyer.call('GET', `/v1/deals/${id}/securex/return-permit`);
  check('the buyer is asked for a refund permit', rp.needed === true && rp.kind === 'REFUND', JSON.stringify({ needed: rp.needed, kind: rp.kind }));
  const bw = await dealWallet(buyerVault, id);
  const refundPermit = { signature: await bw.signTypedData(rp.payload.domain, rp.payload.types, rp.payload.value), deadline: rp.deadline };
  // Given first, as the app does: it takes the address's permit nonce, and the
  // funding permit is signed after it, on the next one.
  await buyer.call('POST', `/v1/deals/${id}/securex/return-permit`, refundPermit);
  const bPermit = await signStep(buyer, buyerVault, id, 'permit');
  const fin = await answer(buyer, 'POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: bAct.signature, refundPermit, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
  });
  check('finalised with the refund permit: the deal is activated', fin.status === 200 && fin.body?.status === 'EXECUTED',
    `${fin.status} ${JSON.stringify(fin.body).slice(0, 300)}`);
  const onChain = await cfg.sx.readDeal(chainDealId(id));
  check('the escrow is Active, funded from the deposit', onChain.state === 'Active', onChain.state);
  check('the deal is ACTIVE in SettlX', (await repo.get(id))?.state === 'ACTIVE', (await repo.get(id))?.state);
  if (onChain.state !== 'Active') throw new Error('not activated');
  const overGross = creditedNet - toFund;

  // ---- the over-payment comes back, before anything is released ------------
  const payouts = () => buyer.call('GET', `/v1/deals/${id}/payouts`).then((r) => r.payouts as Payout[]);
  const over = await waitFor(payouts, (rows) => rows.some((r) => r.reason === 'OVERPAYMENT'), ROW_WAIT_MS);
  const overRow = over.value.find((r) => r.reason === 'OVERPAYMENT');
  check('the over-payment is refunded to the buyer\'s wallet (OVERPAYMENT)',
    !!overRow && overRow.purpose === 'PUBLIC_REFUND' && overRow.destination === refundWallet && overRow.network === chain,
    overRow ? JSON.stringify(overRow) : `timed out: ${showRows(over.value)}`);
  check('for exactly what was sent beyond the funding, less 0.2%',
    !!overRow && base(overRow.gross) === overGross && base(overRow.net) === withdrawNet(overGross),
    overRow ? `${overRow.gross} -> ${overRow.net}, expected ${units(overGross)} -> ${units(withdrawNet(overGross))}` : 'no row');

  // ---- the money set aside on its chain --------------------------------------
  const fundedNet = publicFundedNet({ totalAmount: deal.totalAmount, feeBps: Number(deal.feeBps) }, decimals);
  const mapNow = await mapOf(op, chain, decimals);
  check('once funded, the chain reserves what the escrow holds for the parties (price + buffer - fee)',
    mapNow.reserved - reservedBefore === fundedNet, `${units(mapNow.reserved - reservedBefore)} vs ${units(fundedNet)}`);
  if (secure) {
    const w = await secure.holder.call('GET', '/v1/account/withdrawals');
    const a = (w.availability ?? []).find((x: any) => x.network === chain);
    const heldFree = mapNow.held - mapNow.owed;
    const bound = (mapNow.minted < heldFree ? mapNow.minted : heldFree) - mapNow.reserved;
    const ceiling = bound > 0n ? bound : 0n;
    check(`a secure user's withdrawal capacity on ${chain} leaves the reserve alone`,
      !!a && base(a.available) <= ceiling,
      a ? `available ${a.available}, held ${units(mapNow.held)} - owed ${units(mapNow.owed)}, minted ${units(mapNow.minted)}, reserved ${units(mapNow.reserved)} -> at most ${units(ceiling)}`
        : JSON.stringify(w.availability));
    console.log(`  --   ${chain}: secure capacity ${a?.available ?? '?'} with ${units(mapNow.reserved)} reserved (balance ${w.balance})`);
  } else {
    console.log('  --   no secure account with test money here: the secure capacity check is skipped');
  }

  // ---- milestone 1, then the last ---------------------------------------------
  const tranches = new Map<number, bigint>();
  for (const [seq, executor, vault] of [[1, seller, sellerVault], [2, buyer, buyerVault]] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await op.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: (await signStep(executor, vault, id, `release-${seq}`)).signature });
    const after = await cfg.sx.readDeal(chainDealId(id));
    const released = seq === 1 ? after.released : after.released - (tranches.get(1) ?? 0n);
    tranches.set(seq, released);
    console.log(`  milestone ${seq} released: ${units(released)}`);
    // Each tranche is collected and recorded on its own before the next is released.
    const got = await waitFor(payouts, (rows) => rows.some((r) => r.purpose === 'PUBLIC_PAYOUT' && r.milestoneSeq === seq), ROW_WAIT_MS);
    const row = got.value.find((r) => r.purpose === 'PUBLIC_PAYOUT' && r.milestoneSeq === seq);
    check(`milestone ${seq} is queued as a payout to the seller's wallet on ${chain}`,
      !!row && row.destination === payoutWallet && row.network === chain, row ? JSON.stringify(row) : `timed out: ${showRows(got.value)}`);
    check(`for the tranche released, less 0.2%`, !!row && base(row.gross) === released && base(row.net) === withdrawNet(released),
      row ? `${row.gross} -> ${row.net}, released ${units(released)}` : 'no row');
  }
  const settled = await cfg.sx.readDeal(chainDealId(id));
  check('the escrow settled the deal', settled.state === 'Settled', settled.state);
  // What the last release hands back to the buyer: the buffer less the deal
  // fee the escrow took out of it at activation (securex/actions amountsOf).
  const { buffer, fee } = amountsOf({ totalAmount: deal.totalAmount, feeBps: Number(deal.feeBps) }, decimals);
  const bufferBack = buffer - fee;
  check('the seller was released the whole price', (tranches.get(1)! + tranches.get(2)!) === settled.total,
    `${units(tranches.get(1)! + tranches.get(2)!)} vs ${units(settled.total)}`);

  // ---- everything PAID, the wallets hold it ----------------------------------------
  const sellerNet = withdrawNet(tranches.get(1)!) + withdrawNet(tranches.get(2)!);
  const buyerNet = withdrawNet(overGross) + withdrawNet(bufferBack);
  const done = await waitFor(async () => {
    const rows = await payouts();
    return {
      rows,
      seller: await walletBalance(chain, payoutWallet, decimals).catch(() => -1n),
      buyer: await walletBalance(chain, refundWallet, decimals).catch(() => -1n),
    };
  }, (v) => v.rows.length >= 4 && v.rows.every((r) => r.status === 'PAID') && v.seller === sellerNet && v.buyer === buyerNet, PAYOUT_WAIT_MS);
  const rows = done.value.rows;
  const bufferRow = rows.find((r) => r.reason === 'BUFFER');
  check('the unused buffer is refunded to the buyer\'s wallet (BUFFER), less 0.2%',
    !!bufferRow && bufferRow.destination === refundWallet && base(bufferRow.gross) === bufferBack && base(bufferRow.net) === withdrawNet(bufferBack),
    bufferRow ? `${bufferRow.gross} -> ${bufferRow.net}, expected ${units(bufferBack)}` : showRows(rows));
  check('four movements in all: two payouts, the over-payment and the buffer',
    rows.length === 4 && rows.filter((r) => r.purpose === 'PUBLIC_PAYOUT').length === 2
      && rows.filter((r) => r.purpose === 'PUBLIC_REFUND').length === 2, showRows(rows));
  check('every one on the deal\'s chain, to a stamped wallet',
    rows.every((r) => r.network === chain && (r.destination === payoutWallet || r.destination === refundWallet)), showRows(rows));
  const paid = rows.length > 0 && rows.every((r) => r.status === 'PAID' && !!r.payTx);
  check('every payout and refund is PAID, with its transaction', paid, showRows(rows));
  if (!paid) explainUnpaid(chain, rows);
  check(`the seller's wallet holds the price less 0.2% (${units(sellerNet)})`, done.value.seller === sellerNet, units(done.value.seller));
  check(`the buyer's wallet holds the over-payment and the buffer less 0.2% (${units(buyerNet)})`, done.value.buyer === buyerNet, units(done.value.buyer));
  if (done.timedOut) console.error(`       waited ${Math.round(PAYOUT_WAIT_MS / 60_000)} min: ${showRows(rows)}`);
  for (const r of rows) if (r.payTx) console.log(`  ${r.purpose}${r.milestoneSeq ? ` m${r.milestoneSeq}` : ''}${r.reason ? ` ${r.reason}` : ''}: ${r.payTx}`);

  // ---- nothing reserved once it is all paid out ----------------------------------------
  if (paid) {
    const freed = await waitFor(() => mapOf(op, chain, decimals), (m) => m.reserved - reservedBefore <= 0n, ROW_WAIT_MS);
    check('once paid out, nothing of the deal stays reserved on the chain', !freed.timedOut,
      `${units(freed.value.reserved - reservedBefore)} still reserved`);
  }
  check('nothing is left on the deal addresses',
    (await cfg.sx.tokenBalance(buyerAddr)) === 0n && (await cfg.sx.tokenBalance(sw.address)) === 0n,
    `${units(await cfg.sx.tokenBalance(buyerAddr))} / ${units(await cfg.sx.tokenBalance(sw.address))}`);
  check('a public deal writes no account entry', (await answer(buyer, 'GET', '/v1/account')).body?.balances?.length === 0);
}

/**
 * Cancelled before funding: the buyer deposits, then calls the deal off.
 * The deposit comes back to the refund wallet (REFUND), less 0.2%, and
 * nothing of it stays reserved.
 */
async function cancelBeforeFunding(chain: Network, op: Session, decimals: number) {
  console.log(`\n== ${chain}: cancelled before funding ==`);
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const base = (v: string) => ethers.parseUnits(String(v), decimals);

  const buyer = await person(op, 'BUYER', `${chain}-cancel-buyer`);
  const seller = await person(op, 'SELLER', `${chain}-cancel-seller`);
  const refundWallet = await walletOn(chain);
  const c = await createDeal(buyer, seller.userId!, { rail: 'CRYPTO', chain, buyerRefundWallet: refundWallet });
  const id: string | undefined = c.body?.id;
  if (!id) throw new Error(`no deal to cancel: ${c.status} ${JSON.stringify(c.body)}`);
  await submit(buyer, id);
  const sellerVault = randomBytes(32);
  await registerKey(seller, sellerVault, id);
  const sAct = await signStep(seller, sellerVault, id, 'activate');
  const pp = await seller.call('GET', `/v1/deals/${id}/securex/return-permit`);
  const sw = await dealWallet(sellerVault, id);
  const payoutPermit = { signature: await sw.signTypedData(pp.payload.domain, pp.payload.types, pp.payload.value), deadline: pp.deadline };
  const acc = await answer(seller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: await walletOn(chain), signature: sAct.signature, payoutPermit });
  if (acc.status !== 200) throw new Error(`not accepted: ${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);

  // ---- the deposit, exactly what is asked ------------------------------------
  const reservedBefore = (await mapOf(op, chain, decimals)).reserved;
  // A finalisation opened before the cancel: the cancel closes it.
  await op.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const buyerVault = randomBytes(32);
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  const dep = await buyer.call('POST', `/v1/deals/${id}/securex/deposits`, {});
  const paidGross = BigInt(dep.amountUnits);
  // Through the engine's own devnet route: its nonce manager on the shared operator key.
  const { txHash: payTx } = await buyer.call('POST', `/v1/deals/${id}/securex/deposits/${dep.id}/devnet-pay`, {});
  console.log(`  paid ${units(paidGross)} on ${chain}: ${payTx}`);
  const credited = await waitFor(() => buyer.call('GET', `/v1/deals/${id}/securex/deposits`),
    (f: any) => f.deposits?.[0]?.status === 'CREDITED', CREDIT_WAIT_MS);
  if (credited.timedOut) throw new Error(`the deposit was not credited: ${JSON.stringify(credited.value.deposits?.[0])}`);
  const creditedNet = base(credited.value.deposits[0].credited);
  check('the deposit is credited to the buyer\'s deal address, less 0.2%', creditedNet === depositNet(paidGross),
    `${units(creditedNet)} for ${units(paidGross)}`);

  // ---- the cancel ----------------------------------------------------------------
  await refusedWith('the seller cannot cancel the deal', 403, null, answer(seller, 'POST', `/v1/deals/${id}/cancel`, {}));
  await refusedWith('the buyer cancelling without the refund permit is asked for it', 409, 'REFUND_PERMIT_REQUIRED',
    answer(buyer, 'POST', `/v1/deals/${id}/cancel`, {}));
  const rp = await buyer.call('GET', `/v1/deals/${id}/securex/return-permit`);
  check('the buyer is asked for a refund permit', rp.needed === true && rp.kind === 'REFUND', JSON.stringify({ needed: rp.needed, kind: rp.kind }));
  const bw = await dealWallet(buyerVault, id);
  const refundPermit = { signature: await bw.signTypedData(rp.payload.domain, rp.payload.types, rp.payload.value), deadline: rp.deadline };
  const cancelled = await answer(buyer, 'POST', `/v1/deals/${id}/cancel`, { refundPermit });
  check('the buyer cancels the deal with the refund permit', cancelled.status === 200 && cancelled.body?.state === 'CANCELLED',
    `${cancelled.status} ${JSON.stringify(cancelled.body).slice(0, 300)}`);
  check('the deal is CANCELLED in SettlX', (await repo.get(id))?.state === 'CANCELLED', (await repo.get(id))?.state);
  const audit = await repo.getAudit(id);
  check('the cancel is audited', audit.some((e: any) => e.eventType === 'DEAL_CANCELLED' && e.payload?.by === 'BUYER'),
    audit.map((e: any) => e.eventType).join(', '));
  await refusedWith('cancelling again is refused', 409, 'DEAL_NOT_CANCELLABLE', answer(buyer, 'POST', `/v1/deals/${id}/cancel`, {}));
  const bAct = await signStep(buyer, buyerVault, id, 'activate');
  await refusedWith('the finalisation proposed before the cancel can no longer be co-signed', 409, null,
    answer(buyer, 'POST', `/v1/deals/${id}/finalise/cosign`, { activateSignature: bAct.signature }));
  await refusedWith('no new deposit can be opened on it', 409, null, answer(buyer, 'POST', `/v1/deals/${id}/securex/deposits`, {}));

  // ---- the deposit comes back to the refund wallet ------------------------------
  const payouts = () => buyer.call('GET', `/v1/deals/${id}/payouts`).then((r) => r.payouts as Payout[]);
  const got = await waitFor(async () => ({
    rows: await payouts(),
    wallet: await walletBalance(chain, refundWallet, decimals).catch(() => -1n),
  }), (v) => v.rows.some((r) => r.reason === 'REFUND' && r.status === 'PAID') && v.wallet === withdrawNet(creditedNet), PAYOUT_WAIT_MS);
  const rows = got.value.rows;
  const row = rows.find((r) => r.reason === 'REFUND');
  check('the deposit is refunded to the buyer\'s refund wallet on the deal\'s chain (REFUND)',
    !!row && row.purpose === 'PUBLIC_REFUND' && row.destination === refundWallet && row.network === chain,
    row ? JSON.stringify(row) : `timed out: ${showRows(rows)}`);
  check('for all of it, less 0.2%', !!row && base(row.gross) === creditedNet && base(row.net) === withdrawNet(creditedNet),
    row ? `${row.gross} -> ${row.net}, expected ${units(creditedNet)} -> ${units(withdrawNet(creditedNet))}` : 'no row');
  check('one movement only', rows.length === 1, showRows(rows));
  check('PAID, with its transaction', !!row && row.status === 'PAID' && !!row.payTx, row ? `${row.status} ${row.payTx ?? ''}` : 'no row');
  if (row && row.status !== 'PAID') explainUnpaid(chain, rows);
  check(`the refund wallet holds the deposit less 0.2% (${units(withdrawNet(creditedNet))})`, got.value.wallet === withdrawNet(creditedNet),
    units(got.value.wallet));
  if (row?.payTx) console.log(`  PUBLIC_REFUND REFUND: ${row.payTx}`);
  const left = await securex()!.sx.tokenBalance(buyerAddr);
  check('nothing is left on the buyer\'s deal address', left === 0n, units(left));
  const freed = await waitFor(() => mapOf(op, chain, decimals), (m) => m.reserved - reservedBefore <= 0n, ROW_WAIT_MS);
  check('nothing of the cancelled deal stays reserved on the chain', !freed.timedOut,
    `${units(freed.value.reserved - reservedBefore)} still reserved`);
}

/** A secure deal carries 2%, and public fiat is still not funded (part C). */
async function onceChecks(op: Session, secureBuyer: Session, secureSeller: Session) {
  console.log('\n== fees and public fiat ==');
  const fees = await op.call('GET', '/v1/admin/fees');
  check('the fee settings: 2% secure, 1% public', fees.dealFeeSecureBps === 200 && fees.dealFeePublicBps === 100, JSON.stringify(fees));
  const s = await createDeal(secureBuyer, secureSeller.userId!, { rail: 'CRYPTO' });
  const sd = s.body?.id ? await repo.get(s.body.id) : null;
  check('a new secure deal carries the secure fee, 2%', s.status === 201 && sd?.privacy === 'SECURE' && sd?.feeBps === 200,
    `${s.status} ${sd?.privacy} ${sd?.feeBps}`);

  // Public fiat: created and accepted, as in e2e-modes, then every funding entry refused.
  const fb = await person(op, 'BUYER', 'fiat-buyer');
  const fs = await person(op, 'SELLER', 'fiat-seller');
  for (const x of [fb, fs]) await x.call('PUT', '/v1/me/rails', { rails: 'FIAT' });
  await op.call('POST', '/v1/admin/fiat-currencies', { code: 'EUR' });
  const ba = await fb.call('POST', '/v1/me/bank-accounts', { holderName: 'E2E Public Fiat Buyer', accountNumber: `FR76${Date.now()}`, currency: 'EUR' });
  const sa = await fs.call('POST', '/v1/me/bank-accounts', { holderName: 'E2E Public Fiat Seller', accountNumber: `FR76${Date.now()}1`, currency: 'EUR' });
  await op.call('POST', `/v1/admin/bank-accounts/${ba.id}/verify`, { updatedAt: ba.updatedAt });
  await op.call('POST', `/v1/admin/bank-accounts/${sa.id}/verify`, { updatedAt: sa.updatedAt });
  const f = await createDeal(fb, fs.userId!, { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: ba.id });
  check('a public fiat deal is created', f.status === 201, `${f.status} ${JSON.stringify(f.body)}`);
  const fid: string | undefined = f.body?.id;
  if (!fid) return;
  await submit(fb, fid, [{ seq: 1, title: 'Delivered', pct: 100 }]);
  const fdeal = await repo.get(fid);
  const body: Record<string, unknown> = { sellerBankAccountId: sa.id };
  if (fdeal?.settlementChain === 'securex') {
    const v = randomBytes(32);
    await registerKey(fs, v, fid);
    body.signature = (await signStep(fs, v, fid, 'activate')).signature;
  }
  const acc = await answer(fs, 'POST', `/v1/deals/${fid}/accept`, body);
  check('and accepted', acc.status === 200, `${acc.status} ${JSON.stringify(acc.body).slice(0, 200)}`);
  await refusedWith('finalising a public fiat deal is still refused', 409, 'PUBLIC_FUNDING_NOT_READY',
    answer(op, 'POST', `/v1/deals/${fid}/finalise/propose`, {}));
  if (fdeal?.settlementChain === 'securex') {
    await refusedWith('and so is a deposit into it', 409, 'PUBLIC_FUNDING_NOT_READY',
      answer(fb, 'POST', `/v1/deals/${fid}/securex/deposits`, { network: availableRails()[0] }));
  }
  await refusedWith('and a bank transfer to fund it', 409, 'PUBLIC_FUNDING_NOT_READY',
    answer(fb, 'POST', '/v1/transfers/bank/request', { amount: '1100', currency: 'EURC', dealId: fid }));
}

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  const decimals = await cfg.sx.tokenDecimals();
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const asked = process.argv.slice(2) as Network[];
  const wanted = asked.length ? CHAINS.filter((c) => asked.includes(c)) : CHAINS;
  console.log(`Platform modes, part B: public crypto deals, end to end (deal ${TOTAL}, over-payment ${EXTRA})`);

  // A secure user with test money: whose withdrawal capacity must not reach the reserve.
  const secureBuyer = await person(op, 'BUYER', 'secure-buyer', 'SECURE');
  const secureSeller = await person(op, 'SELLER', 'secure-seller', 'SECURE');
  const topup = await answer(secureBuyer, 'POST', '/v1/account/devnet-topup', {});
  const secure: Secure | null = topup.status === 200 ? { holder: secureBuyer } : null;
  if (!secure) console.log(`  --   no test money for a secure account here (${topup.status} ${topup.body?.code ?? ''}): its capacity check is skipped`);

  const rails = availableRails();
  for (const chain of wanted) {
    if (!rails.includes(chain)) {
      console.log(`\n--   ${chain}: no rail configured on this deployment, skipped`);
      continue;
    }
    try {
      await runChain(chain, op, secure, decimals);
    } catch (e) {
      check(`${chain}: the run went to the end`, false, String((e as Error).message ?? e));
    }
    try {
      await cancelBeforeFunding(chain, op, decimals);
    } catch (e) {
      check(`${chain}: the cancel run went to the end`, false, String((e as Error).message ?? e));
    }
  }
  try {
    await onceChecks(op, secureBuyer, secureSeller);
  } catch (e) {
    check('fees and public fiat: the checks went to the end', false, String((e as Error).message ?? e));
  }
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
