/**
 * The sums and counts that keep a BTC deal's money apart from the USD ones, run on a REAL Postgres: the public payouts in
 * the hot wallet, the public reserve, the back-to-back carve-outs, the loan deposits, and what of a BTC deal is still on
 * its way (a payout paid at its broadcast, a deposit that can still be minted).
 *
 * Opt-in, as rails/bitcoin/store.pg.int.test.ts (the same switch, a local scratch database with the migrations applied):
 *   RAILS_BTC_PG_IT=1 DATABASE_URL=postgres://user:pass@127.0.0.1:PORT/db \
 *     npx jest src/deal.repository.btc.pg.int.test.ts
 * Sums are compared with what they were before this run's rows, which are removed after.
 */
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { db, pg, schema } from './db/client';
import { DealRepository } from './deal.repository';
import { unrecordedLoanDeposits } from './loans/store';

const RUN = process.env.RAILS_BTC_PG_IT === '1';
if (RUN) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('RAILS_BTC_PG_IT=1 needs DATABASE_URL (a scratch Postgres with the migrations applied)');
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error(`RAILS_BTC_PG_IT writes to the database: refusing a non-local host (${host})`);
  }
}
const suite = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

suite("a BTC deal's money apart from the USD ones, on a real Postgres", () => {
  const repo = new DealRepository();
  const made = { deals: [] as string[], intents: [] as string[], refs: [] as string[], withdrawals: [] as string[], payments: [] as string[], links: [] as string[], keys: [] as string[] };

  afterAll(async () => {
    try {
      const del = async (ids: string[], run: () => Promise<unknown>) => { if (ids.length) await run(); };
      await del(made.keys, () => db.delete(schema.signingKeys).where(inArray(schema.signingKeys.id, made.keys)));
      await del(made.links, () => db.delete(schema.b2bSupplierPayouts).where(inArray(schema.b2bSupplierPayouts.linkId, made.links)));
      await del(made.payments, () => db.delete(schema.bitcoinPayments).where(inArray(schema.bitcoinPayments.id, made.payments)));
      await del(made.withdrawals, () => db.delete(schema.securexWithdrawals).where(inArray(schema.securexWithdrawals.id, made.withdrawals)));
      await del(made.refs, () => db.delete(schema.bitcoinDepositCredits).where(inArray(schema.bitcoinDepositCredits.depositRef, made.refs)));
      await del(made.refs, () => db.delete(schema.railDepositCredits).where(inArray(schema.railDepositCredits.depositRef, made.refs)));
      await del(made.intents, () => db.delete(schema.depositIntents).where(inArray(schema.depositIntents.id, made.intents)));
      await del(made.deals, () => db.delete(schema.deals).where(inArray(schema.deals.id, made.deals)));
    } finally { await pg.end({ timeout: 5 }); }
  });

  const deal = async (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    made.deals.push(id);
    await db.insert(schema.deals).values({
      id, reference: id, referenceBidx: id, fundingCurrency: 'USDC', payoutCurrency: 'USDC', state: 'ACTIVE', feeBps: 100, totalAmount: '1.00',
      context: { escrowFunded: true } as any, privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia', currency: null, settlementChain: 'securex', ...over,
    } as any);
    return id;
  };
  const intent = async (network: string | null, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    made.intents.push(id);
    await db.insert(schema.depositIntents).values({
      id, userId: randomUUID(), accountRef: `it:${id}`, origin: 'o', currency: 'USDC', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
      status: 'AWAITING', network, recipient: '0x00000000000000000000000000000000000b0b01', expiresAt: new Date(Date.now() + 86_400_000), ...over,
    } as any);
    return id;
  };
  const credited = async (intentId: string, net: bigint) => {
    const ref = `it:${randomUUID()}`;
    made.refs.push(ref);
    await db.insert(schema.railDepositCredits).values({ intentId, depositRef: ref, gross: net.toString(), fee: '0', net: net.toString() });
    return ref;
  };
  const seen = async (intentId: string, state: string) => {
    const ref = `it:${randomUUID()}`;
    made.refs.push(ref);
    await db.insert(schema.bitcoinDepositCredits).values({
      network: 'bitcoin-regtest', depositRef: ref, depositId: intentId, intentId, address: ref, txid: randomUUID(), vout: 0, sats: 1_000n, state, lastSeenTip: 1,
    });
    return ref;
  };
  const withdrawal = async (dealId: string, network: string, gross: bigint, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    made.withdrawals.push(id);
    await db.insert(schema.securexWithdrawals).values({
      id, dealId, userId: randomUUID(), party: 'SELLER', holder: '0xhot', network, destination: 'dest', gross: gross.toString(), fee: '1', net: (gross - 1n).toString(),
      redemptionRef: `0x${id}`, permitDeadline: '0', permitSignature: '0x', intentSignature: '', purpose: 'PUBLIC_PAYOUT', ...over,
    } as any);
    return id;
  };
  const payment = async (withdrawalId: string, state: string) => {
    const id = randomUUID();
    made.payments.push(id);
    await db.insert(schema.bitcoinPayments).values({
      id, network: 'bitcoin-regtest', redemptionRef: `0x${withdrawalId}`, withdrawalId, destination: 'dest', netSats: 1n, ceilingSats: 1n, inputs: [],
      changeSats: 1n, feeSats: 1n, feeRateMilli: 1n, txid: randomUUID(), rawTx: '00', state,
    });
    return id;
  };
  const BTC_DEAL = { currency: 'BTC', chain: 'bitcoin-regtest', fundingCurrency: 'BTC', payoutCurrency: 'BTC', totalAmount: '0.123456' };

  it('sums the public payouts in the hot wallet per mirror: a Bitcoin row never moves the USD figure', async () => {
    const usd0 = await repo.publicPayoutsInHotWallet();
    const btc0 = await repo.publicPayoutsInHotWallet('BTC');
    const u = await deal(); const b = await deal(BTC_DEAL);
    await withdrawal(b, 'bitcoin-regtest', 5_000n);
    await withdrawal(b, 'bitcoin-regtest', 700n, { status: 'HELD' });
    await withdrawal(b, 'bitcoin-regtest', 90n, { status: 'HELD', burnTx: '0xburned' });
    expect(await repo.publicPayoutsInHotWallet()).toBe(usd0);
    expect(await repo.publicPayoutsInHotWallet('BTC')).toBe(btc0 + 5_700n);
    await withdrawal(u, 'ethereum-sepolia', 11n);
    await withdrawal(u, 'stellar-testnet', 22n);
    expect(await repo.publicPayoutsInHotWallet()).toBe(usd0 + 33n);
    expect(await repo.publicPayoutsInHotWallet('BTC')).toBe(btc0 + 5_700n);
  });

  it('reserves each deal in its own currency, and one whose currency and chain disagree in neither', async () => {
    const total = (rows: Array<{ chain: string; funded: bigint; paidOut: bigint }>) => rows.reduce((s, r) => ({ n: s.n + 1, funded: s.funded + r.funded, paidOut: s.paidOut + r.paidOut }), { n: 0, funded: 0n, paidOut: 0n });
    const usd0 = total(await repo.publicReserveRows(6));
    const btc0 = total(await repo.publicReserveRows(6, 'BTC'));
    const b = await deal(BTC_DEAL);
    await credited(await intent('bitcoin-regtest', { dealId: b }), 135_802n);
    await withdrawal(b, 'bitcoin-regtest', 61_728n);
    expect(total(await repo.publicReserveRows(6))).toEqual(usd0);
    // 0.123456 BTC at 1%: a fee of 1234 units, truncated as the escrow truncates it.
    expect(total(await repo.publicReserveRows(6, 'BTC'))).toEqual({ n: btc0.n + 1, funded: btc0.funded + 135_802n - 1_234n, paidOut: btc0.paidOut + 61_728n });
    await deal({ currency: null, chain: 'bitcoin-regtest' });
    await deal({ currency: 'BTC', chain: 'ethereum-sepolia' });
    const u = await deal();
    await credited(await intent('ethereum-sepolia', { dealId: u }), 1_100_000n);
    expect(total(await repo.publicReserveRows(6))).toEqual({ n: usd0.n + 1, funded: usd0.funded + 1_090_000n, paidOut: usd0.paidOut });
    expect(total(await repo.publicReserveRows(6, 'BTC')).n).toBe(btc0.n + 1);
  });

  it("leaves a BTC sale's carve-out out of the USD hot wallet's", async () => {
    const due0 = await repo.b2bSupplierDueInHotWallet();
    const due = async (saleDealId: string, amount: string) => {
      const linkId = randomUUID();
      made.links.push(linkId);
      await db.insert(schema.b2bSupplierPayouts).values({ linkId, saleDealId, purchaseDealId: randomUUID(), seq: 1, amount, channel: 'WALLET' });
    };
    await due(await deal(BTC_DEAL), '500');
    expect(await repo.b2bSupplierDueInHotWallet()).toBe(due0);
    await due(await deal(), '70');
    expect(await repo.b2bSupplierDueInHotWallet()).toBe(due0 + 70n);
  });

  it('answers no Bitcoin credit as a loan deposit, and still one whose intent names no network', async () => {
    const loan = async (network: string | null) => { const loanId = randomUUID(); return credited(await intent(network, { loanId }), 9n); };
    const [btc, evm, old] = [await loan('bitcoin-regtest'), await loan('ethereum-sepolia'), await loan(null)];
    // Recorded by the Bitcoin rail, whatever its intent says.
    const odd = await intent('stellar-testnet', { loanId: randomUUID() });
    const oddRef = await seen(odd, 'CREDITED');
    await db.insert(schema.railDepositCredits).values({ intentId: odd, depositRef: oddRef, gross: '9', fee: '0', net: '9' });
    const got = (await unrecordedLoanDeposits()).map((r) => r.depositRef).filter((r) => [btc, evm, old, oddRef].includes(r));
    expect(got.sort()).toEqual([evm, old].sort());
  });

  it('counts a Bitcoin payout as running from its request to the CONFIRMED payment, and a USD one to PAID', async () => {
    const b = await deal(BTC_DEAL);
    expect([await repo.pendingWithdrawalCount(b), await repo.bitcoinMoneyMoving(b)]).toEqual([0, { payouts: 0, deposits: 0 }]);
    const w = await withdrawal(b, 'bitcoin-regtest', 5_000n);
    const running = async () => [await repo.pendingWithdrawalCount(b), (await repo.bitcoinMoneyMoving(b)).payouts];
    expect(await running()).toEqual([1, 1]);
    await db.update(schema.securexWithdrawals).set({ status: 'PAID', payTx: 'tx' }).where(eq(schema.securexWithdrawals.id, w));
    expect(await running()).toEqual([1, 1]); // no payment record at all is no proof either
    const p = await payment(w, 'BROADCAST');
    expect(await running()).toEqual([1, 1]);
    await db.update(schema.bitcoinPayments).set({ state: 'CONFIRMED', confirmedTxid: 'tx', blockHash: 'bb'.repeat(32), blockHeight: 100 }).where(eq(schema.bitcoinPayments.id, p));
    expect(await running()).toEqual([0, 0]);
    await db.update(schema.bitcoinPayments).set({ state: 'REORGED_AFTER_PAY' }).where(eq(schema.bitcoinPayments.id, p));
    expect(await running()).toEqual([1, 1]);
    const u = await deal();
    await withdrawal(u, 'ethereum-sepolia', 5n, { status: 'PAID' });
    expect(await repo.pendingWithdrawalCount(u)).toBe(0);
  });

  describe('a deposit opened as its buyer address closes (I5)', () => {
    const DAY = 86_400_000;
    const parties = async (over: Record<string, unknown> = {}) => {
      const buyerId = randomUUID();
      const dealId = await deal({ ...BTC_DEAL, buyerId, ...over });
      const [k] = await db.insert(schema.signingKeys).values({ subjectId: buyerId, subjectKind: 'CUSTOMER', dealId, publicKeyJwk: {} }).returning();
      made.keys.push(k.id);
      return { buyerId, dealId, keyId: k.id };
    };
    const open = (p: { buyerId: string; dealId: string }) => {
      const id = randomUUID();
      made.intents.push(id);
      return repo.createBtcDealDeposit({
        id, userId: p.buyerId, dealId: p.dealId, recipient: '0x00000000000000000000000000000000000b0b01', network: 'bitcoin-regtest', account: `it:${id}`, origin: 'o',
        gross: '1', fee: '0', net: '1', expiresAt: new Date(Date.now() + DAY),
      });
    };
    const closedAt = async (keyId: string) => (await db.select().from(schema.signingKeys).where(eq(schema.signingKeys.id, keyId)))[0].closedAt;
    const settled = (p: Promise<unknown>) => { let done = false; void p.finally(() => { done = true; }).catch(() => {}); return () => done; };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('opened first, the address stays open; closed first, the deposit is refused and nothing is written', async () => {
      const a = await parties();
      expect(await open(a)).toMatchObject({ dealId: a.dealId, currency: 'BTC' });
      expect(await repo.closeBtcBuyerDealKey(a.keyId, a.dealId)).toBe(false);
      expect(await closedAt(a.keyId)).toBeNull();
      const b = await parties();
      expect(await repo.closeBtcBuyerDealKey(b.keyId, b.dealId)).toBe(true);
      expect(await open(b)).toBeNull();
      expect(await db.select().from(schema.depositIntents).where(eq(schema.depositIntents.dealId, b.dealId))).toEqual([]);
      expect(await repo.closeBtcBuyerDealKey(b.keyId, b.dealId)).toBe(false);
    });

    it('a deposit being written holds the close until it is, and the close then sees it', async () => {
      const p = await parties();
      let close!: Promise<boolean>;
      let over!: () => boolean;
      const id = randomUUID();
      made.intents.push(id);
      await db.transaction(async (q) => {
        // As createBtcDealDeposit: the key's row, then the deposit; the commit comes after the close has started.
        await q.select().from(schema.signingKeys).where(eq(schema.signingKeys.id, p.keyId)).for('update');
        await q.insert(schema.depositIntents).values({
          id, userId: p.buyerId, dealId: p.dealId, accountRef: `it:${id}`, origin: 'o', currency: 'BTC', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
          status: 'AWAITING', network: 'bitcoin-regtest', recipient: '0x00000000000000000000000000000000000b0b01', expiresAt: new Date(Date.now() + DAY),
        } as any);
        close = repo.closeBtcBuyerDealKey(p.keyId, p.dealId);
        over = settled(close);
        await wait(300);
        expect(over()).toBe(false);
      });
      expect(await close).toBe(false);
      expect(await closedAt(p.keyId)).toBeNull();
    });

    it('a close being written holds the deposit until it is, and the deposit is then refused', async () => {
      const p = await parties();
      let opening!: ReturnType<typeof open>;
      await db.transaction(async (q) => {
        await q.select().from(schema.signingKeys).where(eq(schema.signingKeys.id, p.keyId)).for('update');
        await q.update(schema.signingKeys).set({ closedAt: new Date() }).where(eq(schema.signingKeys.id, p.keyId));
        opening = open(p);
        const over = settled(opening);
        await wait(300);
        expect(over()).toBe(false);
      });
      expect(await opening).toBeNull();
    });

    it('both at once, many times: never a deposit on a closed address', async () => {
      for (let i = 0; i < 15; i++) {
        const p = await parties();
        const [opened, closed] = await Promise.all([open(p), repo.closeBtcBuyerDealKey(p.keyId, p.dealId)]);
        expect([!!opened, closed]).toEqual(closed ? [false, true] : [true, false]);
      }
    });

    it('closes over deposits that can bring nothing any more', async () => {
      const p = await parties();
      await intent('bitcoin-regtest', { dealId: p.dealId, createdAt: new Date(Date.now() - 40 * DAY) });
      expect(await repo.closeBtcBuyerDealKey(p.keyId, p.dealId)).toBe(true);
    });
  });

  it('counts a Bitcoin deposit while it can still be minted: opened inside the window, or with a payment not final', async () => {
    const DAY = 86_400_000;
    const deposits = async (id: string) => (await repo.bitcoinMoneyMoving(id)).deposits;
    const fresh = await deal(BTC_DEAL);
    await intent('bitcoin-regtest', { dealId: fresh });
    expect(await deposits(fresh)).toBe(1);
    const old = await deal(BTC_DEAL);
    const i = await intent('bitcoin-regtest', { dealId: old, createdAt: new Date(Date.now() - 40 * DAY) });
    expect(await deposits(old)).toBe(0);
    const ref = await seen(i, 'PENDING');
    for (const [state, n] of [['PENDING', 1], ['HELD', 1], ['MINTING', 1], ['CREDITED', 0], ['EXPIRED_INTENT', 0], ['DUST', 0]] as const) {
      await db.update(schema.bitcoinDepositCredits).set({ state }).where(eq(schema.bitcoinDepositCredits.depositRef, ref));
      expect([state, await deposits(old)]).toEqual([state, n]);
    }
  });
});
