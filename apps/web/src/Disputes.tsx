import { useEffect, useState } from 'react';
import { api } from './api';
import { useTranslation } from 'react-i18next';
import { RefreshCw, ShieldCheck, AlertTriangle } from 'lucide-react';
import { PageHeader } from './components/PageHeader';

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
    <div>
      <PageHeader title={t('disputes.heading')} subtitle={t('disputes.subtitle')} />
      <section className="panel !rounded-2xl p-6">
        {loading && rows.length === 0 ? (
          <div className="space-y-2.5">
            {Array.from({ length: 3 }).map((_, i) => <div key={i} className="panel-flat h-20 animate-pulse" />)}
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <ShieldCheck size={28} strokeWidth={1.5} className="text-emerald-700 dark:text-emerald-400" />
            <p>{t('disputes.none')}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {rows.map((r) => (
              <button key={r.milestoneId} onClick={() => onOpen(r.dealId)}
                className="flex items-center justify-between gap-4 p-4 sm:p-5 w-full text-left bg-ink-900/40 border border-ink-600/60 rounded-2xl hover:border-gold/30 hover:shadow-md transition-all duration-200">
                <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                  <span className="w-11 h-11 rounded-full bg-red-500/10 text-red-500 flex items-center justify-center shrink-0">
                    <AlertTriangle size={17} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-cream-dim">{r.reference}</span>
                      <span className="text-cream-dim/60 text-xs">{ageLabel(r.disputedAt, t)}</span>
                    </div>
                    <div className="text-cream text-sm mt-1">#{r.seq} {r.title}</div>
                    <div className="text-cream-dim text-xs mt-0.5 truncate max-w-xs" title={r.disputeReason ?? ''}>{r.disputeReason || '—'}</div>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-lg font-bold text-cream">{r.trancheAmount ?? r.totalAmount} <span className="text-sm font-normal text-cream-dim">{r.fundingCurrency}</span></div>
                </div>
              </button>
            ))}
          </div>
        )}

        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
        <button onClick={load} className="text-gold hover:text-gold-soft text-xs mt-4 transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
      </section>
    </div>
  );
}
