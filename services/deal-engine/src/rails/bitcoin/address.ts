import { Address, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { bitcoinNetwork, BITCOIN_NETWORKS } from '@settlx/shared';

/**
 * What an address of each Bitcoin network is made of: the bech32 human-readable
 * part, and the base58 version bytes of a pay-to-pubkey-hash, a pay-to-script-hash
 * and a WIF key. `@settlx/shared` knows the networks' names and genesis blocks;
 * the encoding facts live here, with the code that encodes.
 *
 * Testnet and regtest share every base58 version byte and differ only in the
 * bech32 prefix, so a base58 test address cannot be told to be one or the other.
 */
export interface BitcoinAddressParams {
  /** The bech32 / bech32m human-readable part. */
  bech32: string;
  pubKeyHash: number;
  scriptHash: number;
  /** The WIF version byte. */
  wif: number;
}

const PARAMS: Record<string, BitcoinAddressParams> = {
  bitcoin: NETWORK,
  'bitcoin-testnet': TEST_NETWORK,
  'bitcoin-regtest': { ...TEST_NETWORK, bech32: 'bcrt' },
};

/** The address parameters of a Bitcoin network; a throw for a name that is not one. */
export function bitcoinAddressParams(network: string): BitcoinAddressParams {
  const p = PARAMS[network];
  if (!p || !bitcoinNetwork(network)) throw new Error(`${JSON.stringify(network)} is not a Bitcoin network`);
  return p;
}

/** A bech32 address is at most 90 characters by BIP-173; every standard payee here fits in 74 (a 32-byte witness program on `bcrt`). */
const MAX_LENGTH = 74;
const MIN_LENGTH = 14;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const BECH32_HRP = /^(bcrt|bc|tb)1/i;

function label(network: string): string {
  return bitcoinNetwork(network)?.label ?? network;
}

/** The network whose bech32 prefix this is. */
function networkOfHrp(hrp: string): string {
  return BITCOIN_NETWORKS.find((n) => PARAMS[n.network].bech32 === hrp)!.network;
}

/** The message for an address that belongs to a different Bitcoin network. */
function wrongNetwork(actual: string, expected: string): string {
  return `This is a ${label(actual)} address, not a ${label(expected)} address.`;
}

/**
 * Null when `s` is an address `network` can pay: bech32 (version 0: P2WPKH,
 * P2WSH) and bech32m (version 1: P2TR) by the network's human-readable part,
 * and base58 (P2PKH, P2SH). Otherwise a message that says what is wrong, for
 * a person to read.
 *
 * Refused on purpose: an address of another network (mainnet on a test
 * network and the reverse), a witness version this platform does not pay (a
 * future version, whose outputs nothing defines yet), the pay-to-anchor
 * output (anyone can spend it), mixed case, and any whitespace around it. An
 * all-uppercase bech32 address is valid (BIP-173) and accepted.
 */
export function validateBitcoinAddress(network: string, s: string): string | null {
  if (!bitcoinNetwork(network)) return `${JSON.stringify(network)} is not a Bitcoin network.`;
  const params = bitcoinAddressParams(network);
  if (typeof s !== 'string') return 'A Bitcoin address is required (a string).';
  if (s.length === 0) return 'The Bitcoin address is empty.';
  if (/\s/.test(s)) return 'A Bitcoin address has no spaces or other whitespace.';
  if (s.length > MAX_LENGTH) return `That is too long for a Bitcoin address (${s.length} characters, at most ${MAX_LENGTH}).`;
  if (s.length < MIN_LENGTH) return `That is too short to be a Bitcoin address (${s.length} characters, at least ${MIN_LENGTH}).`;

  const hrp = BECH32_HRP.exec(s)?.[1]?.toLowerCase();
  if (hrp) return validateBech32(network, params, s, hrp);
  if (!BASE58.test(s)) return 'That is not a Bitcoin address: it has a character that is neither bech32 nor base58.';
  return validateBase58(network, params, s);
}

function validateBech32(network: string, params: BitcoinAddressParams, s: string, hrp: string): string | null {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return 'A bech32 address is all lower case or all upper case, not mixed.';
  if (hrp !== params.bech32) return wrongNetwork(networkOfHrp(hrp), network);
  let decoded: ReturnType<ReturnType<typeof Address>['decode']>;
  try {
    decoded = Address(params).decode(s);
  } catch (e) {
    const m = e instanceof Error ? e.message : '';
    if (/checksum/i.test(m)) return 'The address checksum is wrong: it was mistyped or cut short.';
    if (/wrong version/i.test(m)) return 'The address is encoded wrongly for its witness version (bech32 for version 0, bech32m for version 1 and later).';
    if (/Unknown witness program/i.test(m)) return 'That witness version or program is not a payee this platform sends to.';
    return `That is not a valid Bitcoin address (${m || 'it does not decode'}).`;
  }
  return payeeTypeError(decoded.type);
}

function validateBase58(network: string, params: BitcoinAddressParams, s: string): string | null {
  try {
    return payeeTypeError(Address(params).decode(s).type);
  } catch (e) {
    const m = e instanceof Error ? e.message : '';
    if (/checksum/i.test(m)) return 'The address checksum is wrong: it was mistyped or cut short.';
    if (/Invalid address prefix/i.test(m)) {
      // A version byte of another network: say which, where it can be told.
      const mainnet = network !== 'bitcoin';
      const other = mainnet ? PARAMS.bitcoin : PARAMS['bitcoin-testnet'];
      try {
        Address(other).decode(s);
        return mainnet
          ? wrongNetwork('bitcoin', network)
          : `This is a test network address (Bitcoin Testnet3 or Bitcoin Regtest), not a ${label(network)} address.`;
      } catch { /* not any network's */ }
      return 'That is not an address of any Bitcoin network (an unknown version byte).';
    }
    return `That is not a valid Bitcoin address (${m || 'it does not decode'}).`;
  }
}

/** Only the standard payees: the pay-to-anchor output is anyone-can-spend, so it is nobody's address. */
function payeeTypeError(type: string): string | null {
  if (type === 'p2a') return 'That is the pay-to-anchor output, which anyone can spend: it is not a payee.';
  if (['wpkh', 'wsh', 'tr', 'pkh', 'sh'].includes(type)) return null;
  return 'That is not a payee type this platform sends to.';
}
