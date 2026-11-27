import type { BitcoinRailConfig } from './config';
import type { BitcoinChain, BitcoinCreditStore } from './deposits';
import { FakeChain } from './fake-chain.fixture';
import { Alarms } from './alarms';
import type { SweepStore } from './sweep';
import { BITCOIN_PASS_LOCK_NAMESPACE, bitcoinTick } from './tick';

const cfg: BitcoinRailConfig = {
  network: 'bitcoin-testnet', esploraUrls: ['https://a.test', 'https://b.test'], depositSeed: new Uint8Array(32).fill(3),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: 2, maxTreasury: null,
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
});
