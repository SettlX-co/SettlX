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
 *
 * ALERT_WEBHOOK_URL is required. Only COSIGNER_DEV_NO_WEBHOOK=1 (exactly "1")
 * lets the service start without it, printing pages to the console instead;
 * never set it on the real host. MONITOR_STALL_MINUTES (default 30) is how
 * long a watch may stay behind the chain head before it pages a stall.
 */
const FORBIDDEN = ['COSIGNER_HMAC_KEY', 'SEPOLIA_COSIGNER_KEY', 'STELLAR_COSIGNER_SECRET'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  for (const k of FORBIDDEN) if (env[k]) throw new Error(`${k} must not be set: put the key in a file and set ${k}_FILE`);
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const file = (k: string) => {
    const path = need(k);
    try { return readFileSync(path, 'utf8').trim(); } catch (e) {
      throw new Error(`${k}: cannot read the key file${e instanceof Error && 'code' in e ? ` (${(e as NodeJS.ErrnoException).code})` : ''}`);
    }
  };
  const int = (k: string) => { const n = Number(need(k)); if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${k} must be a whole number`); return n; };
  const positive = (k: string) => { const n = int(k); if (n === 0) throw new Error(`${k} must be at least 1`); return n; };
  const evmAddress = (k: string) => { try { return ethers.getAddress(need(k)); } catch { throw new Error(`${k} is not an EVM address`); } };
  const stellarAddress = (k: string) => {
    const v = need(k);
    if (!StrKey.isValidEd25519PublicKey(v) && !StrKey.isValidContract(v)) throw new Error(`${k} is not a Stellar address`);
    return v;
  };
  const limits = (prefix: string, decimalsDefault: number): Limits => {
    const decimals = env[`${prefix}_DECIMALS`] ? int(`${prefix}_DECIMALS`) : decimalsDefault;
    const u = (k: string) => { try { return ethers.parseUnits(need(k), decimals); } catch { throw new Error(`${k} is not an amount`); } };
    return { perMove: u(`${prefix}_PER_MOVE`), per24h: u(`${prefix}_PER_24H`), hotCeiling: u(`${prefix}_HOT_CEILING`) };
  };

  const hmacHex = file('COSIGNER_HMAC_KEY_FILE');
  if (!/^([0-9a-fA-F]{2}){32,}$/.test(hmacHex)) throw new Error('COSIGNER_HMAC_KEY_FILE must hold at least 32 bytes of hex');

  const sepolia = env.SEPOLIA_RPC ? (() => {
    let wallet: ethers.Wallet;
    try { wallet = new ethers.Wallet(file('SEPOLIA_COSIGNER_KEY_FILE')); } catch (e) {
      if (e instanceof Error && e.message.startsWith('SEPOLIA_COSIGNER_KEY_FILE')) throw e;
      throw new Error('SEPOLIA_COSIGNER_KEY_FILE does not hold a valid private key');
    }
    return {
      rpc: need('SEPOLIA_RPC'), registry: evmAddress('SEPOLIA_REGISTRY'), factory: evmAddress('SEPOLIA_FACTORY'),
      token: evmAddress('SEPOLIA_TOKEN'), hot: evmAddress('SEPOLIA_PAYOUT'), cold: evmAddress('SEPOLIA_COLD'),
      startBlock: int('SEPOLIA_START_BLOCK'), wallet, limits: limits('SEPOLIA', 6),
    };
  })() : null;

  const stellar = env.STELLAR_RPC ? (() => {
    let keypair: Keypair;
    try { keypair = Keypair.fromSecret(file('STELLAR_COSIGNER_SECRET_FILE')); } catch (e) {
      if (e instanceof Error && e.message.startsWith('STELLAR_COSIGNER_SECRET_FILE')) throw e;
      throw new Error('STELLAR_COSIGNER_SECRET_FILE does not hold a valid secret key');
    }
    return {
      rpc: need('STELLAR_RPC'), passphrase: need('STELLAR_PASSPHRASE'), registry: stellarAddress('STELLAR_REGISTRY'),
      asset: stellarAddress('STELLAR_ASSET_CONTRACT'), hot: stellarAddress('STELLAR_HOT'), cold: stellarAddress('STELLAR_COLD'),
      startLedger: int('STELLAR_START_LEDGER'), keypair, limits: limits('STELLAR', 7),
    };
  })() : null;

  const port = int('COSIGNER_PORT');
  return {
    listen: { host: need('COSIGNER_HOST'), port },
    hmacKey: Buffer.from(hmacHex, 'hex'),
    auditPath: need('COSIGNER_AUDIT_PATH'),
    // The monitor exists to page someone: without a webhook it would only write to a log nobody reads.
    webhook: env.COSIGNER_DEV_NO_WEBHOOK === '1' && !env.ALERT_WEBHOOK_URL ? undefined : need('ALERT_WEBHOOK_URL'),
    stallMs: (env.MONITOR_STALL_MINUTES ? positive('MONITOR_STALL_MINUTES') : 30) * 60_000,
    sepolia,
    stellar,
  };
}

export type Config = ReturnType<typeof loadConfig>;
