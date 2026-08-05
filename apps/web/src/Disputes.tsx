import { useEffect, useState } from 'react';
import { api } from './api';
import { useTranslation } from 'react-i18next';
import { TableSkeleton } from './components/Loading';
import { RefreshCw, ShieldCheck } from 'lucide-react';

type Row = {
  milestoneId: string; dealId: string; seq: number; title: string;
  disputeReason: string | null; disputedAt: string | null; trancheAmount: string | null;
  reference: string; buyerId: string; sellerId: string; totalAmount: string; fundingCurrency: string;
};

function ageLabel(iso: string | null, t: (k: string, o?: any) => string): string {
  if (!iso) return '—';
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400_000);
  return days <= 0 ? t('disputes.today') : t('disputes.daysAgo', { days });
}

export function Disputes({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[]>([]);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = () => api.listDisputes().then(setRows).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  return (
    <div className="space-y-6">
      <section className="panel p-6">
        <h2 className="text-2xl mb-1">{t('disputes.heading')}</h2>
        <p className="text-cream-dim text-sm">{t('disputes.subtitle')}</p>
        <div className="hr-gold !mx-0 !my-4" />

        {loading && rows.length === 0 ? (
          <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]"><TableSkeleton rows={3} cols={6} /></table>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <ShieldCheck size={28} strokeWidth={1.5} className="text-emerald-700 dark:text-emerald-400" />
            <p>{t('disputes.none')}</p>
          </div>
        ) : (
          <>
          <div className="overflow-x-auto hidden sm:block">
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="border-y border-ink-600">
                <th className="label text-left py-3 font-normal">{t('disputes.reference')}</th>
                <th className="label text-left py-3 font-normal">{t('disputes.milestone')}</th>
                <th className="label text-left py-3 font-normal">{t('disputes.reason')}</th>
                <th className="label text-left py-3 font-normal">{t('disputes.age')}</th>
                <th className="label text-left py-3 font-normal">{t('disputes.amount')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.milestoneId} className="border-b border-ink-600/50 hover:bg-ink-700/40 transition-colors">
                  <td className="py-3 font-mono text-xs text-cream-dim">{r.reference}</td>
                  <td className="text-cream">#{r.seq} {r.title}</td>
                  <td className="text-cream-dim max-w-xs truncate" title={r.disputeReason ?? ''}>{r.disputeReason || '—'}</td>
                  <td className="text-cream-dim/70 text-xs">{ageLabel(r.disputedAt, t)}</td>
                  <td className="text-cream">{r.trancheAmount ?? r.totalAmount} {r.fundingCurrency}</td>
                  <td className="py-3 text-right">
                    <button onClick={() => onOpen(r.dealId)} className="text-gold hover:text-gold-soft transition-colors">{t('common.open')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>

          <div className="space-y-2 sm:hidden">
            {rows.map((r) => (
              <button key={r.milestoneId} onClick={() => onOpen(r.dealId)}
                className="panel-flat p-3 w-full text-left hover:border-gold/40 transition-colors">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-cream-dim">{r.reference}</span>
                  <span className="text-cream-dim/70 text-xs">{ageLabel(r.disputedAt, t)}</span>
                </div>
                <div className="text-cream text-sm mt-1">#{r.seq} {r.title}</div>
                <div className="text-cream-dim text-xs mt-0.5 truncate">{r.disputeReason || '—'}</div>
                <div className="text-cream text-sm mt-1.5">{r.trancheAmount ?? r.totalAmount} {r.fundingCurrency}</div>
              </button>
            ))}
          </div>
          </>
        )}

        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
        <button onClick={load} className="text-gold hover:text-gold-soft text-xs mt-4 transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
      </section>
    </div>
  );
}
