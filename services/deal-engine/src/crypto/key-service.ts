import { hkdfSync, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Key material for field-level encryption, blind indexes, and password
 * peppering. See docs/Confidentiality-Spec.md §3c.2 for the scope model.
 *
 * Three scopes, deliberately separated so one authorization cannot be widened
 * into another:
 *
 *   deal:<dealId>  — deal content: milestones, inspections, documents, audit
 *                    payloads. Reading deal X derives exactly deal X's key.
 *   user:<userId>  — identity and PII. Outlives any single deal, and is the
 *                    unit a GDPR erasure request operates on.
 *   global         — the blind-index HMAC key and the password pepper. Used to
 *                    COMPUTE, never to recover a value.
 *
 * Keys are derived rather than stored: HKDF-SHA256 over a root key, with the
 * scope in the `info` parameter. Nothing per-deal has to be persisted, and two
 * scopes can never collide because the scope string is part of the derivation.
 *
 * PRODUCTION NOTE: `LocalKeyService` keeps the root key in process memory,
 * which is appropriate for development and CI only. In production the root key
 * belongs in a KMS/HSM and `KeyService` should be implemented by a client that
 * performs derivation inside the boundary, so the root key never enters
 * application memory. The interface is deliberately async for that reason —
 * every call site already awaits.
 */
export interface KeyService {
  /** 32-byte data encryption key for a scope. */
  dataKey(scope: KeyScope): Promise<Buffer>;
  /** 32-byte key for deterministic blind-index HMACs. */
  blindIndexKey(): Promise<Buffer>;
  /** 32-byte key used to pepper passwords before hashing. */
  pepperKey(): Promise<Buffer>;
}

export type KeyScope =
  | { kind: 'deal'; id: string }
  | { kind: 'user'; id: string }
  | { kind: 'global' };

export function scopeLabel(scope: KeyScope): string {
  return scope.kind === 'global' ? 'global' : `${scope.kind}:${scope.id}`;
}

const KEY_LEN = 32;

/**
 * ERASABLE DEALS.
 *
 * A key derived from the root alone can never be forgotten: whoever holds the
 * root can always derive it again. So each new deal gets a random secret of
 * its own, stored beside it, and its key is derived from the root AND that
 * secret. Deleting the secret is erasing the deal: everything encrypted under
 * its key -- descriptions, documents, audit payloads, proposals -- becomes
 * permanently unreadable, in the database and in every backup once the
 * secret's own copies in those backups have rotated out.
 *
 * Deals created before this have no secret and keep the root-only key; they
 * cannot be erased cryptographically, only by overwriting.
 */
export interface DealSecrets {
  /** The deal's secret; 'erased' once it has been destroyed; null for an older deal that never had one. */
  secretFor(dealId: string): Promise<Buffer | 'erased' | null>;
}

let dealSecrets: DealSecrets | null = null;

/** Wired at startup by the repository, which owns the table the secrets live in. */
export function setDealSecrets(store: DealSecrets | null): void {
  dealSecrets = store;
}

/** The deal has been erased: its key no longer exists. */
export class DealErasedError extends Error {
  readonly code = 'DEAL_ERASED';
  constructor(readonly dealId: string) { super(`deal ${dealId} has been erased`); }
}

export class LocalKeyService implements KeyService {
  private readonly root: Buffer;

  constructor(rootKey: Buffer) {
    if (rootKey.length !== KEY_LEN) {
      throw new Error(`root key must be ${KEY_LEN} bytes, got ${rootKey.length}`);
    }
    this.root = rootKey;
  }

  /**
   * There is deliberately no default. A fallback here would mean every
   * deployment that forgot to set the variable shares one publicly-known key,
   * which is the failure mode that made DOC_ENCRYPTION_KEY dangerous.
   */
  /**
   * `resolve` defaults to the environment but is injected at boot with the
   * configured secret provider (see secrets.ts), so the root key can come from
   * a secrets file or a vault command rather than `process.env` — where it is
   * readable at /proc/<pid>/environ, inherited by every child process, and
   * present in any core dump.
   */
  static fromEnv(
    varName = 'DATA_ROOT_KEY',
    resolve: (name: string) => string | undefined = (n) => process.env[n],
  ): LocalKeyService {
    const b64 = resolve(varName);
    if (!b64) {
      throw new Error(
        `${varName} is not set. Generate one with: openssl rand -base64 32`,
      );
    }
    const key = Buffer.from(b64, 'base64');
    if (key.length !== KEY_LEN) {
      throw new Error(`${varName} must decode to ${KEY_LEN} bytes, got ${key.length}`);
    }
    return new LocalKeyService(key);
  }

  private derive(info: string, salt: Buffer = Buffer.alloc(0)): Buffer {
    // Salt is fixed and non-secret; HKDF's security here rests on the root key.
    // `info` carries the scope, so distinct scopes yield independent keys.
    // A deal with an erasable secret passes it as the salt: see DealSecrets.
    return Buffer.from(hkdfSync('sha256', this.root, salt, info, KEY_LEN));
  }

  async dataKey(scope: KeyScope): Promise<Buffer> {
    if (scope.kind === 'deal' && dealSecrets) {
      const secret = await dealSecrets.secretFor(scope.id);
      if (secret === 'erased') throw new DealErasedError(scope.id);
      if (secret) return this.derive(`settlx/data/${scopeLabel(scope)}`, secret);
    }
    return this.derive(`settlx/data/${scopeLabel(scope)}`);
  }

  async blindIndexKey(): Promise<Buffer> {
    return this.derive('settlx/blind-index');
  }

  async pepperKey(): Promise<Buffer> {
    return this.derive('settlx/password-pepper');
  }
}

/**
 * Pepper a password before hashing: `bcrypt(HMAC(pepperKey, password))`.
 *
 * Two things this buys, beyond what bcrypt alone gives:
 *  - A stolen `password_hash` column cannot be attacked offline at all without
 *    the pepper key, which lives in the key service and not in the database.
 *  - It sidesteps bcrypt's 72-byte input truncation, since the HMAC output is
 *    a fixed 64 hex characters regardless of how long the password was.
 */
export async function pepperPassword(keys: KeyService, password: string): Promise<string> {
  const key = await keys.pepperKey();
  return createHmac('sha256', key).update(password, 'utf8').digest('hex');
}

export type BlindIndexNormalization = 'exact' | 'ci';

/**
 * Deterministic index for a value that must stay uniquely constrained or
 * exactly searchable while its plaintext never touches the database.
 *
 * Accepted and deliberate leak: equal plaintexts produce equal indexes, so an
 * observer with database access learns that two rows share a value — but not
 * what it is. That is the price of keeping `UNIQUE(email)` and login lookup
 * working. Do NOT use this for low-entropy values where the set of possible
 * plaintexts is small enough to enumerate offline given the key.
 *
 * `ci` lowercases and trims — correct for emails and names. `exact` preserves
 * case, which matters for Stellar addresses (`G...`, case-sensitive base32);
 * lowercasing one would make two distinct addresses collide.
 */
export async function blindIndex(
  keys: KeyService,
  value: string,
  normalization: BlindIndexNormalization = 'ci',
): Promise<string> {
  const key = await keys.blindIndexKey();
  const normalized = normalization === 'ci' ? value.trim().toLowerCase() : value.trim();
  return createHmac('sha256', key).update(normalized, 'utf8').digest('hex');
}

/**
 * One-way token digest, for bearer credentials that must never be recoverable
 * from the database — currently the seller invite token, which today is stored
 * in plaintext and lets any database reader claim a pending seller account.
 *
 * Distinct from `blindIndex` only in its derivation label, so a token digest
 * can never collide with an index over the same string.
 */
export async function tokenDigest(keys: KeyService, token: string): Promise<string> {
  const key = await keys.blindIndexKey();
  return createHmac('sha256', key).update(`token:${token}`, 'utf8').digest('hex');
}

/** Constant-time comparison for digests, so lookups cannot be timed. */
export function digestEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
