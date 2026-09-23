# Vault Foundations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the vault able to unlock from a passkey, hold its recovery shares across user/device/platform, and derive Ed25519 keys — without changing anything about how deals settle.

**Architecture:** All changes land in `packages/shared` (crypto), `apps/web` (ceremonies), and two small server surfaces (PRF extension in the WebAuthn options, a device-holder public key). Nothing in `release.orchestrator.ts` or the escrow path is touched. Settlement starts using this in Plan 2.

**Tech Stack:** TypeScript, WebCrypto (HKDF/AES-GCM/Ed25519), `@simplewebauthn/server` v13 and `@simplewebauthn/browser`, `@stellar/stellar-sdk`, `@securex/core` (linked), jest.

## Global Constraints

- `pnpm` is **not on PATH** in this environment. Every command runs as `corepack pnpm ...`.
- Never add a `Co-Authored-By` trailer to a commit.
- The wrapped-vault blob is versioned. Existing `v: 1` (passphrase) blobs must keep unwrapping — do not remove the passphrase path in this plan.
- `VAULT_HOLDERS[i]` must correspond to `CORE_SLOTS[i]` and to `commitments[i]`. Reordering one list without the others checks a holder's share against another holder's commitment.
- `@settlx/shared` must not import `@securex/core`. Share crypto arrives through the injected `ShareCrypto` interface.
- Ed25519 and secp256k1 derivations must use distinct HKDF info strings.

---

### Task 1: PRF-wrapped vault blob

**Files:**
- Modify: `packages/shared/src/vault.ts`
- Test: `packages/shared/src/vault.test.ts`

**Interfaces:**
- Consumes: `newVaultSecret()`, `WrappedVault` (both already in `vault.ts`).
- Produces: `PrfWrappedVault`, `AnyWrappedVault`, `newPrfSalt(): Uint8Array`, `wrapVaultWithPrf(vault, prfOutput, salt): Promise<PrfWrappedVault>`, `unwrapVaultWithPrf(blob, prfOutput): Promise<Uint8Array>`.

- [ ] **Step 1: Write the failing test**

Append to `packages/shared/src/vault.test.ts`:

```ts
import {
  newVaultSecret, newPrfSalt, wrapVaultWithPrf, unwrapVaultWithPrf,
} from './vault';

describe('PRF-wrapped vault', () => {
  it('round-trips under the same PRF output', async () => {
    const vault = newVaultSecret();
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const salt = newPrfSalt();

    const blob = await wrapVaultWithPrf(vault, prf, salt);
    expect(blob.v).toBe(2);

    const back = await unwrapVaultWithPrf(blob, prf);
    expect(Array.from(back)).toEqual(Array.from(vault));
  });

  it('refuses a different PRF output', async () => {
    const vault = newVaultSecret();
    const salt = newPrfSalt();
    const blob = await wrapVaultWithPrf(vault, crypto.getRandomValues(new Uint8Array(32)), salt);

    await expect(
      unwrapVaultWithPrf(blob, crypto.getRandomValues(new Uint8Array(32))),
    ).rejects.toThrow();
  });

  it('carries the salt so the client can re-evaluate the PRF', async () => {
    const salt = newPrfSalt();
    const blob = await wrapVaultWithPrf(
      newVaultSecret(), crypto.getRandomValues(new Uint8Array(32)), salt,
    );
    expect(Buffer.from(blob.salt, 'base64')).toEqual(Buffer.from(salt));
  });

  it('rejects a v1 blob', async () => {
    const bad = { v: 1, salt: 'x', iv: 'y', sealed: 'z' } as any;
    await expect(
      unwrapVaultWithPrf(bad, crypto.getRandomValues(new Uint8Array(32))),
    ).rejects.toThrow(/version/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/shared && corepack pnpm exec jest src/vault.test.ts -t "PRF-wrapped vault"`
Expected: FAIL — `newPrfSalt is not a function`.

- [ ] **Step 3: Write minimal implementation**

Add to `packages/shared/src/vault.ts`, after the `WrappedVault` interface:

```ts
/**
 * A vault wrapped under a key-encryption key from a passkey's PRF output.
 *
 * `salt` is the PRF *evaluation input*, not a KDF salt: the client must present
 * it to the authenticator to get the same output back, so it is stored beside
 * the ciphertext and is not secret. The PRF output itself never leaves the
 * browser and never reaches the server.
 */
export interface PrfWrappedVault {
  readonly v: 2;
  readonly salt: string;
  readonly iv: string;
  readonly sealed: string;
}

export type AnyWrappedVault = WrappedVault | PrfWrappedVault;

/** A fresh PRF evaluation input. Stored with the blob; never secret. */
export function newPrfSalt(): Uint8Array {
  const out = new Uint8Array(SALT_BYTES * 2);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * HKDF the PRF output into an AES key rather than using it raw.
 *
 * The info string is domain separation. A passkey's PRF can be evaluated for
 * more than one purpose, and two purposes that happened to share an evaluation
 * salt would otherwise share a key.
 */
async function kekFromPrf(prfOutput: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  if (prfOutput.length < 32) {
    throw new Error(`PRF output must be at least 32 bytes, got ${prfOutput.length}`);
  }
  const base = await subtle().importKey('raw', prfOutput as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode('settlx:vault:prf:v2') as BufferSource,
    },
    base,
    256,
  );
  return subtle().importKey('raw', bits, 'AES-GCM', false, usage);
}

export async function wrapVaultWithPrf(
  vault: Uint8Array,
  prfOutput: Uint8Array,
  salt: Uint8Array,
): Promise<PrfWrappedVault> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const key = await kekFromPrf(prfOutput, ['encrypt']);
  const sealed = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, vault as BufferSource),
  );
  return { v: 2, salt: b64(salt), iv: b64(iv), sealed: b64(sealed) };
}

export async function unwrapVaultWithPrf(
  blob: PrfWrappedVault,
  prfOutput: Uint8Array,
): Promise<Uint8Array> {
  if (blob?.v !== 2) throw new Error(`unknown wrapped-vault version ${JSON.stringify(blob?.v)}`);
  const key = await kekFromPrf(prfOutput, ['decrypt']);
  const out = new Uint8Array(
    await subtle().decrypt(
      { name: 'AES-GCM', iv: unb64(blob.iv) as BufferSource },
      key,
      unb64(blob.sealed) as BufferSource,
    ),
  );
  if (out.length !== VAULT_BYTES) {
    throw new Error(`decrypted vault is ${out.length} bytes, not ${VAULT_BYTES}`);
  }
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/shared && corepack pnpm exec jest src/vault.test.ts`
Expected: PASS, including the pre-existing v1 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/vault.ts packages/shared/src/vault.test.ts
git commit -m "A vault can be wrapped under a passkey's PRF output"
```

---

### Task 2: Ed25519 derivation from the vault

**Files:**
- Modify: `packages/shared/src/vault.ts`
- Test: `packages/shared/src/vault.test.ts`

**Interfaces:**
- Consumes: the vault secret, `subtle()`.
- Produces: `stellarSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array>` — 32 bytes, usable directly as a Stellar Ed25519 seed.

- [ ] **Step 1: Write the failing test**

```ts
import { dealKeyFromVault, stellarSeedFromVault } from './vault';

describe('stellarSeedFromVault', () => {
  it('is deterministic for a vault and salt', async () => {
    const vault = newVaultSecret();
    const a = await stellarSeedFromVault(vault, 'deal:abc');
    const b = await stellarSeedFromVault(vault, 'deal:abc');
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(a).toHaveLength(32);
  });

  it('differs per salt', async () => {
    const vault = newVaultSecret();
    const a = await stellarSeedFromVault(vault, 'deal:abc');
    const b = await stellarSeedFromVault(vault, 'deal:def');
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  // The whole point of the separate info string: a leaked key on one chain
  // must not be the key on the other.
  it('is independent of the secp256k1 derivation at the same salt', async () => {
    const vault = newVaultSecret();
    const ed = await stellarSeedFromVault(vault, 'deal:abc');
    const k1 = await dealKeyFromVault(vault, 'deal:abc');
    expect(Array.from(ed)).not.toEqual(Array.from(k1));
  });

  it('rejects a wrong-sized vault', async () => {
    await expect(stellarSeedFromVault(new Uint8Array(16), 'x')).rejects.toThrow(/32 bytes/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/shared && corepack pnpm exec jest src/vault.test.ts -t stellarSeedFromVault`
Expected: FAIL — `stellarSeedFromVault is not a function`.

- [ ] **Step 3: Write minimal implementation**

Add to `packages/shared/src/vault.ts`:

```ts
/**
 * A Stellar Ed25519 seed, from the vault secret.
 *
 * No scalar-validity loop, unlike `dealKeyFromVault`: every 32-byte string is a
 * valid Ed25519 seed, because the scalar is derived by hashing and clamping
 * inside the signature scheme rather than being the seed itself.
 *
 * The `stellar:` info prefix is load-bearing. Deriving both curves from the
 * same HKDF output would mean a key leaked on one chain is the key on the
 * other, which is the opposite of what per-deal derivation is for.
 */
export async function stellarSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const base = await subtle().importKey('raw', vault as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode(`stellar:${salt}`) as BufferSource,
    },
    base,
    256,
  );
  return new Uint8Array(bits);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/shared && corepack pnpm exec jest src/vault.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/vault.ts packages/shared/src/vault.test.ts
git commit -m "Derive Stellar Ed25519 seeds from the same vault"
```

---

### Task 3: Holders become user / device / platform

**Files:**
- Modify: `packages/shared/src/vault-recovery.ts`
- Test: `packages/shared/src/vault-recovery.test.ts`

**Interfaces:**
- Consumes: `ShareCrypto` (unchanged), `CORE_SLOTS` (unchanged).
- Produces: `VaultHolder = 'user' | 'device' | 'platform'`, `VAULT_HOLDERS = ['user','device','platform']`. `splitVault` and `recoverVault` signatures are unchanged.

**Why:** today the holders are `user`, `admin-a`, `admin-b`. Two of three shares are the platform's, so two colluding admins can assemble any user's vault silently and hold every deal key that user will ever have. `vault-recovery.ts` names this as an unmitigated product decision. One platform share ends it.

- [ ] **Step 1: Write the failing test**

Add to `packages/shared/src/vault-recovery.test.ts`:

```ts
import { VAULT_HOLDERS, splitVault, recoverVault } from './vault-recovery';

describe('holder set', () => {
  it('is user, device, platform — one platform share, not two', () => {
    expect(VAULT_HOLDERS).toEqual(['user', 'device', 'platform']);
    expect(VAULT_HOLDERS.filter((h) => h.startsWith('admin'))).toHaveLength(0);
  });

  it('recovers from device + platform when the user share is gone', async () => {
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
    const keys = makeHolderKeys();   // the helper the existing tests use
    const record = await splitVault(core, Buffer.from(secret), {
      user: keys.user.publicKey, device: keys.device.publicKey, platform: keys.platform.publicKey,
    });
    const back = await recoverVault(core, record, [
      { holder: 'device', privateKeyHex: keys.device.privateKey },
      { holder: 'platform', privateKeyHex: keys.platform.privateKey },
    ]);
    expect(Buffer.compare(back, secret)).toBe(0);
  });
});
```

This file uses the **real** `@securex/core` (`core = require('@securex/core')` at line 27), not a test double, so the holder public keys must be real secp256k1 keys. Read the existing tests first and reuse whatever they already build keys with; rename their `admin-a`/`admin-b` references to `device`/`platform` in this same step, since they are the same positional slots.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/shared && corepack pnpm exec jest src/vault-recovery.test.ts`
Expected: FAIL — `VAULT_HOLDERS` is `['user','admin-a','admin-b']`.

- [ ] **Step 3: Write minimal implementation**

In `packages/shared/src/vault-recovery.ts`:

```ts
/**
 * The three holders of a user's vault shares.
 *
 * `user` is a key the user exports at vault creation and keeps out of band —
 * a password manager, paper. It is the last resort, needed only when both the
 * passkey and the device are gone.
 *
 * `device` is generated per browser and held locally.
 *
 * `platform` is SettlX's, in KMS. It is ONE share, deliberately: the previous
 * split gave the platform two, which meant two colluding admins could assemble
 * any user's vault silently and hold every deal key that user would ever have.
 */
export type VaultHolder = 'user' | 'device' | 'platform';
export const VAULT_HOLDERS: readonly VaultHolder[] = ['user', 'device', 'platform'] as const;
```

And in `splitVault`, the returned object:

```ts
    shares: {
      user: b64(wrapped[coreSlotFor('user')]),
      device: b64(wrapped[coreSlotFor('device')]),
      platform: b64(wrapped[coreSlotFor('platform')]),
    },
```

Update the `coreSlotFor` docblock: `/** `user` -> `buyer`, `device` -> `seller`, `platform` -> `platform`. */`

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/shared && corepack pnpm exec jest`
Expected: PASS, whole package.

- [ ] **Step 5: Verify nothing else referenced the old names**

Run: `grep -rn "admin-a\|admin-b" --include=*.ts packages services apps | grep -v node_modules | grep -v dist`
Expected: no output. Fix any hits — `services/deal-engine/src/vault-recover.ts` and the `/v1/vault/holders` route are the likely ones.

- [ ] **Step 6: Check whether any vault rows exist that would need re-splitting**

A stored vault's `shares` jsonb is keyed by holder name. Rows written under the
old names cannot be recovered once the code expects the new ones.

Run against each environment's database:

```sql
SELECT count(*), jsonb_object_keys(shares) FROM user_vaults GROUP BY 2;
```

Expected: zero rows, in which case there is nothing to migrate and this plan
needs no data migration. **If rows exist, stop** — they need a migration that
re-keys `shares` and re-wraps the user's share to a new holder key, which is
not in this plan and must not be improvised.

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/vault-recovery.ts packages/shared/src/vault-recovery.test.ts
git commit -m "The platform holds one vault share, not two"
```

---

### Task 4: Serve the PRF extension in WebAuthn options

**Files:**
- Modify: `services/deal-engine/src/mfa.ts:247` (`beginWebAuthnRegistration`), `services/deal-engine/src/mfa.ts:330` (`beginWebAuthnAssertion`)
- Test: `services/deal-engine/src/mfa.test.ts`

**Interfaces:**
- Consumes: `generateRegistrationOptions`, `generateAuthenticationOptions` from `@simplewebauthn/server`.
- Produces: both functions accept an optional `prfSalt?: Uint8Array` and, when given, emit `extensions.prf.eval.first`.

**Note:** the PRF *output* never reaches the server. Only the evaluation salt goes out in the options; the browser reads the result from `getClientExtensionResults()`. `completeWebAuthnAssertion` is unchanged.

- [ ] **Step 1: Write the failing test**

```ts
describe('PRF extension', () => {
  it('asks the authenticator to evaluate PRF when a salt is supplied', async () => {
    const salt = new Uint8Array(32).fill(7);
    const opts = await beginWebAuthnAssertion(subject, 'LOGIN', null, salt);
    expect(opts.extensions?.prf?.eval?.first).toBeDefined();
  });

  it('omits the extension when no salt is supplied', async () => {
    const opts = await beginWebAuthnAssertion(subject, 'LOGIN');
    expect(opts.extensions?.prf).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/deal-engine && corepack pnpm exec jest src/mfa.test.ts -t "PRF extension"`
Expected: FAIL — extension is undefined in the first case.

- [ ] **Step 3: Write minimal implementation**

Change the signature and add the extension in `beginWebAuthnAssertion`:

```ts
export async function beginWebAuthnAssertion(
  subject: Subject,
  purpose: 'LOGIN' | 'STEP_UP',
  action?: string | null,
  prfSalt?: Uint8Array,
) {
  const challenge = await issueChallenge({ subjectId: subject.id, purpose, action: action ?? null });
  const creds = await credentialsFor(subject.id);

  return generateAuthenticationOptions({
    rpID: rpID(),
    challenge,
    allowCredentials: creds.map((c) => ({
      id: c.credentialId!,
      transports: (c.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
    })),
    userVerification: 'required',
    // The salt goes out; the PRF output comes back only to the browser and is
    // never sent here. The server cannot derive the vault key.
    ...(prfSalt ? { extensions: { prf: { eval: { first: prfSalt } } } } : {}),
  });
}
```

Apply the same optional `prfSalt` parameter and spread to `beginWebAuthnRegistration`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/deal-engine && corepack pnpm exec jest src/mfa.test.ts`
Expected: PASS.

- [ ] **Step 5: Wire the route to forward the salt**

`beginWebAuthnAssertion` now accepts a salt, but nothing passes one. In
`services/deal-engine/src/server.ts`, in the
`POST /v1/auth/mfa/webauthn/login/begin` handler, read it from the body and
forward it:

```ts
  const { prfSalt } = (req.body as any) ?? {};
  // base64 from the browser. A malformed salt must not become a silent
  // undefined: the client would then unlock against a KEK derived from a
  // different evaluation and be told its vault is corrupt.
  let salt: Uint8Array | undefined;
  if (prfSalt !== undefined) {
    if (typeof prfSalt !== 'string') {
      return reply.code(400).send({ error: 'prfSalt must be base64' });
    }
    salt = new Uint8Array(Buffer.from(prfSalt, 'base64'));
    if (salt.length < 16) {
      return reply.code(400).send({ error: 'prfSalt is too short' });
    }
  }
  const options = await beginWebAuthnAssertion(subject, 'LOGIN', null, salt);
```

Read the handler first — keep whatever it already does to resolve `subject`
and to return the options.

- [ ] **Step 6: Verify the route compiles and the suite still passes**

Run: `cd services/deal-engine && corepack pnpm exec tsc -b && corepack pnpm test`
Expected: no type errors; all tests pass.

- [ ] **Step 7: Commit**

```bash
git add services/deal-engine/src/mfa.ts services/deal-engine/src/mfa.test.ts services/deal-engine/src/server.ts
git commit -m "Ask the authenticator for a PRF evaluation when one is wanted"
```

---

### Task 5: Unlock the vault with a passkey in the browser

**Files:**
- Create: `apps/web/src/vault-unlock.ts`
- Test: `apps/web/src/vault-unlock.test.ts`
- Modify: `apps/web/src/api.ts` (add `beginVaultUnlock()`)

**Interfaces:**
- Consumes: `unwrapVaultWithPrf`, `wrapVaultWithPrf`, `newPrfSalt`, `newVaultSecret` from `@settlx/shared`; `useVault` from `./signing`; `startAuthentication` from `@simplewebauthn/browser`.
- Produces: `createVaultWithPasskey(userId: string): Promise<{ wrapped: PrfWrappedVault }>`, `unlockVaultWithPasskey(wrapped: PrfWrappedVault): Promise<void>` (calls `useVault` and returns nothing).

- [ ] **Step 1: Write the failing test**

```ts
import { newVaultSecret, newPrfSalt, wrapVaultWithPrf } from '@settlx/shared';
import { unlockVaultWithPasskey, PrfUnsupportedError } from './vault-unlock';
import { isUnlocked, lock } from './signing';

const prf = new Uint8Array(32).fill(3);

jest.mock('@simplewebauthn/browser', () => ({
  startAuthentication: jest.fn(async () => ({
    clientExtensionResults: { prf: { results: { first: new Uint8Array(32).fill(3).buffer } } },
  })),
}));

describe('unlockVaultWithPasskey', () => {
  afterEach(() => lock());

  it('opens the vault from the PRF result', async () => {
    const secret = newVaultSecret();
    const wrapped = await wrapVaultWithPrf(secret, prf, newPrfSalt());
    await unlockVaultWithPasskey(wrapped);
    expect(isUnlocked()).toBe(true);
  });

  it('fails closed when the authenticator returns no PRF result', async () => {
    const { startAuthentication } = require('@simplewebauthn/browser');
    startAuthentication.mockResolvedValueOnce({ clientExtensionResults: {} });
    const wrapped = await wrapVaultWithPrf(newVaultSecret(), prf, newPrfSalt());
    await expect(unlockVaultWithPasskey(wrapped)).rejects.toThrow(PrfUnsupportedError);
    expect(isUnlocked()).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/web && corepack pnpm exec jest src/vault-unlock.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

Create `apps/web/src/vault-unlock.ts`:

```ts
import { startAuthentication } from '@simplewebauthn/browser';
import {
  newVaultSecret, newPrfSalt, wrapVaultWithPrf, unwrapVaultWithPrf,
  type PrfWrappedVault,
} from '@settlx/shared';
import { useVault } from './signing';
import { api } from './api';

/**
 * The authenticator did not return a PRF result.
 *
 * There is no passphrase fallback by design, so this is terminal for that
 * device rather than a prompt to try another way. Failing closed matters: a
 * silent fallback to something weaker is how a hardware-backed key becomes a
 * password nobody chose.
 */
export class PrfUnsupportedError extends Error {
  constructor() {
    super('this device cannot derive a vault key from its passkey');
    this.name = 'PrfUnsupportedError';
  }
}

function prfResult(assertion: any): Uint8Array {
  const first = assertion?.clientExtensionResults?.prf?.results?.first;
  if (!first) throw new PrfUnsupportedError();
  return new Uint8Array(first);
}

async function evaluatePrf(salt: Uint8Array): Promise<Uint8Array> {
  const options = await api.beginVaultUnlock(salt);
  return prfResult(await startAuthentication({ optionsJSON: options }));
}

/** Open the vault for this tab. The PRF output never leaves this function. */
export async function unlockVaultWithPasskey(wrapped: PrfWrappedVault): Promise<void> {
  const salt = Uint8Array.from(atob(wrapped.salt), (c) => c.charCodeAt(0));
  const prf = await evaluatePrf(salt);
  const secret = await unwrapVaultWithPrf(wrapped, prf);
  try {
    useVault(secret);
  } finally {
    secret.fill(0);
    prf.fill(0);
  }
}

/** First vault for a user. Returns the blob for the caller to POST. */
export async function createVaultWithPasskey(): Promise<{ wrapped: PrfWrappedVault }> {
  const salt = newPrfSalt();
  const prf = await evaluatePrf(salt);
  const secret = newVaultSecret();
  try {
    return { wrapped: await wrapVaultWithPrf(secret, prf, salt) };
  } finally {
    secret.fill(0);
    prf.fill(0);
  }
}
```

Add to the `api` object literal in `apps/web/src/api.ts` (line 458), using the
existing `req(method, path, body)` helper (line 88) — there is no bare `post`:

```ts
  beginVaultUnlock: (prfSalt: Uint8Array) =>
    req<any>('POST', '/v1/auth/mfa/webauthn/login/begin', {
      prfSalt: btoa(String.fromCharCode(...prfSalt)),
    }),
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd apps/web && corepack pnpm exec jest src/vault-unlock.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/vault-unlock.ts apps/web/src/vault-unlock.test.ts apps/web/src/api.ts
git commit -m "Unlock the vault with a passkey, with no weaker fallback"
```

---

### Task 6: A device share the browser holds

**Files:**
- Create: `apps/web/src/device-holder.ts`
- Test: `apps/web/src/device-holder.test.ts`

**Interfaces:**
- Consumes: `ethers` (already a dependency of `apps/web`).
- Produces: `deviceHolderKey(): { publicKey: string; privateKey: string }` — creates and persists a secp256k1 keypair in `localStorage` on first call, returns the same one after.

**Why secp256k1:** `@securex/core`'s ECIES wraps shares to secp256k1 public keys. The device holder is a share-wrapping key, not a signing key, so it never touches a chain.

- [ ] **Step 1: Write the failing test**

```ts
import { deviceHolderKey, DEVICE_HOLDER_STORAGE_KEY } from './device-holder';

describe('deviceHolderKey', () => {
  beforeEach(() => localStorage.clear());

  it('creates a keypair on first use and reuses it after', () => {
    const a = deviceHolderKey();
    const b = deviceHolderKey();
    expect(a.privateKey).toBe(b.privateKey);
    expect(a.publicKey).toMatch(/^0x0[23][0-9a-f]{64}$/);
  });

  it('persists across a reload', () => {
    const first = deviceHolderKey().publicKey;
    expect(localStorage.getItem(DEVICE_HOLDER_STORAGE_KEY)).toBeTruthy();
    expect(deviceHolderKey().publicKey).toBe(first);
  });

  it('replaces a corrupted entry rather than throwing', () => {
    localStorage.setItem(DEVICE_HOLDER_STORAGE_KEY, 'not-a-key');
    expect(() => deviceHolderKey()).not.toThrow();
    expect(deviceHolderKey().publicKey).toMatch(/^0x0[23]/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/web && corepack pnpm exec jest src/device-holder.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

Create `apps/web/src/device-holder.ts`:

```ts
import { ethers } from 'ethers';

export const DEVICE_HOLDER_STORAGE_KEY = 'settlx.device-holder.v1';

/**
 * This browser's vault-share key.
 *
 * Held in `localStorage` rather than derived from anything, because its whole
 * job is to survive the loss of the passkey — a device share derived from the
 * thing it is meant to back up would back up nothing.
 *
 * Clearing site data destroys it. That is the documented cost of the device
 * holder, and it is why the user share exists as a last resort.
 */
export function deviceHolderKey(): { publicKey: string; privateKey: string } {
  const stored = localStorage.getItem(DEVICE_HOLDER_STORAGE_KEY);
  if (stored) {
    try {
      const w = new ethers.Wallet(stored);
      return { publicKey: w.signingKey.compressedPublicKey, privateKey: w.privateKey };
    } catch {
      // A corrupted entry is indistinguishable from none. Replacing it loses
      // this device's share, which recovery survives; throwing here would lock
      // the user out of a working browser.
    }
  }
  const w = ethers.Wallet.createRandom();
  localStorage.setItem(DEVICE_HOLDER_STORAGE_KEY, w.privateKey);
  return { publicKey: w.signingKey.compressedPublicKey, privateKey: w.privateKey };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd apps/web && corepack pnpm exec jest src/device-holder.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/device-holder.ts apps/web/src/device-holder.test.ts
git commit -m "Each browser holds its own vault share"
```

---

### Task 7: Fail loudly when @securex/core cannot be resolved

**Files:**
- Modify: `services/deal-engine/src/doctor.ts`

**Interfaces:**
- Consumes: the existing section-emitting helpers in `doctor.ts`. Follow the shape of the neighbouring checks rather than inventing one.

**Why:** `@securex/core` is `link:../../../private blockchain/packages/core`, a junction to a separate private repo. Share splitting and recovery both go through it. A deploy where it is missing fails at vault creation — in the browser, for a user — rather than at build.

- [ ] **Step 1: Add the check**

`doctor.ts` reports with `line(status, label, detail)` where status is one of
the `OK` / `WARN` / `BAD` constants (lines 28-30), groups with `section(title)`,
and pushes blocking failures onto the `problems` array (line 38). Follow that,
not a new helper:

```ts
  section('share crypto');
  // Share splitting and vault recovery both route through @securex/core, which
  // is a path link to a sibling repo rather than a published package. When it
  // is missing nothing fails until a user tries to create a vault — in their
  // browser, at the worst possible moment.
  try {
    require.resolve('@securex/core');
    line(OK, '@securex/core', 'resolves');
  } catch {
    line(BAD, '@securex/core',
      'does not resolve — it is a link: dependency on the private blockchain ' +
      'repo. Vault creation and recovery will fail at runtime.');
    problems.push('@securex/core does not resolve');
  }
```

- [ ] **Step 2: Run checkup**

Run: `cd services/deal-engine && corepack pnpm checkup`
Expected: the new line appears and passes locally.

- [ ] **Step 3: Verify it fails when it should**

Run: `cd services/deal-engine && corepack pnpm exec node -e "process.exit(0)"` after temporarily renaming `node_modules/@securex`, then restore.
Expected: the check reports failure rather than the process throwing.

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/doctor.ts
git commit -m "Checkup notices when the share crypto is not installed"
```

---

### Task 8: Full verification

- [ ] **Step 1: Type-check every package that matters**

```bash
cd packages/shared && corepack pnpm exec tsc -b
cd ../../services/settlement && corepack pnpm exec tsc -b
cd ../deal-engine && corepack pnpm exec tsc -b
cd ../../apps/web && corepack pnpm exec tsc -b
```

Expected: no output from any.

- [ ] **Step 2: Run every suite**

```bash
cd packages/shared && corepack pnpm test
cd ../../services/deal-engine && corepack pnpm test
cd ../../apps/web && corepack pnpm test
```

Expected: all pass. deal-engine was at 208 tests before this plan; it should be 210 after Task 4.

- [ ] **Step 3: Build the web app**

Run: `cd apps/web && corepack pnpm build`
Expected: `✓ built`.

- [ ] **Step 4: Confirm settlement is untouched**

Run: `git diff --stat main -- services/settlement services/deal-engine/src/release.orchestrator.ts`
Expected: empty. This plan must not touch the settlement path; if it did, something went wrong.

---

## Out of scope — Plan 2

Deliberately not here, because it touches the code that moves money and should
land on its own:

- Resolving Stellar party addresses from `signing_keys` rather than
  `user_wallets`.
- Provisioning escrows with party-derived addresses.
- Inverting the signing path: server returns an unsigned auth entry, the client
  signs, the server assembles and submits.
- The `PARTY_CUSTODY=platform|vault` flag.
- An awaiting-signature state on proposals.
- Provisioning vaults and passkeys for the demo accounts.

Plan 1 changes nothing about how a deal settles. That is the point.
