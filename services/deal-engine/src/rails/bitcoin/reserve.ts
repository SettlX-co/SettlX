import type { BitcoinChain } from './deposits';
import { SATS_PER_MIRROR_UNIT } from './payments';

/**
 * The Bitcoin rail's reserves as the operators' report shows them (Phase A:
 * the treasury only). There are no vaults: the treasury is one hot key on
 * this server, so everything it holds is AT RISK, and the report says so
 * plainly (`protected: false`). Phase B's vaults change that, not this.
 *
 * `held` is every output of the treasury address (confirmed or not), read
 * with `utxos` (never the address history, which an explorer caps), in mirror
 * units rounded down (one is 100 sat). Deposits minted but not yet swept sit
 * at their deposit addresses and are not counted: a rail can read as short
 * between a mint and its sweep (deposits are swept every pass). The ceiling
 * RAILS_BITCOIN_MAX_TREASURY (satoshis) is shown beside it: the deposit pass
 * HOLDS, rather than mints, a deposit that would take the treasury over it
 * (deposits.ts, which reads the same treasury outputs plus what is minted and
 * not yet swept).
 *
 * The entry has the shape of reserves/index.ts reserveReport's, so the route
 * formats it the same way, with `currency`, `protected`, `note` and the
 * ceiling added.
 */

export const PHASE_A_NOTE = 'Phase A: the treasury is a single hot key with no vault behind it; everything it holds is at risk, nothing is protected';

export interface BitcoinReserveDeps {
  network: string;
  treasuryAddress: string;
  chain: Pick<BitcoinChain, 'utxos'>;
  /** The Issuer's backing of this network's origin in the mBTC mirror (never the USD mirror's). */
  backing: () => Promise<bigint>;
  /** Burned and not yet paid on this rail (repo.railOwed). */
  owed: () => Promise<bigint>;
  /** RAILS_BITCOIN_MAX_TREASURY, satoshis; null for none (a test network). */
  maxTreasury: bigint | null;
}

export async function bitcoinTreasurySats(d: Pick<BitcoinReserveDeps, 'treasuryAddress' | 'chain'>): Promise<bigint> {
  return (await d.chain.utxos(d.treasuryAddress)).reduce((s, u) => s + BigInt(u.value), 0n);
}

export async function bitcoinReserveReport(d: BitcoinReserveDeps) {
  const sats = await bitcoinTreasurySats(d);
  const held = sats / SATS_PER_MIRROR_UNIT;
  const backing = await d.backing();
  const owed = await d.owed();
  // Every unit minted on this rail and every unit burned and not yet paid must be in the treasury.
  const needed = backing + owed;
  return {
    network: d.network,
    kind: 'bitcoin' as const,
    currency: 'BTC',
    protected: false,
    note: PHASE_A_NOTE,
    hot: { address: d.treasuryAddress, balance: held, target: 0n },
    treasurySats: sats,
    maxTreasurySats: d.maxTreasury,
    inflow: 0n,
    vaultCap: 0n,
    vaults: [] as never[],
    moves: [] as never[],
    backing, owed, held,
    // No vault: the whole treasury is at risk (it is also held: the engine can move it, which is the risk).
    atRisk: held,
    covered: held >= needed,
    shortfall: needed > held ? needed - held : 0n,
  };
}
