import { permittedApprover, usedWebAuthn } from './approvers';

const DEAL = { buyerId: 'buyer-1' };
const RELEASE = ['SETTLX', 'BUYER'] as const;
const REFUND = ['SETTLX', 'DELUBAC'] as const;
const noWebAuthn = { requireWebAuthnForOperators: false };

const settlx = { role: 'OPERATOR', institution: 'SETTLX' };
const delubac = { role: 'OPERATOR', institution: 'DELUBAC' };
const buyer = { role: 'CUSTOMER', userId: 'buyer-1' };
const seller = { role: 'CUSTOMER', userId: 'seller-1' };

describe('Delubac no longer validates', () => {
  it('refuses Delubac on a release, and says why', () => {
    const v = permittedApprover(delubac, DEAL, RELEASE, noWebAuthn);
    expect(v.ok).toBe(false);
    expect(v).toMatchObject({ status: 403, code: 'APPROVER_NOT_PERMITTED' });
    expect((v as any).error).toMatch(/fiat custodian/i);
  });

  // The one decision Delubac still counts on. A refund returns escrowed funds
  // to the buyer, so buyer + platform would be able to claw money back from a
  // seller who delivered and is waiting on release — with the seller holding no
  // vote. Removing Delubac here needs an independent arbiter first.
  it('still accepts Delubac on a refund', () => {
    expect(permittedApprover(delubac, DEAL, REFUND, noWebAuthn)).toEqual({ ok: true, approver: 'DELUBAC' });
  });

  it('refuses the buyer on a refund', () => {
    const v = permittedApprover(buyer, DEAL, REFUND, noWebAuthn);
    expect(v.ok).toBe(false);
  });
});

describe('the buyer takes the second seat on a release', () => {
  it('accepts the deal\'s own buyer', () => {
    expect(permittedApprover(buyer, DEAL, RELEASE, noWebAuthn)).toEqual({ ok: true, approver: 'BUYER' });
  });

  it('refuses the seller', () => {
    expect(permittedApprover(seller, DEAL, RELEASE, noWebAuthn).ok).toBe(false);
  });

  // Identity is by userId. Matching on email or display name would compare
  // ciphertext on any path that skipped the decrypt, which fails open or closed
  // depending on the path — neither acceptable for an approval.
  it('refuses a customer who is the buyer of some OTHER deal', () => {
    expect(permittedApprover(buyer, { buyerId: 'someone-else' }, RELEASE, noWebAuthn).ok).toBe(false);
  });

  it('refuses when the deal could not be loaded', () => {
    expect(permittedApprover(buyer, null, RELEASE, noWebAuthn).ok).toBe(false);
    expect(permittedApprover(buyer, { buyerId: null }, RELEASE, noWebAuthn).ok).toBe(false);
  });

  it('accepts SettlX, so the two seats can actually be filled', () => {
    expect(permittedApprover(settlx, DEAL, RELEASE, noWebAuthn)).toEqual({ ok: true, approver: 'SETTLX' });
  });
});

describe('operator WebAuthn is not lost by widening the route', () => {
  // These routes moved from requireOperator to requireAuth so a buyer could
  // reach them. Without re-checking here, that swap would silently drop the
  // security-key requirement for operators on the endpoints that move money.
  const enforced = { requireWebAuthnForOperators: true };

  it('refuses an operator whose session used only a password', () => {
    const v = permittedApprover({ ...settlx, amr: ['pwd'] }, DEAL, RELEASE, enforced);
    expect(v).toMatchObject({ ok: false, code: 'WEBAUTHN_REQUIRED' });
  });

  it('accepts an operator who used a security key', () => {
    expect(permittedApprover({ ...settlx, amr: ['pwd', 'webauthn'] }, DEAL, RELEASE, enforced))
      .toEqual({ ok: true, approver: 'SETTLX' });
  });

  it('does not impose it on the buyer, who is not an operator', () => {
    expect(permittedApprover(buyer, DEAL, RELEASE, enforced)).toEqual({ ok: true, approver: 'BUYER' });
  });

  it('reads amr defensively', () => {
    expect(usedWebAuthn({ amr: undefined })).toBe(false);
    expect(usedWebAuthn({ amr: 'webauthn' as any })).toBe(false);
    expect(usedWebAuthn({ amr: ['recovery'] })).toBe(false);
  });
});
