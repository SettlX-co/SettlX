import { ethers } from 'ethers';
import { ISSUER_ABI, ERC20_ABI } from './abi';

/**
 * What a holder can actually withdraw, and on which chain.
 *
 * The mirror is fungible and its backing is not. A balance of 1000 mUSDC does
 * not entitle anyone to 1000 out of any particular chain -- it entitles them
 * to 1000 spread across chains that between them hold it. So a withdrawal
 * screen that shows one number is showing a figure the system may be unable
 * to honour, and the holder discovers that only after choosing.
 *
 * These are READ FROM THE CHAIN rather than totalled from this service's own
 * records. The Issuer's ledger is what will refuse the redemption, so it is
 * the only number worth showing.
 */

export interface Bucket {
  /** The origin's bucket key, as the Issuer spells it. */
  origin: string;
  /** Human name for the screen: 'tron', 'solana', 'ethereum'. */
  name: string;
  /** Collateral available on that chain, in token base units. */
  available: bigint;
}

export interface BucketQuery {
  provider: ethers.Provider;
  issuer: string;
  token: string;
  /** The origins this deployment takes deposits from. */
  origins: Array<{ origin: string; name: string }>;
}

export async function readBuckets(q: BucketQuery): Promise<Bucket[]> {
  const issuer = new ethers.Contract(q.issuer, ISSUER_ABI, q.provider);
  return Promise.all(q.origins.map(async ({ origin, name }) => ({
    origin,
    name,
    available: (await issuer.backing(q.token, origin)) as bigint,
  })));
}

/**
 * The most a holder could withdraw in total.
 *
 * The sum of the buckets, NOT their mirror balance. The two are equal when
 * the system is healthy and the sum is the smaller of them when it is not --
 * so showing the sum fails safe, and showing the balance promises collateral
 * that may not be there.
 */
export function totalAvailable(buckets: Bucket[]): bigint {
  return buckets.reduce((sum, b) => sum + b.available, 0n);
}

/**
 * Can this holder take `amount` out, given what they hold and what each chain
 * has?
 *
 * Answers with the legs rather than a yes or no, because the useful reply to
 * "can I withdraw 1000" is "yes: 400 from TRON and 600 from Solana". Fills
 * the largest bucket first, which keeps the number of legs down -- each leg
 * is a separate payment on a separate chain, and a holder paying network fees
 * on four chains to collect one withdrawal has been served badly.
 */
export function planLegs(buckets: Bucket[], amount: bigint): Array<{ origin: string; name: string; amount: bigint }> | null {
  if (amount <= 0n) return null;
  const sorted = [...buckets].sort((a, b) => (b.available > a.available ? 1 : -1));

  const legs: Array<{ origin: string; name: string; amount: bigint }> = [];
  let left = amount;
  for (const b of sorted) {
    if (left === 0n) break;
    const take = b.available < left ? b.available : left;
    if (take > 0n) {
      legs.push({ origin: b.origin, name: b.name, amount: take });
      left -= take;
    }
  }
  // Short. Returning a partial plan would let a caller act on it and leave
  // the holder paid less than they asked for with no explanation.
  return left === 0n ? legs : null;
}

/** The mirror balance a holder actually has. */
export async function mirrorBalance(provider: ethers.Provider, token: string, holder: string): Promise<bigint> {
  const erc20 = new ethers.Contract(token, ERC20_ABI, provider);
  return (await erc20.balanceOf(holder)) as bigint;
}
