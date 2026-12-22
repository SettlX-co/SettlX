// A public deal in BTC paid out: every step in the deal's own token (mBTC) and nothing in the USD one. The escrow is
// created by the real settlement (securex/settlement.ts), the payout pass, the Bitcoin adapter, the withdrawal runner and
// the payment watch are the real ones; the two mirror tokens, the escrow's transfers, the database and Bitcoin are kept
// in memory.
import { p2wpkh, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { bitcoinNetwork } from '@settlx/shared';
import { CurrencyTokenMissingError } from '../fiat/banks';
import { trancheOf } from '../securex/actions';
import { SecurexSettlement, type SettlementDeps } from '../securex/settlement';
import { BitcoinAdapter } from './bitcoin/adapter';
import { Alarms } from './bitcoin/alarms';
import type { BitcoinRailConfig } from './bitcoin/config';
import { scriptOfAddress, type VerifiedChain } from './bitcoin/deposits';
import { FakeChain, fakeTxOfHex, txidOf } from './bitcoin/fake-chain.fixture';
import { MemPayments } from './bitcoin/mem-payments.fixture';
import { bitcoinWithdrawalDeps, bitcoinWithdrawalSplit, watchBitcoinPayments } from './bitcoin/payments';
import { treasuryAddress } from './bitcoin/sweep';
import {
  HELD_ALERT_EVERY_MS, publicPayoutsTick, publicRedemptionSeed, type PublicDealKey, type PublicPayoutDeps, type PublicPayoutRow,
} from './public-payouts';
import { runWithdrawals, type WithdrawalRow, type WithdrawalStatus } from './withdrawals';

const NET = 'bitcoin-testnet' as const;
const N = 2;
const USD = '0x' + 'd5'.repeat(20);
const MBTC = '0x' + 'b7'.repeat(20);
const cfg: BitcoinRailConfig = {
  network: NET, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null, maxPlatformFee: 2_000n,
};
const TREASURY = treasuryAddress(cfg);
const TREASURY_SCRIPT = scriptOfAddress(NET, TREASURY);
const wallet = (n: number) => p2wpkh(pubECDSA(new Uint8Array(32).fill(n)), TEST_NETWORK).address!;
const SELLER_WALLET = wallet(11);
const BUYER_WALLET = wallet(12);

const HOT = '0xHot'; const ESCROW = '0xEscrow'; const PLATFORM = '0xPlatform';
const SELLER = '0xSellerAddr'; const BUYER = '0xBuyerAddr';
const DEAL_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
const DEAL = { id: DEAL_ID, totalAmount: '0.123457', feeBps: 100, buyerId: 'u-buyer', sellerId: 'u-seller', rail: 'CRYPTO', privacy: 'PUBLIC', escrowContractId: null };
const MILESTONES = [{ seq: 1, pct: 30 }, { seq: 2, pct: 70 }];

const key = (over: Partial<PublicDealKey> = {}): PublicDealKey => ({
  id: 'k-seller', subject_id: 'u-seller', deal_id: DEAL_ID, public_key_jwk: SELLER, state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller',
  escrow_contract_id: '0xe1', privacy: 'PUBLIC', rail: 'CRYPTO', chain: NET, currency: 'BTC',
  seller_payout_wallet: SELLER_WALLET, buyer_refund_wallet: BUYER_WALLET, released_seq: null, ...over,
});

/** Both mirrors on one SecureX, the escrow that moves them, the database's rows and a Bitcoin chain. */
function world(over: Partial<PublicDealKey> = {}, extra: PublicDealKey[] = []) {
  const clock = { now: Date.parse('2026-12-22T00:00:00Z') };
  const state = { depositAsItCloses: false, escrow: 'Created', released: null as number | null, rail: true, depositsMoving: 0 };
  const bal = new Map<string, bigint>();
  const at = (token: string, a: string) => bal.get(`${token}:${a}`) ?? 0n;
  /** Every token a balance was read or a transfer made in. */
  const touched = new Set<string>();
  const logs: Array<{ token: string; from: string; to: string; amount: bigint; ref: string; tx: string }> = [];
  const mint = (token: string, to: string, amount: bigint) => { bal.set(`${token}:${to}`, at(token, to) + amount); };
  const move = (token: string, from: string, to: string, amount: bigint) => {
    if (at(token, from) < amount) throw new Error(`${from} holds ${at(token, from)}, not ${amount}`);
    bal.set(`${token}:${from}`, at(token, from) - amount);
    mint(token, to, amount);
    const tx = `0xtx${logs.length + 1}`;
    logs.push({ token, from, to, amount, ref: `${tx}:0`, tx });
    return tx;
  };
  /** The escrow as SettlX created it: in the token of the client that created it. */
  const escrow = { token: '', total: 0n, buffer: 0n, fee: 0n };
  const client = (token: string) => ({
    tokenDecimals: async () => 6,
    tokenBalance: async (a: string) => { touched.add(token); return at(token, a); },
    readDeal: async () => ({ state: state.escrow }),
    createDeal: async (a: any) => { Object.assign(escrow, { token, total: a.total, buffer: a.buffer, fee: a.fee }); return { txHash: '0xc' }; },
  });
  const approvals: string[] = [];
  const hot = (token: string) => ({
    address: HOT,
    ensureIssuerApproval: async () => { approvals.push(token); },
    canCollect: async () => true,
    collect: async (from: string, amount: bigint) => { touched.add(token); return move(token, from, HOT, amount); },
    collectedFrom: async (from: string) => { touched.add(token); return logs.filter((l) => l.token === token && l.from === from && l.to === HOT).map((l) => ({ ...l, block: 1 })); },
  });

  const chain = new FakeChain(NET);
  chain.conflicts = true;
  chain.feeRates = { '3': 4 };
  chain.scriptOf.set(TREASURY, TREASURY_SCRIPT);
  chain.onBroadcast = (hex) => chain.send(fakeTxOfHex(hex)).txid;
  for (const i of [0, 1, 2]) chain.send({ txid: txidOf(`fund-${i}`), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 20_000_000 }] });
  chain.mine(N);
  const payments = new MemPayments();
  const adapter = new BitcoinAdapter(bitcoinNetwork(NET)!, { runtime: () => ({ cfg, mirrorToken: MBTC }), chainOf: () => chain.view(), payments: () => payments });

  const keys = [key(over), key({ id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: BUYER, ...over }), ...extra];
  const rows: Array<PublicPayoutRow & { id: string; status: WithdrawalStatus; burnTx: string | null; payTx: string | null; error: string | null; updatedAt: number }> = [];
  const audits: Array<{ type: string; payload: any }> = [];
  const closed: string[] = [];
  const said: string[] = [];
  const alerts: Array<{ m: string; x: any }> = [];
  const deps: PublicPayoutDeps = {
    repo: {
      openSecurexDealKeys: async () => keys.filter((k) => !closed.includes(k.id)).map((k) => ({ ...k, released_seq: k.released_seq ?? state.released })),
      latestReleasedSeq: async (d) => keys.find((k) => k.deal_id === d)?.released_seq ?? state.released,
      publicCollectRefs: async (d) => rows.filter((r) => r.dealId === d).map((r) => r.collectRef),
      recordPublicPayout: async (r) => {
        if (rows.some((x) => x.collectRef === r.collectRef)) return false;
        rows.push({ ...r, id: `w-${rows.length + 1}`, status: 'REQUESTED', burnTx: null, payTx: null, error: null, updatedAt: clock.now });
        return true;
      },
      collectRefOwner: async (ref) => { const r = rows.find((x) => x.collectRef === ref); return r ? { dealId: r.dealId, heldBy: 'PUBLIC_PAYOUT' as const } : null; },
      dealReturnRefsAmong: async () => new Set(),
      closeDealKey: async (id) => { closed.push(id); },
      closeBtcBuyerDealKey: async (id) => { if (state.depositAsItCloses) return false; closed.push(id); return true; },
      recordAudit: async (_d, _a, type, payload) => { audits.push({ type, payload }); },
      bitcoinMoneyMoving: async (d) => ({
        payouts: rows.filter((r) => r.dealId === d && !(r.status === 'PAID' && [...payments.rows.values()].some((p) => p.redemptionRef === r.redemptionRef && p.state === 'CONFIRMED'))).length,
        deposits: state.depositsMoving,
      }),
    },
    sx: client(USD),
    hotWallet: hot(USD),
    inDealToken: async (d) => {
      if (d.currency !== 'BTC') return null;
      if (!state.rail) throw new CurrencyTokenMissingError('BTC');
      return { token: MBTC, sx: client(MBTC), hotWallet: hot(MBTC) };
    },
    addressOf: (jwk) => String(jwk),
    canReceive: async (network, address, gross) => (network === NET ? adapter.canPay(address, gross) : true),
    redemption: async (network, destination, gross, ref) => (network === NET
      ? adapter.publicRedemption(destination, gross, publicRedemptionSeed(ref)) : { redemptionRef: `usd:${ref}`, payoutNonce: '7' }),
    // Asked for a BTC deal, it would pay a USD loan from mBTC.
    loans: { repayFromReturn: async (d) => { if (d === DEAL_ID) throw new Error('a BTC deal has no loan'); return 0n; }, collectRefsRepaid: async () => [] },
    log: (m) => { said.push(m); },
    alert: (m, x) => { alerts.push({ m, x }); },
    alarms: new Alarms(() => clock.now, HELD_ALERT_EVERY_MS),
    now: () => clock.now,
  };
  const chainAlarms = new Alarms(() => clock.now);
  /** The Bitcoin pass's payout half: burn in the token the rail is given, pay, watch. */
  const pay = async () => {
    const view = chain.view() as VerifiedChain;
    await runWithdrawals(bitcoinWithdrawalDeps(cfg, {
      mirrorToken: MBTC, chain: view, store: payments, alarms: chainAlarms, now: () => clock.now,
      sx: { withToken: (token) => ({ redeemWithPermit: async (owner, amount) => { move(token, owner, '0xBurned', amount); return { txHash: '0xburn' }; } }) },
      rows: {
        pending: async () => rows.filter((r) => r.network === NET && ['REQUESTED', 'BURNED', 'HELD'].includes(r.status)).map((r): WithdrawalRow => ({
          id: r.id, status: r.status, holder: r.holder, destination: r.destination, gross: BigInt(r.gross), net: BigInt(r.net), fee: BigInt(r.fee),
          redemptionRef: r.redemptionRef, permitDeadline: BigInt(r.permitDeadline), permitSignature: r.permitSignature, purpose: r.purpose, burnTx: r.burnTx, updatedAt: r.updatedAt,
        })),
        update: async (id, patch) => { Object.assign(rows.find((r) => r.id === id)!, patch, { updatedAt: clock.now }); },
      },
    }));
    await watchBitcoinPayments({ network: NET, confirmations: N, treasuryKey: cfg.treasuryKey, chain: view, store: payments, alarms: chainAlarms, now: () => clock.now });
  };
  /** Satoshis a wallet was paid on Bitcoin, in transactions of at least `depth` blocks. */
  const received = async (address: string) => {
    const script = scriptOfAddress(NET, address);
    chain.scriptOf.set(address, script);
    return (await chain.view().utxos(address)).reduce((s, u) => s + BigInt(u.value), 0n);
  };
  const create = () => new SecurexSettlement({
    sx: client(MBTC), env: async () => ({ chainId: 90210n, escrow: ESCROW, decimals: 6, platform: PLATFORM }),
    dealKey: async (u: string) => (u === 'u-buyer' ? BUYER : SELLER), dealPq: async () => null,
  } as unknown as SettlementDeps).provision(DEAL as any);
  const fund = () => {
    move(escrow.token, BUYER, ESCROW, escrow.total + escrow.buffer);
    move(escrow.token, ESCROW, PLATFORM, escrow.fee);
    state.escrow = 'Active';
  };
  const release = (seq: number) => {
    move(escrow.token, ESCROW, SELLER, trancheOf({ milestones: MILESTONES } as any, escrow.total, seq));
    state.released = seq;
    if (seq === 2) { move(escrow.token, ESCROW, BUYER, escrow.buffer - escrow.fee); state.escrow = 'Settled'; }
  };
  const tick = () => publicPayoutsTick(deps);
  return { clock, state, at, mint, move, touched, escrow, approvals, chain, payments, keys, rows, audits, closed, said, alerts, deps, pay, received, create, fund, release, tick };
}

describe('a public BTC deal, from its escrow to the wallets', () => {
  it('pays each tranche and the unused fund in BTC from mBTC, the fee to SettlX in mBTC, and touches no USD token', async () => {
    const w = world();
    await w.create();
    // 0.123457 BTC at 1%, with the 10% guaranty fund, in mBTC units as the escrow truncates them.
    expect(w.escrow).toEqual({ token: MBTC, total: 123_457n, buffer: 12_345n, fee: 1_234n });
    w.mint(MBTC, BUYER, 135_802n);
    await w.tick();
    expect(w.rows).toEqual([]); // the buyer's deposit, not a refund: the escrow has not taken it
    w.fund();
    expect(w.at(MBTC, PLATFORM)).toBe(1_234n);

    w.release(1);
    expect(await w.tick()).toEqual({ queued: 1 });
    // 200 vB x 4 sat/vB x 1.5 = 1200 sat of miner fee: 12 units, on top of the 0.2%.
    const first = bitcoinWithdrawalSplit(37_037n, 12n);
    expect(w.rows).toEqual([expect.objectContaining({
      party: 'SELLER', purpose: 'PUBLIC_PAYOUT', milestoneSeq: 1, network: NET, destination: SELLER_WALLET, holder: HOT,
      gross: '37037', fee: first.fee.toString(), net: first.net.toString(), permitSignature: '0x', payoutNonce: null,
    })]);
    expect(w.approvals).toEqual([MBTC]);
    expect(w.at(MBTC, HOT)).toBe(37_037n);
    await w.pay();
    expect(w.at(MBTC, HOT)).toBe(0n);
    expect(w.rows[0]).toMatchObject({ status: 'PAID', burnTx: '0xburn' });
    expect(await w.received(SELLER_WALLET)).toBe(first.net * 100n);
    w.chain.mine(N); await w.pay();

    w.release(2);
    expect(await w.tick()).toEqual({ queued: 2 });
    await w.pay();
    const second = bitcoinWithdrawalSplit(86_420n, 12n);
    const fund = bitcoinWithdrawalSplit(11_111n, 12n);
    expect(await w.received(SELLER_WALLET)).toBe((first.net + second.net) * 100n);
    expect(await w.received(BUYER_WALLET)).toBe(fund.net * 100n);
    expect(w.rows.map((r) => [r.party, r.gross, r.reason])).toEqual([['SELLER', '37037', null], ['SELLER', '86420', null], ['BUYER', '11111', 'BUFFER']]);

    // Paid at the broadcast, not over: the addresses stay open until the payments are buried.
    await w.tick();
    expect(w.rows.every((r) => r.status === 'PAID')).toBe(true);
    expect(w.closed).toEqual([]);
    w.chain.mine(N); await w.pay();
    await w.tick();
    expect(w.closed.sort()).toEqual(['k-buyer', 'k-seller']);

    expect([...w.touched]).toEqual([MBTC]);
    for (const a of [HOT, ESCROW, SELLER, BUYER]) expect([a, w.at(MBTC, a)]).toEqual([a, 0n]);
    expect(w.at(MBTC, PLATFORM)).toBe(1_234n);
    expect(w.alerts).toEqual([]);
  });

  it("refunds a cancelled deal's deposit in BTC", async () => {
    const w = world({ state: 'CANCELLED', escrow_contract_id: null });
    w.mint(MBTC, BUYER, 50_000n);
    await w.tick(); await w.pay();
    expect(w.rows.map((r) => [r.party, r.purpose, r.reason])).toEqual([['BUYER', 'PUBLIC_REFUND', 'REFUND']]);
    expect(await w.received(BUYER_WALLET)).toBe(bitcoinWithdrawalSplit(50_000n, 12n).net * 100n);
  });

  it('never asks the loans about a BTC deal: a loan is in USD', async () => {
    const w = world();
    w.state.escrow = 'Active';
    w.mint(MBTC, BUYER, 40_000n);
    expect(await w.tick()).toEqual({ queued: 1 });
    expect(w.said).toEqual(expect.not.arrayContaining([expect.stringMatching(/loan/)]));
  });
});

describe('a BTC payout that cannot be made now is held, never failed and never closed', () => {
  const over = async () => {
    const w = world();
    w.state.escrow = 'Settled';
    w.mint(MBTC, SELLER, 60n);
    w.chain.feeRates = { '3': 90 }; // 270 units of miner fee: more than the tranche
    return w;
  };

  it('a tranche the miner fee has outgrown stays on its address, said at error level at a limited rate, and is paid once the fee falls', async () => {
    const w = await over();
    await w.tick(); await w.tick();
    expect([w.at(MBTC, SELLER), w.rows, w.closed]).toEqual([60n, [], ['k-buyer']]);
    expect(w.alerts).toEqual([{ m: expect.stringMatching(/held/i), x: expect.objectContaining({ dealId: DEAL_ID, party: 'SELLER', gross: '60' }) }]);
    expect(w.audits.map((a) => a.type)).toEqual(['PUBLIC_PAYOUT_BLOCKED']);
    expect(w.audits[0].payload.reason).toMatch(/miner fee/);
    w.clock.now += HELD_ALERT_EVERY_MS;
    await w.tick();
    expect(w.alerts).toHaveLength(2);
    w.chain.feeRates = { '3': 1 };
    expect(await w.tick()).toEqual({ queued: 1 });
    expect(w.rows[0]).toMatchObject({ gross: '60', status: 'REQUESTED' });
  });

  it('with no fee to be quoted (none, or above the cap) it waits, blaming no wallet, and says so', async () => {
    const w = world({ deal_id: 'd-noquote' });
    w.state.escrow = 'Active';
    w.mint(MBTC, SELLER, 40_000n);
    w.chain.feeRates = { '3': 101 };
    await w.tick(); await w.tick();
    expect([w.rows, w.audits, w.at(MBTC, SELLER)]).toEqual([[], [], 40_000n]);
    expect(w.alerts).toHaveLength(1);
  });

  it('a fee that rises between the collection and its row leaves it in the hot wallet, unrecorded and alerted, and the other party is still paid', async () => {
    const w = world();
    w.state.escrow = 'Settled';
    w.mint(MBTC, SELLER, 60n); w.mint(MBTC, BUYER, 40_000n);
    w.chain.feeRates = { '3': 1 };
    const inToken = w.deps.inDealToken;
    w.deps.inDealToken = async (d) => {
      const own = (await inToken(d))!;
      return { ...own, hotWallet: { ...own.hotWallet, collect: async (from, amount) => { if (from === SELLER) w.chain.feeRates = { '3': 90 }; return own.hotWallet.collect(from, amount); } } };
    };
    await w.tick();
    expect(w.rows.map((r) => [r.party, r.gross])).toEqual([['BUYER', '40000']]);
    expect(w.at(MBTC, HOT)).toBe(40_060n);
    expect(w.alerts).toEqual([{ m: expect.stringMatching(/hot wallet/), x: expect.objectContaining({ party: 'SELLER', amount: '60' }) }]);
    expect(w.closed).toEqual([]);
    w.chain.feeRates = { '3': 1 };
    expect(await w.tick()).toEqual({ queued: 1 });
    expect(w.rows.map((r) => [r.party, r.gross])).toEqual([['BUYER', '40000'], ['SELLER', '60']]);
  });

  it("keeps the buyer's address open while a Bitcoin deposit can still be minted to it, and refunds what lands late", async () => {
    const w = world({ state: 'CANCELLED', escrow_contract_id: null });
    w.state.depositsMoving = 1;
    await w.tick();
    expect(w.closed).toEqual(['k-seller']);
    w.mint(MBTC, BUYER, 40_000n);
    w.state.depositsMoving = 0;
    expect(await w.tick()).toEqual({ queued: 1 });
    expect(w.closed).toEqual(['k-seller']);
  });
});

describe('a BTC deal whose token or chain cannot be told', () => {
  const usdDeal = (): PublicDealKey => key({
    id: 'k-usd', deal_id: 'd-usd', currency: null, chain: 'ethereum-sepolia', public_key_jwk: '0xUsdSeller', seller_payout_wallet: '0x00000000000000000000000000000000000000A1', buyer_refund_wallet: null,
  });

  it('is left alone while its rail is off, never read in USD, and the pass goes on to the next deal', async () => {
    const w = world({}, [usdDeal()]);
    w.state.rail = false; w.state.escrow = 'Settled';
    w.mint(MBTC, SELLER, 40_000n); w.mint(USD, SELLER, 5n); w.mint(USD, '0xUsdSeller', 1_000_000n);
    expect(await w.tick()).toEqual({ queued: 1 });
    await w.tick();
    expect(w.rows.map((r) => [r.dealId, r.network, r.gross])).toEqual([['d-usd', 'ethereum-sepolia', '1000000']]);
    expect(w.closed).toEqual(['k-usd']);
    expect([w.at(USD, SELLER), w.at(MBTC, SELLER)]).toEqual([5n, 40_000n]);
    expect(w.alerts).toEqual([{ m: expect.stringMatching(/token/), x: expect.objectContaining({ dealId: DEAL_ID }) }]);
  });

  it('its buyer address stays open when a deposit is opened as it closes, and closes on the next pass (I5)', async () => {
    const w = world();
    w.state.escrow = 'Settled';
    w.state.depositAsItCloses = true;
    await w.tick();
    expect(w.closed).toEqual(['k-seller']);
    w.state.depositAsItCloses = false;
    await w.tick();
    expect(w.closed).toEqual(['k-seller', 'k-buyer']);
  });

  it('is held when nothing gives it a token of its own', async () => {
    const w = world();
    w.state.escrow = 'Settled';
    w.deps.inDealToken = async () => null;
    w.mint(USD, SELLER, 5n);
    await w.tick();
    expect([w.rows, w.closed, w.touched.size]).toEqual([[], [], 0]);
    expect(w.alerts).toHaveLength(1);
  });

  it.each([
    ['a USD deal stamped on a Bitcoin network', { currency: null, chain: NET }],
    ['a BTC deal stamped on a USD chain', { currency: 'BTC', chain: 'ethereum-sepolia' }],
  ])('%s is held: paid out, it would turn one currency into the other', async (_what, over) => {
    const w = world(over);
    w.state.escrow = 'Settled';
    w.mint(USD, SELLER, 1_000_000n); w.mint(MBTC, SELLER, 1_000_000n);
    await w.tick();
    expect([w.rows, w.closed, w.touched.size]).toEqual([[], [], 0]);
    expect(w.alerts).toEqual([{ m: expect.stringMatching(/currency/), x: expect.objectContaining({ dealId: DEAL_ID }) }]);
  });
});
