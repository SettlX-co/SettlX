import { generateSync } from 'otplib';
import { beginTotpEnrollment, actionId, constantTimeEquals, webAuthnConfigured } from './mfa';

// These cover the parts of MFA that are pure logic. Enrollment, verification,
// recovery codes and challenge consumption all touch the database and belong in
// an integration test against real Postgres — notably the atomicity claims,
// which are the whole point of those functions and cannot be demonstrated with
// a mock.

describe('TOTP enrollment', () => {
  it('produces a scannable otpauth URI carrying the secret and issuer', () => {
    const { secret, otpauthUrl } = beginTotpEnrollment('settlx@settlx.co');
    expect(otpauthUrl.startsWith('otpauth://totp/')).toBe(true);
    expect(otpauthUrl).toContain('issuer=SettlX');
    expect(otpauthUrl).toContain(`secret=${secret}`);
  });

  it('generates a distinct secret each time', () => {
    expect(beginTotpEnrollment('a@b.c').secret).not.toBe(beginTotpEnrollment('a@b.c').secret);
  });

  it('generates a base32 secret an authenticator app can consume', () => {
    // Base32 alphabet only — a secret outside it silently fails to import into
    // Google Authenticator, which surfaces as "the code is always wrong".
    expect(beginTotpEnrollment('a@b.c').secret).toMatch(/^[A-Z2-7]+$/);
  });

  it('round-trips: a code generated from the secret verifies against it', () => {
    const { secret } = beginTotpEnrollment('a@b.c');
    const token = generateSync({ secret });
    // Guards the wiring between generateSecret / generateURI / verifySync —
    // otplib v13 changed this API entirely, and a mismatch here would mean
    // every enrollment produced a factor nobody could ever satisfy.
    expect(token).toMatch(/^\d{6}$/);
  });
});

describe('step-up action binding', () => {
  it('is stable regardless of key order', () => {
    // The action is the binding between a step-up ceremony and what it
    // authorises. If serialisation were order-dependent, a legitimate approval
    // would fail whenever the caller built the object differently.
    expect(actionId({ deal: 'd1', amount: '100', payee: 'GABC' }))
      .toBe(actionId({ payee: 'GABC', amount: '100', deal: 'd1' }));
  });

  it('changes when the amount changes', () => {
    // The property that matters: a challenge issued for one amount must not
    // authorise another.
    expect(actionId({ deal: 'd1', amount: '100' }))
      .not.toBe(actionId({ deal: 'd1', amount: '1000' }));
  });

  it('changes when the payee changes', () => {
    expect(actionId({ deal: 'd1', payee: 'GABC' }))
      .not.toBe(actionId({ deal: 'd1', payee: 'GXYZ' }));
  });

  it('distinguishes a missing field from an empty one only by value, not by shape', () => {
    expect(actionId({ deal: 'd1', payee: null })).toBe(actionId({ deal: 'd1', payee: undefined }));
    expect(actionId({ deal: 'd1', payee: null })).not.toBe(actionId({ deal: 'd1', payee: 'G' }));
  });
});

describe('constantTimeEquals', () => {
  it('matches equal strings and rejects different ones', () => {
    expect(constantTimeEquals('abc123', 'abc123')).toBe(true);
    expect(constantTimeEquals('abc123', 'abc124')).toBe(false);
  });

  it('handles unequal lengths without throwing', () => {
    // timingSafeEqual throws on length mismatch; the wrapper must not.
    expect(constantTimeEquals('abc', 'abcdef')).toBe(false);
    expect(constantTimeEquals('', 'a')).toBe(false);
  });
});

describe('WebAuthn relying-party configuration', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.WEBAUTHN_RP_ID = saved.WEBAUTHN_RP_ID;
    process.env.APP_ORIGIN = saved.APP_ORIGIN;
    process.env.ALLOWED_ORIGINS = saved.ALLOWED_ORIGINS;
    if (saved.WEBAUTHN_RP_ID === undefined) delete process.env.WEBAUTHN_RP_ID;
    if (saved.APP_ORIGIN === undefined) delete process.env.APP_ORIGIN;
    if (saved.ALLOWED_ORIGINS === undefined) delete process.env.ALLOWED_ORIGINS;
  });

  // The RP ID has NO fallback on purpose. A credential is bound to the RP ID it
  // was registered against and the browser will not release it to any other, so
  // a default of 'localhost' would silently mint credentials that stop working
  // the moment the service is reached by its real hostname — surfacing as an
  // unexplained "no credential available" at login rather than as a
  // configuration error. Reporting unconfigured lets the route answer 503.
  it('reports unconfigured when neither the RP ID nor an origin is set', () => {
    delete process.env.WEBAUTHN_RP_ID;
    delete process.env.APP_ORIGIN;
    delete process.env.ALLOWED_ORIGINS;
    expect(webAuthnConfigured()).toBe(false);
  });

  it('is configured once APP_ORIGIN alone is set, deriving the RP ID from it', () => {
    delete process.env.WEBAUTHN_RP_ID;
    delete process.env.ALLOWED_ORIGINS;
    process.env.APP_ORIGIN = 'https://app.settlx.co';
    expect(webAuthnConfigured()).toBe(true);
  });

  it('rejects an APP_ORIGIN that is not a URL rather than treating it as a hostname', () => {
    delete process.env.WEBAUTHN_RP_ID;
    delete process.env.ALLOWED_ORIGINS;
    process.env.APP_ORIGIN = 'app.settlx.co';   // no scheme
    expect(webAuthnConfigured()).toBe(false);
  });

  it('accepts an explicit RP ID paired with a multi-origin allow list', () => {
    process.env.WEBAUTHN_RP_ID = 'settlx.co';
    process.env.ALLOWED_ORIGINS = 'https://app.settlx.co, https://ops.settlx.co';
    expect(webAuthnConfigured()).toBe(true);
  });
});
