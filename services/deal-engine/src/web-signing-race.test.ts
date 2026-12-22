import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as shared from '@settlx/shared';

// The web app has no test runner of its own, and jest does not transform files outside this service: the browser's
// signing module (apps/web/src/signing.ts) is compiled here and run, with its two app imports stubbed and its
// `import.meta.env` replaced. Each test loads a fresh copy: the module's vault and key caches are module state.
//
// What is checked: a derivation started under one vault that finishes after lock() and useVault() of another is
// thrown away (LockedError), its secret zeroed, and never cached, so the new vault's session gets its own keys.
const source = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'signing.ts'), 'utf8')
  .replace(/import\.meta\.env/g, '__env');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

type Signing = {
  useVault: (s: Uint8Array) => void; lock: () => void;
  dealIdentity: (dealId: string) => Promise<{ address: string }>;
  registrationFor: (dealId: string) => Promise<{ publicKeyJwk: any; pqProof: string }>;
  LockedError: new () => Error;
};

/** A fresh signing module. `during` runs once, right after the named derivation has started (its await pending). */
function load(during: { pq?: () => void; ecdsa?: () => void } = {}) {
  const derived: { pq: Uint8Array[]; ecdsa: Uint8Array[] } = { pq: [], ecdsa: [] };
  const hooked = {
    ...shared,
    pqSeedFromVault: async (v: Uint8Array, salt: string) => {
      const p = shared.pqSeedFromVault(v, salt);
      const once = during.pq; during.pq = undefined; once?.();
      const seed = await p;
      derived.pq.push(seed);
      return seed;
    },
    dealKeyFromVault: async (v: Uint8Array, salt: string) => {
      const p = shared.dealKeyFromVault(v, salt);
      const once = during.ecdsa; during.ecdsa = undefined; once?.();
      const priv = await p;
      derived.ecdsa.push(priv);
      return priv;
    },
  };
  const stubs: Record<string, unknown> = {
    '@settlx/shared': hooked,
    './api': { api: { securexPq: async () => ({ scheme: 2, verifier: null }) } },
    './securex-rpc': { RPC_URL: 'http://127.0.0.1:9' },
  };
  const mod: { exports: Signing } = { exports: {} as Signing };
  new Function('module', 'exports', 'require', '__env', compiled)(mod, mod.exports, (m: string) => (m in stubs ? stubs[m] : require(m)), {});
  return { s: mod.exports, derived };
}

const A = new Uint8Array(32).fill(1);
const B = new Uint8Array(32).fill(2);
const DEAL = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

/** What a session opened on `vault` alone registers for the deal. */
async function fresh(vault: Uint8Array) {
  const { s } = load();
  s.useVault(vault);
  return { identity: await s.dealIdentity(DEAL), registration: await s.registrationFor(DEAL) };
}

describe('the browser signing module across lock() and useVault()', () => {
  it("throws away a deal key derived under the old vault, zeroed, and the new session derives the new vault's", async () => {
    const h = load({ ecdsa: () => { h.s.lock(); h.s.useVault(B); } });
    h.s.useVault(A);
    await expect(h.s.dealIdentity(DEAL)).rejects.toBeInstanceOf(h.s.LockedError);
    expect(h.derived.ecdsa).toHaveLength(1);
    expect(h.derived.ecdsa[0].every((b) => b === 0)).toBe(true);
    const now = (await h.s.dealIdentity(DEAL)).address;
    expect(now).toBe((await fresh(B)).identity.address);
    expect(now).not.toBe((await fresh(A)).identity.address);
  });

  it("throws away a post-quantum key derived under the old vault, seed zeroed, and registers the new vault's", async () => {
    const racing = load({ pq: () => { racing.s.lock(); racing.s.useVault(B); } });
    racing.s.useVault(A);
    await racing.s.dealIdentity(DEAL);
    await expect(racing.s.registrationFor(DEAL)).rejects.toBeInstanceOf(racing.s.LockedError);
    expect(racing.derived.pq).toHaveLength(1);
    expect(racing.derived.pq[0].every((b) => b === 0)).toBe(true);
    const got = await racing.s.registrationFor(DEAL);
    const b = (await fresh(B)).registration;
    expect(got.publicKeyJwk).toEqual(b.publicKeyJwk);
    expect(got.publicKeyJwk.pq.publicKey).not.toEqual((await fresh(A)).registration.publicKeyJwk.pq.publicKey);
  });

  it('zeroes the post-quantum seed after a derivation that completes, and keeps the key for the session', async () => {
    const h = load();
    h.s.useVault(A);
    const first = await h.s.registrationFor(DEAL);
    expect(h.derived.pq).toHaveLength(1);
    expect(h.derived.pq[0].every((b) => b === 0)).toBe(true);
    expect((await h.s.registrationFor(DEAL)).publicKeyJwk).toEqual(first.publicKeyJwk);
    expect(h.derived.pq).toHaveLength(1);
  });
});
