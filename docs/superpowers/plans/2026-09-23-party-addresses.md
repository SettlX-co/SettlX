# Party Addresses From The Vault — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a Stellar deal's party addresses come from the counterparty's vault instead of a custodial wallet, behind a flag, without changing who signs yet.

**Architecture:** `RegisteredKey` gains an Ed25519 variant so a Stellar address can be registered the way a SecureX one already is. A new `party-address.ts` in deal-engine is the single place that decides between a custodial wallet and a registered key, switched by `PARTY_CUSTODY`. The orchestrator calls it instead of `walletForDeal`.

**Tech Stack:** TypeScript, WebCrypto, `@stellar/stellar-sdk` (server only), jest.

## Global Constraints

- `pnpm` is not on PATH here. Run everything as `corepack pnpm ...`.
- Never add a `Co-Authored-By` trailer to a commit.
- `@settlx/shared` is bundled for the browser. It must not import
  `@stellar/stellar-sdk` — strkey encoding is implemented there instead.
- `PARTY_CUSTODY` defaults to `platform`. Nothing in this plan changes
  behaviour until it is set to `vault`.
- **Nothing in this plan may change who signs.** Provisioning an escrow with a
  vault-derived party address while the platform still signs for it produces an
  escrow nobody can move. The flag is what keeps those apart; Plan 3 closes it.

---

### Task 1: A registered key can be Ed25519

**Files:**
- Modify: `packages/shared/src/deal-identity.ts`
- Create: `packages/shared/src/strkey.ts`
- Test: `packages/shared/src/strkey.test.ts`, `packages/shared/src/deal-identity.test.ts`

**Interfaces:**
- Produces: `encodeEd25519PublicKey(raw: Uint8Array): string` and
  `decodeEd25519PublicKey(address: string): Uint8Array` in `strkey.ts`;
  `RegisteredKey = Secp256k1RegisteredKey | Ed25519RegisteredKey` in
  `deal-identity.ts`, with `assertRegisteredKey` validating either.

**Why not `@stellar/stellar-sdk`:** it would be pulled into the browser bundle
for two functions. Strkey is base32 over a version byte, the 32-byte payload and
a CRC16-XModem — small enough to own, and the test vectors pin it.

- [ ] **Step 1: Write the failing strkey test**

```ts
import { encodeEd25519PublicKey, decodeEd25519PublicKey } from './strkey';

describe('strkey', () => {
  // From the Stellar protocol docs (SEP-0023 test vectors).
  const RAW = Buffer.from('3f0c34bf93ad0d9971d04ccc90f705511c838aad9734a4a2fb0d7a03fc7fe89a', 'hex');
  const ADDR = 'GA7QYNF7SOWQ3MZUJJILAERCHSNZRQ2PNWC3C4XNQ7WNBQJLPB3YRSVQ';

  it('encodes a known key to its known address', () => {
    expect(encodeEd25519PublicKey(RAW)).toBe(ADDR);
  });

  it('round-trips', () => {
    expect(Buffer.from(decodeEd25519PublicKey(ADDR))).toEqual(RAW);
  });

  it('refuses an address whose checksum does not match', () => {
    // One character changed. Without the CRC this decodes to a DIFFERENT valid
    // -looking key, and funds would go to an address nobody holds.
    const bad = ADDR.slice(0, -1) + (ADDR.endsWith('Q') ? 'R' : 'Q');
    expect(() => decodeEd25519PublicKey(bad)).toThrow(/checksum/);
  });

  it('refuses a non-account version byte', () => {
    expect(() => decodeEd25519PublicKey('SA7QYNF7SOWQ3MZUJJILAERCHSNZRQ2PNWC3C4XNQ7WNBQJLPB3YRSVQ'))
      .toThrow(/not an account address/);
  });

  it('refuses the wrong payload length', () => {
    expect(() => encodeEd25519PublicKey(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cd packages/shared && corepack pnpm exec jest src/strkey.test.ts`
Expected: FAIL — module not found.

**Note:** the test vector above must be checked against a real encoder before
being trusted. Run
`node -e "const {Keypair}=require('@stellar/stellar-sdk');console.log(Keypair.fromRawEd25519Seed(Buffer.alloc(32,1)).publicKey())"`
from `services/deal-engine` and use a pair you have generated, rather than one
copied from a document, if the vector above does not verify.

- [ ] **Step 3: Implement strkey.ts**

```ts
/**
 * Stellar strkey, for the two operations this workspace needs.
 *
 * Owned rather than imported. `@stellar/stellar-sdk` has this, and pulling it
 * into `@settlx/shared` would put the whole SDK into a browser bundle for two
 * functions. The format is small and fully pinned by the tests: a version byte,
 * a 32-byte payload, and a CRC16-XModem, base32-encoded without padding.
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION_ACCOUNT = 6 << 3;   // 0x30 -> 'G'

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    let code = (crc >>> 8) & 0xff;
    code ^= b & 0xff;
    code ^= code >>> 4;
    crc = ((crc << 8) & 0xffff) ^ ((code << 12) & 0xffff) ^ ((code << 5) & 0xffff) ^ code;
  }
  return crc & 0xffff;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Uint8Array {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error(`invalid base32 character ${JSON.stringify(ch)}`);
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}

export function encodeEd25519PublicKey(raw: Uint8Array): string {
  if (raw.length !== 32) throw new Error(`an Ed25519 public key is 32 bytes, got ${raw.length}`);
  const payload = new Uint8Array(1 + 32);
  payload[0] = VERSION_ACCOUNT;
  payload.set(raw, 1);
  const sum = crc16(payload);
  const full = new Uint8Array(payload.length + 2);
  full.set(payload);
  full[payload.length] = sum & 0xff;
  full[payload.length + 1] = (sum >>> 8) & 0xff;
  return base32Encode(full);
}

export function decodeEd25519PublicKey(address: string): Uint8Array {
  const bytes = base32Decode(address);
  if (bytes.length !== 35) throw new Error(`a Stellar address decodes to 35 bytes, got ${bytes.length}`);
  if (bytes[0] !== VERSION_ACCOUNT) {
    throw new Error(`not an account address: version byte 0x${bytes[0].toString(16)}`);
  }
  const payload = bytes.subarray(0, 33);
  const given = bytes[33] | (bytes[34] << 8);
  // Without this a single mistyped character decodes to a different, perfectly
  // well-formed key — and a payout goes to an address nobody holds.
  if (crc16(payload) !== given) throw new Error('address checksum does not match');
  return payload.subarray(1);
}
```

- [ ] **Step 4: Run the strkey test**

Run: `cd packages/shared && corepack pnpm exec jest src/strkey.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing registered-key test**

```ts
import { assertRegisteredKey } from './deal-identity';
import { encodeEd25519PublicKey } from './strkey';

describe('Ed25519 registered keys', () => {
  const raw = new Uint8Array(32).fill(7);
  const address = encodeEd25519PublicKey(raw);
  const publicKey = Buffer.from(raw).toString('hex');

  it('accepts a well-formed Ed25519 record', () => {
    expect(assertRegisteredKey({ crv: 'ed25519', publicKey, address }))
      .toEqual({ crv: 'ed25519', publicKey, address });
  });

  // The property the whole validator exists for: the two halves cannot
  // disagree, or an approval verifies against a key that is not the party on
  // chain.
  it('refuses a record whose address is not its public key', () => {
    const other = encodeEd25519PublicKey(new Uint8Array(32).fill(8));
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey, address: other }))
      .toThrow(/does not match/);
  });

  it('still accepts secp256k1 records unchanged', () => {
    // Reuse whatever the existing secp256k1 tests in this file build.
    expect(() => assertRegisteredKey(validSecp256k1Record())).not.toThrow();
  });

  it('refuses an unknown curve by name', () => {
    expect(() => assertRegisteredKey({ crv: 'p256', publicKey, address }))
      .toThrow(/secp256k1|ed25519/);
  });
});
```

- [ ] **Step 6: Make `RegisteredKey` a union**

In `deal-identity.ts`, replace the single interface:

```ts
export interface Secp256k1RegisteredKey {
  readonly crv: 'secp256k1';
  readonly publicKey: string;
  readonly address: string;
}

/**
 * A Stellar party address.
 *
 * `address` is the strkey form of `publicKey`, so the two are redundant — and
 * deliberately both stored, for the same reason the secp256k1 record stores
 * both: the escrow adapter wants an address, the verifier wants a key, and
 * deriving one from the other at each call site is how they drift.
 */
export interface Ed25519RegisteredKey {
  readonly crv: 'ed25519';
  /** hex, 32 bytes. */
  readonly publicKey: string;
  /** strkey, `G...`. */
  readonly address: string;
}

export type RegisteredKey = Secp256k1RegisteredKey | Ed25519RegisteredKey;
```

Extend `assertRegisteredKey` to branch on `crv`, keeping every existing
secp256k1 check on that branch and, for `ed25519`, checking that
`encodeEd25519PublicKey(fromHex(publicKey)) === address`. Keep the error
messages naming both accepted curves.

- [ ] **Step 7: Run the whole shared suite**

Run: `cd packages/shared && corepack pnpm test`
Expected: PASS, including the existing secp256k1 tests.

- [ ] **Step 8: Commit**

```bash
git add packages/shared/src/strkey.ts packages/shared/src/strkey.test.ts \
        packages/shared/src/deal-identity.ts packages/shared/src/deal-identity.test.ts \
        packages/shared/src/index.ts
git commit -m "A registered signing key can be a Stellar address"
```

---

### Task 2: The client registers a Stellar key per deal

**Files:**
- Modify: `apps/web/src/signing.ts`
- Modify: `services/deal-engine/src/server.ts` (the `POST /v1/signing-keys` docblock only — `assertRegisteredKey` now does the work)

**Interfaces:**
- Consumes: `stellarSeedFromVault`, `encodeEd25519PublicKey` from `@settlx/shared`.
- Produces: `stellarIdentity(dealId: string): Promise<Ed25519RegisteredKey>` in `signing.ts`.

- [ ] **Step 1: Add the derivation**

In `apps/web/src/signing.ts`, alongside `dealIdentity`:

```ts
/**
 * The Stellar address for one deal, derived from the same vault.
 *
 * Separate from `dealIdentity` because the curves are not interchangeable: the
 * SecureX escrow recovers a secp256k1 signer with `ECDSA.recover`, and Stellar
 * verifies Ed25519. A single "identity" covering both would let a caller
 * register the wrong one for the chain it is settling on, which is approvable
 * in the app and unreleasable on chain.
 */
export async function stellarIdentity(dealId: string): Promise<Ed25519RegisteredKey> {
  if (vault === null) throw new LockedError();
  const seed = await stellarSeedFromVault(vault, dealSalt(dealId));
  try {
    const raw = await ed25519PublicKeyFromSeed(seed);
    return {
      crv: 'ed25519',
      publicKey: toHex(raw),
      address: encodeEd25519PublicKey(raw),
    };
  } finally {
    seed.fill(0);
  }
}
```

- [ ] **Step 2: Derive the public key from the seed**

WebCrypto's Ed25519 support is uneven across browsers, so do not assume
`crypto.subtle.importKey('raw', seed, 'Ed25519', ...)` works. Add
`ed25519PublicKeyFromSeed` to `packages/shared/src/strkey.ts`'s neighbour —
a new `packages/shared/src/ed25519.ts` — using `@noble/curves/ed25519`, which
is already in the dependency tree via `@scure`/`@noble` (confirm with
`corepack pnpm why @noble/curves` from `packages/shared` before adding it).

Test it against a known seed/public-key pair generated with
`Keypair.fromRawEd25519Seed` in `services/deal-engine`, so the two libraries are
pinned against each other rather than each against itself.

- [ ] **Step 3: Verify the two libraries agree**

Run a one-off script in `services/deal-engine` that derives the public key for
ten random seeds with both `@noble/curves` and `@stellar/stellar-sdk`'s
`Keypair.fromRawEd25519Seed`, and asserts the strkey forms match.
Expected: ten matches. A mismatch here means every party address would be wrong.

- [ ] **Step 4: Commit**

```bash
git add packages/shared/src/ed25519.ts packages/shared/src/ed25519.test.ts \
        apps/web/src/signing.ts packages/shared/src/index.ts
git commit -m "Derive a deal's Stellar address in the browser"
```

---

### Task 3: One place decides where a party address comes from

**Files:**
- Create: `services/deal-engine/src/party-address.ts`
- Test: `services/deal-engine/src/party-address.test.ts`
- Modify: `services/deal-engine/src/release.orchestrator.ts:952-959`

**Interfaces:**
- Produces: `partyCustody(): 'platform' | 'vault'`,
  `resolvePartyAddress(deps, userId, dealId, opts): Promise<string>` where
  `deps = { walletForDeal, getSigningKey }` — injected, so the test needs no
  database.

- [ ] **Step 1: Write the failing test**

```ts
import { partyCustody, resolvePartyAddress, PartyKeyMissingError } from './party-address';

const G = 'GA7QYNF7SOWQ3MZUJJILAERCHSNZRQ2PNWC3C4XNQ7WNBQJLPB3YRSVQ';

describe('partyCustody', () => {
  const saved = process.env.PARTY_CUSTODY;
  afterEach(() => { process.env.PARTY_CUSTODY = saved; if (saved === undefined) delete process.env.PARTY_CUSTODY; });

  it('defaults to platform', () => {
    delete process.env.PARTY_CUSTODY;
    expect(partyCustody()).toBe('platform');
  });

  // Not a silent default: a typo that fell back to 'platform' would quietly
  // keep the platform signing for parties on a deployment that meant to stop.
  it('throws on an unrecognised value rather than defaulting', () => {
    process.env.PARTY_CUSTODY = 'valut';
    expect(() => partyCustody()).toThrow(/must be "platform" or "vault"/);
  });
});

describe('resolvePartyAddress', () => {
  const deps = {
    walletForDeal: jest.fn(async () => 'GCUSTODIALWALLETADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    getSigningKey: jest.fn(async () => ({ publicKeyJwk: { crv: 'ed25519', publicKey: 'aa', address: G } })),
  };
  beforeEach(() => jest.clearAllMocks());

  it('uses the custodial wallet under platform custody', async () => {
    process.env.PARTY_CUSTODY = 'platform';
    await resolvePartyAddress(deps as any, 'u1', 'd1', { mayCreate: true });
    expect(deps.walletForDeal).toHaveBeenCalledWith('u1', 'd1', { mayCreate: true });
    expect(deps.getSigningKey).not.toHaveBeenCalled();
  });

  it('uses the registered key under vault custody', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    expect(await resolvePartyAddress(deps as any, 'u1', 'd1', { mayCreate: true })).toBe(G);
    expect(deps.walletForDeal).not.toHaveBeenCalled();
  });

  // The failure that matters. Falling back to a custodial wallet here would
  // provision an escrow naming an address the party does not hold.
  it('refuses rather than falling back when no key is registered', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const empty = { ...deps, getSigningKey: jest.fn(async () => null) };
    await expect(resolvePartyAddress(empty as any, 'u1', 'd1', { mayCreate: true }))
      .rejects.toThrow(PartyKeyMissingError);
  });

  it('refuses a registered key that is not Ed25519', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const wrong = { ...deps, getSigningKey: jest.fn(async () => ({ publicKeyJwk: { crv: 'secp256k1', publicKey: '0x02aa', address: '0xabc' } })) };
    await expect(resolvePartyAddress(wrong as any, 'u1', 'd1', {}))
      .rejects.toThrow(/ed25519/);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cd services/deal-engine && corepack pnpm exec jest src/party-address.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
/**
 * Where a party's on-chain address comes from.
 *
 * Under `platform` it is a custodial wallet whose sole signer is
 * PLATFORM_SIGNER — today's behaviour, and the reason the escrow's 2-of-3 is
 * enforced by this application rather than by the chain.
 *
 * Under `vault` it is the address the counterparty's own browser derived from
 * their vault and registered. The platform holds no key for it.
 *
 * Nothing here changes who SIGNS. Provisioning an escrow with a vault-derived
 * address while the platform still signs for it produces an escrow nobody can
 * move, so the flag stays `platform` until the signing path is inverted.
 */
export type PartyCustody = 'platform' | 'vault';

export class PartyKeyMissingError extends Error {
  constructor(userId: string, dealId: string) {
    super(
      `no Stellar signing key registered by ${userId} for deal ${dealId}. Under ` +
        'PARTY_CUSTODY=vault the party derives their own address, so there is ' +
        'nothing to fall back to — a custodial wallet here would name an ' +
        'address the party does not hold.',
    );
    this.name = 'PartyKeyMissingError';
  }
}

export function partyCustody(): PartyCustody {
  const raw = (process.env.PARTY_CUSTODY ?? 'platform').trim().toLowerCase();
  if (raw !== 'platform' && raw !== 'vault') {
    throw new Error(
      `PARTY_CUSTODY must be "platform" or "vault", got ${JSON.stringify(raw)}. ` +
        'Defaulting silently would keep the platform signing for parties on a ' +
        'deployment that meant to stop.',
    );
  }
  return raw;
}

export interface PartyAddressDeps {
  walletForDeal(userId: string, dealId: string, opts: { mayCreate?: boolean }): Promise<string>;
  getSigningKey(subjectId: string, dealId?: string | null): Promise<{ publicKeyJwk: unknown } | null>;
}

export async function resolvePartyAddress(
  deps: PartyAddressDeps,
  userId: string,
  dealId: string,
  opts: { mayCreate?: boolean } = {},
): Promise<string> {
  if (partyCustody() === 'platform') {
    return deps.walletForDeal(userId, dealId, opts);
  }
  const row = await deps.getSigningKey(userId, dealId);
  if (!row) throw new PartyKeyMissingError(userId, dealId);
  const key = row.publicKeyJwk as { crv?: string; address?: string };
  if (key?.crv !== 'ed25519' || !key.address) {
    throw new Error(
      `the key ${userId} registered for deal ${dealId} is ${JSON.stringify(key?.crv)}, ` +
        'not ed25519. A secp256k1 key is a SecureX address and cannot be a ' +
        'signer on a Stellar escrow.',
    );
  }
  return key.address;
}
```

- [ ] **Step 4: Run the test**

Run: `cd services/deal-engine && corepack pnpm exec jest src/party-address.test.ts`
Expected: PASS.

- [ ] **Step 5: Route the orchestrator through it**

Replace the bodies at `release.orchestrator.ts:952-959`:

```ts
  private async buyerAddress(deal: any): Promise<string> {
    if (!deal.buyerId) throw new Error('deal has no buyerId');
    return resolvePartyAddress(this.repo as any, deal.buyerId, deal.id, {
      mayCreate: !deal.escrowContractId,
    });
  }
  private async sellerAddress(deal: any): Promise<string> {
    if (!deal.sellerId) throw new Error('deal has no sellerId');
    return resolvePartyAddress(this.repo as any, deal.sellerId, deal.id, {
      mayCreate: !deal.escrowContractId,
    });
  }
```

- [ ] **Step 6: Run the orchestrator suite**

Run: `cd services/deal-engine && corepack pnpm test`
Expected: PASS, all suites. `PARTY_CUSTODY` is unset in tests, so every existing
case still takes the custodial path.

- [ ] **Step 7: Commit**

```bash
git add services/deal-engine/src/party-address.ts services/deal-engine/src/party-address.test.ts \
        services/deal-engine/src/release.orchestrator.ts
git commit -m "One place decides where a party address comes from"
```

---

### Task 4: Make the flag visible and verify

**Files:**
- Modify: `services/deal-engine/src/doctor.ts`

- [ ] **Step 1: Report the custody mode in checkup**

In the `key vault` section, following the `line(...)` style already there:

```ts
  const custody = (process.env.PARTY_CUSTODY ?? 'platform').trim().toLowerCase();
  if (custody === 'platform') {
    line(WARN, 'PARTY_CUSTODY', 'platform — PLATFORM_SIGNER signs for buyer and seller, so the escrow 2-of-3 is enforced by this application and not by the chain');
  } else if (custody === 'vault') {
    line(OK, 'PARTY_CUSTODY', 'vault — parties hold their own keys');
  } else {
    line(BAD, 'PARTY_CUSTODY', `unrecognised value ${JSON.stringify(custody)} — the service will refuse to start`);
    problems.push(`PARTY_CUSTODY is ${JSON.stringify(custody)}, not "platform" or "vault"`);
  }
```

- [ ] **Step 2: Full verification**

```bash
cd packages/shared && corepack pnpm exec tsc -b && corepack pnpm test
cd ../../services/deal-engine && corepack pnpm exec tsc -b && corepack pnpm test
cd ../../apps/web && corepack pnpm exec tsc -b && corepack pnpm build
```

Expected: all clean. deal-engine should be at 291 tests plus whatever Task 3 added.

- [ ] **Step 3: Confirm the default path is unchanged**

Run: `cd services/deal-engine && corepack pnpm checkup`
Expected: `PARTY_CUSTODY  platform` as a WARN, and no new entry in the verdict.

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/doctor.ts
git commit -m "Say which custody mode a host is running"
```

---

## Out of scope — Plan 3, the signing inversion

`invokeWithApprovers` simulates, calls `authorizeEntry` with a `Keypair` for
every required address, rebuilds and submits, all in one synchronous call. Under
`PARTY_CUSTODY=vault` the platform has no keypair for a party seat, so that call
has to split in two:

1. simulate, and hand the client the auth entry preimages it must sign;
2. receive the signatures, rebuild the entries with them, and submit.

That needs an awaiting-signature state on proposals, because a deal would
otherwise sit between an approval and a signature with nothing recording it. It
also needs the `authorizeEntry` callback form rather than the keypair form, and
the existing comment at `soroban-escrow.ts:269-273` explains precisely why the
two differ — read it before touching that loop.

Until Plan 3 lands, `PARTY_CUSTODY=vault` provisions escrows that cannot be
moved. It must not be set on any host holding real value.
