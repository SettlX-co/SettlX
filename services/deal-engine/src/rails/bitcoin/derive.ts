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
 * children, so the index is the first 31 bits of HKDF-SHA256 (RFC 5869) with
 *
 *     ikm  = the seed
 *     salt = "settlx-bitcoin-deposit-index"   (UTF-8)
 *     info = "settlx-bitcoin-deposit/v1"      (UTF-8, the encoding's version)
 *            || u32be(byte length of the id)
 *            || the id                        (UTF-8)
 *            || u64be(attempt)
 *     L    = 4 bytes, read big-endian, & 0x7fffffff
 *
 * The length prefix and the fixed-width attempt make the info unambiguous: no
 * (id, attempt) pair encodes like another, so id "x" at attempt 1 and id
 * "x#1" at attempt 0 are different draws. THIS ENCODING MUST NEVER CHANGE once
 * a deposit address exists: the address is re-derived from it, so a change
 * moves every address already given out. derive.test.ts pins concrete values.
 * It is deterministic, needs no database, and is keyed by the seed, so ids
 * cannot be ground to land on a chosen index by anyone who does not hold it.
 *
 * COLLISIONS WILL HAPPEN, AND ARE DETECTED. A hash into 2^31 slots reaches a
 * 50% chance of a collision at about 54 600 deposits (sqrt(2 ln 2 * 2^31)), and
 * at production volume they are certain: about 233 colliding pairs are
 * expected at one million deposits. Two deposits sharing an address could not
 * be told apart on chain, so that must never be handed out. So the rule below
 * is MANDATORY, not a safeguard for a rare case: the caller that records a
 * deposit (Task 4) stores the address under a UNIQUE constraint and, if the
 * insert finds the address or the index taken by another deposit, asks for
 * `depositAddress(cfg, id, attempt + 1)`, an independent draw and as
 * deterministic: the stored attempt (or just the stored address) is what
 * re-derives the key later. A collision is therefore found before the address
 * is shown to anyone, never silently accepted.
 */

const INDEX_SALT = 'settlx-bitcoin-deposit-index';
const INDEX_INFO = 'settlx-bitcoin-deposit/v1';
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
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw new Error('the attempt must be a non-negative integer');
  const id = Buffer.from(depositId, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(id.length);
  const att = Buffer.alloc(8);
  att.writeBigUInt64BE(BigInt(attempt));
  const info = Buffer.concat([Buffer.from(INDEX_INFO, 'utf8'), len, id, att]);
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
 * The secret key of `m/86'/coin'/0'/0/index` on `network`: what signs the
 * key-path spend of a deposit (sweep.ts). The untweaked BIP-32 child key; the
 * signer applies the BIP-86 tweak. Secret: never logged, never in an error,
 * never stored; the caller derives it when it signs and lets it go.
 */
export function depositSigningKey(seed: Uint8Array, network: string, index: number): Uint8Array {
  checkSeed(seed);
  bitcoinAddressParams(network);
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED) throw new Error(`the address index must be 0 to ${HARDENED - 1}`);
  const coin = bitcoinNetwork(network)!.testnet ? 1 : 0;
  const child = HDKey.fromMasterSeed(seed).derive(`m/86'/${coin}'/0'/0/${index}`);
  if (!child.privateKey) throw new Error('the derived key has no secret part');
  return child.privateKey;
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
