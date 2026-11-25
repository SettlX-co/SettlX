import { liveSaleSplitRepo } from './live';
import type { DealRepository } from '../deal.repository';

// The release-unrecorded alarm's count lives in memory (b2b/sale-split.ts): after a restart the pass raises it again.
// The platform log keeps one event per sale and amounts: one already there is not written twice.
describe('the release-unrecorded alarm, as the live passes write it', () => {
  function repo(already: boolean) {
    const written: unknown[] = [];
    const asked: unknown[] = [];
    const r = {
      platformAuditHas: async (type: string, match: Record<string, string>) => { asked.push([type, match]); return already; },
      recordAudit: async (dealId: string | null, actor: string, type: string, payload: unknown) => { written.push([dealId, actor, type, payload]); },
    } as unknown as DealRepository;
    return { r, written, asked };
  }
  const MATCH = { saleDealId: 'sale-1', chainReleased: '1000', dbReleased: '600' };

  it('writes it on the platform log, in base units, when it is not there yet', async () => {
    const w = repo(false);
    await liveSaleSplitRepo(w.r).releaseUnrecordedAlarm('sale-1', 1000n, 600n);
    expect(w.asked).toEqual([['B2B_RELEASE_UNRECORDED', MATCH]]);
    expect(w.written).toEqual([[null, 'system', 'B2B_RELEASE_UNRECORDED', MATCH]]);
  });

  it('does not write it again after a restart when the same sale and amounts are already logged', async () => {
    const w = repo(true);
    await liveSaleSplitRepo(w.r).releaseUnrecordedAlarm('sale-1', 1000n, 600n);
    expect(w.written).toEqual([]);
  });
});
