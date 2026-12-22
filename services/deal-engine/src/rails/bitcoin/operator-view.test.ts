import { p2wpkh, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { scriptOfAddress, type VerifiedChain } from './deposits';
import { FakeChain, fakeTxOfHex, txidOf } from './fake-chain.fixture';
import { MemPayments } from './mem-payments.fixture';
import { abandonConflictedAsOperator, abandonSweepAsOperator, abandonUnsignedAsOperator, type BitcoinOperatorDeps, type BitcoinWithdrawalRow } from './operator';
import { ChainProofs, bitcoinPaymentView, bitcoinSweepView } from './operator-view';
import { BITCOIN_PAYMENT_STATES, bitcoinWithdrawalSplit, payBitcoinWithdrawal, type BitcoinPaymentDeps } from './payments';
import { treasuryAddress, type SweepRecord, type SweepStore } from './sweep';

/** What the operators' rows say of a Bitcoin payment or sweep, and that a button is offered exactly when the engine would act. */
const NET = 'bitcoin-testnet' as const;
const N = 2;
const treasuryKey = new Uint8Array(32).fill(7);
const TREASURY = treasuryAddress({ network: NET, treasuryKey });
const SCRIPT = scriptOfAddress(NET, TREASURY);
const DEST = p2wpkh(pubECDSA(new Uint8Array(32).fill(11)), TEST_NETWORK).address!;
const REF = '0x' + '0a'.repeat(32);

async function setup() {
  const chain = new FakeChain(NET);
  chain.conflicts = true;
  chain.feeRates = { '3': 4 };
  chain.scriptOf.set(TREASURY, SCRIPT);
  chain.onBroadcast = (hex) => chain.send(fakeTxOfHex(hex)).txid;
  chain.send({ txid: txidOf('fund'), outs: [{ script: SCRIPT, address: TREASURY, value: 600_000 }] });
  chain.mine(N);
  const view = chain.view() as VerifiedChain;
  const store = new MemPayments();
  const deps: BitcoinPaymentDeps = { network: NET, confirmations: N, treasuryKey, chain: view, store };
  const s = bitcoinWithdrawalSplit(5_000n, 30n);
  const txid = await payBitcoinWithdrawal(deps, {
    id: 'w-1', status: 'BURNED', holder: '0x' + '11'.repeat(20), destination: DEST, gross: 5_000n, fee: s.fee, net: s.net,
    redemptionRef: REF, permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn',
  });
  const row: BitcoinWithdrawalRow = { id: 'w-1', network: NET, status: 'PAID', payTx: txid };
  const sweep: { record: SweepRecord | null } = { record: null };
  const op: BitcoinOperatorDeps = {
    network: NET, lock: async (fn) => ({ ran: true, value: await fn() }), chain: async () => view, payments: () => deps,
    sweeps: { open: async () => sweep.record, abandon: async () => true } as unknown as SweepStore,
    rows: { byRedemptionRef: async (r) => (r === REF ? row : null), update: async (_id, p) => { Object.assign(row, p); } },
    log: () => undefined, alert: () => undefined,
  };
  const proofs = (now = () => 0) => new ChainProofs(now).on(NET, N, async () => view);
  /** The payment's transaction dropped and its input spent by another, N deep. */
  const kill = () => {
    chain.drop(txid!);
    chain.send({ txid: txidOf('other'), outs: [{ script: SCRIPT, address: TREASURY, value: 1 }], ins: [{ txid: txidOf('fund'), vout: 0 }] });
    chain.mine(N);
  };
  return { chain, view, store, row, txid, op, proofs, kill, sweep, record: async () => (await store.byRef(REF))! };
}

describe('a payout row on Bitcoin', () => {
  it('says the payment, its transaction and when it was first planned', async () => {
    const t = await setup();
    const r = await t.record();
    expect(await bitcoinPaymentView(r, t.row, t.proofs())).toEqual({
      state: 'BROADCAST', txid: t.txid, createdAt: r.createdAt.toISOString(), abandon: null,
    });
    expect((await bitcoinPaymentView({ ...r, state: 'CONFIRMED', confirmedTxid: 'cd'.repeat(32) }, t.row, t.proofs())).txid).toBe('cd'.repeat(32));
  });

  it('offers to give up a signed payment only once the chain proves it dead, as the engine then does', async () => {
    const t = await setup();
    expect((await bitcoinPaymentView(await t.record(), t.row, t.proofs())).abandon).toBeNull();
    expect(await abandonConflictedAsOperator(t.op, REF)).toMatchObject({ status: 409 });
    t.kill();
    expect((await bitcoinPaymentView(await t.record(), t.row, t.proofs())).abandon).toBe('conflicted');
    expect(await abandonConflictedAsOperator(t.op, REF)).toMatchObject({ status: 200 });
    // Its row is STUCK now, and nothing is left to give up: it is retried.
    expect((await bitcoinPaymentView(await t.record(), t.row, t.proofs())).abandon).toBeNull();
  });

  it('offers what the engine accepts for every payment and row state, and nothing it refuses', async () => {
    for (const dead of [false, true]) for (const state of BITCOIN_PAYMENT_STATES) for (const status of ['REQUESTED', 'BURNED', 'PAID', 'HELD', 'STUCK', 'FAILED', 'RETURNED']) {
      const t = await setup();
      if (dead) t.kill();
      const stored = [...t.store.rows.values()][0];
      stored.state = state;
      t.row.status = status;
      const offered = (await bitcoinPaymentView(await t.record(), t.row, t.proofs())).abandon;
      const act = offered === 'unsigned' ? abandonUnsignedAsOperator : abandonConflictedAsOperator;
      const at = `${state} on a ${status} row, ${dead ? 'dead' : 'alive'}`;
      // Given up, and put back in the queue by Retry: the next pass pays it afresh. The engine would take it out again.
      // Both are paid afresh by the next passes: the engine would take the abandon, and it would only stop them (B8).
      if (state === 'ABANDONED_CONFLICTED' && ['BURNED', 'HELD'].includes(status)) { expect([at, offered]).toEqual([at, null]); continue; }
      if (offered) expect([at, (await act(t.op, REF)).status]).toEqual([at, 200]);
      else {
        // Not offered: refused, or already given up with nothing left to change.
        for (const fn of [abandonUnsignedAsOperator, abandonConflictedAsOperator]) {
          const before = JSON.stringify([t.row, (await t.record()).state]);
          await fn(t.op, REF);
          expect([at, JSON.stringify([t.row, (await t.record()).state])]).toEqual([at, before]);
        }
      }
    }
  });

  it('offers nothing for a record that names another withdrawal', async () => {
    const t = await setup();
    t.kill();
    expect((await bitcoinPaymentView({ ...(await t.record()), withdrawalId: 'w-2' }, t.row, t.proofs())).abandon).toBeNull();
  });

  it('says it could not check rather than that there is nothing to do, and offers nothing with no rail', async () => {
    const t = await setup();
    const down = new ChainProofs(() => 0).on(NET, N, async () => { throw new Error('down'); });
    expect(await bitcoinPaymentView(await t.record(), t.row, down)).toMatchObject({ abandon: null, unchecked: true });
    const off = await bitcoinPaymentView(await t.record(), t.row, null);
    expect(off.abandon).toBeNull();
    expect(off).not.toHaveProperty('unchecked');
  });
});

describe('after a dead payment is given up and Retry is pressed', () => {
  it('offers nothing while the row waits for the next pass', async () => {
    const t = await setup();
    t.kill();
    expect(await abandonConflictedAsOperator(t.op, REF)).toMatchObject({ status: 200 });
    t.row.status = 'BURNED'; // POST /v1/rails/withdrawals/:id/retry
    expect(await bitcoinPaymentView(await t.record(), t.row, t.proofs())).toMatchObject({ state: 'ABANDONED_CONFLICTED', abandon: null });
  });
});

describe('the open sweep', () => {
  const record = (over: Partial<SweepRecord> = {}): SweepRecord & { createdAt: Date } => ({
    id: '00000000-0000-4000-8000-000000000001', network: NET, txid: txidOf('sweep'), rawTx: '02', amountSats: 599_000n, feeSats: 1_000n, state: 'BROADCAST',
    inputs: [{ depositRef: 'r', txid: txidOf('fund'), vout: 0, sats: 600_000n }], createdAt: new Date('2026-12-01T00:00:00Z'), ...over,
  });

  it('is offered to be given up only when the chain knows it nowhere and none of its inputs is spent', async () => {
    const t = await setup();
    // An output of the treasury, not spent by the payment: its own funding.
    t.chain.send({ txid: txidOf('dep'), outs: [{ script: SCRIPT, address: TREASURY, value: 600_000 }] });
    t.chain.mine(1);
    const lost = record({ inputs: [{ depositRef: 'r', txid: txidOf('dep'), vout: 0, sats: 600_000n }] });
    t.sweep.record = lost;
    expect(await bitcoinSweepView(lost, t.proofs())).toEqual({
      id: lost.id, state: 'BROADCAST', txid: lost.txid, amount: '0.00599', createdAt: '2026-12-01T00:00:00.000Z', abandon: true,
    });
    expect(await abandonSweepAsOperator(t.op, lost.id)).toMatchObject({ status: 200 });
    t.chain.send({ txid: lost.txid, outs: [{ script: SCRIPT, address: TREASURY, value: 599_000 }] });
    expect((await bitcoinSweepView(lost, t.proofs())).abandon).toBe(false);
    expect(await abandonSweepAsOperator(t.op, lost.id)).toMatchObject({ status: 409 });
  });

  it('says it could not check', async () => {
    const down = new ChainProofs(() => 0).on(NET, N, async () => { throw new Error('down'); });
    expect(await bitcoinSweepView(record(), down)).toMatchObject({ abandon: false, unchecked: true });
  });
});

describe('asking the chain', () => {
  it('asks once a minute at most for the same payment, an explorer that does not answer included, and again once it changed', async () => {
    const t = await setup();
    let now = 0; let asked = 0;
    const memo = new ChainProofs(() => now);
    const on = () => memo.on(NET, N, async () => { asked++; return t.view; });
    await bitcoinPaymentView(await t.record(), t.row, on());
    await bitcoinPaymentView(await t.record(), t.row, on());
    expect(asked).toBe(1);
    now = 60_001;
    await bitcoinPaymentView(await t.record(), t.row, on());
    expect(asked).toBe(2);
    await bitcoinPaymentView({ ...(await t.record()), version: 99 }, t.row, on());
    expect(asked).toBe(3);
    let failed = 0;
    const down = new ChainProofs(() => now);
    for (let i = 0; i < 3; i++) await bitcoinPaymentView(await t.record(), t.row, down.on(NET, N, async () => { failed++; throw new Error('down'); }));
    expect(failed).toBe(1);
  });
});
