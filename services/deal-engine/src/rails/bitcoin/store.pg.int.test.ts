/**
 * The Bitcoin rail's stores (store.ts) and the other SQL the rail added (the account
 * ledger's exclusion of Bitcoin credits, withdrawalByRedemptionRef) run against a
 * REAL Postgres with every migration applied (0000 to 0047): the unique keys, the
 * CHECK constraints against every state the code writes, the one-open-sweep
 * partial index and how drizzle reports its refusal, the compare-and-set on
 * (state, version) under concurrent writers, the transactions that must leave
 * nothing behind when they fail, and satoshi amounts above 2^53 through bigint
 * columns and jsonb.
 *
 * Opt-in: it WRITES to the database, so point it at a scratch one only (a local
 * host is required). With the migrations applied (npx drizzle-kit migrate):
 *   RAILS_BTC_PG_IT=1 DATABASE_URL=postgres://user:pass@127.0.0.1:PORT/db \
 *     npx jest src/rails/bitcoin/store.pg.int.test.ts
 * Enabled without a reachable, migrated database it fails; disabled it is skipped.
 * Its rows are scoped to a random network name (and random ids) and removed after.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import { db, pg, schema } from '../../db/client';
import { DealRepository } from '../../deal.repository';
import type { Credit } from '../deposits';
import type { BitcoinRailConfig } from './config';
import { BITCOIN_CREDIT_STATES, bitcoinDepositRef, creditBitcoinDeposits, scriptOfAddress, type BitcoinCreditRow, type VerifiedChain } from './deposits';
import { depositAddress, taprootAddress } from './derive';
import { FakeChain, txidOf } from './fake-chain.fixture';
import { MAX_ADDRESS_ATTEMPTS, openBitcoinDeposit } from './open-deposit';
import { BITCOIN_PAYMENT_STATES, type BitcoinPaymentRecord, type BitcoinPaymentState } from './payments';
import type { SweepRecord } from './sweep';
import {
  bitcoinAddressStore, bitcoinCreditStore, bitcoinPaymentStore, bitcoinSweepStore, newestDepositAddress, isOneOpenSweepViolation, isUniqueViolation,
} from './store';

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

/** A network name no other data uses: every row of this run is under it. */
const NET = `it-${randomUUID().slice(0, 8)}`;
const BIG = 2n ** 60n + 7n; // above 2^53: a JS number would round it
const BUYER = '0x00000000000000000000000000000000000b0b01';
const hex64 = (label: string) => txidOf(`${NET}:${label}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The driver's error under drizzle's wrapper, whatever level it sits at. */
const pgCause = (e: unknown): any => (e instanceof DrizzleQueryError ? e.cause : e);
async function failure(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected the statement to fail');
}

const credit = (over: Partial<BitcoinCreditRow> & { label: string }): BitcoinCreditRow => {
  const { label, ...rest } = over;
  return {
    depositRef: `ref:${NET}:${label}`, network: NET, depositId: null, intentId: null, address: `addr:${NET}:${label}`,
    txid: hex64(label), vout: 0, sats: 10_000n, state: 'PENDING', blockHash: null, blockHeight: null, lastSeenTip: 100,
    recipient: null, mintTx: null, firstSeenAt: new Date(), ...rest,
  };
};

const payment = (over: Partial<BitcoinPaymentRecord> & { label: string }): BitcoinPaymentRecord => {
  const { label, ...rest } = over;
  return {
    id: randomUUID(), network: NET, redemptionRef: `0x${hex64(`redeem:${label}`)}`, withdrawalId: randomUUID(),
    destination: 'tb1qdestination', netSats: 50_000n, ceilingSats: 5_000n, platformSats: 0n,
    inputs: [{ txid: hex64(`treasury:${label}`), vout: 0, sats: 100_000n }],
    changeSats: 48_000n, feeSats: 2_000n, feeRateMilli: 10_000n, txid: null, rawTx: null, replaced: [],
    state: 'PLANNED', version: 0, broadcastAt: null, confirmedTxid: null, blockHash: null, blockHeight: null,
    createdAt: new Date(), ...rest,
  };
};

// What each suite created outside NET, removed at the end.
const cleanup = { addressNets: new Set<string>([NET]), depositIds: [] as string[], intents: [] as string[], refs: [] as string[], withdrawals: [] as string[], cursors: [] as string[] };

suite('Bitcoin rail SQL on a real Postgres', () => {
  beforeAll(async () => {
    // Loud when enabled and the database is not there or not migrated.
    const [r] = (await db.execute(sql`SELECT to_regclass('public.bitcoin_payment_claims')::text AS t,
      (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS n`)) as unknown as Array<{ t: string | null; n: number }>;
    if (!r?.t) throw new Error('the Bitcoin tables are missing: apply the migrations (npx drizzle-kit migrate) first');
    expect(r.n).toBeGreaterThanOrEqual(48);
  });

  afterAll(async () => {
    try {
      const nets = [...cleanup.addressNets];
      await db.delete(schema.bitcoinPaymentClaims).where(inArray(schema.bitcoinPaymentClaims.network, nets));
      await db.delete(schema.bitcoinPayments).where(inArray(schema.bitcoinPayments.network, nets));
      await db.delete(schema.bitcoinSweeps).where(inArray(schema.bitcoinSweeps.network, nets));
      await db.delete(schema.bitcoinDepositCredits).where(inArray(schema.bitcoinDepositCredits.network, nets));
      await db.delete(schema.bitcoinDepositAddresses).where(eq(schema.bitcoinDepositAddresses.network, NET));
      if (cleanup.depositIds.length) await db.delete(schema.bitcoinDepositAddresses).where(inArray(schema.bitcoinDepositAddresses.depositId, cleanup.depositIds));
      if (cleanup.refs.length) {
        await db.delete(schema.bitcoinDepositCredits).where(inArray(schema.bitcoinDepositCredits.depositRef, cleanup.refs));
        await db.delete(schema.railDepositCredits).where(inArray(schema.railDepositCredits.depositRef, cleanup.refs));
        await db.delete(schema.accountEntries).where(inArray(schema.accountEntries.ref, cleanup.refs));
      }
      if (cleanup.intents.length) await db.delete(schema.depositIntents).where(inArray(schema.depositIntents.id, cleanup.intents));
      if (cleanup.withdrawals.length) await db.delete(schema.securexWithdrawals).where(inArray(schema.securexWithdrawals.id, cleanup.withdrawals));
      if (cleanup.cursors.length) await db.delete(schema.railCursors).where(inArray(schema.railCursors.name, cleanup.cursors));
    } finally {
      await pg.end({ timeout: 5 });
    }
  });

  // -------------------------------------------------------------------------
  describe('migration 0045', () => {
    it('has every constraint and index the store relies on, the one-open index partial on the open states', async () => {
      const cons = (await db.execute(sql`SELECT conname FROM pg_constraint WHERE conrelid::regclass::text LIKE 'bitcoin_%'`)) as unknown as Array<{ conname: string }>;
      expect(cons.map((c) => c.conname)).toEqual(expect.arrayContaining([
        'bitcoin_deposit_addresses_address_unique', 'bitcoin_deposit_addresses_network_index_unique',
        'bitcoin_deposit_addresses_index_range', 'bitcoin_deposit_addresses_attempt_range',
        'bitcoin_deposit_credits_deposit_ref_unique', 'bitcoin_deposit_credits_outpoint_unique', 'bitcoin_deposit_credits_state_check',
        'bitcoin_sweeps_txid_unique', 'bitcoin_sweeps_state_check',
        'bitcoin_payments_redemption_ref_unique', 'bitcoin_payments_state_check', 'bitcoin_payments_signed_check',
        'bitcoin_payments_confirmed_check', 'bitcoin_payment_claims_pkey',
      ]));
      const [ix] = (await db.execute(sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'bitcoin_sweeps_one_open'`)) as unknown as Array<{ indexdef: string }>;
      expect(ix.indexdef).toMatch(/UNIQUE INDEX .* \(network\) WHERE \(state = ANY \(ARRAY\['PLANNED'::text, 'BROADCAST'::text\]\)\)/);
    });
  });

  // -------------------------------------------------------------------------
  describe('deposit addresses', () => {
    const store = bitcoinAddressStore();
    const row = (index: number, attempt = 0) => ({ depositId: randomUUID(), network: NET, address: `bcrt1p${NET}${randomUUID()}`, index, attempt });

    it('reserves, answers the recorded row to the same deposit, and refuses another deposit the address or the (network, index)', async () => {
      const a = row(1_000);
      expect(await store.reserve(a)).toBe('reserved');
      // Opened twice: the recorded row, whatever this call drew.
      expect(await store.reserve({ ...a, address: 'other', index: 5, attempt: 3 })).toEqual(a);
      expect(await store.reserve({ ...row(1_001), address: a.address })).toBe('taken');
      expect(await store.reserve({ ...row(1_000) })).toBe('taken');
      // The same index on another network is free.
      const elsewhere = { ...row(1_000), network: `${NET}-b` };
      cleanup.addressNets.add(elsewhere.network);
      cleanup.depositIds.push(elsewhere.depositId);
      expect(await store.reserve(elsewhere)).toBe('reserved');
    });

    it('answers the address reserved last on a network, what a changed seed is told by (I3)', async () => {
      const n = `${NET}-new`;
      cleanup.addressNets.add(n);
      expect(await newestDepositAddress(n)).toBeNull();
      const add = async (label: string, index: number, createdAt: Date) => {
        const depositId = randomUUID();
        cleanup.depositIds.push(depositId);
        await db.insert(schema.bitcoinDepositAddresses).values({ depositId, network: n, address: `addr:${n}:${label}`, derivationIndex: index, attempt: 2, createdAt });
        return depositId;
      };
      const last = await add('last', 8, new Date());
      await add('first', 7, new Date(Date.now() - 1_000));
      expect(await newestDepositAddress(n)).toEqual({ depositId: last, network: n, address: `addr:${n}:last`, index: 8, attempt: 2 });
    });

    it('keeps the attempt below 8 and the index within 31 bits by CHECK', async () => {
      expect(await store.reserve(row(2_000, MAX_ADDRESS_ATTEMPTS - 1))).toBe('reserved');
      const e = await failure(store.reserve(row(2_001, MAX_ADDRESS_ATTEMPTS)));
      expect(e).toBeInstanceOf(DrizzleQueryError);
      expect(pgCause(e)).toMatchObject({ code: '23514', constraint_name: 'bitcoin_deposit_addresses_attempt_range' });
      expect(pgCause(await failure(store.reserve(row(2 ** 31))))).toMatchObject({ code: '22003' }); // past integer: the column refuses it
      expect(pgCause(await failure(store.reserve(row(-1))))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_deposit_addresses_index_range' });
    });

    it('openBitcoinDeposit draws the next attempt when the index is another deposit\'s, re-answers it when opened again, and refuses after 8', async () => {
      const network = 'bitcoin-testnet';
      const seed = new Uint8Array(randomBytes(32));
      const cfg = { network, esploraUrls: ['https://a.test'], depositSeed: seed, treasuryKey: new Uint8Array(32).fill(7), confirmations: 2, maxTreasury: null, maxPlatformFee: 2_000n } as BitcoinRailConfig;
      const occupy = async (index: number) => {
        const id = randomUUID();
        cleanup.depositIds.push(id);
        expect(await store.reserve({ depositId: id, network, address: `occupier-${randomUUID()}`, index, attempt: 0 })).toBe('reserved');
      };
      const id = randomUUID();
      cleanup.depositIds.push(id);
      await occupy(depositAddress(cfg, id, 0).index);
      const opened = await openBitcoinDeposit({ cfg, addresses: store }, { depositId: id });
      expect(opened.attempt).toBe(1);
      expect(opened.address).toBe(depositAddress(cfg, id, 1).address);
      const [rec] = await db.select().from(schema.bitcoinDepositAddresses).where(eq(schema.bitcoinDepositAddresses.depositId, id));
      expect(rec).toMatchObject({ network, address: opened.address, derivationIndex: opened.index, attempt: 1 });
      expect(await openBitcoinDeposit({ cfg, addresses: store }, { depositId: id })).toMatchObject({ address: opened.address, attempt: 1 });

      const unlucky = randomUUID();
      for (let attempt = 0; attempt < MAX_ADDRESS_ATTEMPTS; attempt++) await occupy(depositAddress(cfg, unlucky, attempt).index);
      await expect(openBitcoinDeposit({ cfg, addresses: store }, { depositId: unlucky })).rejects.toThrow(/every address drawn in 8 attempts/);
      expect(await db.select().from(schema.bitcoinDepositAddresses).where(eq(schema.bitcoinDepositAddresses.depositId, unlucky))).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('deposit credits', () => {
    const store = bitcoinCreditStore(NET);
    const c = schema.bitcoinDepositCredits;
    const stateOf = async (ref: string) => (await db.select({ s: c.state }).from(c).where(eq(c.depositRef, ref)))[0]?.s;

    it('accepts every state the code writes and refuses any other by CHECK', async () => {
      for (const state of BITCOIN_CREDIT_STATES) expect(await store.insert(credit({ label: `state-${state}`, state }))).toBe(true);
      const e = await failure(store.insert(credit({ label: 'state-bogus', state: 'SETTLED' as never })));
      expect(pgCause(e)).toMatchObject({ code: '23514', constraint_name: 'bitcoin_deposit_credits_state_check' });
      const p = credit({ label: 'state-bogus-update' });
      await store.insert(p);
      expect(pgCause(await failure(store.update(p.depositRef, 'PENDING', { state: 'SETTLED' as never })))).toMatchObject({ code: '23514' });
      expect(pgCause(await failure(store.insert(credit({ label: 'negative', sats: -1n }))))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_deposit_credits_sats_check' });
    });

    it('inserts once per reference and once per outpoint, and round-trips a row with satoshis above 2^53', async () => {
      const r = credit({ label: 'big', sats: BIG, firstSeenAt: new Date('2026-11-20T10:00:00.123Z') });
      expect(await store.insert(r)).toBe(true);
      expect(await store.insert(r)).toBe(false);
      expect(await store.insert({ ...r, depositRef: `${r.depositRef}-other` })).toBe(false); // same (network, txid, vout)
      const back = (await store.rows(0)).find((x) => x.depositRef === r.depositRef)!;
      expect(back).toEqual(r);
      expect(typeof back.sats).toBe('bigint');
    });

    it('walks every transition deposits.ts writes, each a compare-and-set on the state', async () => {
      const r = credit({ label: 'walk', depositId: randomUUID(), intentId: null });
      await store.insert(r);
      // PENDING, mined, still PENDING (a patch in place), then un-mined by a reorg (nulls written).
      expect(await store.update(r.depositRef, 'PENDING', { blockHash: 'aa'.repeat(32), blockHeight: 101, lastSeenTip: 101, state: 'PENDING' })).toBe(true);
      expect(await store.update(r.depositRef, 'PENDING', { state: 'PENDING', blockHash: null, blockHeight: null, lastSeenTip: 102 })).toBe(true);
      expect(await store.update(r.depositRef, 'PENDING', { state: 'HELD', blockHash: 'bb'.repeat(32), blockHeight: 103 })).toBe(true);
      expect(await store.update(r.depositRef, 'PENDING', { state: 'MINTING' })).toBe(false); // not PENDING any more
      expect(await store.update(r.depositRef, 'HELD', { lastSeenTip: 104 })).toBe(true);
      expect(await store.update(r.depositRef, 'HELD', { state: 'MINTING', recipient: BUYER, intentId: r.depositId })).toBe(true);
      expect(await store.update(r.depositRef, 'MINTING', { mintTx: '0xmint' })).toBe(true);
      expect(await store.update(r.depositRef, 'MINTING', { state: 'CREDITED', lastSeenTip: 105 })).toBe(true);
      expect(await store.update(r.depositRef, 'CREDITED', { state: 'REORGED_AFTER_CREDIT', lastSeenTip: 106 })).toBe(true);
      expect(await store.update(r.depositRef, 'REORGED_AFTER_CREDIT', { state: 'CREDITED', blockHash: 'cc'.repeat(32), blockHeight: 107 })).toBe(true);
      const [row] = await db.select().from(c).where(eq(c.depositRef, r.depositRef));
      expect(row).toMatchObject({ state: 'CREDITED', recipient: BUYER, intentId: r.depositId, mintTx: '0xmint', blockHeight: 107, lastSeenTip: 106, network: NET });
      expect(row.updatedAt.getTime()).toBeGreaterThanOrEqual(row.createdAt.getTime());
      // The reference and network never change through a patch.
      expect(await store.update(r.depositRef, 'CREDITED', { depositRef: 'x', network: 'y', firstSeenAt: new Date(0) } as Partial<BitcoinCreditRow>)).toBe(true);
      expect(await stateOf(r.depositRef)).toBe('CREDITED');

      const dust = credit({ label: 'dust' });
      const late = credit({ label: 'late' });
      await store.insert(dust); await store.insert(late);
      expect(await store.update(dust.depositRef, 'PENDING', { state: 'DUST', blockHeight: 50 })).toBe(true);
      expect(await store.update(late.depositRef, 'PENDING', { state: 'EXPIRED_INTENT', blockHeight: 200 })).toBe(true);
      expect(await stateOf(dust.depositRef)).toBe('DUST');
      expect(await stateOf(late.depositRef)).toBe('EXPIRED_INTENT');
    });

    it('removes only an unminted row in the state named, and never a minted one', async () => {
      const r = credit({ label: 'gone' });
      await store.insert(r);
      expect(await store.remove(r.depositRef, 'HELD')).toBe(false);
      expect(await store.remove(r.depositRef, 'PENDING')).toBe(true);
      expect(await stateOf(r.depositRef)).toBeUndefined();
      await expect(store.remove('whatever', 'CREDITED')).rejects.toThrow(/never deleted/);
    });

    it('rows() answers every row not final, and final ones mined at or above the recheck height or not mined', async () => {
      const net = `${NET}-rows`;
      cleanup.addressNets.add(net);
      const s = bitcoinCreditStore(net);
      const mk = (label: string, state: BitcoinCreditRow['state'], blockHeight: number | null) => s.insert({ ...credit({ label: `rows-${label}`, state, blockHeight }), network: net });
      await mk('pending', 'PENDING', 10); await mk('held', 'HELD', 10); await mk('minting', 'MINTING', 10); await mk('reorged', 'REORGED_AFTER_CREDIT', 10);
      await mk('credited-old', 'CREDITED', 10); await mk('credited-new', 'CREDITED', 500); await mk('credited-unmined', 'CREDITED', null);
      await mk('dust-old', 'DUST', 10); await mk('expired-new', 'EXPIRED_INTENT', 500);
      const got = (await s.rows(400)).map((r) => r.depositRef.split('rows-')[1]).sort();
      expect(got).toEqual(['credited-new', 'credited-unmined', 'expired-new', 'held', 'minting', 'pending', 'reorged']);
    });

    it('custodySats sums the minted rows above 2^53 exactly, less those a CONFIRMED sweep took', async () => {
      const net = `${NET}-custody`;
      cleanup.addressNets.add(net);
      const s = bitcoinCreditStore(net);
      const mk = (label: string, state: BitcoinCreditRow['state'], sats: bigint) => s.insert({ ...credit({ label: `custody-${label}`, state, sats }), network: net });
      await mk('a', 'CREDITED', BIG); await mk('b', 'MINTING', 3n); await mk('c', 'REORGED_AFTER_CREDIT', 5n);
      await mk('d', 'PENDING', 1_000n); await mk('e', 'DUST', 7n); await mk('f', 'CREDITED', 11n); await mk('g', 'CREDITED', 13n);
      expect(await s.custodySats()).toBe(BIG + 3n + 5n + 11n + 13n);
      const conf = randomUUID(); const open = randomUUID();
      await db.insert(schema.bitcoinSweeps).values([
        { id: conf, network: net, txid: hex64('custody-conf'), rawTx: '00', inputs: [], amountSats: 1n, feeSats: 1n, state: 'CONFIRMED' },
        { id: open, network: net, txid: hex64('custody-open'), rawTx: '00', inputs: [], amountSats: 1n, feeSats: 1n, state: 'BROADCAST' },
      ]);
      await db.update(c).set({ sweepId: conf }).where(eq(c.depositRef, `ref:${NET}:custody-f`));
      await db.update(c).set({ sweepId: open }).where(eq(c.depositRef, `ref:${NET}:custody-g`));
      expect(await s.custodySats()).toBe(BIG + 3n + 5n + 13n);
    });

    it('saves the cursor as an upsert', async () => {
      const s = bitcoinCreditStore(`${NET}-cursor`);
      cleanup.cursors.push(`bitcoin:${NET}-cursor`);
      expect(await s.cursor()).toBeNull();
      await s.saveCursor({ block: 10, hash: 'aa'.repeat(32) });
      await s.saveCursor({ block: 11, hash: 'bb'.repeat(32) });
      expect(await s.cursor()).toEqual({ block: 11, hash: 'bb'.repeat(32) });
    });

    it('watched() answers the addresses within the horizon with their intents, and markRead writes the attempt and the read apart', async () => {
      const a = schema.bitcoinDepositAddresses;
      const day = 86_400_000;
      const now = Date.now();
      const mk = async (label: string, ageDays: number, intent?: { status: string; network?: string; recipient?: string | null }) => {
        const id = randomUUID();
        const address = `addr:${NET}:${label}`;
        await db.insert(a).values({ depositId: id, network: NET, address, derivationIndex: 5_000 + label.length * 7 + ageDays, attempt: 0, createdAt: new Date(now - ageDays * day) });
        if (intent) {
          cleanup.intents.push(id);
          await db.insert(schema.depositIntents).values({
            id, userId: randomUUID(), accountRef: address, origin: 'o', currency: 'BTC', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
            status: intent.status, network: intent.network ?? NET, recipient: intent.recipient === undefined ? BUYER : intent.recipient,
            expiresAt: new Date(now + day), createdAt: new Date(now - ageDays * day),
          });
        }
        return { id, address };
      };
      const fresh = await mk('fresh', 0, { status: 'OPEN' });
      const closed = await mk('closed', 10, { status: 'EXPIRED' });
      const foreign = await mk('foreign', 1, { status: 'OPEN', network: 'stellar-testnet' });
      const noRecipient = await mk('norecipient', 2, { status: 'OPEN', recipient: null });
      const bare = await mk('bare', 3);
      const lapsed = await mk('lapsed', 364);
      const past = await mk('past', 366);
      const w = await bitcoinCreditStore(NET).watched();
      const by = new Map(w.map((x) => [x.address, x]));
      expect([...by.keys()]).toEqual(expect.arrayContaining([fresh.address, closed.address, foreign.address, noRecipient.address, bare.address, lapsed.address]));
      expect(by.has(past.address)).toBe(false);
      expect(by.get(fresh.address)).toMatchObject({ depositId: fresh.id, lastReadAt: null, lastAttemptAt: null, intent: { id: fresh.id, recipient: BUYER, closed: false } });
      expect(by.get(fresh.address)!.intent!.openedAt).toBeInstanceOf(Date);
      expect(by.get(closed.address)!.intent).toMatchObject({ closed: true });
      expect(by.get(foreign.address)!.intent).toBeNull();
      expect(by.get(noRecipient.address)!.intent).toBeNull();
      expect(by.get(bare.address)!.intent).toBeNull();
      expect(Math.abs(by.get(lapsed.address)!.openedAt.getTime() - (now - 364 * day))).toBeLessThan(1_000);

      const at = new Date('2026-11-26T12:34:56.789Z');
      await bitcoinCreditStore(NET).markRead([fresh.address], [fresh.address, bare.address], at);
      const again = new Map((await bitcoinCreditStore(NET).watched()).map((x) => [x.address, x]));
      expect(again.get(fresh.address)).toMatchObject({ lastReadAt: at, lastAttemptAt: at });
      expect(again.get(bare.address)).toMatchObject({ lastReadAt: null, lastAttemptAt: at });
      expect(again.get(closed.address)).toMatchObject({ lastReadAt: null, lastAttemptAt: null });
      // Another network's store touches none of these.
      await bitcoinCreditStore(`${NET}-x`).markRead([closed.address], [closed.address], at);
      expect((await bitcoinCreditStore(NET).watched()).find((x) => x.address === closed.address)).toMatchObject({ lastAttemptAt: null });
    });
  });

  // -------------------------------------------------------------------------
  describe('a deposit pass on the real store (regtest, a chain in memory)', () => {
    it('credits a payment PENDING -> MINTING -> CREDITED once, flags DUST and EXPIRED_INTENT, and reads the lapsed addresses least recently tried first', async () => {
      const network = 'bitcoin-regtest';
      const day = 86_400_000;
      const seed = new Uint8Array(randomBytes(32));
      const cfg = { network, depositSeed: seed } as BitcoinRailConfig;
      const origin = bitcoinOriginId(network, bitcoinNetwork(network)!.genesisHash);
      const chain = new FakeChain(network);
      const a = schema.bitcoinDepositAddresses;
      cleanup.cursors.push(`bitcoin:${network}`);
      await db.delete(schema.railCursors).where(eq(schema.railCursors.name, `bitcoin:${network}`));
      const now = Date.now();
      const open = async (label: string, opts: { ageDays?: number; intent?: boolean; lastAttempt?: Date | null } = {}) => {
        const id = randomUUID();
        cleanup.depositIds.push(id);
        const { address, index } = depositAddress(cfg, id);
        const createdAt = new Date(now - (opts.ageDays ?? 0) * day);
        await db.insert(a).values({ depositId: id, network, address, derivationIndex: index, attempt: 0, createdAt, lastAttemptAt: opts.lastAttempt ?? null, lastReadAt: opts.lastAttempt ?? null });
        if (opts.intent !== false) {
          cleanup.intents.push(id);
          await db.insert(schema.depositIntents).values({
            id, userId: randomUUID(), accountRef: address, origin, currency: 'BTC', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
            status: 'OPEN', network, recipient: BUYER, expiresAt: new Date(now + 7 * day), createdAt,
          });
        }
        chain.scriptOf.set(address, scriptOfAddress(network, address));
        return { id, address, label };
      };
      const paid = await open('paid');
      const tiny = await open('tiny');
      const stray = await open('stray', { intent: false });
      const l1 = await open('l1', { ageDays: 60, lastAttempt: new Date(now - 3 * day) });
      const l2 = await open('l2', { ageDays: 60, lastAttempt: new Date(now - 1 * day) });
      const l3 = await open('l3', { ageDays: 60, lastAttempt: null });
      const pay = (label: string, address: string, value: number) =>
        chain.send({ txid: txidOf(`${NET}:${label}`), outs: [{ script: scriptOfAddress(network, address), address, value }] });
      pay('paid', paid.address, 150_000);
      pay('tiny', tiny.address, 99);
      pay('stray', stray.address, 100_000);
      const refOf = (label: string) => bitcoinDepositRef(origin, txidOf(`${NET}:${label}`), 0);
      cleanup.refs.push(refOf('paid'), refOf('tiny'), refOf('stray'));
      const mints: string[] = [];
      const credits: Credit[] = [];
      const store = bitcoinCreditStore(network);
      const pass = () => creditBitcoinDeposits({
        network, confirmations: 2, maxTreasury: null, treasuryAddress: taprootAddress(new Uint8Array(32).fill(9), network, 0, 0).address,
        chain: chain.view() as VerifiedChain, store,
        issueDeposit: async (_to, _amt, _o, ref) => { mints.push(ref); return { txHash: `0xmint${mints.length}` }; },
        recordCredit: async (cr) => { credits.push(cr); },
        log: () => {}, alert: () => {},
        // Every address of the window (whatever other regtest rows the database holds) and two lapsed ones.
        budget: { reads: 1_000, ms: 60_000 },
      });
      const st = async (label: string) => (await db.select().from(schema.bitcoinDepositCredits).where(eq(schema.bitcoinDepositCredits.depositRef, refOf(label))))[0];

      await pass();
      expect((await st('paid')).state).toBe('PENDING');
      chain.mine(2);
      const res = await pass();
      expect(res).toMatchObject({ dust: 1 });
      expect(await st('paid')).toMatchObject({ state: 'CREDITED', sats: 150_000n, recipient: BUYER, intentId: paid.id, mintTx: '0xmint1', blockHeight: 1 });
      expect((await st('tiny')).state).toBe('DUST');
      expect((await st('stray')).state).toBe('EXPIRED_INTENT');
      expect(mints).toEqual([refOf('paid')]);
      expect(credits).toEqual([expect.objectContaining({ intentId: paid.id, depositRef: refOf('paid'), gross: 1_500n, net: 1_497n, mintTx: '0xmint1' })]);
      chain.mine();
      await pass();
      expect(mints).toHaveLength(1);
      expect(await store.cursor()).toMatchObject({ block: 3 });

      // The lapsed ones: up to 20 a pass, least recently tried first; all three read here, their attempt written.
      const rows = await db.select().from(a).where(inArray(a.address, [l1.address, l2.address, l3.address]));
      for (const r of rows) {
        expect(r.lastAttemptAt).not.toBeNull();
        expect(r.lastAttemptAt!.getTime()).toBeGreaterThan(now - 60_000);
        expect(r.lastReadAt!.getTime()).toBe(r.lastAttemptAt!.getTime());
      }
    });

    it('with a budget for one lapsed read, reads the one never tried, then the one tried longest ago', async () => {
      const network = `bitcoin-regtest`;
      const day = 86_400_000;
      const seed = new Uint8Array(randomBytes(32));
      const cfg = { network, depositSeed: seed } as BitcoinRailConfig;
      const chain = new FakeChain(network);
      const a = schema.bitcoinDepositAddresses;
      // A fresh chain in memory starts at height 0: the earlier pass's cursor would read as the explorer being behind.
      await db.delete(schema.railCursors).where(eq(schema.railCursors.name, `bitcoin:${network}`));
      const now = Date.now();
      // Every regtest address the database holds is in the watch: count them so the budget leaves exactly one read past them.
      const lapsed = async (label: string, lastAttempt: Date | null) => {
        const id = randomUUID();
        cleanup.depositIds.push(id);
        const { address, index } = depositAddress(cfg, id);
        await db.insert(a).values({ depositId: id, network, address, derivationIndex: index, attempt: 0, createdAt: new Date(now - 200 * day), lastAttemptAt: lastAttempt, lastReadAt: lastAttempt });
        return address;
      };
      // Push every other regtest address to "just tried", so ours are the least recent.
      await db.update(a).set({ lastAttemptAt: new Date(now), lastReadAt: new Date(now) }).where(eq(a.network, network));
      const older = await lapsed('older', new Date(now - 10 * day));
      const newer = await lapsed('newer', new Date(now - 2 * day));
      const never = await lapsed('never', null);
      const watched = await bitcoinCreditStore(network).watched();
      const windowStart = now - 30 * day;
      const hot = watched.filter((w) => w.openedAt.getTime() > windowStart).length;
      const store = bitcoinCreditStore(network);
      const pass = (reads: number) => creditBitcoinDeposits({
        network, confirmations: 2, maxTreasury: null, treasuryAddress: taprootAddress(new Uint8Array(32).fill(9), network, 0, 0).address,
        chain: chain.view() as VerifiedChain, store, issueDeposit: async () => ({ txHash: null }), recordCredit: async () => {},
        log: () => {}, alert: () => {}, budget: { reads, ms: 60_000 },
      });
      const attempted = async () => new Map((await db.select().from(a).where(inArray(a.address, [older, newer, never]))).map((r) => [r.address, r.lastAttemptAt]));
      await pass(hot + 1);
      let at = await attempted();
      expect(at.get(never)).not.toBeNull();
      expect(at.get(older)!.getTime()).toBe(now - 10 * day);
      expect(at.get(newer)!.getTime()).toBe(now - 2 * day);
      await pass(hot + 1);
      at = await attempted();
      expect(at.get(older)!.getTime()).toBeGreaterThan(now - 60_000);
      expect(at.get(newer)!.getTime()).toBe(now - 2 * day);
    });
  });

  // -------------------------------------------------------------------------
  describe('sweeps', () => {
    const net = `${NET}-sweep`;
    cleanup.addressNets.add(net);
    const sweeps = bitcoinSweepStore(net);
    const credits = bitcoinCreditStore(net);
    const c = schema.bitcoinDepositCredits;
    const s = schema.bitcoinSweeps;
    const deposit = async (label: string, sats: bigint, opts: { state?: BitcoinCreditRow['state']; createdAt?: Date } = {}) => {
      const depositId = randomUUID();
      const address = `addr:${net}:${label}`;
      const index = Number.parseInt(hex64(label).slice(0, 7), 16);
      await db.insert(schema.bitcoinDepositAddresses).values({ depositId, network: net, address, derivationIndex: index, attempt: 0 });
      cleanup.depositIds.push(depositId);
      const r = { ...credit({ label, sats, state: opts.state ?? 'CREDITED', depositId, address, firstSeenAt: opts.createdAt ?? new Date() }), network: net };
      await credits.insert(r);
      return { ...r, index };
    };
    const sweep = (id: string, label: string, inputs: { depositRef: string; txid: string; vout: number; sats: bigint }[], state: SweepRecord['state'] = 'PLANNED'): SweepRecord => ({
      id, network: net, txid: hex64(`sweep:${label}`), rawTx: `02${label}`, inputs,
      amountSats: inputs.reduce((t, x) => t + x.sats, 0n) - 500n, feeSats: 500n, state,
    });
    const inputOf = (d: { depositRef: string; txid: string; vout: number; sats: bigint }) => ({ depositRef: d.depositRef, txid: d.txid, vout: d.vout, sats: d.sats });
    let big: Awaited<ReturnType<typeof deposit>>;
    let mid: Awaited<ReturnType<typeof deposit>>;
    let small: Awaited<ReturnType<typeof deposit>>;
    let dust: Awaited<ReturnType<typeof deposit>>;
    let old: Awaited<ReturnType<typeof deposit>>;

    beforeAll(async () => {
      big = await deposit('sw-big', BIG);
      mid = await deposit('sw-mid', 7_000n);
      small = await deposit('sw-small', 5_000n);
      dust = await deposit('sw-dust', 300n, { createdAt: new Date(Date.now() - 3 * 86_400_000) });
      old = await deposit('sw-old', 6_000n, { createdAt: new Date(Date.now() - 2 * 86_400_000) });
      await deposit('sw-pending', 1_000_000n, { state: 'PENDING' });
      await deposit('sw-minting', 1_000_000n, { state: 'MINTING' });
      await deposit('sw-dust2', 330n, { createdAt: new Date(Date.now() - 3 * 86_400_000) });
    });

    it('candidates: CREDITED and in no sweep, worth more than the floor, largest first, joined to the derivation index', async () => {
      const got = await sweeps.candidates(10, 330n);
      expect(got.map((x) => x.depositRef)).toEqual([big.depositRef, mid.depositRef, old.depositRef, small.depositRef]);
      expect(got[0]).toEqual({ depositRef: big.depositRef, address: big.address, index: big.index, txid: big.txid, vout: 0, sats: BIG, since: expect.any(Date) });
      expect(typeof got[0].sats).toBe('bigint');
      expect((await sweeps.candidates(2, 330n)).map((x) => x.depositRef)).toEqual([big.depositRef, mid.depositRef]);
      expect((await sweeps.candidates(10, 6_000n)).map((x) => x.depositRef)).toEqual([big.depositRef, mid.depositRef]);
    });

    it('candidates leaves out the references it is given (I3)', async () => {
      expect((await sweeps.candidates(1, 330n, [big.depositRef])).map((x) => x.depositRef)).toEqual([mid.depositRef]);
      expect((await sweeps.candidates(10, 330n, [big.depositRef, old.depositRef])).map((x) => x.depositRef)).toEqual([mid.depositRef, small.depositRef]);
    });

    it('stale and staleDust: first seen before the date, above and at-or-below the floor', async () => {
      const before = new Date(Date.now() - 86_400_000);
      expect((await sweeps.stale(before, 330n, 10)).map((x) => x.depositRef)).toEqual([old.depositRef]);
      expect(await sweeps.staleDust(before, 330n)).toEqual({ count: 2, sats: 630n });
      expect(await sweeps.staleDust(before, BIG)).toEqual({ count: 3, sats: 6_630n });
    });

    let first: SweepRecord;
    it('plans a sweep and claims its deposits in one transaction, its inputs in jsonb with satoshis as exact decimal strings', async () => {
      first = sweep(randomUUID(), 'first', [inputOf(big), inputOf(mid)]);
      expect(await sweeps.plan(first)).toBe(true);
      expect(await sweeps.open()).toEqual(first);
      const [raw] = (await db.execute(sql`SELECT jsonb_typeof(inputs) AS t, inputs->0->>'sats' AS sats, jsonb_typeof(inputs->0->'sats') AS st FROM bitcoin_sweeps WHERE id = ${first.id}`)) as unknown as Array<{ t: string; sats: string; st: string }>;
      expect(raw).toEqual({ t: 'array', sats: BIG.toString(), st: 'string' });
      const claimed = await db.select({ ref: c.depositRef, sweep: c.sweepId }).from(c).where(eq(c.sweepId, first.id));
      expect(claimed.map((x) => x.ref).sort()).toEqual([big.depositRef, mid.depositRef].sort());
      expect((await sweeps.candidates(10, 330n)).map((x) => x.depositRef)).toEqual([old.depositRef, small.depositRef]);
    });

    it('refuses a second open sweep through the partial unique index, as drizzle wraps it, leaving nothing of the second', async () => {
      // The error as drizzle-orm throws it here: a DrizzleQueryError whose cause is postgres-js's error.
      const e = await failure(db.insert(s).values({ id: randomUUID(), network: net, txid: hex64('probe'), rawTx: '00', inputs: [], amountSats: 1n, feeSats: 1n, state: 'PLANNED' }));
      expect(e).toBeInstanceOf(DrizzleQueryError);
      expect((e as Error).message).not.toMatch(/bitcoin_sweeps_one_open/);
      expect((e as DrizzleQueryError).cause).toMatchObject({ name: 'PostgresError', code: '23505', constraint_name: 'bitcoin_sweeps_one_open' });
      expect(isOneOpenSweepViolation(e)).toBe(true);
      // The same inside a transaction, as plan() meets it.
      const inTx = await failure(db.transaction(async (q) => {
        await q.insert(s).values({ id: randomUUID(), network: net, txid: hex64('probe2'), rawTx: '00', inputs: [], amountSats: 1n, feeSats: 1n, state: 'BROADCAST' });
      }));
      expect(isOneOpenSweepViolation(inTx)).toBe(true);
      // A different unique key is not taken for it.
      const txidDup = await failure(db.insert(s).values({ id: randomUUID(), network: `${net}-other`, txid: first.txid, rawTx: '00', inputs: [], amountSats: 1n, feeSats: 1n, state: 'CONFIRMED' }));
      expect(isOneOpenSweepViolation(txidDup)).toBe(false);
      expect(isUniqueViolation(txidDup, 'bitcoin_sweeps_txid_unique')).toBe(true);

      const second = sweep(randomUUID(), 'second', [inputOf(small)]);
      expect(await sweeps.plan(second)).toBe(false);
      expect(await db.select().from(s).where(eq(s.id, second.id))).toHaveLength(0);
      expect((await db.select({ sweep: c.sweepId }).from(c).where(eq(c.depositRef, small.depositRef)))[0].sweep).toBeNull();
    });

    it('advances by compare-and-set, refuses a state the CHECK does not know, and abandons with its deposits freed in one transaction', async () => {
      expect(await sweeps.advance(first.id, 'BROADCAST', 'CONFIRMED')).toBe(false);
      expect(await sweeps.advance(first.id, 'PLANNED', 'BROADCAST')).toBe(true);
      expect(pgCause(await failure(sweeps.advance(first.id, 'BROADCAST', 'SENT' as never)))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_sweeps_state_check' });
      expect(await sweeps.abandon(first.id, 'PLANNED')).toBe(false);
      expect(await sweeps.abandon(first.id, 'BROADCAST')).toBe(true);
      expect((await db.select({ st: s.state }).from(s).where(eq(s.id, first.id)))[0].st).toBe('ABANDONED');
      expect(await db.select().from(c).where(eq(c.sweepId, first.id))).toHaveLength(0);
      expect(await sweeps.open()).toBeNull();
      expect(await sweeps.abandon(first.id, 'ABANDONED')).toBe(false);
    });

    it('a plan whose deposit another sweep took is rolled back whole: no sweep row, its other deposits unclaimed', async () => {
      const done = sweep(randomUUID(), 'done', [inputOf(big)]);
      expect(await sweeps.plan(done)).toBe(true);
      expect(await sweeps.advance(done.id, 'PLANNED', 'BROADCAST')).toBe(true);
      expect(await sweeps.advance(done.id, 'BROADCAST', 'CONFIRMED')).toBe(true);
      expect(await sweeps.abandon(done.id, 'CONFIRMED')).toBe(false); // a confirmed sweep is never abandoned
      const greedy = sweep(randomUUID(), 'greedy', [inputOf(mid), inputOf(big)]);
      expect(await sweeps.plan(greedy)).toBe(false);
      expect(await db.select().from(s).where(eq(s.id, greedy.id))).toHaveLength(0);
      expect((await db.select({ sweep: c.sweepId }).from(c).where(eq(c.depositRef, mid.depositRef)))[0].sweep).toBeNull();
      expect((await db.select({ sweep: c.sweepId }).from(c).where(eq(c.depositRef, big.depositRef)))[0].sweep).toBe(done.id);
    });

    it('two passes planning at once: exactly one sweep is open', async () => {
      const a = sweep(randomUUID(), 'race-a', [inputOf(mid)]);
      const b = sweep(randomUUID(), 'race-b', [inputOf(small)]);
      const got = await Promise.all([sweeps.plan(a), sweeps.plan(b)]);
      expect(got.filter(Boolean)).toHaveLength(1);
      const open = await db.select().from(s).where(and(eq(s.network, net), inArray(s.state, ['PLANNED', 'BROADCAST'])));
      expect(open).toHaveLength(1);
      const loser = got[0] ? b : a;
      expect((await db.select({ sweep: c.sweepId }).from(c).where(eq(c.depositRef, loser.inputs[0].depositRef)))[0].sweep).toBeNull();
    });

    it('keeps the block a sweep was confirmed in, and reads again those shallow or off the chain, never the open or the deep ones (I4)', async () => {
      const at = async (label: string, state: SweepRecord['state'], height: number | null) => {
        const id = randomUUID();
        await db.insert(s).values({ id, network: `${net}-re`, txid: hex64(`re:${label}`), rawTx: '02', inputs: [], amountSats: BIG, feeSats: 1n, state: 'BROADCAST' });
        if (state !== 'BROADCAST') expect(await re.advance(id, 'BROADCAST', state, height === null ? undefined : { hash: 'ab'.repeat(32), height })).toBe(true);
        return id;
      };
      cleanup.addressNets.add(`${net}-re`);
      const re = bitcoinSweepStore(`${net}-re`);
      const deep = await at('deep', 'CONFIRMED', 90);
      const shallow = await at('shallow', 'CONFIRMED', 100);
      const gone = await at('gone', 'CONFIRMED', 101);
      await re.place(gone, null);
      await at('open', 'BROADCAST', null);
      const got = new Map((await re.recheck(100)).map((x) => [x.id, x.block]));
      expect([...got.keys()].sort()).toEqual([shallow, gone].sort());
      expect(got.get(shallow)).toEqual({ hash: 'ab'.repeat(32), height: 100 });
      expect(got.get(gone)).toBeNull();
      await re.place(gone, { hash: 'cd'.repeat(32), height: 105 });
      expect((await re.recheck(103)).map((x) => [x.id, x.block?.height, x.amountSats])).toEqual([[gone, 105, BIG]]);
      expect(deep).not.toBe(gone);
    });

    it('swept() writes the sweep txid on the rail credits once', async () => {
      const intentId = randomUUID();
      const refs = [`ref:${NET}:swept-1`, `ref:${NET}:swept-2`];
      cleanup.refs.push(...refs);
      await db.insert(schema.railDepositCredits).values(refs.map((depositRef) => ({ intentId, depositRef, gross: '1', fee: '0', net: '1' })));
      const r = sweep(randomUUID(), 'swept', refs.map((depositRef, i) => ({ depositRef, txid: hex64(`swept-${i}`), vout: 0, sats: 1n })));
      await sweeps.swept(r);
      await sweeps.swept({ ...r, txid: 'ff'.repeat(32) });
      const rows = await db.select().from(schema.railDepositCredits).where(inArray(schema.railDepositCredits.depositRef, refs));
      expect(rows.map((x) => x.sweepTx)).toEqual([r.txid, r.txid]);
      await sweeps.swept({ ...r, inputs: [] }); // nothing to do
    });
  });

  // -------------------------------------------------------------------------
  describe('payments', () => {
    const net = `${NET}-pay`;
    cleanup.addressNets.add(net);
    const store = bitcoinPaymentStore(net);
    const p = schema.bitcoinPayments;
    const k = schema.bitcoinPaymentClaims;
    const pay = (label: string, over: Partial<BitcoinPaymentRecord> = {}) => ({ ...payment({ label, ...over }), network: net });
    const claimsOf = async (id: string) => (await db.select().from(k).where(eq(k.paymentId, id))).map((x) => `${x.txid}:${x.vout}`).sort();
    const row = async (id: string) => (await db.select().from(p).where(eq(p.id, id)))[0];

    it('accepts every state the code writes (with what each requires) and refuses any other by CHECK', async () => {
      for (const state of BITCOIN_PAYMENT_STATES) {
        const signed = !['PLANNED', 'ABANDONED'].includes(state);
        const confirmed = state === 'CONFIRMED';
        const r = pay(`check-${state}`);
        await db.insert(p).values({
          id: r.id, network: net, redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, destination: r.destination,
          netSats: r.netSats, ceilingSats: r.ceilingSats, inputs: [], changeSats: r.changeSats, feeSats: r.feeSats, feeRateMilli: r.feeRateMilli,
          state, ...(signed ? { txid: hex64(`check-${state}`), rawTx: '02' } : {}),
          ...(confirmed ? { confirmedTxid: hex64(`check-${state}`), blockHash: 'aa'.repeat(32), blockHeight: 9 } : {}),
        });
      }
      const base = pay('check-bad');
      const values = {
        id: base.id, network: net, redemptionRef: base.redemptionRef, withdrawalId: base.withdrawalId, destination: base.destination,
        netSats: base.netSats, ceilingSats: base.ceilingSats, inputs: [], changeSats: base.changeSats, feeSats: base.feeSats, feeRateMilli: base.feeRateMilli,
      };
      expect(pgCause(await failure(db.insert(p).values({ ...values, state: 'PAID', txid: 'aa', rawTx: '02' })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_state_check' });
      expect(pgCause(await failure(db.insert(p).values({ ...values, state: 'SIGNED' })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_signed_check' });
      expect(pgCause(await failure(db.insert(p).values({ ...values, state: 'CONFIRMED', txid: 'aa', rawTx: '02' })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_confirmed_check' });
      expect(pgCause(await failure(db.insert(p).values({ ...values, feeSats: values.ceilingSats + 1n })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_amounts_check' });
    });

    let first: BitcoinPaymentRecord;
    it('plans a record and claims its outputs in one transaction; a second plan of the reference is `exists`; jsonb and bigints round-trip above 2^53', async () => {
      first = pay('first', {
        netSats: BIG, ceilingSats: BIG, feeSats: BIG - 1n, changeSats: BIG + 1n, feeRateMilli: BIG,
        inputs: [{ txid: hex64('t1').toUpperCase(), vout: 1, sats: BIG }, { txid: hex64('t2'), vout: 0, sats: 2n ** 62n }],
      });
      expect(await store.plan(first)).toBe('planned');
      const back = (await store.byRef(first.redemptionRef))!;
      expect(back).toEqual({ ...first, createdAt: back.createdAt });
      expect(Math.abs(back.createdAt.getTime() - first.createdAt.getTime())).toBeLessThan(1); // timestamptz keeps milliseconds
      expect(await claimsOf(first.id)).toEqual([`${hex64('t1')}:1`, `${hex64('t2')}:0`].sort());
      expect([...(await store.claimed())].sort()).toEqual([`${hex64('t1')}:1`, `${hex64('t2')}:0`].sort());
      const [raw] = (await db.execute(sql`SELECT jsonb_typeof(inputs) AS t, inputs->0->>'sats' AS sats, jsonb_typeof(replaced) AS r FROM bitcoin_payments WHERE id = ${first.id}`)) as unknown as Array<{ t: string; sats: string; r: string }>;
      expect(raw).toEqual({ t: 'array', sats: BIG.toString(), r: 'array' });

      expect(await store.plan({ ...pay('again'), redemptionRef: first.redemptionRef })).toBe('exists');
      expect(await store.byRef('0xnone')).toBeNull();
    });

    it('a plan whose output another payment claimed is `claimed`, and leaves no record and no claim behind (rolled back)', async () => {
      const greedy = pay('greedy', { inputs: [{ txid: hex64('free'), vout: 0, sats: 1_000_000n }, { txid: hex64('t2'), vout: 0, sats: 1n }] });
      expect(await store.plan(greedy)).toBe('claimed');
      expect(await store.byRef(greedy.redemptionRef)).toBeNull();
      expect(await db.select().from(k).where(eq(k.txid, hex64('free')))).toHaveLength(0);
      // The error as drizzle throws it: wrapped, the driver's 23505 on the claims' primary key as its cause.
      const e = await failure(db.insert(k).values({ network: net, txid: hex64('t2'), vout: 0, paymentId: randomUUID() }));
      expect(e).toBeInstanceOf(DrizzleQueryError);
      expect((e as DrizzleQueryError).cause).toMatchObject({ code: '23505', constraint_name: 'bitcoin_payment_claims_pkey' });
      expect(isUniqueViolation(e, 'bitcoin_payment_claims_pkey')).toBe(true);
      expect(isUniqueViolation(e, 'bitcoin_payments_redemption_ref_unique')).toBe(false);
      // The same outpoint on another network is another output.
      const elsewhere = { ...pay('elsewhere', { inputs: [{ txid: hex64('t2'), vout: 0, sats: 1n }] }), network: `${net}-b` };
      cleanup.addressNets.add(`${net}-b`);
      expect(await bitcoinPaymentStore(`${net}-b`).plan(elsewhere)).toBe('planned');
    });

    it('update is a compare-and-set on (state, version) that bumps the version; replaced versions keep exact fees', async () => {
      const r = (await store.byRef(first.redemptionRef))!;
      const signed = { state: 'SIGNED' as const, txid: hex64('v1'), rawTx: '02aa', feeSats: 3_000n, feeRateMilli: 12_000n };
      expect(await store.update(r.id, { state: 'PLANNED', version: 1 }, signed)).toBe(false);
      expect(await store.update(r.id, { state: 'SIGNED', version: 0 }, signed)).toBe(false);
      expect(await store.update(r.id, { state: 'PLANNED', version: 0 }, signed)).toBe(true);
      expect(await store.update(r.id, { state: 'PLANNED', version: 0 }, signed)).toBe(false);
      const at = new Date('2026-11-27T01:02:03.456Z');
      expect(await store.update(r.id, { state: 'SIGNED', version: 1 }, { state: 'BROADCAST', broadcastAt: at })).toBe(true);
      const replaced = [{ txid: hex64('v1'), rawTx: '02aa', feeSats: BIG }];
      expect(await store.update(r.id, { state: 'BROADCAST', version: 2 }, { txid: hex64('v2'), rawTx: '02bb', replaced, feeSats: 4_000n })).toBe(true);
      const back = (await store.byRef(first.redemptionRef))!;
      expect(back).toMatchObject({ state: 'BROADCAST', version: 3, txid: hex64('v2'), rawTx: '02bb', feeSats: 4_000n, replaced, broadcastAt: at });
      // The CHECK holds against a patch the code never writes: SIGNED with its bytes cleared.
      expect(pgCause(await failure(store.update(r.id, { state: 'BROADCAST', version: 3 }, { txid: null })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_signed_check' });
      expect((await row(r.id)).version).toBe(3);
    });

    it('concurrent writers of one (state, version): exactly one wins', async () => {
      const r = pay('race', { inputs: [{ txid: hex64('race'), vout: 0, sats: 9_000n }] });
      expect(await store.plan(r)).toBe('planned');
      const got = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        store.update(r.id, { state: 'PLANNED', version: 0 }, { state: 'SIGNED', txid: hex64(`race-${i}`), rawTx: `02${i}` })));
      expect(got.filter(Boolean)).toHaveLength(1);
      const after = await row(r.id);
      expect(after).toMatchObject({ state: 'SIGNED', version: 1 });
      expect(after.txid).toBe(hex64(`race-${got.indexOf(true)}`));
    });

    it('concurrent plans: one record per reference, and one payment per output', async () => {
      const same = pay('dup-a', { inputs: [{ txid: hex64('dup-a'), vout: 0, sats: 9_000n }] });
      const twin = { ...pay('dup-b', { inputs: [{ txid: hex64('dup-b'), vout: 0, sats: 9_000n }] }), redemptionRef: same.redemptionRef };
      expect((await Promise.all([store.plan(same), store.plan(twin)])).sort()).toEqual(['exists', 'planned']);
      expect(await db.select().from(p).where(eq(p.redemptionRef, same.redemptionRef))).toHaveLength(1);
      const shared = { txid: hex64('contested'), vout: 3, sats: 9_000n };
      const plans = Array.from({ length: 4 }, (_, i) => pay(`contest-${i}`, { inputs: [shared, { txid: hex64(`own-${i}`), vout: 0, sats: 1n }] }));
      const got = await Promise.all(plans.map((r) => store.plan(r)));
      expect(got.filter((x) => x === 'planned')).toHaveLength(1);
      expect(got.filter((x) => x === 'claimed')).toHaveLength(3);
      // The losers left neither a record nor a claim on their own outputs.
      const losers = plans.filter((_, i) => got[i] === 'claimed');
      expect(await db.select().from(p).where(inArray(p.id, losers.map((r) => r.id)))).toHaveLength(0);
      expect(await db.select().from(k).where(inArray(k.paymentId, losers.map((r) => r.id)))).toHaveLength(0);
    });

    it('a writer blocked behind another transaction on the row loses cleanly once that one commits', async () => {
      const r = pay('blocked', { inputs: [{ txid: hex64('blocked'), vout: 0, sats: 9_000n }] });
      expect(await store.plan(r)).toBe('planned');
      let release!: () => void;
      const held = new Promise<void>((res) => { release = res; });
      let locked!: () => void;
      const isLocked = new Promise<void>((res) => { locked = res; });
      const holder = db.transaction(async (q) => {
        await q.update(p).set({ state: 'SIGNED', txid: hex64('holder'), rawTx: '02', version: sql`${p.version} + 1` }).where(eq(p.id, r.id));
        locked();
        await held;
      });
      await isLocked;
      const loser = store.abandon(r.id, 0); // waits on the row lock
      await sleep(300);
      release();
      await holder;
      expect(await loser).toBe(false);
      expect(await row(r.id)).toMatchObject({ state: 'SIGNED', version: 1, txid: hex64('holder') });
      expect(await claimsOf(r.id)).toEqual([`${hex64('blocked')}:0`]); // the abandon released nothing
    });

    it('replan swaps the claims in one transaction; a refused swap keeps the old claims and version', async () => {
      const r = pay('replan', { inputs: [{ txid: hex64('rp-a'), vout: 0, sats: 9_000n }] });
      expect(await store.plan(r)).toBe('planned');
      const next = [{ txid: hex64('rp-b'), vout: 2, sats: BIG }];
      expect(await store.replan(r.id, { state: 'PLANNED', version: 1 }, { inputs: next })).toBe(false);
      expect(await store.replan(r.id, { state: 'PLANNED', version: 0 }, { inputs: next, changeSats: 1n, feeSats: 2n })).toBe(true);
      expect(await claimsOf(r.id)).toEqual([`${hex64('rp-b')}:2`]);
      expect((await store.byRef(r.redemptionRef))!).toMatchObject({ version: 1, inputs: next, changeSats: 1n, feeSats: 2n, state: 'PLANNED' });
      // An output another payment holds: refused, and the delete of its own claims rolled back.
      const taken = [{ txid: hex64('t2'), vout: 0, sats: 1n }];
      expect(await store.replan(r.id, { state: 'PLANNED', version: 1 }, { inputs: taken })).toBe(false);
      expect(await claimsOf(r.id)).toEqual([`${hex64('rp-b')}:2`]);
      expect((await row(r.id)).version).toBe(1);
      // A signed record is never re-planned.
      expect(await store.update(r.id, { state: 'PLANNED', version: 1 }, { state: 'SIGNED', txid: hex64('rp-sig'), rawTx: '02' })).toBe(true);
      expect(await store.replan(r.id, { state: 'SIGNED', version: 2 }, { inputs: next })).toBe(false);
    });

    it('abandon: PLANNED at that version only, claims released with it; re-planned from ABANDONED it claims again', async () => {
      const r = pay('abandon', { inputs: [{ txid: hex64('ab'), vout: 0, sats: 9_000n }] });
      expect(await store.plan(r)).toBe('planned');
      expect(await store.abandon(r.id, 1)).toBe(false);
      expect(await store.abandon(r.id, 0)).toBe(true);
      expect(await row(r.id)).toMatchObject({ state: 'ABANDONED', version: 1 });
      expect(await claimsOf(r.id)).toEqual([]);
      expect(await store.abandon(r.id, 1)).toBe(false);
      expect(await store.replan(r.id, { state: 'ABANDONED', version: 1 }, { state: 'PLANNED', inputs: [{ txid: hex64('ab2'), vout: 0, sats: 9_000n }] })).toBe(true);
      expect(await row(r.id)).toMatchObject({ state: 'PLANNED', version: 2 });
      expect(await claimsOf(r.id)).toEqual([`${hex64('ab2')}:0`]);
    });

    it('abandonConflicted: SIGNED, BROADCAST or REORGED_AFTER_PAY at that version, claims released in the same transaction; re-planned after', async () => {
      const r = pay('conflicted', { inputs: [{ txid: hex64('cf'), vout: 0, sats: 9_000n }] });
      expect(await store.plan(r)).toBe('planned');
      expect(await store.abandonConflicted(r.id, { state: 'PLANNED', version: 0 })).toBe(false);
      expect(await store.update(r.id, { state: 'PLANNED', version: 0 }, { state: 'SIGNED', txid: hex64('cf-v1'), rawTx: '02' })).toBe(true);
      expect(await store.update(r.id, { state: 'SIGNED', version: 1 }, { state: 'BROADCAST', broadcastAt: new Date() })).toBe(true);
      expect(await store.abandonConflicted(r.id, { state: 'BROADCAST', version: 1 })).toBe(false);
      expect(await store.abandonConflicted(r.id, { state: 'BROADCAST', version: 2 })).toBe(true);
      expect(await row(r.id)).toMatchObject({ state: 'ABANDONED_CONFLICTED', version: 3, txid: hex64('cf-v1') });
      expect(await claimsOf(r.id)).toEqual([]);
      expect(await store.abandonConflicted(r.id, { state: 'ABANDONED_CONFLICTED', version: 3 })).toBe(false);
      expect(await store.replan(r.id, { state: 'ABANDONED_CONFLICTED', version: 3 }, {
        state: 'PLANNED', txid: null, rawTx: null, replaced: [], inputs: [{ txid: hex64('cf2'), vout: 0, sats: 9_000n }],
      })).toBe(true);
      expect(await row(r.id)).toMatchObject({ state: 'PLANNED', version: 4, txid: null, rawTx: null });
      expect(await claimsOf(r.id)).toEqual([`${hex64('cf2')}:0`]);
    });

    it('active(): SIGNED, BROADCAST and REORGED_AFTER_PAY always, CONFIRMED at or above the recheck height', async () => {
      const n2 = `${net}-active`;
      cleanup.addressNets.add(n2);
      const s2 = bitcoinPaymentStore(n2);
      const mk = async (label: string, to: BitcoinPaymentState, height?: number) => {
        const r = { ...pay(`active-${label}`, { inputs: [{ txid: hex64(`active-${label}`), vout: 0, sats: 9_000n }] }), network: n2 };
        expect(await s2.plan(r)).toBe('planned');
        if (to === 'PLANNED') return;
        expect(await s2.update(r.id, { state: 'PLANNED', version: 0 }, { state: to === 'ABANDONED' ? 'ABANDONED' : 'SIGNED', txid: hex64(`a-${label}`), rawTx: '02' })).toBe(true);
        if (to === 'SIGNED' || to === 'ABANDONED') return;
        expect(await s2.update(r.id, { state: 'SIGNED', version: 1 }, {
          state: to, ...(to === 'CONFIRMED' || to === 'REORGED_AFTER_PAY' ? { confirmedTxid: hex64(`a-${label}`), blockHash: 'aa'.repeat(32), blockHeight: height ?? 1 } : {}),
        })).toBe(true);
      };
      await mk('planned', 'PLANNED'); await mk('signed', 'SIGNED'); await mk('broadcast', 'BROADCAST'); await mk('reorged', 'REORGED_AFTER_PAY', 5);
      await mk('conf-old', 'CONFIRMED', 10); await mk('conf-new', 'CONFIRMED', 100); await mk('abandoned', 'ABANDONED');
      const got = (await s2.active(50)).map((r) => r.redemptionRef);
      const refOf = (l: string) => pay(`active-${l}`).redemptionRef;
      expect(got.sort()).toEqual(['signed', 'broadcast', 'reorged', 'conf-new'].map(refOf).sort());
    });

    it('a transaction that dies after writing a record and its claims leaves neither', async () => {
      const r = pay('crash', { inputs: [{ txid: hex64('crash'), vout: 0, sats: 9_000n }] });
      await expect(db.transaction(async (q) => {
        await q.insert(p).values({
          id: r.id, network: net, redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, destination: r.destination,
          netSats: r.netSats, ceilingSats: r.ceilingSats, inputs: [], changeSats: r.changeSats, feeSats: r.feeSats, feeRateMilli: r.feeRateMilli,
        });
        await q.insert(k).values({ network: net, txid: hex64('crash'), vout: 0, paymentId: r.id });
        throw new Error('the process died here');
      })).rejects.toThrow(/died/);
      expect(await row(r.id)).toBeUndefined();
      expect(await claimsOf(r.id)).toEqual([]);
      // And the store's own plan can take the outputs afterwards.
      expect(await store.plan(r)).toBe('planned');
    });

    it('keeps what of the ceiling is the platform\'s, never the whole of it (I1)', async () => {
      const r = pay('platform');
      r.ceilingSats = 5_000n; r.platformSats = 2_000n;
      expect(await store.plan(r)).toBe('planned');
      expect(await store.byRef(r.redemptionRef)).toMatchObject({ ceilingSats: 5_000n, platformSats: 2_000n });
      expect(await store.replan(r.id, { state: 'PLANNED', version: 0 }, { ceilingSats: 3_000n, platformSats: 0n, feeSats: 1_000n, inputs: r.inputs })).toBe(true);
      expect(await store.byRef(r.redemptionRef)).toMatchObject({ ceilingSats: 3_000n, platformSats: 0n });
      expect(pgCause(await failure(store.update(r.id, { state: 'PLANNED', version: 1 }, { platformSats: 3_000n })))).toMatchObject({ code: '23514', constraint_name: 'bitcoin_payments_platform_fee_check' });
    });

    it('unsweptSats sums the credited deposits no sweep sent yet, worth more than the floor (M2)', async () => {
      const un = `${net}-un`;
      cleanup.addressNets.add(un);
      const c = schema.bitcoinDepositCredits;
      const sweepIn = async (state: string) => {
        const id = randomUUID();
        await db.insert(schema.bitcoinSweeps).values({ id, network: un, txid: hex64(`un:${id}`), rawTx: '02', inputs: [], amountSats: 1n, feeSats: 1n, state });
        return id;
      };
      const dep = async (label: string, sats: bigint, state: BitcoinCreditRow['state'], sweepId: string | null = null) => {
        await db.insert(c).values({ network: un, depositRef: `un:${NET}:${label}`, address: `un:${label}`, txid: hex64(`un:${label}`), vout: 0, sats, state, lastSeenTip: 1, sweepId });
      };
      await dep('free', BIG, 'CREDITED');
      await dep('minting', 1_000n, 'MINTING');
      await dep('planned', 2_000n, 'CREDITED', await sweepIn('PLANNED'));
      await dep('sent', 4_000n, 'CREDITED', await sweepIn('CONFIRMED'));
      await dep('small', 100n, 'CREDITED');
      await dep('pending', 8_000n, 'PENDING');
      await dep('reorged', 16_000n, 'REORGED_AFTER_CREDIT');
      expect(await bitcoinPaymentStore(un).unsweptSats(100n)).toBe(BIG + 3_000n);
      expect(await store.unsweptSats(0n)).toBe(0n);
    });

    it('isDepositAddress: this network\'s deposit addresses only', async () => {
      const id = randomUUID();
      cleanup.depositIds.push(id);
      await db.insert(schema.bitcoinDepositAddresses).values({ depositId: id, network: net, address: `tb1p${NET}deposit`, derivationIndex: 77, attempt: 0 });
      expect(await store.isDepositAddress(`tb1p${NET}deposit`)).toBe(true);
      expect(await store.isDepositAddress(`tb1p${NET}other`)).toBe(false);
      expect(await bitcoinPaymentStore(`${net}-b`).isDepositAddress(`tb1p${NET}deposit`)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe('the repository', () => {
    const repo = new DealRepository();

    it('withdrawalByRedemptionRef finds the row by its burn\'s redemption reference', async () => {
      const id = randomUUID();
      const ref = `0x${hex64('wd')}`;
      cleanup.withdrawals.push(id);
      await db.insert(schema.securexWithdrawals).values({
        id, userId: randomUUID(), party: 'ACCOUNT', holder: '0xholder', network: 'bitcoin-regtest', destination: 'bcrt1qdest',
        gross: BIG.toString(), fee: '1', net: (BIG - 1n).toString(), redemptionRef: ref, permitDeadline: '0', permitSignature: '0x', intentSignature: '0x',
      });
      expect(await repo.withdrawalByRedemptionRef(ref)).toMatchObject({ id, network: 'bitcoin-regtest', gross: BIG.toString() });
      expect(await repo.withdrawalByRedemptionRef(`0x${hex64('none')}`)).toBeNull();
    });

    it('uncreditedAccountDeposits leaves every Bitcoin credit out and still answers the Stellar and EVM ones', async () => {
      const mk = async (label: string, network: string, opts: { bitcoin?: boolean; ledgered?: boolean } = {}) => {
        const intentId = randomUUID();
        const userId = randomUUID();
        const ref = `ref:${NET}:acct-${label}`;
        cleanup.intents.push(intentId);
        cleanup.refs.push(ref);
        await db.insert(schema.depositIntents).values({
          id: intentId, userId, accountRef: ref, origin: 'o', currency: 'USD', declaredAmount: '1', quotedFee: '0', quotedNet: '1',
          status: 'CREDITED', network, recipient: BUYER, expiresAt: new Date(Date.now() + 86_400_000),
        });
        await db.insert(schema.railDepositCredits).values({ intentId, depositRef: ref, gross: '100', fee: '1', net: '99' });
        if (opts.bitcoin) {
          await db.insert(schema.bitcoinDepositCredits).values({
            network, depositRef: ref, depositId: intentId, intentId, address: `addr:${NET}:${label}`, txid: hex64(`acct-${label}`), vout: 0,
            sats: 150_000n, state: 'CREDITED', lastSeenTip: 1,
          });
        }
        if (opts.ledgered) await db.insert(schema.accountEntries).values({ userId, kind: 'DEPOSIT', amount: '99', ref });
        return ref;
      };
      const stellar = await mk('stellar', 'stellar-testnet');
      const evm = await mk('evm', 'ethereum-sepolia');
      const btc = await mk('btc', 'bitcoin-regtest', { bitcoin: true });
      const done = await mk('done', 'ethereum-sepolia', { ledgered: true });
      const got = (await repo.uncreditedAccountDeposits()).filter((r) => [stellar, evm, btc, done].includes(r.deposit_ref));
      expect(got.map((r) => r.deposit_ref).sort()).toEqual([evm, stellar].sort());
      expect(got.find((r) => r.deposit_ref === evm)).toMatchObject({ net: '99', network: 'ethereum-sepolia' });
    });
  });
});
