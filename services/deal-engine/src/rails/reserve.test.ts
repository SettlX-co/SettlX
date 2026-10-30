import { applyReserve, publicFundedNet, publicReserveRow, reservedByChain } from './reserve';
import { checkLegs, freeOn, proposeSplit, type RailLimits } from './availability';
import { planPublicMoves } from './public-payouts';

const M = 1_000_000n * 1_000_000n; // one million, in 6-decimal units
const fmt = (v: bigint) => (Number(v) / 1e6).toString();

describe('reservedByChain', () => {
  it('sums what each chain still holds for public deals, per chain', () => {
    const r = reservedByChain([
      { chain: 'ethereum-sepolia', funded: 110n, paidOut: 0n },
      { chain: 'ethereum-sepolia', funded: 55n, paidOut: 5n },
      { chain: 'stellar-testnet', funded: 70n, paidOut: 20n },
    ]);
    expect(r.get('ethereum-sepolia')).toBe(160n);
    expect(r.get('stellar-testnet')).toBe(50n);
    expect(r.size).toBe(2);
  });

  it('is never negative, deal by deal: one deal paid beyond its funding does not eat another deal\'s reserve', () => {
    const r = reservedByChain([
      { chain: 'ethereum-sepolia', funded: 100n, paidOut: 130n },
      { chain: 'ethereum-sepolia', funded: 50n, paidOut: 0n },
    ]);
    expect(r.get('ethereum-sepolia')).toBe(50n);
  });

  it('a deal that has paid out everything it was funded with holds nothing, and a chain with no deals is absent', () => {
    const r = reservedByChain([{ chain: 'stellar-testnet', funded: 100n, paidOut: 100n }]);
    expect(r.get('stellar-testnet') ?? 0n).toBe(0n);
    expect(r.get('ethereum-sepolia')).toBeUndefined();
    expect(reservedByChain([]).size).toBe(0);
  });
});

describe('publicFundedNet', () => {
  it('is what the escrow holds for the parties: the price and the guaranty fund, less the fee paid out of that fund', () => {
    // 1000.00 at a 1% public deal fee: 1000 + 100 (10% fund) - 10 (fee) = 1090
    expect(publicFundedNet({ totalAmount: '1000.00', feeBps: 100 }, 6)).toBe(1_090_000_000n);
    // a secure-rate fee of 2%: 1000 + 100 - 20
    expect(publicFundedNet({ totalAmount: '1000.00', feeBps: 200 }, 6)).toBe(1_080_000_000n);
  });
});

function limits(over: Partial<RailLimits & { now: bigint }> = {}): RailLimits & { now: bigint } {
  return { network: 'ethereum-sepolia', backing: 10n * M, capacity: 10n * M, queued: 0n, maxPerWithdrawal: null, now: 4n * M, ...over };
}

describe('setting the reserve aside on the chain', () => {
  it('takes it off the capacity, the backing and what the hot wallet can pay at once, for that chain only', () => {
    const reserved = new Map([['ethereum-sepolia', 3n * M]]);
    const [eth, xlm] = applyReserve([limits(), limits({ network: 'stellar-testnet' })], reserved);
    expect(eth).toMatchObject({ capacity: 7n * M, backing: 7n * M, now: M });
    expect(xlm).toMatchObject({ capacity: 10n * M, backing: 10n * M, now: 4n * M });
  });

  it('never goes below zero', () => {
    const [eth] = applyReserve([limits({ capacity: M, backing: M, now: M / 2n })], new Map([['ethereum-sepolia', 5n * M]]));
    expect(eth).toMatchObject({ capacity: 0n, backing: 0n, now: 0n });
  });

  it('what is queued is not taken twice: a collected public payout is in the queue, not in the reserve', () => {
    // 3M still held for public deals, 1M collected into the hot wallet and queued (already out of the reserve rows)
    const [eth] = applyReserve([limits({ queued: M })], new Map([['ethereum-sepolia', 3n * M]]));
    expect(freeOn(eth)).toBe(6n * M); // 10 - 3 reserved - 1 queued
  });

  it('a secure withdrawal asking more than capacity less the reserve is refused as over capacity; up to it is accepted', () => {
    const [eth] = applyReserve([limits()], new Map([['ethereum-sepolia', 3n * M]]));
    const leg = (amount: bigint) => [{ network: 'ethereum-sepolia' as const, destination: '0xabc', amount }];
    expect(checkLegs([eth], leg(7n * M), 20n * M, 6, fmt)).toBeNull();
    expect(checkLegs([eth], leg(7n * M + 1n), 20n * M, 6, fmt)).toMatch(/at most 7000000 can be withdrawn to ethereum-sepolia right now/);
    // without the reserve the same request would have gone through
    expect(checkLegs([limits()], leg(7n * M + 1n), 20n * M, 6, fmt)).toBeNull();
  });

  it('a chain whose whole holding is reserved offers nothing to secure users, and the split goes to another chain', () => {
    const r = applyReserve([limits({ capacity: 3n * M, backing: 3n * M }), limits({ network: 'stellar-testnet' })], new Map([['ethereum-sepolia', 3n * M]]));
    expect(checkLegs(r, [{ network: 'ethereum-sepolia', destination: '0xabc', amount: 1n }], M, 6, fmt)).toMatch(/nothing can be withdrawn/);
    expect(proposeSplit(r, M)).toEqual([{ network: 'stellar-testnet', amount: M }]);
  });

  it('a public payout is not limited by the reserve: it is the reserve', () => {
    // The same size as the secure request refused above, planned on the deal's chain with no limits consulted.
    const asked = 7n * M + 1n;
    const moves = planPublicMoves({
      deal: {
        id: 'd1', privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia', state: 'ACTIVE',
        sellerPayoutWallet: '0x00000000000000000000000000000000000000A1', buyerRefundWallet: null,
      },
      sellerBalance: asked, buyerBalance: 0n, buyerStillFunding: false,
    });
    expect(moves).toEqual([expect.objectContaining({ network: 'ethereum-sepolia', gross: asked, purpose: 'PUBLIC_PAYOUT' })]);
  });
});

describe('publicReserveRow: one phase per deal, never both', () => {
  const base = { chain: 'ethereum-sepolia', fundedNet: 1_090n, credited: 0n, payoutRows: 0n, refundRows: 0n };

  it('before the escrow is funded, what its deposits brought is held, less refunds already collected', () => {
    expect(publicReserveRow({ ...base, escrowFunded: false, credited: 600n })).toEqual({ chain: 'ethereum-sepolia', funded: 600n, paidOut: 0n });
    expect(publicReserveRow({ ...base, escrowFunded: false, credited: 600n, refundRows: 600n })).toEqual({ chain: 'ethereum-sepolia', funded: 600n, paidOut: 600n });
    expect(reservedByChain([publicReserveRow({ ...base, escrowFunded: false, credited: 600n, refundRows: 600n })]).get('ethereum-sepolia') ?? 0n).toBe(0n);
  });

  it('before funding, the funded net is not what counts: only what has actually arrived', () => {
    const r = reservedByChain([publicReserveRow({ ...base, escrowFunded: false, credited: 0n })]);
    expect(r.get('ethereum-sepolia') ?? 0n).toBe(0n);
  });

  it('once the escrow is funded, the funded net less the payouts takes over, and the deposits are no longer counted', () => {
    const funded = publicReserveRow({ ...base, escrowFunded: true, credited: 1_200n, payoutRows: 500n, refundRows: 700n });
    expect(funded).toEqual({ chain: 'ethereum-sepolia', funded: 1_090n, paidOut: 500n });
    expect(reservedByChain([funded]).get('ethereum-sepolia')).toBe(590n);
  });

  it('the hand-over of a deal funded exactly holds the same money, once, on both sides of the funding', () => {
    // 1090 arrives exactly, then the escrow takes it: reserved is 1090 on both sides of the funding.
    const before = reservedByChain([publicReserveRow({ ...base, escrowFunded: false, credited: 1_090n })]);
    const after = reservedByChain([publicReserveRow({ ...base, escrowFunded: true, credited: 1_090n })]);
    expect(before.get('ethereum-sepolia')).toBe(1_090n);
    expect(after.get('ethereum-sepolia')).toBe(1_090n);
  });
});
