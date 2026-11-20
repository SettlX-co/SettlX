import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { EVM_CHAINS, type EvmChainEntry } from '@settlx/shared';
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
 * (default 7: Stellar Asset Contract amounts are in stroops). At start each is
 * compared with the token's own decimals, and a mismatch stops the service.
 *
 * Every other EVM chain of the registry (@settlx/shared evm-chains.ts) is
 * read the same way under its own prefix: BASE_SEPOLIA_RPC, _REGISTRY, ...,
 * _PER_MOVE, _DECIMALS, and <PREFIX>_PAYOUT_ALERT_ABOVE (Sepolia's stays
 * PAYOUT_ALERT_ABOVE). A chain is watched and signed for when its RPC is set.
 * Its <PREFIX>_COSIGNER_KEY_FILE may name the same file as Sepolia's, and must
 * hold the same key: one key co-signs on every EVM chain (the one /v1/keys
 * shows, which the runbook stamps into every chain's factory), and a chain
 * whose file holds another is refused.
 * PAYOUT_ALERT_ABOVE (required with Sepolia, above 0) is in whole tokens too.
 * At start it is compared with the net leg of a max payout (maxPayout less
 * the fee, monitor.ts checkPayout): a threshold that would miss one is paged
 * URGENT, not refused, and signing carries on.
 * At least one network (SEPOLIA_RPC or STELLAR_RPC) is required. The webhook
 * and heartbeat URLs must be absolute http(s) URLs.
 *
 * Every page is also emailed (mail.ts): ALERT_EMAIL_TO (comma-separated
 * addresses), ALERT_EMAIL_FROM and ALERT_SMTP_URL_FILE (a file holding an
 * smtp:// or smtps:// URL with its credentials) are required the same way as
 * the webhook; only COSIGNER_DEV_NO_EMAIL=1 (exactly "1") lets the service
 * start without them. MAIL_FAIL_MINUTES (default 15) is how long emails may
 * keep failing before that is paged to the webhook.
 *
 * ALERT_WEBHOOK_URL is required. Only COSIGNER_DEV_NO_WEBHOOK=1 (exactly "1")
 * lets the service start without it, printing pages to the console instead;
 * never set it on the real host. HEARTBEAT_URL, the dead-man check pinged
 * after every complete monitor pass, is required the same way: only
 * COSIGNER_DEV_NO_HEARTBEAT=1 (exactly "1") lets the service start without
 * it. MONITOR_STALL_MINUTES (default 30) is how long a watch may stay behind
 * the chain head before it pages a stall. MONITOR_POLL_FAIL_MINUTES (default
 * 5) is how long polls may keep failing (RPC errors, timeouts) before that
 * pages a stall; each failure is still logged. MONITOR_MAX_HEAD_AGE_SECS (default
 * 600, a positive whole number) is how old the chain head itself may be --
 * by its own block or ledger time, or since its number last advanced --
 * before the RPC is taken for frozen and the watch pages a stall.
 *
 * SEPOLIA_NEXT_COSIGNER / STELLAR_NEXT_COSIGNER (optional) name the
 * co-signer taking over, and SEPOLIA_NEXT_COLD / STELLAR_NEXT_COLD (optional,
 * only with the next co-signer) the cold key taking over with it. While set,
 * this co-signer also signs a ROTATION into a vault its successor co-owns
 * (owner 1 = the next co-signer, owner 2 = the cold key or the next cold
 * key), so it can empty its vaults into theirs (runbook 4.9). Never a REFILL
 * or a SPREAD. The next co-signer is never this co-signer or the cold key.
 *
 * COSIGNER_WATCH_ONLY=1 (exactly "1") is a guardian's second watcher: the
 * same monitor with no listener, no HMAC key, no signing keys and no limits.
 * A key file set there is refused, so a watcher can never sign.
 */
/** MONITOR_MAX_HEAD_AGE_SECS when unset; the monitor's own default too. */
export const DEFAULT_MAX_HEAD_AGE_SECS = 600;

const SEPOLIA = 'ethereum-sepolia';
/** Never in the environment itself: the HMAC key, every EVM chain's co-signer key, Stellar's. */
const FORBIDDEN = ['COSIGNER_HMAC_KEY', ...EVM_CHAINS.map((c) => `${c.envPrefix}_COSIGNER_KEY`), 'STELLAR_COSIGNER_SECRET'];
/** Not a signing key, but it holds the SMTP password: read from a file, like the keys, on every monitor. */
const SECRET_FILES = ['ALERT_SMTP_URL'];
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const NEXT = [...EVM_CHAINS.flatMap((c) => [`${c.envPrefix}_NEXT_COSIGNER`, `${c.envPrefix}_NEXT_COLD`]), 'STELLAR_NEXT_COSIGNER', 'STELLAR_NEXT_COLD'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  for (const k of [...FORBIDDEN, ...SECRET_FILES]) if (env[k]) throw new Error(`${k} must not be set: put the key in a file and set ${k}_FILE`);
  const watchOnly = env.COSIGNER_WATCH_ONLY === '1';
  if (watchOnly) {
    for (const k of FORBIDDEN.map((f) => `${f}_FILE`)) if (env[k]) throw new Error(`${k} must not be set on a watch-only monitor: it holds no keys`);
    for (const k of NEXT) if (env[k]) throw new Error(`${k} must not be set on a watch-only monitor: it signs nothing`);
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
  /**
   * The optional next co-signer and next cold key of one chain. `me` is this
   * co-signer's own address there, `cold` the current cold key; `parse`
   * validates one address and returns it in its canonical form.
   */
  const nextPair = (prefix: string, me: string, cold: string, parse: (k: string) => string, same: (a: string, b: string) => boolean) => {
    const [kc, kd] = [`${prefix}_NEXT_COSIGNER`, `${prefix}_NEXT_COLD`];
    if (!env[kc]) {
      if (env[kd]) throw new Error(`${kd} needs ${kc}: a next cold key alone would change nothing`);
      return { nextCosigner: undefined, nextCold: undefined };
    }
    const nextCosigner = parse(kc);
    if (same(nextCosigner, me)) throw new Error(`${kc} is this co-signer`);
    if (same(nextCosigner, cold)) throw new Error(`${kc} is the cold key`);
    const nextCold = env[kd] ? parse(kd) : undefined;
    if (nextCold !== undefined) {
      if (same(nextCold, nextCosigner)) throw new Error(`${kd} is ${kc}`);
      if (same(nextCold, me)) throw new Error(`${kd} is this co-signer`);
    }
    return { nextCosigner, nextCold };
  };
  const limits = (prefix: string, decimals: number): Limits => {
    const u = (k: string) => amount(k, decimals);
    return { perMove: u(`${prefix}_PER_MOVE`), per24h: u(`${prefix}_PER_24H`), hotCeiling: u(`${prefix}_HOT_CEILING`) };
  };

  // What only the signing co-signer has: its listener and the key the deal-engine authenticates with.
  // A monitor with nothing to watch would ping its heartbeat while watching nothing.
  const evmRpcs = EVM_CHAINS.map((c) => `${c.envPrefix}_RPC`);
  if (!evmRpcs.some((k) => env[k]) && !env.STELLAR_RPC) {
    const others = evmRpcs.filter((k) => k !== 'SEPOLIA_RPC');
    throw new Error(`at least one of SEPOLIA_RPC / STELLAR_RPC is required${others.length ? ` (or another EVM chain's: ${others.join(', ')})` : ''}`);
  }

  const signer = watchOnly ? null : (() => {
    const hmacHex = file('COSIGNER_HMAC_KEY_FILE');
    if (!/^([0-9a-fA-F]{2}){32,}$/.test(hmacHex)) throw new Error('COSIGNER_HMAC_KEY_FILE must hold at least 32 bytes of hex');
    const port = int('COSIGNER_PORT');
    return { listen: { host: need('COSIGNER_HOST'), port }, hmacKey: Buffer.from(hmacHex, 'hex') };
  })();

  /**
   * One EVM chain's block, under its registry prefix (Sepolia: SEPOLIA_*, and
   * PAYOUT_ALERT_ABOVE unprefixed, as before the registry). Its decimals are
   * checked against the token's own at start (start.ts checkDecimals).
   */
  const evmChainConfig = (chain: EvmChainEntry) => {
    const P = chain.envPrefix;
    const sepolia = chain.network === SEPOLIA;
    const alertVar = sepolia ? 'PAYOUT_ALERT_ABOVE' : `${P}_PAYOUT_ALERT_ABOVE`;
    const decimals = decimalsOf(P, 6);
    const cold = evmAddress(`${P}_COLD`);
    const signing = watchOnly ? null : (() => {
      const k = `${P}_COSIGNER_KEY_FILE`;
      let wallet: ethers.Wallet;
      try { wallet = new ethers.Wallet(file(k)); } catch (e) {
        if (e instanceof Error && e.message.startsWith(k)) throw e;
        throw new Error(`${k} does not hold a valid private key`);
      }
      const next = nextPair(P, wallet.address, cold, evmAddress, (a, b) => a.toLowerCase() === b.toLowerCase());
      return { wallet, limits: limits(P, decimals), ...next };
    })();
    return {
      network: chain.network,
      chainId: BigInt(chain.chainId),
      /** How pages, logs and start-up errors name the chain: Sepolia keeps the names guardians already know. */
      names: { label: sepolia ? 'Sepolia' : chain.label, prefix: P, alertVar },
      /** The monitor's files are <audit>.<fileTag>-cursor and -vaults: Sepolia's keep their names. */
      fileTag: sepolia ? 'sepolia' : chain.network,
      /** The widest log window asked of this chain's RPC (its registry entry). */
      span: chain.maxRange,
      /** How deep the monitor reads (its registry entry; never less than monitor.ts EVM_CONFIRMATIONS). */
      confirmations: chain.confirmations,
      rpc: need(`${P}_RPC`), registry: evmAddress(`${P}_REGISTRY`), factory: evmAddress(`${P}_FACTORY`),
      token: evmAddress(`${P}_TOKEN`), hot: evmAddress(`${P}_PAYOUT`), escrow: evmAddress(`${P}_ESCROW`),
      cold, startBlock: int(`${P}_START_BLOCK`), decimals,
      payoutAlertAbove: (() => {
        const v = amount(alertVar, decimals);
        if (v <= 0n) throw new Error(`${alertVar} must be above 0`);
        return v;
      })(),
      signing,
    };
  };
  // Every chain of the registry whose RPC is set, in registry order (Sepolia first).
  const evm = EVM_CHAINS.filter((c) => env[`${c.envPrefix}_RPC`]).map(evmChainConfig);
  const [first, ...others] = evm.filter((e) => e.signing);
  for (const e of others) {
    if (e.signing!.wallet.address !== first.signing!.wallet.address) {
      throw new Error(`${e.names.prefix}_COSIGNER_KEY_FILE holds another key than ${first.names.prefix}_COSIGNER_KEY_FILE: one co-signer key signs on every EVM chain`);
    }
  }

  const stellar = env.STELLAR_RPC ? (() => {
    const decimals = decimalsOf('STELLAR', 7);
    const cold = stellarAddress('STELLAR_COLD');
    const signing = watchOnly ? null : (() => {
      let keypair: Keypair;
      try { keypair = Keypair.fromSecret(file('STELLAR_COSIGNER_SECRET_FILE')); } catch (e) {
        if (e instanceof Error && e.message.startsWith('STELLAR_COSIGNER_SECRET_FILE')) throw e;
        throw new Error('STELLAR_COSIGNER_SECRET_FILE does not hold a valid secret key');
      }
      const next = nextPair('STELLAR', keypair.publicKey(), cold, stellarAddress, (a, b) => a === b);
      return { keypair, limits: limits('STELLAR', decimals), ...next };
    })();
    return {
      rpc: need('STELLAR_RPC'), passphrase: need('STELLAR_PASSPHRASE'), registry: stellarAddress('STELLAR_REGISTRY'),
      asset: stellarAddress('STELLAR_ASSET_CONTRACT'), hot: stellarAddress('STELLAR_HOT'), cold,
      startLedger: int('STELLAR_START_LEDGER'), decimals, signing,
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
    // Every page is emailed to SettlX too, so a move in its delay reaches a mailbox and not only a channel.
    mail: env.COSIGNER_DEV_NO_EMAIL === '1' && !env.ALERT_EMAIL_TO ? undefined : (() => {
      const to = need('ALERT_EMAIL_TO').split(',').map((a) => a.trim()).filter(Boolean);
      if (to.length === 0 || !to.every((a) => EMAIL.test(a))) throw new Error('ALERT_EMAIL_TO must be comma-separated email addresses');
      const from = need('ALERT_EMAIL_FROM');
      if (!EMAIL.test(from.replace(/^.*<([^>]+)>\s*$/, '$1'))) throw new Error('ALERT_EMAIL_FROM must be an email address');
      const smtpUrl = file('ALERT_SMTP_URL_FILE');
      let u: URL | null = null;
      try { u = new URL(smtpUrl); } catch { /* reported below */ }
      if (!u || (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') || !u.hostname) {
        throw new Error('ALERT_SMTP_URL_FILE must hold an smtp:// or smtps:// URL');
      }
      return { smtpUrl, from, to, failGraceMs: (env.MAIL_FAIL_MINUTES ? positive('MAIL_FAIL_MINUTES') : 15) * 60_000 };
    })(),
    stallMs: (env.MONITOR_STALL_MINUTES ? positive('MONITOR_STALL_MINUTES') : 30) * 60_000,
    pollFailGraceMs: (env.MONITOR_POLL_FAIL_MINUTES ? positive('MONITOR_POLL_FAIL_MINUTES') : 5) * 60_000,
    maxHeadAgeSecs: (() => {
      const v = env.MONITOR_MAX_HEAD_AGE_SECS;
      if (!v) return DEFAULT_MAX_HEAD_AGE_SECS;
      // Digits only: "10m", "1e3" or " 600" would otherwise slip through Number() as something else.
      if (!/^[1-9][0-9]*$/.test(v) || !Number.isSafeInteger(Number(v))) {
        throw new Error('MONITOR_MAX_HEAD_AGE_SECS must be a whole number of seconds, at least 1');
      }
      return Number(v);
    })(),
    evm,
    /** Sepolia's block by its own name (the same object as in `evm`), as the tests and older code read it. */
    sepolia: evm.find((e) => e.network === SEPOLIA) ?? null,
    stellar,
  };
}

export type Config = ReturnType<typeof loadConfig>;
