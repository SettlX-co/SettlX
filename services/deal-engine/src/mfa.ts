import { randomBytes, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { generateSecret, generateURI, verifySync } from 'otplib';
import { eq, and, isNull, sql } from 'drizzle-orm';
import { db, schema } from './db/client';
import { keys, encryptField, decryptField } from './crypto';

/**
 * Multi-factor authentication. See docs/Authentication-Spec.md.
 *
 * Factor strength is not uniform and the difference is enforced, not advisory:
 *
 *   WebAuthn  — resists phishing, SIM swap and AiTM proxying. Required for
 *               operators, who are the two institutions of the release quorum.
 *   TOTP      — resists SIM swap, but is phishable: a convincing login page
 *               harvests password and code together and replays both inside
 *               the 30-second window. Acceptable as a customer baseline and as
 *               an operator BACKUP, never as an operator's only factor.
 *   SMS       — deliberately not implemented. SIM-swap against named
 *               individuals at financial institutions is routine, and your
 *               operators are named in the product. Offering it to an account
 *               that can release escrow adds a control defeated by a phone-shop
 *               social engineering call.
 */

/**
 * Tolerance for clock skew between the server and the authenticator app, in
 * seconds. One 30-second step either side of now.
 *
 * Deliberately not wider: every extra step of tolerance is another code that is
 * simultaneously valid, which both enlarges the guessing surface and lengthens
 * the window in which a phished code can be replayed.
 */
const TOTP_TOLERANCE_SECONDS = 30;

export type SubjectKind = 'OPERATOR' | 'CUSTOMER';
export type FactorKind = 'WEBAUTHN' | 'TOTP';

export interface Subject {
  id: string;
  kind: SubjectKind;
  /** Scope for encrypting the TOTP secret at rest. */
  userId: string;
}

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const RECOVERY_CODE_COUNT = 10;

// ---------------------------------------------------------------------------
// enrollment state
// ---------------------------------------------------------------------------

export async function listFactors(subjectId: string) {
  return db.select({
    id: schema.authenticators.id,
    kind: schema.authenticators.kind,
    label: schema.authenticators.label,
    createdAt: schema.authenticators.createdAt,
    lastUsedAt: schema.authenticators.lastUsedAt,
  }).from(schema.authenticators)
    .where(eq(schema.authenticators.subjectId, subjectId));
}

export async function hasFactor(subjectId: string, kind?: FactorKind): Promise<boolean> {
  const rows = await db.select({ n: sql<number>`count(*)::int` })
    .from(schema.authenticators)
    .where(kind
      ? and(eq(schema.authenticators.subjectId, subjectId), eq(schema.authenticators.kind, kind))
      : eq(schema.authenticators.subjectId, subjectId));
  return (rows[0]?.n ?? 0) > 0;
}

/**
 * Operators must hold a WebAuthn credential specifically — a TOTP-only operator
 * is phishable, and an operator is half of the release quorum. Customers may
 * satisfy the requirement with any registered factor.
 */
export async function meetsPolicy(subject: Subject): Promise<boolean> {
  return subject.kind === 'OPERATOR'
    ? hasFactor(subject.id, 'WEBAUTHN')
    : hasFactor(subject.id);
}

// ---------------------------------------------------------------------------
// TOTP
// ---------------------------------------------------------------------------

/** Generates a secret and returns the otpauth:// URI for a QR code. */
export function beginTotpEnrollment(accountName: string, issuer = 'SettlX') {
  const secret = generateSecret();
  return { secret, otpauthUrl: generateURI({ issuer, label: accountName, secret }) };
}

function totpMatches(code: string, secret: string): boolean {
  // A malformed code must not reach the verifier as an exception.
  if (!/^\d{6}$/.test(code.trim())) return false;
  try {
    return verifySync({ token: code.trim(), secret, epochTolerance: TOTP_TOLERANCE_SECONDS }).valid === true;
  } catch {
    return false;
  }
}

/**
 * Confirms the user can actually produce a code before the factor is stored —
 * otherwise a mistyped secret becomes a lockout discovered at next login.
 * The secret is encrypted under the subject's own key, so a database dump does
 * not yield a working second factor.
 */
export async function completeTotpEnrollment(
  subject: Subject,
  secret: string,
  code: string,
  label?: string,
): Promise<boolean> {
  if (!totpMatches(code, secret)) return false;

  const id = randomUUID();
  const encrypted = await encryptField(
    keys(),
    { scope: { kind: 'user', id: subject.userId }, table: 'authenticators', column: 'secret', rowId: id },
    secret,
  );
  await db.insert(schema.authenticators).values({
    id, subjectId: subject.id, subjectKind: subject.kind,
    kind: 'TOTP', secret: encrypted, label: label ?? 'Authenticator app',
  });
  return true;
}

export async function verifyTotp(subject: Subject, code: string): Promise<boolean> {
  const rows = await db.select().from(schema.authenticators)
    .where(and(
      eq(schema.authenticators.subjectId, subject.id),
      eq(schema.authenticators.kind, 'TOTP'),
    ));

  for (const row of rows) {
    const secret = await decryptField(
      keys(),
      { scope: { kind: 'user', id: subject.userId }, table: 'authenticators', column: 'secret', rowId: row.id },
      row.secret,
    );
    if (secret && totpMatches(code, secret)) {
      await db.update(schema.authenticators)
        .set({ lastUsedAt: new Date() })
        .where(eq(schema.authenticators.id, row.id));
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// recovery codes
// ---------------------------------------------------------------------------

async function hashCode(code: string): Promise<string> {
  // Keyed with the pepper key rather than plain-hashed: a stolen
  // recovery_codes table is then useless without the key service, exactly as
  // for passwords.
  const key = await keys().pepperKey();
  return createHmac('sha256', key).update(code.replace(/-/g, '').toLowerCase()).digest('hex');
}

/**
 * Replaces any existing codes. Returned in plaintext exactly once — they are
 * stored only as keyed hashes and cannot be shown again.
 */
export async function issueRecoveryCodes(subjectId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = randomBytes(5).toString('hex'); // 40 bits
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  await db.transaction(async (tx) => {
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.subjectId, subjectId));
    for (const c of codes) {
      await tx.insert(schema.recoveryCodes).values({ subjectId, codeHash: await hashCode(c) });
    }
  });
  return codes;
}

/** Single-use: consumed atomically so a code cannot be spent twice in a race. */
export async function consumeRecoveryCode(subjectId: string, code: string): Promise<boolean> {
  const hash = await hashCode(code);
  const updated = await db.update(schema.recoveryCodes)
    .set({ usedAt: new Date() })
    .where(and(
      eq(schema.recoveryCodes.subjectId, subjectId),
      eq(schema.recoveryCodes.codeHash, hash),
      isNull(schema.recoveryCodes.usedAt),
    ))
    .returning({ id: schema.recoveryCodes.id });
  return updated.length > 0;
}

export async function remainingRecoveryCodes(subjectId: string): Promise<number> {
  const rows = await db.select({ n: sql<number>`count(*)::int` })
    .from(schema.recoveryCodes)
    .where(and(eq(schema.recoveryCodes.subjectId, subjectId), isNull(schema.recoveryCodes.usedAt)));
  return rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// challenges
// ---------------------------------------------------------------------------

/**
 * `action` is the canonical description of what a step-up ceremony authorises
 * — e.g. `release:<dealId>:<amount>:<payee>`. Binding it to the challenge is
 * what makes the ceremony mean "this specific action" rather than merely
 * "someone was present".
 */
export async function issueChallenge(input: {
  subjectId?: string | null;
  purpose: 'REGISTER' | 'LOGIN' | 'STEP_UP';
  action?: string | null;
}): Promise<string> {
  const challenge = randomBytes(32).toString('base64url');
  await db.insert(schema.authChallenges).values({
    subjectId: input.subjectId ?? null,
    challenge,
    purpose: input.purpose,
    action: input.action ?? null,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });
  return challenge;
}

/**
 * Consumes a challenge, returning it only if it was unused, unexpired, and —
 * for step-up — bound to exactly this action.
 *
 * The consume is a conditional UPDATE rather than a read-then-write: two
 * concurrent submissions of the same challenge must not both succeed.
 */
export async function consumeChallenge(input: {
  challenge: string;
  purpose: 'REGISTER' | 'LOGIN' | 'STEP_UP';
  subjectId?: string | null;
  action?: string | null;
}): Promise<boolean> {
  const rows = await db.update(schema.authChallenges)
    .set({ consumedAt: new Date() })
    .where(and(
      eq(schema.authChallenges.challenge, input.challenge),
      eq(schema.authChallenges.purpose, input.purpose),
      isNull(schema.authChallenges.consumedAt),
      sql`${schema.authChallenges.expiresAt} > now()`,
    ))
    .returning({
      subjectId: schema.authChallenges.subjectId,
      action: schema.authChallenges.action,
    });

  const row = rows[0];
  if (!row) return false;
  if (input.subjectId && row.subjectId && row.subjectId !== input.subjectId) return false;
  // A step-up challenge is only valid for the action it was issued against.
  if (input.purpose === 'STEP_UP' && (row.action ?? null) !== (input.action ?? null)) return false;
  return true;
}

/** Canonical form of a money-moving action, used as the step-up binding. */
export function actionId(parts: Record<string, string | number | null | undefined>): string {
  return Object.keys(parts).sort()
    .map((k) => `${k}=${parts[k] ?? ''}`)
    .join('|');
}

export function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
