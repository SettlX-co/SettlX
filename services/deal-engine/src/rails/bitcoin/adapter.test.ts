import { p2tr, p2wpkh, utils, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { BTC_UNITS, bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import { depositGrossOn, withdrawNet } from '../fees';
import { checkLegs, freeOn, railLimitsOf } from '../availability';
import { depositQuote, withdrawalAmounts } from '../rail';
import { runWithdrawals, type WithdrawalRow } from '../withdrawals';
import { BitcoinAdapter, BitcoinDevnetDepositUnsupportedError, BitcoinPaymentPendingError, BITCOIN_BLOCK_SECONDS } from './adapter';
import type { BitcoinRailConfig } from './config';
import { depositAddress } from './derive';
import { scriptOfAddress } from './deposits';
import { FakeChain, fakeTxOfHex, txidOf } from './fake-chain.fixture';
import { bip21, btcDecimal, btcDepositSats, btcDepositSplit } from './fees';
import { MemPayments } from './mem-payments.fixture';
import type { DepositAddressRow, DepositAddressStore } from './open-deposit';
import {
  bitcoinWithdrawalDeps, bitcoinWithdrawalSplit, payBitcoinWithdrawal, quoteMinerFee, type BitcoinPaymentRecord,
} from './payments';
import { bitcoinReserveReport, PHASE_A_NOTE } from './reserve';
import { treasuryAddress } from './sweep';

/**
 * The Bitcoin adapter (adapter.ts) against an in-memory chain and stores:
 * what it answers for each member of RailAdapter, the quote it gives a deposit
 * and a withdrawal (never the EVM arithmetic), findPayment's three answers,
 * and the reserve figures it reports. Registration with the environment is in
 * adapter.registry.test.ts.
 */

const NET = 'bitcoin-testnet' as const;
const N = 2;
const MBTC = '0x' + 'b7'.repeat(20);
const cfg: BitcoinRailConfig = {
  network: NET, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: 5_000_000n, maxPlatformFee: 2_000n,
};
const TREASURY = treasuryAddress(cfg);
const TREASURY_SCRIPT = scriptOfAddress(NET, TREASURY);
const ORIGIN = bitcoinOriginId(NET, bitcoinNetwork(NET)!.genesisHash);
const key = (n: number) => new Uint8Array(32).fill(n);
const DEST = p2wpkh(pubECDSA(key(11)), TEST_NETWORK).address!;
const DEST_TR = p2tr(utils.pubSchnorr(key(12)), undefined, TEST_NETWORK).address!;
const MAINNET_DEST = p2wpkh(pubECDSA(key(16)), NETWORK).address!;

class MemAddresses implements DepositAddressStore {
  readonly rows: DepositAddressRow[] = [];
  readonly tried: DepositAddressRow[] = [];
  async reserve(r: DepositAddressRow) {
    this.tried.push(r);
    const mine = this.rows.find((x) => x.depositId === r.depositId);
    if (mine) return mine;
    if (this.rows.some((x) => x.address === r.address || (x.network === r.network && x.index === r.index))) return 'taken' as const;
    this.rows.push({ ...r });
    return 'reserved' as const;
  }
}

function setup(opts: { utxos?: number[]; unconfirmed?: number[] } = {}) {
  const chain = new FakeChain(NET);
  chain.conflicts = true;
  chain.feeRates = { '1': 20, '3': 4, '6': 2, '144': 1 };
  chain.scriptOf.set(TREASURY, TREASURY_SCRIPT);
  chain.onBroadcast = (hex) => chain.send(fakeTxOfHex(hex)).txid;
  for (const [i, v] of (opts.utxos ?? [1_000_000]).entries()) {
    chain.send({ txid: txidOf(`fund-${i}`), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: v }] });
  }
  chain.mine(N);
  for (const [i, v] of (opts.unconfirmed ?? []).entries()) {
    chain.send({ txid: txidOf(`late-${i}`), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: v }] });
  }
  const payments = new MemPayments();
  const addresses = new MemAddresses();
  const view = chain.view();
  let refs = 0;
  const adapter = new BitcoinAdapter(bitcoinNetwork(NET)!, {
    runtime: () => ({ cfg, mirrorToken: MBTC }),
    chainOf: () => view,
    addresses: () => addresses,
    payments: () => payments,
    newRef: () => `0x${(++refs).toString(16).padStart(64, '0')}`,
  });
  return { chain, view, payments, addresses, adapter };
}

describe('the Bitcoin adapter: what it is', () => {
  it('is a BTC rail in the mBTC mirror, with its label, block time, origin and units, and no cap per payment', async () => {
    const { adapter } = setup();
    expect(adapter).toMatchObject({ kind: 'bitcoin', network: NET, currency: 'BTC' });
    expect(adapter.mirrorToken()).toBe(MBTC);
    expect(adapter.assetCode()).toBe('BTC');
    expect(adapter.label()).toBe('Bitcoin Testnet3');
    expect(adapter.testnet()).toBe(true);
    expect(adapter.blockSeconds()).toBe(BITCOIN_BLOCK_SECONDS);
    expect(adapter.originId()).toBe(ORIGIN);
    expect(await adapter.units()).toBe(BTC_UNITS);
    expect(await adapter.maxPerWithdrawal()).toBeNull();
    expect(adapter.describe()).toEqual({
      network: NET, kind: 'bitcoin', label: 'Bitcoin Testnet3', testnet: true, explorerTx: 'https://mempool.space/testnet/tx/{tx}', decimals: 6,
    });
    // No test payments: the devnet flag is never set, whatever the deployment.
    expect(await adapter.view(true)).toMatchObject({ asset: { code: 'BTC', token: MBTC }, devnet: false });
  });

  it('is not configured, and answers no rail, for another network or with no runtime; a refused configuration reads as not configured', () => {
    const other = new BitcoinAdapter(bitcoinNetwork('bitcoin-regtest')!, { runtime: () => ({ cfg, mirrorToken: MBTC }) });
    expect(other.configured()).toBe(false);
    expect(() => other.originId()).toThrow('this deployment has no bitcoin-regtest rail');
    const none = new BitcoinAdapter(bitcoinNetwork(NET)!, { runtime: () => null });
    expect(none.configured()).toBe(false);
    expect(() => none.mirrorToken()).toThrow(`this deployment has no ${NET} rail`);
    const refused = new BitcoinAdapter(bitcoinNetwork(NET)!, { runtime: () => { throw new Error('mainnet is not enabled'); } });
    expect(refused.configured()).toBe(false);
  });

  it('checks a destination is an address of its network, and knows only its own refusals as permanent', () => {
    const { adapter } = setup();
    expect(adapter.validateDestination(DEST)).toBeNull();
    expect(adapter.validateDestination(MAINNET_DEST)).toMatch(/Bitcoin Testnet|network/i);
    expect(adapter.validateDestination('0x' + '11'.repeat(20))).not.toBeNull();
    expect(adapter.permanentPayoutError('bitcoin payout refused for good: dust')).toBe(true);
    expect(adapter.permanentPayoutError('invalid address')).toBe(false);
  });

  it('refuses a devnet deposit, naming the funded test wallet route: a test network cannot mint on demand', async () => {
    const { adapter } = setup();
    await expect(adapter.devnetDeposit('tb1q', 1_000n)).rejects.toBeInstanceOf(BitcoinDevnetDepositUnsupportedError);
    await expect(adapter.devnetDeposit('tb1q', 1_000n)).rejects.toThrow(/funded test wallet/);
  });

  it('says what the treasury can pay now: its outputs N deep, in mirror units, less one dust change', async () => {
    const { adapter } = setup({ utxos: [1_000_000, 500_050], unconfirmed: [700_000] });
    // (1 000 000 + 500 050 - 330) / 100, rounded down; the unconfirmed output is not spendable yet.
    expect(await adapter.hotBalance(6)).toBe(14_997n);
  });
});

describe('the Bitcoin adapter: deposits', () => {
  it('opens the deposit its own address and quotes it the Bitcoin way (btcDepositSats), with the BIP-21 request', async () => {
    const { adapter, addresses } = setup();
    const opened = await adapter.openDeposit('dep-1', { net: 998_000n });
    const { address } = depositAddress(cfg, 'dep-1');
    const sats = btcDepositSats(998_000n);
    const { sats: _s, ...split } = btcDepositSplit(sats);
    expect(opened).toEqual({ account: address, origin: ORIGIN, quote: split, paymentRequest: `bitcoin:${address}?amount=${btcDecimal(sats)}` });
    expect(addresses.rows).toHaveLength(1);
    // What the routes record: the adapter's quote, through the same helper they use.
    expect(depositQuote(opened, { net: 998_000n }, BTC_UNITS)).toEqual(split);
  });

  it('never quotes with the EVM arithmetic (depositGrossOn), which asks one mirror unit too many here', async () => {
    const { adapter } = setup();
    // 7 units: 700 sat land 7 after the truncated fee; depositGrossOn(7, BTC_UNITS) would ask 800 sat.
    expect(depositGrossOn(7n, BTC_UNITS)).toBe(8n);
    const opened = await adapter.openDeposit('dep-7', { net: 7n });
    expect(depositQuote(opened, { net: 7n }, BTC_UNITS)).toEqual({ gross: 7n, fee: 0n, net: 7n });
    expect(opened.paymentRequest).toMatch(/\?amount=0\.000007$/);
    for (const net of [1n, 2n, 3n, 5n, 6n, 8n, 13n, 99n, 499n, 500n, 501n, 997n, 998_000n, 123_456_789n]) {
      const q = depositQuote(await adapter.openDeposit(`d-${net}`, { net }), { net }, BTC_UNITS);
      const { sats: _s, ...want } = btcDepositSplit(btcDepositSats(net));
      if (q.gross !== want.gross || q.net < net) throw new Error(`net ${net}: quoted ${q.gross}, the Bitcoin quote is ${want.gross}`);
    }
  });

  it('quotes what an account says it will send, and asks no amount when none is given', async () => {
    const { adapter } = setup();
    const sent = await adapter.openDeposit('acc-1', { gross: 1_000_000n });
    expect(sent.quote).toEqual({ gross: 1_000_000n, fee: 2_000n, net: 998_000n });
    expect(sent.paymentRequest).toBe(bip21(NET, sent.account, 100_000_000n));
    const open = await adapter.openDeposit('acc-2');
    expect(open.quote).toBeUndefined();
    expect(open.paymentRequest).toBe(`bitcoin:${open.account}`);
  });

  it('steps past an address another deposit holds (the collision retry), up to the attempt cap', async () => {
    const { adapter, addresses } = setup();
    const first = depositAddress(cfg, 'dep-x', 0);
    addresses.rows.push({ depositId: 'someone-else', network: NET, address: first.address, index: first.index, attempt: 0 });
    const opened = await adapter.openDeposit('dep-x', { net: 1_000n });
    expect(opened.account).toBe(depositAddress(cfg, 'dep-x', 1).address);
    expect(addresses.tried.map((r) => r.attempt)).toEqual([0, 1]);
  });
});

describe('the Bitcoin adapter: withdrawals', () => {
  it('fixes the miner fee quote on the redemption: fee and net are bitcoinWithdrawalSplit, and every row writer takes them', async () => {
    const { adapter, view } = setup();
    const minerFee = await quoteMinerFee(cfg, DEST, 5_000n, { chain: view });
    const split = bitcoinWithdrawalSplit(5_000n, minerFee);
    const r = await adapter.prepareWithdrawal(DEST, 5_000n);
    expect(r).toEqual({ redemptionRef: expect.stringMatching(/^0x[0-9a-f]{64}$/), payoutNonce: null, fee: split.fee, net: split.net, minerFee });
    expect(withdrawalAmounts(5_000n, r as any, withdrawNet)).toEqual({ fee: split.fee.toString(), net: split.net.toString() });
    // The 0.2% alone (what a Stellar or EVM row carries) is not what a Bitcoin row is written with.
    expect(split.fee).toBeGreaterThan(5_000n - withdrawNet(5_000n));
  });

  it('refuses another network, an amount that does not cover the fees, dust, the treasury and our own deposit addresses', async () => {
    const { adapter, payments } = setup();
    expect(await adapter.prepareWithdrawal(MAINNET_DEST, 5_000n)).toMatch(/Bitcoin Testnet|network/i);
    // The quote at 4 sat/vB is 12 units: 12 nets nothing, 14 nets 2 units (200 sat), under P2WPKH's 294 sat dust limit.
    expect(await adapter.prepareWithdrawal(DEST, 12n)).toMatch(/does not cover/);
    expect(await adapter.prepareWithdrawal(DEST, 14n)).toMatch(/dust limit/);
    expect(await adapter.prepareWithdrawal(TREASURY, 5_000n)).toMatch(/own treasury/);
    const deposit = depositAddress(cfg, 'dep-1').address;
    payments.deposits.add(deposit);
    expect(await adapter.prepareWithdrawal(deposit.toUpperCase(), 5_000n)).toMatch(/own deposit addresses/);
    expect(await adapter.prepareWithdrawal(DEST_TR, 5_000n)).toMatchObject({ payoutNonce: null });
  });

  it('refuses a withdrawal while no miner fee can be quoted (the rate is above the cap)', async () => {
    const { adapter, chain } = setup();
    chain.feeRates = { '3': 500 };
    expect(await adapter.prepareWithdrawal(DEST, 5_000n)).toMatch(/above the 100 sat\/vB/);
  });

  it("quotes a public payout too, under the collecting transfer's seed, and throws for a destination it cannot pay", async () => {
    const { adapter, view } = setup();
    const split = bitcoinWithdrawalSplit(5_000n, await quoteMinerFee(cfg, DEST, 5_000n, { chain: view }));
    expect(await adapter.publicRedemption(DEST, 5_000n, '0xseed', 1n)).toEqual({
      redemptionRef: '0xseed', payoutNonce: null, fee: split.fee, net: split.net, minerFee: split.minerFee,
    });
    await expect(adapter.publicRedemption(DEST, 14n, '0xseed', 1n)).rejects.toThrow(/dust limit/);
  });

  it('says why an address stamped on a deal can never be paid: the treasury, a deposit address in any case, a net under the dust limit', async () => {
    const { adapter, payments } = setup();
    expect(await adapter.destinationRefusal(DEST)).toBeNull();
    expect(await adapter.destinationRefusal(MAINNET_DEST)).not.toBeNull();
    expect(await adapter.destinationRefusal(TREASURY)).toMatch(/own treasury/);
    expect(await adapter.destinationRefusal(TREASURY.toUpperCase())).toMatch(/own treasury/);
    const deposit = depositAddress(cfg, 'dep-1').address;
    payments.deposits.add(deposit);
    expect(await adapter.destinationRefusal(deposit)).toMatch(/own deposit addresses/);
    expect(await adapter.destinationRefusal(deposit.toUpperCase())).toMatch(/own deposit addresses/);
    // By address type: 3 units (300 sat) is over P2WPKH's 294 sat and under P2TR's 330 sat.
    expect(await adapter.destinationRefusal(DEST, 3n)).toBeNull();
    expect(await adapter.destinationRefusal(DEST, 2n)).toMatch(/294 sat dust limit/);
    expect(await adapter.destinationRefusal(DEST_TR, 3n)).toMatch(/330 sat dust limit/);
  });

  it('says whether a payout can be paid now, its miner fee counted: no under the dust limit, cannot tell with no quote', async () => {
    const { adapter, chain } = setup();
    expect(await adapter.canPay(DEST, 5_000n)).toBe(true);
    // The quote is 12 units: 12 nets nothing, 14 nets 200 sat, under the dust limit.
    expect(await adapter.canPay(DEST, 12n)).toBe(false);
    expect(await adapter.canPay(DEST, 14n)).toBe(false);
    expect(await adapter.canPay(TREASURY, 5_000n)).toBe(false);
    // Whose fault it is, for the parties (payability): the wallet's, the amount's, or nobody's.
    expect([await adapter.payability(DEST, 5_000n), await adapter.payability(DEST, 14n), await adapter.payability(DEST, 1n), await adapter.payability(TREASURY, 5_000n), await adapter.payability(MAINNET_DEST, 1n)])
      .toEqual(['PAYABLE', 'MINER_FEE', 'MINER_FEE', 'WALLET', 'WALLET']);
    chain.feeRates = { '3': 500 };
    expect(await adapter.canPay(DEST, 5_000n)).toBeNull();
    expect(await adapter.payability(DEST, 5_000n)).toBe('NO_FEE_QUOTE');
  });

  it('quotes the least a payout to an address can be, and has none while no miner fee can be quoted', async () => {
    const { adapter, chain } = setup();
    const { gross, minerFee } = await adapter.minimumPayout(DEST);
    expect(minerFee).toBe(12n);
    expect([await adapter.canPay(DEST, gross - 1n), await adapter.canPay(DEST, gross)]).toEqual([false, true]);
    chain.feeRates = {};
    await expect(adapter.minimumPayout(DEST)).rejects.toThrow(/no miner fee can be quoted/);
  });

  it('a row written with its quote is paid; one written with the 0.2% alone is refused for good after its burn', async () => {
    const { adapter, view, payments } = setup();
    const prepared = await adapter.prepareWithdrawal(DEST, 5_000n) as any;
    const base = {
      id: 'w-1', status: 'BURNED' as const, holder: '0x' + '11'.repeat(20), destination: DEST, gross: 5_000n,
      permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn',
    };
    const d = await adapter.paymentDeps(view);
    const amounts = withdrawalAmounts(5_000n, prepared, withdrawNet);
    const good: WithdrawalRow = { ...base, redemptionRef: prepared.redemptionRef, fee: BigInt(amounts.fee), net: BigInt(amounts.net) };
    expect(await payBitcoinWithdrawal(d, good)).toMatch(/^[0-9a-f]{64}$/);
    const plain = withdrawalAmounts(5_000n, { redemptionRef: '0x2', payoutNonce: null }, withdrawNet);
    const bad: WithdrawalRow = { ...base, id: 'w-2', redemptionRef: '0x' + '02'.repeat(32), fee: BigInt(plain.fee), net: BigInt(plain.net) };
    await expect(payBitcoinWithdrawal(d, bad)).rejects.toThrow(/carries no miner fee quote/);
    expect(payments.rows.size).toBe(1);
  });
});

describe('the Bitcoin adapter: findPayment never says unpaid while a payment may still confirm', () => {
  async function paid() {
    const t = setup();
    const prepared = await t.adapter.prepareWithdrawal(DEST, 5_000n) as any;
    const w: WithdrawalRow = {
      id: 'w-1', status: 'BURNED', holder: '0x' + '11'.repeat(20), destination: DEST, gross: 5_000n, fee: prepared.fee, net: prepared.net,
      redemptionRef: prepared.redemptionRef, permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn',
    };
    const txid = await payBitcoinWithdrawal(await t.adapter.paymentDeps(t.view), w);
    const q = { destination: DEST, gross: 5_000n, redemptionRef: w.redemptionRef, payoutNonce: null };
    const record = (): BitcoinPaymentRecord => [...t.payments.rows.values()][0];
    return { ...t, w, txid, q, record };
  }

  it('answers null when there is no payment record at all', async () => {
    const { adapter } = setup();
    expect(await adapter.findPayment({ destination: DEST, gross: 5_000n, redemptionRef: '0x' + 'ab'.repeat(32), payoutNonce: null })).toBeNull();
  });

  it('THROWS while the payment is broadcast and unconfirmed, and while it is less than N deep; the txid once it is N deep', async () => {
    const { adapter, chain, q, txid } = await paid();
    await expect(adapter.findPayment(q)).rejects.toBeInstanceOf(BitcoinPaymentPendingError);
    await expect(adapter.findPayment(q)).rejects.toThrow(/BROADCAST.*abandon-conflicted/);
    chain.mine(N - 1);
    await expect(adapter.findPayment(q)).rejects.toThrow(/may still confirm/);
    chain.mine(1);
    expect(await adapter.findPayment(q)).toBe(txid);
  });

  it('THROWS for a PLANNED payment, naming the operator route that abandons it first', async () => {
    const { adapter, payments, q, record } = await paid();
    const r = record();
    payments.rows.set(r.id, { ...r, state: 'PLANNED', txid: null, rawTx: null });
    await expect(adapter.findPayment(q)).rejects.toThrow(/PLANNED.*abandon-unsigned/);
  });

  it.each(['ABANDONED', 'ABANDONED_CONFLICTED'] as const)('answers null once the payment is %s (proven never to pay)', async (state) => {
    const { adapter, payments, q, record } = await paid();
    const r = record();
    payments.rows.set(r.id, { ...r, state });
    expect(await adapter.findPayment(q)).toBeNull();
  });
});

describe('the Bitcoin rail in the reserve report and the rail limits', () => {
  it('reports the treasury only, every output read with utxos, all of it at risk, in mBTC: Phase A is not protected', async () => {
    const { view } = setup({ utxos: [1_000_000, 250_000], unconfirmed: [100_099] });
    const r = await bitcoinReserveReport({
      network: NET, treasuryAddress: TREASURY, chain: view, backing: async () => 12_000n, owed: async () => 500n, platformFees: async () => 0n, maxTreasury: cfg.maxTreasury,
    });
    expect(r).toMatchObject({
      network: NET, kind: 'bitcoin', currency: 'BTC', protected: false, note: PHASE_A_NOTE,
      hot: { address: TREASURY, balance: 13_500n }, treasurySats: 1_350_099n, maxTreasurySats: 5_000_000n,
      held: 13_500n, atRisk: 13_500n, backing: 12_000n, owed: 500n, covered: true, shortfall: 0n, vaults: [], moves: [],
    });
    const short = await bitcoinReserveReport({
      network: NET, treasuryAddress: TREASURY, chain: view, backing: async () => 13_400n, owed: async () => 500n, platformFees: async () => 0n, maxTreasury: null,
    });
    expect(short).toMatchObject({ covered: false, shortfall: 400n, maxTreasurySats: null });
  });

  /** The rail's limits as the routes read them (server.ts railLimitsFor): no vaults, no deposit-address float. */
  const limitsOf = (adapter: BitcoinAdapter, f: { backing: bigint; owed?: bigint; queued?: bigint }) => railLimitsOf(NET, {
    hot: () => adapter.hotBalance(6), inVaults: async () => 0n, inflow: async () => 0n,
    owed: async () => f.owed ?? 0n, queued: async () => f.queued ?? 0n, backing: async () => f.backing,
    maxPerWithdrawal: () => adapter.maxPerWithdrawal(),
  });

  it('frees min(backing, capacity) less what is queued', async () => {
    const { adapter } = setup({ utxos: [1_000_330] }); // 10 000 units can pay now
    expect(freeOn(await limitsOf(adapter, { backing: 4_000n }))).toBe(4_000n); // the backing is the bound
    expect(freeOn(await limitsOf(adapter, { backing: 50_000n }))).toBe(10_000n); // the treasury is
    expect(freeOn(await limitsOf(adapter, { backing: 50_000n, owed: 3_000n }))).toBe(7_000n); // owed comes off the capacity
    expect(freeOn(await limitsOf(adapter, { backing: 4_000n, queued: 1_500n }))).toBe(2_500n);
    expect(freeOn(await limitsOf(adapter, { backing: 4_000n, queued: 9_000n }))).toBe(0n);
  });

  it('refuses a request above what the rail can pay with the existing refusal, and one with nothing backing it', async () => {
    const { adapter } = setup({ utxos: [1_000_330] });
    const fmt = (v: bigint) => v.toString();
    const rails = [await limitsOf(adapter, { backing: 4_000n })];
    expect(checkLegs(rails, [{ network: NET, amount: 4_000n }], 10_000n, 6, fmt)).toBeNull();
    expect(checkLegs(rails, [{ network: NET, amount: 4_001n }], 10_000n, 6, fmt)).toBe(`at most 4000 can be withdrawn to ${NET} right now`);
    const none = [await limitsOf(adapter, { backing: 0n })];
    expect(checkLegs(none, [{ network: NET, amount: 1n }], 10_000n, 6, fmt)).toBe(`nothing can be withdrawn to ${NET} right now: no deposits back it`);
  });

  it('the withdrawal runner holds a burned row while the treasury is short, as it does on every rail', async () => {
    const { view, payments } = setup({ utxos: [100_000] });
    const split = bitcoinWithdrawalSplit(5_000n, 30n);
    const rows: WithdrawalRow[] = [{
      id: 'w-1', status: 'BURNED', holder: '0x' + '11'.repeat(20), destination: DEST, gross: 5_000n, fee: split.fee, net: split.net,
      redemptionRef: '0x' + '0a'.repeat(32), permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn',
    }];
    const logs: string[] = [];
    const deps = bitcoinWithdrawalDeps(cfg, {
      mirrorToken: MBTC, sx: { withToken: () => ({ redeemWithPermit: async () => ({ txHash: '0xburn' }) }) }, chain: view, store: payments,
      rows: { pending: async () => rows, update: async () => undefined }, log: (m) => { logs.push(m); },
    });
    expect(await runWithdrawals(deps)).toMatchObject({ paid: 0 });
    expect(payments.rows.size).toBe(0);
  });
});
