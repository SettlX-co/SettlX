import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { loadConfig } from './config';

const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
const file = (name: string, content: string) => { const p = join(dir, name); writeFileSync(p, content); return p; };
const evmKey = ethers.Wallet.createRandom();
const xlmKey = Keypair.random();
const hmac = file('hmac', 'ab'.repeat(32) + '\n');
const addr = () => ethers.Wallet.createRandom().address;
const C = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

const env = (p: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  COSIGNER_HOST: '127.0.0.1', COSIGNER_PORT: '8787', COSIGNER_HMAC_KEY_FILE: hmac, COSIGNER_AUDIT_PATH: join(dir, 'audit.jsonl'),
  ALERT_WEBHOOK_URL: 'https://hooks.invalid/x', HEARTBEAT_URL: 'https://hc.invalid/ping/x',
  ALERT_EMAIL_TO: 'custody@settlx.invalid, ops@settlx.invalid', ALERT_EMAIL_FROM: 'SettlX co-signer <cosigner@settlx.invalid>',
  ALERT_SMTP_URL_FILE: file('smtp', 'smtps://user:pass@smtp.invalid:465\n'),
  SEPOLIA_RPC: 'http://sepolia.invalid', SEPOLIA_REGISTRY: addr(), SEPOLIA_FACTORY: addr(), SEPOLIA_TOKEN: addr(),
  SEPOLIA_PAYOUT: addr(), SEPOLIA_ESCROW: addr(), SEPOLIA_COLD: addr(), SEPOLIA_START_BLOCK: '10', PAYOUT_ALERT_ABOVE: '25000',
  SEPOLIA_COSIGNER_KEY_FILE: file('evm', evmKey.privateKey + '\n'),
  SEPOLIA_PER_MOVE: '500000', SEPOLIA_PER_24H: '1000000', SEPOLIA_HOT_CEILING: '500000',
  STELLAR_RPC: 'http://stellar.invalid', STELLAR_PASSPHRASE: 'Test SDF Network ; September 2015',
  STELLAR_REGISTRY: C(1), STELLAR_ASSET_CONTRACT: C(2), STELLAR_HOT: Keypair.random().publicKey(), STELLAR_COLD: Keypair.random().publicKey(),
  STELLAR_START_LEDGER: '20', STELLAR_COSIGNER_SECRET_FILE: file('xlm', xlmKey.secret()),
  STELLAR_PER_MOVE: '500000', STELLAR_PER_24H: '1000000', STELLAR_HOT_CEILING: '500000',
  ...p,
});

test('keys are read from the files the environment names', () => {
  const c = loadConfig(env());
  expect(c.signer!.hmacKey).toEqual(Buffer.from('ab'.repeat(32), 'hex'));
  expect(c.sepolia!.signing!.wallet.address).toBe(evmKey.address);
  expect(c.stellar!.signing!.keypair.publicKey()).toBe(xlmKey.publicKey());
});

test('limits are in each network\'s token units: 6 decimals on Sepolia, 7 (stroops) on Stellar', () => {
  const c = loadConfig(env());
  expect(c.sepolia!.signing!.limits.perMove).toBe(500_000n * 10n ** 6n);
  expect(c.stellar!.signing!.limits.perMove).toBe(500_000n * 10n ** 7n);
  expect(loadConfig(env({ SEPOLIA_DECIMALS: '18' })).sepolia!.signing!.limits.per24h).toBe(1_000_000n * 10n ** 18n);
  // What the start compares with the token's own decimals, watch-only included.
  expect([c.sepolia!.decimals, c.stellar!.decimals]).toEqual([6, 7]);
  expect(loadConfig(env({ STELLAR_DECIMALS: '6' })).stellar!.decimals).toBe(6);
});

test('a network is off when its RPC is not set', () => {
  const c = loadConfig(env({ STELLAR_RPC: undefined }));
  expect(c.stellar).toBeNull();
  expect(c.sepolia).not.toBeNull();
});

test('a bad key file names the variable and never echoes its content', () => {
  const secret = 'S' + 'X'.repeat(55);
  const bad = file('bad', secret);
  for (const k of ['SEPOLIA_COSIGNER_KEY_FILE', 'STELLAR_COSIGNER_SECRET_FILE', 'COSIGNER_HMAC_KEY_FILE']) {
    let msg = '';
    try { loadConfig(env({ [k]: bad })); } catch (e) { msg = String((e as Error).message) + String((e as Error).stack); }
    expect(msg).toContain(k);
    expect(msg).not.toContain('XXXXXXXX');
  }
});

test('a short HMAC key is refused', () => {
  expect(() => loadConfig(env({ COSIGNER_HMAC_KEY_FILE: file('short', 'abcd') }))).toThrow(/COSIGNER_HMAC_KEY_FILE/);
});

test('a key value in the environment itself is refused, so it cannot leak through /proc/<pid>/environ', () => {
  expect(() => loadConfig(env({ SEPOLIA_COSIGNER_KEY: evmKey.privateKey }))).toThrow(/SEPOLIA_COSIGNER_KEY/);
});

test('the alert webhook is required unless the explicit dev flag is set', () => {
  expect(() => loadConfig(env({ ALERT_WEBHOOK_URL: undefined }))).toThrow(/ALERT_WEBHOOK_URL is required/);
  expect(() => loadConfig(env({ ALERT_WEBHOOK_URL: undefined, COSIGNER_DEV_NO_WEBHOOK: 'yes' }))).toThrow(/ALERT_WEBHOOK_URL/);
  expect(loadConfig(env({ ALERT_WEBHOOK_URL: undefined, COSIGNER_DEV_NO_WEBHOOK: '1' })).webhook).toBeUndefined();
  expect(loadConfig(env()).webhook).toBe('https://hooks.invalid/x');
});

test('the stall window defaults to 30 minutes and can be set', () => {
  expect(loadConfig(env()).stallMs).toBe(30 * 60_000);
  expect(loadConfig(env({ MONITOR_STALL_MINUTES: '5' })).stallMs).toBe(5 * 60_000);
  expect(() => loadConfig(env({ MONITOR_STALL_MINUTES: '0' }))).toThrow(/MONITOR_STALL_MINUTES/);
});

test('failing polls page after 5 minutes by default, and the grace period can be set', () => {
  expect(loadConfig(env()).pollFailGraceMs).toBe(5 * 60_000);
  expect(loadConfig(env({ MONITOR_POLL_FAIL_MINUTES: '2' })).pollFailGraceMs).toBe(2 * 60_000);
  expect(() => loadConfig(env({ MONITOR_POLL_FAIL_MINUTES: '0' }))).toThrow(/MONITOR_POLL_FAIL_MINUTES/);
});

test('the chain head may be at most 600 s old by default; the limit is a positive whole number of seconds', () => {
  expect(loadConfig(env()).maxHeadAgeSecs).toBe(600);
  expect(loadConfig(env({ MONITOR_MAX_HEAD_AGE_SECS: '900' })).maxHeadAgeSecs).toBe(900);
  for (const bad of ['0', '-5', '1.5', '10m', 'abc', '1e3', ' 600', '0600', '99999999999999999999']) {
    expect(() => loadConfig(env({ MONITOR_MAX_HEAD_AGE_SECS: bad }))).toThrow(/MONITOR_MAX_HEAD_AGE_SECS/);
  }
  // A guardian's watcher gets the same limit.
  expect(loadConfig(env({ COSIGNER_WATCH_ONLY: '1', COSIGNER_HMAC_KEY_FILE: undefined, SEPOLIA_COSIGNER_KEY_FILE: undefined,
    STELLAR_COSIGNER_SECRET_FILE: undefined, MONITOR_MAX_HEAD_AGE_SECS: '300' })).maxHeadAgeSecs).toBe(300);
});

test('the heartbeat URL is required unless the explicit dev flag is set, exactly as the webhook', () => {
  expect(() => loadConfig(env({ HEARTBEAT_URL: undefined }))).toThrow(/HEARTBEAT_URL is required/);
  expect(() => loadConfig(env({ HEARTBEAT_URL: undefined, COSIGNER_DEV_NO_HEARTBEAT: 'yes' }))).toThrow(/HEARTBEAT_URL/);
  expect(() => loadConfig(env({ HEARTBEAT_URL: undefined, COSIGNER_DEV_NO_WEBHOOK: '1' }))).toThrow(/HEARTBEAT_URL/);
  expect(loadConfig(env({ HEARTBEAT_URL: undefined, COSIGNER_DEV_NO_HEARTBEAT: '1' })).heartbeat).toBeUndefined();
  expect(loadConfig(env()).heartbeat).toBe('https://hc.invalid/ping/x');
});

test('the payout and escrow addresses and the payout alert threshold are required with Sepolia, not without it', () => {
  for (const k of ['SEPOLIA_PAYOUT', 'SEPOLIA_ESCROW', 'PAYOUT_ALERT_ABOVE']) {
    expect(() => loadConfig(env({ [k]: undefined }))).toThrow(new RegExp(`${k} is required`));
    expect(loadConfig(env({ [k]: undefined, SEPOLIA_RPC: undefined })).sepolia).toBeNull();
  }
  expect(() => loadConfig(env({ SEPOLIA_ESCROW: 'nope' }))).toThrow(/SEPOLIA_ESCROW is not an EVM address/);
  expect(() => loadConfig(env({ PAYOUT_ALERT_ABOVE: 'lots' }))).toThrow(/PAYOUT_ALERT_ABOVE is not an amount/);
});

test('the payout alert threshold is in whole tokens, like the limits', () => {
  expect(loadConfig(env()).sepolia!.payoutAlertAbove).toBe(25_000n * 10n ** 6n);
  expect(loadConfig(env({ SEPOLIA_DECIMALS: '18', PAYOUT_ALERT_ABOVE: '0.5' })).sepolia!.payoutAlertAbove).toBe(5n * 10n ** 17n);
});

describe('watch-only (a guardian second watcher)', () => {
  const watchEnv = (p: Record<string, string | undefined> = {}) => env({
    COSIGNER_WATCH_ONLY: '1', COSIGNER_HOST: undefined, COSIGNER_PORT: undefined, COSIGNER_HMAC_KEY_FILE: undefined,
    SEPOLIA_COSIGNER_KEY_FILE: undefined, STELLAR_COSIGNER_SECRET_FILE: undefined,
    SEPOLIA_PER_MOVE: undefined, SEPOLIA_PER_24H: undefined, SEPOLIA_HOT_CEILING: undefined,
    STELLAR_PER_MOVE: undefined, STELLAR_PER_24H: undefined, STELLAR_HOT_CEILING: undefined, ...p,
  });

  test('starts with no keys, no listener and no limits, and still needs the webhook and the heartbeat', () => {
    const c = loadConfig(watchEnv());
    expect(c.signer).toBeNull();
    expect(c.sepolia!.signing).toBeNull();
    expect(c.stellar!.signing).toBeNull();
    expect(c.sepolia!.escrow).toBeDefined();
    expect(() => loadConfig(watchEnv({ ALERT_WEBHOOK_URL: undefined }))).toThrow(/ALERT_WEBHOOK_URL/);
    expect(() => loadConfig(watchEnv({ HEARTBEAT_URL: undefined }))).toThrow(/HEARTBEAT_URL/);
  });

  test('refuses any key file, so a watcher can never sign', () => {
    for (const k of ['COSIGNER_HMAC_KEY_FILE', 'SEPOLIA_COSIGNER_KEY_FILE', 'STELLAR_COSIGNER_SECRET_FILE']) {
      expect(() => loadConfig(watchEnv({ [k]: hmac }))).toThrow(new RegExp(`${k} must not be set on a watch-only monitor`));
    }
  });

  test('only exactly "1" turns it on', () => {
    expect(() => loadConfig(watchEnv({ COSIGNER_WATCH_ONLY: 'yes' }))).toThrow(/is required/);
    const c = loadConfig(env());
    expect(c.signer).not.toBeNull();
    expect(c.sepolia!.signing!.wallet.address).toBe(evmKey.address);
  });
});

test('a monitor with no network to watch is refused', () => {
  expect(() => loadConfig(env({ SEPOLIA_RPC: undefined, STELLAR_RPC: undefined }))).toThrow(/at least one of SEPOLIA_RPC \/ STELLAR_RPC is required/);
  expect(() => loadConfig(env({ SEPOLIA_RPC: undefined, STELLAR_RPC: undefined, COSIGNER_WATCH_ONLY: '1',
    COSIGNER_HMAC_KEY_FILE: undefined, SEPOLIA_COSIGNER_KEY_FILE: undefined, STELLAR_COSIGNER_SECRET_FILE: undefined })))
    .toThrow(/at least one of SEPOLIA_RPC \/ STELLAR_RPC is required/);
});

test('a zero or negative payout alert threshold is refused', () => {
  for (const v of ['0', '-1', '0.0']) expect(() => loadConfig(env({ PAYOUT_ALERT_ABOVE: v }))).toThrow(/PAYOUT_ALERT_ABOVE must be above 0/);
});

test('the webhook and heartbeat URLs must be absolute http(s) URLs', () => {
  for (const k of ['ALERT_WEBHOOK_URL', 'HEARTBEAT_URL']) {
    for (const bad of ['hc-ping.com/abc', 'ftp://example.invalid/x', 'not a url', '/ping/abc']) {
      expect(() => loadConfig(env({ [k]: bad }))).toThrow(new RegExp(`${k} must be an absolute http\\(s\\) URL`));
    }
    expect(() => loadConfig(env({ [k]: 'http://127.0.0.1:8080/x' }))).not.toThrow();
  }
});

describe('the next co-signer and cold key, for a co-signer rotation (runbook 4.9)', () => {
  test('are off by default', () => {
    const c = loadConfig(env());
    expect(c.sepolia!.signing!.nextCosigner).toBeUndefined();
    expect(c.sepolia!.signing!.nextCold).toBeUndefined();
    expect(c.stellar!.signing!.nextCosigner).toBeUndefined();
    expect(c.stellar!.signing!.nextCold).toBeUndefined();
  });

  test('are read per chain: an EVM address on Sepolia, a Stellar account on Stellar', () => {
    const next = addr(); const nextCold = addr(); const xNext = Keypair.random().publicKey(); const xNextCold = Keypair.random().publicKey();
    const c = loadConfig(env({
      SEPOLIA_NEXT_COSIGNER: next.toLowerCase(), SEPOLIA_NEXT_COLD: nextCold,
      STELLAR_NEXT_COSIGNER: xNext, STELLAR_NEXT_COLD: xNextCold,
    }));
    expect(c.sepolia!.signing!.nextCosigner).toBe(next);
    expect(c.sepolia!.signing!.nextCold).toBe(nextCold);
    expect(c.stellar!.signing!.nextCosigner).toBe(xNext);
    expect(c.stellar!.signing!.nextCold).toBe(xNextCold);
    expect(loadConfig(env({ SEPOLIA_NEXT_COSIGNER: next })).sepolia!.signing!.nextCold).toBeUndefined();
  });

  test('a malformed address is refused, naming the variable', () => {
    expect(() => loadConfig(env({ SEPOLIA_NEXT_COSIGNER: 'nope' }))).toThrow(/SEPOLIA_NEXT_COSIGNER is not an EVM address/);
    expect(() => loadConfig(env({ STELLAR_NEXT_COSIGNER: addr() }))).toThrow(/STELLAR_NEXT_COSIGNER is not a Stellar address/);
    expect(() => loadConfig(env({ STELLAR_NEXT_COSIGNER: Keypair.random().publicKey(), STELLAR_NEXT_COLD: 'G123' })))
      .toThrow(/STELLAR_NEXT_COLD is not a Stellar address/);
  });

  test('a next cold key without a next co-signer is refused: it would change nothing', () => {
    expect(() => loadConfig(env({ SEPOLIA_NEXT_COLD: addr() }))).toThrow(/SEPOLIA_NEXT_COLD needs SEPOLIA_NEXT_COSIGNER/);
    expect(() => loadConfig(env({ STELLAR_NEXT_COLD: Keypair.random().publicKey() }))).toThrow(/STELLAR_NEXT_COLD needs STELLAR_NEXT_COSIGNER/);
  });

  test('the next co-signer must be another key than this co-signer and the cold keys', () => {
    const e = env();
    expect(() => loadConfig({ ...e, SEPOLIA_NEXT_COSIGNER: evmKey.address })).toThrow(/SEPOLIA_NEXT_COSIGNER is this co-signer/);
    expect(() => loadConfig({ ...e, SEPOLIA_NEXT_COSIGNER: e.SEPOLIA_COLD })).toThrow(/SEPOLIA_NEXT_COSIGNER is the cold key/);
    const next = addr();
    expect(() => loadConfig({ ...e, SEPOLIA_NEXT_COSIGNER: next, SEPOLIA_NEXT_COLD: next })).toThrow(/SEPOLIA_NEXT_COLD is SEPOLIA_NEXT_COSIGNER/);
    expect(() => loadConfig({ ...e, SEPOLIA_NEXT_COSIGNER: next, SEPOLIA_NEXT_COLD: evmKey.address })).toThrow(/SEPOLIA_NEXT_COLD is this co-signer/);
    expect(() => loadConfig({ ...e, STELLAR_NEXT_COSIGNER: xlmKey.publicKey() })).toThrow(/STELLAR_NEXT_COSIGNER is this co-signer/);
    expect(() => loadConfig({ ...e, STELLAR_NEXT_COSIGNER: e.STELLAR_COLD })).toThrow(/STELLAR_NEXT_COSIGNER is the cold key/);
  });

  test('a watch-only monitor refuses them: it signs nothing', () => {
    expect(() => loadConfig(env({
      COSIGNER_WATCH_ONLY: '1', COSIGNER_HOST: undefined, COSIGNER_PORT: undefined, COSIGNER_HMAC_KEY_FILE: undefined,
      SEPOLIA_COSIGNER_KEY_FILE: undefined, STELLAR_COSIGNER_SECRET_FILE: undefined, SEPOLIA_NEXT_COSIGNER: addr(),
    }))).toThrow(/SEPOLIA_NEXT_COSIGNER must not be set on a watch-only monitor/);
  });
});

test('every page is emailed: the recipients, sender and SMTP file are required unless the explicit dev flag is set', () => {
  const m = loadConfig(env()).mail!;
  expect(m.to).toEqual(['custody@settlx.invalid', 'ops@settlx.invalid']);
  expect(m.from).toBe('SettlX co-signer <cosigner@settlx.invalid>');
  expect(m.smtpUrl).toBe('smtps://user:pass@smtp.invalid:465');
  expect(m.failGraceMs).toBe(15 * 60_000);
  expect(() => loadConfig(env({ ALERT_EMAIL_TO: undefined }))).toThrow('ALERT_EMAIL_TO is required');
  expect(() => loadConfig(env({ ALERT_EMAIL_FROM: undefined }))).toThrow('ALERT_EMAIL_FROM is required');
  expect(() => loadConfig(env({ ALERT_SMTP_URL_FILE: undefined }))).toThrow('ALERT_SMTP_URL_FILE is required');
  expect(loadConfig(env({ ALERT_EMAIL_TO: undefined, COSIGNER_DEV_NO_EMAIL: '1' })).mail).toBeUndefined();
  // The dev flag does not silence a configured recipient: set, it is used.
  expect(loadConfig(env({ COSIGNER_DEV_NO_EMAIL: '1' })).mail?.to).toHaveLength(2);
  expect(() => loadConfig(env({ ALERT_EMAIL_TO: undefined, COSIGNER_DEV_NO_EMAIL: 'yes' }))).toThrow('ALERT_EMAIL_TO is required');
  expect(loadConfig(env({ MAIL_FAIL_MINUTES: '3' })).mail?.failGraceMs).toBe(3 * 60_000);
});

test('the SMTP URL holds a password: it is read from a file only, and must be smtp(s)', () => {
  expect(() => loadConfig(env({ ALERT_SMTP_URL: 'smtps://u:p@h' }))).toThrow('ALERT_SMTP_URL must not be set');
  expect(() => loadConfig(env({ ALERT_SMTP_URL_FILE: file('smtp-http', 'https://h.invalid') }))).toThrow('smtp:// or smtps://');
  expect(() => loadConfig(env({ ALERT_SMTP_URL_FILE: join(dir, 'missing') }))).toThrow('ALERT_SMTP_URL_FILE: cannot read');
  expect(() => loadConfig(env({ ALERT_SMTP_URL_FILE: file('smtp-ok', 'smtps://u:p@h.invalid\n') }))).not.toThrow();
  try { loadConfig(env({ ALERT_SMTP_URL_FILE: file('smtp-leak', 'ftp://user:secretpw@h') })); } catch (e) {
    expect((e as Error).message).not.toContain('secretpw');
  }
});

test('the email addresses must look like addresses', () => {
  expect(() => loadConfig(env({ ALERT_EMAIL_TO: 'custody' }))).toThrow('ALERT_EMAIL_TO must be');
  expect(() => loadConfig(env({ ALERT_EMAIL_TO: ' , ' }))).toThrow('ALERT_EMAIL_TO must be');
  expect(() => loadConfig(env({ ALERT_EMAIL_FROM: 'SettlX' }))).toThrow('ALERT_EMAIL_FROM must be');
  expect(loadConfig(env({ ALERT_EMAIL_FROM: 'cosigner@settlx.invalid' })).mail?.from).toBe('cosigner@settlx.invalid');
});

test('a watch-only watcher emails too', () => {
  const w = loadConfig(env({ COSIGNER_WATCH_ONLY: '1', COSIGNER_HMAC_KEY_FILE: undefined, SEPOLIA_COSIGNER_KEY_FILE: undefined, STELLAR_COSIGNER_SECRET_FILE: undefined }));
  expect(w.mail?.to).toHaveLength(2);
});
