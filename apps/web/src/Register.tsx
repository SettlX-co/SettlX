import { useEffect, useState } from 'react';
import { api } from './api';
import type { InviteRole, Rails } from './api';
import { useTranslation, Trans } from 'react-i18next';
import { Logomark } from './components/Logomark';
import { PasswordField } from './components/PasswordField';
import { LangSwitch } from './components/LangSwitch';
import { RailsChoice } from './components/RailsChoice';
import { useTheme } from './theme';
import { useSession } from './session';
import { Sun, Moon } from 'lucide-react';
import { OPEN_DEAL_KEY, registerRefusal } from './invite-refusal';

/**
 * The invitation page (the emailed link): who invited them, as what, and the deal reference when a deal names them;
 * a password and the rails; then they are signed in at once, the same session as self-registration, and land on the
 * deal (or the home page when no deal names them yet: an end buyer, or a secure inviter's seller).
 */
export function Register() {
  const { t, i18n } = useTranslation();
  const { theme, toggle } = useTheme();
  const { session, loading, logout, acceptInvite } = useSession();
  // The invitation link carries the token in the fragment (#token=), which no server ever receives or logs; an
  // older link's ?token= still works. Read once into state: the address bar drops it as soon as the invitation shows.
  const [token] = useState(() => new URLSearchParams(window.location.hash.replace(/^#/, '')).get('token')
    ?? new URLSearchParams(window.location.search).get('token') ?? '');
  const [info, setInfo] = useState<{ email: string; name: string; inviterName: string; role: InviteRole; dealRef?: string; cryptoOnly?: boolean } | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  // Crypto unless they choose otherwise, as the engine defaults it (an invitation for secure dealing is crypto only).
  const [rails, setRails] = useState<Rails>('CRYPTO');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) { setErr(t('register.missingToken')); return; }
    api.inviteInfo(token).then((v) => {
      setInfo(v);
      // The link is a live credential until it is used: out of the address bar and the history entry (and, for an
      // old ?token= link, out of any later reload's request line). The path stays, so a reload keeps this page.
      window.history.replaceState(null, '', window.location.pathname);
      // A secure invitation opens a crypto-only account.
      if (v.cryptoOnly) setRails('CRYPTO');
    }).catch((e) => setErr(registerRefusal(e, t)));
  }, [token]);

  // Someone is signed in on this browser. Accepting would put the new account's session cookie under that person's
  // open tabs (their vault still open there), so the page asks them to sign out first.
  const signOutFirst = async () => {
    setSigningOut(true);
    try { await logout(); } finally { setSigningOut(false); }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) { setErr(t('register.passwordMismatch')); return; }
    setBusy(true); setErr('');
    try {
      await acceptInvite({ token, password, rails }, (dealId) => {
        // Before the session lands: the signed-in app opens on the deal, and the address bar no longer holds the
        // (now used) link.
        try {
          if (dealId) sessionStorage.setItem(OPEN_DEAL_KEY, dealId);
          else sessionStorage.removeItem(OPEN_DEAL_KEY);
        } catch { /* storage blocked: the app opens on its home page */ }
        window.history.replaceState(null, '', import.meta.env.BASE_URL);
      });
    } catch (e: any) {
      setErr(registerRefusal(e, t));
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-sans flex items-center justify-center px-6 relative">
      <div className="absolute top-4 right-4 sm:top-6 sm:right-6 z-10 flex items-center gap-2">
        <LangSwitch value={i18n.language} onChange={(code) => {
          i18n.changeLanguage(code);
          localStorage.setItem('settlx-lang', code);
        }} />
        <button
          onClick={toggle}
          className="icon-btn"
          title={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
          aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>
      <div className="panel p-8 w-full max-w-sm space-y-5">
        <div className="text-center">
          <span className="inline-flex items-center gap-2 text-2xl tracking-wide font-serif">
            <Logomark size={26} />
            Settl<span className="text-gold">X</span>
          </span>
          <p className="text-cream-dim text-sm mt-2">{t('invite.registerTitle')}</p>
        </div>
        <div className="hr-gold !mx-0" />
        {loading ? null : session ? (
          <div className="space-y-4 text-sm" role="alert">
            <p className="text-cream">{t('invite.signedInAs', { who: session.email || session.displayName || '' })}</p>
            <button type="button" onClick={signOutFirst} disabled={signingOut} className="btn-gold w-full">
              {t('invite.signOutToAccept')}
            </button>
          </div>
        ) : (
        <form onSubmit={submit} className="space-y-4">
          {info && (
            <div className="space-y-1.5 text-sm">
              <p className="text-cream">
                {t('invite.invitedBy', { inviter: info.inviterName, role: t(info.role === 'BUYER' ? 'invite.asRoleBuyer' : 'invite.asRoleSeller') })}
              </p>
              {info.dealRef && <p className="text-cream-dim">{t('invite.dealRef')} <span className="font-mono text-cream">{info.dealRef}</span></p>}
              <p className="text-cream-dim">
                <Trans
                  i18nKey="register.settingPasswordFor"
                  values={{ email: info.email }}
                  components={{ em: <span className="text-cream" /> }}
                />
              </p>
            </div>
          )}
          <div className="space-y-1.5">
            <label className="label block">{t('register.password')}</label>
            <PasswordField value={password} onChange={setPassword} autoComplete="new-password" required minLength={8} />
          </div>
          <div className="space-y-1.5">
            <label className="label block">{t('register.confirmPassword')}</label>
            <PasswordField value={confirm} onChange={setConfirm} autoComplete="new-password" required />
          </div>
          <div className="space-y-1.5">
            <span id="invite-rails-label" className="label block">{t('modes.iDealIn')}</span>
            <RailsChoice value={rails} onChange={setRails} labelledBy="invite-rails-label" busy={busy}
              disabled={info?.cryptoOnly ? ['FIAT', 'BOTH'] : []} disabledHint={t('invite.cryptoOnlyHint')} />
          </div>
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button type="submit" disabled={busy || !info} className="btn-gold w-full">
            {busy ? t('register.creating') : t('register.createAccount')}
          </button>
        </form>
        )}
      </div>
    </div>
  );
}
