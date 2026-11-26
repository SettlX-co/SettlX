import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MailCheck, Send, UserPlus } from 'lucide-react';
import { api } from '../api';
import type { Contact, WaitingInvite } from '../api';
import { inviteRefusal } from '../invite-refusal';
import { useToast } from '../toast';
import { StatusPill } from './StatusPill';

/**
 * "Invited, waiting" with a Resend button, for an invitation the viewer sent and the invitee has not used yet. The
 * engine allows a resend once a day and three in all: while it is too soon the button is disabled with the time it
 * opens; with none left it says so. The new link goes to the invitee by email, never to this page (devLink only on
 * the devnet's mail capture, copied for the tester).
 */
export function ResendInvite({ userId, invite, onResent, compact }: {
  userId: string;
  invite: WaitingInvite;
  /** Reload whatever carries `invite`, so the next availability shows. */
  onResent: () => unknown;
  compact?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [devLink, setDevLink] = useState('');

  const at = invite.resendAvailableAt ? new Date(invite.resendAvailableAt) : null;
  // Re-rendered when the wait ends, so the button opens on time without a reload (a timeout past the timer's
  // maximum just fires early and sets the next one).
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!invite.resendAvailableAt) return;
    const ms = new Date(invite.resendAvailableAt).getTime() - Date.now();
    if (ms <= 0) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(ms + 250, 2_147_000_000));
    return () => clearTimeout(timer);
  });
  const tooSoon = !!at && at.getTime() > Date.now();
  const none = invite.resendsLeft <= 0;
  const disabled = busy || tooSoon || none;

  const resend = async () => {
    setBusy(true); setErr(''); setDevLink('');
    try {
      const r = await api.resendInvite(userId);
      toast.success(t('invite.resent'));
      if (r.devLink) setDevLink(r.devLink);
      await onResent();
    } catch (e: any) {
      setErr(inviteRefusal(e, t) ?? e.message);
    } finally { setBusy(false); }
  };

  return (
    <div className={compact ? 'flex flex-col items-end gap-1' : 'space-y-1.5'}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill label={invite.status === 'EXPIRED' ? t('invite.statusExpired') : t('invite.statusWaiting')}
          tone={invite.status === 'EXPIRED' ? 'neutral' : 'gold'} />
        <button type="button" disabled={disabled} onClick={resend}
          className="btn !py-1 !px-3 text-xs inline-flex items-center gap-1.5">
          <Send size={12} />{busy ? t('invite.resending') : t('invite.resend')}
        </button>
      </div>
      {none ? <p className="text-cream-dim text-xs">{t('invite.noResendsLeft')}</p>
        : tooSoon && at ? <p className="text-cream-dim text-xs">{t('invite.resendFrom', { when: at.toLocaleString(i18n.language) })}</p>
          : null}
      {err && <p className="text-red-600 dark:text-red-400 text-xs">{err}</p>}
      {devLink && <DevLink link={devLink} />}
    </div>
  );
}

/** The invitation link, shown only when the engine captures mail instead of sending it (the devnet). */
export function DevLink({ link }: { link: string }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      <span className="text-cream-dim text-xs">{t('invite.devLinkLabel')}</span>
      <div className="flex gap-2">
        <input readOnly className="field flex-1 font-mono text-xs" value={link} />
        <button type="button" onClick={() => navigator.clipboard.writeText(link)}
          className="text-gold hover:text-gold-soft text-sm px-2">{t('common.copy')}</button>
      </div>
    </div>
  );
}

/**
 * The people the viewer invited who have not registered yet, from the contact book (each carries `invite` only for
 * its own inviter). An end buyer a trader invited has no deal page, so this is where their invitation is resent.
 * A trader also invites an end buyer from here.
 */
export function WaitingInvitesPanel({ contacts, onResent, onInviteBuyer }: {
  contacts: Contact[];
  onResent: () => unknown;
  /** Set for a trader (from their profile): opens the invitation of an end buyer. */
  onInviteBuyer?: () => void;
}) {
  const { t } = useTranslation();
  const waiting = contacts.filter((c) => c.registered === false && !!c.invite);
  if (waiting.length === 0 && !onInviteBuyer) return null;
  return (
    <section className="panel p-5 mb-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-cream font-medium inline-flex items-center gap-2">
          <MailCheck size={16} className="text-gold" />{t('invite.waitingTitle')}
        </h3>
        {onInviteBuyer && (
          <button type="button" onClick={onInviteBuyer} className="btn text-sm inline-flex items-center gap-1.5">
            <UserPlus size={14} />{t('invite.inviteEndBuyer')}
          </button>
        )}
      </div>
      {waiting.length === 0 ? (
        <p className="text-cream-dim/70 text-sm">{t('invite.noneWaiting')}</p>
      ) : (
        <ul className="space-y-2">
          {waiting.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-ink-600/60 p-3">
              <div className="min-w-0">
                <div className="text-cream text-sm truncate">{c.name}</div>
                <div className="text-cream-dim text-xs">
                  {c.role === 'BUYER' ? t('invite.roleBuyer') : t('invite.roleSeller')}
                </div>
              </div>
              <ResendInvite userId={c.userId} invite={c.invite!} onResent={onResent} compact />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
