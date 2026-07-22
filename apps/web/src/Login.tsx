import { useState } from 'react';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { Spinner } from './components/Loading';

const QUICK = [
  { label: 'Demo Buyer',  email: 'buyer@demo.settlx',  password: 'demo1234' },
  { label: 'Demo Seller', email: 'seller@demo.settlx', password: 'demo1234' },
  { label: 'Contrôleur',  email: 'controle.dakar@demo.settlx', password: 'demo1234' },
  { label: 'SETTLX',      email: 'settlx@settlx.co',   password: 'changeme-settlx' },
  { label: 'DELUBAC',     email: 'delubac@settlx.co',  password: 'changeme-delubac' },
];

export function Login() {
  const { login } = useSession();
  const { t } = useTranslation();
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
    <div className="min-h-screen bg-ink-900 text-cream font-serif flex items-center justify-center px-6">
      <div className="panel p-8 w-full max-w-sm space-y-5">
        <div className="text-center">
          <span className="text-2xl tracking-wide">Settl<span className="text-gold">X</span></span>
          <p className="text-cream-dim text-sm mt-2">{t('login.title')}</p>
        </div>
        <div className="hr-gold !mx-0" />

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
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button type="submit" disabled={!!busy} className="btn-gold w-full inline-flex items-center justify-center gap-2">
            {busy === 'form' && <Spinner size={14} />} {busy === 'form' ? t('login.signingIn') : t('login.submit')}
          </button>
        </form>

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
      </div>
    </div>
  );
}
