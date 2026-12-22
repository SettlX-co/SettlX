import { btcOnSecurex, type BtcOnSecurexReads } from './on-securex';

const reads = (over: Partial<BtcOnSecurexReads> = {}): BtcOnSecurexReads => ({
  token: '0xb7', supply: async () => 12n, origins: async () => ['0xregtest', '0xolder'], known: () => ['0xregtest'],
  backing: async (_t, o) => (o === '0xregtest' ? 10n : 2n), inHot: async () => 1n, inEscrow: async () => 5n, publicInFlight: async () => 1n, ...over,
});

describe('btcOnSecurex: the mBTC on the operators\' map', () => {
  it('gives its supply, what backs it, earlier origins apart, and where it is', async () => {
    expect(await btcOnSecurex(reads(), () => undefined)).toMatchObject({ token: '0xb7', minted: 12n, backed: 12n, earlierOrigins: 2n, inHot: 1n, inEscrow: 5n, publicInFlight: 1n });
  });
  it.each(['supply', 'origins', 'backing', 'inHot', 'inEscrow', 'publicInFlight'] as const)('a mirror whose %s cannot be read is unread and raised, never a throw that takes the USD map down (B3)', async (what) => {
    const alerts: string[] = [];
    const r = await btcOnSecurex(reads({ [what]: async () => { throw new Error('could not decode result data'); } }), (m) => { alerts.push(m); });
    expect(r).toBe('unread');
    expect(alerts).toEqual([expect.stringMatching(/could not be read/)]);
  });
});
