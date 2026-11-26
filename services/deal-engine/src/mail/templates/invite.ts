/**
 * The invitation email (design D4): English, who invited, the deal reference, the role the invitee will have, a
 * Register link and the expiry. No amounts, goods or terms.
 */
export interface InviteEmailInput {
  inviterName: string;
  role: 'SELLER' | 'BUYER';
  /**
   * The deal the invitee is named in. Absent when no deal can name them before they register (a trader's end buyer, a
   * secure inviter's seller): the email then has no reference line.
   */
  dealRef?: string | null;
  link: string;
  expiresAt: Date | string;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function day(d: Date | string): string {
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error('inviteEmail: the expiry is not a valid date');
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}

export function inviteEmail(i: InviteEmailInput): { subject: string; text: string; html: string } {
  // The link goes into an href and a mail body: only a web link is allowed there.
  if (!/^https?:\/\/\S+$/i.test(i.link)) throw new Error('inviteEmail: the link must be an http or https URL');
  const role = i.role === 'BUYER' ? 'buyer' : 'seller';
  const expires = day(i.expiresAt);
  // A subject is one plain-text line: a name with a line break must not add a header.
  const subject = `${i.inviterName.replace(/[\r\n]+/g, ' ').trim()} invited you to deal on SettlX`;
  const ref = i.dealRef ? String(i.dealRef) : null;
  const text = [
    `${i.inviterName} invited you to deal on SettlX.`,
    '',
    ...(ref ? [`Deal reference: ${ref}`, `Your role: ${role}`] : [`You will deal on SettlX as a ${role}.`]),
    '',
    ref ? 'Register to see the deal and respond to it:' : 'Register to start:',
    i.link,
    '',
    `This invitation expires on ${expires}.`,
    '',
    'If you were not expecting it, you can ignore this email.',
  ].join('\n');
  const html = [
    '<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.5">',
    `<p><strong>${esc(i.inviterName)}</strong> invited you to deal on SettlX.</p>`,
    ref
      ? `<p>Deal reference: <strong>${esc(ref)}</strong><br>Your role: <strong>${role}</strong></p>`
      : `<p>You will deal on SettlX as a <strong>${role}</strong>.</p>`,
    `<p><a href="${esc(i.link)}" style="display:inline-block;padding:10px 18px;background:#0b5fff;color:#fff;text-decoration:none;border-radius:6px">Register</a></p>`,
    `<p style="font-size:13px;color:#555">If the button does not work, open this link: ${esc(i.link)}</p>`,
    `<p style="font-size:13px;color:#555">This invitation expires on ${esc(expires)}. If you were not expecting it, you can ignore this email.</p>`,
    '</body></html>',
  ].join('\n');
  return { subject, text, html };
}
