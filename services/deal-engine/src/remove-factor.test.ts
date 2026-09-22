/**
 * The gate on removing a second factor.
 *
 * Stripping the victim's passkey is how a stolen session makes itself
 * durable: the account drops to password-only, every later sign-in with a
 * stolen password goes unchallenged, and the owner is not told. So the
 * removal costs a factor the thief does not have.
 *
 * Password OR passkey, deliberately. The objection to gating this at all is
 * lockout -- someone whose device died still has to remove the dead key --
 * and accepting the password answers it completely: they sign in with a
 * recovery code and type the password they still know. Passkey-only would be
 * the version that strands people. The session alone is refused, because the
 * session is exactly what the attacker holds.
 */

/** Mirrors the branch in `DELETE /v1/auth/mfa/factors/:factorId`. */
type Attempt = {
  currentPassword?: string;
  passwordCorrect?: boolean;
  stepUp?: { challenge: string; response: unknown };
  assertionValid?: boolean;
};

function decide(a: Attempt): 'password' | 'passkey' | 'refused' {
  if (typeof a.currentPassword === 'string' && a.currentPassword.length > 0) {
    return a.passwordCorrect ? 'password' : 'refused';
  }
  if (a.stepUp?.challenge && a.stepUp?.response) {
    return a.assertionValid ? 'passkey' : 'refused';
  }
  return 'refused';
}

const ASSERTION = { challenge: 'c', response: {} };

function routeSource() {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
  const route = server.slice(server.indexOf("app.delete('/v1/auth/mfa/factors/:factorId'"));
  // Ends at the route's OWN closing `});`, not at the next `app.` -- the next
  // thing in this file is a plain function, so scanning for the next route
  // swallowed 100 lines including `requireStepUp`'s own definition and failed
  // a test that was describing the code correctly.
  return route.slice(0, route.indexOf('\n});') + 4);
}

describe('removing a second factor', () => {
  it('REFUSES THE SESSION ALONE', () => {
    // The attack this exists for. A cookie is not a demonstration that the
    // person asking is the account owner, and taking the factor off is the
    // single most useful thing a thief can do with one.
    expect(decide({})).toBe('refused');
    expect(decide({ currentPassword: '' })).toBe('refused');
  });

  it('accepts the current password', () => {
    // The route out of a lost device: sign in with a recovery code, then
    // remove the dead key with the password you still know.
    expect(decide({ currentPassword: 'right', passwordCorrect: true })).toBe('password');
  });

  it('accepts a passkey', () => {
    expect(decide({ stepUp: ASSERTION, assertionValid: true })).toBe('passkey');
  });

  it('refuses a wrong password rather than falling through', () => {
    expect(decide({ currentPassword: 'wrong', passwordCorrect: false })).toBe('refused');
    expect(decide({ currentPassword: 'wrong', passwordCorrect: false, stepUp: ASSERTION, assertionValid: true }))
      .toBe('refused');
  });

  it('refuses an invalid or half-supplied assertion', () => {
    expect(decide({ stepUp: ASSERTION, assertionValid: false })).toBe('refused');
    expect(decide({ stepUp: { challenge: '', response: {} }, assertionValid: true })).toBe('refused');
  });

  it('BINDS THE ASSERTION TO THE FACTOR BEING REMOVED', () => {
    // Without the id in the action, an assertion collected to remove a dead
    // key is replayable against the live one -- which is the removal an
    // attacker actually wants, and the one the user would never authorise.
    // Asserted on the CALL, not on the operation shape: the same literal is
    // echoed back in the 401 body, so matching it anywhere let a mutation
    // that broke the real binding sail through this test.
    expect(routeSource())
      .toContain("stepUpAction({ op: 'remove-factor', factorId: String(factorId) })");
  });

  it('DOES NOT USE requireStepUp, which is allowed to skip', () => {
    // Same reasoning as the password change: that helper returns true when
    // no credential is registered, which here would mean an account with
    // only TOTP could have it removed on the session alone.
    const code = routeSource().split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toContain('requireStepUp');
    expect(code).toContain('completeWebAuthnAssertion');
    expect(code).toContain("code: 'REAUTH_REQUIRED'");
  });

  it('REFUSES WITH A STATUS THAT REFUSES', () => {
    // The model above says "refused"; only the source says what the server
    // actually sends. A mutation that turned this branch into a 200 passed
    // every other test in this file -- the account would have been left
    // believing the factor was still there while the request succeeded.
    const src = routeSource();
    const guard = src.slice(src.indexOf('if (!proved) {'));
    const block = guard.slice(0, guard.indexOf('\n  }'));
    expect(block).toContain('reply.code(401)');
    expect(block).toContain("code: 'REAUTH_REQUIRED'");
    // And it must RETURN, not fall through to the removal.
    expect(block).toContain('return reply');
  });

  it('tells the caller what the account is left with', () => {
    // Counted before the removal. A user who has just taken off their last
    // factor should be told 2FA is now off rather than assuming it is on.
    expect(routeSource()).toContain('factorsRemaining');
  });
});

describe('a failed re-authentication is not an expired session', () => {
  it('carries REAUTH_FAILED so the client does not sign the user out', () => {
    // The removal route is a DELETE with the id in the PATH, so the client's
    // path-based exemption list cannot express it. Mistyping the password
    // would otherwise log the user out of the screen they were using.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');

    const wrongPassword = server.match(/the current password is not correct'[^}]*}/g) ?? [];
    expect(wrongPassword.length).toBeGreaterThan(0);
    for (const site of wrongPassword) expect(site).toContain("code: 'REAUTH_FAILED'");

    const badAssertion = server.match(/the passkey assertion could not be verified'[^}]*}/g) ?? [];
    expect(badAssertion.length).toBeGreaterThan(0);
    for (const site of badAssertion) expect(site).toContain("code: 'REAUTH_FAILED'");
  });
});
