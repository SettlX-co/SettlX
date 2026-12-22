/**
 * Every route this service demands a passkey for must have a client that can
 * supply one.
 *
 * This coupling has now broken twice, the same way each time: a control was
 * added or switched on server-side, the web app had no code to satisfy it,
 * and nothing failed until a user did the very thing the product had just
 * recommended.
 *
 *   - Passkey enrollment shipped before passkey LOGIN, so an account whose
 *     only factor was a passkey met a screen demanding a six-digit code.
 *   - `requireStepUp` guards seven money-moving routes. Under the default
 *     `grace` enforcement it skips only while no passkey is registered, so
 *     registering one turned every release, refund, finalise, milestone,
 *     withdrawal, destination and bank confirmation into a 401 the app could
 *     not answer.
 *
 * Neither was visible from either side alone. This test reads both.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SERVER = join(__dirname, 'server.ts');
const API_CLIENT = join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'api.ts');

const B2B_ROUTES = join(__dirname, 'b2b', 'routes.ts');
const LOAN_ROUTES = join(__dirname, 'loans', 'routes.ts');

/**
 * Every route whose handler calls `requireStepUp`, read out of the source.
 *
 * Derived rather than listed, so a route added tomorrow is covered by this
 * test the day it is written -- which is the only way a coverage test is
 * worth having.
 */
function stepUpRoutes(): string[] {
  const routes: string[] = [];
  // server.ts declares its routes at the start of a line; the route modules registered from it that take
  // requireStepUp as a dependency (b2b/routes.ts, loans/routes.ts) inside their register function, indented.
  for (const [file, declares] of [
    [SERVER, /^app\.(?:post|put|delete|patch)\('([^']+)'/],
    [B2B_ROUTES, /^\s*app\.(?:post|put|delete|patch)\('([^']+)'/],
    [LOAN_ROUTES, /^\s*app\.(?:post|put|delete|patch)\('([^']+)'/],
  ] as const) {
    let current: string | null = null;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const declared = line.match(declares);
      if (declared) current = declared[1];
      // The helper's own DEFINITION also reads `requireStepUp(req` -- and sits
      // below a route it has nothing to do with, so a naive match hands this
      // test a route that is not guarded and a failure that is not real. It
      // did exactly that on the first run.
      if (/^async function requireStepUp/.test(line)) continue;
      if (/requireStepUp\(req/.test(line) && current) routes.push(current);
    }
  }
  return [...new Set(routes)];
}

/**
 * A route path as the server declares it (`/v1/deals/:id/release/cosign`)
 * turned into something findable in a client that writes template literals
 * (`/v1/deals/${id}/release/cosign`). Compared on the fixed segments, which
 * is what actually has to match.
 */
function segments(route: string): string[] {
  return route.split('/').filter((s) => s && !s.startsWith(':'));
}

describe('step-up routes and the client that has to satisfy them', () => {
  const routes = stepUpRoutes();
  const client = readFileSync(API_CLIENT, 'utf8');

  it('finds the guarded routes at all', () => {
    // If the scrape breaks, every test below passes vacuously -- the failure
    // mode that makes a coverage test worse than no test.
    expect(routes.length).toBeGreaterThanOrEqual(7);
    expect(routes).toContain('/v1/deals/:id/release/cosign');
    expect(routes).toContain('/v1/wallets/:userId/withdraw');
    expect(routes).toContain('/v1/deals/:id/loan/accept');
  });

  it("asks a passkey on every Bitcoin operator action, before it is done", () => {
    const server = readFileSync(SERVER, 'utf8');
    const bitcoin = [...server.matchAll(/^app\.post\('(\/v1\/rails\/bitcoin\/[^']+)'[\s\S]*?\n\}\);/gm)];
    expect(bitcoin.map((m) => m[1])).toHaveLength(3);
    for (const [handler, route] of bitcoin) {
      expect(routes).toContain(route);
      const asked = handler.indexOf('if (!(await requireStepUp(req');
      expect(asked).toBeGreaterThan(-1);
      expect(handler.search(/await abandon\w+AsOperator\(/)).toBeGreaterThan(asked);
    }
  });

  it.each(stepUpRoutes())('the web client calls %s through withStepUp', (route) => {
    const parts = segments(route);
    const line = client
      .split('\n')
      .find((l) => parts.every((p) => l.includes(p)) && /'(POST|PUT|DELETE|PATCH)'/.test(l));

    expect(line).toBeDefined();
    // `req` sends no assertion and cannot retry, so a call site left on it is
    // an action that stops working the moment the user enrolls a passkey.
    expect(line).toContain('withStepUp');
  });

  it('the retry reads the operation from the server rather than building one', () => {
    // The challenge is bound to a canonical action string. A client that
    // composed its own would eventually compose a different one, and the
    // failure -- `consumeChallenge` not matching -- says nothing about why.
    expect(client).toContain('err.body.operation');
    expect(client).toContain("code !== 'STEP_UP_REQUIRED'");
  });

  it('RETRIES ONCE, so a declined prompt cannot loop', () => {
    const fn = client.slice(client.indexOf('async function withStepUp'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    // Two calls to the guarded route: the first attempt and the retry. A
    // third would mean the retry itself is inside the recovery path.
    const attempts = (body.match(/await req<T>\(method, path/g) ?? []).length;
    expect(attempts).toBe(2);
  });

  it('A CHALLENGE 401 DOES NOT CLEAR THE SESSION', () => {
    // The client treats a 401 as a dead session and drops the user at the
    // login screen. A step-up challenge is a 401 on whichever money-moving
    // route was just invoked -- so without this the server asking "prove it
    // is you" SIGNED THE USER OUT, on all seven routes at once. Found by
    // driving the real UI; no unit test on either side would have shown it.
    expect(client).toContain('CHALLENGE_CODES');
    expect(client).toContain("!CHALLENGE_CODES.has(data?.code)");
    for (const code of ['STEP_UP_REQUIRED', 'STEP_UP_INVALID', 'STEP_UP_ENROLLMENT_REQUIRED', 'REAUTH_REQUIRED']) {
      expect(client).toContain(code);
    }
  });

  it('every code the server answers a challenge with is in that set', () => {
    // The set is only as good as its agreement with what the server sends.
    const server = readFileSync(SERVER, 'utf8');
    const sent = new Set(
      [...server.matchAll(/code: '(STEP_UP_[A-Z_]+|REAUTH_REQUIRED)'/g)].map((m) => m[1]),
    );
    expect(sent.size).toBeGreaterThan(0);
    for (const code of sent) expect(client).toContain(`'${code}'`);
  });

  it('the error the server sends carries what the client needs to recover', () => {
    const server = readFileSync(SERVER, 'utf8');
    const fn = server.slice(server.indexOf('async function requireStepUp'));
    const body = fn.slice(0, fn.indexOf('\n}'));

    expect(body).toContain("code: 'STEP_UP_REQUIRED'");
    // Without the operation echoed back there is nothing to begin a
    // ceremony against, and the 401 becomes a dead end.
    expect(body).toContain('operation,');
  });
});
