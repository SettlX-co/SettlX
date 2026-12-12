# SettlX Hybrid Signing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SettlX creates its SecureX deals as hybrid deals (ECDSA + ML-DSA-65) on the escrow now live on the devnet, and every party and platform signature on such a deal carries both halves.

**Architecture:**
- **Keys.** Each party's post-quantum deal key is derived in the browser from the same vault secret as its ECDSA deal key, by HKDF under its own info string. The key is registered with the ECDSA key together with a proof of possession. The SettlX seat has one long-lived ML-DSA-65 key, read through the secret provider.
- **Which deals are hybrid.** The engine decides once per deal, and stores the decision in the deal's `context`, whether it is hybrid. Hybrid deals are created with `createHybrid`, and the engine checks the on-chain binding before any money moves.
- **Signing and checks.** Every signer and arrival check for an escrow message goes through one helper per side:
  - the browser and the SettlX seat use `signHybrid`;
  - the engine uses `verifyEscrowSignature`.
- **The browser's own check.** The browser checks the deal's on-chain binding against its own key before signing anything on a deal that exists on chain.

**Tech Stack:** TypeScript, pnpm workspace, ethers v6, `@noble/post-quantum` 0.7.1 (ML-DSA-65), `@securex/core` (linked from the chain repo: `pqKeyHash`, `hybridSignature`, `splitHybridSignature`), jest + ts-jest, Fastify, Vite/React.

**Spec:** "After this plan: the SettlX side" in `D:\Sermium\private blockchain\docs\superpowers\plans\2026-12-11-hybrid-dealescrow.md` (items 1–8). The escrow is `contracts/DealEscrow.sol` in that repo (PR Chrissou78/Private-blockchain#5, merged).

## Global Constraints

- **Workspace.**
  - Work in `D:\Sermium\SettlX-hybrid`, branch `hybrid-signing`, created from `origin/main` 6507f34.
  - Never edit, commit or run anything in `D:\Sermium\SettlX`. It is on `vault-foundations` and holds the user's untracked work.
  - The chain repo `D:\Sermium\private blockchain` is read-only for this plan. The one exception is building `packages/core` (its `dist` is gitignored).
- **Scheme.** ML-DSA-65 only, escrow scheme id `2`. SettlX never uses SLH-DSA (scheme 4).
- **Seats.** Commitment seats are `[0]` buyer, `[1]` seller, `[2]` platform. A commitment is `keccak256(pqPublicKey)` (`pqKeyHash` from `@securex/core`).
- **Signature encoding.** A hybrid signature is `ecdsa(65) || abi.encode(bytes pqPublicKey, bytes pqSignature)`, built only by `hybridSignature` from `@securex/core`. The post-quantum half signs the 32-byte EIP-712 digest `TypedDataEncoder.hash(domain, types, value)`, with an empty ML-DSA context.
- **Key-use discipline.** A post-quantum deal key and the SettlX seat key sign only two kinds of message:
  - escrow EIP-712 digests (domain name `DealEscrow`, always 32 bytes);
  - the proof-of-possession message, which is never 32 bytes long.
  - Nothing else. Token permits, withdrawal intents and application payloads stay ECDSA only.
- **Derivation.** The post-quantum seed is HKDF-SHA256 over the vault secret, with an empty salt and info `ml-dsa-65:` + `dealSalt(dealId)` (that is, `ml-dsa-65:settlx:deal:<dealId>`). It produces 32 bytes, which are the ML-DSA-65 keygen seed.
- **Sizes.** ML-DSA-65 public key 1,952 bytes; signature 3,309 bytes.
- **Platform key secret.** The SettlX seat's post-quantum key is the secret `SECUREX_PLATFORM_PQ_SEED` (32 bytes, `0x` hex), listed in `PLATFORM_SECRETS` and read through the secret provider (`secretOrUndefined` in `services/deal-engine/src/secrets.ts`). Never read it from `process.env` directly.
- **Engine switches.**
  - `SECUREX_HYBRID=ml-dsa-65` turns hybrid deals on for NEW deals; unset means new deals are legacy.
  - When it is on, `SECUREX_PQ_VERIFIER` (the ML-DSA-65 adapter address) is required.
  - `SECUREX_PQ_VERIFIER` is read whenever it is set, independent of the switch (`pqVerifierSetting`): the funding check and `GET /v1/deals/:id/securex/pq` of a deal already hybrid keep working with the switch off.
  - The engine refuses to start (`checkHybridSettings`, after the secrets load) on a switch value other than `ml-dsa-65`; on the switch on without a valid `SECUREX_PQ_VERIFIER` or a `SECUREX_PLATFORM_PQ_SEED` that derives; and on a `SECUREX_PQ_VERIFIER` set but not an address. No message carries a secret's value.
  - The web build pins the same address in `VITE_SECUREX_PQ_VERIFIER`.
  - Devnet values: adapter `0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA`, escrow `0xc82595b42B2fF826615cC614c8877aa81669d283`.
- **Gas.** `GAS_HYBRID = { gasPrice: 0, gasLimit: 12_000_000 }` for every call carrying a hybrid signature. `GAS_CREATE_HYBRID = { gasPrice: 0, gasLimit: 1_200_000 }`. A hybrid `setRider` gets `gasForRider(n).gasLimit + 5_000_000`. `GAS_CALL` (250,000) stays for legacy calls.
- **Request size (spec item 7).** One hybrid signature is about 5.3 KB (10.6 K hex characters). The engine's Fastify instance sets no `bodyLimit` (`server.ts:170`), so the default 1 MiB applies, and the largest body here (a withdrawal with its erase attestation) is far below it. No change is needed; do not add a `bodyLimit`.
- **Spec item 8 (Web Worker for SLH-DSA)** does not apply: SettlX signs with ML-DSA-65 only.
- **Legacy and scope.**
  - Legacy deals keep working unchanged.
  - A deal's hybrid decision is made once and never changes. It is stored first-writer-wins; once the deal's escrow exists and no decision is stored, the escrow's own binding decides it (a non-zero `pqBindingOf` verifier is hybrid).
  - The raw relay route `POST /v1/securex/deals` and the devnet demo page (`SecurexSettlement.tsx`) stay legacy.
  - Party rotation is not used by SettlX and is out of scope.
- **Engine tests.**
  - Unit tests only, with no live chain.
  - Anything that touches the devnet chain or the shared VPS waits for the user's explicit go (Task 9).
  - On the VPS: containers capped; never touch `settlement-validator` without the go; port 18545 is someone else's.
- **Commits.**
  - Named files only, never `git add -A`.
  - No Co-Authored-By or Claude attribution trailer.
  - Never commit `.env` files or key material.
- **Web checks.**
  - Typecheck with `pnpm --filter web exec tsc -b`; `tsc -p .` checks nothing there.
  - A devnet web build needs `SETTLX_BASE=app`.

---

## File Structure

**Shared (`packages/shared/src`): the cryptography both sides use**
- **Create `pq.ts`**:
  - post-quantum key from seed;
  - escrow digest;
  - `signHybrid` / `verifyHybrid`;
  - proof of possession;
  - `pqBindingProblem` (the own-seat check).
- **Modify `vault.ts`**: add `pqSeedFromVault`.
- **Modify `deal-identity.ts`**: the optional `pq` field on a secp256k1 registration.
- **Modify `index.ts`**: export `pq.ts`.
- **Modify `jest.config.js`**: transform the ESM-only `@noble` packages.

**SecureX client (`services/securex/src`)**
- **Modify `abi.ts`**: add `createHybrid` and `pqBindingOf`.
- **Modify `provider.ts`**: add `GAS_HYBRID`, `GAS_CREATE_HYBRID`, `isHybridSignature`, `gasForSignatures`, `gasForHybridRider`.
- **Modify `escrow.ts`**:
  - `CreateArgs.pq`;
  - `createDeal` → `createHybrid`;
  - `pqBindingOf`;
  - hybrid gas on every signature-carrying call.

**Deal engine (`services/deal-engine/src`)**
- **Modify `securex/seats.ts`**: `platformPqKey`, `platformSign`, `PartyKey`, `verifyEscrowSignature`.
- **Modify `secrets.ts`**: add `SECUREX_PLATFORM_PQ_SEED` to `PLATFORM_SECRETS`.
- **Create `securex/pq-deal.ts`**: `hybridSetting`, `securexPqOf` (the per-deal decision), `DealPq`.
- **Modify `deal-key-registration.ts`**: `dealPqRegistrationRefusal`.
- **Modify `securex/runtime.ts`**: wiring (`dealPartyKey`, `dealPqLive`) and the new settlement deps.
- **Modify `securex/approvals.ts`, `securex/top-up.ts`, `b2b/rider.ts`**: hybrid arrival checks.
- **Modify `securex/settlement.ts`**:
  - `createHybrid` at provision;
  - the binding check before funding;
  - hybrid platform signatures.
- **Modify `rails/runtime.ts`**: the SettlX seat's erase attestation.
- **Modify `server.ts`**:
  - the registration route takes `pqProof`;
  - `GET /v1/deals/:id/securex/pq`;
  - the erase and withdrawal destroy checks;
  - wiring of the approval and top-up checks.
- **Modify `securex/e2e-helpers.ts`**: the e2e scripts sign as the browser does.

**Web (`apps/web/src`)**
- **Modify `signing.ts`**: the post-quantum key per deal, hybrid signing for escrow messages, the own-seat check, and the registration body with its proof.
- **Create `securex-rpc.ts`**: the RPC URL; `SecurexSettlement.tsx` imports it instead of defining it.
- **Modify `securex-sign.ts`**: registration calls pass the proof; refusal copy.
- **Modify `api.ts`**: `registerDealKey(dealId, publicKeyJwk, pqProof)` and `securexPq(dealId)`.

**Scripts:** modify `services/securex/scripts/e2e.ts` to add a hybrid deal end to end, gated on `SECUREX_PQ_VERIFIER`.

---

### Task 1: Shared post-quantum keys and hybrid signatures

**Files:**
- Modify: `packages/shared/package.json`, `packages/shared/jest.config.js`, `packages/shared/src/vault.ts`, `packages/shared/src/deal-identity.ts`, `packages/shared/src/index.ts`
- Create: `packages/shared/src/pq.ts`
- Test: `packages/shared/src/pq.test.ts`, additions to `packages/shared/src/vault.test.ts` and `packages/shared/src/deal-identity.test.ts`

**Interfaces:**
- Consumes:
  - `@securex/core`: `pqKeyHash(publicKey: Uint8Array): string`, `hybridSignature(ecdsa: string, pqPublicKey: Uint8Array, pqSignature: Uint8Array): string`, `splitHybridSignature(sig: string): { ecdsa: string; pqPublicKey: string; pqSignature: string }`.
  - `@noble/post-quantum/ml-dsa.js`: `ml_dsa65.keygen(seed)`, `ml_dsa65.sign(msg, secretKey)`, `ml_dsa65.verify(sig, msg, publicKey)`.
- Produces (exported from `@settlx/shared`):
  - `PQ_SCHEME_ML_DSA_65 = 2`, `PQ_SCHEME_NAME = 'ML-DSA-65'`, `ML_DSA_65_PUBLIC_KEY_BYTES = 1952`.
  - `interface PqKeyPair { publicKey: Uint8Array; secretKey: Uint8Array }`.
  - `mlDsa65FromSeed(seed: Uint8Array): PqKeyPair`.
  - `type EscrowPayload = { domain: ethers.TypedDataDomain; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, unknown> }`.
  - `isEscrowPayload(p: { domain?: { name?: string | null } }): boolean`.
  - `escrowDigest(p: EscrowPayload): Uint8Array`.
  - `signHybrid(wallet: { signTypedData(d: any, t: any, v: any): Promise<string> }, p: EscrowPayload, key: PqKeyPair): Promise<string>`.
  - `verifyHybrid(p: EscrowPayload, signature: string, address: string, pqPublicKey: string): boolean`.
  - `pqProofMessage(dealId: string, address: string): Uint8Array`.
  - `signPqProof(key: PqKeyPair, dealId: string, address: string): string`.
  - `verifyPqProof(pqPublicKey: string, dealId: string, address: string, proof: string): boolean`.
  - `interface PqBinding { verifier: string; commitments: [string, string, string] }`.
  - `pqBindingProblem(i: { binding: PqBinding; seat: 'BUYER' | 'SELLER'; ownPqPublicKey: Uint8Array; expectedVerifier?: string | null }): string | null`.
  - `pqSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array>`.
  - `interface PqRegisteredKey { readonly scheme: 'ML-DSA-65'; readonly publicKey: string }`.
  - `Secp256k1RegisteredKey.pq?: PqRegisteredKey`.
  - `toRegisteredKey(identity, pq?: Uint8Array)`.

- [ ] **Step 1: Prepare the worktree**

The worktree has no `node_modules` yet, and `@securex/core` is linked from the chain repo, whose `dist` must carry the hybrid exports.

Run:
```powershell
cd "D:\Sermium\private blockchain"; git log -1 --oneline; npx tsc -b packages/core
cd "D:\Sermium\SettlX-hybrid"; pnpm install
```
Expected:
- The chain repo is on `main` at or after 59d1c81.
- `tsc -b` exits 0.
- `pnpm install` finishes.
- `node -e "console.log(typeof require('@securex/core').hybridSignature)"` run in `packages/shared` prints `function`.

- [ ] **Step 2: Add the dependency and the jest transform**

In `packages/shared/package.json` `dependencies`, add `"@noble/post-quantum": "0.7.1"` (exact, no caret), then run `pnpm install` again.

Replace `packages/shared/jest.config.js` with:
```js
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  // @noble/post-quantum ships ESM only; jest runs CJS here. Same allow-list shape as services/deal-engine/jest.config.js
  // (pnpm nests node_modules twice in one path, hence `.*`).
  transformIgnorePatterns: ['node_modules[/\\\\](?!.*(@noble))'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}],
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs' } }],
  },
};
```
Run: `pnpm --filter @settlx/shared test`. Expected: the existing suite still passes.

- [ ] **Step 3: Write the failing tests**

Create `packages/shared/src/pq.test.ts`:
```ts
import { ethers } from 'ethers';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES, escrowDigest, isEscrowPayload, mlDsa65FromSeed, pqBindingProblem, pqProofMessage,
  signHybrid, signPqProof, verifyHybrid, verifyPqProof, type EscrowPayload,
} from './pq';

const core = require('@securex/core');
const seed = (b: number) => new Uint8Array(32).fill(b);
const wallet = ethers.Wallet.createRandom();
const key = mlDsa65FromSeed(seed(7));
const payload: EscrowPayload = {
  domain: { name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: '0x' + 'ee'.repeat(20) },
  types: { Activate: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] },
  value: { dealId: ethers.id('deal'), nonce: 1n },
};

describe('post-quantum deal keys', () => {
  it('derive the same ML-DSA-65 key from the same seed, and another from another', () => {
    expect(mlDsa65FromSeed(seed(7)).publicKey).toEqual(key.publicKey);
    expect(mlDsa65FromSeed(seed(8)).publicKey).not.toEqual(key.publicKey);
    expect(key.publicKey.length).toBe(ML_DSA_65_PUBLIC_KEY_BYTES);
  });

  it('refuse a seed that is not 32 bytes', () => {
    expect(() => mlDsa65FromSeed(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe('hybrid escrow signatures', () => {
  it('sign ECDSA and ML-DSA-65 over the same digest, in the encoding @securex/core builds', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const parts = core.splitHybridSignature(sig);
    expect(ethers.verifyTypedData(payload.domain, payload.types, payload.value, parts.ecdsa)).toBe(wallet.address);
    expect(parts.pqPublicKey).toBe(ethers.hexlify(key.publicKey));
    expect(ethers.hexlify(escrowDigest(payload))).toBe(ethers.TypedDataEncoder.hash(payload.domain, payload.types, payload.value));
    expect(verifyHybrid(payload, sig, wallet.address, ethers.hexlify(key.publicKey))).toBe(true);
  });

  it('refuse to sign anything but an escrow message with a post-quantum key', async () => {
    const permit = { ...payload, domain: { ...payload.domain, name: 'USDCs' } };
    expect(isEscrowPayload(permit)).toBe(false);
    await expect(signHybrid(wallet, permit, key)).rejects.toThrow(/escrow/);
  });

  it('reject another ECDSA signer, another post-quantum key, another message, a bare ECDSA signature and trailing bytes', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const other = mlDsa65FromSeed(seed(9));
    expect(verifyHybrid(payload, sig, ethers.Wallet.createRandom().address, ethers.hexlify(key.publicKey))).toBe(false);
    expect(verifyHybrid(payload, sig, wallet.address, ethers.hexlify(other.publicKey))).toBe(false);
    const moved = { ...payload, value: { ...payload.value, nonce: 2n } };
    expect(verifyHybrid(moved, sig, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
    const ecdsaOnly = await wallet.signTypedData(payload.domain, payload.types, payload.value);
    expect(verifyHybrid(payload, ecdsaOnly, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
    expect(verifyHybrid(payload, sig + '00', wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
  });

  it('reject a post-quantum signature made by the right key over another digest', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const parts = core.splitHybridSignature(sig);
    const otherMsg = { ...payload, value: { ...payload.value, nonce: 3n } };
    const forged = core.hybridSignature(parts.ecdsa, key.publicKey,
      require('@noble/post-quantum/ml-dsa.js').ml_dsa65.sign(escrowDigest(otherMsg), key.secretKey));
    expect(verifyHybrid(payload, forged, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
  });
});

describe('proof of possession', () => {
  it('verifies for the key, the deal and the address it was made for, and nothing else', () => {
    const proof = signPqProof(key, 'deal-1', wallet.address);
    const pub = ethers.hexlify(key.publicKey);
    expect(verifyPqProof(pub, 'deal-1', wallet.address, proof)).toBe(true);
    expect(verifyPqProof(pub, 'deal-2', wallet.address, proof)).toBe(false);
    expect(verifyPqProof(pub, 'deal-1', ethers.Wallet.createRandom().address, proof)).toBe(false);
    expect(verifyPqProof(ethers.hexlify(mlDsa65FromSeed(seed(9)).publicKey), 'deal-1', wallet.address, proof)).toBe(false);
    expect(verifyPqProof(pub, 'deal-1', wallet.address, '0x1234')).toBe(false);
  });

  // The key-use discipline: an escrow digest is 32 bytes, so a message of any other length can never be taken for one.
  it('signs a message that can never be an escrow digest', () => {
    expect(pqProofMessage('d', wallet.address).length).not.toBe(32);
  });
});

describe('the own-seat check', () => {
  const pub = key.publicKey;
  const mine = core.pqKeyHash(pub);
  const binding = { verifier: '0x' + '9d'.repeat(20), commitments: [mine, ethers.id('seller'), ethers.id('platform')] as [string, string, string] };

  it('passes when the escrow holds my key in my seat, under the published verifier', () => {
    expect(pqBindingProblem({ binding, seat: 'BUYER', ownPqPublicKey: pub, expectedVerifier: binding.verifier })).toBeNull();
  });
  it('names a deal created without post-quantum keys', () => {
    expect(pqBindingProblem({ binding: { ...binding, verifier: ethers.ZeroAddress }, seat: 'BUYER', ownPqPublicKey: pub }))
      .toMatch(/without post-quantum/);
  });
  it('names another verifier than the published one', () => {
    expect(pqBindingProblem({ binding, seat: 'BUYER', ownPqPublicKey: pub, expectedVerifier: '0x' + '11'.repeat(20) }))
      .toMatch(/verifier/);
  });
  it('names a seat that does not hold my key', () => {
    expect(pqBindingProblem({ binding, seat: 'SELLER', ownPqPublicKey: pub })).toMatch(/does not hold your post-quantum key/);
  });
});
```

Append to `packages/shared/src/vault.test.ts`. Reuse the file's existing imports, and add `pqSeedFromVault`, `stellarSeedFromVault` and `dealSalt` if they are missing:
```ts
describe('pqSeedFromVault', () => {
  const vault = new Uint8Array(32).fill(3);
  it('is deterministic, 32 bytes, and apart from the ECDSA and Stellar derivations at the same salt', async () => {
    const a = await pqSeedFromVault(vault, dealSalt('d1'));
    expect(a).toEqual(await pqSeedFromVault(vault, dealSalt('d1')));
    expect(a.length).toBe(32);
    expect(a).not.toEqual(await pqSeedFromVault(vault, dealSalt('d2')));
    expect(a).not.toEqual(await dealKeyFromVault(vault, dealSalt('d1')));
    expect(a).not.toEqual(await stellarSeedFromVault(vault, dealSalt('d1')));
  });
});
```

Append to `packages/shared/src/deal-identity.test.ts`:
```ts
describe('a registration with a post-quantum key', () => {
  const w = ethers.Wallet.createRandom();
  const base = { crv: 'secp256k1', publicKey: w.signingKey.compressedPublicKey, address: w.address };
  const pq = '0x' + 'ab'.repeat(1952);
  it('keeps an ML-DSA-65 public key, lowercased', () => {
    expect(assertRegisteredKey({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: pq.toUpperCase().replace('0X', '0x') } }))
      .toEqual({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: pq } });
  });
  it('refuses another scheme, a key of the wrong size, and a post-quantum key on a Stellar key', () => {
    expect(() => assertRegisteredKey({ ...base, pq: { scheme: 'SLH-DSA', publicKey: pq } })).toThrow(/ML-DSA-65/);
    expect(() => assertRegisteredKey({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: '0xabcd' } })).toThrow(/1952/);
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey: 'ab'.repeat(32), address: 'G', pq: { scheme: 'ML-DSA-65', publicKey: pq } }))
      .toThrow();
  });
  it('carries no pq field when none was given', () => {
    expect('pq' in assertRegisteredKey(base)).toBe(false);
  });
});
```

- [ ] **Step 4: Run them to see them fail**

Run: `pnpm --filter @settlx/shared test -- pq vault deal-identity`
Expected: FAIL. `./pq` cannot be found, `pqSeedFromVault` is not exported, and the `pq` field is dropped or refused.

- [ ] **Step 5: Implement**

Create `packages/shared/src/pq.ts`:
```ts
import { ethers } from 'ethers';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { hybridSignature, pqKeyHash, splitHybridSignature } from '@securex/core';

/**
 * Post-quantum halves for SecureX's hybrid deals (DealEscrow createHybrid, scheme 2 = ML-DSA-65).
 *
 * A hybrid signature is the ECDSA signature the escrow always took, followed by the signer's ML-DSA-65 public key and
 * its signature over THE SAME 32-byte EIP-712 digest. The encoding is @securex/core's, never re-stated here.
 *
 * Key-use discipline is the only domain separation there is: eth-act's verifier takes no ML-DSA context, so a
 * post-quantum deal key signs exactly two things, escrow digests (32 bytes) and the proof of possession (never 32
 * bytes), and nothing else.
 */

export const PQ_SCHEME_ML_DSA_65 = 2;
export const PQ_SCHEME_NAME = 'ML-DSA-65';
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;

export interface PqKeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

export type EscrowPayload = {
  domain: ethers.TypedDataDomain;
  types: Record<string, Array<{ name: string; type: string }>>;
  value: Record<string, unknown>;
};

export function mlDsa65FromSeed(seed: Uint8Array): PqKeyPair {
  if (seed.length !== 32) throw new Error(`an ML-DSA-65 seed is 32 bytes, got ${seed.length}`);
  return ml_dsa65.keygen(seed);
}

/** A message the escrow verifies: its EIP-712 domain is DealEscrow's. Token permits and the rest are not. */
export function isEscrowPayload(p: { domain?: { name?: string | null } }): boolean {
  return p?.domain?.name === 'DealEscrow';
}

export function escrowDigest(p: EscrowPayload): Uint8Array {
  return ethers.getBytes(ethers.TypedDataEncoder.hash(p.domain, p.types, p.value));
}

export async function signHybrid(
  wallet: { signTypedData(d: any, t: any, v: any): Promise<string> }, p: EscrowPayload, key: PqKeyPair,
): Promise<string> {
  if (!isEscrowPayload(p)) throw new Error('only an escrow message is signed with a post-quantum key');
  const ecdsa = await wallet.signTypedData(p.domain, p.types, p.value);
  return hybridSignature(ecdsa, key.publicKey, ml_dsa65.sign(escrowDigest(p), key.secretKey));
}

/**
 * Whether `signature` is `address`'s ECDSA signature AND `pqPublicKey`'s ML-DSA-65 signature over `p`, in the
 * canonical encoding (re-encoded and compared, so trailing or reordered bytes are refused). False, never a throw.
 */
export function verifyHybrid(p: EscrowPayload, signature: string, address: string, pqPublicKey: string): boolean {
  try {
    if (!isEscrowPayload(p)) return false;
    const parts = splitHybridSignature(signature);
    if (parts.pqPublicKey.toLowerCase() !== pqPublicKey.toLowerCase()) return false;
    const pub = ethers.getBytes(parts.pqPublicKey);
    const pqSig = ethers.getBytes(parts.pqSignature);
    if (hybridSignature(parts.ecdsa, pub, pqSig).toLowerCase() !== signature.toLowerCase()) return false;
    if (ethers.verifyTypedData(p.domain, p.types, p.value, parts.ecdsa).toLowerCase() !== address.toLowerCase()) return false;
    return ml_dsa65.verify(pqSig, escrowDigest(p), pub);
  } catch {
    return false;
  }
}

/** What a browser signs to prove it holds the post-quantum key it registers for one deal and one deal address. */
export function pqProofMessage(dealId: string, address: string): Uint8Array {
  return ethers.toUtf8Bytes(`SettlX post-quantum deal key\ndeal ${dealId}\naddress ${ethers.getAddress(address)}`);
}

export function signPqProof(key: PqKeyPair, dealId: string, address: string): string {
  return ethers.hexlify(ml_dsa65.sign(pqProofMessage(dealId, address), key.secretKey));
}

export function verifyPqProof(pqPublicKey: string, dealId: string, address: string, proof: string): boolean {
  try {
    return ml_dsa65.verify(ethers.getBytes(proof), pqProofMessage(dealId, address), ethers.getBytes(pqPublicKey));
  } catch {
    return false;
  }
}

/** DealEscrow.pqBindingOf: the verifier snapshotted at createHybrid (zero on a legacy deal) and the seat commitments. */
export interface PqBinding { verifier: string; commitments: [string, string, string] }

/**
 * The own-seat check a client runs before it signs on a deal that exists on chain: the escrow must name the verifier
 * SettlX publishes and hold THIS browser's post-quantum key in its own seat. Null when it does; otherwise what is wrong,
 * in words for the person. The chain proves neither (DealEscrow PqBinding comment): a wrong key in a seat strands the
 * escrowed money after the deadline.
 */
export function pqBindingProblem(i: {
  binding: PqBinding; seat: 'BUYER' | 'SELLER'; ownPqPublicKey: Uint8Array; expectedVerifier?: string | null;
}): string | null {
  if (BigInt(i.binding.verifier) === 0n) return 'this deal was created without post-quantum keys';
  if (i.expectedVerifier && i.binding.verifier.toLowerCase() !== i.expectedVerifier.toLowerCase()) {
    return 'this deal names another post-quantum verifier than the one SettlX publishes';
  }
  const seat = i.seat === 'BUYER' ? 0 : 1;
  if (i.binding.commitments[seat].toLowerCase() !== pqKeyHash(i.ownPqPublicKey).toLowerCase()) {
    return "this deal's escrow does not hold your post-quantum key";
  }
  return null;
}
```

In `packages/shared/src/vault.ts`, add after `stellarSeedFromVault`:
```ts
/**
 * A deal's ML-DSA-65 seed, from the vault secret: HKDF-SHA256, empty salt, info `ml-dsa-65:<salt>`.
 *
 * Its own info prefix for the reason `stellar:` has one: the same HKDF output at the same salt would make the
 * post-quantum key and the ECDSA key one secret, and a leak of either the other. Every 32-byte string is a valid
 * ML-DSA seed (keygen expands it), so there is no validity loop.
 */
export async function pqSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const base = await subtle().importKey('raw', vault as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode(`ml-dsa-65:${salt}`) as BufferSource,
    },
    base,
    256,
  );
  return new Uint8Array(bits);
}
```

In `packages/shared/src/deal-identity.ts`:
- Add `PqRegisteredKey`.
- Add `readonly pq?: PqRegisteredKey;` to `Secp256k1RegisteredKey`.
- Change `toRegisteredKey` and the secp256k1 tail of `assertRegisteredKey`:
```ts
/** A deal key's ML-DSA-65 public key (hybrid deals), 0x + 1952 bytes of hex. */
export interface PqRegisteredKey {
  readonly scheme: 'ML-DSA-65';
  readonly publicKey: string;
}

/** The registration payload for `POST /v1/signing-keys`; `pq` when this browser also holds the deal's post-quantum key. */
export function toRegisteredKey(identity: DealIdentity, pq?: Uint8Array): RegisteredKey {
  const key = { crv: 'secp256k1' as const, publicKey: identity.publicKey, address: identity.address };
  return pq ? { ...key, pq: { scheme: 'ML-DSA-65', publicKey: ethers.hexlify(pq) } } : key;
}
```
In `assertRegisteredKey`, the ed25519 branch refuses a `pq` field. Add this at the top of that branch:
```ts
    if ((k as any).pq !== undefined) throw new Error('a post-quantum key goes with a SecureX (secp256k1) key, not a Stellar one');
```
The secp256k1 return becomes:
```ts
  const out = { crv: 'secp256k1' as const, publicKey: k.publicKey, address: ethers.getAddress(k.address) };
  const pq = (k as any).pq;
  if (pq === undefined) return out;
  if (!pq || pq.scheme !== 'ML-DSA-65') throw new Error('a post-quantum deal key must be ML-DSA-65');
  if (typeof pq.publicKey !== 'string' || !/^0x[0-9a-fA-F]{3904}$/.test(pq.publicKey)) {
    throw new Error('an ML-DSA-65 public key is 1952 bytes of 0x-prefixed hex');
  }
  return { ...out, pq: { scheme: 'ML-DSA-65', publicKey: pq.publicKey.toLowerCase() } };
```

In `packages/shared/src/index.ts`, add `export * from './pq';`.

- [ ] **Step 6: Run the tests and the build**

Run:
```powershell
pnpm --filter @settlx/shared test
pnpm --filter @settlx/shared build
```
Expected: all tests pass; the build exits 0. If `tsc` reports TS1479 on the `@noble/post-quantum/ml-dsa.js` import, the installed TypeScript is older than 5.8. Check `pnpm --filter @settlx/shared exec tsc -v`; the workspace lock pins 5.9.3. Report it rather than changing the module setting.

- [ ] **Step 7: Commit**

```powershell
git add packages/shared/package.json packages/shared/jest.config.js packages/shared/src/pq.ts packages/shared/src/pq.test.ts packages/shared/src/vault.ts packages/shared/src/vault.test.ts packages/shared/src/deal-identity.ts packages/shared/src/deal-identity.test.ts packages/shared/src/index.ts pnpm-lock.yaml
git commit -m "Shared: post-quantum deal keys from the vault, hybrid escrow signatures in @securex/core's encoding, a proof of possession that can never pass for an escrow digest, and the own-seat check"
```

---

### Task 2: The SecureX client creates hybrid deals and pays their gas

**Files:**
- Modify: `services/securex/src/abi.ts`, `services/securex/src/provider.ts`, `services/securex/src/escrow.ts`, `services/securex/src/index.ts` (if it re-exports gas constants, export the new ones too)
- Test: `services/securex/src/hybrid-client.test.ts`

**Interfaces:**
- Produces:
  - `CreateArgs.pq?: { scheme: 2; commitments: [string, string, string] }`.
  - `Securex.pqBindingOf(dealId: string): Promise<{ verifier: string; commitments: [string, string, string] }>`.
  - `GAS_HYBRID`, `GAS_CREATE_HYBRID`.
  - `isHybridSignature(sig: string): boolean`.
  - `gasForSignatures(base, sigs: string[])`.
  - `gasForHybridRider(entries: number)`.
- `createDeal` with `pq` calls `createHybrid(..., 2, commitments)` under `GAS_CREATE_HYBRID`; without `pq` it is unchanged.
- These calls send `GAS_HYBRID` when any signature they carry is longer than 65 bytes: `activateDeal`, `releaseTo`, `refundDeal`, `chargeBuffer`, `attestShareDestroyed`, and `permitAndTopUp`'s `topUpBuffer`. `setRider` sends `gasForHybridRider(n)` in that case.

- [ ] **Step 1: Write the failing test**

Create `services/securex/src/hybrid-client.test.ts`. Copy the `FakeNode` class, `at`, `iface`, `ESCROW`, `client` and the `beforeEach`/`afterEach` from `rider-client.test.ts` verbatim (lines 1–55 there), then:
```ts
const dealId = ethers.id('deal');
const ecdsa = '0x' + '11'.repeat(65);
const hybrid = ecdsa + 'ab'.repeat(5300);   // longer than 65 bytes: a hybrid signature
const commitments: [string, string, string] = [ethers.id('b'), ethers.id('s'), ethers.id('p')];
const create = {
  dealId, buyer: at(3), seller: at(4), platform: at(5), total: 10n, buffer: 1n, fee: 0n, deadline: 2_000_000_000n,
  contentHash: ethers.keccak256('0x'), commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash] as [string, string, string],
  content: new Uint8Array(),
};
const sentTx = () => ethers.Transaction.from(node.sent[node.sent.length - 1]);

describe('hybrid deals through the client', () => {
  it('create a deal with pq through createHybrid, scheme 2, the commitments in seat order, and the create-hybrid gas', async () => {
    await client().createDeal({ ...create, pq: { scheme: 2, commitments } });
    const tx = sentTx();
    const call = iface.parseTransaction({ data: tx.data })!;
    expect(call.name).toBe('createHybrid');
    expect(call.args[12]).toBe(2n);
    expect([...call.args[13]]).toEqual(commitments);
    expect(tx.gasLimit).toBe(1_200_000n);
  });

  it('create a deal without pq exactly as before', async () => {
    await client().createDeal(create);
    expect(iface.parseTransaction({ data: sentTx().data })!.name).toBe('create');
    expect(sentTx().gasLimit).toBe(900_000n);
  });

  it('send 12M gas when a signature is hybrid, and the call gas when none is', async () => {
    await client().activateDeal(dealId, 1n, [hybrid, ecdsa]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().releaseTo(dealId, at(4), 5n, 2n, [ecdsa, ecdsa]);
    expect(sentTx().gasLimit).toBe(250_000n);
    await client().refundDeal(dealId, 3n, [ecdsa, hybrid]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().chargeBuffer(dealId, at(5), 1n, 4n, [hybrid, hybrid]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().attestShareDestroyed(dealId, 5n, hybrid);
    expect(sentTx().gasLimit).toBe(12_000_000n);
  });

  it('give a hybrid rider its entries plus one post-quantum verify', async () => {
    await client().setRider(dealId, at(7), [101n, 102n], [5n, 7n], 1n, hybrid);
    expect(sentTx().gasLimit).toBe(BigInt(200_000 + 60_000 * 2 + 5_000_000));
  });

  it('read the binding', async () => {
    node.answer = () => iface.encodeFunctionResult('pqBindingOf', [at(9), commitments]);
    expect(await client().pqBindingOf(dealId)).toEqual({ verifier: at(9), commitments });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm --filter @settlx/securex test -- hybrid-client`
Expected: FAIL. `createHybrid` and `pqBindingOf` are missing from `ESCROW_ABI` (`parseTransaction` returns the wrong name, or `encodeFunctionResult` throws).

- [ ] **Step 3: Implement**

In `services/securex/src/abi.ts`, add to `ESCROW_ABI` next to `create`:
```ts
  'function createHybrid(bytes32 dealId, address buyer, address seller, address platform, address token, uint256 total, uint256 buffer, uint256 fee, uint64 deadline, bytes32 contentHash, bytes32[3] commitments, bytes content, uint8 pqScheme, bytes32[3] pqCommitments)',
  'function pqBindingOf(bytes32 dealId) view returns (address verifier, bytes32[3] pqCommitments)',
```

In `services/securex/src/provider.ts`, after `gasForRider`:
```ts
/**
 * A call carrying a hybrid signature (ECDSA + ML-DSA-65) verifies a post-quantum signature on chain: 4.72M gas
 * worst case each (the chain repo's measurement), about 7.4M for a typical two-signer call. One class for all of them.
 */
export const GAS_HYBRID = { ...ZERO_GAS, gasLimit: 12_000_000 };
/** createHybrid: create plus the verifier snapshot and three seat commitments. */
export const GAS_CREATE_HYBRID = { ...ZERO_GAS, gasLimit: 1_200_000 };

/** Longer than a bare 65-byte ECDSA signature: a hybrid one. */
export const isHybridSignature = (sig: string) => ethers.dataLength(sig) > 65;

/** `base` for ECDSA-only signatures, GAS_HYBRID as soon as one of them is hybrid. */
export const gasForSignatures = (base: { gasPrice: 0; gasLimit: number }, sigs: string[]) =>
  (sigs.some(isHybridSignature) ? GAS_HYBRID : base);

/** A hybrid setRider: the rider's own gas plus one post-quantum verify (the seller's ApproveRider). */
export const gasForHybridRider = (entries: number) => ({ ...ZERO_GAS, gasLimit: gasForRider(entries).gasLimit + 5_000_000 });
```

In `services/securex/src/escrow.ts`:
- Import `GAS_CREATE_HYBRID, gasForSignatures, gasForHybridRider, isHybridSignature` from `./provider`.
- Add to `CreateArgs`:
```ts
  /**
   * A hybrid deal (DealEscrow.createHybrid): ML-DSA-65 (scheme 2) and keccak256 of each seat's post-quantum public
   * key, [buyer, seller, platform]. Absent for a legacy deal.
   */
  pq?: { scheme: 2; commitments: [string, string, string] };
```
- Add to the `Securex` interface:
```ts
  /** DealEscrow.pqBindingOf: the verifier (zero on a legacy deal) and the seat commitments. */
  pqBindingOf(dealId: string): Promise<{ verifier: string; commitments: [string, string, string] }>;
```
- Replace `createDeal`:
```ts
    createDeal: (a) =>
      send(() => (a.pq
        ? escrow.createHybrid(
          a.dealId, a.buyer, a.seller, a.platform, cfg.token,
          a.total, a.buffer, a.fee, a.deadline, a.contentHash, a.commitments, a.content,
          a.pq.scheme, a.pq.commitments, GAS_CREATE_HYBRID,
        )
        : escrow.create(
          a.dealId, a.buyer, a.seller, a.platform, cfg.token,
          a.total, a.buffer, a.fee, a.deadline, a.contentHash, a.commitments, a.content,
          GAS_CREATE,
        )) as Promise<ethers.ContractTransactionResponse>),
```
- Change these gas arguments:
  - `chargeBuffer`: `gasForSignatures(GAS_CALL, sigs)`.
  - `refundDeal`: `gasForSignatures(GAS_CALL, sigs)`.
  - `activateDeal`: `gasForSignatures(GAS_CALL, sigs)`.
  - `releaseTo`: `gasForSignatures(GAS_CALL, sigs)`.
  - `attestShareDestroyed`: `gasForSignatures(GAS_CALL, [signature])`.
  - In `permitAndTopUp`, the `topUpBuffer` send: `gasForSignatures(GAS_CALL, [topUpSignature])`. The permit stays `GAS_CALL`, since a permit is ECDSA only.
  - `setRider`: `isHybridSignature(sig) ? gasForHybridRider(nonces.length) : gasForRider(nonces.length)`.
- Add:
```ts
    pqBindingOf: async (dealId) => {
      const r = await escrow.pqBindingOf(dealId);
      return { verifier: r[0] as string, commitments: [...r[1]].map(String) as [string, string, string] };
    },
```
In `services/securex/src/index.ts`, extend the provider export line to `export { makeProvider, awaitReceipt, ZERO_GAS, GAS_PURGE, gasForRider, GAS_HYBRID, GAS_CREATE_HYBRID, isHybridSignature } from './provider';`.

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @settlx/securex test`
Expected: the new file passes and the existing suite passes. `test/escrow.int.test.ts` needs `@securex/core` linked; it is, from Task 1 Step 1.

- [ ] **Step 5: Commit**

```powershell
git add services/securex/src/abi.ts services/securex/src/provider.ts services/securex/src/escrow.ts services/securex/src/index.ts services/securex/src/hybrid-client.test.ts
git commit -m "SecureX client: createDeal with pq creates a hybrid deal, pqBindingOf reads its binding, and a call carrying a hybrid signature gets the 12M gas class"
```

---

### Task 3: The SettlX seat's post-quantum key, and one check for escrow signatures

**Files:**
- Modify: `services/deal-engine/src/securex/seats.ts`, `services/deal-engine/src/secrets.ts`
- Test: `services/deal-engine/src/securex/seats.test.ts` (append)

**Interfaces:**
- Consumes (Task 1): `mlDsa65FromSeed`, `signHybrid`, `verifyHybrid`, `PqKeyPair` from `@settlx/shared`.
- Produces:
  - `platformPqKey(): PqKeyPair`. It throws when `SECUREX_PLATFORM_PQ_SEED` is missing or not 32 bytes.
  - `platformSign(payload: TypedPayload, hybrid: boolean): Promise<string>`.
  - `interface PartyKey { address: string; pqPublicKey: string | null }`.
  - `verifyEscrowSignature(payload: TypedPayload, signature: string, party: PartyKey, hybrid: boolean): boolean`.

- [ ] **Step 1: Write the failing test**

Append to `services/deal-engine/src/securex/seats.test.ts`, keeping its existing imports and adding the new names:
```ts
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';
import { platformPqKey, platformSign, verifyEscrowSignature } from './seats';

describe('the SettlX seat and escrow signatures on a hybrid deal', () => {
  const escrowPayload = {
    domain: { name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: '0x' + 'ee'.repeat(20) },
    types: { Refund: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] },
    value: { dealId: ethers.id('d'), nonce: 1n },
  };
  const party = ethers.Wallet.createRandom();
  const key = mlDsa65FromSeed(new Uint8Array(32).fill(5));
  const pub = ethers.hexlify(key.publicKey);

  beforeEach(() => {
    process.env.SECUREX_PLATFORM_KEY = ethers.Wallet.createRandom().privateKey;
    process.env.SECUREX_PLATFORM_PQ_SEED = '0x' + '42'.repeat(32);
  });

  it('derive the seat key from its secret, and refuse a missing or short one', () => {
    expect(platformPqKey().publicKey).toEqual(mlDsa65FromSeed(new Uint8Array(32).fill(0x42)).publicKey);
    process.env.SECUREX_PLATFORM_PQ_SEED = '0x1234';
    expect(() => platformPqKey()).toThrow(/32 bytes/);
    delete process.env.SECUREX_PLATFORM_PQ_SEED;
    expect(() => platformPqKey()).toThrow(/SECUREX_PLATFORM_PQ_SEED/);
  });

  it('sign hybrid on a hybrid deal and plain ECDSA on a legacy one', async () => {
    const h = await platformSign(escrowPayload as any, true);
    expect(ethers.dataLength(h)).toBeGreaterThan(65);
    expect(ethers.dataLength(await platformSign(escrowPayload as any, false))).toBe(65);
  });

  it('accept both halves from the registered keys on a hybrid deal, and a bare ECDSA signature only on a legacy one', async () => {
    const hybrid = await signHybrid(party, escrowPayload as any, key);
    const bare = await party.signTypedData(escrowPayload.domain, escrowPayload.types, escrowPayload.value);
    const me = { address: party.address, pqPublicKey: pub };
    expect(verifyEscrowSignature(escrowPayload as any, hybrid, me, true)).toBe(true);
    expect(verifyEscrowSignature(escrowPayload as any, bare, me, true)).toBe(false);
    expect(verifyEscrowSignature(escrowPayload as any, hybrid, { ...me, pqPublicKey: null }, true)).toBe(false);
    expect(verifyEscrowSignature(escrowPayload as any, bare, { ...me, pqPublicKey: null }, false)).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm --filter @settlx/deal-engine test -- seats`
Expected: FAIL; `platformPqKey` is not exported.

- [ ] **Step 3: Implement**

In `services/deal-engine/src/secrets.ts` `PLATFORM_SECRETS`, add `'SECUREX_PLATFORM_PQ_SEED',` in the data block next to `'SECUREX_HOT_WALLET_KEY'`.

In `services/deal-engine/src/securex/seats.ts`, add the imports `import { mlDsa65FromSeed, signHybrid, verifyHybrid, type PqKeyPair } from '@settlx/shared';` and `import { secretOrUndefined } from '../secrets';`, then add:
```ts
/**
 * The SettlX seat's ML-DSA-65 key (hybrid deals): long-lived like SECUREX_PLATFORM_KEY, from the secret
 * SECUREX_PLATFORM_PQ_SEED (32 bytes, 0x hex) through the secret provider, never straight from process.env. It signs
 * escrow EIP-712 digests and nothing else (key-use discipline: the verifier takes no ML-DSA context).
 */
let pqCache: { seed: string; key: PqKeyPair } | undefined;
export function platformPqKey(): PqKeyPair {
  const hex = secretOrUndefined('SECUREX_PLATFORM_PQ_SEED');
  if (!hex) throw new Error('SECUREX_PLATFORM_PQ_SEED is not set: the SettlX seat has no post-quantum key for hybrid deals');
  if (pqCache?.seed === hex) return pqCache.key;
  const seed = ethers.getBytes(hex);
  if (seed.length !== 32) throw new Error(`SECUREX_PLATFORM_PQ_SEED must be 32 bytes, got ${seed.length}`);
  const key = mlDsa65FromSeed(seed);
  seed.fill(0);
  pqCache = { seed: hex, key };
  return key;
}

/** The SettlX seat's signature over an escrow message: both halves on a hybrid deal, ECDSA alone on a legacy one. */
export async function platformSign(payload: TypedPayload, hybrid: boolean): Promise<string> {
  const w = platformSigner();
  return hybrid
    ? signHybrid(w, payload as any, platformPqKey())
    : w.signTypedData(payload.domain, payload.types as any, payload.value);
}

/** A party's registered keys on one deal: its deal address, and its ML-DSA-65 public key when it registered one. */
export interface PartyKey { address: string; pqPublicKey: string | null }

/**
 * Whether `signature` over an escrow message is `party`'s, as the escrow will check it: on a hybrid deal both halves,
 * from the keys registered (the post-quantum one is the one committed at createHybrid); on a legacy deal ECDSA alone.
 * Token permits are not escrow messages: they stay on verifyPartySignature.
 */
export function verifyEscrowSignature(payload: TypedPayload, signature: string, party: PartyKey, hybrid: boolean): boolean {
  if (!hybrid) return verifyPartySignature(payload, signature, party.address);
  return !!party.pqPublicKey && verifyHybrid(payload as any, signature, party.address, party.pqPublicKey);
}
```

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @settlx/deal-engine test -- seats`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add services/deal-engine/src/securex/seats.ts services/deal-engine/src/securex/seats.test.ts services/deal-engine/src/secrets.ts
git commit -m "Engine: the SettlX seat's ML-DSA-65 key from the secret SECUREX_PLATFORM_PQ_SEED, platformSign hybrid on a hybrid deal, and verifyEscrowSignature checking both halves against the registered keys"
```

---

### Task 4: Which deals are hybrid, and registering the post-quantum key

**Files:**
- Create: `services/deal-engine/src/securex/pq-deal.ts`
- Modify: `services/deal-engine/src/deal-key-registration.ts`, `services/deal-engine/src/securex/runtime.ts`, `services/deal-engine/src/server.ts` (the `POST /v1/signing-keys` route; a new `GET /v1/deals/:id/securex/pq`)
- Test: `services/deal-engine/src/securex/pq-deal.test.ts`, additions to `services/deal-engine/src/deal-key-registration.test.ts` (create the file if it does not exist)

**Interfaces:**
- Consumes:
  - Task 1: `assertRegisteredKey` (now with `pq`), `verifyPqProof`.
  - Task 3: `PartyKey`.
- Produces:
  - `type DealPq = { scheme: 2 } | null`.
  - `hybridSetting(): { verifier: string } | null`. It throws on a bad value.
  - `securexPqOf(d: PqDealDeps, deal): Promise<DealPq>`.
  - `dealPqLive(repo): (deal) => Promise<DealPq>`.
  - `dealPartyKey(repo): (userId, dealId) => Promise<PartyKey | null>` in `securex/runtime.ts`.
  - `dealPqRegistrationRefusal(...)`.
  - The route `GET /v1/deals/:id/securex/pq` → `{ scheme: 2 | null, verifier: string | null }`.
  - `POST /v1/signing-keys` accepts `pqProof`.
- The decision rule, stored as `context.securexPq`:
  1. A stored decision stands.
  2. A deal whose escrow already exists is decided from the escrow's own binding: a non-zero `pqBindingOf(escrowContractId).verifier` is hybrid (`{ scheme: 2 }`), a zero one legacy (`null`). (Final-review fix F1: it was "legacy", which made a hybrid escrow legacy whenever its stored decision was lost.)
  3. Otherwise the deal is hybrid when `SECUREX_HYBRID=ml-dsa-65` and no party has registered a key without a post-quantum key.
- The decision is written at the first call, first-writer-wins (`repo.setSecurexPqOnce`, which writes only when the context has no `securexPq` key and answers the stored value), and never changes. `updateContext` merges its patch atomically (`context || patch`), so no other context writer can drop it.
- Funding a deal recorded legacy still reads the escrow's binding: a non-zero verifier is refused (`PqBindingError`, alarm `VERIFIER`).

- [ ] **Step 1: Write the failing tests**

Create `services/deal-engine/src/securex/pq-deal.test.ts`:
```ts
import { hybridSetting, securexPqOf, type PqDealDeps } from './pq-deal';

const VERIFIER = '0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA';
const pqKey = { crv: 'secp256k1', address: '0x' + '11'.repeat(20), publicKey: '0x02' + '22'.repeat(32), pq: { scheme: 'ML-DSA-65', publicKey: '0x' + 'ab'.repeat(1952) } };
const plainKey = { crv: 'secp256k1', address: '0x' + '33'.repeat(20), publicKey: '0x02' + '44'.repeat(32) };

function deps(on: boolean, keys: Record<string, unknown> = {}) {
  const saved: Array<[string, unknown]> = [];
  const d: PqDealDeps = {
    hybridOn: () => on,
    keyOf: async (userId) => (keys[userId] as any) ?? null,
    save: async (dealId, pq) => { saved.push([dealId, pq]); },
  };
  return { d, saved };
}
const deal = (over: any = {}) => ({ id: 'deal-1', buyerId: 'b', sellerId: 's', escrowContractId: null, context: {}, ...over });

describe('which SecureX deals are hybrid', () => {
  it('keeps a stored decision, hybrid or legacy, without asking anything', async () => {
    const { d, saved } = deps(false);
    expect(await securexPqOf(d, deal({ context: { securexPq: { scheme: 2 } } }))).toEqual({ scheme: 2 });
    expect(await securexPqOf(d, deal({ context: { securexPq: null } }))).toBeNull();
    expect(saved).toEqual([]);
  });

  it('makes a new deal hybrid when the switch is on and no party registered a key without one, and stores it', async () => {
    const { d, saved } = deps(true, { b: pqKey });
    expect(await securexPqOf(d, deal())).toEqual({ scheme: 2 });
    expect(saved).toEqual([['deal-1', { scheme: 2 }]]);
  });

  it('leaves a deal legacy when the switch is off, its escrow exists, or a party registered a plain key', async () => {
    expect(await securexPqOf(deps(false).d, deal())).toBeNull();
    expect(await securexPqOf(deps(true).d, deal({ escrowContractId: '0x' + 'aa'.repeat(32) }))).toBeNull();
    const { d, saved } = deps(true, { b: pqKey, s: plainKey });
    expect(await securexPqOf(d, deal())).toBeNull();
    expect(saved).toEqual([['deal-1', null]]);
  });
});

describe('the deployment switch', () => {
  afterEach(() => { delete process.env.SECUREX_HYBRID; delete process.env.SECUREX_PQ_VERIFIER; });
  it('is off when unset, on with a verifier, and refuses anything else', () => {
    expect(hybridSetting()).toBeNull();
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    expect(() => hybridSetting()).toThrow(/SECUREX_PQ_VERIFIER/);
    process.env.SECUREX_PQ_VERIFIER = VERIFIER.toLowerCase();
    expect(hybridSetting()).toEqual({ verifier: VERIFIER });
    process.env.SECUREX_HYBRID = 'slh-dsa';
    expect(() => hybridSetting()).toThrow(/ml-dsa-65/);
  });
});
```

Add to `services/deal-engine/src/deal-key-registration.test.ts`:
```ts
import { dealPqRegistrationRefusal } from './deal-key-registration';

describe('a post-quantum key on a deal registration', () => {
  const pq = (b: string) => ({ scheme: 'ML-DSA-65' as const, publicKey: '0x' + b.repeat(1952) });
  it('requires one on a hybrid deal', () => {
    expect(dealPqRegistrationRefusal({ hybrid: true, key: {}, current: null, locked: false }))
      .toMatchObject({ status: 409, code: 'PQ_KEY_REQUIRED' });
    expect(dealPqRegistrationRefusal({ hybrid: true, key: { pq: pq('ab') }, current: null, locked: false })).toBeNull();
  });
  it('never replaces a locked one with another', () => {
    expect(dealPqRegistrationRefusal({ hybrid: true, key: { pq: pq('cd') }, current: { pq: pq('ab') }, locked: true }))
      .toMatchObject({ status: 409 });
    expect(dealPqRegistrationRefusal({ hybrid: true, key: { pq: pq('ab') }, current: { pq: pq('ab') }, locked: true })).toBeNull();
    expect(dealPqRegistrationRefusal({ hybrid: true, key: { pq: pq('cd') }, current: { pq: pq('ab') }, locked: false })).toBeNull();
  });
  it('lets a legacy deal take a key with or without one', () => {
    expect(dealPqRegistrationRefusal({ hybrid: false, key: {}, current: null, locked: true })).toBeNull();
    expect(dealPqRegistrationRefusal({ hybrid: false, key: { pq: pq('ab') }, current: null, locked: false })).toBeNull();
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @settlx/deal-engine test -- pq-deal deal-key-registration`
Expected: FAIL; the modules do not exist or the export is missing.

- [ ] **Step 3: Implement the decision**

Create `services/deal-engine/src/securex/pq-deal.ts`:
```ts
import { ethers } from 'ethers';

/**
 * Which SecureX deals are hybrid (DealEscrow createHybrid, ML-DSA-65), decided once per deal and stored in its
 * context as `securexPq` ({ scheme: 2 } or null). Every signer and every check of that deal follows the stored
 * decision, so a deal never changes format halfway: signatures collected before the escrow exists (the seller's
 * activation, the buyer's at finalisation) are already in the format the escrow will take.
 */
export type DealPq = { scheme: 2 } | null;

/** SECUREX_HYBRID=ml-dsa-65 turns hybrid deals on; it needs SECUREX_PQ_VERIFIER, the ML-DSA-65 adapter's address. */
export function hybridSetting(): { verifier: string } | null {
  const v = process.env.SECUREX_HYBRID?.trim();
  if (!v) return null;
  if (v !== 'ml-dsa-65') throw new Error(`SECUREX_HYBRID must be ml-dsa-65 or unset, not ${v}`);
  const verifier = process.env.SECUREX_PQ_VERIFIER?.trim();
  if (!verifier || !ethers.isAddress(verifier)) {
    throw new Error('SECUREX_HYBRID=ml-dsa-65 needs SECUREX_PQ_VERIFIER, the ML-DSA-65 verifier address registered on the escrow');
  }
  return { verifier: ethers.getAddress(verifier) };
}

export interface PqDealDeps {
  hybridOn: () => boolean;
  /** The registration (signing_keys.public_key_jwk) of this user on this deal, or null. */
  keyOf: (userId: string, dealId: string) => Promise<{ pq?: unknown } | null>;
  save: (dealId: string, pq: DealPq) => Promise<void>;
}

export async function securexPqOf(
  d: PqDealDeps,
  deal: { id: string; buyerId: string | null; sellerId: string | null; escrowContractId?: string | null; context?: any },
): Promise<DealPq> {
  const stored = deal.context?.securexPq;
  if (stored !== undefined) return stored;
  let pq: DealPq = null;
  // A deal whose escrow exists was created before this decision existed: legacy. A party that already registered a
  // key without a post-quantum half keeps the deal legacy rather than being asked to register again.
  if (!deal.escrowContractId && d.hybridOn()) {
    const keys = await Promise.all([deal.buyerId, deal.sellerId].map((u) => (u ? d.keyOf(u, deal.id) : null)));
    if (keys.every((k) => !k || k.pq)) pq = { scheme: 2 };
  }
  await d.save(deal.id, pq);
  return pq;
}
```

In `services/deal-engine/src/securex/runtime.ts`, add:
```ts
import { hybridSetting, securexPqOf, type DealPq } from './pq-deal';
import type { PartyKey } from './seats';

/** A party's registered keys on a deal: its address and, when registered, its ML-DSA-65 public key. */
export function dealPartyKey(repo: DealRepository) {
  return async (userId: string, dealId: string): Promise<PartyKey | null> => {
    const jwk = (await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any;
    const address = keyAddress(jwk);
    return address ? { address, pqPublicKey: jwk?.pq?.publicKey ?? null } : null;
  };
}

/** The live per-deal decision (pq-deal.ts), stored in the deal's context. */
export function dealPqLive(repo: DealRepository) {
  return (deal: { id: string; buyerId: string | null; sellerId: string | null; escrowContractId?: string | null; context?: any }): Promise<DealPq> =>
    securexPqOf({
      hybridOn: () => hybridSetting() !== null,
      keyOf: async (userId, dealId) => ((await repo.dealSigningKey(userId, dealId))?.publicKeyJwk as any) ?? null,
      save: (dealId, pq) => repo.updateContext(dealId, { securexPq: pq }),
    }, deal);
}
```
`repo.updateContext(id, patch)` merges `patch` into `deals.context` by read-modify-write (`deal.repository.ts:437`). Its `patch` is `Partial<DealContext>`, so add `securexPq?: { scheme: 2 } | null;` to the `DealContext` interface (`grep -rn "interface DealContext" services/deal-engine/src`), with a one-line comment naming `securex/pq-deal.ts`, and add that file to this task's `git add`.

- [ ] **Step 4: Implement the registration rule**

Append to `services/deal-engine/src/deal-key-registration.ts`:
```ts
/**
 * The post-quantum half of a deal registration. On a hybrid deal (pq-deal.ts) the key must carry one: the escrow
 * commits it at createHybrid and takes no signature without it. Once the key is locked (dealKeyLocked) the
 * post-quantum key is held like the address: registered again as it is, never replaced; the escrow names it.
 */
export function dealPqRegistrationRefusal(input: {
  hybrid: boolean;
  key: { pq?: { publicKey: string } };
  current: { pq?: { publicKey: string } } | null;
  locked: boolean;
}): { status: number; code: string; error: string } | null {
  if (input.hybrid && !input.key.pq) {
    return {
      status: 409, code: 'PQ_KEY_REQUIRED',
      error: 'this deal is signed with a post-quantum key as well: reload the app so it registers one, then try again',
    };
  }
  const was = input.current?.pq?.publicKey?.toLowerCase();
  const now = input.key.pq?.publicKey?.toLowerCase();
  if (input.locked && was && now !== was) {
    return {
      status: 409, code: 'PQ_KEY_LOCKED',
      error: 'this deal already has your post-quantum key and it can no longer be replaced: only registered again as it is',
    };
  }
  return null;
}
```

- [ ] **Step 5: Wire the route and add the read**

In `server.ts` `POST /v1/signing-keys`:
1. Destructure `pqProof` from the body with the rest.
2. After `assertRegisteredKey` succeeds:
   - If `key.crv === 'secp256k1' && key.pq`, then a `dealId` is required. Without one, reply 400 `{ error: 'a post-quantum key is registered for one deal', code: 'PQ_PROOF_INVALID' }`.
   - `verifyPqProof(key.pq.publicKey, dealId, key.address, pqProof)` must hold. Otherwise reply 400 `{ error: 'the post-quantum key was not proven: reload the app and try again', code: 'PQ_PROOF_INVALID' }`.
3. Inside the `if (dealId != null)` block, after the existing `refusal` check, and only when `chainOf(deal) === 'securex'`:
```ts
    const currentJwk = (await repo.dealSigningKey(subjectId, dealId))?.publicKeyJwk as any;
    const pqRefusal = dealPqRegistrationRefusal({
      hybrid: (await dealPqLive(repo)(deal!)) !== null,
      key: key as any, current: currentJwk ?? null,
      locked: dealKeyLocked(deal!, current ? await holdsMoney(current) : false, await wireExpected()),
    });
    if (pqRefusal) return sendRefusal(reply, pqRefusal);
```
   `sendRefusal` takes `{ status, code, error }`; if its shape differs, reply `reply.code(pqRefusal.status).send({ error: pqRefusal.error, code: pqRefusal.code })`.

Add the read route next to `GET /v1/deals/:id/securex/sign/:action`:
```ts
/**
 * Whether this SecureX deal is hybrid (ML-DSA-65 as well as ECDSA), for the browser that signs on it: its signer
 * signs every escrow message of a hybrid deal with both keys, and checks the escrow's binding before it does.
 */
app.get('/v1/deals/:id/securex/pq', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  const deal = await loadDealForCaller(req, reply, id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex') return reply.code(404).send({ error: 'this deal does not settle on SecureX' });
  const pq = await dealPqLive(repo)(deal);
  return reply.send({ scheme: pq?.scheme ?? null, verifier: pq ? hybridSetting()?.verifier ?? null : null });
});
```
Import `dealPqLive` (and `dealPartyKey`, used in Task 5) from `./securex/runtime`, `hybridSetting` from `./securex/pq-deal`, `dealPqRegistrationRefusal` from `./deal-key-registration`, and `verifyPqProof` from `@settlx/shared`.

- [ ] **Step 6: Run the tests and the typecheck**

Run:
```powershell
pnpm --filter @settlx/deal-engine test -- pq-deal deal-key-registration
pnpm --filter @settlx/deal-engine typecheck
```
Expected: PASS, and the typecheck exits 0.

- [ ] **Step 7: Commit**

```powershell
git add services/deal-engine/src/securex/pq-deal.ts services/deal-engine/src/securex/pq-deal.test.ts services/deal-engine/src/deal-key-registration.ts services/deal-engine/src/deal-key-registration.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/server.ts
git commit -m "Engine: each SecureX deal is decided hybrid or legacy once and keeps it, a deal key registers its ML-DSA-65 key with a proof of possession, a locked one is never replaced, and GET /securex/pq tells the browser"
```

---

### Task 5: Every arriving escrow signature is checked in both halves

**Files:**
- Modify: `services/deal-engine/src/securex/approvals.ts`, `services/deal-engine/src/securex/top-up.ts`, `services/deal-engine/src/b2b/rider.ts`, `services/deal-engine/src/securex/runtime.ts` (the `riderPlanOf` wiring), `services/deal-engine/src/server.ts` (the approval and top-up callers, `POST /v1/deals/:id/securex/erase`, the withdrawal destroy check)
- Test: `services/deal-engine/src/securex/approvals.test.ts`, `services/deal-engine/src/securex/top-up.test.ts`, `services/deal-engine/src/b2b/rider.test.ts` (append to each)

**Interfaces:**
- Consumes: Task 3 `verifyEscrowSignature`, `PartyKey`; Task 4 `DealPq`, `dealPqLive`, `dealPartyKey`.
- Produces:
  - `ApprovalDeps` gains `dealPq: (deal: ApprovalDeal) => Promise<DealPq>` and `partyKey: (userId: string, dealId: string) => Promise<PartyKey | null>`.
  - `topUpSignedBy(p, sigs, buyer: PartyKey, hybrid: boolean)`.
  - `riderPlanOf` deps gain `sellerPqKey: () => Promise<string | null>` and `hybrid: () => Promise<boolean>`.
- Permits (`action.kind === 'permit'`, the top-up's permit) stay `verifyPartySignature` (ECDSA, token domain).

- [ ] **Step 1: Write the failing tests**

Append to `approvals.test.ts`. The file's `deps` object needs the two new members for its existing cases. Add `dealPq: async () => null, partyKey: async (u) => keys[u] ? { address: keys[u]!, pqPublicKey: null } : null` to it, then:
```ts
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';

describe('approvals on a hybrid SecureX deal', () => {
  const buyerPq = mlDsa65FromSeed(new Uint8Array(32).fill(1));
  const hdeps: ApprovalDeps = {
    ...deps,
    dealPq: async () => ({ scheme: 2 }),
    partyKey: async (u) => (u === 'buyer-user' ? { address: buyerKey.address, pqPublicKey: ethers.hexlify(buyerPq.publicKey) } : null),
  };
  const payload = () => payloadFor(env, { ...deal, buyer: buyerKey.address, seller: sellerKey.address }, { kind: 'activate' });

  it('accept the buyer\'s hybrid signature over the step', async () => {
    const signature = await signHybrid(buyerKey, await payload() as any, buyerPq);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature })).toMatchObject({ ok: true, signature });
  });

  it('refuse a bare ECDSA signature, and a hybrid one under another post-quantum key', async () => {
    const p = await payload();
    const bare = await buyerKey.signTypedData(p.domain, p.types as any, p.value);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature: bare })).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    const wrong = await signHybrid(buyerKey, p as any, mlDsa65FromSeed(new Uint8Array(32).fill(9)));
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature: wrong })).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
  });

  it('ask a party with no post-quantum key on a hybrid deal to register again', async () => {
    const signature = await signHybrid(sellerKey, await payload() as any, buyerPq);
    expect(await checkApprovalSignature(hdeps, deal, 'SELLER', { kind: 'activate' }, { signature })).toMatchObject({ ok: false, code: 'DEAL_KEY_REQUIRED' });
  });

  it('keep the funding permit on ECDSA: it is the token\'s message, not the escrow\'s', async () => {
    const deadline = BigInt(Math.floor(NOW / 1000) + APPROVAL_PERMIT_MIN_SECS + 60);
    const p = await payloadFor(env, { ...deal, buyer: buyerKey.address, seller: sellerKey.address }, { kind: 'permit' }, { permitDeadline: deadline });
    const signature = await buyerKey.signTypedData(p.domain, p.types as any, p.value);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'permit' }, { signature, permitDeadline: Number(deadline) })).toMatchObject({ ok: true });
  });
});
```

Append to `top-up.test.ts`, using the file's existing payload fixtures (`p` with `permit` and `topUp`; adapt the names to the file):
```ts
it('take the TopUpBuffer message in both halves on a hybrid deal, and the permit in ECDSA', async () => {
  const key = mlDsa65FromSeed(new Uint8Array(32).fill(4));
  const permit = await buyer.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value);
  const topUp = await signHybrid(buyer, p.topUp as any, key);
  const party = { address: buyer.address, pqPublicKey: ethers.hexlify(key.publicKey) };
  expect(topUpSignedBy(p, { permit, topUp }, party, true)).toBe(true);
  const bareTopUp = await buyer.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
  expect(topUpSignedBy(p, { permit, topUp: bareTopUp }, party, true)).toBe(false);
  expect(topUpSignedBy(p, { permit, topUp: bareTopUp }, { ...party, pqPublicKey: null }, false)).toBe(true);
});
```

Append to `b2b/rider.test.ts` a case where `riderPlanOf` gets `hybrid: async () => true` and `sellerPqKey: async () => pub`:
- the seller's `signHybrid` signature over the `ApproveRider` payload yields a plan;
- the bare ECDSA signature throws `RiderPlanError`.

Build the payload the way the file's existing passing case does; the existing cases get `hybrid: async () => false, sellerPqKey: async () => null`.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @settlx/deal-engine test -- approvals top-up rider`
Expected: FAIL. The hybrid cases fail on the new deps and signatures; the existing cases fail to typecheck until the deps exist.

- [ ] **Step 3: Implement**

`securex/approvals.ts`:
- Add `dealPq` and `partyKey` to `ApprovalDeps`, with the doc lines from the Interfaces block.
- Replace the final verification:
```ts
  // The funding permit is the token's message: ECDSA, whatever the deal. Every other step is the escrow's.
  if (action.kind === 'permit') {
    if (!verifyPartySignature(payload, signature, own)) {
      return { ok: false, status: 400, code: 'SIGNATURE_INVALID', error: 'that signature is not from your key for this deal, or not for this step' };
    }
    return { ok: true, party, signature, meta };
  }
  const hybrid = (await deps.dealPq(deal)) !== null;
  const key = hybrid && userId ? await deps.partyKey(userId, deal.id) : { address: own, pqPublicKey: null };
  if (hybrid && !key?.pqPublicKey) {
    return { ok: false, status: 409, code: 'DEAL_KEY_REQUIRED', error: 'register your post-quantum key for this deal first' };
  }
  if (!verifyEscrowSignature(payload, signature, key!, hybrid)) {
    return { ok: false, status: 400, code: 'SIGNATURE_INVALID', error: 'that signature is not from your keys for this deal, or not for this step' };
  }
  return { ok: true, party, signature, meta };
```
The browser re-registers on `DEAL_KEY_REQUIRED` (`securex-sign.ts withDealKey`), which now sends the post-quantum key.

`securex/top-up.ts`: change `topUpSignedBy` to take `(p, sigs, buyer: PartyKey, hybrid: boolean)`:
```ts
  return typeof sigs.permit === 'string' && typeof sigs.topUp === 'string'
    && verifyPartySignature(p.permit, sigs.permit, buyer.address) && verifyEscrowSignature(p.topUp, sigs.topUp, buyer, hybrid);
```
Then update its callers (`grep -n "topUpSignedBy(" services/deal-engine/src`). Each passes `await dealPartyKey(repo)(deal.buyerId, deal.id)` (refuse as today when null) and `(await dealPqLive(repo)(deal)) !== null`.

`b2b/rider.ts`:
- `riderPlanOf`'s deps gain `sellerPqKey: () => Promise<string | null>` and `hybrid: () => Promise<boolean>`.
- The check becomes:
```ts
  const hybrid = await d.hybrid();
  const sellerKey = { address: seller, pqPublicKey: hybrid ? await d.sellerPqKey() : null };
  if (!verifyEscrowSignature(payload, signature, sellerKey, hybrid)) throw new RiderPlanError(SIGN_AGAIN);
```
- In `securex/runtime.ts` `riderPlan` wiring, add:
```ts
      sellerPqKey: async () => (deal.sellerId ? (await dealPartyKey(repo)(deal.sellerId, deal.id))?.pqPublicKey ?? null : null),
      hybrid: async () => (await dealPqLive(repo)(await repo.get(deal.id) as any)) !== null,
```

`server.ts`:
- **Approvals.** Every `ApprovalDeps` object built for `checkApprovalSignature` (`grep -n "checkApprovalSignature(" services/deal-engine/src/server.ts`) gains `dealPq: (d) => dealPqLive(repo)(deal)` and `partyKey: dealPartyKey(repo)`. Use the route's own `deal` row, which carries `context` and `escrowContractId`.
- **`POST /v1/deals/:id/securex/erase`.** Replace `verifyPartySignature(payload as any, signature, holder)` with:
```ts
    !verifyEscrowSignature(payload as any, signature, (await dealPartyKey(repo)(u.userId, id))!, (await dealPqLive(repo)(deal)) !== null)
```
- **Withdrawal destroy.** In the withdrawal route's destroy check (`verifyPartySignature(destroy as any, b.destroySignature, t.holder)`), use `verifyEscrowSignature(destroy as any, b.destroySignature, (await dealPartyKey(repo)(u.userId, t.deal.id))!, (await dealPqLive(repo)(t.deal)) !== null)`. The withdrawal permit and intents stay ECDSA. If `u` is not in scope there, take the user id from `t` as the route already does to find `t.holder`.

- [ ] **Step 4: Run the tests and the typecheck**

Run:
```powershell
pnpm --filter @settlx/deal-engine test -- approvals top-up rider seats
pnpm --filter @settlx/deal-engine typecheck
```
Expected: PASS, and the typecheck exits 0.

- [ ] **Step 5: Commit**

```powershell
git add services/deal-engine/src/securex/approvals.ts services/deal-engine/src/securex/approvals.test.ts services/deal-engine/src/securex/top-up.ts services/deal-engine/src/securex/top-up.test.ts services/deal-engine/src/b2b/rider.ts services/deal-engine/src/b2b/rider.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/server.ts
git commit -m "Engine: on a hybrid deal every escrow signature that arrives (approvals, the top-up's TopUpBuffer, the trader's carve-out, erase attestations) is checked in both halves against the registered keys; permits stay ECDSA"
```

---

### Task 6: Settlement creates hybrid deals, checks the binding before money moves, and signs both halves

**Files:**
- Modify: `services/deal-engine/src/securex/settlement.ts`, `services/deal-engine/src/securex/runtime.ts`, `services/deal-engine/src/rails/runtime.ts`
- Test: `services/deal-engine/src/securex/settlement.test.ts` (append)

**Interfaces:**
- Consumes:
  - Task 2: `CreateArgs.pq`, `Securex.pqBindingOf`.
  - Task 3: `platformSign`, `platformPqKey`.
  - Task 4: `DealPq`, `dealPqLive`, `dealPartyKey`, `hybridSetting`.
  - `@securex/core` `pqKeyHash`.
- Produces:
  - `SettlementDeps` gains:
    - `dealPq: (deal: SettlementDeal) => Promise<DealPq>`;
    - `partyKey: (userId: string, dealId: string) => Promise<PartyKey | null>`;
    - `platformSign: (payload: TypedPayload, hybrid: boolean) => Promise<string>`;
    - `platformPqPublicKey: () => Uint8Array`;
    - `pqVerifier: () => string | null`.
  - `sx` Pick gains `'pqBindingOf'`.
  - `class PqBindingError extends Error { readonly code = 'PQ_BINDING_MISMATCH' }`.
- Behaviour:
  - **`provision`** creates a hybrid deal with the commitments `[buyer, seller, platform]`.
  - **`fund`** checks `pqBindingOf` first:
    - the verifier must equal `pqVerifier()`;
    - each commitment must equal the registered key's hash;
    - a mismatch throws `PqBindingError` before any money moves.
  - **`quorum`** signs the SettlX seat through `platformSign`.
  - **The eraser's SettlX attestation** is hybrid on a hybrid deal.

- [ ] **Step 1: Write the failing tests**

Append to `settlement.test.ts`, building on the file's existing deps factory. Give its default deps `dealPq: async () => null`, `partyKey: async (u) => ...`, `platformSign: (p, h) => ...`, `platformPqPublicKey: () => new Uint8Array(1952)`, `pqVerifier: () => null`, and `sx.pqBindingOf`. Then:
```ts
import { mlDsa65FromSeed } from '@settlx/shared';
const core = require('@securex/core');

describe('a hybrid deal in settlement', () => {
  const buyerPq = mlDsa65FromSeed(new Uint8Array(32).fill(1)).publicKey;
  const sellerPq = mlDsa65FromSeed(new Uint8Array(32).fill(2)).publicKey;
  const platformPq = mlDsa65FromSeed(new Uint8Array(32).fill(3)).publicKey;
  const VERIFIER = '0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA';
  const commitments = [core.pqKeyHash(buyerPq), core.pqKeyHash(sellerPq), core.pqKeyHash(platformPq)];

  // hybridDeps(): the file's deps with dealPq -> { scheme: 2 }, partyKey returning buyerPq / sellerPq as hex with the
  // existing addresses, platformPqPublicKey -> platformPq, pqVerifier -> VERIFIER, and sx.pqBindingOf answering
  // { verifier: VERIFIER, commitments } unless overridden.

  it('create the escrow with createHybrid and the three commitments in seat order', async () => {
    const d = hybridDeps();
    await new SecurexSettlement(d).provision(deal);
    expect(d.sx.createDeal).toHaveBeenCalledWith(expect.objectContaining({ pq: { scheme: 2, commitments } }));
  });

  it('refuse to create a hybrid deal while a party has no post-quantum key', async () => {
    const d = hybridDeps({ partyKey: async (u: string) => ({ address: addressOf(u), pqPublicKey: null }) });
    await expect(new SecurexSettlement(d).provision(deal)).rejects.toThrow(/post-quantum key/);
    expect(d.sx.createDeal).not.toHaveBeenCalled();
  });

  it('fund nothing when the escrow binds another verifier or another key', async () => {
    for (const binding of [{ verifier: '0x' + '11'.repeat(20), commitments }, { verifier: VERIFIER, commitments: [commitments[1], commitments[0], commitments[2]] }]) {
      const d = hybridDeps({ pqBindingOf: async () => binding });
      await expect(new SecurexSettlement(d).fund(fundedDeal)).rejects.toMatchObject({ code: 'PQ_BINDING_MISMATCH' });
      expect(d.sx.permitAndFund).not.toHaveBeenCalled();
    }
  });

  it('sign the SettlX seat\'s part of a quorum through platformSign, hybrid', async () => {
    const d = hybridDeps();
    await new SecurexSettlement(d).releaseMilestone(fundedDeal, milestoneId, ['SELLER', 'SETTLX']);
    expect(d.platformSign).toHaveBeenCalledWith(expect.anything(), true);
  });
});
```
Name `hybridDeps`, `deal`, `fundedDeal`, `addressOf` and `milestoneId` after the fixtures the file already has. `sx.createDeal`, `sx.permitAndFund` and `platformSign` are `jest.fn()`s, as the file's existing `sx` members are.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter @settlx/deal-engine test -- settlement`
Expected: FAIL.

- [ ] **Step 3: Implement**

`securex/settlement.ts`:
- Add the deps and the Pick member from the Interfaces block, and import `pqKeyHash` from `@securex/core` and `PartyKey` from `./seats`.
- Add:
```ts
/** The escrow's post-quantum binding is not the one SettlX created: nothing is funded (a lost or wrong key strands money). */
export class PqBindingError extends Error {
  readonly code = 'PQ_BINDING_MISMATCH';
  constructor(message: string) { super(message); this.name = 'PqBindingError'; }
}
```
- In `provision`, before `createDeal`:
```ts
    const pq = await this.d.dealPq(deal);
    let pqArgs: { scheme: 2; commitments: [string, string, string] } | undefined;
    if (pq) {
      const [bk, sk] = await Promise.all([this.d.partyKey(deal.buyerId!, deal.id), this.d.partyKey(deal.sellerId!, deal.id)]);
      if (!bk?.pqPublicKey) throw new Error('the buyer has not registered a post-quantum key for this deal');
      if (!sk?.pqPublicKey) throw new Error('the seller has not registered a post-quantum key for this deal');
      pqArgs = { scheme: 2, commitments: [
        pqKeyHash(ethers.getBytes(bk.pqPublicKey)), pqKeyHash(ethers.getBytes(sk.pqPublicKey)), pqKeyHash(this.d.platformPqPublicKey()),
      ] };
    }
```
  Pass `pq: pqArgs` in the `createDeal` call.
- Add the check, and call `await this.assertPqBinding(deal);` in `fund` right after the `escrowContractId` check, before `ensureRider`:
```ts
  /**
   * The escrow's binding is exactly what SettlX created: the published verifier and the registered keys in their
   * seats. Asked before any money moves on a hybrid deal; the contract proves neither (DealEscrow PqBinding).
   */
  private async assertPqBinding(deal: SettlementDeal): Promise<void> {
    if (!(await this.d.dealPq(deal))) return;
    const [b, bk, sk] = await Promise.all([
      this.d.sx.pqBindingOf(deal.escrowContractId!),
      this.d.partyKey(deal.buyerId!, deal.id), this.d.partyKey(deal.sellerId!, deal.id),
    ]);
    const want = [bk?.pqPublicKey, sk?.pqPublicKey].map((k) => (k ? pqKeyHash(ethers.getBytes(k)) : null));
    want.push(pqKeyHash(this.d.platformPqPublicKey()));
    const verifier = this.d.pqVerifier();
    if (!verifier || b.verifier.toLowerCase() !== verifier.toLowerCase()) {
      throw new PqBindingError('the escrow names another post-quantum verifier than SettlX publishes: not funded');
    }
    if (b.commitments.some((c, i) => !want[i] || c.toLowerCase() !== want[i]!.toLowerCase())) {
      throw new PqBindingError("the escrow does not hold the parties' registered post-quantum keys: not funded");
    }
  }
```
- In `quorum`, the platform line becomes:
```ts
        out.push(await this.d.platformSign(payload, (await this.d.dealPq(deal)) !== null));
```
  Hoist the `dealPq` call above the loop.

`securex/runtime.ts` `securexSettlement`, add to the deps object:
```ts
    dealPq: async (deal) => dealPqLive(repo)((await repo.get(deal.id)) as any),
    partyKey: dealPartyKey(repo),
    platformSign,
    platformPqPublicKey: () => platformPqKey().publicKey,
    pqVerifier: () => hybridSetting()?.verifier ?? null,
```
Import `platformSign` and `platformPqKey` from `./seats`, and `hybridSetting` from `./pq-deal`.

Also check how `finalise/cosign` maps funding errors. It maps `FundingPermitStaleError` to `SIGNATURE_INVALID` (`grep -n "FundingPermitStaleError" services/deal-engine/src/server.ts`). Map `PqBindingError` to `409 { code: 'PQ_BINDING_MISMATCH', error }` beside it, and record a platform audit `SECUREX_PQ_BINDING_MISMATCH` with the deal id, the same way a rider mismatch is recorded (`riderMismatchAlarm`).

`rails/runtime.ts` `platformAttestation`:
```ts
    platformAttestation: async (id) => {
      const p = await sx.destroyDigest(chainDealId(id), NONCE.destroy.SETTLX);
      const hybrid = (await dealPqLive(repo)((await repo.get(id)) as any)) !== null;
      return { nonce: NONCE.destroy.SETTLX, signature: await platformSign(p, hybrid) };
    },
```
Import `platformSign` from `../securex/seats` and `dealPqLive` from `../securex/runtime`.

- [ ] **Step 4: Run the tests and the typecheck**

Run:
```powershell
pnpm --filter @settlx/deal-engine test -- settlement
pnpm --filter @settlx/deal-engine typecheck
pnpm --filter @settlx/deal-engine test
```
Expected: all pass. The full engine suite has no failures caused by this branch. If a test fails on `main` too, name it in the report as pre-existing.

- [ ] **Step 5: Commit**

```powershell
git add services/deal-engine/src/securex/settlement.ts services/deal-engine/src/securex/settlement.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/server.ts
git commit -m "Settlement: a hybrid deal is created with createHybrid and the registered keys in seat order, funded only once the escrow's binding is checked against them and the published verifier, and the SettlX seat signs both halves"
```

---

### Task 7: The browser signs both halves and checks its own seat

**Files:**
- Create: `apps/web/src/securex-rpc.ts`
- Modify: `apps/web/src/signing.ts`, `apps/web/src/securex-sign.ts`, `apps/web/src/api.ts`, `apps/web/src/SecurexSettlement.tsx` (import `RPC_URL` from `securex-rpc.ts` instead of defining it), `apps/web/src/vite-env.d.ts` (or wherever `ImportMetaEnv` is declared; add `VITE_SECUREX_PQ_VERIFIER`)
- Test: none in `apps/web`, which has no test runner. The logic it calls is tested in Task 1. The check is the typecheck and the build.

**Interfaces:**
- Consumes:
  - Task 1: `pqSeedFromVault`, `mlDsa65FromSeed`, `signHybrid`, `isEscrowPayload`, `signPqProof`, `pqBindingProblem`, `dealSalt`, `toRegisteredKey`.
  - Task 4: `GET /v1/deals/:id/securex/pq`; registration with `pqProof`.
  - The escrow ABI fragments `getDeal` and `pqBindingOf` from `@settlx/securex` (`ESCROW_ABI`).
- Produces:
  - `registrationFor(dealId): Promise<{ publicKeyJwk: RegisteredKey; pqProof: string }>`.
  - `signTypedDataForDeal` signs hybrid on a hybrid deal's escrow messages.
  - `class PqBindingError extends Error`.
  - `api.registerDealKey(dealId, publicKeyJwk, pqProof)`, `api.securexPq(dealId)`.

- [ ] **Step 1: Move the RPC URL to its own module**

Create `apps/web/src/securex-rpc.ts`:
```ts
/**
 * The SecureX RPC, through the deployment's own proxy (deal-engine /v1/securex/rpc, eth_* methods only).
 *
 * Absolute, because ethers will not take a path: `new JsonRpcProvider('/rpc')` fails with "unsupported protocol" at
 * the first call. Resolved against the page's own origin, so it stays same-origin and behind the same proxy.
 */
export const RPC_URL = new URL(
  import.meta.env.VITE_SECUREX_RPC ?? `${import.meta.env.VITE_API_BASE ?? 'http://localhost:3000'}/v1/securex/rpc`,
  window.location.origin,
).toString();
```
In `SecurexSettlement.tsx`, delete its `RPC_URL` constant and its comment, and add `import { RPC_URL } from './securex-rpc';`.

- [ ] **Step 2: Add the API calls**

In `apps/web/src/api.ts`, replace `registerDealKey` and add `securexPq`:
```ts
  /** Register the keys this browser derived for one deal; the post-quantum one with its proof of possession. */
  registerDealKey: (dealId: string, publicKeyJwk: unknown, pqProof?: string) =>
    req<{ id: string }>('POST', '/v1/signing-keys', { dealId, publicKeyJwk, ...(pqProof ? { pqProof } : {}) }),
  /** Whether a SecureX deal is hybrid (ML-DSA-65 as well as ECDSA), and the verifier it should name. */
  securexPq: (dealId: string) =>
    req<{ scheme: 2 | null; verifier: string | null }>('GET', `/v1/deals/${dealId}/securex/pq`),
```

- [ ] **Step 3: Sign hybrid and check the seat in `signing.ts`**

Add to `apps/web/src/signing.ts`:
```ts
import { ESCROW_ABI, makeProvider } from '@settlx/securex';
import { isEscrowPayload, mlDsa65FromSeed, pqBindingProblem, pqSeedFromVault, signHybrid, signPqProof, type PqKeyPair } from '@settlx/shared';
import { api } from './api';
import { RPC_URL } from './securex-rpc';

/** The escrow holds another post-quantum key or verifier for this deal than this browser's: nothing is signed. */
export class PqBindingError extends Error {
  constructor(message: string) { super(message); this.name = 'PqBindingError'; }
}

/** Post-quantum keys by deal, zeroed on lock() like the vault. */
const pqKeys = new Map<string, PqKeyPair>();
/** Whether each deal is hybrid, as the server said this session. */
const pqOfDeal = new Map<string, { scheme: 2 | null; verifier: string | null }>();

async function pqKeyFor(dealId: string): Promise<PqKeyPair> {
  if (vault === null) throw new LockedError();
  const hit = pqKeys.get(dealId);
  if (hit) return hit;
  const seed = await pqSeedFromVault(vault, dealSalt(dealId));
  const key = mlDsa65FromSeed(seed);
  seed.fill(0);
  pqKeys.set(dealId, key);
  return key;
}

async function dealPq(dealId: string) {
  let pq = pqOfDeal.get(dealId);
  if (!pq) { pq = await api.securexPq(dealId); pqOfDeal.set(dealId, pq); }
  return pq;
}

/**
 * The own-seat check (spec item 5): before signing on a deal that exists on chain, the escrow must name the verifier
 * this build publishes and hold this browser's post-quantum key in its own seat. Skipped while the deal is not on
 * chain yet (the activation signed before the escrow exists): the engine checks the binding before funding then.
 * Read through the deployment's RPC proxy, so it catches a wrong registration or a bug, not a lying engine.
 */
async function checkOwnSeat(dealId: string, domain: ethers.TypedDataDomain, myAddress: string, key: PqKeyPair) {
  const provider = makeProvider(RPC_URL, Number(domain.chainId));
  try {
    const escrow = new ethers.Contract(String(domain.verifyingContract), ESCROW_ABI as unknown as string[], provider);
    const id = ethers.keccak256(ethers.toUtf8Bytes(dealId));
    const d = await escrow.getDeal(id);
    if (Number(d.state) === 0) return;
    const seat = d.buyer.toLowerCase() === myAddress.toLowerCase() ? 'BUYER'
      : d.seller.toLowerCase() === myAddress.toLowerCase() ? 'SELLER' : null;
    if (!seat) throw new PqBindingError('this deal on the escrow does not name your deal address');
    const [verifier, commitments] = await escrow.pqBindingOf(id);
    const problem = pqBindingProblem({
      binding: { verifier, commitments: [...commitments] as [string, string, string] }, seat,
      ownPqPublicKey: key.publicKey,
      expectedVerifier: import.meta.env.VITE_SECUREX_PQ_VERIFIER as string | undefined,
    });
    if (problem) throw new PqBindingError(problem);
  } finally {
    provider.destroy();
  }
}
```
Change `lock()` to also run `for (const k of pqKeys.values()) k.secretKey.fill(0); pqKeys.clear(); pqOfDeal.clear();`. Do the same in `useVault`.

Replace `registrationFor`:
```ts
/** The body for `POST /v1/signing-keys`: both keys, and the proof that this browser holds the post-quantum one. */
export async function registrationFor(dealId: string): Promise<{ publicKeyJwk: RegisteredKey; pqProof: string }> {
  const identity = await dealIdentity(dealId);
  const key = await pqKeyFor(dealId);
  return { publicKeyJwk: toRegisteredKey(identity, key.publicKey), pqProof: signPqProof(key, dealId, identity.address) };
}
```

Replace the body of `signTypedDataForDeal`:
```ts
  const { wallet } = await identityFor(dealSalt(dealId));
  const payload = { domain, types, value };
  // A hybrid deal's escrow messages carry both halves; permits and everything else stay ECDSA.
  if (isEscrowPayload(payload) && (await dealPq(dealId)).scheme === 2) {
    const key = await pqKeyFor(dealId);
    await checkOwnSeat(dealId, domain, wallet.address, key);
    return signHybrid(wallet, payload, key);
  }
  return wallet.signTypedData(domain, types, value);
```

Add `VITE_SECUREX_PQ_VERIFIER?: string` to `ImportMetaEnv` where the other `VITE_SECUREX_*` are declared. Run `grep -rn "VITE_SECUREX_RPC" apps/web/src` to find it; if nothing declares them, `import.meta.env` is untyped and nothing is needed.

- [ ] **Step 4: Update the registration callers and the refusal copy**

In `apps/web/src/securex-sign.ts`, both `api.registerDealKey(dealId, await registrationFor(dealId))` calls (in `signSecurexStep` and `withDealKey`) become:
```ts
    const r = await registrationFor(dealId);
    await api.registerDealKey(dealId, r.publicKeyJwk, r.pqProof);
```
`grep -rn "registrationFor(" apps/web/src` lists every caller; update each the same way.

In `securexRefusal`, add before the `switch`:
```ts
  if (e instanceof PqBindingError) return `This deal's escrow does not match your keys (${e.message}). Do not fund or sign it; contact SettlX.`;
```
Add these cases to the `switch`:
```ts
    case 'PQ_KEY_REQUIRED':
    case 'PQ_PROOF_INVALID':
      return 'This deal is signed with a post-quantum key as well. Reload the page so your browser registers it, then try again.';
    case 'PQ_KEY_LOCKED':
      return 'Your keys for this deal are already fixed and cannot change. Use the device and key vault you started this deal with.';
    case 'PQ_BINDING_MISMATCH':
      return 'SettlX stopped this funding: the escrow does not hold the keys registered for this deal. Nothing was taken. SettlX will contact you.';
```
Import `PqBindingError` from `./signing`.

- [ ] **Step 5: Typecheck and build**

Run:
```powershell
pnpm --filter @settlx/shared build
pnpm --filter @settlx/securex build
pnpm --filter web exec tsc -b
$env:SETTLX_BASE='app'; pnpm --filter web build; Remove-Item Env:SETTLX_BASE
```
Expected:
- Every command exits 0.
- The Vite report lists the bundle. Note the size change of the main chunk in the report: the spike measured ML-DSA-65 at about 40 KB gzip.

- [ ] **Step 6: Commit**

```powershell
git add apps/web/src/securex-rpc.ts apps/web/src/signing.ts apps/web/src/securex-sign.ts apps/web/src/api.ts apps/web/src/SecurexSettlement.tsx
git commit -m "Web: a hybrid deal's escrow messages are signed with the deal's ML-DSA-65 key as well, after checking the escrow holds that key in this browser's seat under the published verifier; the deal key registers with its proof of possession"
```
Add the env-typing file to the `git add` if it changed.

---

### Task 8: The end-to-end scripts sign as the browser does, and the client has a hybrid run

**Files:**
- Modify: `services/deal-engine/src/securex/e2e-helpers.ts`, every `services/deal-engine/src/**/e2e-*.ts` that signs an escrow message itself, `services/securex/scripts/e2e.ts`

**Interfaces:**
- Consumes: Task 1 (`pqSeedFromVault`, `mlDsa65FromSeed`, `signHybrid`, `signPqProof`, `toRegisteredKey`, `isEscrowPayload`); Task 2 (`createDeal` with `pq`, `pqBindingOf`); Task 4 (`GET .../securex/pq`).
- Produces: `signEscrow(s: Session, vault: Uint8Array, dealId: string, payload): Promise<string>`, exported from `e2e-helpers.ts`. It signs hybrid when the deal is hybrid.

- [ ] **Step 1: Update the helpers**

In `services/deal-engine/src/securex/e2e-helpers.ts`, add:
```ts
import { isEscrowPayload, mlDsa65FromSeed, pqSeedFromVault, signHybrid, signPqProof } from '@settlx/shared';

/** A deal's ML-DSA-65 key, derived the way the browser does. */
export async function dealPqKey(vault: Uint8Array, dealId: string) {
  const seed = await pqSeedFromVault(vault, dealSalt(dealId));
  try { return mlDsa65FromSeed(seed); } finally { seed.fill(0); }
}

/** Sign one escrow message the way the browser does: both halves on a hybrid deal (GET .../securex/pq). */
export async function signEscrow(s: Session, vault: Uint8Array, dealId: string, payload: any): Promise<string> {
  const w = await dealWallet(vault, dealId);
  const { scheme } = await s.call('GET', `/v1/deals/${dealId}/securex/pq`);
  if (scheme === 2 && isEscrowPayload(payload)) return signHybrid(w, payload, await dealPqKey(vault, dealId));
  return w.signTypedData(payload.domain, payload.types, payload.value);
}
```
`signStep` signs through `signEscrow`, so the permit stays ECDSA because its domain is not the escrow's:
```ts
export async function signStep(s: Session, vault: Uint8Array, dealId: string, step: string) {
  const { payload } = await s.call('GET', `/v1/deals/${dealId}/securex/sign/${step}`);
  return { signature: await signEscrow(s, vault, dealId, payload), deadline: Number(payload.value.deadline) };
}
```
`registerKey` registers both keys with the proof:
```ts
export async function registerKey(s: Session, vault: Uint8Array, dealId: string) {
  const w = await dealWallet(vault, dealId);
  const pq = await dealPqKey(vault, dealId);
  const jwk = toRegisteredKey({ address: w.address, publicKey: w.signingKey.compressedPublicKey, salt: dealSalt(dealId) } as any, pq.publicKey);
  await s.call('POST', '/v1/signing-keys', { dealId, publicKeyJwk: jwk, pqProof: signPqProof(pq, dealId, w.address) });
  return w.address;
}
```

- [ ] **Step 2: Route the scripts' own escrow signatures through `signEscrow`**

Run: `grep -rn "signTypedData(" services/deal-engine/src --include="e2e*.ts"`.
- For each hit that signs a payload whose domain is `DealEscrow` (a top-up's `topUp`, an erase or destroy, a charge, a rider), replace it with `await signEscrow(<session>, <vault>, <dealId>, <payload>)`.
- Leave permits, withdrawal intents and non-escrow payloads as they are.
- List every replacement in the report.

- [ ] **Step 3: Add a hybrid run to the client's e2e**

In `services/securex/scripts/e2e.ts`, after the legacy checks and before the final `PASS`, add a section that runs only when `SECUREX_PQ_VERIFIER` is set:
```ts
  const pqVerifier = process.env.SECUREX_PQ_VERIFIER;
  if (!pqVerifier) {
    console.log('  skip hybrid deal: set SECUREX_PQ_VERIFIER');
  } else {
    const { mlDsa65FromSeed, signHybrid } = await import('@settlx/shared');
    const core = require('@securex/core');
    const pqOf = () => mlDsa65FromSeed(ethers.randomBytes(32));
    const [bPq, sPq, pPq] = [pqOf(), pqOf(), pqOf()];
    const hStamp = Date.now();
    const hb = (await deriveDealIdentity(PASS, dealSalt(`e2e-hb-${hStamp}`))).wallet.connect(provider);
    const hs = (await deriveDealIdentity(PASS, dealSalt(`e2e-hs-${hStamp}`))).wallet;
    const hp = ethers.Wallet.createRandom();
    const hId = ethers.hexlify(ethers.randomBytes(32));
    const hTotal = ethers.parseUnits('10', decimals);
    await (await dispenser.drip(hb.address, { gasPrice: 0, gasLimit: 250_000 })).wait();
    await sx.createDeal({
      dealId: hId, buyer: hb.address, seller: hs.address, platform: hp.address, total: hTotal, buffer: 0n, fee: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600), contentHash: ethers.keccak256('0x'),
      commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash], content: new Uint8Array(),
      pq: { scheme: 2, commitments: [core.pqKeyHash(bPq.publicKey), core.pqKeyHash(sPq.publicKey), core.pqKeyHash(pPq.publicKey)] },
    });
    const binding = await sx.pqBindingOf(hId);
    check('the hybrid deal names the published verifier', binding.verifier.toLowerCase() === pqVerifier.toLowerCase());
    await sx.fundFrom(hId, hb);
    const act = await sx.activateDigest(hId, 1n);
    const actTx = await sx.activateDeal(hId, 1n, [await signHybrid(hb, act as any, bPq), await signHybrid(hs, act as any, sPq)]);
    const rel = await sx.releaseDigest(hId, hs.address, hTotal, 1n);
    const relTx = await sx.releaseTo(hId, hs.address, hTotal, 1n, [await signHybrid(hb, rel as any, bPq), await signHybrid(hp, rel as any, pPq)]);
    check('the hybrid deal settles on hybrid signatures', (await sx.readDeal(hId)).state === 'Settled');
    for (const [what, h] of [['activate', actTx.txHash], ['release', relTx.txHash]] as const) {
      const rc = await provider.getTransactionReceipt(h);
      console.log(`  gas  hybrid ${what}: ${rc?.gasUsed}`);
      check(`hybrid ${what} fits the 12M class`, !!rc && rc.gasUsed < 12_000_000n);
    }
    let refused = false;
    try { await sx.refundDeal(hId, 2n, [await hb.signTypedData(act.domain, act.types as any, act.value), await hs.signTypedData(act.domain, act.types as any, act.value)]); }
    catch { refused = true; }
    check('a bare ECDSA quorum is refused on a hybrid deal', refused);
  }
```
The `activate` and `release` nonces (`1n`) follow the legacy section's convention in this file. If that section uses another nonce, use the same. The refund sends wrong-message bare ECDSA signatures on a deal that is already settled, so it must revert whatever the order of checks; it only shows that nothing reaches the chain unrefused. If `fundFrom` needs the buffer approved, `buffer: 0n` keeps `total + buffer` equal to `total`.

- [ ] **Step 4: Typecheck**

Run:
```powershell
pnpm --filter @settlx/deal-engine typecheck
pnpm --filter @settlx/securex exec tsc --noEmit -p .
```
Expected: both exit 0. These scripts run against the devnet only, in Task 9, after the user's go.

- [ ] **Step 5: Commit**

```powershell
git add services/deal-engine/src/securex/e2e-helpers.ts services/securex/scripts/e2e.ts
git commit -m "E2E: the scripts register both deal keys and sign escrow messages as the browser does, and the client's e2e settles a hybrid deal on the devnet escrow and checks its gas class"
```
Add each `e2e-*.ts` changed in Step 2 to the `git add`.

---

### Task 9: Devnet rollout — HOLD for the user's explicit go

Do not start this task without the user's explicit go in the conversation. It changes the shared VPS:
- the deal engine and its secrets;
- the web build;
- the linked chain-repo package on the host;
- and the devnet chain, through the e2e runs.

**What it does when approved:**
- New SecureX deals on the devnet become hybrid.
- Deals already in flight stay as decided.
- Nothing about the escrow changes; it is already live with scheme 2 registered.

- [ ] **Step 1: Confirm with the user**, naming:
  - the engine restart;
  - the new secret `SECUREX_PLATFORM_PQ_SEED`, generated on the host and never copied off it, and its backup and escrow policy: the same as `SECUREX_PLATFORM_KEY`'s, decided before the seed is generated (losing it takes the SettlX seat out of every hybrid quorum; see Residual risks);
  - the web rebuild;
  - that devnet deals created after the switch are hybrid and use the unaudited verifier.

- [ ] **Step 2: Update the linked core on the host**
  - The host's `@securex/core` links to `/home/apps/private blockchain/packages/core`.
  - Check its git state is clean.
  - Bring it to `main` at or after 59d1c81.
  - Run `npx tsc -b packages/core` there.
  - Back up the old `dist` first.

- [ ] **Step 3: Deploy the engine and the web**
  - Follow the host's existing procedure for `/home/apps/settlx`. It is not a git checkout; the previous SettlX deploys record how files were synced.
  - Deploy branch `hybrid-signing`'s tree.
  - Run `pnpm install`.
  - Build the web with `SETTLX_BASE=app` and `VITE_SECUREX_PQ_VERIFIER=0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA`.

- [ ] **Step 4: Configure the engine**
  - Back up `.env` as `.env.bak-before-hybrid`.
  - Add `SECUREX_HYBRID=ml-dsa-65` and `SECUREX_PQ_VERIFIER=0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA`.
  - Generate `SECUREX_PLATFORM_PQ_SEED` on the host: `node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))"`, written straight into the secret store the engine's provider reads (the `env` provider means `.env`). Never print it in a transcript.
  - Restart `settlx-deal-engine`.
  - Check the log for `secrets resolved` with the same missing list as before, minus nothing new. A bad hybrid setting stops the engine at startup with a message naming the setting (never its value).
  - **Rollback.** Unsetting `SECUREX_HYBRID` (and restarting) stops new hybrid deals only. Deals already hybrid stay hybrid, and they keep working only while `SECUREX_PQ_VERIFIER` and `SECUREX_PLATFORM_PQ_SEED` stay configured: without the verifier their funding is refused, and without the seed the SettlX seat cannot sign in their quorums. Never remove either while a hybrid deal is open.

- [ ] **Step 5: Verify**
  1. Run SettlX `services/securex/scripts/e2e.ts` with `SECUREX_PQ_VERIFIER` set, the way the 2026-12-11 legacy run was made: locally through an SSH tunnel to the node, `tsx` from the pnpm store, the manifest copied from `/var/www/settlx-devnet/devnet.json`. Both the legacy and the hybrid sections must pass. Record the hybrid gas figures.
  2. Run `services/deal-engine/src/securex/e2e-deal.ts` on the host against the restarted engine; it registers, signs and settles through the real routes. It must pass with the deal hybrid: `GET /v1/deals/<id>/securex/pq` returns `scheme: 2`, and the escrow's `pqBindingOf` returns the verifier above.
  3. Check the engine log for errors.

- [ ] **Step 6: Record**
  - Add a dated section to `docs/superpowers/reports/2026-12-pqc-spike-notes.md` in the chain repo, through a branch and PR there, or tell the user if they prefer it elsewhere.
  - Give it: the switch time, the platform seat's post-quantum public key hash (never the seed), and the e2e results and gas.

---

## Residual risks this plan does not remove

Each of these is stated so it is a decision, not a surprise:

- **The buyer's first funding is not checked by the browser.**
  - At finalisation the escrow is created and funded in one engine call, so the buyer's own-seat check cannot run between the two.
  - The engine checks the binding before funding (Task 6), and the browser checks on every later signature.
  - A compromised engine could still commit a wrong buyer key and fund in the same call. If it did, the buyer's next signature attempt refuses and alarms, and before the deadline the platform and the seller can refund.
  - Removing this needs a separate step: create the escrow before the buyer's finalise signature. That changes the deadline and cancellation behaviour, so it is a plan of its own.
- **The own-seat check trusts the RPC proxy.** The browser reads the chain through the engine's RPC proxy, so the check catches wrong registrations and bugs, not an engine that lies about chain state.
- **A lost vault secret still strands funds after the deadline.** Recovering the per-deal post-quantum key relies on vault recovery, exactly like the ECDSA deal key: both come from the same vault secret. A lost vault secret loses both. Spec item 5's warning stands as written.
- **The verifiers are unaudited.** That holds until the audit in section 10, step 5 of the spike report. Devnet only.
- **Losing the SettlX seat's post-quantum seed.**
  - If `SECUREX_PLATFORM_PQ_SEED` is lost, the SettlX seat leaves every hybrid quorum, including the "platform + counterparty refund before the deadline" path.
  - It needs the same backup and escrow policy as `SECUREX_PLATFORM_KEY`.
  - Task 9 must not generate it without that policy decided.
- **Downgrade.**
  - The browser cannot tell that a deal should have been hybrid. A compromised engine could decide legacy and call `create`.
  - Later mitigations: close legacy creation on the escrow once SettlX is fully hybrid, or a "hybrid required" build flag after cutover.
