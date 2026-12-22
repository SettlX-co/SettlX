import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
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
  /** Satoshis of miner fee the platform paid above what its payouts quoted (payments.ts platformFeeOf). */
  platformFees: () => Promise<bigint>;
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
  const platformFeeSats = await d.platformFees();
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
    // Paid out of what the treasury kept of the 0.2%: why it holds less than its deposits less its payouts and their quotes.
    platformFeeSats,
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

export type BitcoinReserve = Awaited<ReturnType<typeof bitcoinReserveReport>>;

/**
 * A Bitcoin rail whose explorer cannot be read now: the report entry's full
 * shape with every figure zero (the operators' page reads `hot`, `vaults` and
 * `moves` on every entry), `covered: false`, and `unavailable: true`.
 */
export function unavailableBitcoinReserve(network: string, treasuryAddress: string | null, maxTreasury: bigint | null): BitcoinReserve & { unavailable: true } {
  return {
    network, kind: 'bitcoin', currency: 'BTC', protected: false, note: PHASE_A_NOTE,
    hot: { address: treasuryAddress ?? '', balance: 0n, target: 0n },
    treasurySats: 0n, platformFeeSats: 0n, maxTreasurySats: maxTreasury, inflow: 0n, vaultCap: 0n, vaults: [], moves: [],
    backing: 0n, owed: 0n, held: 0n, atRisk: 0n, covered: false, shortfall: 0n,
    unavailable: true,
  };
}

/** The rails map's entry of a Bitcoin rail (server.ts /v1/rails/map), in the mBTC mirror's decimals; `reserved` is what public BTC deals still hold on it. */
export function bitcoinMapEntry(r: BitcoinReserve, free: bigint, stuck: Array<{ gross: string }>, heldPublicPayouts: number, reserved = 0n) {
  const f = (v: bigint) => ethers.formatUnits(v, BTC.mirrorDecimals);
  return {
    network: r.network, currency: 'BTC', protected: false, note: r.note,
    inDepositAddresses: f(0n), hot: f(r.held), vaults: [], inVaults: f(0n), atRisk: f(r.atRisk), held: f(r.held), owed: f(r.owed),
    mintedOnSecurex: f(r.backing), covered: r.held - r.owed >= r.backing,
    // What the treasury can pay out now (rails/availability.ts freeOn): min(backing, capacity) less what is queued.
    free: f(free),
    reserved: f(reserved),
    stuckPayouts: stuck.length, stuckAmount: f(stuck.reduce((t, w) => t + BigInt(w.gross), 0n)),
    heldPublicPayouts,
  };
}
