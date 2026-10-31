import { permittedApprover, usedWebAuthn, custodianMayPerform } from './approvers';

const DEAL = { buyerId: 'buyer-1', sellerId: 'seller-1' };
const RELEASE = ['SETTLX', 'BUYER', 'SELLER'] as const;
const REFUND = ['SETTLX', 'BUYER', 'SELLER'] as const;
const FINALISE = ['SETTLX', 'BUYER'] as const;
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

  // Delubac approves NOTHING. Keeping it in the refund seat left this policy
  // saying it could while the read-only guard said it could not — and the guard
  // won, which made refunds unapprovable by anyone at all.
  it('refuses Delubac on a refund too', () => {
    expect(permittedApprover(delubac, DEAL, REFUND, noWebAuthn).ok).toBe(false);
  });

  it('accepts the buyer on a refund, so refunds remain approvable', () => {
    expect(permittedApprover(buyer, DEAL, REFUND, noWebAuthn)).toEqual({ ok: true, approver: 'BUYER' });
  });
});

describe('the escrow is 2-of-3 between buyer, seller and SettlX', () => {
  // Any two of the three move funds. Buyer and seller settling between
  // themselves is the case that makes this an escrow rather than a platform
  // wallet — it must not require SettlX at all.
  it('accepts the seller, so buyer and seller can settle without SettlX', () => {
    expect(permittedApprover(seller, DEAL, RELEASE, noWebAuthn)).toEqual({ ok: true, approver: 'SELLER' });
  });

  it('accepts all three on a refund', () => {
    for (const [who, id] of [[settlx, 'SETTLX'], [buyer, 'BUYER'], [seller, 'SELLER']] as const) {
      expect(permittedApprover(who, DEAL, REFUND, noWebAuthn)).toEqual({ ok: true, approver: id });
    }
  });

  // FINALISE commits the BUYER's money — it deploys the contract and mints the
  // invoice and buffer into it. Seller plus SettlX must not be able to put up
  // funds the buyer has not agreed to.
  it('refuses the seller on finalise, which commits buyer funds', () => {
    expect(permittedApprover(seller, DEAL, FINALISE, noWebAuthn).ok).toBe(false);
    expect(permittedApprover(buyer, DEAL, FINALISE, noWebAuthn)).toEqual({ ok: true, approver: 'BUYER' });
  });
});

describe('party identity is matched per deal', () => {
  it('accepts the deal\'s own buyer', () => {
    expect(permittedApprover(buyer, DEAL, RELEASE, noWebAuthn)).toEqual({ ok: true, approver: 'BUYER' });
  });

  // Identity is by userId. Matching on email or display name would compare
  // ciphertext on any path that skipped the decrypt, which fails open or closed
  // depending on the path — neither acceptable for an approval.
  it('refuses a customer who is a party to some OTHER deal', () => {
    expect(permittedApprover(buyer, { buyerId: 'someone-else' }, RELEASE, noWebAuthn).ok).toBe(false);
    expect(permittedApprover(seller, { sellerId: 'someone-else' }, RELEASE, noWebAuthn).ok).toBe(false);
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

describe('Delubac is read-only apart from its own custodial work', () => {
  const may = (m: string, u: string) => custodianMayPerform(m, u);

  it('can read anything an operator can read', () => {
    expect(may('GET', '/v1/deals')).toBe(true);
    expect(may('GET', '/v1/dashboard/kpis')).toBe(true);
    expect(may('GET', '/v1/deals/:id/proposal')).toBe(true);
  });

  it('can confirm and reject bank transfers — that IS the custodian job', () => {
    expect(may('POST', '/v1/transfers/bank/:id/confirm')).toBe(true);
    expect(may('POST', '/v1/transfers/bank/:id/reject')).toBe(true);
  });

  it('acts on its own bank desk: arrivals, unmatched wires, wire orders and custody', () => {
    for (const route of [
      '/v1/bank/expected/:id/arrivals',
      '/v1/bank/arrivals/unmatched',
      '/v1/bank/arrivals/:id/returned',
      '/v1/bank/wire-orders/:id/sent',
      '/v1/bank/wire-orders/:id/returned',
      '/v1/bank/custody',
    ]) expect(may('POST', route)).toBe(true);
    expect(may('POST', '/v1/bank/expected/:id/arrivals/extra')).toBe(false);
    expect(may('POST', '/v1/bank/wire-orders/:id/cancel')).toBe(false);
    expect(may('POST', '/v1/deals/:id/escrow')).toBe(false);
  });

  it('cannot change deal state', () => {
    expect(may('POST', '/v1/deals/:id/escrow')).toBe(false);
    expect(may('POST', '/v1/deals/:id/compliance')).toBe(false);
    expect(may('POST', '/v1/deals/:id/milestones/:seq/mission/assign')).toBe(false);
    expect(may('DELETE', '/v1/document-templates/:id')).toBe(false);
  });

  // Default-deny is the point: a route added next month is refused until
  // someone decides otherwise. An allowlist of forbidden routes would fail open
  // for exactly the routes nobody remembered to add.
  it('refuses a write route nobody has written yet', () => {
    expect(may('POST', '/v1/some/future/route')).toBe(false);
    expect(may('PATCH', '/v1/deals/:id/anything')).toBe(false);
  });

  it('is not fooled by a path that merely contains the custodian route', () => {
    expect(may('POST', '/v1/transfers/bank/:id/confirm/../../deals')).toBe(false);
    expect(may('POST', '/v1/evil/v1/transfers/bank/x/confirm')).toBe(false);
  });
});
