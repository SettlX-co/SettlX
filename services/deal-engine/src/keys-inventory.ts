import 'dotenv/config';
import { Keypair } from '@stellar/stellar-sdk';

/**
 * Public inventory of every account and contract this deployment uses.
 *
 * Derives the PUBLIC key from each configured secret and prints only that.
 * Secret keys are never printed: they would end up in terminal scrollback,
 * shell history, CI logs and any transcript of the session, which is a new
 * exposure created purely to look at something already on disk. Read a secret
 * directly when you actually need one:
 *
 *   grep '^SPONSOR_SECRET=' services/deal-engine/.env
 *
 * Run this on each host separately — the VPS and a workstation may hold
 * different keys, and comparing the two outputs is the point.
 */

const SECRET_VARS = [
  ['SPONSOR_SECRET', 'Sponsor — deploys contracts, sponsors account reserves, submits transactions'],
  ['ISSUER_SECRET', 'Asset issuer — mints test USDC/EURC (testnet only; mainnet uses Circle)'],
  ['PLATFORM_SIGNER_SECRET', 'Platform signer — SOLE signer on every custodial user wallet'],
  ['FEE_ACCOUNT_SECRET', 'Fee account — collects the platform fee'],
  ['BUFFER_ACCOUNT_SECRET', 'Buffer pool — holds every active deal 10% ancillary slice'],
  ['MAKER_SECRET', 'Market maker — seeds DEX liquidity for cross-currency path payments'],
  ['SETTLX_SECRET', 'SettlX seat in the 2-of-3 quorum (buyer, seller, SettlX)'],
  ['DELUBAC_SECRET', 'Legacy — in pre-2026-09 contracts’ signer sets; not used to sign'],
  ['ARBITRATION_SECRET', 'Legacy — signs only for pre-2026-09-18 escrows; not in new ones'],
  ['ESCROW_SECRET', 'Legacy escrow account (pre-Soroban native multisig design)'],
  ['SELLER_SECRET', 'Demo seller account'],
] as const;

const PUBLIC_VARS = [
  ['FEE_ACCOUNT_PUBKEY', 'Fee account'],
  ['BUFFER_ACCOUNT_PUBKEY', 'Buffer pool'],
  ['PLATFORM_SIGNER_PUBKEY', 'Platform signer'],
  ['ASSET_ISSUER_PUBKEY', 'Asset issuer'],
  ['MAKER_PUBLIC', 'Market maker'],
  // secp256k1, not Stellar: it wraps a Shamir share with ECIES and never signs
  // a transaction. Listed here rather than under the secrets above because
  // those are derived with Keypair.fromSecret, which would call this invalid.
  ['VAULT_HOLDER_PLATFORM_PUBKEY', 'Platform vault share — ONE of three, cannot recover a vault alone'],
  // ML-KEM-768, base64: seals every share around its ECIES wrapping. Not a Stellar key either.
  ['VAULT_HOLDER_PLATFORM_KEM_PUBKEY', 'Platform vault share, post-quantum layer (ML-KEM-768)'],
] as const;

const CONTRACT_VARS = [
  ['USDC_SAC_ID', 'USDC Stellar Asset Contract'],
  ['EURC_SAC_ID', 'EURC Stellar Asset Contract'],
  ['ESCROW_WASM_HASH', 'Escrow contract WASM currently used for NEW deals'],
] as const;

const KNOWN_WASM: Record<string, string> = {
  ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504: 'v0 (2026-06-09) — VULNERABLE: duplicate approvers satisfy the 2-of-3 threshold',
  '07740a2c90b37a5e862c419a35a293de8d235ceec582ded56235bed49a1ebc6b': 'v1 — security fixes, no in-contract buffer',
  '1c25d97d5235580a5bbcf7b3a1bb57ffce69b417cfb3fa515d617cc94bb3058b': 'v2 — in-contract ancillary buffer (current)',
};

function main() {
  console.log(`\nnetwork: ${process.env.STELLAR_NETWORK_PASSPHRASE ?? process.env.STELLAR_NETWORK ?? '(unset)'}`);
  console.log(`rpc    : ${process.env.SOROBAN_RPC_URL ?? '(unset)'}\n`);

  console.log('=== accounts (public keys derived from the configured secrets) ===\n');
  for (const [varName, role] of SECRET_VARS) {
    const secret = process.env[varName];
    if (!secret) { console.log(`  ${varName.padEnd(24)} (not set)`); continue; }
    let pub: string;
    try { pub = Keypair.fromSecret(secret).publicKey(); }
    catch { console.log(`  ${varName.padEnd(24)} INVALID SECRET`); continue; }
    console.log(`  ${varName.padEnd(24)} ${pub}`);
    console.log(`  ${''.padEnd(24)} ${role}\n`);
  }

  console.log('=== declared public keys (cross-check against the derived ones above) ===\n');
  for (const [varName, role] of PUBLIC_VARS) {
    const v = process.env[varName];
    // An ML-KEM-768 public key is 1,580 base64 characters: its head is enough to tell two apart.
    const shown = v && v.length > 80 ? `${v.slice(0, 24)}… (${v.length} chars)` : v;
    console.log(`  ${varName.padEnd(24)} ${shown ?? '(not set)'}   ${role}`);
  }

  console.log('\n=== contracts ===\n');
  for (const [varName, role] of CONTRACT_VARS) {
    const v = process.env[varName];
    console.log(`  ${varName.padEnd(24)} ${v ?? '(not set)'}`);
    console.log(`  ${''.padEnd(24)} ${role}`);
    if (varName === 'ESCROW_WASM_HASH' && v) {
      console.log(`  ${''.padEnd(24)} ${KNOWN_WASM[v] ?? 'UNKNOWN BUILD — not one of the three known hashes'}`);
    }
    console.log();
  }

  // A mismatch here means the declared pubkey and the secret are for different
  // accounts, which silently sends funds somewhere nobody is watching.
  const mismatches: string[] = [];
  const pairs: Array<[string, string]> = [
    ['FEE_ACCOUNT_SECRET', 'FEE_ACCOUNT_PUBKEY'],
    ['BUFFER_ACCOUNT_SECRET', 'BUFFER_ACCOUNT_PUBKEY'],
    ['PLATFORM_SIGNER_SECRET', 'PLATFORM_SIGNER_PUBKEY'],
    ['ISSUER_SECRET', 'ASSET_ISSUER_PUBKEY'],
    ['MAKER_SECRET', 'MAKER_PUBLIC'],
  ];
  for (const [s, p] of pairs) {
    const sec = process.env[s]; const pub = process.env[p];
    if (!sec || !pub) continue;
    try {
      if (Keypair.fromSecret(sec).publicKey() !== pub) mismatches.push(`${s} does not match ${p}`);
    } catch { /* reported above */ }
  }
  console.log(mismatches.length
    ? '=== MISMATCHES ===\n' + mismatches.map((m) => '  ' + m).join('\n')
    : '=== secret/public pairs all consistent ===');

  console.log('\nSecrets are deliberately not printed. To read one:');
  console.log("  grep '^SPONSOR_SECRET=' services/deal-engine/.env\n");
}

main();
