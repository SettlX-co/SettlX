import type { BitcoinRailConfig } from './config';
import type { BitcoinChain, BitcoinCreditStore } from './deposits';
import { FakeChain } from './fake-chain.fixture';
import { Alarms } from './alarms';
import type { SweepStore } from './sweep';
import { BITCOIN_PASS_LOCK_NAMESPACE, bitcoinAlarms, bitcoinTick } from './tick';

const cfg: BitcoinRailConfig = {
  network: 'bitcoin-testnet', esploraUrls: ['https://a.test', 'https://b.test'], depositSeed: new Uint8Array(32).fill(3),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: 2, maxTreasury: null, maxPlatformFee: 2_000n,
};

/** A store that has nothing, and records what it was asked. */
function stores() {
  const asked: string[] = [];
  const credits: BitcoinCreditStore = {
    watched: async () => { asked.push('watched'); return []; },
    rows: async () => { asked.push('rows'); return []; },
    insert: async () => { throw new Error('nothing to insert'); },
    update: async () => { throw new Error('nothing to update'); },
    remove: async () => { throw new Error('nothing to remove'); },
    custodySats: async () => 0n,
    markRead: async () => undefined,
    cursor: async () => { asked.push('cursor'); return null; },
    saveCursor: async () => { asked.push('saveCursor'); },
  };
  const sweeps: SweepStore = {
    open: async () => { asked.push('open sweep'); return null; },
    candidates: async () => [],
    stale: async () => [],
    staleDust: async () => ({ count: 0, sats: 0n }),
    plan: async () => false,
    advance: async () => false,
    recheck: async () => [],
    place: async () => undefined,
    abandon: async () => false,
    swept: async () => undefined,
  };
  return { asked, credits, sweeps };
}

/** The pass lock: `locked` is what pg_try_advisory_lock answers. */
function lock(locked: boolean) {
  const keys: unknown[] = [];
  return {
    keys,
    sql: {
      reserve: async () => Object.assign(async (_s: TemplateStringsArray, ...v: unknown[]) => { keys.push(v[0]); return [{ locked }]; }, { release: () => undefined }),
    },
  };
}

describe('bitcoinTick', () => {
  it('reads nothing and credits nothing when no Esplora URL is on the configured chain', async () => {
    const wrong = new FakeChain('bitcoin-regtest');
    const s = stores();
    const alerts: string[] = [];
    const r = await bitcoinTick({ recordDepositCredit: async () => { throw new Error('no credit'); } }, { issueDeposit: async () => { throw new Error('no mint'); } },
      cfg, () => undefined, (m) => { alerts.push(m); }, { chainOf: () => wrong.view(), credits: s.credits, sweeps: s.sweeps, alarms: new Alarms(), sql: lock(true).sql });
    expect(r).toEqual({ refused: true, busy: false, deposits: null, sweep: null });
    expect(s.asked).toEqual([]);
    expect(alerts).toEqual([
      expect.stringMatching(/a\.test is not used this pass: .*another chain/),
      expect.stringMatching(/b\.test is not used this pass: .*another chain/),
      expect.stringMatching(/no Esplora URL answered/),
    ]);
  });

  it('uses only the URLs on the configured chain, and runs the credit and sweep passes under its own advisory lock', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const wrong = new FakeChain('bitcoin');
    const used: string[][] = [];
    const s = stores();
    const l = lock(true);
    const alerts: string[] = [];
    const r = await bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, (m) => { alerts.push(m); }, {
        chainOf: (urls: readonly string[]): BitcoinChain => { used.push([...urls]); return (urls[0] === 'https://b.test' ? wrong : good).view(); },
        credits: s.credits, sweeps: s.sweeps, alarms: new Alarms(), sql: l.sql,
      });
    expect(r.refused).toBe(false);
    expect(r.deposits).toMatchObject({ credited: 0, pending: 0, reorged: 0 });
    expect(used[used.length - 1]).toEqual(['https://a.test']);
    expect(alerts).toEqual([expect.stringMatching(/b\.test is not used/)]);
    expect(l.keys[0]).toBe(`${BITCOIN_PASS_LOCK_NAMESPACE}bitcoin-testnet`);
    expect(s.asked).toEqual(expect.arrayContaining(['cursor', 'rows', 'watched', 'saveCursor', 'open sweep']));
  });

  it('skips the pass while another process holds its lock', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    const r = await bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, () => undefined, { chainOf: () => good.view(), credits: s.credits, sweeps: s.sweeps, alarms: new Alarms(), sql: lock(false).sql });
    expect(r).toEqual({ refused: false, busy: true, deposits: null, sweep: null });
    expect(s.asked).toEqual([]);
  });

  it('runs the withdrawals in the same pass, under the same lock, on the verified chain, with the long-lived alarms of the network', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    const l = lock(true);
    const calls: Array<{ keys: number; chain: unknown; alarms: Alarms }> = [];
    const payouts = async (chain: unknown, alarms: Alarms) => { calls.push({ keys: l.keys.length, chain, alarms }); return { paid: 1 }; };
    const run = () => bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, () => undefined, { chainOf: () => good.view(), credits: s.credits, sweeps: s.sweeps, sql: l.sql, payouts });
    const r = await run();
    await run();
    expect(r.payouts).toEqual({ paid: 1 });
    // Inside the lock: the lock was taken (one key read) and not yet released (the unlock is the second).
    expect(calls.map((c) => c.keys)).toEqual([1, 3]);
    expect(l.keys).toEqual(Array(4).fill(`${BITCOIN_PASS_LOCK_NAMESPACE}bitcoin-testnet`));
    expect(typeof (calls[0].chain as { tip?: unknown }).tip).toBe('function');
    // The same Alarms from pass to pass: rate limits survive passes.
    expect(calls[0].alarms).toBe(calls[1].alarms);
    expect(calls[0].alarms).toBe(bitcoinAlarms('bitcoin-testnet'));
  });

  it('runs no withdrawals while another process holds the lock, or while the explorer is behind the last pass', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    let ran = 0;
    const payouts = async () => { ran++; };
    await bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, () => undefined, { chainOf: () => good.view(), credits: s.credits, sweeps: s.sweeps, sql: lock(false).sql, payouts });
    const behind = { ...s.credits, cursor: async () => ({ block: 99, hash: 'ab'.repeat(32) }) };
    const r = await bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, () => undefined, { chainOf: () => good.view(), credits: behind, sweeps: s.sweeps, sql: lock(true).sql, payouts });
    expect(r.deposits?.behind).toBe(true);
    expect(ran).toBe(0);
  });

  it('raises a step that fails three passes in a row, once, and again only after it has worked (I2)', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    const alerts: string[] = [];
    const alarms = new Alarms();
    let down = true;
    const run = () => bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, (m) => { alerts.push(m); }, {
        chainOf: () => good.view(), credits: s.credits, sql: lock(true).sql, alarms,
        sweeps: { ...s.sweeps, open: async () => { if (down) throw new Error('the database is gone'); return null; } },
      });
    await run(); await run();
    expect(alerts).toEqual([]);
    await run(); await run();
    expect(alerts).toEqual(['bitcoin bitcoin-testnet: sweep failed 3 passes in a row: nothing of it moves until it works']);
    down = false; await run(); down = true;
    await run(); await run();
    expect(alerts).toHaveLength(1);
  });

  it('a deposit pass that throws is a failed step too: nothing is swept or paid on it, and the tick answers', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    const alerts: string[] = [];
    const alarms = new Alarms();
    let paid = 0;
    const run = () => bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      () => undefined, (m) => { alerts.push(m); }, {
        chainOf: () => good.view(), credits: { ...s.credits, watched: async () => { throw new Error('gone'); } }, sweeps: s.sweeps, sql: lock(true).sql, alarms,
        payouts: async () => { paid++; },
      });
    expect(await run()).toMatchObject({ deposits: null, sweep: null });
    await run(); await run();
    expect([paid, alerts]).toEqual([0, [expect.stringMatching(/deposits failed 3 passes in a row/)]]);
  });

  it('a withdrawal pass that throws is logged and retried next pass; the deposits stand', async () => {
    const good = new FakeChain('bitcoin-testnet');
    const s = stores();
    const logs: string[] = [];
    const r = await bitcoinTick({ recordDepositCredit: async () => undefined }, { issueDeposit: async () => ({ txHash: null }) }, cfg,
      (m) => { logs.push(m); }, () => undefined, {
        chainOf: () => good.view(), credits: s.credits, sweeps: s.sweeps, sql: lock(true).sql,
        payouts: async () => { throw new Error('the relay is down'); },
      });
    expect(r.deposits).toMatchObject({ credited: 0 });
    expect(logs).toContain('bitcoin bitcoin-testnet: withdrawals failed, will retry');
  });
});
