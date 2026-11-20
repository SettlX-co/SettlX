import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false, destinationCompromised: false, hotBalance: 0n,
  sourceServerHealthy: true, ...p,
});

/** Every line of the audit log file of `d`, parsed. */
const logLines = (d: Deps) => readFileSync((d.audit as any).path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function deps(overrides: Partial<Deps> = {}): Deps {
  return {
    hmacKey: key,
    audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.jsonl')),
    limits: {
      'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
      'stellar-testnet': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
    },
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(), settled: async () => 'open' as const },
    stellar: {
      keypair: stellarKey, passphrase: Networks.TESTNET,
      facts: async () => hotFacts(), settled: async () => 'open' as const,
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

test('a move out of a vault whose server key is declared is refused, logged, and counts nothing', async () => {
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts({ sourceServerHealthy: false }), settled: async () => 'open' as const } });
  const port = await start(d);
  const r = await call(port, EVM, evmBody());
  expect(r).toEqual({ status: 403, json: { error: 'source server key declared' } });
  expect(d.audit.signedSince('ethereum-sepolia', 0)).toBe(0n);
  expect(d.audit.openRefills('ethereum-sepolia')).toEqual([]);
});

test('a rotation out of such a vault into a co-owned registry vault is signed, and counts toward no refill limit', async () => {
  const toVault = { destinationKind: 'vault' as const, destinationFromRegistry: true, destinationOwnersOk: true, destinationOwnersHealthy: true, sourceServerHealthy: false };
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(toVault), settled: async () => 'open' as const } });
  const port = await start(d);
  expect((await call(port, EVM, evmBody({ reason: 'ROTATION' }))).status).toBe(200);
  expect(d.audit.signedSince('ethereum-sepolia', 0)).toBe(0n);
  expect(d.audit.openRefills('ethereum-sepolia')).toEqual([]);
  expect((await call(port, EVM, evmBody({ reason: 'SPREAD' }))).json).toEqual({ error: 'source server key declared' });
});

test('a rotation out of a delisted registry vault is signed; a spread or refill out of it is refused', async () => {
  const delisted = { vaultListed: false, destinationKind: 'vault' as const, destinationFromRegistry: true, destinationOwnersOk: true, destinationOwnersHealthy: true };
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(delisted), settled: async () => 'open' as const } });
  const port = await start(d);
  expect((await call(port, EVM, evmBody({ reason: 'ROTATION' }))).status).toBe(200);
  expect((await call(port, EVM, evmBody({ reason: 'SPREAD' }))).json).toEqual({ error: 'vault not listed' });
  expect(d.audit.openRefills('ethereum-sepolia')).toEqual([]);
});

test('a rotation into a vault of the next co-signer is signed; a spread into it is refused', async () => {
  const next = { destinationKind: 'vault' as const, destinationFromRegistry: true, destinationOwnersOk: false, destinationOwnersNext: true, destinationOwnersHealthy: true };
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(next), settled: async () => 'open' as const } });
  const port = await start(d);
  expect((await call(port, EVM, evmBody({ reason: 'ROTATION' }))).status).toBe(200);
  expect((await call(port, EVM, evmBody({ reason: 'SPREAD' }))).json)
    .toEqual({ error: 'destination vault not co-owned by the co-signer and cold key' });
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
      chainId: 11155111n, wallet: evmKey, settled: async () => 'open' as const,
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
      chainId: 11155111n, wallet: evmKey, settled: async () => 'spent' as const,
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
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(), settled: async (_v, id) => (spent.has(id) ? 'spent' : 'open') },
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

/**
 * Review rr2 M1: the deal-engine host times a pending refill's `execute` to
 * land between the co-signer's two chain reads (the settlement state of its
 * pending refills, and the facts with the hot wallet's balance). Whichever
 * read comes first, the refill must be counted at least once.
 */
describe.each(['evm', 'stellar'] as const)('a refill executed between the two chain reads (%s)', (net) => {
  test('is counted twice, never zero times: the next refill is refused', async () => {
    const chain = { hot: 0n, spent: new Set<string>(), pending: new Map<string, bigint>() };
    let landAfterNextRead = false;
    /** Block N+1 lands right after whichever read of the request came first: every pending refill executes. */
    const land = () => {
      if (!landAfterNextRead) return;
      for (const [id, amount] of chain.pending) { chain.hot += amount; chain.spent.add(id); }
      chain.pending.clear();
      landAfterNextRead = false;
    };
    const facts = async () => { const f = hotFacts({ hotBalance: chain.hot }); land(); return f; };
    const settled = async (id: string) => { const s = chain.spent.has(id) ? 'spent' as const : 'open' as const; land(); return s; };
    const limits = { perMove: 100n, per24h: 1000n, hotCeiling: 100n };
    const d = deps({
      limits: { 'ethereum-sepolia': limits, 'stellar-testnet': limits },
      evm: { chainId: 11155111n, wallet: evmKey, facts, settled: (_v, id) => settled(id) },
    });
    d.stellar!.facts = facts;
    d.stellar!.settled = (_v, id) => settled(id);
    d.stellar!.transferId = async (_v, _to, _amount, salt) => salt;
    const port = await start(d);

    let n = 0;
    const refill = async () => {
      if (net === 'evm') {
        const b = evmBody({ amount: '100' });
        return { r: await call(port, EVM, b), id: evmTransferId(b.to, 100n, b.salt) };
      }
      const salt = Buffer.alloc(32, ++n);
      return { r: await call(port, XLM, xlmBody(proposeEntry({ credential: me, amount: 100n, salt }).xdr)), id: salt.toString('hex') };
    };
    // A refill of exactly the ceiling into an empty hot wallet, proposed on chain and pending.
    const first = await refill();
    expect(first.r.status).toBe(200);
    chain.pending.set(first.id, 100n);
    // It executes between the two reads of the next request: hot 100 + pending 100 + new 100 > 100.
    landAfterNextRead = true;
    const second = await refill();
    expect(landAfterNextRead).toBe(false); // the execute did land inside the request
    expect(second.r).toEqual({ status: 403, json: { error: 'refill would overfill the hot wallet' } });
  });
});

test('a failing chain read answers 500 and signs nothing', async () => {
  const d = deps({ evm: { chainId: 11155111n, wallet: evmKey, settled: async () => 'open' as const, facts: async () => { throw new Error('rpc down'); } } });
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
  expect(d.audit.openRefills('stellar-testnet')[0].validUntil).toBe(1050);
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
  expect(logLines(d).map((x) => [x.network, x.id, x.decision, x.count]))
    .toEqual([['stellar-testnet', `${e.vault}:${'cd'.repeat(32)}`, 'refused: destination not listed', 1]]);
});

// Review rr2 M4, the PoC inverted: refusals that cost no chain read cannot grow the log without bound.
test('a stream of refused requests writes one line a minute per refusal, with its count', async () => {
  let now = Date.now();
  let rpcReads = 0;
  const d = deps({ now: () => now });
  d.stellar!.latestLedger = async () => { rpcReads++; return 1000; };
  d.stellar!.facts = async () => { rpcReads++; return hotFacts(); };
  const port = await start(d);
  // fn is not `propose`: refused on its shape, before any chain read. Signed at the co-signer's own clock.
  const junk = () => {
    const s = JSON.stringify(xlmBody(proposeEntry({ credential: me, fn: 'x'.repeat(32) }).xdr));
    return send(port, XLM, s, { ...signRequest(key, 'POST', XLM, s, now) });
  };
  for (let i = 0; i < 200; i++) expect((await junk()).status).toBe(403);
  now += 61_000;
  expect((await junk()).status).toBe(403);
  expect(rpcReads).toBe(0);
  expect(logLines(d).map((x) => [x.decision, x.count])).toEqual([
    ['refused: only propose is co-signed', 1],
    ['refused: only propose is co-signed', 200],
  ]);
});

test('an expired authorisation frees only itself: the same transfer signed again counts as pending', async () => {
  let latest = 1000;
  const d = deps({ limits: { 'stellar-testnet': { perMove: 10n, per24h: 1000n, hotCeiling: 15n } } });
  d.stellar!.latestLedger = async () => latest;
  // Same (vault, to, amount, salt) -> same id, as on chain.
  d.stellar!.transferId = async (vault, to, amount, salt) => createHash('sha256').update(`${vault}${to}${amount}${salt}`).digest('hex');
  d.stellar!.settled = async (_v, _id, validUntil) => (validUntil !== undefined && latest > validUntil ? 'expired' : 'open');
  const port = await start(d);
  const same = proposeEntry({ credential: me, amount: 10n, salt: Buffer.alloc(32, 9) });
  expect((await call(port, XLM, xlmBody(same.xdr, { validUntilLedger: 1050 }))).status).toBe(200);
  latest = 1100; // the first authorisation expired unused
  expect((await call(port, XLM, xlmBody(same.xdr, { validUntilLedger: 1150 }))).status).toBe(200); // re-signed: allowed
  const another = proposeEntry({ credential: me, amount: 10n, salt: Buffer.alloc(32, 8) });
  const r = await call(port, XLM, xlmBody(another.xdr, { validUntilLedger: 1150 }));
  expect(r.status).toBe(403); // the re-signed 10 is still pending: 10 + 10 > 15
  expect(r.json.error).toBe('refill would overfill the hot wallet');
});

test('a spent id settles every record of it, on EVM too', async () => {
  const spent = new Set<string>();
  const d = deps({
    limits: { 'ethereum-sepolia': { perMove: 10n, per24h: 1000n, hotCeiling: 25n } },
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => hotFacts(), settled: async (_v, id) => (spent.has(id) ? 'spent' : 'open') },
  });
  const port = await start(d);
  const b = evmBody({ amount: '10' });
  expect((await call(port, EVM, b)).status).toBe(200);
  expect((await call(port, EVM, b)).status).toBe(200); // the same tuple twice: both count (20)
  expect((await call(port, EVM, evmBody({ amount: '10' }))).status).toBe(403);
  spent.add(evmTransferId(b.to, 10n, b.salt)); // only one can ever run; once spent, neither counts
  expect((await call(port, EVM, evmBody({ amount: '10' }))).status).toBe(200);
});

test('once an audit append fails, nothing more is signed until restart', async () => {
  const p = join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.jsonl');
  const d = deps({ audit: AuditLog.open(p) });
  const port = await start(d);
  expect((await call(port, EVM, evmBody())).status).toBe(200);
  rmSync(p);
  mkdirSync(p); // the log path is now a directory: the next append fails
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const r = await call(port, EVM, evmBody());
  expect(r.status).toBe(500);
  expect(r.json.signature).toBeUndefined();
  rmSync(p, { recursive: true }); // the disk "recovers"; the service must not
  const after = await call(port, EVM, evmBody());
  expect(after.status).toBe(503);
  expect(after.json.signature).toBeUndefined();
  expect((await call(port, XLM, xlmBody(proposeEntry({ credential: me }).xdr))).status).toBe(503);
  quiet.mockRestore();
});

test('a hung chain read times out, refuses, and does not block the queue', async () => {
  let hang = true;
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const d = deps({
    rpcTimeoutMs: 50,
    evm: {
      chainId: 11155111n, wallet: evmKey, settled: async () => 'open' as const,
      facts: () => (hang ? new Promise<BaseFacts>(() => undefined) : Promise.resolve(hotFacts())),
    },
  });
  d.stellar!.latestLedger = () => new Promise<number>(() => undefined);
  const port = await start(d);
  const r = await call(port, EVM, evmBody());
  expect(r.status).toBe(503);
  expect(r.json.signature).toBeUndefined();
  hang = false;
  expect((await call(port, EVM, evmBody())).status).toBe(200);
  expect((await call(port, XLM, xlmBody(proposeEntry({ credential: me }).xdr))).status).toBe(503);
  expect(d.audit.proposalsSigned('ethereum-sepolia').size).toBe(1);
  expect(d.audit.proposalsSigned('stellar-testnet').size).toBe(0);
  expect(quiet).toHaveBeenCalledTimes(2);
  quiet.mockRestore();
});

test('Stellar refills share one allowance under concurrency', async () => {
  const d = deps();
  const all3 = barrier(3);
  d.stellar!.facts = async () => { await all3(); return hotFacts(); };
  d.stellar!.settled = async () => 'spent';
  let n = 0;
  d.stellar!.transferId = async () => (n++).toString(16).padStart(64, '0');
  const port = await start(d);
  const rs = await Promise.all([1, 2, 3].map((i) => call(port, XLM, xlmBody(proposeEntry({ credential: me, amount: 10n, salt: Buffer.alloc(32, i) }).xdr))));
  expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 403]);
});
