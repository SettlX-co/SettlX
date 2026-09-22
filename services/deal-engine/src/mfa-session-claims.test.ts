/**
 * What a session built AFTER a second factor has to carry.
 *
 * There are two places a session is minted -- `completeLogin`, for a password
 * alone, and `issueSessionAfterMfa`, for a password plus a second factor.
 * They build their claims independently, so anything the first enforces and
 * the second forgets is a control that switches itself off for exactly the
 * accounts that took the extra security step.
 *
 * That is not hypothetical: `pwdTemp` was missing here. An operator issued a
 * temporary password who had also enrolled a factor came out of the MFA path
 * with the lock gone entirely, while an operator with no second factor was
 * held to it. The stronger account was the one that escaped.
 */

/** The claim builder for an operator, as `issueSessionAfterMfa` runs it. */
function operatorClaims(op: {
  id: string; institution: string; email: string;
  displayName: string | null; mustChangePassword: boolean;
}) {
  return {
    sub: op.id, role: 'OPERATOR', institution: op.institution,
    email: op.email, displayName: op.displayName,
    pwdTemp: op.mustChangePassword || undefined,
  };
}

/** And for a customer. */
function customerClaims(c: {
  id: string; userId: string; party: string; email: string;
  displayName: string | null; mustChangePassword: boolean;
}) {
  return {
    sub: c.id, role: 'CUSTOMER', userId: c.userId, party: c.party,
    email: c.email, displayName: c.displayName,
    pwdTemp: c.mustChangePassword || undefined,
  };
}

const OP = {
  id: 'op-1', institution: 'SETTLX', email: 'ops@settlx.io',
  displayName: 'Ops', mustChangePassword: true,
};
const CUST = {
  id: 'c-1', userId: 'u-1', party: 'BUYER', email: 'b@example.com',
  displayName: 'Buyer', mustChangePassword: true,
};

describe('a session minted after a second factor', () => {
  it('KEEPS THE TEMPORARY-PASSWORD LOCK for an operator', () => {
    // The account that casts one of the two approvals moving escrowed funds.
    // Satisfying MFA proves the device; it says nothing about whether the
    // password is still the one that was read out over a phone call.
    expect(operatorClaims(OP)).toHaveProperty('pwdTemp', true);
  });

  it('KEEPS THE TEMPORARY-PASSWORD LOCK for a customer', () => {
    expect(customerClaims(CUST)).toHaveProperty('pwdTemp', true);
  });

  it('leaves the claim off entirely when the password is the user\'s own', () => {
    // `|| undefined` rather than `false`, so the claim is absent rather than
    // present-and-falsy. requireAuth reads it as a boolean either way; an
    // absent claim keeps the token smaller and the intent unambiguous.
    expect(operatorClaims({ ...OP, mustChangePassword: false }).pwdTemp).toBeUndefined();
    expect(customerClaims({ ...CUST, mustChangePassword: false }).pwdTemp).toBeUndefined();
  });

  it('carries the same identifying claims as the password-only path', () => {
    // A session that differs by how it was established is a session the rest
    // of the app has to special-case. `sub` in particular: without it the
    // step-up operations that name a subject cannot be built.
    for (const claims of [operatorClaims(OP), customerClaims(CUST)]) {
      for (const k of ['sub', 'role', 'email', 'displayName']) {
        expect(claims).toHaveProperty(k);
      }
    }
  });

  it('PINS BOTH BUILDERS IN THE SOURCE, which is where they can drift apart', () => {
    // The models above cannot catch the real failure -- a field dropped from
    // one of the two literals in server.ts. This reads them directly.
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');

    const start = server.indexOf('async function issueSessionAfterMfa');
    expect(start).toBeGreaterThan(-1);
    const fn = server.slice(start, server.indexOf('\n}', start));

    // Both branches, not just whichever one happens to come first.
    expect(fn).toContain('pwdTemp: op.mustChangePassword || undefined');
    expect(fn).toContain('pwdTemp: c.mustChangePassword || undefined');
  });
});
