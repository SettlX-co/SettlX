import { useState } from 'react';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { Spinner } from './components/Loading';
import { Logomark } from './components/Logomark';
import { LangSwitch } from './components/LangSwitch';
import { useTheme } from './theme';
import { Sun, Moon } from 'lucide-react';

// Quick-login shortcuts are a DEVELOPMENT convenience and must never reach a
// production bundle. `import.meta.env.DEV` is statically false in `vite build`,
// so this whole array — and every credential in it — is tree-shaken out of the
// shipped JS rather than merely hidden at runtime.
//
// The SETTLX and DELUBAC operator accounts are deliberately NOT listed here at
// all, even for dev. They are the two institutions that make up the 2-of-3
// release quorum: holding both is sufficient to propose AND cosign any release
// or refund single-handedly. Shipping them in the bundle previously handed full
// settlement authority to anyone who loaded the login page. Operators type
// their own credentials.
const QUICK = import.meta.env.DEV
  ? [
      { label: 'Demo Buyer',  email: 'buyer@demo.settlx',  password: 'demo1234' },
      { label: 'Demo Seller', email: 'seller@demo.settlx', password: 'demo1234' },
      { label: 'Contrôleur',  email: 'controle.dakar@demo.settlx', password: 'demo1234' },
    ]
  : [];

export function Login() {
  const { login } = useSession();
  const { t, i18n } = useTranslation();
  const { theme, toggle } = useTheme();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  const doLogin = async (e: string, p: string, tag: string) => {
    setBusy(tag); setErr('');
    try { await login(e.trim(), p); }
    catch (ex: any) { setErr(ex.message || t('login.error')); }
    finally { setBusy(''); }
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
          <div className="text-center lg:hidden">
            <span className="inline-flex items-center gap-2 text-2xl tracking-wide font-serif">
              <Logomark size={26} />
              Settl<span className="text-gold">X</span>
            </span>
            <p className="text-cream-dim text-sm mt-2">{t('login.title')}</p>
          </div>
          <div className="hidden lg:block">
            <h2 className="text-xl">{t('login.submit')}</h2>
            <p className="text-cream-dim text-xs font-sans mt-1">{t('login.email')} / {t('login.password')}</p>
          </div>
          <div className="hr-gold !mx-0 lg:hidden" />

          <form onSubmit={(e) => { e.preventDefault(); doLogin(email, password, 'form'); }} className="space-y-4">
            <div className="space-y-1.5">
              <label className="label block">{t('login.email')}</label>
              <input className="field w-full" type="email" value={email}
                onChange={(e) => setEmail(e.target.value)} autoFocus />
            </div>
            <div className="space-y-1.5">
              <label className="label block">{t('login.password')}</label>
              <input className="field w-full" type="password" value={password}
                onChange={(e) => setPassword(e.target.value)} />
            </div>
            {err && <p className="text-red-600 dark:text-red-400 text-sm font-sans">{err}</p>}
            <button type="submit" disabled={!!busy} className="btn-gold w-full inline-flex items-center justify-center gap-2">
              {busy === 'form' && <Spinner size={14} />} {busy === 'form' ? t('login.signingIn') : t('login.submit')}
            </button>
          </form>

          {QUICK.length > 0 && (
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
        </div>
      </div>
    </div>
  );
}
