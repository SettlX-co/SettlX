import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import type { Limits } from './policy';

/**
 * Everything comes from this host's own environment file
 * (/etc/settlx-cosigner/env, mode 0600, owned by the service user) -- never
 * the deal-engine's. Key material is read from files named by *_FILE
 * variables, never from the environment, so it does not appear in
 * /proc/<pid>/environ; a key put straight into the environment is refused.
 * Errors name the variable, never the content.
 *
 * Limits are written in whole tokens and converted to each network's token
 * units: SEPOLIA_DECIMALS (default 6, test USDC) and STELLAR_DECIMALS
 * (default 7: Stellar Asset Contract amounts are in stroops).
 * PAYOUT_ALERT_ABOVE (required with Sepolia, above 0) is in whole tokens too;
 * at start it must also be below the payout's maxPayout (main.ts).
 * At least one network (SEPOLIA_RPC or STELLAR_RPC) is required. The webhook
 * and heartbeat URLs must be absolute http(s) URLs.
 *
 * ALERT_WEBHOOK_URL is required. Only COSIGNER_DEV_NO_WEBHOOK=1 (exactly "1")
 * lets the service start without it, printing pages to the console instead;
 * never set it on the real host. HEARTBEAT_URL, the dead-man check pinged
 * after every complete monitor pass, is required the same way: only
 * COSIGNER_DEV_NO_HEARTBEAT=1 (exactly "1") lets the service start without
 * it. MONITOR_STALL_MINUTES (default 30) is how long a watch may stay behind
 * the chain head before it pages a stall.
 *
 * COSIGNER_WATCH_ONLY=1 (exactly "1") is a guardian's second watcher: the
 * same monitor with no listener, no HMAC key, no signing keys and no limits.
 * A key file set there is refused, so a watcher can never sign.
 */
const FORBIDDEN = ['COSIGNER_HMAC_KEY', 'SEPOLIA_COSIGNER_KEY', 'STELLAR_COSIGNER_SECRET'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  for (const k of FORBIDDEN) if (env[k]) throw new Error(`${k} must not be set: put the key in a file and set ${k}_FILE`);
  const watchOnly = env.COSIGNER_WATCH_ONLY === '1';
  if (watchOnly) {
    for (const k of FORBIDDEN.map((f) => `${f}_FILE`)) if (env[k]) throw new Error(`${k} must not be set on a watch-only monitor: it holds no keys`);
  }
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const file = (k: string) => {
    const path = need(k);
    try { return readFileSync(path, 'utf8').trim(); } catch (e) {
      throw new Error(`${k}: cannot read the key file${e instanceof Error && 'code' in e ? ` (${(e as NodeJS.ErrnoException).code})` : ''}`);
    }
  };
  const int = (k: string) => { const n = Number(need(k)); if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${k} must be a whole number`); return n; };
  const positive = (k: string) => { const n = int(k); if (n === 0) throw new Error(`${k} must be at least 1`); return n; };
  const evmAddress = (k: string) => { const v = need(k); try { return ethers.getAddress(v); } catch { throw new Error(`${k} is not an EVM address`); } };
  const stellarAddress = (k: string) => {
    const v = need(k);
    if (!StrKey.isValidEd25519PublicKey(v) && !StrKey.isValidContract(v)) throw new Error(`${k} is not a Stellar address`);
    return v;
  };
  const decimalsOf = (prefix: string, fallback: number) => (env[`${prefix}_DECIMALS`] ? int(`${prefix}_DECIMALS`) : fallback);
  const amount = (k: string, decimals: number) => {
    const v = need(k);
    try { return ethers.parseUnits(v, decimals); } catch { throw new Error(`${k} is not an amount`); }
  };
  const url = (k: string) => {
    const v = need(k);
    let u: URL | null = null;
    try { u = new URL(v); } catch { /* reported below */ }
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) throw new Error(`${k} must be an absolute http(s) URL`);
    return v;
  };
  const limits = (prefix: string, decimals: number): Limits => {
    const u = (k: string) => amount(k, decimals);
    return { perMove: u(`${prefix}_PER_MOVE`), per24h: u(`${prefix}_PER_24H`), hotCeiling: u(`${prefix}_HOT_CEILING`) };
  };

  // What only the signing co-signer has: its listener and the key the deal-engine authenticates with.
  // A monitor with nothing to watch would ping its heartbeat while watching nothing.
  if (!env.SEPOLIA_RPC && !env.STELLAR_RPC) throw new Error('at least one of SEPOLIA_RPC / STELLAR_RPC is required');

  const signer = watchOnly ? null : (() => {
    const hmacHex = file('COSIGNER_HMAC_KEY_FILE');
    if (!/^([0-9a-fA-F]{2}){32,}$/.test(hmacHex)) throw new Error('COSIGNER_HMAC_KEY_FILE must hold at least 32 bytes of hex');
    const port = int('COSIGNER_PORT');
    return { listen: { host: need('COSIGNER_HOST'), port }, hmacKey: Buffer.from(hmacHex, 'hex') };
  })();

  const sepolia = env.SEPOLIA_RPC ? (() => {
    const decimals = decimalsOf('SEPOLIA', 6);
    const signing = watchOnly ? null : (() => {
      let wallet: ethers.Wallet;
      try { wallet = new ethers.Wallet(file('SEPOLIA_COSIGNER_KEY_FILE')); } catch (e) {
        if (e instanceof Error && e.message.startsWith('SEPOLIA_COSIGNER_KEY_FILE')) throw e;
        throw new Error('SEPOLIA_COSIGNER_KEY_FILE does not hold a valid private key');
      }
      return { wallet, limits: limits('SEPOLIA', decimals) };
    })();
    return {
      rpc: need('SEPOLIA_RPC'), registry: evmAddress('SEPOLIA_REGISTRY'), factory: evmAddress('SEPOLIA_FACTORY'),
      token: evmAddress('SEPOLIA_TOKEN'), hot: evmAddress('SEPOLIA_PAYOUT'), escrow: evmAddress('SEPOLIA_ESCROW'),
      cold: evmAddress('SEPOLIA_COLD'), startBlock: int('SEPOLIA_START_BLOCK'),
      payoutAlertAbove: (() => {
        const v = amount('PAYOUT_ALERT_ABOVE', decimals);
        if (v <= 0n) throw new Error('PAYOUT_ALERT_ABOVE must be above 0');
        return v;
      })(),
      signing,
    };
  })() : null;

  const stellar = env.STELLAR_RPC ? (() => {
    const signing = watchOnly ? null : (() => {
      let keypair: Keypair;
      try { keypair = Keypair.fromSecret(file('STELLAR_COSIGNER_SECRET_FILE')); } catch (e) {
        if (e instanceof Error && e.message.startsWith('STELLAR_COSIGNER_SECRET_FILE')) throw e;
        throw new Error('STELLAR_COSIGNER_SECRET_FILE does not hold a valid secret key');
      }
      return { keypair, limits: limits('STELLAR', decimalsOf('STELLAR', 7)) };
    })();
    return {
      rpc: need('STELLAR_RPC'), passphrase: need('STELLAR_PASSPHRASE'), registry: stellarAddress('STELLAR_REGISTRY'),
      asset: stellarAddress('STELLAR_ASSET_CONTRACT'), hot: stellarAddress('STELLAR_HOT'), cold: stellarAddress('STELLAR_COLD'),
      startLedger: int('STELLAR_START_LEDGER'), signing,
    };
  })() : null;

  return {
    watchOnly,
    signer,
    auditPath: need('COSIGNER_AUDIT_PATH'),
    // The monitor exists to page someone: without a webhook it would only write to a log nobody reads.
    webhook: env.COSIGNER_DEV_NO_WEBHOOK === '1' && !env.ALERT_WEBHOOK_URL ? undefined : url('ALERT_WEBHOOK_URL'),
    // A monitor that has died pages nobody; the dead-man check pages when these pings stop.
    heartbeat: env.COSIGNER_DEV_NO_HEARTBEAT === '1' && !env.HEARTBEAT_URL ? undefined : url('HEARTBEAT_URL'),
    stallMs: (env.MONITOR_STALL_MINUTES ? positive('MONITOR_STALL_MINUTES') : 30) * 60_000,
    sepolia,
    stellar,
  };
}

export type Config = ReturnType<typeof loadConfig>;
