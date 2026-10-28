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
  SEPOLIA_RPC: 'http://sepolia.invalid', SEPOLIA_REGISTRY: addr(), SEPOLIA_FACTORY: addr(), SEPOLIA_TOKEN: addr(),
  SEPOLIA_PAYOUT: addr(), SEPOLIA_COLD: addr(), SEPOLIA_START_BLOCK: '10',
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
  expect(c.hmacKey).toEqual(Buffer.from('ab'.repeat(32), 'hex'));
  expect(c.sepolia!.wallet.address).toBe(evmKey.address);
  expect(c.stellar!.keypair.publicKey()).toBe(xlmKey.publicKey());
});

test('limits are in each network\'s token units: 6 decimals on Sepolia, 7 (stroops) on Stellar', () => {
  const c = loadConfig(env());
  expect(c.sepolia!.limits.perMove).toBe(500_000n * 10n ** 6n);
  expect(c.stellar!.limits.perMove).toBe(500_000n * 10n ** 7n);
  expect(loadConfig(env({ SEPOLIA_DECIMALS: '18' })).sepolia!.limits.per24h).toBe(1_000_000n * 10n ** 18n);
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
