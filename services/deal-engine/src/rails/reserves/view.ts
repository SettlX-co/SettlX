import { ethers } from 'ethers';
import { BTC, SATOSHIS_PER_MIRROR_UNIT } from '@settlx/shared';

/**
 * What /v1/rails/reserves sends (server.ts): each rail's report entry with its
 * amounts formatted as decimals. The USD rails (reserveReport) in the
 * deployment's mirror decimals, the Bitcoin rails (rails/bitcoin/reserve.ts)
 * in the mBTC mirror's, never the USD mirror's; `reserved` is what public
 * crypto deals still hold on the chain (rails/reserve.ts), a USD chain's in the
 * USD mirror's units and a Bitcoin network's in mBTC's.
 */

/** A report entry with every amount formatted in `decimals`, and `reserved` (mirror units) beside it. */
export function formatReserveEntry(r: any, decimals: number, reserved: bigint) {
  return {
    ...r,
    // What public crypto deals still hold on this chain: not for secure users to withdraw.
    reserved: ethers.formatUnits(reserved, decimals),
    hot: { ...r.hot, balance: ethers.formatUnits(r.hot.balance, decimals), target: ethers.formatUnits(r.hot.target, decimals) },
    inflow: ethers.formatUnits(r.inflow, decimals), vaultCap: ethers.formatUnits(r.vaultCap, decimals),
    vaults: r.vaults.map((v: any) => ({ ...v, balance: ethers.formatUnits(v.balance, decimals) })),
    moves: r.moves.map((m: any) => ({ ...m, amount: ethers.formatUnits(BigInt(m.amount), decimals), signed: undefined })),
    backing: ethers.formatUnits(r.backing, decimals), owed: ethers.formatUnits(r.owed, decimals), held: ethers.formatUnits(r.held, decimals),
    atRisk: ethers.formatUnits(r.atRisk, decimals), shortfall: ethers.formatUnits(r.shortfall, decimals),
  };
}

/** The whole answer: the USD rails, then the Bitcoin ones (with their ceiling in mBTC), each in its own mirror's decimals. */
export function reservesView(
  usd: any[], bitcoin: Array<{ maxTreasurySats: bigint | null } & Record<string, any>>, usdDecimals: number, reserved: Map<string, bigint>,
) {
  return [
    ...usd.map((r) => formatReserveEntry(r, usdDecimals, reserved.get(r.network) ?? 0n)),
    ...bitcoin.map((r) => ({
      ...formatReserveEntry(r, BTC.mirrorDecimals, reserved.get(r.network) ?? 0n),
      maxTreasury: r.maxTreasurySats === null ? null : ethers.formatUnits(r.maxTreasurySats / SATOSHIS_PER_MIRROR_UNIT, BTC.mirrorDecimals),
    })),
  ];
}
