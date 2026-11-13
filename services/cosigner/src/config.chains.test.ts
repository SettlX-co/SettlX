import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { loadConfig } from './config';

const dir = mkdtempSync(join(tmpdir(), 'cfgc-'));
const file = (name: string, content: string) => { const p = join(dir, name); writeFileSync(p, content); return p; };
const evmKey = ethers.Wallet.createRandom();
/** One key file for every chain: the same co-signer key signs on all of them. */
const keyFile = file('evm', evmKey.privateKey + '\n');
const addr = () => ethers.Wallet.createRandom().address;

const chain = (P: string, alertVar: string) => ({
  [`${P}_RPC`]: `http://${P.toLowerCase()}.invalid`, [`${P}_REGISTRY`]: addr(), [`${P}_FACTORY`]: addr(), [`${P}_TOKEN`]: addr(),
  [`${P}_PAYOUT`]: addr(), [`${P}_ESCROW`]: addr(), [`${P}_COLD`]: addr(), [`${P}_START_BLOCK`]: '10', [alertVar]: '25000',
  [`${P}_COSIGNER_KEY_FILE`]: keyFile,
  [`${P}_PER_MOVE`]: '500000', [`${P}_PER_24H`]: '1000000', [`${P}_HOT_CEILING`]: '500000',
});
const env = (p: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  COSIGNER_HOST: '127.0.0.1', COSIGNER_PORT: '8787', COSIGNER_HMAC_KEY_FILE: file('hmac', 'ab'.repeat(32)), COSIGNER_AUDIT_PATH: join(dir, 'audit.jsonl'),
  COSIGNER_DEV_NO_WEBHOOK: '1', COSIGNER_DEV_NO_HEARTBEAT: '1', COSIGNER_DEV_NO_EMAIL: '1',
  ...chain('SEPOLIA', 'PAYOUT_ALERT_ABOVE'),
  ...chain('BASE_SEPOLIA', 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE'),
  ...p,
});

describe('one block per EVM chain', () => {
  it('reads every chain whose RPC is set, in registry order, one key signing on all of them', () => {
    const c = loadConfig(env());
    expect(c.evm.map((e) => e.network)).toEqual(['ethereum-sepolia', 'base-sepolia']);
    expect(c.evm.map((e) => e.signing!.wallet.address)).toEqual([evmKey.address, evmKey.address]);
    expect(c.sepolia).toBe(c.evm[0]);
    expect(c.evm[1]).toMatchObject({
      chainId: 84532n, fileTag: 'base-sepolia', span: 1000,
      names: { label: 'Base Sepolia', prefix: 'BASE_SEPOLIA', alertVar: 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE' },
    });
    expect(c.evm[0]).toMatchObject({ chainId: 11155111n, fileTag: 'sepolia', names: { label: 'Sepolia', prefix: 'SEPOLIA', alertVar: 'PAYOUT_ALERT_ABOVE' } });
  });

  it("gives each chain its own limits, decimals and alert threshold", () => {
    const c = loadConfig(env({ BASE_SEPOLIA_DECIMALS: '18', BASE_SEPOLIA_PER_MOVE: '7', BASE_SEPOLIA_PAYOUT_ALERT_ABOVE: '100' }));
    expect(c.evm[1].signing!.limits.perMove).toBe(7n * 10n ** 18n);
    expect(c.evm[1].payoutAlertAbove).toBe(100n * 10n ** 18n);
    expect(c.evm[0].signing!.limits.perMove).toBe(500_000n * 10n ** 6n);
    expect(c.evm[0].payoutAlertAbove).toBe(25_000n * 10n ** 6n);
  });

  it('leaves a chain off when its RPC is unset, and needs at least one network in all', () => {
    const c = loadConfig(env({ SEPOLIA_RPC: undefined }));
    expect(c.evm.map((e) => e.network)).toEqual(['base-sepolia']);
    expect(c.sepolia).toBeNull();
    expect(() => loadConfig(env({ SEPOLIA_RPC: undefined, BASE_SEPOLIA_RPC: undefined })))
      .toThrow(/at least one of SEPOLIA_RPC \/ STELLAR_RPC is required \(or another EVM chain's: BASE_SEPOLIA_RPC, /);
  });

  it('names the variable of the chain it belongs to', () => {
    expect(() => loadConfig(env({ BASE_SEPOLIA_ESCROW: undefined }))).toThrow('BASE_SEPOLIA_ESCROW is required');
    expect(() => loadConfig(env({ BASE_SEPOLIA_PAYOUT_ALERT_ABOVE: '0' }))).toThrow('BASE_SEPOLIA_PAYOUT_ALERT_ABOVE must be above 0');
    expect(() => loadConfig(env({ BASE_SEPOLIA_NEXT_COLD: addr() }))).toThrow('BASE_SEPOLIA_NEXT_COLD needs BASE_SEPOLIA_NEXT_COSIGNER');
  });

  it("refuses a chain whose co-signer key is not the one every other chain signs with", () => {
    const other = file('evm-other', ethers.Wallet.createRandom().privateKey);
    expect(() => loadConfig(env({ BASE_SEPOLIA_COSIGNER_KEY_FILE: other })))
      .toThrow('BASE_SEPOLIA_COSIGNER_KEY_FILE holds another key than SEPOLIA_COSIGNER_KEY_FILE: one co-signer key signs on every EVM chain');
    // Two files holding the same key are one key.
    expect(loadConfig(env({ BASE_SEPOLIA_COSIGNER_KEY_FILE: file('evm-copy', evmKey.privateKey) })).evm).toHaveLength(2);
  });

  it("refuses any chain's key in the environment itself, and any chain's key file on a watch-only monitor", () => {
    expect(() => loadConfig(env({ BASE_SEPOLIA_COSIGNER_KEY: evmKey.privateKey }))).toThrow(/BASE_SEPOLIA_COSIGNER_KEY must not be set/);
    expect(() => loadConfig(env({ COSIGNER_WATCH_ONLY: '1', COSIGNER_HMAC_KEY_FILE: undefined, SEPOLIA_COSIGNER_KEY_FILE: undefined })))
      .toThrow('BASE_SEPOLIA_COSIGNER_KEY_FILE must not be set on a watch-only monitor: it holds no keys');
  });
});
