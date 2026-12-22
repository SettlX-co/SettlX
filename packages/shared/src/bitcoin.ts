import { keccak256, toUtf8Bytes } from 'ethers';
import { tokenUnits, type TokenUnits } from './token-units';

/**
 * Bitcoin as SecureX holds it: the BTC currency, the units of its mirror
 * token, the networks it is taken in from, and the Issuer's bucket for each.
 *
 * BTC stays BTC: the platform keeps no price for it and never converts it.
 * Its mirror on SecureX has 6 decimals like every other mirror, so one mirror
 * unit is 100 satoshis and what comes in is rounded down to 100 satoshis (the
 * rest stays with the platform, like a fee). Data and pure functions only:
 * nothing here makes Bitcoin a rail.
 */

/** A coin's own decimals: 8, one satoshi being the smallest unit. */
export const BTC_DECIMALS = 8;

/**
 * The BTC currency. It is not on the fiat currency list (fiat_currencies is
 * one bank per ISO 4217 code and wires), and it is not a Stellar-escrow
 * `Currency` (USDC | EURC): its mirror is deployed by the Bitcoin mirror
 * script and read from the deployment's environment.
 */
export const BTC = {
  code: 'BTC',
  /** Satoshis in a bitcoin: 10^8. */
  decimals: BTC_DECIMALS,
  mirrorName: 'Mirror BTC',
  /** The fiat mirrors are `m` and their code (mEUR); BTC follows. */
  mirrorSymbol: 'mBTC',
  mirrorDecimals: 6,
} as const;

/** The mirror's smallest unit in satoshis: 10^(8-6). */
export const SATOSHIS_PER_MIRROR_UNIT = 10n ** BigInt(BTC_DECIMALS - BTC.mirrorDecimals);

/**
 * Satoshis to mirror units (rounded down) and back (exact): the same
 * arithmetic every 8-decimal token gets, not a second implementation.
 */
export const BTC_UNITS: TokenUnits = tokenUnits(BTC_DECIMALS);

/**
 * One Bitcoin network SecureX can take BTC in from. `network` is the rail id
 * the way the EVM chains' ids are: stable, and never renamed once stored.
 */
export interface BitcoinNetworkEntry {
  /** The rail id. */
  network: string;
  label: string;
  /** A test network: nothing on it is worth money. */
  testnet: boolean;
  /** The genesis block's hash (display byte order, as `getblockhash 0` answers): it names the chain, whatever its name. */
  genesisHash: string;
}

export const BITCOIN_NETWORKS = [
  {
    network: 'bitcoin', label: 'Bitcoin', testnet: false,
    genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  },
  {
    // Testnet3, by its genesis block: testnet4 and signet are other chains with the same address prefix.
    network: 'bitcoin-testnet', label: 'Bitcoin Testnet3', testnet: true,
    genesisHash: '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943',
  },
  {
    network: 'bitcoin-regtest', label: 'Bitcoin Regtest', testnet: true,
    genesisHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  },
] as const satisfies readonly BitcoinNetworkEntry[];

export type BitcoinNetwork = (typeof BITCOIN_NETWORKS)[number]['network'];

export function bitcoinNetwork(network: string): BitcoinNetworkEntry | undefined {
  return BITCOIN_NETWORKS.find((n) => n.network === network);
}

/**
 * The Issuer's bucket for a Bitcoin network: the network's name and its
 * genesis block's hash, so a regtest chain and the testnet never share a
 * backing bucket, and a chain that took a name it does not own would not
 * share the real one's. As Stellar's (the passphrase) and the EVM chains'
 * (the chain id) it is an opaque bytes32 to the Issuer.
 */
export function bitcoinOriginId(network: string, genesisHash: string): string {
  if (!network || /\s/.test(network)) throw new Error(`${JSON.stringify(network)} is not a Bitcoin network name`);
  if (!/^[0-9a-fA-F]{64}$/.test(genesisHash)) throw new Error(`a genesis block hash is 32 bytes of hex, not ${JSON.stringify(genesisHash)}`);
  return keccak256(toUtf8Bytes(`bitcoin:${network}:${genesisHash.toLowerCase()}`));
}
