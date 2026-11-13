import { availableOn, checkLegs, proposeSplit, readEachRail, unreadableRail, type RailLimits } from './availability';

const M = 1_000_000n * 1_000_000n; // one million, in 6-decimal units
const fmt = (v: bigint) => (Number(v) / 1e6).toString();

function rails(stellar: bigint, sepolia: bigint): RailLimits[] {
  return [
    { network: 'stellar-testnet', backing: stellar, capacity: 10n * M, queued: 0n, maxPerWithdrawal: null },
    { network: 'ethereum-sepolia', backing: sepolia, capacity: 10n * M, queued: 0n, maxPerWithdrawal: 5n * M },
  ];
}

describe('what each rail can pay, and the split', () => {
  it('2M deal fed 1M by Stellar and 1M by Sepolia: the seller is offered exactly those two rails', () => {
    const balance = 1_996_000n * 1_000_000n; // the price less the platform fee, say
    const legs = proposeSplit(rails(M, M), balance)!;
    expect(legs.map((l) => l.network).sort()).toEqual(['ethereum-sepolia', 'stellar-testnet']);
    expect(legs.reduce((s, l) => s + l.amount, 0n)).toBe(balance);
    expect(legs.every((l) => l.amount <= M)).toBe(true);
  });

  it('the rail with the most available is proposed first, and only what it cannot take goes to the next', () => {
    expect(proposeSplit(rails(3n * M, M), 2n * M)).toEqual([{ network: 'stellar-testnet', amount: 2n * M }]);
    expect(proposeSplit(rails(M, 3n * M), 2n * M)).toEqual([{ network: 'ethereum-sepolia', amount: 2n * M }]);
    expect(proposeSplit(rails(3n * M, M), 4n * M)).toEqual([
      { network: 'stellar-testnet', amount: 3n * M },
      { network: 'ethereum-sepolia', amount: M },
    ]);
    expect(proposeSplit(rails(M, M), 3n * M)).toBeNull();
  });

  it('a rail nothing fed is never offered, and asking for it is refused', () => {
    const r = rails(2n * M, 0n);
    expect(proposeSplit(r, M)).toEqual([{ network: 'stellar-testnet', amount: M }]);
    expect(checkLegs(r, [{ network: 'ethereum-sepolia', amount: 1n }], M, 6, fmt)).toMatch(/no deposits back it/);
  });

  it('a rail is good only for what it can hand over, less what is already queued, and its per-payment cap', () => {
    expect(availableOn({ network: 'stellar-testnet', backing: 5n * M, capacity: 2n * M, queued: M / 2n, maxPerWithdrawal: null })).toBe(M + M / 2n);
    expect(availableOn({ network: 'ethereum-sepolia', backing: 5n * M, capacity: 5n * M, queued: 0n, maxPerWithdrawal: M })).toBe(M);
    expect(availableOn({ network: 'ethereum-sepolia', backing: M, capacity: M, queued: 2n * M, maxPerWithdrawal: null })).toBe(0n);
  });

  it('spreads over several destinations on one rail, checked together against what that rail holds', () => {
    const r = rails(M, M);
    const half = M / 2n;
    expect(checkLegs(r, [
      { network: 'stellar-testnet', amount: half }, { network: 'stellar-testnet', amount: half },
      { network: 'ethereum-sepolia', amount: half },
    ], 2n * M, 6, fmt)).toBeNull();
    expect(checkLegs(r, [
      { network: 'stellar-testnet', amount: half }, { network: 'stellar-testnet', amount: half + 1n },
    ], 2n * M, 6, fmt)).toMatch(/at most 1000000/);
  });

  it('the per-payment cap limits each leg, not the rail: several legs may each reach it', () => {
    const r: RailLimits[] = [{ network: 'ethereum-sepolia', backing: 5n * M, capacity: 5n * M, queued: 0n, maxPerWithdrawal: M }];
    expect(checkLegs(r, [{ network: 'ethereum-sepolia', amount: M }, { network: 'ethereum-sepolia', amount: M }], 3n * M, 6, fmt)).toBeNull();
    expect(checkLegs(r, [{ network: 'ethereum-sepolia', amount: M + 1n }], 3n * M, 6, fmt)).toMatch(/one payment/);
  });

  it('refuses more than a rail can take, or more than the balance, and nothing is proposed beyond both rails', () => {
    const r = rails(M, M);
    expect(checkLegs(r, [{ network: 'stellar-testnet', amount: M + 1n }], 3n * M, 6, fmt)).toMatch(/at most 1000000/);
    expect(checkLegs(r, [{ network: 'stellar-testnet', amount: M }, { network: 'ethereum-sepolia', amount: M }], M, 6, fmt)).toMatch(/holds/);
    expect(checkLegs(r, [{ network: 'stellar-testnet', amount: M }, { network: 'ethereum-sepolia', amount: M }], 2n * M, 6, fmt)).toBeNull();
    expect(proposeSplit(r, 2n * M + 1n)).toBeNull();
  });
});

describe('one rail that cannot be read', () => {
  it('pays nothing out and is logged, and the other rails keep their figures', async () => {
    const warned: Array<[string, unknown]> = [];
    const limits = await readEachRail(['ethereum-sepolia', 'base-sepolia', 'stellar-testnet'], async (network) => {
      if (network === 'base-sepolia') throw new Error('rpc down');
      return { network, backing: 3n * M, capacity: 3n * M, queued: 0n, maxPerWithdrawal: null, now: 3n * M };
    }, unreadableRail, (msg, detail) => { warned.push([msg, detail]); });
    expect(limits.map((l) => l.network)).toEqual(['ethereum-sepolia', 'base-sepolia', 'stellar-testnet']);
    expect(limits[1]).toEqual({ network: 'base-sepolia', backing: 0n, capacity: 0n, queued: 0n, maxPerWithdrawal: 0n, now: 0n });
    expect(warned).toEqual([['base-sepolia: could not read the rail; it pays nothing out until it can be read', 'Error: rpc down']]);
    expect(availableOn(limits[1])).toBe(0n);
    expect(proposeSplit(limits, 5n * M)!.map((l) => l.network).sort()).toEqual(['ethereum-sepolia', 'stellar-testnet']);
  });
});
