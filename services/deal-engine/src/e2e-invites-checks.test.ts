import { inviteEmail } from './mail/templates/invite';
import { inviteLink } from './counterparties/invites';
import { inviteEmailChecks, leaksOf, registerLinks, runSuffix, tokenOfLink, withoutDevLinks } from './e2e-invites-checks';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345-_67'; // the shape of randomBytes(24).toString('base64url') and longer
const LINK = inviteLink('https://devnet.example.test/app', TOKEN);
const EXPIRES = new Date('2026-12-03T10:00:00Z');
const failed = (r: ReturnType<typeof inviteEmailChecks>) => r.checks.filter(([, ok]) => !ok).map(([w, , d]) => `${w}: ${d}`);

describe('e2e-invites checks', () => {
  it('reads the token from the fragment, and tells a query apart', () => {
    expect(tokenOfLink(LINK)).toEqual({ token: TOKEN, inFragment: true, inQuery: false });
    expect(tokenOfLink(`https://x.test/register?token=${TOKEN}`)).toEqual({ token: TOKEN, inFragment: false, inQuery: true });
    expect(tokenOfLink('not a link').token).toBeNull();
  });

  it('finds each register link once, and nothing else', () => {
    expect(registerLinks(`see ${LINK}\nand ${LINK}. https://x.test/other`)).toEqual([LINK]);
    expect(registerLinks('no link')).toEqual([]);
  });

  it('passes the engine\'s own email, with a reference and without one', () => {
    const withRef = inviteEmail({ inviterName: 'E2E buyer abc', role: 'SELLER', dealRef: 'SX-ABC-123', link: LINK, expiresAt: EXPIRES });
    const r = inviteEmailChecks(withRef, { inviterName: 'E2E buyer abc', dealRef: 'SX-ABC-123', role: 'SELLER', forbidden: ['4321'] });
    expect(failed(r)).toEqual([]);
    expect(r.token).toBe(TOKEN);
    expect(r.link).toBe(LINK);

    const noRef = inviteEmail({ inviterName: 'E2E trader abc', role: 'BUYER', dealRef: null, link: LINK, expiresAt: EXPIRES });
    expect(failed(inviteEmailChecks(noRef, { inviterName: 'E2E trader abc', dealRef: null, role: 'BUYER' }))).toEqual([]);
  });

  it('fails an email that names the wrong inviter, role or reference, has an amount, or two links', () => {
    const m = inviteEmail({ inviterName: 'Someone', role: 'SELLER', dealRef: 'SX-1', link: LINK, expiresAt: EXPIRES });
    const bad = failed(inviteEmailChecks(m, { inviterName: 'Other', dealRef: 'SX-2', role: 'BUYER' }));
    expect(bad.map((b) => b.split(':')[0])).toEqual([
      'the subject names the inviter', 'the body names the inviter', 'the body names the deal reference', 'the body names the role',
    ]);
    const amount = { ...m, text: `${m.text}\nTotal 4,321.50` };
    expect(failed(inviteEmailChecks(amount, { inviterName: 'Someone', dealRef: 'SX-1', role: 'SELLER' }))[0]).toMatch(/^no amount/);
    const ccy = { ...m, text: `${m.text}\nPaid in USDC` };
    expect(failed(inviteEmailChecks(ccy, { inviterName: 'Someone', dealRef: 'SX-1', role: 'SELLER' }))[0]).toMatch(/^no amount/);
    const forbidden = failed(inviteEmailChecks(m, { inviterName: 'Someone', dealRef: 'SX-1', role: 'SELLER', forbidden: ['SX-1'] }));
    expect(forbidden[0]).toMatch(/^no amount/);
    const two = { ...m, text: `${m.text}\n${inviteLink('https://devnet.example.test/app', 'Z'.repeat(32))}` };
    expect(failed(inviteEmailChecks(two, { inviterName: 'Someone', dealRef: 'SX-1', role: 'SELLER' }))[0]).toMatch(/^exactly one register link/);
  });

  it('fails a link that carries the token in a query', () => {
    const query = `https://devnet.example.test/app/register?token=${TOKEN}`;
    const m = inviteEmail({ inviterName: 'Someone', role: 'SELLER', dealRef: 'SX-1', link: query, expiresAt: EXPIRES });
    expect(failed(inviteEmailChecks(m, { inviterName: 'Someone', dealRef: 'SX-1', role: 'SELLER' }))).toEqual([
      expect.stringMatching(/^the link carries the token in its fragment/),
    ]);
  });

  it('allows a token in devLink only', () => {
    expect(withoutDevLinks({ a: 1, devLink: LINK, b: [{ devLink: LINK, c: 2 }] })).toEqual({ a: 1, b: [{ c: 2 }] });
    const items = [{ userId: 'u', devLink: LINK }, { link: LINK }, `GET /x ${TOKEN}`, 'GET /v1/counterparties/invite/[redacted]/resend', { nested: { t: TOKEN } }];
    expect(leaksOf(items, [TOKEN])).toEqual([1, 2, 4]);
    expect(leaksOf(items, ['', 'short'])).toEqual([]);
  });

  it('makes a fresh suffix each time', () => {
    expect(runSuffix(1, 0)).not.toBe(runSuffix(2, 0));
    expect(runSuffix()).toMatch(/^[0-9a-z]+$/);
  });
});
