import { useEffect, useState } from 'react';
import { api } from './api';
import type { Currency } from './api';
import { useUser } from './user';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Clock, Coins, Send, RefreshCw, Wallet as WalletIcon, ShieldPlus } from 'lucide-react';

export function Wallet() {
  const { userId, wallet } = useUser();
  const { t } = useTranslation();
  const [bal, setBal] = useState<Array<{ code: string; balance: string }>>([]);
  const [dests, setDests] = useState<Array<{ address: string; label?: string; verified: boolean }>>([]);
  const [newDest, setNewDest] = useState({ address: '', label: '' });
  const [wd, setWd] = useState({ destination: '', currency: 'USDC' as Currency, amount: '10.0000000' });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const refresh = async () => {
    if (wallet) setBal(await api.balance(wallet));
    if (userId) setDests(await api.listDestinations(userId).catch(() => []));
  };
  useEffect(() => { refresh(); }, [wallet, userId]);

  const addDest = async () => {
    setErr(''); setMsg('');
    try {
      await api.registerDestination(userId, newDest.address, newDest.label);
      setNewDest({ address: '', label: '' });
      await refresh();
    } catch (e: any) { setErr(e.message); }
  };
  const doWithdraw = async () => {
    setErr(''); setMsg('');
    try {
      const r = await api.withdraw(userId, wd.destination, wd.currency, wd.amount);
      setMsg(t('wallet.sent', { tx: r.txHash.slice(0, 10) }));
      await refresh();
    } catch (e: any) { setErr(e.message); }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <section className="panel p-6">
        <h2 className="text-2xl mb-1 inline-flex items-center gap-2"><WalletIcon size={20} className="text-gold" />{t('wallet.title')}</h2>
        <div className="hr-gold !mx-0 !my-4" />
        {!wallet ? (
          <p className="text-cream-dim/60 text-sm">{t('wallet.loading')}</p>
        ) : (
          <>
            <p className="text-xs font-mono break-all text-cream-dim">{wallet}</p>
            <div className="flex gap-6 mt-4">
              {bal.map((b) => (
                <div key={b.code} className="text-sm inline-flex items-center gap-1.5">
                  <Coins size={14} className="text-gold" />
                  <span className="label">{b.code}</span> <span className="text-cream ml-1">{b.balance}</span>
                </div>
              ))}
              {bal.length === 0 && <span className="text-cream-dim/60 text-sm">{t('wallet.noBalances')}</span>}
            </div>
            <button onClick={refresh} className="text-gold hover:text-gold-soft text-xs mt-3 transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
          </>
        )}
      </section>

      {wallet && (
        <>
          <section className="panel p-6">
            <h3 className="text-lg mb-3">{t('wallet.destinations')} <span className="text-cream-dim text-sm">{t('wallet.allowlist')}</span></h3>
            <ul className="text-sm mb-4 space-y-1">
              {dests.map((d) => (
                <li key={d.address} className="font-mono text-xs text-cream-dim inline-flex items-center gap-1">
                  {d.address} {d.label && <span className="text-cream-dim/60">({d.label})</span>} {d.verified ? <CheckCircle2 size={13} className="text-emerald-700 dark:text-emerald-300" /> : <Clock size={13} className="text-gold" />}
                </li>
              ))}
              {dests.length === 0 && <li className="text-cream-dim/60">{t('wallet.noDestinations')}</li>}
            </ul>
            <div className="flex gap-2">
              <input className="field flex-1 font-mono" placeholder={t('wallet.addressPlaceholder')} value={newDest.address} onChange={(e) => setNewDest({ ...newDest, address: e.target.value })} />
              <input className="field w-32" placeholder={t('wallet.labelPlaceholder')} value={newDest.label} onChange={(e) => setNewDest({ ...newDest, label: e.target.value })} />
              <button onClick={addDest} className="btn whitespace-nowrap inline-flex items-center gap-1.5"><ShieldPlus size={14} />{t('wallet.add')}</button>
            </div>
          </section>

          <section className="panel p-6">
            <h3 className="text-lg mb-3">{t('wallet.withdraw')}</h3>
            <div className="flex gap-3 items-end">
              <label className="flex-1">
                <span className="label block mb-1.5">{t('wallet.to')}</span>
                <select className="field font-mono text-xs" value={wd.destination} onChange={(e) => setWd({ ...wd, destination: e.target.value })}>
                  <option value="">{t('wallet.selectRegistered')}</option>
                  {dests.filter((d) => d.verified).map((d) => <option key={d.address} value={d.address}>{d.label || d.address.slice(0, 12)}…</option>)}
                </select>
              </label>
              <label>
                <span className="label block mb-1.5">{t('wallet.asset')}</span>
                <select className="field" value={wd.currency} onChange={(e) => setWd({ ...wd, currency: e.target.value as Currency })}>
                  <option>USDC</option><option>EURC</option>
                </select>
              </label>
              <label>
                <span className="label block mb-1.5">{t('wallet.amount')}</span>
                <input className="field w-28" value={wd.amount} onChange={(e) => setWd({ ...wd, amount: e.target.value })} />
              </label>
              <button onClick={doWithdraw} disabled={!wd.destination} className="btn-gold inline-flex items-center gap-1.5"><Send size={14} />{t('wallet.send')}</button>
            </div>
          </section>
        </>
      )}

      {msg && <p className="text-emerald-700 dark:text-emerald-300 text-sm">{msg}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </div>
  );
}
