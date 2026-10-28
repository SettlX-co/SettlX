import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { ethers } from 'ethers';
import { hash, Keypair, Networks, scValToNative, xdr } from '@stellar/stellar-sdk';
import { signRequest } from '@settlx/shared';
import { AuditLog } from './audit';
import { startServer, type Deps, type BaseFacts } from './server';
import { evmTransferId } from './evm';
import { proposeEntry } from './entry-fixture';

const key = randomBytes(32);
const evmKey = ethers.Wallet.createRandom();
const stellarKey = Keypair.random();
const me = stellarKey.publicKey();

const hotFacts = (p: Partial<BaseFacts> = {}): BaseFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true, destinationKind: 'hot',
  destinationFromRegistry: false, destinationOwnersOk: false, destinationCompromised: false, hotBalance: 0n, ...p,
});

function deps(overrides: Partial<Deps> = {}): Deps {
  return {
    hmacKey: key,
    audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.jsonl')),
    limits: {
      'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
      'stellar-testnet': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
    },
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(), settled: async () => false },
    stellar: {
      keypair: stellarKey, passphrase: Networks.TESTNET,
      facts: async () => hotFacts(), settled: async () => false,
      transferId: async () => 'cd'.repeat(32), latestLedger: async () => 1000,
    },
    now: () => Date.now(),
    ...overrides,
  };
}

/**
 * Holds each caller until `n` are waiting, then releases them together, so
 * concurrent requests really do overlap inside the chain read. A caller left
 * alone (because a lock serialises them) is released after `maxMs`.
 */
function barrier(n: number, maxMs = 150) {
  let waiting: (() => void)[] = [];
  return () => new Promise<void>((resolve) => {
    waiting.push(resolve);
    if (waiting.length >= n) { const all = waiting; waiting = []; all.forEach((f) => f()); }
    else setTimeout(resolve, maxMs);
  });
}

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

async function start(d: Deps): Promise<number> {
  const srv = await startServer(d, 0, '127.0.0.1');
  servers.push(srv);
  return (srv.address() as AddressInfo).port;
}

async function send(port: number, path: string, body: string, headers: Record<string, string>) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  return { status: r.status, json: await r.json() as any };
}

async function call(port: number, path: string, body: object, signed = true) {
  const s = JSON.stringify(body);
  const h: Record<string, string> = signed ? { ...signRequest(key, 'POST', path, s) } : {};
  return send(port, path, s, h);
}

const evmBody = (p: Record<string, string> = {}) => ({
  vault: ethers.Wallet.createRandom().address, to: ethers.Wallet.createRandom().address,
  amount: '5', salt: ethers.hexlify(ethers.randomBytes(32)), reason: 'REFILL', ...p,
});

const EVM = '/v1/sepolia/transfer-signature';
const XLM = '/v1/stellar/authorize';
const TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };

// ---------------- EVM ----------------

test('signs an allowed EVM refill and logs it', async () => {
  const d = deps();
  const port = await start(d);
  const b = evmBody();
  const r = await call(port, EVM, b);
  expect(r.status).toBe(200);
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: b.vault };
  expect(ethers.verifyTypedData(domain, TYPES, { to: b.to, amount: 5n, salt: b.salt }, r.json.signature)).toBe(evmKey.address);
  expect(r.json.address).toBe(evmKey.address);
  expect(d.audit.signedSince('ethereum-sepolia', 0)).toBe(5n);
  expect([...d.audit.proposalsSigned('ethereum-sepolia')]).toEqual([`${b.vault.toLowerCase()}:${evmTransferId(b.to, 5n, b.salt)}`]);
});

test('refuses an unsigned request and a policy violation', async () => {
  const d = deps();
  const port = await start(d);
  const body = { vault: ethers.ZeroAddress, to: ethers.ZeroAddress, amount: '50', salt: '0x' + '00'.repeat(32), reason: 'REFILL' };
  expect((await call(port, EVM, body, false)).status).toBe(401);
  expect((await call(port, EVM, body)).status).toBe(403);
  expect(d.audit.proposalsSigned('ethereum-sepolia').size).toBe(0);
});

test('refuses a replayed, a stale, an edited and a re-pathed request', async () => {
  const d = deps();
  const port = await start(d);
  const s = JSON.stringify(evmBody());
  const h = { ...signRequest(key, 'POST', EVM, s) };
  expect((await send(port, EVM, s, h)).status).toBe(200);
  expect((await send(port, EVM, s, h)).status).toBe(401); // replay

  const s2 = JSON.stringify(evmBody());
  expect((await send(port, EVM, s2, { ...signRequest(key, 'POST', EVM, s2, Date.now() - 5 * 60_000) })).status).toBe(401); // stale

  const s3 = JSON.stringify(evmBody({ amount: '5' }));
  const edited = s3.replace('"amount":"5"', '"amount":"9"');
  expect((await send(port, EVM, edited, { ...signRequest(key, 'POST', EVM, s3) })).status).toBe(401); // body edited

  const s4 = JSON.stringify(evmBody());
  expect((await send(port, `${EVM}?x=1`, s4, { ...signRequest(key, 'POST', EVM, s4) })).status).toBe(401); // target edited
  const s5 = JSON.stringify(evmBody());
  expect((await send(port, `${EVM}?x=1`, s5, { ...signRequest(key, 'POST', `${EVM}?x=1`, s5) })).status).toBe(200); // full target signed

  const s6 = JSON.stringify(evmBody());
  expect((await send(port, EVM, s6, { ...signRequest(randomBytes(32), 'POST', EVM, s6) })).status).toBe(401); // wrong key
  expect(d.audit.proposalsSigned('ethereum-sepolia').size).toBe(2);
});

test('malformed fields are refused before anything is signed', async () => {
  const d = deps();
  const port = await start(d);
  for (const bad of <Record<string, string>[]>[
    { amount: '5.5' }, { amount: '0x10' }, { amount: '-5' }, { amount: '' }, { amount: '1'.repeat(80) },
    { salt: '0x1234' }, { salt: 'zz'.repeat(32) }, { vault: 'not-an-address' }, { to: '0x123' }, { reason: 'GIFT' },
  ]) {
    expect([bad, (await call(port, EVM, evmBody(bad))).status]).toEqual([bad, 400]);
  }
  expect((await call(port, EVM, { ...evmBody(), amount: 5 } as any)).status).toBe(400); // a number, not a string
  const s = '{not json';
  expect((await send(port, EVM, s, { ...signRequest(key, 'POST', EVM, s) })).status).toBe(400);
  expect(d.audit.proposalsSigned('ethereum-sepolia').size).toBe(0);
});

test('facts come from the chain reader, never from the request', async () => {
  const seen: [string, string][] = [];
  const d = deps({
    evm: {
      chainId: 11155111n, wallet: evmKey, settled: async () => false,
      facts: async (vault, to) => { seen.push([vault, to]); return hotFacts({ iAmOwner: false }); },
    },
  });
  const port = await start(d);
  const b = evmBody();
  const r = await call(port, EVM, { ...b, iAmOwner: true, hotBalance: '0', vaultFromRegistry: true, signedLast24h: '0' });
  expect(r.status).toBe(403);
  expect(r.json.error).toBe('not an owner of this vault');
  expect(seen).toEqual([[b.vault, b.to]]);
});

test('concurrent refills cannot both spend the same 24 h allowance', async () => {
  const all3 = barrier(3);
  const d = deps({
    evm: {
      chainId: 11155111n, wallet: evmKey, settled: async () => true,
      facts: async () => { await all3(); return hotFacts(); },
    },
  });
  const port = await start(d);
  const rs = await Promise.all([1, 2, 3].map(() => call(port, EVM, evmBody({ amount: '10' }))));
  expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 403]);
  expect(d.audit.signedSince('ethereum-sepolia', 0)).toBe(20n);
});

test('refills signed but not yet executed count against the hot ceiling until the vault marks them spent', async () => {
  const spent = new Set<string>();
  const d = deps({
    limits: { 'ethereum-sepolia': { perMove: 10n, per24h: 1000n, hotCeiling: 15n } },
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(), settled: async (_v, id) => spent.has(id) },
  });
  const port = await start(d);
  const first = evmBody({ amount: '10' });
  expect((await call(port, EVM, first)).status).toBe(200);
  const second = await call(port, EVM, evmBody({ amount: '10' }));
  expect(second.status).toBe(403);
  expect(second.json.error).toBe('refill would overfill the hot wallet');
  spent.add(evmTransferId(first.to, 10n, first.salt));
  expect((await call(port, EVM, evmBody({ amount: '10' }))).status).toBe(200);
});

test('a failing chain read answers 500 and signs nothing', async () => {
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, settled: async () => false, facts: async () => { throw new Error('rpc down'); } } });
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const port = await start(d);
  const r = await call(port, EVM, evmBody());
  expect(r.status).toBe(500);
  expect(JSON.stringify(r.json)).not.toContain('rpc down');
  expect(d.audit.proposalsSigned('ethereum-sepolia').size).toBe(0);
  expect(quiet).toHaveBeenCalled();
  quiet.mockRestore();
});

test('GET /v1/keys gives the public keys; unknown routes are 404', async () => {
  const port = await start(deps());
  const r = await fetch(`http://127.0.0.1:${port}/v1/keys`);
  expect(await r.json()).toEqual({ evm: evmKey.address, stellar: me });
  expect((await call(port, '/v1/other', {})).status).toBe(404);
  expect((await call(port, EVM, evmBody())).status).toBe(200);
  const off = await start(deps({ evm: null }));
  expect((await call(off, EVM, evmBody())).status).toBe(404);
});

// ---------------- Stellar ----------------

const xlmBody = (entry: string, p: Record<string, unknown> = {}) => ({ entry, validUntilLedger: 1050, reason: 'REFILL', ...p });

test('signs a propose authorisation that the policy allows, exactly as asked', async () => {
  const d = deps();
  const ids: unknown[] = [];
  d.stellar!.transferId = async (...a) => { ids.push(a); return 'cd'.repeat(32); };
  const port = await start(d);
  const e = proposeEntry({ credential: me });
  const r = await call(port, XLM, xlmBody(e.xdr));
  expect(r.status).toBe(200);
  expect(ids).toEqual([[e.vault, e.to, 5n, '01'.repeat(32)]]);

  const signed = xdr.SorobanAuthorizationEntry.fromXDR(r.json.entry, 'base64');
  const asked = xdr.SorobanAuthorizationEntry.fromXDR(e.xdr, 'base64');
  expect(signed.rootInvocation().toXDR('base64')).toBe(asked.rootInvocation().toXDR('base64'));
  const c = signed.credentials().address();
  expect(c.signatureExpirationLedger()).toBe(1050);
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
    networkId: hash(Buffer.from(Networks.TESTNET)), nonce: c.nonce(),
    signatureExpirationLedger: c.signatureExpirationLedger(), invocation: signed.rootInvocation(),
  }));
  const [sig] = scValToNative(c.signature()) as { public_key: Buffer; signature: Buffer }[];
  expect(stellarKey.verify(hash(preimage.toXDR()), sig.signature)).toBe(true);

  expect(d.audit.signedSince('stellar-testnet', 0)).toBe(5n);
  expect([...d.audit.proposalsSigned('stellar-testnet')]).toEqual([`${e.vault}:${'cd'.repeat(32)}`]);
  expect(d.audit.signedRefills('stellar-testnet')[0].validUntil).toBe(1050);
});

test('refuses anything but a plain propose with this key as the second signer', async () => {
  const d = deps();
  const port = await start(d);
  const other = Keypair.random().publicKey();
  const cases: [string, string][] = [
    [proposeEntry({ fn: 'cancel', credential: me }).xdr, 'only propose is co-signed'],
    [proposeEntry({ fn: 'rescue', credential: me }).xdr, 'only propose is co-signed'],
    [proposeEntry({ credential: me, nested: 1 }).xdr, 'nested calls are not co-signed'],
    [proposeEntry({ credential: other }).xdr, 'this key is not the second signer'],
    [proposeEntry({ credential: me, b: other }).xdr, 'this key is not the second signer'],
  ];
  for (const [entry, why] of cases) {
    const r = await call(port, XLM, xlmBody(entry));
    expect([why, r.status, r.json.error]).toEqual([why, 403, why]);
  }
  expect((await call(port, XLM, xlmBody('AAAA'))).status).toBe(400);
  expect(d.audit.proposalsSigned('stellar-testnet').size).toBe(0);
});

test('refuses an authorisation that would outlive a short window or is already expired', async () => {
  const port = await start(deps());
  const e = proposeEntry({ credential: me }).xdr;
  expect((await call(port, XLM, xlmBody(e, { validUntilLedger: 1000 }))).status).toBe(403);
  expect((await call(port, XLM, xlmBody(e, { validUntilLedger: 1000 + 10_000 }))).status).toBe(403);
  expect((await call(port, XLM, xlmBody(e, { validUntilLedger: '1050' }))).status).toBe(400);
  expect((await call(port, XLM, xlmBody(e, { validUntilLedger: 1050 }))).status).toBe(200);
});

test('a Stellar policy violation is refused and logged under the vault transfer id', async () => {
  const d = deps();
  d.stellar!.facts = async () => hotFacts({ destinationKind: 'none' });
  const port = await start(d);
  const e = proposeEntry({ credential: me });
  const r = await call(port, XLM, xlmBody(e.xdr));
  expect(r.status).toBe(403);
  expect(r.json.error).toBe('destination not listed');
  expect(d.audit.proposalsSigned('stellar-testnet').size).toBe(0);
});

test('Stellar refills share one allowance under concurrency', async () => {
  const d = deps();
  const all3 = barrier(3);
  d.stellar!.facts = async () => { await all3(); return hotFacts(); };
  d.stellar!.settled = async () => true;
  let n = 0;
  d.stellar!.transferId = async () => (n++).toString(16).padStart(64, '0');
  const port = await start(d);
  const rs = await Promise.all([1, 2, 3].map((i) => call(port, XLM, xlmBody(proposeEntry({ credential: me, amount: 10n, salt: Buffer.alloc(32, i) }).xdr))));
  expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 403]);
});
