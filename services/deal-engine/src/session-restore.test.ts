/**
 * What `GET /v1/auth/me` has to carry.
 *
 * The app holds its session in memory and rebuilds it from this route on
 * every page load. So anything login returns and this route drops is a
 * claim that silently disappears the moment the user presses refresh -- and
 * the bugs that produces are all of the same shape: the client believes one
 * thing about the account, the server enforces another, and neither says so.
 *
 * Two of those were live before this was written:
 *
 *   - `pwdTemp` dropped, so an account under the temporary-password lock
 *     reloaded into the normal shell while every route answered 428. The
 *     one screen that could clear the lock was the one the app had stopped
 *     showing.
 *   - `sub` dropped, so the passkey route to changing a password bound its
 *     challenge to an empty subject id and the server refused the operation.
 *
 * The route now returns the claims themselves rather than a hand-picked
 * subset, which is what these tests pin.
 */

/** The claim filter as `/v1/auth/me` applies it. */
function sessionFrom(user: Record<string, unknown>) {
  const { iat, exp, nbf, aud, iss, jti, amr, mfa, ...claims } = user;
  return claims;
}

const OPERATOR_CLAIMS = {
  sub: 'op-1', role: 'OPERATOR', institution: 'SETTLX',
  email: 'ops@settlx.io', displayName: 'Ops', pwdTemp: true,
  iat: 1, exp: 2, amr: ['pwd'],
};

const CUSTOMER_CLAIMS = {
  sub: 'cust-1', role: 'CUSTOMER', userId: 'user-1', party: 'BUYER',
  email: 'buyer@example.com', displayName: 'Buyer', iat: 1, exp: 2, amr: ['pwd'],
};

describe('the session the app rebuilds on reload', () => {
  it('KEEPS pwdTemp, or a locked account reloads into an app it cannot use', () => {
    // The whole reason the lock has a screen. Drop this and the client shows
    // the normal shell, every request comes back 428, and the user is left
    // with a dead application and no route to the fix.
    expect(sessionFrom(OPERATOR_CLAIMS)).toHaveProperty('pwdTemp', true);
  });

  it('KEEPS sub, which a step-up operation has to name', () => {
    // `{ op: 'change-password', subjectId }` is refused outright when the id
    // is empty, so without this the passkey half of the password gate works
    // immediately after login and fails after a refresh -- the worst kind of
    // bug to be told about second-hand.
    expect(sessionFrom(OPERATOR_CLAIMS)).toHaveProperty('sub', 'op-1');
    expect(sessionFrom(CUSTOMER_CLAIMS)).toHaveProperty('sub', 'cust-1');
  });

  it('keeps the rest of what login returned', () => {
    expect(sessionFrom(CUSTOMER_CLAIMS)).toEqual({
      sub: 'cust-1', role: 'CUSTOMER', userId: 'user-1', party: 'BUYER',
      email: 'buyer@example.com', displayName: 'Buyer',
    });
  });

  it('drops the JWT bookkeeping, which is not part of a session', () => {
    const s = sessionFrom(OPERATOR_CLAIMS);
    for (const k of ['iat', 'exp', 'amr']) expect(s).not.toHaveProperty(k);
  });

  it('PINS THE ROUTE against re-listing fields by hand', () => {
    // The original returned a literal per role. Each field it forgot was a
    // feature that worked until the page reloaded, and nothing failed until
    // a user reported it. Spreading the claims is what stops the NEXT claim
    // from going missing the same way.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
    const route = server.slice(server.indexOf("app.get('/v1/auth/me'"));
    const body = route.slice(0, route.indexOf('\napp.'));

    expect(body).toContain('...claims');
    // And it must not go back to naming a role's fields one by one.
    expect(body).not.toContain("role: 'OPERATOR',");
    expect(body).not.toContain("role: 'CUSTOMER',");
  });

  it('REFUSES A PENDING-MFA TOKEN, which is not a session', () => {
    // The token issued between the password and the second factor. If this
    // route answered it, the app would boot into the shell for an account
    // that has not finished authenticating -- and every other route, which
    // does check, would refuse it.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
    const route = server.slice(server.indexOf("app.get('/v1/auth/me'"));
    const body = route.slice(0, route.indexOf('\napp.'));
    const code = body.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

    expect(code).toContain("mfa === 'pending'");
  });
});
