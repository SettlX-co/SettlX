import { useState, useEffect } from 'react';
import { api } from './api';
import type { BankTransferRequest } from './api';
import { useTranslation } from 'react-i18next';
import { StatusPill, bankTransferStatusTone, bankTransferStatusLabel } from './components/StatusPill';
import { RefreshCw, Inbox, CheckCircle2, XCircle, Landmark } from 'lucide-react';
import { Spinner } from './components/Loading';
import { PromptDialog } from './components/Modal';
import { useToast } from './toast';
import { PageHeader } from './components/PageHeader';
import { fmtMoney } from './format';

type Row = BankTransferRequest & { requesterName: string };

export function BankTransfers() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [amountDrafts, setAmountDrafts] = useState<Record<string, string>>({});
  const [rejecting, setRejecting] = useState<Row | null>(null);

  const load = () => api.listBankTransfers().then(setRows).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  const confirm = async (r: Row) => {
    setBusy(r.id); setErr('');
    try {
      await api.confirmBankTransfer(r.id, amountDrafts[r.id] || r.amount);
      toast.success(t('bankTransfers.confirmedToast', { reference: r.reference }));
      await load();
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); }
  };
  const reject = async (reason: string) => {
    if (!rejecting) return;
    setBusy(rejecting.id); setErr('');
    try {
      await api.rejectBankTransfer(rejecting.id, reason);
      toast.success(t('bankTransfers.rejectedToast', { reference: rejecting.reference }));
      await load();
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); setRejecting(null); }
  };

  const pending = rows.filter((r) => r.status === 'PENDING')
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const resolved = rows.filter((r) => r.status !== 'PENDING');
  const STALE_HOURS = 24;
  const isStale = (r: Row) => (Date.now() - new Date(r.createdAt).getTime()) / 3_600_000 >= STALE_HOURS;

  return (
    <div>
      <PageHeader
        title={t('bankTransfers.heading')}
        subtitle={t('bankTransfers.subtitle')}
        action={
          <button onClick={load} className="btn text-sm inline-flex items-center gap-2">
            <RefreshCw size={14} />{t('common.refresh')}
          </button>
        }
      />
      <div className="space-y-6">
      <section className="panel p-6">
        {loading && rows.length === 0 ? (
          <div className="space-y-2.5">
            {Array.from({ length: 3 }).map((_, i) => <div key={i} className="panel-flat h-24 animate-pulse" />)}
          </div>
        ) : pending.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-cream-dim/60">
            <Inbox size={26} strokeWidth={1.5} />
            <p className="text-sm">{t('bankTransfers.noPending')}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {pending.map((r) => {
              const stale = isStale(r);
              return (
              <div key={r.id} className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 rounded-2xl transition-colors ${
                stale ? 'bg-red-500/[0.06] border-2 border-red-500/40' : 'bg-ink-900/40 border border-ink-600/60'
              }`}>
                <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                  <span className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 ${stale ? 'bg-red-500/10 text-red-500' : 'bg-gold/10 text-gold'}`}>
                    <Landmark size={17} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-gold">{r.reference}</span>
                      <span className="text-cream-dim/60 text-xs">{new Date(r.createdAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')}</span>
                      {stale && (
                        <span className="inline-flex items-center gap-1 bg-red-500 text-white text-[10px] font-semibold rounded-full px-2 py-0.5">
                          {t('disputes.stale')}
                        </span>
                      )}
                    </div>
                    <div className="text-cream text-sm mt-1">{r.requesterName}</div>
                    <div className="text-cream-dim text-xs mt-0.5">
                      {r.dealReference ? (
                        <span className="inline-flex items-center gap-1">
                          <span className="font-mono">{r.dealReference}</span>
                          <StatusPill label={r.direction === 'PAYOUT' ? t('bankTransfers.payout') : t('bankTransfers.deposit')}
                            tone={r.direction === 'PAYOUT' ? 'steel' : 'gold'} />
                        </span>
                      ) : (
                        <span className="text-cream-dim/50">{t('bankTransfers.accountTopUp')}</span>
                      )}
                    </div>
                    {r.note && <div className="text-cream-dim text-xs mt-1">{r.note}</div>}
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0 sm:justify-end">
                  {r.direction === 'PAYOUT' ? (
                    <span className="text-cream text-sm font-medium">{fmtMoney(r.amount)} {r.currency}</span>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input className="field w-24 text-xs" value={amountDrafts[r.id] ?? r.amount}
                        onChange={(e) => setAmountDrafts((d) => ({ ...d, [r.id]: e.target.value }))} />
                      <span className="text-cream-dim text-xs">{r.currency}</span>
                    </div>
                  )}
                  <button onClick={() => confirm(r)} disabled={!!busy} className="btn-gold !py-1.5 !px-3 text-xs inline-flex items-center gap-1 whitespace-nowrap">
                    {busy === r.id ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
                    {r.direction === 'PAYOUT' ? t('bankTransfers.markWired') : t('bankTransfers.confirm')}
                  </button>
                  <button onClick={() => setRejecting(r)} disabled={!!busy}
                    className="btn !py-1.5 !px-3 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300 inline-flex items-center gap-1">
                    <XCircle size={12} />{t('bankTransfers.reject')}
                  </button>
                </div>
              </div>
              );
            })}
          </div>
        )}
        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
      </section>

      {resolved.length > 0 && (
        <section className="panel p-6">
          <h3 className="text-lg mb-4">{t('bankTransfers.history')}</h3>
          <div className="space-y-2">
            {resolved.map((r) => (
              <div key={r.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 panel-flat p-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-cream-dim">{r.reference}</span>
                    <StatusPill label={bankTransferStatusLabel(t, r.status)} tone={bankTransferStatusTone(r.status)} />
                  </div>
                  <div className="text-cream text-sm mt-1">{r.requesterName}</div>
                  <div className="text-cream-dim text-xs mt-0.5 font-mono">{r.dealReference ?? '—'}</div>
                </div>
                <div className="flex items-center gap-3 shrink-0 sm:justify-end">
                  <span className="text-cream text-sm">{fmtMoney(r.amount)} {r.currency}</span>
                  <span className="text-cream-dim/60 text-xs">{r.reviewedBy ?? '—'}</span>
                  {r.mintTxHash && (
                    <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer"
                      href={`https://stellar.expert/explorer/testnet/tx/${r.mintTxHash}`}>{t('dealDetail.tx')}</a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      </div>

      {rejecting && (
        <PromptDialog
          title={t('bankTransfers.reject')}
          hint={t('bankTransfers.rejectPrompt')}
          confirmLabel={t('bankTransfers.reject')}
          busy={busy === rejecting.id}
          onSubmit={reject}
          onCancel={() => setRejecting(null)}
        />
      )}
    </div>
  );
}
