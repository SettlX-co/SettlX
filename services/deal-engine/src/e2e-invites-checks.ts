/**
 * The pure checks e2e-invites.ts makes of what it reads: an invitation email as the outbox holds it, the link in it,
 * and whether any reply or log line carries a live token. No database, no network: e2e-invites-checks.test.ts runs
 * them on their own.
 */

/** The parts of an outbox row the checks read (outbox.ts OutboundEmail, opened). */
export interface MailBody { subject: string; text: string; html: string }

export interface ExpectedInvite {
  /** The name the email must give for the inviter (the register page's inviterName). */
  inviterName: string;
  /** The deal reference the email names, or null when it must name none (an invitation no deal can name yet). */
  dealRef: string | null;
  role: 'SELLER' | 'BUYER';
  /** Strings that must appear nowhere in the email: the deal's amount, in every spelling the script used. */
  forbidden?: string[];
}

/** The token carried by a register link: from the fragment (`#token=`), and whether a query also carried one. */
export function tokenOfLink(link: string): { token: string | null; inFragment: boolean; inQuery: boolean } {
  let u: URL;
  try { u = new URL(link); } catch { return { token: null, inFragment: false, inQuery: false }; }
  const fromHash = new URLSearchParams(u.hash.replace(/^#/, '')).get('token');
  const fromQuery = u.searchParams.get('token');
  return { token: fromHash ?? fromQuery, inFragment: !!fromHash, inQuery: !!fromQuery };
}

/** Every distinct http(s) link to the register page in `s`, in order of appearance. */
export function registerLinks(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const link = m[0].replace(/[.,;)]+$/, '');
    let path = '';
    try { path = new URL(link).pathname; } catch { continue; }
    if (/\/register\/?$/.test(path) && !out.includes(link)) out.push(link);
  }
  return out;
}

/** An amount as a person would read one: digits with two decimals, or a currency word or sign. */
const AMOUNT = /\b\d{1,3}(?:[,\s]\d{3})*[.,]\d{2}\b|\b\d+[.,]\d{2}\b/;
const CURRENCY = /\b(?:USDC|USDT|EURC|EUR|USD|GBP)\b|[$€£]/;

/**
 * The checks an invitation email must pass, each as [what, ok, detail]: it names the inviter (subject and body), the
 * deal reference or no reference at all, the role, exactly one register link (the same in the text and the html)
 * whose token is in the fragment and not in a query, the expiry, and no amount. `link` is that one link, when there is one.
 */
export function inviteEmailChecks(m: MailBody, e: ExpectedInvite): { checks: Array<[string, boolean, string]>; link: string | null; token: string | null } {
  const role = e.role === 'BUYER' ? 'buyer' : 'seller';
  const textLinks = registerLinks(m.text);
  const htmlLinks = registerLinks(m.html);
  const link = textLinks.length === 1 ? textLinks[0] : null;
  const t = link ? tokenOfLink(link) : { token: null, inFragment: false, inQuery: false };
  const all = `${m.subject}\n${m.text}\n${m.html}`;
  const amountHit = [m.subject, m.text, m.html.replace(/<[^>]*>/g, ' ')].map((s) => AMOUNT.exec(s)?.[0] ?? CURRENCY.exec(s)?.[0]).find(Boolean);
  const forbiddenHit = (e.forbidden ?? []).filter((f) => f && all.includes(f));
  const checks: Array<[string, boolean, string]> = [
    ['the subject names the inviter', m.subject === `${e.inviterName} invited you to deal on SettlX`, m.subject],
    ['the body names the inviter', m.text.startsWith(`${e.inviterName} invited you to deal on SettlX.`), m.text.split('\n')[0] ?? ''],
    e.dealRef
      ? ['the body names the deal reference', m.text.includes(`Deal reference: ${e.dealRef}`) && m.html.includes(e.dealRef), e.dealRef]
      : ['the body names no deal reference', !/Deal reference/i.test(all), ''],
    ['the body names the role', e.dealRef ? m.text.includes(`Your role: ${role}`) : m.text.includes(`as a ${role}.`), role],
    ['exactly one register link, the same in the text and the html', !!link && htmlLinks.length === 1 && htmlLinks[0] === link,
      `text ${textLinks.length}, html ${htmlLinks.length}`],
    ['the link carries the token in its fragment, never in a query', !!t.token && t.inFragment && !t.inQuery && t.token.length >= 32, link ?? ''],
    ['the body says when the invitation expires', /This invitation expires on \d{1,2} [A-Z][a-z]+ \d{4}\./.test(m.text), ''],
    ['no amount, currency or deal term in the email', !amountHit && forbiddenHit.length === 0, `${amountHit ?? ''} ${forbiddenHit.join(',')}`.trim()],
  ];
  return { checks, link, token: t.token };
}

/** `v` without any `devLink` field, at any depth: the one place a reply may carry a link under capture. */
export function withoutDevLinks(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutDevLinks);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'devLink').map(([k, x]) => [k, withoutDevLinks(x)]));
  }
  return v;
}

/**
 * Which of `items` (a reply body, parsed or raw, or a log line) carries one of `secrets` outside a devLink field: the
 * indexes of the offenders. Secrets shorter than 16 characters are ignored, so an empty or partial value never matches
 * everything.
 */
export function leaksOf(items: unknown[], secrets: string[]): number[] {
  const live = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 16))];
  const out: number[] = [];
  items.forEach((item, i) => {
    const s = typeof item === 'string' ? item : JSON.stringify(withoutDevLinks(item)) ?? '';
    if (live.some((t) => s.includes(t))) out.push(i);
  });
  return out;
}

/** A unique suffix for names and addresses: contact names and email blind indexes are unique, and the script reruns. */
export function runSuffix(now = Date.now(), rand = Math.random()): string {
  return `${now.toString(36)}${Math.floor(rand * 36 ** 4).toString(36).padStart(4, '0')}`;
}
