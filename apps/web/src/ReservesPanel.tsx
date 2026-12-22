import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import type { RailReserves } from './api';
import { fmtMoney } from './format';
import { Spinner } from './components/Loading';
import { railLabel } from './rail-names';
import { BtcReserve } from './BtcReserves';

/**
 * Where each rail's reserves sit, for operators.
 *
 * The hot wallet against its target (5% of the rail's reserves, at most
 * 500,000), every vault against its 500,000 cap with its status and age, the
 * transfers between them and when each may run, and the check that what is
 * held covers everything minted and everything owed. Money in vaults SettlX
 * cannot move (quarantined, or keys that are not SettlX's) is shown as at risk,
 * never as held, with what must be made good. A Bitcoin network has no vault
 * and is in BTC: it has its own entry (BtcReserves.tsx).
 */
export function ReservesPanel() {
  const { t } = useTranslation();
  const [data, setData] = useState<RailReserves[] | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  const load = () => api.railReserves().then(setData).catch((e) => setErr(e?.body?.error ?? e.message));
  useEffect(() => { void load(); const h = setInterval(load, 15_000); return () => clearInterval(h); }, []);

  const rotate = async (network: string) => {
    setBusy(network);
    setErr('');
    try { await api.rotateReserves(network); await load(); }
    catch (e: any) { setErr(e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };

  const ago = (d: string) => {
    const days = (Date.now() - new Date(d).getTime()) / 86_400_000;
    return days < 1 ? t('reserves.hours', { n: Math.max(0, Math.round(days * 24)) }) : t('reserves.days', { n: Math.floor(days) });
  };
  const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

  if (!data) return err ? <p className="text-red-600 dark:text-red-400 text-sm">{err}</p> : null;
  return (
    <section className="space-y-4 mt-6">
      <h2 className="text-lg">{t('reserves.heading')}</h2>
      <p className="text-cream-dim text-sm">{t('reserves.subtitle')}</p>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {data.map((r) => r.currency === 'BTC' ? <BtcReserve key={r.network} r={r} /> : (
        <div key={r.network} className="panel p-5 space-y-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">{railLabel(r.network)}</h3>
            <span className={r.covered ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}>
              {r.covered ? t('reserves.covered', { held: fmtMoney(r.held), owed: fmtMoney(String(Number(r.backing) + Number(r.owed))) })
                : t('reserves.notCovered', { held: fmtMoney(r.held), owed: fmtMoney(String(Number(r.backing) + Number(r.owed))) })}
            </span>
          </div>
          {(Number(r.atRisk) > 0 || Number(r.shortfall) > 0) && (
            <p className="text-red-600 dark:text-red-400">
              {Number(r.atRisk) > 0 && t('reserves.atRisk', { amount: fmtMoney(r.atRisk) })}
              {Number(r.atRisk) > 0 && Number(r.shortfall) > 0 && ' '}
              {Number(r.shortfall) > 0 && t('reserves.toMakeGood', { amount: fmtMoney(r.shortfall) })}
            </p>
          )}
          <p>
            {t('reserves.hot', { balance: fmtMoney(r.hot.balance), target: fmtMoney(r.hot.target) })}{' '}
            <span className="font-mono text-xs text-cream-dim" title={r.hot.address}>{short(r.hot.address)}</span>
            {Number(r.inflow) > 0 && <> · {t('reserves.inflow', { amount: fmtMoney(r.inflow) })}</>}
            {Number(r.reserved ?? 0) > 0 && <> · {t('reserves.reservedPublic', { amount: fmtMoney(r.reserved!) })}</>}
          </p>
          <table className="w-full text-xs">
            <thead className="text-cream-dim text-left">
              <tr><th className="py-1">{t('reserves.vault')}</th><th>{t('reserves.status')}</th><th className="text-right">{t('reserves.balance', { cap: fmtMoney(r.vaultCap) })}</th><th className="text-right">{t('reserves.age')}</th></tr>
            </thead>
            <tbody>
              {r.vaults.filter((v) => v.status !== 'RETIRED').map((v) => (
                <tr key={v.id} className="border-t border-ink-600/50">
                  <td className="py-1 font-mono" title={v.address}>{short(v.address)}</td>
                  <td>
                    {t(`reserves.state.${v.status}`)}
                    {!v.movable && <span className="text-red-600 dark:text-red-400"> · {t(v.unreadable ? 'reserves.unreadable' : 'reserves.cannotMove')}</span>}
                  </td>
                  <td className="text-right">{fmtMoney(v.balance)}</td>
                  <td className="text-right">{ago(v.activeAt)}</td>
                </tr>
              ))}
              {!r.vaults.some((v) => v.status !== 'RETIRED') && (
                <tr><td colSpan={4} className="py-1 text-cream-dim">{t('reserves.noVaults')}</td></tr>
              )}
            </tbody>
          </table>
          {r.vaults.some((v) => v.status === 'RETIRED') && (
            <p className="text-cream-dim text-xs">{t('reserves.retired', { n: r.vaults.filter((v) => v.status === 'RETIRED').length })}</p>
          )}
          {r.moves.filter((m) => m.status === 'PROPOSED').length > 0 && (
            <ul className="text-xs space-y-0.5">
              {r.moves.filter((m) => m.status === 'PROPOSED').map((m) => (
                <li key={m.id}>{t(`reserves.reason.${m.reason}`)} · {fmtMoney(m.amount)} → <span className="font-mono">{short(m.toAddress)}</span> · {t('reserves.runsAt', { at: new Date(m.readyAt).toLocaleString() })}</li>
              ))}
            </ul>
          )}
          <button className="btn text-sm" disabled={!!busy} onClick={() => rotate(r.network)}>
            {busy === r.network ? <Spinner size={13} /> : t('reserves.rotateNow')}
          </button>
        </div>
      ))}
    </section>
  );
}
