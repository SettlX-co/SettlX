import { randomBytes, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { generateSecret, generateURI, verifySync } from 'otplib';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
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
  const trimmed = code.trim();
  const rows = await db.select().from(schema.authenticators)
    .where(and(
      eq(schema.authenticators.subjectId, subject.id),
      eq(schema.authenticators.kind, 'TOTP'),
    ));

  for (const row of rows) {
    // Reject before touching the secret: a code equal to the one this
    // authenticator last accepted is a replay, even though otplib's tolerance
    // window would otherwise still call it valid.
    if (row.lastCode && constantTimeEquals(row.lastCode, trimmed)) continue;
    const secret = await decryptField(
      keys(),
      { scope: { kind: 'user', id: subject.userId }, table: 'authenticators', column: 'secret', rowId: row.id },
      row.secret,
    );
    if (secret && totpMatches(trimmed, secret)) {
      // Conditional on lastCode still matching what was just read, so two
      // requests racing the same valid code cannot both pass: the loser's
      // UPDATE affects zero rows and its login fails.
      const result = await db.update(schema.authenticators)
        .set({ lastUsedAt: new Date(), lastCode: trimmed })
        .where(and(
          eq(schema.authenticators.id, row.id),
          row.lastCode ? eq(schema.authenticators.lastCode, row.lastCode) : isNull(schema.authenticators.lastCode),
        ))
        .returning({ id: schema.authenticators.id });
      if (result.length === 0) return false;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// WebAuthn
// ---------------------------------------------------------------------------

/**
 * The relying party this server speaks for.
 *
 * Deliberately has NO fallback. A credential is bound to the RP ID it was
 * registered against, and the browser refuses to release it to any other — so a
 * default of `localhost` silently produces credentials that are useless the
 * moment the service is reached by its real hostname, and the failure surfaces
 * as an unexplained "no credential available" at login rather than as a
 * configuration error at startup. Better to refuse to run the ceremony.
 *
 * Derived from APP_ORIGIN by default because the two must agree: the RP ID has
 * to be a registrable suffix of the origin the page was served from.
 */
function rpID(): string {
  const explicit = process.env.WEBAUTHN_RP_ID?.trim();
  if (explicit) return explicit;
  const origin = process.env.APP_ORIGIN?.trim();
  if (!origin) {
    throw new Error('WebAuthn is not configured: set WEBAUTHN_RP_ID, or APP_ORIGIN to derive it from');
  }
  return new URL(origin).hostname;
}

/**
 * Origins a ceremony may legitimately have come from. Checked against the
 * signed clientDataJSON, which is what makes an assertion phishing-resistant:
 * a credential presented from an attacker's domain fails here even if the user
 * was fully convinced.
 *
 * Shares ALLOWED_ORIGINS with CORS on purpose — two lists that could disagree
 * about which front-ends are ours would be a way for one to be wrong quietly.
 */
function expectedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS ?? process.env.APP_ORIGIN;
  if (!raw) throw new Error('WebAuthn is not configured: set ALLOWED_ORIGINS or APP_ORIGIN');
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new Error('WebAuthn is not configured: ALLOWED_ORIGINS is empty');
  return list;
}

export function webAuthnConfigured(): boolean {
  try {
    rpID();
    expectedOrigins();
    return true;
  } catch {
    return false;
  }
}

async function credentialsFor(subjectId: string) {
  const rows = await db.select().from(schema.authenticators)
    .where(and(
      eq(schema.authenticators.subjectId, subjectId),
      eq(schema.authenticators.kind, 'WEBAUTHN'),
    ));
  return rows.filter((r) => r.credentialId && r.publicKey);
}

/**
 * The challenge as SimpleWebAuthn needs it: BYTES, never the string.
 *
 * Both option generators accept `challenge` as `string | Uint8Array`, and what
 * they do with a string is the trap. v13 runs it through
 * `isoUint8Array.fromUTF8String` and then base64url-encodes THAT, so a
 * base64url challenge handed over as a string comes back to the browser
 * DOUBLE-ENCODED. The browser faithfully returns what it was given,
 * `consumeChallenge` looks for that value in `auth_challenges`, finds no row,
 * and the ceremony fails with "registration could not be verified" — a message
 * that points at the signature and not at an encoding.
 *
 * It fails the same way for assertions, so passkey login and step-up were
 * broken by this too. Nothing caught it because every test that covered these
 * functions either stubbed the library or asserted on the options object
 * without round-tripping the challenge back through a consume.
 *
 * Decoding first makes the round trip exact: the library base64url-encodes
 * these bytes and lands on the identical string `issueChallenge` stored.
 */
export function challengeBytes(challenge: string): Uint8Array<ArrayBuffer> {
  // Copied into a plain ArrayBuffer rather than returned as the Buffer.
  // `Buffer` is a `Uint8Array<ArrayBufferLike>`, which may be backed by a
  // SharedArrayBuffer and so is not assignable to the `Uint8Array<ArrayBuffer>`
  // the library's signature asks for. The copy is 32 bytes, once per ceremony.
  const decoded = Buffer.from(challenge, 'base64url');
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
  bytes.set(decoded);
  return bytes;
}

/**
 * Step 1 of registration. The challenge comes from `issueChallenge`, not from
 * the library's own generator, so it lands in `auth_challenges` and is subject
 * to the same single-use, short-lived, conditional-consume rules as every other
 * ceremony here. A challenge the server does not remember issuing cannot be
 * checked for reuse.
 */
export async function beginWebAuthnRegistration(subject: Subject, accountName: string) {
  const challenge = await issueChallenge({ subjectId: subject.id, purpose: 'REGISTER' });
  const existing = await credentialsFor(subject.id);

  return generateRegistrationOptions({
    rpName: 'SettlX',
    rpID: rpID(),
    userName: accountName,
    // Stable per subject, so re-registering the same authenticator updates the
    // same user handle instead of creating a second resident credential.
    userID: new TextEncoder().encode(subject.id) as any,
    challenge: challengeBytes(challenge),
    attestationType: 'none',
    // Stops a user registering the same key twice and then believing they have
    // two independent factors.
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId!,
      transports: (c.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      // Required, not preferred: an operator factor that proves only "a key was
      // touched" is a possession check, not authentication. User verification
      // is what makes a stolen key useless.
      userVerification: 'required',
    },
  });
}

/**
 * Step 2 of registration. Returns the stored factor, or null if the ceremony
 * did not verify — callers must not treat a falsy result as an error to log and
 * continue past.
 */
export async function completeWebAuthnRegistration(
  subject: Subject,
  response: RegistrationResponseJSON,
  challenge: string,
  label?: string,
): Promise<{ id: string; credentialId: string } | null> {
  if (!(await consumeChallenge({ challenge, purpose: 'REGISTER', subjectId: subject.id }))) {
    return null;
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: expectedOrigins(),
      expectedRPID: rpID(),
      requireUserVerification: true,
    });
  } catch {
    // A malformed or hostile response must fail closed, not throw a 500 that
    // reads like a server fault.
    return null;
  }
  if (!verification.verified) return null;

  const { credential } = verification.registrationInfo;
  const id = randomUUID();
  await db.insert(schema.authenticators).values({
    id,
    subjectId: subject.id,
    subjectKind: subject.kind,
    kind: 'WEBAUTHN',
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: (credential.transports ?? response.response.transports ?? null) as any,
    label: label ?? 'Security key',
  });
  return { id, credentialId: credential.id };
}

/**
 * Step 1 of an assertion, for either login or step-up.
 *
 * `action` is only meaningful for STEP_UP: it binds the challenge to exactly
 * what the ceremony authorises, so an assertion collected for one payment
 * cannot be presented for another.
 */
export async function beginWebAuthnAssertion(
  subject: Subject,
  purpose: 'LOGIN' | 'STEP_UP',
  action?: string | null,
) {
  const challenge = await issueChallenge({ subjectId: subject.id, purpose, action: action ?? null });
  const creds = await credentialsFor(subject.id);

  return generateAuthenticationOptions({
    rpID: rpID(),
    challenge: challengeBytes(challenge),
    allowCredentials: creds.map((c) => ({
      id: c.credentialId!,
      transports: (c.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
    })),
    userVerification: 'required',
  });
}

/**
 * Step 2 of an assertion. Verifies the signature, the origin, the challenge and
 * the signature counter, then advances the counter.
 */
export async function completeWebAuthnAssertion(
  subject: Subject,
  response: AuthenticationResponseJSON,
  challenge: string,
  purpose: 'LOGIN' | 'STEP_UP',
  action?: string | null,
): Promise<boolean> {
  if (!(await consumeChallenge({ challenge, purpose, subjectId: subject.id, action: action ?? null }))) {
    return false;
  }

  // Scoped to this subject's own credentials: looking the credential up by id
  // alone would let a valid assertion from one account satisfy a login for
  // another.
  const creds = await credentialsFor(subject.id);
  const row = creds.find((c) => c.credentialId === response.id);
  if (!row) return false;

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: expectedOrigins(),
      expectedRPID: rpID(),
      requireUserVerification: true,
      credential: {
        id: row.credentialId!,
        publicKey: new Uint8Array(Buffer.from(row.publicKey!, 'base64url')),
        counter: row.counter,
        transports: (row.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
      },
    });
  } catch {
    // Includes the library's own counter-regression check, which throws rather
    // than returning false. A counter that goes backwards means the credential
    // has been cloned.
    return false;
  }
  if (!verification.verified) return false;

  // Conditional on the counter we verified against. The library's check
  // compares the response against the value we handed it, so two assertions
  // read from the same stored counter would both pass it; this makes the
  // database the arbiter. Zero rows updated means another assertion already
  // advanced past this one.
  const advanced = await db.update(schema.authenticators)
    .set({ counter: verification.authenticationInfo.newCounter, lastUsedAt: new Date() })
    .where(and(
      eq(schema.authenticators.id, row.id),
      eq(schema.authenticators.counter, row.counter),
    ))
    .returning({ id: schema.authenticators.id });

  return advanced.length > 0;
}

/** Removes a factor. Returns false if it did not belong to this subject. */
export async function removeFactor(subjectId: string, factorId: string): Promise<boolean> {
  const removed = await db.delete(schema.authenticators)
    .where(and(
      eq(schema.authenticators.id, factorId),
      eq(schema.authenticators.subjectId, subjectId),
    ))
    .returning({ id: schema.authenticators.id });
  return removed.length > 0;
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
