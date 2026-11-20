import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { ethers } from 'ethers';
import { signRequest } from '@settlx/shared';
import { AuditLog } from './audit';
import { startServer, type BaseFacts, type Deps, type EvmSigner } from './server';
import { evmTransferTypedData } from './evm';

const key = randomBytes(32);
const evmKey = ethers.Wallet.createRandom();
const hotFacts = (): BaseFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true, destinationKind: 'hot',
  destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
  destinationCompromised: false, hotBalance: 0n, sourceServerHealthy: true,
});
const signer = (chainId: bigint): EvmSigner => ({ chainId, wallet: evmKey, facts: async () => hotFacts(), settled: async () => 'open' });

function deps(): Deps {
  return {
    hmacKey: key,
    audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'csc-')), 'a.jsonl')),
    limits: {
      'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
      'base-sepolia': { perMove: 3n, per24h: 20n, hotCeiling: 100n },
    },
    evm: null,
    evmChains: { 'ethereum-sepolia': signer(11155111n), 'base-sepolia': signer(84532n) },
    stellar: null,
    now: () => Date.now(),
  };
}

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });
async function start(d: Deps) {
  const srv = await startServer(d, 0, '127.0.0.1');
  servers.push(srv);
  return (srv.address() as AddressInfo).port;
}
async function call(port: number, path: string, body: object) {
  const s = JSON.stringify(body);
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...signRequest(key, 'POST', path, s) }, body: s,
  });
  return { status: r.status, json: await r.json() as any };
}
const body = (amount: string) => ({
  vault: ethers.Wallet.createRandom().address, to: ethers.Wallet.createRandom().address, amount,
  salt: ethers.hexlify(ethers.randomBytes(32)), reason: 'REFILL',
});
const signedFor = (chainId: bigint, b: ReturnType<typeof body>, signature: string) => {
  const t = evmTransferTypedData(chainId, b.vault, b.to, BigInt(b.amount), b.salt);
  return ethers.verifyTypedData(t.domain, t.types, t.value, signature);
};

describe('one co-signer, several EVM chains', () => {
  it("signs on a chain's own route, for that chain's id", async () => {
    const port = await start(deps());
    const b = body('2');
    const r = await call(port, '/v1/evm/base-sepolia/transfer-signature', b);
    expect(r.status).toBe(200);
    expect(signedFor(84532n, b, r.json.signature)).toBe(evmKey.address);
  });

  it("checks a proposal on chain B against chain B's limits", async () => {
    const port = await start(deps());
    expect((await call(port, '/v1/evm/base-sepolia/transfer-signature', body('5'))).status).toBe(403);
    expect((await call(port, '/v1/evm/ethereum-sepolia/transfer-signature', body('5'))).status).toBe(200);
  });

  it('counts the 24 h total per network: base-sepolia at its limit, ethereum-sepolia still signs', async () => {
    const port = await start(deps());
    // base-sepolia: 3 per move, 20 a day.
    for (const amount of ['3', '3', '3', '3', '3', '3', '2']) {
      expect((await call(port, '/v1/evm/base-sepolia/transfer-signature', body(amount))).status).toBe(200);
    }
    const r = await call(port, '/v1/evm/base-sepolia/transfer-signature', body('1'));
    expect([r.status, r.json.error]).toEqual([403, '24 h refill limit reached']);
    expect((await call(port, '/v1/evm/ethereum-sepolia/transfer-signature', body('2'))).status).toBe(200);
  });

  it('counts the hot ceiling per network: refills pending on base-sepolia do not fill ethereum-sepolia', async () => {
    const d = deps();
    d.limits['base-sepolia'] = { perMove: 10n, per24h: 100n, hotCeiling: 10n };
    d.limits['ethereum-sepolia'] = { perMove: 10n, per24h: 100n, hotCeiling: 10n };
    const port = await start(d);
    expect((await call(port, '/v1/evm/base-sepolia/transfer-signature', body('6'))).status).toBe(200);
    const r = await call(port, '/v1/evm/base-sepolia/transfer-signature', body('6'));
    expect([r.status, r.json.error]).toEqual([403, 'refill would overfill the hot wallet']);
    expect((await call(port, '/v1/evm/ethereum-sepolia/transfer-signature', body('6'))).status).toBe(200);
  });

  it("keeps Sepolia's first path as its alias, and knows no chain it does not sign on", async () => {
    const port = await start(deps());
    const b = body('2');
    const r = await call(port, '/v1/sepolia/transfer-signature', b);
    expect(r.status).toBe(200);
    expect(signedFor(11155111n, b, r.json.signature)).toBe(evmKey.address);
    expect((await call(port, '/v1/evm/polygon-amoy/transfer-signature', body('2'))).status).toBe(404);
    expect((await call(port, '/v1/evm/Base_Sepolia/transfer-signature', body('2'))).status).toBe(404);
  });
});
