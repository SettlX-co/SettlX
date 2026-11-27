import { hkdfSync } from 'node:crypto';
import { HDKey } from '@scure/bip32';
import { p2tr } from '@scure/btc-signer';
import { bitcoinNetwork } from '@settlx/shared';
import { bitcoinAddressParams } from './address';
import type { BitcoinRailConfig } from './config';

/**
 * The deposit addresses of the Bitcoin rail: one Taproot address per deposit,
 * derived from a seed and the deposit's id, so no per-deposit secret is ever
 * stored and the platform can always re-derive the key that spends a deposit.
 *
 * The path is BIP-86 (single-key Taproot, key-path spend only):
 *
 *     m / 86' / coin' / 0' / 0 / index
 *
 * coin is 0 on mainnet and 1 on testnet and regtest (SLIP-44), account 0, the
 * receiving branch (0). The change branch (1) is not used by deposits; it is
 * reachable through `taprootAddress` for the published BIP-86 vector's sake.
 *
 * THE INDEX. A deposit id is not a number, and BIP-32 has 2^31 non-hardened
 * children, so the index is the first 31 bits of HKDF-SHA256 over the seed,
 * with a fixed salt and the id (and an attempt counter) as the info. It is
 * deterministic, needs no database, and is keyed by the seed, so ids cannot be
 * ground to land on a chosen index by anyone who does not hold the seed.
 *
 * COLLISIONS ARE NOT IMPOSSIBLE, THEY ARE DETECTED. A hash into 2^31 slots
 * collides about once in 46 000 deposits by the birthday bound (about 0.01% at
 * a thousand). Two deposits sharing an address could not be told apart on
 * chain, so that must never be handed out. The rule is: the caller that
 * records a deposit (Task 4) stores the address under a UNIQUE constraint and,
 * if the insert finds the address or the index taken by another deposit, asks
 * for `depositAddress(cfg, id, attempt + 1)`, which is an independent draw and
 * as deterministic: the stored attempt (or just the stored address) is what
 * re-derives the key later. A collision is therefore detected before the
 * address is shown to anyone, never silently accepted.
 */

const INDEX_SALT = 'settlx-bitcoin-deposit-index';
const MIN_SEED_BYTES = 16;
const HARDENED = 0x80000000;

function checkSeed(seed: Uint8Array): void {
  // BIP-32 takes a seed of 128 to 512 bits.
  if (!(seed instanceof Uint8Array) || seed.length < MIN_SEED_BYTES || seed.length > 64) {
    throw new Error(`the deposit seed must be ${MIN_SEED_BYTES} to 64 bytes`);
  }
}

function checkDepositId(depositId: string): void {
  if (typeof depositId !== 'string' || depositId.length === 0) throw new Error('a deposit id is required');
}

/**
 * The BIP-32 child index (0 to 2^31-1) of a deposit under `seed`.
 * `attempt` 0 is the deposit's index; a higher one is a fresh, equally
 * deterministic draw for the caller that found attempt 0 taken.
 */
export function depositIndex(seed: Uint8Array, depositId: string, attempt = 0): number {
  checkSeed(seed);
  checkDepositId(depositId);
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error('the attempt must be a non-negative integer');
  const info = attempt === 0 ? depositId : `${depositId}#${attempt}`;
  const out = Buffer.from(hkdfSync('sha256', seed, INDEX_SALT, info, 4));
  return out.readUInt32BE(0) & 0x7fffffff;
}

/**
 * The BIP-86 address of `m/86'/coin'/0'/branch/index` on `network`, with its
 * scriptPubKey in hex (what the explorer reports an output's script as).
 */
export function taprootAddress(
  seed: Uint8Array, network: string, branch: 0 | 1, index: number,
): { address: string; scriptPubKey: string } {
  checkSeed(seed);
  const params = bitcoinAddressParams(network);
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED) throw new Error(`the address index must be 0 to ${HARDENED - 1}`);
  const coin = bitcoinNetwork(network)!.testnet ? 1 : 0;
  const child = HDKey.fromMasterSeed(seed).derive(`m/86'/${coin}'/0'/${branch}/${index}`);
  if (!child.publicKey) throw new Error('the derived key has no public part');
  // The internal key is the child's x-only public key; with no script tree p2tr tweaks it as BIP-86 says.
  const out = p2tr(child.publicKey.subarray(1), undefined, params);
  return { address: out.address!, scriptPubKey: Buffer.from(out.script).toString('hex') };
}

/**
 * The deposit address of `depositId`, and the index it was derived at. The
 * same seed and id always give the same address (see the header for the one
 * rare case of two ids sharing an index, and `attempt`).
 */
export function depositAddress(cfg: BitcoinRailConfig, depositId: string, attempt = 0): { address: string; index: number } {
  const index = depositIndex(cfg.depositSeed, depositId, attempt);
  return { address: taprootAddress(cfg.depositSeed, cfg.network, 0, index).address, index };
}
