import { useState, useEffect } from 'react';
import { api } from './api';
import type { BankTransferRequest } from './api';
import { useTranslation } from 'react-i18next';
import { StatusPill, bankTransferStatusTone } from './components/StatusPill';
import { TableSkeleton } from './components/Loading';
import { RefreshCw, Inbox, CheckCircle2, XCircle } from 'lucide-react';
import { Spinner } from './components/Loading';
import { PromptDialog } from './components/Modal';
import { useToast } from './toast';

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

  const pending = rows.filter((r) => r.status === 'PENDING');
  const resolved = rows.filter((r) => r.status !== 'PENDING');

  return (
    <div className="space-y-6">
      <section className="panel p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-2xl">{t('bankTransfers.heading')}</h2>
            <p className="text-cream-dim text-sm mt-1">{t('bankTransfers.subtitle')}</p>
          </div>
          <button onClick={load} className="text-gold hover:text-gold-soft text-xs transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
        </div>
        <div className="hr-gold !mx-0 !my-4" />

        {loading && rows.length === 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[640px]"><TableSkeleton rows={3} cols={6} /></table>
          </div>
        ) : pending.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-cream-dim/60">
            <Inbox size={26} strokeWidth={1.5} />
            <p className="text-sm">{t('bankTransfers.noPending')}</p>
          </div>
        ) : (
          <>
          <div className="overflow-x-auto hidden sm:block">
            <table className="w-full text-sm min-w-[720px]">
              <thead>
                <tr className="border-y border-ink-600">
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.reference')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.requester')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.deal')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.amount')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.note')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.submitted')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {pending.map((r) => (
                  <tr key={r.id} className="border-b border-ink-600/50 hover:bg-ink-700/40 transition-colors">
                    <td className="py-3 font-mono text-xs text-gold">{r.reference}</td>
                    <td className="text-cream">{r.requesterName}</td>
                    <td className="text-cream-dim text-xs">
                      {r.dealReference ? (
                        <span className="inline-flex items-center gap-1">
                          <span className="font-mono">{r.dealReference}</span>
                          <StatusPill label={r.direction === 'PAYOUT' ? t('bankTransfers.payout') : t('bankTransfers.deposit')}
                            tone={r.direction === 'PAYOUT' ? 'steel' : 'gold'} />
                        </span>
                      ) : (
                        <span className="text-cream-dim/50">{t('bankTransfers.accountTopUp')}</span>
                      )}
                    </td>
                    <td>
                      {r.direction === 'PAYOUT' ? (
                        <span className="text-cream">{r.amount} {r.currency}</span>
                      ) : (
                        <>
                          <input className="field w-28 text-xs" value={amountDrafts[r.id] ?? r.amount}
                            onChange={(e) => setAmountDrafts((d) => ({ ...d, [r.id]: e.target.value }))} />
                          <span className="text-cream-dim text-xs ml-1">{r.currency}</span>
                        </>
                      )}
                    </td>
                    <td className="text-cream-dim text-xs max-w-[160px] truncate" title={r.note ?? ''}>{r.note || '—'}</td>
                    <td className="text-cream-dim/70 text-xs">{new Date(r.createdAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')}</td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button onClick={() => confirm(r)} disabled={!!busy} className="btn-gold !py-1 !px-2 text-xs mr-2 inline-flex items-center gap-1">
                        {busy === r.id ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
                        {r.direction === 'PAYOUT' ? t('bankTransfers.markWired') : t('bankTransfers.confirm')}
                      </button>
                      <button onClick={() => setRejecting(r)} disabled={!!busy}
                        className="btn !py-1 !px-2 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300 inline-flex items-center gap-1">
                        <XCircle size={12} />{t('bankTransfers.reject')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="space-y-2 sm:hidden">
            {pending.map((r) => (
              <div key={r.id} className="panel-flat p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-gold">{r.reference}</span>
                  <span className="text-cream-dim/70 text-xs">{new Date(r.createdAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')}</span>
                </div>
                <div className="text-cream text-sm mt-1">{r.requesterName}</div>
                <div className="text-cream-dim text-xs mt-0.5">
                  {r.dealReference ? (
                    <span className="inline-flex items-center gap-1">
                      <span className="font-mono">{r.dealReference}</span>
                      <StatusPill label={r.direction === 'PAYOUT' ? t('bankTransfers.payout') : t('bankTransfers.deposit')}
                        tone={r.direction === 'PAYOUT' ? 'steel' : 'gold'} />
                    </span>
                  ) : t('bankTransfers.accountTopUp')}
                </div>
                <div className="mt-2">
                  {r.direction === 'PAYOUT' ? (
                    <span className="text-cream text-sm">{r.amount} {r.currency}</span>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input className="field w-28 text-xs" value={amountDrafts[r.id] ?? r.amount}
                        onChange={(e) => setAmountDrafts((d) => ({ ...d, [r.id]: e.target.value }))} />
                      <span className="text-cream-dim text-xs">{r.currency}</span>
                    </div>
                  )}
                </div>
                {r.note && <div className="text-cream-dim text-xs mt-1.5">{r.note}</div>}
                <div className="flex items-center gap-2 mt-3">
                  <button onClick={() => confirm(r)} disabled={!!busy} className="btn-gold !py-1 !px-2 text-xs inline-flex items-center gap-1">
                    {busy === r.id ? <Spinner size={12} /> : <CheckCircle2 size={12} />}
                    {r.direction === 'PAYOUT' ? t('bankTransfers.markWired') : t('bankTransfers.confirm')}
                  </button>
                  <button onClick={() => setRejecting(r)} disabled={!!busy}
                    className="btn !py-1 !px-2 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300 inline-flex items-center gap-1">
                    <XCircle size={12} />{t('bankTransfers.reject')}
                  </button>
                </div>
              </div>
            ))}
          </div>
          </>
        )}
        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
      </section>

      {resolved.length > 0 && (
        <section className="panel p-6">
          <h3 className="text-lg mb-4">{t('bankTransfers.history')}</h3>
          <div className="overflow-x-auto hidden sm:block">
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="border-y border-ink-600">
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.reference')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.requester')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.deal')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.amount')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.status')}</th>
                  <th className="label text-left py-3 font-normal">{t('bankTransfers.reviewedBy')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {resolved.map((r) => (
                  <tr key={r.id} className="border-b border-ink-600/50">
                    <td className="py-3 font-mono text-xs text-cream-dim">{r.reference}</td>
                    <td className="text-cream">{r.requesterName}</td>
                    <td className="text-cream-dim text-xs font-mono">{r.dealReference ?? '—'}</td>
                    <td className="text-cream">{r.amount} {r.currency}</td>
                    <td><StatusPill label={r.status} tone={bankTransferStatusTone(r.status)} /></td>
                    <td className="text-cream-dim text-xs">{r.reviewedBy ?? '—'}</td>
                    <td className="py-3 text-right">
                      {r.mintTxHash && (
                        <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer"
                          href={`https://stellar.expert/explorer/testnet/tx/${r.mintTxHash}`}>{t('dealDetail.tx')}</a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="space-y-2 sm:hidden">
            {resolved.map((r) => (
              <div key={r.id} className="panel-flat p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-cream-dim">{r.reference}</span>
                  <StatusPill label={r.status} tone={bankTransferStatusTone(r.status)} />
                </div>
                <div className="text-cream text-sm mt-1">{r.requesterName}</div>
                <div className="text-cream-dim text-xs mt-0.5 font-mono">{r.dealReference ?? '—'}</div>
                <div className="flex items-center justify-between mt-1.5">
                  <span className="text-cream text-sm">{r.amount} {r.currency}</span>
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
