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
