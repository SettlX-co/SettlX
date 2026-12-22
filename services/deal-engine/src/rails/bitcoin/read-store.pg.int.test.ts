/**
 * The selects behind the Bitcoin screens (read-store.ts, views.ts) against a REAL Postgres with every migration applied.
 * Opt-in, as store.pg.int.test.ts is: RAILS_BTC_PG_IT=1 and a local scratch DATABASE_URL. Its rows are under a random
 * network name and removed after.
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, pg, schema } from '../../db/client';
import { txidOf } from './fake-chain.fixture';
import { bitcoinOnItsWay } from './funding-view';
import { lastDepositTip, openSweepRow, paymentsByRef, paymentsOfDeposits, uncreditedPayments, platformFeesPaid, unconfirmedPayouts } from './read-store';
import { bitcoinCreditStore, bitcoinPaymentStore, bitcoinSweepStore } from './store';
import { bitcoinDepositFacts, bitcoinDepositView, bitcoinPaymentsOf } from './views';
import type { BitcoinPaymentRecord, BitcoinPaymentState } from './payments';

const RUN = process.env.RAILS_BTC_PG_IT === '1';
if (RUN && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(process.env.DATABASE_URL ?? 'postgres://none').hostname)) {
  throw new Error('RAILS_BTC_PG_IT writes to the database: DATABASE_URL must be a local scratch one');
}
const suite = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

const NET = `it-read-${randomUUID().slice(0, 8)}`;
const hex = (label: string) => txidOf(`${NET}:${label}`);
const BIG = 2n ** 60n + 7n;

suite('what the Bitcoin screens read', () => {
  const withdrawals: string[] = [];
  afterAll(async () => {
    for (const t of [schema.bitcoinDepositCredits, schema.bitcoinPaymentClaims, schema.bitcoinPayments, schema.bitcoinSweeps]) await db.delete(t).where(eq(t.network, NET));
    await db.delete(schema.railCursors).where(eq(schema.railCursors.name, `bitcoin:${NET}`));
    if (withdrawals.length) await db.delete(schema.securexWithdrawals).where(inArray(schema.securexWithdrawals.id, withdrawals));
    await pg.end({ timeout: 5 });
  });

  const credit = (depositId: string, label: string, over: Record<string, unknown> = {}) => bitcoinCreditStore(NET).insert({
    depositRef: `ref:${NET}:${label}`, network: NET, depositId, intentId: depositId, address: `addr:${label}`, txid: hex(label), vout: 0, sats: 10_000n,
    state: 'PENDING', blockHash: null, blockHeight: null, lastSeenTip: 7, recipient: null, mintTx: null, firstSeenAt: new Date(), ...over,
  } as any);

  it("gives a deposit's own payments, oldest first, exact, and the last pass's tip", async () => {
    const [a, b, none] = [randomUUID(), randomUUID(), randomUUID()];
    await credit(a, 'a2', { firstSeenAt: new Date('2026-12-02T00:00:00Z'), state: 'CREDITED', blockHeight: 5, blockHash: 'aa'.repeat(32) });
    await credit(a, 'a1', { firstSeenAt: new Date('2026-12-01T00:00:00Z'), sats: BIG });
    await credit(b, 'b1');
    const got = await paymentsOfDeposits(NET, [a, none]);
    expect([...got.keys()]).toEqual([a]);
    expect(got.get(a)).toEqual([
      { txid: hex('a1'), vout: 0, sats: BIG, state: 'PENDING', blockHeight: null, lastSeenTip: 7, firstSeenAt: new Date('2026-12-01T00:00:00Z') },
      { txid: hex('a2'), vout: 0, sats: 10_000n, state: 'CREDITED', blockHeight: 5, lastSeenTip: 7, firstSeenAt: new Date('2026-12-02T00:00:00Z') },
    ]);
    expect(await paymentsOfDeposits(`${NET}-other`, [a])).toEqual(new Map());
    expect(await paymentsOfDeposits(NET, [])).toEqual(new Map());
    expect(await lastDepositTip(NET)).toBeNull();
    await bitcoinCreditStore(NET).saveCursor({ block: 9, hash: 'bb'.repeat(32) });
    expect(await lastDepositTip(NET)).toBe(9);
  });

  it("reads a deal's deposits as the funding view takes them, and one's progress", async () => {
    const id = randomUUID();
    const row = { id, network: NET, accountRef: 'tb1q-it', createdAt: new Date(Date.now() - 86_400_000), status: 'AWAITING', quotedNet: '0.000100' };
    await credit(id, 'c1', { sats: 5_000n, blockHeight: 9, blockHash: 'cc'.repeat(32), lastSeenTip: 9 });
    const other = { ...row, id: randomUUID(), network: 'ethereum-sepolia' };
    const facts = await bitcoinDepositFacts(NET, [row, other]);
    expect(facts).toEqual([expect.objectContaining({ id, address: 'tb1q-it', closed: false, net: 100n, payments: [expect.objectContaining({ sats: 5_000n })] })]);
    expect(bitcoinOnItsWay(facts, new Date())).toBe(100n);
    const v = await bitcoinDepositView(row, null);
    expect(v).toMatchObject({ state: 'confirming', seenSats: '5000', need: null, payments: [{ confirmations: 1, txid: hex('c1') }] });
    expect(new Date(v.payBy).getTime()).toBeLessThan(new Date(v.creditUntil).getTime());
  });

  it('lists what came too late or too small with its deal, late first, newest first, and how many there are beyond the limit', async () => {
    const net = `${NET}-unc`;
    const dealId = randomUUID();
    const intentId = randomUUID();
    const put = (label: string, state: string, days: number, depositId: string | null = intentId) => db.insert(schema.bitcoinDepositCredits).values({
      network: net, depositRef: `ref:${net}:${label}`, depositId, intentId: depositId, address: 'a', txid: hex(`unc-${label}`), vout: 0, sats: BIG, state,
      lastSeenTip: 1, createdAt: new Date(Date.now() - days * 86_400_000),
    });
    try {
      await db.insert(schema.depositIntents).values({
        id: intentId, userId: randomUUID(), dealId, accountRef: `acc:${net}`, origin: 'o', currency: 'BTC', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
        network: net, recipient: '0x1', expiresAt: new Date(),
      });
      await put('dust', 'DUST', 0); await put('old', 'EXPIRED_INTENT', 3); await put('new', 'EXPIRED_INTENT', 1, null); await put('fine', 'CREDITED', 0);
      const all = await uncreditedPayments(net, 10);
      expect(all.total).toBe(3);
      expect(all.rows.map((r) => [r.txid, r.kind, r.dealId, r.sats])).toEqual([
        [hex('unc-new'), 'late', null, BIG], [hex('unc-old'), 'late', dealId, BIG], [hex('unc-dust'), 'too_small', dealId, BIG],
      ]);
      expect(await uncreditedPayments(net, 1)).toMatchObject({ total: 3, rows: [{ txid: hex('unc-new') }] });
      expect(await uncreditedPayments(`${net}-none`, 10)).toEqual({ total: 0, rows: [] });
    } finally {
      await db.delete(schema.bitcoinDepositCredits).where(eq(schema.bitcoinDepositCredits.network, net));
      await db.delete(schema.depositIntents).where(eq(schema.depositIntents.id, intentId));
    }
  });

  it('finds the payments of a deposit by an index: a screen asks every few seconds', async () => {
    const rows = await db.execute(sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'bitcoin_deposit_credits'`) as unknown as Array<{ indexdef: string }>;
    expect(rows.some((r) => /\(deposit_id\)/.test(r.indexdef))).toBe(true);
  });

  const payment = async (label: string, state: BitcoinPaymentState, status: string) => {
    const store = bitcoinPaymentStore(NET);
    const wid = randomUUID();
    withdrawals.push(wid);
    const redemptionRef = `0x${hex(label)}`;
    const r: BitcoinPaymentRecord = {
      id: randomUUID(), network: NET, redemptionRef, withdrawalId: wid, destination: 'tb1q', netSats: 5n, ceilingSats: 5n, platformSats: 0n,
      inputs: [{ txid: hex(`in-${label}`), vout: 0, sats: BIG }], changeSats: 0n, feeSats: 1n, feeRateMilli: 1n, txid: null, rawTx: null, replaced: [],
      state: 'PLANNED', version: 0, broadcastAt: null, confirmedTxid: null, blockHash: null, blockHeight: null, createdAt: new Date(),
    };
    expect(await store.plan(r)).toBe('planned');
    if (state !== 'PLANNED') {
      expect(await store.update(r.id, { state: 'PLANNED', version: 0 }, {
        state, txid: hex(`tx-${label}`), rawTx: '02', ...(state === 'CONFIRMED' ? { confirmedTxid: hex(`tx-${label}`), blockHash: 'dd'.repeat(32), blockHeight: 1 } : {}),
      })).toBe(true);
    }
    await db.insert(schema.securexWithdrawals).values({
      id: wid, userId: randomUUID(), party: 'SELLER', holder: '0xh', network: NET, destination: 'tb1q', gross: BIG.toString(), fee: '1', net: '2',
      redemptionRef, permitDeadline: '0', permitSignature: '0x', intentSignature: '0x', status,
    });
    return { id: wid, redemptionRef, status, network: NET };
  };

  it('gives the payment of each payout by its reference, and the sent ones that have not confirmed', async () => {
    const planned = await payment('planned', 'PLANNED', 'STUCK');
    const flying = await payment('flying', 'BROADCAST', 'PAID');
    const held = await payment('held', 'BROADCAST', 'HELD');
    await payment('done', 'CONFIRMED', 'PAID');
    const reorged = await payment('reorged', 'REORGED_AFTER_PAY', 'PAID');
    const left = await payment('left', 'ABANDONED_CONFLICTED', 'PAID');
    await payment('retried', 'ABANDONED_CONFLICTED', 'BURNED');
    const byRef = await paymentsByRef([planned.redemptionRef, held.redemptionRef, '0xnone']);
    expect([...byRef.keys()].sort()).toEqual([planned.redemptionRef, held.redemptionRef].sort());
    expect(byRef.get(held.redemptionRef)!.inputs[0].sats).toBe(BIG);
    expect((await unconfirmedPayouts(NET)).map((x) => x.withdrawal.id).sort()).toEqual([flying.id, reorged.id, left.id].sort());
    const views = await bitcoinPaymentsOf([planned, held, { ...held, id: 'x', redemptionRef: '0xnone' }], []);
    expect(views.get(planned.id)).toMatchObject({ state: 'PLANNED', txid: null, abandon: null });
    expect(views.get(held.id)).toMatchObject({ state: 'BROADCAST', txid: hex('tx-held') });
    expect(views.get('x')).toBeNull();
  });

  it('adds what the platform paid above the quotes, of the payments signed and not given up (I1)', async () => {
    const before = await platformFeesPaid(NET);
    const over = async (label: string, state: BitcoinPaymentState, feeSats: bigint) => {
      const w = await payment(label, state, 'PAID');
      await db.update(schema.bitcoinPayments).set({ ceilingSats: 2_300n, platformSats: 2_000n, feeSats }).where(eq(schema.bitcoinPayments.redemptionRef, w.redemptionRef));
    };
    await over('fee-sent', 'BROADCAST', 400n);
    await over('fee-done', 'CONFIRMED', 350n);
    await over('fee-within', 'CONFIRMED', 250n);
    await over('fee-dead', 'ABANDONED_CONFLICTED', 900n);
    expect(await platformFeesPaid(NET) - before).toBe(150n);
  });

  it('gives the open sweep and when it was planned, and none once it is over', async () => {
    expect(await openSweepRow(NET)).toBeNull();
    const store = bitcoinSweepStore(NET);
    const id = randomUUID();
    await db.insert(schema.bitcoinSweeps).values({ id, network: NET, txid: hex('sweep'), rawTx: '02', inputs: [], amountSats: BIG, feeSats: 3n, state: 'PLANNED' });
    expect(await openSweepRow(NET)).toMatchObject({ id, state: 'PLANNED', amountSats: BIG, createdAt: expect.any(Date) });
    expect(await store.abandon(id, 'PLANNED')).toBe(true);
    expect(await openSweepRow(NET)).toBeNull();
  });
});
