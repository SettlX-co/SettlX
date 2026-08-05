import { useEffect, useState } from 'react';
import { api } from './api';
import { useTranslation, Trans } from 'react-i18next';
import { Logomark } from './components/Logomark';

export function Register() {
  const { t } = useTranslation();
  const token = new URLSearchParams(window.location.search).get('token') ?? '';
  const [info, setInfo] = useState<{ email: string; name: string } | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) { setErr(t('register.missingToken')); return; }
    api.inviteInfo(token).then(setInfo).catch((e) => setErr(e.message));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) { setErr(t('register.passwordMismatch')); return; }
    setBusy(true); setErr('');
    try {
      await api.registerSeller({ token, password });
      setDone(true);
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-sans flex items-center justify-center px-6">
      <div className="panel p-8 w-full max-w-sm space-y-5">
        <div className="text-center">
          <span className="inline-flex items-center gap-2 text-2xl tracking-wide font-serif">
            <Logomark size={26} />
            Settl<span className="text-gold">X</span>
          </span>
          <p className="text-cream-dim text-sm mt-2">{t('register.title')}</p>
        </div>
        <div className="hr-gold !mx-0" />
        {done ? (
          <div className="space-y-4 text-center">
            <p className="text-emerald-700 dark:text-emerald-300 text-sm">{t('register.success')}</p>
            <a href="/" className="btn-gold inline-block">{t('register.goSignIn')}</a>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            {info && (
              <p className="text-cream-dim text-sm">
                <Trans
                  i18nKey="register.settingPasswordFor"
                  values={{ email: info.email }}
                  components={{ em: <span className="text-cream" /> }}
                />
              </p>
            )}
            <div className="space-y-1.5">
              <label className="label block">{t('register.password')}</label>
              <input className="field w-full" type="password" value={password}
                onChange={(e) => setPassword(e.target.value)} required minLength={8} />
            </div>
            <div className="space-y-1.5">
              <label className="label block">{t('register.confirmPassword')}</label>
              <input className="field w-full" type="password" value={confirm}
                onChange={(e) => setConfirm(e.target.value)} required />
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
