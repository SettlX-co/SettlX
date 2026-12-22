import { ethers } from 'ethers';
import { Alarms } from './alarms';
import { bitcoinRailConfig, MainnetRefusedError, missingBitcoinSettings } from './config';
import { depositAddress } from './derive';
import type { DepositAddressRow } from './open-deposit';
import { BTC_MIRROR_DECIMALS, BTC_MIRROR_TOKEN_ENV } from './mirror';
import { holdBitcoinRail } from './hold';
import { bitcoinRuntime, type BitcoinRuntime } from './tick';

/**
 * Whether the Bitcoin rail may run: asked before the engine listens, and again
 * every pass until it may. Three things keep it off, each said at error level
 * and again every ALERT_MIN_INTERVAL_MS while it lasts, since a rail that is
 * off watches no deposit and pays nobody:
 *
 *   - its settings: RAILS_BITCOIN_NETWORK is set and something it needs is not
 *     (one secret the key manager did not give at a restart is enough), or a
 *     value is wrong;
 *   - its mirror: SECUREX_BTC_TOKEN does not answer, does not carry the mBTC
 *     decimals, or does not let the Issuer mint: a deposit would be taken on
 *     Bitcoin and never credited;
 *   - its seed: the newest deposit address on record does not derive from
 *     RAILS_BITCOIN_DEPOSIT_SEED. Another seed cannot spend the deposits there
 *     are, and must not open new ones beside them.
 *
 * While it is off it is not configured for the rest of the engine (hold.ts):
 * BTC is offered to nobody, a BTC deal is left alone (CurrencyTokenMissingError,
 * its addresses kept open), and the other rails run as ever. RAILS_BITCOIN_NETWORK
 * =bitcoin is the exception: mainnet in this phase stops the engine itself.
 */

export interface MirrorReads { decimals(token: string): Promise<number>; issuerMints(token: string): Promise<boolean> }

export interface BitcoinBootDeps {
  env?: Record<string, string | undefined>;
  secret?: (name: string) => string | undefined;
  /** Ask the key manager again for a secret it did not give (secrets.ts refetchSecret). */
  refetch: (name: string) => Promise<unknown>;
  mirror: MirrorReads;
  /** The newest deposit address reserved on a network; null when none is. */
  newestAddress: (network: string) => Promise<DepositAddressRow | null>;
  log: (msg: string, detail?: unknown) => void;
  alert: (msg: string, detail?: unknown) => void;
  now?: () => number;
}

/** A rail that is off is asked about again this often: a key manager or a node that is down is not asked every pass. */
export const RECHECK_EVERY_MS = 60_000;
/** The reads of one check, together: an engine about to listen does not wait longer on a node that hangs. */
export const CHECK_TIMEOUT_MS = 10_000;

const SECRETS = ['RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY'];

export class BitcoinGate {
  private ready: BitcoinRuntime | null = null;
  private off = false;
  private checkedAt: number | null = null;
  private readonly alarms: Alarms;
  private readonly now: () => number;

  constructor(private readonly d: BitcoinBootDeps) {
    this.now = d.now ?? Date.now;
    this.alarms = new Alarms(this.now);
  }

  /**
   * The rail as it may run now, or null. Throws for mainnet alone, and only the
   * first call can meet that: it is made before the engine listens.
   */
  async current(): Promise<BitcoinRuntime | null> {
    if (this.ready || this.off) return this.ready;
    if (this.checkedAt !== null && this.now() - this.checkedAt < RECHECK_EVERY_MS) return null;
    const first = this.checkedAt === null;
    this.checkedAt = this.now();
    const env = this.d.env ?? process.env;
    if (!env.RAILS_BITCOIN_NETWORK) { this.off = true; return null; }
    let why: string;
    try {
      const rt = await this.check(env);
      holdBitcoinRail(null);
      this.ready = rt;
      if (!first) this.d.alert(`bitcoin ${rt.cfg.network}: the rail is on again: deposits are watched and payouts go out`);
      return rt;
    } catch (e) {
      if (e instanceof MainnetRefusedError) throw e;
      why = (e as Error)?.message ?? String(e);
    }
    holdBitcoinRail(why);
    if (this.alarms.should('off')) {
      this.d.alert(`bitcoin: THE RAIL IS OFF: ${why}. No Bitcoin deposit is watched and no Bitcoin payout goes out; the other rails run. Asked again every ${RECHECK_EVERY_MS / 1000} s`);
    }
    return null;
  }

  private async check(env: Record<string, string | undefined>): Promise<BitcoinRuntime> {
    // Mainnet first, before anything else is asked or said.
    bitcoinRailConfig(env, this.d.secret);
    for (const name of missingBitcoinSettings(env, this.d.secret)) if (SECRETS.includes(name)) await this.d.refetch(name).catch(() => undefined);
    const missing = missingBitcoinSettings(env, this.d.secret);
    if (!env[BTC_MIRROR_TOKEN_ENV] && missing.length) missing.push(BTC_MIRROR_TOKEN_ENV);
    if (missing.length) throw new Error(`RAILS_BITCOIN_NETWORK is set and ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not (a secret the key manager did not give reads as not set)`);
    const rt = bitcoinRuntime(env, this.d.secret);
    if (!rt) throw new Error('its settings are not complete');
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.checkFacts(rt),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`its checks did not end in ${CHECK_TIMEOUT_MS / 1000} s`)), CHECK_TIMEOUT_MS); }),
      ]);
    } finally { clearTimeout(timer); }
    return rt;
  }

  private async checkFacts({ cfg, mirrorToken }: BitcoinRuntime): Promise<void> {
    const named = `${BTC_MIRROR_TOKEN_ENV} ${mirrorToken}`;
    const read = async <T>(what: string, ask: () => Promise<T>): Promise<T> => {
      try { return await ask(); } catch (e) {
        throw new Error(`${named}: ${what} could not be read (no such contract, or SecureX does not answer): ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    };
    const decimals = await read('its decimals', () => this.d.mirror.decimals(mirrorToken));
    if (decimals !== BTC_MIRROR_DECIMALS) throw new Error(`${named} carries ${decimals} decimals, not ${BTC_MIRROR_DECIMALS}: it is not the mBTC mirror`);
    if (!(await read('who mints it', () => this.d.mirror.issuerMints(mirrorToken)))) {
      throw new Error(`${named}: the Issuer cannot mint it (no MINTER_ROLE): it is not the mirror btc:token deployed for this Issuer`);
    }
    const newest = await this.d.newestAddress(cfg.network);
    if (!newest) return;
    const derived = depositAddress(cfg, newest.depositId, newest.attempt);
    if (derived.address !== newest.address || derived.index !== newest.index) {
      throw new Error(`RAILS_BITCOIN_DEPOSIT_SEED is not the seed the deposit addresses on record were opened under (the newest, of deposit ${newest.depositId}, does not derive from it): it could spend none of them`);
    }
  }
}

/** The two reads of the mirror, on SecureX. */
export function mirrorReads(provider: () => ethers.Provider, issuer: () => string | undefined): MirrorReads {
  const at = (token: string) => new ethers.Contract(token, [
    'function decimals() view returns (uint8)', 'function MINTER_ROLE() view returns (bytes32)', 'function hasRole(bytes32 role, address who) view returns (bool)',
  ], provider());
  return {
    decimals: async (token) => Number(await at(token).decimals()),
    issuerMints: async (token) => {
      const who = issuer();
      if (!who) throw new Error('SECUREX_ISSUER is not set');
      const c = at(token);
      return Boolean(await c.hasRole(await c.MINTER_ROLE(), who));
    },
  };
}
