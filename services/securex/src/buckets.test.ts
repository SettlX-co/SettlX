import { planLegs, totalAvailable, type Bucket } from './buckets';

/**
 * Planning a withdrawal across chains.
 *
 * The mirror is one fungible balance; the collateral behind it sits in
 * specific escrows on specific chains and cannot move between them. So the
 * question "can I withdraw 1000" has no yes-or-no answer -- only "yes: 400
 * from TRON and 600 from Solana", or no.
 *
 * Everything here is about not promising collateral that is not there, and
 * about failing whole rather than in part.
 */
describe('planning a withdrawal', () => {
  const UNIT = 10n ** 6n;
  const bucket = (name: string, available: bigint): Bucket =>
    ({ origin: `0x${name}`, name, available });

  describe('totalAvailable', () => {
    it('sums what the chains actually hold', () => {
      expect(totalAvailable([bucket('tron', 400n * UNIT), bucket('solana', 600n * UNIT)]))
        .toBe(1_000n * UNIT);
    });

    it('is zero when nothing is held anywhere', () => {
      expect(totalAvailable([])).toBe(0n);
      expect(totalAvailable([bucket('tron', 0n)])).toBe(0n);
    });
  });

  describe('planLegs', () => {
    it('takes it all from one chain when one chain covers it', () => {
      const legs = planLegs([bucket('tron', 1_000n * UNIT), bucket('solana', 50n * UNIT)], 400n * UNIT);
      expect(legs).toEqual([{ origin: '0xtron', name: 'tron', amount: 400n * UNIT }]);
    });

    it('SPLITS ACROSS CHAINS when no single one covers it', () => {
      // The case the whole bucket model exists for.
      const legs = planLegs([bucket('tron', 400n * UNIT), bucket('solana', 600n * UNIT)], 1_000n * UNIT);
      expect(legs).toEqual([
        { origin: '0xsolana', name: 'solana', amount: 600n * UNIT },
        { origin: '0xtron', name: 'tron', amount: 400n * UNIT },
      ]);
    });

    it('fills the largest bucket first, to keep the number of legs down', () => {
      // Each leg is a separate payment on a separate chain. A holder paying
      // network fees on four chains to collect one withdrawal has been served
      // badly, even though every leg is individually correct.
      const legs = planLegs(
        [bucket('a', 10n * UNIT), bucket('b', 900n * UNIT), bucket('c', 90n * UNIT)],
        500n * UNIT,
      );
      expect(legs).toEqual([{ origin: '0xb', name: 'b', amount: 500n * UNIT }]);
    });

    it('REFUSES RATHER THAN RETURNING A PARTIAL PLAN', () => {
      // The dangerous alternative. A caller handed legs totalling 700 for a
      // request of 1000 would pay them out and leave the holder short, with
      // nothing in the response saying so.
      expect(planLegs([bucket('tron', 400n * UNIT), bucket('solana', 300n * UNIT)], 1_000n * UNIT))
        .toBe(null);
    });

    it('refuses when there is nothing anywhere', () => {
      expect(planLegs([], 1n)).toBe(null);
      expect(planLegs([bucket('tron', 0n)], 1n)).toBe(null);
    });

    it('refuses a withdrawal of nothing', () => {
      expect(planLegs([bucket('tron', 1_000n * UNIT)], 0n)).toBe(null);
      expect(planLegs([bucket('tron', 1_000n * UNIT)], -5n)).toBe(null);
    });

    it('takes exactly what is there when the request matches it', () => {
      // The boundary. One unit either side decides whether this is payable.
      const total = 1_000n * UNIT;
      expect(planLegs([bucket('tron', total)], total))
        .toEqual([{ origin: '0xtron', name: 'tron', amount: total }]);
      expect(planLegs([bucket('tron', total)], total + 1n)).toBe(null);
    });

    it('never plans a leg for a bucket holding nothing', () => {
      // An empty leg is a payment transaction that moves zero and costs a
      // network fee, and the payout contract refuses a zero amount anyway.
      const legs = planLegs(
        [bucket('tron', 500n * UNIT), bucket('empty', 0n), bucket('solana', 500n * UNIT)],
        1_000n * UNIT,
      );
      expect(legs!.every((l) => l.amount > 0n)).toBe(true);
      expect(legs!.some((l) => l.name === 'empty')).toBe(false);
    });

    it('plans legs that add up to exactly what was asked for', () => {
      // The property that matters most and is easiest to break while
      // rearranging the loop: the legs must total the request, never a unit
      // more or less.
      const buckets = [bucket('a', 333n), bucket('b', 777n), bucket('c', 11n)];
      for (const want of [1n, 10n, 333n, 778n, 1_121n]) {
        const legs = planLegs(buckets, want);
        expect(legs).not.toBeNull();
        expect(legs!.reduce((s, l) => s + l.amount, 0n)).toBe(want);
      }
    });

    it('does not mutate the buckets it was given', () => {
      // It sorts to fill the largest first. Sorting in place would reorder
      // the caller's array, which is the sort of thing that works until the
      // caller renders the same array afterwards.
      const buckets = [bucket('tron', 1n), bucket('solana', 2n)];
      planLegs(buckets, 3n);
      expect(buckets.map((b) => b.name)).toEqual(['tron', 'solana']);
    });
  });
});
