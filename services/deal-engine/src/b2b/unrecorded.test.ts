import { RELEASE_UNRECORDED_PASSES, unrecordedReleases, watchUnrecordedReleases, type UnrecordedDeps } from './unrecorded';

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

  it('reads nothing on a chain read that fails, and says so', async () => {
    const w = deps(new Set(), { releaseNonceUsed: async () => { throw new Error('rpc'); } });
    await expect(watchUnrecordedReleases(w.d)).resolves.toEqual({ unrecorded: 0 });
    expect(w.logs.some((l) => l.includes('could not be read'))).toBe(true);
  });
});
