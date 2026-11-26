import { inviteEmail } from './invite';

const base = {
  inviterName: 'Acme Trading', role: 'SELLER' as const, dealRef: 'DL-2026-0042',
  link: 'https://app.settlx.co/register#token=abc_DEF-123', expiresAt: new Date('2026-12-03T10:00:00Z'),
};

describe('inviteEmail', () => {
  it('names the inviter, the reference, the role, the link and the expiry', () => {
    const m = inviteEmail(base);
    expect(m.subject).toBe('Acme Trading invited you to deal on SettlX');
    for (const body of [m.text, m.html]) {
      expect(body).toContain('Acme Trading');
      expect(body).toContain('DL-2026-0042');
      expect(body).toContain('seller');
      expect(body).toContain('3 December 2026');
      expect(body).toContain(base.link);
    }
    expect(inviteEmail({ ...base, role: 'BUYER' }).text).toContain('buyer');
  });

  it('with a reference: names the deal and invites to respond to it', () => {
    const m = inviteEmail(base);
    expect(m.text).toContain('Deal reference: DL-2026-0042');
    expect(m.html).toContain('Deal reference: <strong>DL-2026-0042</strong>');
    expect(m.text).toContain('Register to see the deal and respond to it:');
  });

  it('without a reference (no deal can name the invitee yet): no reference line, and the role says what they will be', () => {
    for (const dealRef of [undefined, null, '']) {
      const m = inviteEmail({ ...base, role: 'BUYER', dealRef });
      for (const body of [m.text, m.html]) {
        expect(body).not.toMatch(/Deal reference/);
        expect(body).not.toMatch(/undefined|null/);
        expect(body).toContain(base.link);
        expect(body).toContain('3 December 2026');
      }
      expect(m.text).toContain('You will deal on SettlX as a buyer.');
      expect(m.html).toContain('You will deal on SettlX as a <strong>buyer</strong>.');
      expect(m.text).not.toContain('see the deal');
      expect(m.text).toContain('Register to start:');
    }
    expect(inviteEmail({ ...base, dealRef: undefined }).text).toContain('You will deal on SettlX as a seller');
  });

  it('escapes the inviter name and every other value in the HTML', () => {
    const m = inviteEmail({
      ...base, inviterName: '<script>alert(1)</script>', dealRef: '"><img src=x onerror=1>',
      link: 'https://app.settlx.co/register?token=a"b&c=<d>',
    });
    expect(m.html).not.toContain('<script>');
    expect(m.html).not.toContain('<img');
    expect(m.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(m.html).toContain('token=a&quot;b&amp;c=&lt;d&gt;');
    expect(m.subject).toContain('<script>alert(1)</script>'); // a subject is plain text, not HTML
  });

  it('keeps a header-injecting name on one line in the subject', () => {
    expect(inviteEmail({ ...base, inviterName: 'A\r\nBcc: x@y.z' }).subject).not.toMatch(/[\r\n]/);
  });

  it('says nothing about amounts, goods or terms', () => {
    const m = inviteEmail(base);
    expect(`${m.subject} ${m.text} ${m.html}`).not.toMatch(/\d[\d,.]*\s?(USD|EUR|USDC|SXUSD|\$|€)|amount|price|goods|\bpay\b/i);
  });
});

describe('inviteEmail refuses what it cannot render safely', () => {
  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.example/x', 'app.settlx.co/register', ''])('a link that is not http(s): %p', (link) => {
    expect(() => inviteEmail({ ...base, link })).toThrow(/link/i);
  });
  it('keeps the token in the fragment of the link, in the text and the href', () => {
    const m = inviteEmail(base);
    expect(m.text).toContain('https://app.settlx.co/register#token=abc_DEF-123');
    expect(m.html).toContain('href="https://app.settlx.co/register#token=abc_DEF-123"');
  });

  it('accepts http and https', () => {
    expect(() => inviteEmail({ ...base, link: 'http://localhost:5173/register?token=a' })).not.toThrow();
  });
  it('an invalid expiry', () => {
    expect(() => inviteEmail({ ...base, expiresAt: new Date('nope') })).toThrow(/expir/i);
    expect(() => inviteEmail({ ...base, expiresAt: 'garbage' })).toThrow(/expir/i);
  });
});
