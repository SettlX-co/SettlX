/**
 * pq-seed-hash: the key hash of a SettlX seat post-quantum seed, for the seed ceremony and the yearly restore test
 * (docs/runbooks/key-custody.md).
 *
 *   corepack pnpm pq:seed-hash < seed-file        (or type the seed and press Ctrl-D)
 *
 * Reads the seed (32 bytes, 0x hex) on stdin, never from the command line, which ps and shell history keep. Prints only
 * the hash the escrow records for SettlX's seat (keccak256 of the ML-DSA-65 public key, as DealEscrow.pqBindingOf
 * returns it), never the seed. Needs no network, no database and no secret besides the one read.
 */
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { mlDsa65FromSeed } from '@settlx/shared';
import { pqKeyHash } from '@securex/core';

const hex = readFileSync(0, 'utf8').trim();
let seed: Uint8Array;
try {
  seed = ethers.getBytes(hex);
} catch {
  console.error('the seed must be 32 bytes of 0x-prefixed hex');
  process.exit(1);
}
if (seed.length !== 32) {
  console.error(`the seed must be 32 bytes, got ${seed.length}`);
  process.exit(1);
}
console.log(pqKeyHash(mlDsa65FromSeed(seed).publicKey));
seed.fill(0);
