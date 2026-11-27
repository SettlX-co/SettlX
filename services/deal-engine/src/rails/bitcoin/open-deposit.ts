import { bitcoinNetwork, bitcoinOriginId, BTC_UNITS } from '@settlx/shared';
import type { BitcoinRailConfig } from './config';
import { depositAddress } from './derive';
import { bip21, btcDepositSats, btcDepositSplit, type BtcDepositSplit } from './fees';

/**
 * Opening a Bitcoin deposit: its own Taproot address (D5), reserved before it
 * is shown to anyone, and the BIP-21 request for the amount to send.
 *
 * The address is derived from the deposit's id (derive.ts) into 2^31 indexes,
 * so two deposits WILL draw the same index at production volume (about 233
 * pairs at one million deposits). The reservation is a row in
 * bitcoin_deposit_addresses whose address is UNIQUE and whose (network,
 * index) is UNIQUE; when either is another deposit's, the next attempt is
 * drawn (`depositAddress(cfg, id, attempt + 1)`), up to MAX_ADDRESS_ATTEMPTS,
 * and then it fails loudly: an address is never shared. The attempt is
 * stored, so the key that spends the deposit is re-derived from the row.
 *
 * Task 6's adapter wraps this as `openDeposit`: `account` is what the routes
 * store as the deposit's account reference (the address), `origin` the
 * Issuer's bucket for the network.
 */

/** Draws before giving up. Eight independent misses in a space of 2^31 means something else is wrong. */
export const MAX_ADDRESS_ATTEMPTS = 8;

export interface DepositAddressRow { depositId: string; network: string; address: string; index: number; attempt: number }

export interface DepositAddressStore {
  /**
   * Insert the reservation. 'reserved' when it is in; 'taken' when the address
   * or the (network, index) is another deposit's; the row already recorded
   * when this deposit has one (opened twice).
   */
  reserve(row: DepositAddressRow): Promise<'reserved' | 'taken' | DepositAddressRow>;
}

export interface OpenBitcoinDepositDeps {
  cfg: Pick<BitcoinRailConfig, 'network' | 'depositSeed' | 'confirmations'>;
  addresses: DepositAddressStore;
}

/**
 * What to ask for: `gross`, the mirror units the customer says they will
 * send (the account route), or `net`, the mirror units that must land (the
 * deal route); neither for an open request with no amount.
 */
export interface OpenBitcoinDepositInput { depositId: string; gross?: bigint; net?: bigint }

export interface OpenedBitcoinDeposit {
  /** The address, as the routes store a deposit's account. */
  account: string;
  address: string;
  origin: string;
  index: number;
  attempt: number;
  /** How deep a payment must be before it is credited (D6). */
  confirmations: number;
  /** `bitcoin:<address>?amount=<BTC>`, or the address alone with no amount. */
  bip21: string;
  /** What to send, in satoshis; null with no amount. */
  sats: bigint | null;
  /** What that payment is credited as, in mirror units; null with no amount. */
  quote: Omit<BtcDepositSplit, 'sats'> | null;
}

export async function openBitcoinDeposit(d: OpenBitcoinDepositDeps, input: OpenBitcoinDepositInput): Promise<OpenedBitcoinDeposit> {
  const { cfg } = d;
  const entry = bitcoinNetwork(cfg.network);
  if (!entry) throw new Error(`${JSON.stringify(cfg.network)} is not a Bitcoin network`);
  if (input.gross !== undefined && input.net !== undefined) throw new Error('a deposit asks for either what to send or what must land, not both');
  const asked = input.gross ?? input.net;
  if (asked !== undefined && asked <= 0n) throw new Error('a deposit must be for more than zero');
  const sats = input.gross !== undefined ? BTC_UNITS.toToken(input.gross) : input.net !== undefined ? btcDepositSats(input.net) : null;

  let reserved: DepositAddressRow | null = null;
  for (let attempt = 0; attempt < MAX_ADDRESS_ATTEMPTS && !reserved; attempt++) {
    const { address, index } = depositAddress(cfg as BitcoinRailConfig, input.depositId, attempt);
    const row = { depositId: input.depositId, network: cfg.network, address, index, attempt };
    const r = await d.addresses.reserve(row);
    if (r === 'reserved') reserved = row;
    else if (r !== 'taken') {
      // Opened before: the recorded address must be the one its index and attempt derive, or the key would not spend it.
      const again = depositAddress(cfg as BitcoinRailConfig, input.depositId, r.attempt);
      if (r.network !== cfg.network || again.address !== r.address || again.index !== r.index) {
        throw new Error(`deposit ${input.depositId}: its recorded address does not re-derive from its index and attempt`);
      }
      reserved = r;
    }
  }
  if (!reserved) {
    throw new Error(`deposit ${input.depositId}: every address drawn in ${MAX_ADDRESS_ATTEMPTS} attempts is already another deposit's; refusing to share one`);
  }

  const split = sats === null ? null : btcDepositSplit(sats);
  return {
    account: reserved.address,
    address: reserved.address,
    origin: bitcoinOriginId(cfg.network, entry.genesisHash),
    index: reserved.index,
    attempt: reserved.attempt,
    confirmations: cfg.confirmations,
    bip21: bip21(cfg.network, reserved.address, sats),
    sats,
    quote: split && { gross: split.gross, fee: split.fee, net: split.net },
  };
}
