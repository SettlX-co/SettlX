import { p2wpkh, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import type { BitcoinRailConfig } from './config';
import { scriptOfAddress, type VerifiedChain } from './deposits';
import { FakeChain, fakeTxOfHex, txidOf } from './fake-chain.fixture';
import { MemPayments } from './mem-payments.fixture';
import {
  abandonConflictedAsOperator, abandonSweepAsOperator, abandonUnsignedAsOperator, bitcoinPayTxRecorder,
  type BitcoinOperatorDeps, type BitcoinWithdrawalRow,
} from './operator';
import { bitcoinWithdrawalSplit, findBitcoinPayment, payBitcoinWithdrawal, type BitcoinPaymentDeps } from './payments';
import { treasuryAddress, type SweepRecord, type SweepStore } from './sweep';
import type { WithdrawalRow } from '../withdrawals';

/**
 * The Bitcoin rail's operator actions (operator.ts) behind the routes
 * /v1/rails/bitcoin/...: each under the rail's pass lock, each answering
 * exactly what happened or why nothing did; and the payment watch writing the
 * version that confirmed back to its withdrawal row.
 */

const NET = 'bitcoin-testnet' as const;
const N = 2;
const cfg: BitcoinRailConfig = {
  network: NET, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null, maxPlatformFee: 2_000n,
};
const TREASURY = treasuryAddress(cfg);
const TREASURY_SCRIPT = scriptOfAddress(NET, TREASURY);
const SWEEP = '00000000-0000-4000-8000-000000000001';
const DEST = p2wpkh(pubECDSA(new Uint8Array(32).fill(11)), TEST_NETWORK).address!;

class Rows {
  readonly rows = new Map<string, BitcoinWithdrawalRow & { redemptionRef: string; error?: string | null }>();
  readonly patches: Array<{ id: string; patch: unknown }> = [];
  async byRedemptionRef(ref: string) { return [...this.rows.values()].find((r) => r.redemptionRef === ref) ?? null; }
  async update(id: string, patch: { status?: string; payTx?: string; error?: string | null }) {
    this.patches.push({ id, patch });
    Object.assign(this.rows.get(id)!, patch);
  }
}

class OneSweep implements Partial<SweepStore> {
  constructor(public record: SweepRecord | null) {}
  abandoned: string[] = [];
  async open() { return this.record && ['PLANNED', 'BROADCAST'].includes(this.record.state) ? this.record : null; }
  async abandon(id: string) { this.abandoned.push(id); if (this.record) this.record.state = 'ABANDONED'; return true; }
}

async function setup(opts: { busy?: boolean } = {}) {
  const chain = new FakeChain(NET);
  chain.conflicts = true;
  chain.feeRates = { '3': 4 };
  chain.scriptOf.set(TREASURY, TREASURY_SCRIPT);
  chain.onBroadcast = (hex) => chain.send(fakeTxOfHex(hex)).txid;
  for (const [i, v] of [600_000, 600_000].entries()) chain.send({ txid: txidOf(`fund-${i}`), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: v }] });
  chain.mine(N);
  const view = chain.view() as VerifiedChain;
  const store = new MemPayments();
  const rows = new Rows();
  const sweeps = new OneSweep(null);
  const alerts: string[] = [];
  const locks: string[] = [];
  const payDeps = (): BitcoinPaymentDeps => ({ network: NET, confirmations: N, treasuryKey: cfg.treasuryKey, chain: view, store });
  const d: BitcoinOperatorDeps = {
    network: NET,
    lock: async <T>(fn: () => Promise<T>) => {
      locks.push('asked');
      if (opts.busy) return { ran: false as const };
      return { ran: true as const, value: await fn() };
    },
    chain: async () => view,
    payments: () => payDeps(),
    sweeps: sweeps as unknown as SweepStore,
    rows,
    log: () => undefined,
    alert: (m) => { alerts.push(m); },
  };
  /** A withdrawal row and its payment, broadcast. */
  const paid = async (status: string) => {
    const s = bitcoinWithdrawalSplit(5_000n, 30n);
    const w: WithdrawalRow = {
      id: 'w-1', status: 'BURNED', holder: '0x' + '11'.repeat(20), destination: DEST, gross: 5_000n, fee: s.fee, net: s.net,
      redemptionRef: '0x' + '0a'.repeat(32), permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn',
    };
    const txid = await payBitcoinWithdrawal(payDeps(), w);
    rows.rows.set(w.id, { id: w.id, network: NET, status, payTx: txid, redemptionRef: w.redemptionRef });
    return { w, txid, record: () => [...store.rows.values()][0] };
  };
  return { chain, view, store, rows, sweeps, alerts, locks, d, paid };
}

describe('the operator actions run under the Bitcoin pass lock', () => {
  it('a pass holding the lock: 409 BITCOIN_PASS_RUNNING, and nothing is read or changed', async () => {
    const t = await setup({ busy: true });
    for (const r of [
      await abandonSweepAsOperator(t.d, SWEEP),
      await abandonUnsignedAsOperator(t.d, '0x' + '01'.repeat(32)),
      await abandonConflictedAsOperator(t.d, '0x' + '01'.repeat(32)),
    ]) {
      expect(r).toEqual({ status: 409, body: expect.objectContaining({ code: 'BITCOIN_PASS_RUNNING' }) });
    }
    expect(t.locks).toHaveLength(3);
    expect(t.rows.patches).toEqual([]);
  });
});

describe('the route parameters are checked before anything is read', () => {
  it('answers 400 for a sweep id that is not a uuid and a redemption reference that is not 0x and 64 hex digits', async () => {
    const t = await setup();
    for (const bad of ['s-1', "1'; drop table x", '', '0x' + 'ab'.repeat(32)]) {
      expect(await abandonSweepAsOperator(t.d, bad)).toEqual({ status: 400, body: { error: expect.stringMatching(/sweep id/) } });
    }
    for (const bad of ['0x01', 'ab'.repeat(32), '0x' + 'zz'.repeat(32), '0x' + 'ab'.repeat(33)]) {
      expect(await abandonUnsignedAsOperator(t.d, bad)).toEqual({ status: 400, body: { error: expect.stringMatching(/redemption reference/) } });
      expect(await abandonConflictedAsOperator(t.d, bad)).toEqual({ status: 400, body: { error: expect.stringMatching(/redemption reference/) } });
    }
    expect(t.locks).toEqual([]);
  });
});

describe('abandon-unsigned', () => {
  it('gives up a STUCK withdrawal\'s PLANNED payment: claims released, findPayment then says unpaid', async () => {
    const t = await setup();
    const { w, record } = await t.paid('STUCK');
    const r0 = record();
    t.store.rows.set(r0.id, { ...r0, state: 'PLANNED', txid: null, rawTx: null });
    const r = await abandonUnsignedAsOperator(t.d, w.redemptionRef);
    expect(r).toEqual({ status: 200, body: { ok: true, abandoned: true, reason: expect.stringMatching(/nothing signed/), withdrawalId: 'w-1' } });
    expect(record().state).toBe('ABANDONED');
    expect(t.store.claims.size).toBe(0);
    expect(await findBitcoinPayment(t.d.payments(await t.d.chain()), w.redemptionRef)).toEqual({ status: 'NOT_FOUND' });
  });

  it('refuses a signed payment with the reason, a row that is not STUCK, and a reference no row on this rail carries', async () => {
    const t = await setup();
    const { w, record } = await t.paid('STUCK');
    expect(await abandonUnsignedAsOperator(t.d, w.redemptionRef)).toEqual({
      status: 409, body: { error: expect.stringMatching(/BROADCAST.*never abandoned here/), code: 'NOT_ABANDONED', abandoned: false, withdrawalId: 'w-1' },
    });
    // HELD and BURNED: the runner still works on them, from the plan they have.
    for (const status of ['BURNED', 'HELD']) {
      t.rows.rows.get('w-1')!.status = status;
      expect(await abandonUnsignedAsOperator(t.d, w.redemptionRef)).toMatchObject({ status: 409, body: { code: 'WRONG_WITHDRAWAL_STATUS' } });
    }
    expect(await abandonUnsignedAsOperator(t.d, '0x' + 'ff'.repeat(32))).toMatchObject({ status: 404 });
    t.rows.rows.get('w-1')!.network = 'bitcoin-regtest';
    expect(await abandonUnsignedAsOperator(t.d, w.redemptionRef)).toMatchObject({ status: 404 });
    expect(record().state).toBe('BROADCAST');
  });
});

describe('abandon-conflicted', () => {
  async function conflicted(status = 'PAID', depth = N) {
    const t = await setup();
    const p = await t.paid(status);
    const input = p.record().inputs[0];
    const other = { txid: txidOf('double-spend'), ins: [{ txid: input.txid, vout: input.vout }], outs: [{ script: '51', value: 1 }] };
    t.chain.send(other);
    if (depth) t.chain.mine(depth);
    return { ...t, ...p, other };
  }

  it('gives up a signed payment the chain proves can never confirm, and moves its PAID withdrawal to STUCK', async () => {
    const t = await conflicted();
    const r = await abandonConflictedAsOperator(t.d, t.w.redemptionRef);
    expect(r).toMatchObject({ status: 200, body: { ok: true, abandoned: true, withdrawalId: 'w-1', conflict: { txid: t.other.txid } } });
    expect(t.record().state).toBe('ABANDONED_CONFLICTED');
    expect(t.rows.rows.get('w-1')).toMatchObject({ status: 'STUCK', error: expect.stringMatching(/can never confirm/) });
  });

  it.each(['HELD', 'BURNED', 'STUCK'])('gives up the dead payment of a %s withdrawal too, and leaves it STUCK, where it can be retried and is paid afresh', async (status) => {
    const t = await conflicted(status);
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 200, body: { ok: true, abandoned: true, withdrawalId: 'w-1' } });
    expect(t.rows.rows.get('w-1')!.status).toBe('STUCK');
    const again = await payBitcoinWithdrawal(t.d.payments(await t.d.chain()), t.w);
    expect([again === t.txid, t.record().state]).toEqual([false, 'BROADCAST']);
  });

  it('called again on a HELD row whose payment was already abandoned, moves it to STUCK', async () => {
    const t = await conflicted('PAID');
    await abandonConflictedAsOperator(t.d, t.w.redemptionRef);
    t.rows.rows.get('w-1')!.status = 'HELD';
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 200, body: { already: true } });
    expect(t.rows.rows.get('w-1')!.status).toBe('STUCK');
  });

  it('recovers when the row update failed after the payment was abandoned: called again, the row ends STUCK', async () => {
    const t = await conflicted();
    const update = t.rows.update.bind(t.rows);
    let fail = true;
    t.rows.update = async (id, patch) => { if (fail) { fail = false; throw new Error('the database went away'); } return update(id, patch); };
    await expect(abandonConflictedAsOperator(t.d, t.w.redemptionRef)).rejects.toThrow(/went away/);
    expect(t.record().state).toBe('ABANDONED_CONFLICTED');
    expect(t.rows.rows.get('w-1')!.status).toBe('PAID');
    const again = await abandonConflictedAsOperator(t.d, t.w.redemptionRef);
    expect(again).toMatchObject({ status: 200, body: { ok: true, abandoned: true, already: true, withdrawalId: 'w-1' } });
    expect(t.rows.rows.get('w-1')).toMatchObject({ status: 'STUCK', error: expect.stringMatching(/never confirm/) });
    // And once it is STUCK, a third call changes nothing more.
    const patches = t.rows.patches.length;
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 200, body: { already: true } });
    expect(t.rows.patches).toHaveLength(patches);
  });

  it('a payment confirmed meanwhile wins the race: the abandon is refused and the row stays PAID', async () => {
    const t = await conflicted();
    t.store.abandonConflicted = async () => false;
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 409, body: { code: 'NOT_ABANDONED', error: expect.stringMatching(/changed meanwhile/) } });
    expect(t.rows.rows.get('w-1')!.status).toBe('PAID');
    expect(t.rows.patches).toEqual([]);
  });

  it('refuses while the conflicting spend is not N deep, and changes neither the payment nor the row', async () => {
    const t = await conflicted('PAID', N - 1);
    const r = await abandonConflictedAsOperator(t.d, t.w.redemptionRef);
    expect(r).toMatchObject({ status: 409, body: { code: 'NOT_ABANDONED', error: expect.stringMatching(/no input is proven spent/) } });
    expect(t.record().state).toBe('BROADCAST');
    expect(t.rows.patches).toEqual([]);
  });

  it.each(['RETURNED', 'REQUESTED', 'FAILED'])('refuses a withdrawal that is %s', async (status) => {
    const t = await conflicted(status);
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 409, body: { code: 'WRONG_WITHDRAWAL_STATUS' } });
    expect(t.record().state).toBe('BROADCAST');
  });

  it('refuses when the payment record names another withdrawal than the row the reference finds', async () => {
    const t = await conflicted();
    const r0 = t.record();
    t.store.rows.set(r0.id, { ...r0, withdrawalId: 'w-other' });
    expect(await abandonConflictedAsOperator(t.d, t.w.redemptionRef)).toMatchObject({ status: 409, body: { code: 'NOT_ABANDONED', error: expect.stringMatching(/names withdrawal w-other/) } });
    expect(t.record().state).toBe('BROADCAST');
  });
});

describe('abandon a sweep', () => {
  const sweep = (state: SweepRecord['state'] = 'BROADCAST'): SweepRecord => ({
    id: SWEEP, network: NET, txid: txidOf('sweep'), rawTx: '00', inputs: [], amountSats: 1_000n, feeSats: 100n, state,
  });

  it('gives up the open sweep the chain shows nowhere', async () => {
    const t = await setup();
    t.sweeps.record = sweep();
    expect(await abandonSweepAsOperator(t.d, SWEEP)).toEqual({ status: 200, body: { ok: true, abandoned: true, reason: expect.any(String), sweepId: SWEEP } });
    expect(t.sweeps.abandoned).toEqual([SWEEP]);
  });

  it('refuses one the chain knows, and one that is not the open sweep', async () => {
    const t = await setup();
    t.sweeps.record = sweep();
    t.chain.send({ txid: txidOf('sweep'), outs: [{ script: TREASURY_SCRIPT, value: 900 }] });
    expect(await abandonSweepAsOperator(t.d, SWEEP)).toMatchObject({ status: 409, body: { code: 'NOT_ABANDONED', error: expect.stringMatching(/known on chain/) } });
    expect(await abandonSweepAsOperator(t.d, '00000000-0000-4000-8000-000000000002')).toMatchObject({ status: 409, body: { error: 'that is not the open sweep' } });
    expect(t.sweeps.abandoned).toEqual([]);
  });
});

describe('recordPayTx: the version that confirmed, on its withdrawal row', () => {
  const rows = (status: string, payTx: string | null = null) => {
    const r = new Rows();
    r.rows.set('w-1', { id: 'w-1', network: NET, status, payTx, redemptionRef: '0xref' });
    return r;
  };

  it('moves a row that went STUCK (HELD, a public payout) while its payment was signed, or was put back to BURNED, to PAID', async () => {
    for (const status of ['STUCK', 'HELD', 'BURNED']) {
      const r = rows(status);
      await bitcoinPayTxRecorder(r, () => undefined)('0xref', 'tx-confirmed');
      expect(r.rows.get('w-1')).toMatchObject({ status: 'PAID', payTx: 'tx-confirmed', error: null });
    }
  });

  it('writes a replacement that confirmed as the PAID row\'s pay_tx, and leaves the row alone when it already says so', async () => {
    const r = rows('PAID', 'tx-original');
    await bitcoinPayTxRecorder(r, () => undefined)('0xref', 'tx-replacement');
    expect(r.rows.get('w-1')).toMatchObject({ status: 'PAID', payTx: 'tx-replacement' });
    await bitcoinPayTxRecorder(r, () => undefined)('0xref', 'tx-replacement');
    expect(r.patches).toHaveLength(1);
  });

  it('raises, and changes nothing, for a RETURNED row (paid twice) or a reference no row carries', async () => {
    const r = rows('RETURNED');
    const alerts: string[] = [];
    const rec = bitcoinPayTxRecorder(r, () => undefined, (m) => { alerts.push(m); });
    await rec('0xref', 'tx');
    await rec('0xnone', 'tx');
    expect(r.patches).toEqual([]);
    expect(alerts).toEqual([expect.stringMatching(/RETURNED.*paid twice/), expect.stringMatching(/no withdrawal carries/)]);
  });
});
