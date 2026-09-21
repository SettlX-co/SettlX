/**
 * The temporary-password lock.
 *
 * An account issued a credential somebody else chose is an account whose
 * password has been typed into a terminal, read off a screen, and quite
 * possibly pasted into a chat. Until it is replaced, that account can reach
 * exactly one route.
 *
 * These test the two pieces that decide it -- which route is exempt, and
 * whether the claim is even present -- because both are small enough to look
 * obviously right and both fail open if they are wrong.
 */

/**
 * Mirrors `isPasswordChangeRoute` in server.ts.
 *
 * Duplicated deliberately rather than exported: the function is three lines
 * of routing predicate, and exporting it from a 3,000-line server module to
 * test it would couple the test to that module's import graph -- which pulls
 * a database client, a JWT plugin and a chain adapter into a test about
 * string comparison. The RISK of the copy drifting is covered by the last
 * test in this file, which asserts the exact strings the server uses.
 */
function isPasswordChangeRoute(req: { method: string; routeOptions?: { url?: string } }): boolean {
  return req.method === 'POST' && req.routeOptions?.url === '/v1/auth/password';
}

/** The gate, as `requireAuth` applies it. */
function isLockedOut(user: { pwdTemp?: boolean }, req: { method: string; routeOptions?: { url?: string } }) {
  return Boolean(user?.pwdTemp) && !isPasswordChangeRoute(req);
}

const CHANGE = { method: 'POST', routeOptions: { url: '/v1/auth/password' } };

describe('the temporary-password lock', () => {
  it('lets a temporary session reach the password change', () => {
    expect(isLockedOut({ pwdTemp: true }, CHANGE)).toBe(false);
  });

  it('refuses a temporary session everywhere else', () => {
    // Including the routes that matter most: an operator with a handed-over
    // password must not be able to co-sign a release before replacing it.
    for (const url of [
      '/v1/deals', '/v1/deals/:id', '/v1/securex/deals', '/v1/securex/deals/:dealId/release',
      '/v1/vault', '/v1/signing-keys', '/v1/contacts', '/v1/admin/people',
    ]) {
      expect(isLockedOut({ pwdTemp: true }, { method: 'POST', routeOptions: { url } }))
        .toBe(true);
    }
  });

  it('refuses a GET on the change route itself', () => {
    // The exemption is method AND path. Path alone is harmless today,
    // because no GET handler exists there -- and stops being harmless the
    // day somebody adds one.
    expect(isLockedOut({ pwdTemp: true }, { method: 'GET', routeOptions: { url: '/v1/auth/password' } }))
      .toBe(true);
  });

  it('does not lock a session without the flag', () => {
    expect(isLockedOut({}, { method: 'POST', routeOptions: { url: '/v1/deals' } })).toBe(false);
    expect(isLockedOut({ pwdTemp: false }, { method: 'POST', routeOptions: { url: '/v1/deals' } })).toBe(false);
  });

  it('treats a missing route url as locked, not as exempt', () => {
    // Fail closed. A request whose route cannot be identified is not a
    // request that has proven it is the password change.
    expect(isLockedOut({ pwdTemp: true }, { method: 'POST' })).toBe(true);
    expect(isLockedOut({ pwdTemp: true }, { method: 'POST', routeOptions: {} })).toBe(true);
  });

  it('PINS THE EXACT ROUTE the server exempts, so this copy cannot drift', () => {
    // The one test that makes duplicating the predicate safe. If the server
    // renames the route or changes the method, the strings below stop
    // matching the source and this fails -- rather than the copy quietly
    // exempting a path that no longer exists while the real gate exempts
    // nothing and locks every account out of its own recovery.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');

    expect(server).toContain("req.routeOptions?.url === '/v1/auth/password'");
    expect(server).toContain("req.method === 'POST'");
    expect(server).toContain("app.post('/v1/auth/password'");
  });
});

/**
 * The re-authentication gate on changing a password.
 *
 * Modelled rather than mocked end-to-end, because the property worth pinning
 * is the DECISION -- which combinations of inputs are allowed to proceed --
 * and that is a handful of branches that a server integration test would
 * bury under HTTP and WebAuthn setup.
 */
type ChangeInput = {
  currentPassword?: string;
  passwordCorrect?: boolean;
  stepUp?: { challenge: string; response: unknown };
  assertionValid?: boolean;
};

/** Mirrors the branch in `POST /v1/auth/password`. */
function decide(i: ChangeInput): 'password' | 'passkey' | 'refused' {
  if (typeof i.currentPassword === 'string' && i.currentPassword.length > 0) {
    return i.passwordCorrect ? 'password' : 'refused';
  }
  if (i.stepUp?.challenge && i.stepUp?.response) {
    return i.assertionValid ? 'passkey' : 'refused';
  }
  return 'refused';
}

const ASSERTION = { challenge: 'c', response: {} };

describe('re-authenticating to change a password', () => {
  it('accepts the current password', () => {
    expect(decide({ currentPassword: 'right', passwordCorrect: true })).toBe('password');
  });

  it('accepts a passkey instead', () => {
    expect(decide({ stepUp: ASSERTION, assertionValid: true })).toBe('passkey');
  });

  it('REFUSES WITH NEITHER -- the session alone is never enough', () => {
    // The whole point. A session token can be stolen, and taking over the
    // password is how a stolen session becomes permanent: it locks the real
    // owner out of even reporting it. So the change must cost a factor the
    // thief does not have.
    expect(decide({})).toBe('refused');
    expect(decide({ currentPassword: '' })).toBe('refused');
    expect(decide({ stepUp: undefined })).toBe('refused');
  });

  it('refuses a wrong password rather than falling through to the passkey branch', () => {
    // If a wrong password fell through, an attacker could send a junk
    // password with no assertion and reach the "neither" branch -- or worse,
    // on a future edit, a branch that defaults to allowing.
    expect(decide({ currentPassword: 'wrong', passwordCorrect: false })).toBe('refused');
    expect(decide({ currentPassword: 'wrong', passwordCorrect: false, stepUp: ASSERTION, assertionValid: true }))
      .toBe('refused');
  });

  it('refuses an invalid assertion', () => {
    expect(decide({ stepUp: ASSERTION, assertionValid: false })).toBe('refused');
  });

  it('refuses a half-supplied assertion', () => {
    expect(decide({ stepUp: { challenge: 'c', response: undefined } as any, assertionValid: true })).toBe('refused');
    expect(decide({ stepUp: { challenge: '', response: {} }, assertionValid: true })).toBe('refused');
  });

  it('DOES NOT USE requireStepUp, which is allowed to skip', () => {
    // requireStepUp returns true when no credential is registered, under
    // `grace` enforcement -- correct for a money movement being phased in,
    // catastrophic here, because it would let an account with no passkey
    // have its password changed on the session alone.
    //
    // Pinned against the source, because the mistake this guards is somebody
    // later "simplifying" the branch by reusing the helper.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
    const route = server.slice(server.indexOf("app.post('/v1/auth/password'"));
    const whole = route.slice(0, route.indexOf('\napp.'));

    // CODE lines only. The route's own comment explains why it does NOT
    // use the helper, so a plain search finds the name in that
    // explanation and fails -- which is exactly how the first version of
    // this assertion behaved.
    const code = whole
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');

    expect(code).not.toContain('requireStepUp');
    expect(code).toContain('completeWebAuthnAssertion');
    expect(code).toContain("code: 'REAUTH_REQUIRED'");
  });
});
