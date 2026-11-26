import {
  RELEASE_READ_CONCURRENCY, RELEASE_UNRECORDED_PASSES, resetUnrecordedWatch, unrecordedReleases, watchUnrecordedReleases,
  type UnrecordedDeps,
} from './unrecorded';

function deps(used: Set<string>, over: Partial<UnrecordedDeps> = {}) {
  const alarms: Array<[string, number]> = [];
  const logs: string[] = [];
  const d: UnrecordedDeps = {
    salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [1, 2] }],
    releaseNonceUsed: async (_e, seq) => used.has(String(seq)),
    alarm: async (s, seq) => { alarms.push([s, seq]); },
    log: (m) => { logs.push(m); },
    ...over,
  };
  return { d, alarms, logs };
}

beforeEach(() => resetUnrecordedWatch());

describe('a sale release on chain that the database never recorded', () => {
  it('is the milestones not recorded as released whose release nonce the escrow spent', async () => {
    expect(await unrecordedReleases(deps(new Set(['2'])).d, '0xe', [1, 2])).toEqual([2]);
  });

  it(`is alarmed once, after ${RELEASE_UNRECORDED_PASSES} passes, with an error in the log`, async () => {
    const w = deps(new Set(['1']));
    for (let i = 0; i < RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([]);
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([['sale', 1]]);
    expect(w.logs.filter((l) => l.startsWith('ERROR'))).toHaveLength(1);
  });

  it('retries an alarm whose write failed, on the next pass', async () => {
    let fail = true;
    const used = new Set(['2']);
    const w = deps(used, { alarm: async () => { if (fail) throw new Error('db down'); } });
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    fail = false;
    const ok = deps(used);
    w.d.alarm = ok.d.alarm;
    await watchUnrecordedReleases(w.d);
    expect(ok.alarms).toEqual([['sale', 2]]);
  });

  it('starts counting again once the release is recorded', async () => {
    const w = deps(new Set(['1']));
    for (let i = 0; i < RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    const recorded = { ...w.d, salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [2] }] };
    await watchUnrecordedReleases(recorded);
    await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([]);
  });

  it('reads nothing on a chain read that fails, and says so once, as an error, after as many failed passes', async () => {
    let down = true;
    const w = deps(new Set(['1']), {
      releaseNonceUsed: async (_e, seq) => { if (down) throw new Error('rpc'); return seq === 1; },
    });
    for (let i = 0; i < RELEASE_UNRECORDED_PASSES; i++) {
      await expect(watchUnrecordedReleases(w.d)).resolves.toEqual({ unrecorded: 0 });
    }
    // A node down for a few passes is not a line every 15 s.
    expect(w.logs).toEqual([]);
    for (let i = 0; i < 5; i++) await watchUnrecordedReleases(w.d);
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatch(/^ERROR: .*could not be read/);
    // Back, then down again: told again only after as many failed passes.
    down = false;
    await watchUnrecordedReleases(w.d);
    down = true;
    w.logs.length = 0;
    for (let i = 0; i < RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.logs.filter((l) => l.includes('could not be read'))).toEqual([]);
    await watchUnrecordedReleases(w.d);
    expect(w.logs.filter((l) => l.includes('could not be read'))).toHaveLength(1);
    expect(w.alarms).toEqual([]);
  });

  it('goes on with the other sales when one cannot be read', async () => {
    const w = deps(new Set(), {
      salesToWatch: async () => [
        { saleDealId: 'broken', escrowDealId: '0xb', seqs: [1] },
        { saleDealId: 'fine', escrowDealId: '0xf', seqs: [1, 2] },
      ],
      releaseNonceUsed: async (e, seq) => { if (e === '0xb') throw new Error('rpc'); return seq === 2; },
    });
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([['fine', 2]]);
  });

  it(`reads one sale's nonces ${RELEASE_READ_CONCURRENCY} at a time, and stops that sale at the first failed batch`, async () => {
    let running = 0;
    let most = 0;
    const read: number[] = [];
    const seqs = Array.from({ length: RELEASE_READ_CONCURRENCY * 2 + 1 }, (_, i) => i + 1);
    const d = {
      releaseNonceUsed: async (_e: string, seq: number) => {
        read.push(seq);
        running++; most = Math.max(most, running);
        await new Promise((r) => setImmediate(r));
        running--;
        if (seq === 2) throw new Error('rpc');
        return false;
      },
    };
    await expect(unrecordedReleases(d, '0xe', seqs)).rejects.toThrow('rpc');
    expect(most).toBe(RELEASE_READ_CONCURRENCY);
    expect(read).toHaveLength(RELEASE_READ_CONCURRENCY);
    const all = { releaseNonceUsed: async (_e: string, seq: number) => seq % 5 === 0 };
    await expect(unrecordedReleases(all, '0xe', seqs)).resolves.toEqual([5, 10, 15]);
  });

  it('skips a milestone number outside 1-99, says so once, and still reads the others', async () => {
    const w = deps(new Set(['1', '100']), {
      salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [0, 1, 100] }],
    });
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([['sale', 1]]);
    expect(w.logs.filter((l) => l.includes('outside'))).toHaveLength(2);
    expect(await unrecordedReleases(w.d, '0xe', [0, 1, 100])).toEqual([1]);
  });
});

// A refunded, completed or cancelled sale's escrow can release nothing more: once one pass after that has read all
// its nonces and found nothing unrecorded, it is not read again while the process runs (final review M2). A restart
// reads it once more.
describe('a sale whose escrow can release nothing more', () => {
  function counting(found: Set<string>, terminal: boolean) {
    const reads: number[] = [];
    const w = deps(found, {
      salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [1, 2], terminal }],
      releaseNonceUsed: async (_e, seq) => { reads.push(seq); return found.has(String(seq)); },
    });
    return { ...w, reads };
  }

  it('is read once after it ended, then no more', async () => {
    const w = counting(new Set(), true);
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    expect(w.reads).toEqual([1, 2]);
  });

  it('is read again after a restart', async () => {
    const w = counting(new Set(), true);
    await watchUnrecordedReleases(w.d);
    resetUnrecordedWatch();
    await watchUnrecordedReleases(w.d);
    expect(w.reads).toEqual([1, 2, 1, 2]);
  });

  it('stays watched while it has a release not recorded, so its alarm still comes', async () => {
    const w = counting(new Set(['2']), true);
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([['sale', 2]]);
    expect(w.reads.length).toBe(2 * (RELEASE_UNRECORDED_PASSES + 1));
  });

  it('stays watched while its nonces cannot be read', async () => {
    let down = true;
    const reads: number[] = [];
    const w = deps(new Set(), {
      salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [1], terminal: true }],
      releaseNonceUsed: async (_e, seq) => { reads.push(seq); if (down) throw new Error('rpc'); return false; },
    });
    await watchUnrecordedReleases(w.d);
    down = false;
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    expect(reads).toEqual([1, 1]);
  });

  it('a sale still live is read on every pass', async () => {
    const w = counting(new Set(), false);
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    expect(w.reads).toEqual([1, 2, 1, 2]);
  });
});
