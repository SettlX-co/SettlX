import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { ethers } from 'ethers';
import { signRequest } from '@settlx/shared';
import { AuditLog } from './audit';
import { startServer, type BaseFacts, type EvmSigner } from './server';
import { chainStart, checkEvmChain, Misconfigured, startRead, type EvmStartReads } from './start';
import { TimedOut } from './timeout';

const never = <T>() => new Promise<T>(() => {});
const key = randomBytes(32);
const evmKey = ethers.Wallet.createRandom();
const TOKEN = ethers.Wallet.createRandom().address;
const BASE = { label: 'Base Sepolia', prefix: 'BASE_SEPOLIA', alertVar: 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE' };
const hotFacts = (): BaseFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true, destinationKind: 'hot',
  destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
  destinationCompromised: false, hotBalance: 0n, sourceServerHealthy: true,
});
const signer = (chainId: bigint): EvmSigner => ({ chainId, wallet: evmKey, facts: async () => hotFacts(), settled: async () => 'open' });

/** The reads of a healthy Base Sepolia: its chain id, a 6-decimal token, a payout of that token. */
const reads = (p: Partial<EvmStartReads> = {}): EvmStartReads => ({
  chainId: async () => 84532n,
  decimals: async () => 6n,
  payout: { token: async () => TOKEN, maxPayout: async () => 5_000n, feeBps: async () => 20n },
  stamped: async () => [evmKey.address, 'COLD'],
  ...p,
});
const chain = { chainId: 84532n, names: BASE, token: TOKEN, decimals: 6, payoutAlertAbove: 1_000n, cold: 'COLD', signs: evmKey.address };

describe("one chain's start-up checks", () => {
  it('pass on a healthy chain, returning the payout fee', async () => {
    await expect(checkEvmChain(chain, reads(), async () => undefined, 20)).resolves.toEqual({ payoutFeeBps: 20n, notices: [] });
  });

  it('a definite misconfiguration is Misconfigured: another chain id, other decimals, a payout of another token', async () => {
    const page = async () => undefined;
    await expect(checkEvmChain(chain, reads({ chainId: async () => 1n }), page, 20)).rejects.toThrow(Misconfigured);
    await expect(checkEvmChain(chain, reads({ chainId: async () => 1n }), page, 20)).rejects.toThrow('BASE_SEPOLIA_RPC is chain 1, not Base Sepolia');
    await expect(checkEvmChain(chain, reads({ decimals: async () => 18n }), page, 20)).rejects.toThrow(Misconfigured);
    const other = { token: async () => ethers.Wallet.createRandom().address, maxPayout: async () => 5_000n, feeBps: async () => 20n };
    await expect(checkEvmChain(chain, reads({ payout: other }), page, 20)).rejects.toThrow(Misconfigured);
  });

  it('a read that never answers or fails is not a misconfiguration', async () => {
    const page = async () => undefined;
    const hung = await checkEvmChain(chain, reads({ chainId: () => never() }), page, 20).catch((e) => e);
    expect(hung).toBeInstanceOf(TimedOut);
    expect(hung).not.toBeInstanceOf(Misconfigured);
    const down = await checkEvmChain(chain, reads({ decimals: async () => { throw new Error('rpc down'); } }), page, 20).catch((e) => e);
    expect(down).not.toBeInstanceOf(Misconfigured);
  });
});

describe('a chain whose start-up reads fail is left out; the others sign', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });
  const call = async (port: number, path: string) => {
    const body = JSON.stringify({
      vault: ethers.Wallet.createRandom().address, to: ethers.Wallet.createRandom().address, amount: '2',
      salt: ethers.hexlify(ethers.randomBytes(32)), reason: 'REFILL',
    });
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...signRequest(key, 'POST', path, body) }, body,
    });
    return r.status;
  };

  it('pages the failing chain URGENT once, refuses its refills, and starts it when its checks pass on a later pass', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const pages: Array<[string, boolean]> = [];
    const page = async (t: string, urgent: boolean) => { pages.push([t, urgent]); };
    const evmChains: Record<string, EvmSigner> = {};
    const fatal = jest.fn();
    let baseUp = false;
    const watched: string[] = [];
    const sepolia = chainStart('Sepolia', async () => 'ok', page, () => {
      evmChains['ethereum-sepolia'] = signer(11155111n);
      watched.push('Sepolia');
      return async () => true;
    }, fatal);
    const base = chainStart('Base Sepolia', () => (baseUp ? Promise.resolve('ok') : startRead(never(), 'Base Sepolia getNetwork', 20)), page, () => {
      evmChains['base-sepolia'] = signer(84532n);
      watched.push('Base Sepolia');
      return async () => true;
    }, fatal);

    expect(await sepolia.attempt()).toBe(true);
    expect(await base.attempt()).toBe(false);
    expect([sepolia.started(), base.started()]).toEqual([true, false]);
    expect(pages).toEqual([[expect.stringMatching(/^Base Sepolia: start-up checks failed \(Base Sepolia getNetwork timed out after 20 ms\)/), true]]);

    const srv = await startServer({
      hmacKey: key, audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'scs-')), 'a.jsonl')), now: () => Date.now(),
      limits: { 'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n }, 'base-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n } },
      evm: null, evmChains, stellar: null,
    }, 0, '127.0.0.1');
    servers.push(srv);
    const port = (srv.address() as AddressInfo).port;
    expect(await call(port, '/v1/sepolia/transfer-signature')).toBe(200);
    expect(await call(port, '/v1/evm/base-sepolia/transfer-signature')).toBe(404);

    // A later pass: still down, paged no more, unhealthy (the heartbeat waits).
    expect(await base.tick()).toBe(false);
    expect(pages).toHaveLength(1);

    baseUp = true;
    expect(await base.tick()).toBe(true);
    expect(base.started()).toBe(true);
    expect(pages[1]).toEqual([expect.stringMatching(/^Base Sepolia: start-up checks passed/), true]);
    expect(await call(port, '/v1/evm/base-sepolia/transfer-signature')).toBe(200);
    expect(watched).toEqual(['Sepolia', 'Base Sepolia']);
    expect(fatal).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('a definite misconfiguration still stops the service, at start or on a later pass', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const page = async () => undefined;
    const wrong = chainStart('Base Sepolia', async () => { throw new Misconfigured('BASE_SEPOLIA_RPC is chain 1, not Base Sepolia'); },
      page, () => async () => true, jest.fn());
    await expect(wrong.attempt()).rejects.toThrow(Misconfigured);

    let misconfigured = false;
    const fatal = jest.fn();
    const later = chainStart('Base Sepolia', async () => {
      if (misconfigured) throw new Misconfigured('BASE_SEPOLIA_TOKEN has 18 decimals on chain');
      throw new Error('rpc down');
    }, page, () => async () => true, fatal);
    expect(await later.attempt()).toBe(false);
    misconfigured = true;
    expect(await later.tick()).toBe(false);
    expect(fatal).toHaveBeenCalledWith(expect.any(Misconfigured));
    err.mockRestore();
  });
});
