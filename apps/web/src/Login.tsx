import { useEffect, useRef, useState } from 'react';
import { useSession } from './session';
import { isMfaChallenge, type MfaChallenge, type Rails } from './api';
import { useTranslation } from 'react-i18next';
import { Spinner } from './components/Loading';
import { PasswordField } from './components/PasswordField';
import { Logomark } from './components/Logomark';
import { LangSwitch } from './components/LangSwitch';
import { RailsChoice } from './components/RailsChoice';
import { useTheme } from './theme';
import { Sun, Moon, ShieldCheck, ArrowLeft, Fingerprint } from 'lucide-react';
import { webauthnSupported, describeCeremonyError } from './webauthn';

type QuickLogin = { label: string; email: string; password: string };

/** URL-safe handle for a quick-login, so it can be shared as ?demo=<slug>. */
const slugify = (label: string) =>
  label.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Quick-login shortcuts.
 *
 * Anything here is COMPILED INTO THE PUBLIC BUNDLE. Whatever gates the site —
 * basic auth, a private URL — the credentials are readable by everyone who gets
 * past that gate, and they stay readable in any copy of the JS. So they are not
 * committed: `VITE_DEMO_LOGINS` supplies them at build time, which keeps them
 * out of git entirely and makes shipping them a deliberate act by whoever runs
 * the build.
 *
 *   VITE_DEMO_LOGINS='[{"label":"Demo Buyer","email":"buyer@demo.settlx","password":"…"}]' pnpm --filter web build
 *
 * Unset — the default, including for production builds — means no buttons and
 * nothing in the bundle.
 *
 * NEVER put the SETTLX or DELUBAC operator accounts here, in dev or anywhere
 * else. They are the two institutions of the 2-of-3 release quorum: holding
 * both is enough to propose AND co-sign any release or refund single-handedly.
 * Shipping them in the bundle once handed full settlement authority to anyone
 * who loaded the login page. Operators type their own credentials.
 */
const QUICK: QuickLogin[] = (() => {
  const raw = import.meta.env.VITE_DEMO_LOGINS;
  if (!raw) {
    // Local convenience only: `import.meta.env.DEV` is statically false under
    // `vite build`, so this branch and its contents are tree-shaken out.
    return import.meta.env.DEV
      ? [
          { label: 'Demo Buyer',  email: 'buyer@demo.settlx',  password: 'demo1234' },
          { label: 'Demo Seller', email: 'seller@demo.settlx', password: 'demo1234' },
          { label: 'Contrôleur',  email: 'controle.dakar@demo.settlx', password: 'demo1234' },
        ]
      : [];
  }
  try {
    const parsed = JSON.parse(raw);
    // A malformed value must not take the login page down with it — the form
    // itself has to keep working, since it is the only way in.
    return Array.isArray(parsed)
      ? parsed.filter((q): q is QuickLogin => !!q?.label && !!q?.email && !!q?.password)
      : [];
  } catch {
    return [];
  }
})();

export function Login() {
  const { login, verifyMfa, verifyMfaWithPasskey, register } = useSession();
  const { t, i18n } = useTranslation();
  const { theme, toggle } = useTheme();
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [party, setParty] = useState<'BUYER' | 'SELLER'>('BUYER');
  // Required, with nothing pre-selected: which rails someone deals on decides
  // who they can deal with, so it is theirs to say rather than a default.
  const [rails, setRails] = useState<Rails | ''>('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  // Mirrors the server's MIN_PASSWORD_LENGTH. Checked here only to save a
  // round trip and give the message next to the field — the server rejects a
  // short password regardless, since nothing in the browser is a control.
  const MIN_PASSWORD = 8;

  // Second factor, once the server tells us the password alone isn't enough.
  const [mfaChallenge, setMfaChallenge] = useState<MfaChallenge | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);

  /**
   * `?demo=<slug>` signs straight in as one of the quick-login accounts, so a
   * demo can be handed over as a link rather than a list of credentials to
   * retype. It can only ever select an account ALREADY in this bundle via
   * VITE_DEMO_LOGINS — the URL carries a name, never a password — so it grants
   * nothing that clicking the button on this page would not.
   *
   * With VITE_DEMO_LOGINS unset there are no quick-logins, and the parameter
   * does nothing at all.
   */
  const autoRan = useRef(false);
  useEffect(() => {
    if (autoRan.current) return;
    const wanted = new URLSearchParams(window.location.search).get('demo');
    if (!wanted) return;
    const match = QUICK.find((q) => slugify(q.label) === slugify(wanted));
    autoRan.current = true;   // one attempt only: a failed login must not loop
    // Drop the parameter either way, so a shared link does not sit in the
    // address bar re-triggering on every refresh — including after a logout.
    window.history.replaceState({}, '', window.location.pathname);
    if (match) doLogin(match.email, match.password, match.label);
  }, []);

  const doLogin = async (e: string, p: string, tag: string) => {
    setBusy(tag); setErr('');
    try {
      const result = await login(e.trim(), p);
      if (isMfaChallenge(result)) setMfaChallenge(result);
    }
    catch (ex: any) { setErr(ex.message || t('login.error')); }
    finally { setBusy(''); }
  };

  /**
   * Satisfy the second factor with the passkey instead of a typed code.
   *
   * Offered whenever the account HAS one, and made the primary action when
   * it is the only factor -- otherwise enrolling a passkey and nothing else
   * leads to a screen demanding a six-digit code the account cannot produce,
   * with the recovery codes as the only way back in.
   */
  const submitMfaPasskey = async () => {
    if (!mfaChallenge) return;
    setBusy('passkey'); setErr('');
    try {
      await verifyMfaWithPasskey(mfaChallenge.mfaToken);
    } catch (ex: any) {
      setErr(describeCeremonyError(ex, t('login.mfaPasskeyCeremony')));
    } finally {
      setBusy('');
    }
  };

  const submitMfa = async () => {
    if (!mfaChallenge || !mfaCode.trim()) return;
    setBusy('mfa'); setErr('');
    try {
      await verifyMfa(mfaChallenge.mfaToken, useRecovery ? { recoveryCode: mfaCode.trim() } : { code: mfaCode.trim() });
    } catch (ex: any) {
      setErr(ex.message || t('login.mfaError'));
    } finally {
      setBusy('');
    }
  };

  // What this account can actually do at this screen. `methods` is what the
  // server said the account has -- not what the browser supports, which is
  // the second half of the condition.
  const canPasskey = Boolean(mfaChallenge?.methods.includes('WEBAUTHN')) && webauthnSupported();
  const passkeyOnly = canPasskey && !mfaChallenge?.methods.includes('TOTP');

  const cancelMfa = () => {
    setMfaChallenge(null);
    setMfaCode('');
    setUseRecovery(false);
    setPassword('');
  };

  const doRegister = async () => {
    setBusy('form'); setErr('');
    try {
      await register({
        email: email.trim(),
        password,
        displayName: displayName.trim() || undefined,
        party,
        rails: rails as Rails,
      });
    } catch (ex: any) {
      // A 403 here means SIGNUP_MODE=off rather than anything the user did
      // wrong, so it gets its own wording instead of a generic failure.
      setErr(/closed/i.test(ex?.message ?? '') ? t('login.signupClosed') : (ex.message || t('login.signupError')));
    } finally { setBusy(''); }
  };

  const switchMode = (next: 'signin' | 'signup') => {
    setMode(next);
    setErr('');
    setPassword('');   // never carried across modes
  };

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-sans flex items-stretch justify-center relative">
      {/* Theme/language weren't reachable at all pre-login — only inside the
          authenticated Shell's header — so a non-English speaker or anyone
          on a light-mode system landed on a dark, English-only screen with
          no way to fix either before signing in. */}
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
      {/* Brand panel — desktop only, an evaluator's first impression of the product */}
      <div className="hidden lg:flex flex-col justify-between w-[42%] max-w-md relative overflow-hidden border-r border-ink-600 px-12 py-14"
        style={{ backgroundImage: 'radial-gradient(circle at 20% 15%, rgb(var(--c-gold) / 0.10), transparent 55%)' }}>
        <div className="absolute inset-0 pointer-events-none opacity-[0.15]"
          style={{ backgroundImage: 'linear-gradient(rgb(var(--c-gold) / 0.4) 1px, transparent 1px), linear-gradient(90deg, rgb(var(--c-gold) / 0.4) 1px, transparent 1px)', backgroundSize: '48px 48px' }} />
        <div className="relative flex items-center gap-3">
          <Logomark size={36} />
          <span className="text-2xl tracking-wide font-serif">Settl<span className="text-gold">X</span></span>
        </div>
        <div className="relative space-y-4">
          <div className="hr-gold !mx-0" />
          <p className="text-2xl leading-snug font-serif">{t('login.title')}</p>
          <p className="text-cream-dim text-sm max-w-xs">{t('login.brandSubtitle')}</p>
        </div>
      </div>

      <div className="flex-1 flex items-center justify-center px-6 py-14">
        <div className="panel p-8 w-full max-w-sm space-y-5">
          {mfaChallenge ? (
            <>
              <button type="button" onClick={cancelMfa}
                className="text-cream-dim hover:text-cream text-sm font-sans inline-flex items-center gap-1">
                <ArrowLeft size={14} />{t('login.mfaBack')}
              </button>
              <div className="text-center">
                <span className="inline-flex items-center justify-center w-11 h-11 rounded-full bg-gold/10 border border-gold/30 text-gold mb-2">
                  {passkeyOnly ? <Fingerprint size={20} /> : <ShieldCheck size={20} />}
                </span>
                <h2 className="text-xl">
                  {passkeyOnly && !useRecovery ? t('login.mfaPasskeyTitle') : t('login.mfaTitle')}
                </h2>
                <p className="text-cream-dim text-sm mt-1">
                  {useRecovery
                    ? t('login.mfaRecoveryHint')
                    : passkeyOnly ? t('login.mfaPasskeyHint') : t('login.mfaCodeHint')}
                </p>
              </div>

              {/* Above the code field when the passkey is the only factor
                  this account has -- below it when the account also has an
                  authenticator app, where the code is what most people
                  reach for. */}
              {canPasskey && !useRecovery && (
                <button type="button" onClick={submitMfaPasskey} disabled={!!busy}
                  className={`${passkeyOnly ? 'btn-gold' : 'btn'} w-full inline-flex items-center justify-center gap-2`}>
                  {busy === 'passkey' ? <Spinner size={14} /> : <Fingerprint size={15} />}
                  {busy === 'passkey' ? t('login.mfaPasskeyWaiting') : t('login.mfaPasskeyButton')}
                </button>
              )}

              {/* The typed code has nothing to check against on a passkey-only
                  account, so it is not offered there. The recovery-code
                  toggle below still is: it is the way back in when the device
                  holding the passkey is lost, which is exactly when this
                  screen matters most. */}
              {(!passkeyOnly || useRecovery) && (
              <form onSubmit={(e) => { e.preventDefault(); submitMfa(); }} className="space-y-4">
                <input
                  className="field w-full text-center text-lg tracking-[0.3em] font-mono"
                  autoFocus
                  inputMode={useRecovery ? 'text' : 'numeric'}
                  maxLength={useRecovery ? 11 : 6}
                  placeholder={useRecovery ? 'XXXXX-XXXXX' : '------'}
                  value={mfaCode}
                  onChange={(e) => setMfaCode(useRecovery ? e.target.value : e.target.value.replace(/\D/g, ''))}
                />
                {err && <p className="text-red-600 dark:text-red-400 text-sm font-sans">{err}</p>}
                <button type="submit" disabled={!!busy || !mfaCode.trim()}
                  className="btn-gold w-full inline-flex items-center justify-center gap-2">
                  {busy === 'mfa' && <Spinner size={14} />}
                  {t('login.mfaSubmit')}
                </button>
              </form>
              )}

              {/* An error from the passkey attempt has no form to live under
                  on a passkey-only account, so it gets its own line. */}
              {err && passkeyOnly && !useRecovery && (
                <p className="text-red-600 dark:text-red-400 text-sm font-sans text-center">{err}</p>
              )}
              <div className="text-center">
                <button type="button" onClick={() => { setUseRecovery((v) => !v); setMfaCode(''); setErr(''); }}
                  className="text-cream-dim hover:text-cream text-sm font-sans underline underline-offset-4">
                  {useRecovery
                    ? t(passkeyOnly ? 'login.mfaUsePasskeyInstead' : 'login.mfaUseCodeInstead')
                    : t('login.mfaUseRecoveryInstead')}
                </button>
              </div>
            </>
          ) : (
          <>
          <div className="text-center lg:hidden">
            <span className="inline-flex items-center gap-2 text-2xl tracking-wide font-serif">
              <Logomark size={26} />
              Settl<span className="text-gold">X</span>
            </span>
            <p className="text-cream-dim text-sm mt-2">{t('login.title')}</p>
          </div>
          <div className="hidden lg:block">
            <h2 className="text-xl">{mode === 'signin' ? t('login.submit') : t('login.createAccount')}</h2>
            <p className="text-cream-dim text-xs font-sans mt-1">{t('login.email')} / {t('login.password')}</p>
          </div>
          <div className="hr-gold !mx-0 lg:hidden" />

          <form
            onSubmit={(e) => {
              e.preventDefault();
              mode === 'signin' ? doLogin(email, password, 'form') : doRegister();
            }}
            className="space-y-4"
          >
            {/* Sign-up only. Optional — an account works without it, and asking
                for a real name before someone has decided to trust the product
                is the wrong order. */}
            {mode === 'signup' && (
              <div className="space-y-1.5">
                <label className="label block">{t('login.displayName')}</label>
                <input className="field w-full" type="text" value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)} autoFocus />
              </div>
            )}
            <div className="space-y-1.5">
              <label className="label block">{t('login.email')}</label>
              <input className="field w-full" type="email" value={email}
                onChange={(e) => setEmail(e.target.value)} autoFocus={mode === 'signin'} />
            </div>
            <div className="space-y-1.5">
              <label className="label block">{t('login.password')}</label>
              <PasswordField value={password} onChange={setPassword}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
              {mode === 'signup' && (
                <p className="text-cream-dim text-xs font-sans">{t('login.passwordHint')}</p>
              )}
            </div>
            {mode === 'signup' && (
              <div className="space-y-1.5">
                <label className="label block">{t('login.iAm')}</label>
                <div className="grid grid-cols-2 gap-2">
                  {(['BUYER', 'SELLER'] as const).map((p) => (
                    <button key={p} type="button" onClick={() => setParty(p)}
                      aria-pressed={party === p}
                      className={party === p ? 'btn-gold text-sm' : 'btn text-sm'}>
                      {p === 'BUYER' ? t('login.buyer') : t('login.seller')}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {mode === 'signup' && (
              <div className="space-y-1.5">
                <span id="signup-rails-label" className="label block">{t('modes.iDealIn')}</span>
                <RailsChoice value={rails} onChange={setRails} labelledBy="signup-rails-label" />
              </div>
            )}
            {err && <p className="text-red-600 dark:text-red-400 text-sm font-sans">{err}</p>}
            <button
              type="submit"
              disabled={!!busy || (mode === 'signup' && (password.length < MIN_PASSWORD || !rails))}
              className="btn-gold w-full inline-flex items-center justify-center gap-2"
            >
              {busy === 'form' && <Spinner size={14} />}
              {busy === 'form'
                ? (mode === 'signin' ? t('login.signingIn') : t('login.creating'))
                : (mode === 'signin' ? t('login.submit') : t('login.signUp'))}
            </button>
            {mode === 'signup' && !rails && (
              <p className="text-cream-dim text-xs font-sans text-center">{t('modes.railsRequired')}</p>
            )}
          </form>

          <div className="text-center">
            <button type="button" onClick={() => switchMode(mode === 'signin' ? 'signup' : 'signin')}
              className="text-cream-dim hover:text-cream text-sm font-sans underline underline-offset-4">
              {mode === 'signin' ? t('login.noAccount') : t('login.haveAccount')}
            </button>
          </div>

          {mode === 'signin' && QUICK.length > 0 && (
            <div className="pt-2">
              <p className="label mb-2">{t('login.quickLogin')}</p>
              <div className="grid grid-cols-2 gap-2">
                {QUICK.map((q) => (
                  <button key={q.label} disabled={!!busy}
                    onClick={() => doLogin(q.email, q.password, q.label)}
                    className="btn text-sm">
                    {busy === q.label ? <Spinner size={13} /> : q.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          </>
          )}
        </div>
      </div>
    </div>
  );
}
