import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { WIF, utils } from '@scure/btc-signer';
import { BITCOIN_NETWORKS, bitcoinNetwork, type BitcoinNetwork } from '@settlx/shared';
import { secretOrUndefined } from '../../secrets';
import { bitcoinAddressParams } from './address';
import { normalizeEsploraUrl } from './esplora';

/**
 * The Bitcoin rail's configuration, read from RAILS_BITCOIN_*:
 *
 *   NETWORK         bitcoin | bitcoin-testnet | bitcoin-regtest
 *   ESPLORA_URLS    comma-separated Esplora base URLs, tried in order
 *   DEPOSIT_SEED    secret: the seed the deposit addresses derive from, as a
 *                   BIP-39 mnemonic or as 32 to 64 bytes of hex
 *   TREASURY_KEY    secret: the key of the treasury (the collateral behind
 *                   every mint, and the payer of withdrawals), as 32 bytes of
 *                   hex or a WIF of the network
 *   CONFIRMATIONS   blocks a deposit must be buried under; default by network
 *   MAX_TREASURY    ceiling on what the treasury holds, in SATOSHIS
 *   MAX_PLATFORM_FEE  the most miner fee the platform pays on one payout above
 *                   what the payout's row quoted, in SATOSHIS (payments.ts choose)
 */
export interface BitcoinRailConfig {
  network: BitcoinNetwork;
  /** Normalised (no trailing slash), de-duplicated, in the order given. */
  esploraUrls: string[];
  /** The BIP-32 seed: a mnemonic is already stretched (BIP-39) to its 64 bytes. */
  depositSeed: Uint8Array;
  /** A valid secp256k1 secret key, 32 bytes. */
  treasuryKey: Uint8Array;
  confirmations: number;
  /** Satoshis; null is no ceiling, which only a test network may run with. */
  maxTreasury: bigint | null;
  /** Satoshis; 0 is never. */
  maxPlatformFee: bigint;
}

/**
 * What the platform pays of one payout's miner fee above its quote, when RAILS_BITCOIN_MAX_PLATFORM_FEE is unset: enough
 * for the relay floor of the largest payment there is (20 inputs, about 1 230 vB) over the smallest quote, and little else.
 */
export const DEFAULT_MAX_PLATFORM_FEE = 2_000n;
/** No setting goes past it: a mistyped figure must not hand the treasury to miners. */
export const PLATFORM_FEE_LIMIT = 100_000n;

/**
 * The one switch that keeps this rail off mainnet. This phase is testnet only:
 * the treasury must not be run with real money (Phase B vaults, the audit and
 * the legal items come first), and a seed-derived hot wallet must not be one
 * environment variable away from it. A later phase removes the refusal by
 * flipping this constant; the mainnet-only rules below (https explorer URLs, a
 * required treasury ceiling) stay in the code, behind it, and are tested with
 * the switch injected on.
 */
export const MAINNET_ENABLED = false;

/** Blocks of depth by network when RAILS_BITCOIN_CONFIRMATIONS is unset (D6: finality is explicit, never implied). */
export const DEFAULT_CONFIRMATIONS: Readonly<Record<BitcoinNetwork, number>> = {
  'bitcoin-regtest': 1,
  'bitcoin-testnet': 2,
  bitcoin: 6,
};

const NAMES = {
  network: 'RAILS_BITCOIN_NETWORK',
  urls: 'RAILS_BITCOIN_ESPLORA_URLS',
  seed: 'RAILS_BITCOIN_DEPOSIT_SEED',
  key: 'RAILS_BITCOIN_TREASURY_KEY',
  confirmations: 'RAILS_BITCOIN_CONFIRMATIONS',
  maxTreasury: 'RAILS_BITCOIN_MAX_TREASURY',
  maxPlatformFee: 'RAILS_BITCOIN_MAX_PLATFORM_FEE',
} as const;

/** RAILS_BITCOIN_NETWORK=bitcoin while MAINNET_ENABLED is off: the one setting that stops the engine, not the rail alone. */
export class MainnetRefusedError extends Error {}

/** What a rail whose network is named still needs and does not have: by name, never a value. Empty while no network is named. */
export function missingBitcoinSettings(
  env: Record<string, string | undefined> = process.env, secret: (name: string) => string | undefined = secretOrUndefined,
): string[] {
  if (!env[NAMES.network]) return [];
  return [...(env[NAMES.urls] ? [] : [NAMES.urls]), ...[NAMES.seed, NAMES.key].filter((n) => !secret(n))];
}

const HEX = /^(?:[0-9a-fA-F]{2})+$/;

/** A decimal count: digits only, no sign, point, exponent, space or separator. Throws, naming the variable, rather than defaulting. */
function strictCount(name: string, raw: string): bigint {
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be a whole number written in digits, not ${JSON.stringify(raw)}`);
  return BigInt(raw);
}

function parseSeed(raw: string): Uint8Array {
  const v = raw.trim();
  if (/\s/.test(v)) {
    // Words: a BIP-39 mnemonic, stretched to the 64-byte BIP-32 seed with an empty passphrase.
    const mnemonic = v.split(/\s+/).join(' ');
    if (!validateMnemonic(mnemonic, wordlist)) throw new Error(`${NAMES.seed} is not a valid BIP-39 mnemonic (a word outside the list, or a bad checksum)`);
    return mnemonicToSeedSync(mnemonic);
  }
  const hex = v.replace(/^0x/i, '');
  if (!HEX.test(hex) || hex.length < 64 || hex.length > 128) {
    throw new Error(`${NAMES.seed} must be a BIP-39 mnemonic or 32 to 64 bytes of hex`);
  }
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function parseTreasuryKey(raw: string, network: BitcoinNetwork): Uint8Array {
  const v = raw.trim();
  let key: Uint8Array;
  const hex = v.replace(/^0x/i, '');
  if (hex.length === 64 && HEX.test(hex)) {
    key = Uint8Array.from(Buffer.from(hex, 'hex'));
  } else {
    try {
      key = Uint8Array.from(WIF(bitcoinAddressParams(network)).decode(v));
    } catch {
      // Never the value: it is a private key, and what was mistyped is close to one.
      throw new Error(`${NAMES.key} must be 32 bytes of hex or a WIF key of ${network}`);
    }
  }
  try {
    utils.pubSchnorr(key); // throws for zero, or at or above the curve order
  } catch {
    throw new Error(`${NAMES.key} is not a valid secp256k1 secret key`);
  }
  return key;
}

function parseUrls(raw: string, network: BitcoinNetwork): string[] {
  const urls: string[] = [];
  for (const part of raw.split(',')) {
    if (part.trim() === '') continue;
    let url: string;
    try {
      url = normalizeEsploraUrl(part);
    } catch (e) {
      throw new Error(`${NAMES.urls}: ${(e as Error).message}`);
    }
    // Mainnet deposits are credited on what the explorer says: over plain http anyone on the path could forge one.
    if (network === 'bitcoin' && !url.startsWith('https://')) throw new Error(`${NAMES.urls}: mainnet needs https URLs`);
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

/**
 * The rail's configuration, or a throw for mainnet while MAINNET_ENABLED is
 * off, or null while it is incomplete (the network, the
 * explorer URLs and the two secrets all set): a deployment without Bitcoin
 * simply has none. What is set but wrong throws, naming the variable and never
 * its value: a typo in a limit must not become a silent default.
 */
export function bitcoinRailConfig(
  env: Record<string, string | undefined> = process.env,
  secret: (name: string) => string | undefined = secretOrUndefined,
  opts: { mainnetEnabled?: boolean } = {},
): BitcoinRailConfig | null {
  const networkName = env[NAMES.network];
  // First of all, before a secret is even fetched, let alone parsed or named in an error.
  if (networkName === 'bitcoin' && !(opts.mainnetEnabled ?? MAINNET_ENABLED)) {
    throw new MainnetRefusedError(`${NAMES.network}=bitcoin: mainnet is not enabled in this phase (the vaults, the audit and the legal items come first); use bitcoin-testnet or bitcoin-regtest`);
  }
  const urlsRaw = env[NAMES.urls];
  const seedRaw = secret(NAMES.seed);
  const keyRaw = secret(NAMES.key);
  if (!networkName || !urlsRaw || !seedRaw || !keyRaw) return null;

  if (!bitcoinNetwork(networkName)) {
    throw new Error(`${NAMES.network} must be one of ${BITCOIN_NETWORKS.map((n) => n.network).join(', ')}, not ${JSON.stringify(networkName)}`);
  }
  const network = networkName as BitcoinNetwork;
  const esploraUrls = parseUrls(urlsRaw, network);
  if (esploraUrls.length === 0) return null;

  const confirmationsRaw = env[NAMES.confirmations];
  let confirmations = DEFAULT_CONFIRMATIONS[network];
  if (confirmationsRaw !== undefined && confirmationsRaw !== '') {
    const n = strictCount(NAMES.confirmations, confirmationsRaw);
    if (n < 1n || n > 10_000n) throw new Error(`${NAMES.confirmations} must be between 1 and 10000, not ${confirmationsRaw}`);
    confirmations = Number(n);
  }

  const maxRaw = env[NAMES.maxTreasury];
  let maxTreasury: bigint | null = null;
  if (maxRaw !== undefined && maxRaw !== '') {
    maxTreasury = strictCount(NAMES.maxTreasury, maxRaw);
    if (maxTreasury < 1n) throw new Error(`${NAMES.maxTreasury} must be at least 1 satoshi, not ${maxRaw}`);
  } else if (network === 'bitcoin') {
    throw new Error(`${NAMES.maxTreasury} (in satoshis) is required on mainnet: the treasury is never held without a ceiling`);
  }

  const platformRaw = env[NAMES.maxPlatformFee];
  const maxPlatformFee = platformRaw === undefined || platformRaw === '' ? DEFAULT_MAX_PLATFORM_FEE : strictCount(NAMES.maxPlatformFee, platformRaw);
  if (maxPlatformFee > PLATFORM_FEE_LIMIT) throw new Error(`${NAMES.maxPlatformFee} must be at most ${PLATFORM_FEE_LIMIT} satoshis, not ${platformRaw}`);

  return {
    network,
    esploraUrls,
    depositSeed: parseSeed(seedRaw),
    treasuryKey: parseTreasuryKey(keyRaw, network),
    confirmations,
    maxTreasury,
    maxPlatformFee,
  };
}
