import { useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { StatusPill, proposalKindTone } from './components/StatusPill';
import { CheckCircle2 } from 'lucide-react';
import { Spinner, TableSkeleton } from './components/Loading';
import { RefreshCw, Inbox } from 'lucide-react';

const APPROVERS = ['SETTLX', 'DELUBAC'] as const;

type Kind = 'RELEASE' | 'REFUND' | 'FINALISE';

type Row = {
  dealId: string; reference?: string; kind: Kind; state?: string;
  totalAmount?: string; fundingCurrency?: string; payoutCurrency?: string;
  approvals: Array<{ approver: string; at: string }>; threshold: number; signaturesCollected: number;
};

export function Approvals({ onOpen }: { onOpen: (id: string) => void }) {
  const { session } = useSession();
  const { t } = useTranslation();
  const me = session?.institution; // 'SETTLX' | 'DELUBAC'

  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = () => api.openProposals().then(setRows).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  const cosignFn: Record<Kind, (id: string) => Promise<any>> = {
    RELEASE: api.cosignRelease,
    REFUND: api.cosignRefund,
    FINALISE: api.cosignFinalise,
  };

  const cosign = async (row: Row) => {
    setBusy(row.dealId + row.kind); setMsg(''); setErr('');
    try {
      const r: any = await cosignFn[row.kind](row.dealId);
      const ref = row.reference ?? row.dealId.slice(0, 8);
      setMsg(r.status === 'EXECUTED'
        ? t('approvals.executed', { kind: row.kind, ref, tx: r.txHash ? ` · tx ${String(r.txHash).slice(0, 10)}…` : '' })
        : t('approvals.cosigned', { collected: r.signaturesCollected, threshold: r.threshold }));
      await load();
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(''); }
  };

  return (
    <div className="space-y-6">
      <section className="panel p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-2xl">{t('approvals.consoleTitle')}</h2>
            <p className="text-cream-dim text-sm mt-1">{t('approvals.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="label">{t('approvals.signedInAs')}</span>
            <span className="px-2.5 py-0.5 rounded-full border border-gold/40 text-gold text-[11px] tracking-wide">
              {me ?? '—'}
            </span>
          </div>
        </div>
        <div className="hr-gold !mx-0 !my-4" />

        {loading && rows.length === 0 ? (
          <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]"><TableSkeleton rows={3} cols={5} /></table>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <Inbox size={28} strokeWidth={1.5} />
            <p>{t('approvals.noProposals')}</p>
          </div>
        ) : (
          <>
          <div className="overflow-x-auto hidden sm:block">
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="border-y border-ink-600">
                <th className="label text-left py-3 font-normal">{t('approvals.reference')}</th>
                <th className="label text-left py-3 font-normal">{t('approvals.action')}</th>
                <th className="label text-left py-3 font-normal">{t('approvals.amount')}</th>
                <th className="label text-left py-3 font-normal">{t('approvals.signatures')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const signedBy = new Set(row.approvals.map((a) => a.approver));
                const iSigned = me ? signedBy.has(me) : true; // disable if we can't tell who we are
                const key = row.dealId + row.kind;
                return (
                  <tr key={key} className="border-b border-ink-600/50 hover:bg-ink-700/40 transition-colors">
                    <td className="py-3 font-mono text-xs text-cream-dim">{row.reference ?? row.dealId.slice(0, 8)}</td>
                    <td><StatusPill label={row.kind} tone={proposalKindTone(row.kind)} /></td>
                    <td className="text-cream">{row.totalAmount} {row.fundingCurrency}→{row.payoutCurrency}</td>
                    <td>
                      <div className="flex gap-1.5">
                        {APPROVERS.map((a) => (
                          <span key={a} className={`px-2 py-0.5 rounded-full border text-[10px] tracking-wide inline-flex items-center gap-1 ${
                            signedBy.has(a) ? 'border-emerald-600/50 text-emerald-700 dark:border-emerald-400/40 dark:text-emerald-300' : 'border-ink-600 text-cream-dim/50'
                          }`}>{signedBy.has(a) && <CheckCircle2 size={11} />}{a}</span>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button onClick={() => onOpen(row.dealId)} className="text-gold hover:text-gold-soft mr-4 transition-colors">{t('common.open')}</button>
                      <button
                        onClick={() => cosign(row)}
                        disabled={!!busy || iSigned}
                        className="btn-gold"
                        title={iSigned ? t('approvals.alreadySignedTitle', { me }) : ''}>
                        {busy === key ? <Spinner size={13} /> : iSigned ? t('approvals.meSigned', { me }) : t('approvals.cosignAs', { me })}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>

          <div className="space-y-2 sm:hidden">
            {rows.map((row) => {
              const signedBy = new Set(row.approvals.map((a) => a.approver));
              const iSigned = me ? signedBy.has(me) : true;
              const key = row.dealId + row.kind;
              return (
                <div key={key} className="panel-flat p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs text-cream-dim">{row.reference ?? row.dealId.slice(0, 8)}</span>
                    <StatusPill label={row.kind} tone={proposalKindTone(row.kind)} />
                  </div>
                  <div className="text-cream text-sm mt-1.5">{row.totalAmount} {row.fundingCurrency}→{row.payoutCurrency}</div>
                  <div className="flex gap-1.5 mt-2">
                    {APPROVERS.map((a) => (
                      <span key={a} className={`px-2 py-0.5 rounded-full border text-[10px] tracking-wide inline-flex items-center gap-1 ${
                        signedBy.has(a) ? 'border-emerald-600/50 text-emerald-700 dark:border-emerald-400/40 dark:text-emerald-300' : 'border-ink-600 text-cream-dim/50'
                      }`}>{signedBy.has(a) && <CheckCircle2 size={11} />}{a}</span>
                    ))}
                  </div>
                  <div className="flex items-center justify-between mt-3">
                    <button onClick={() => onOpen(row.dealId)} className="text-gold hover:text-gold-soft text-sm transition-colors">{t('common.open')}</button>
                    <button
                      onClick={() => cosign(row)}
                      disabled={!!busy || iSigned}
                      className="btn-gold !py-1 !px-3 text-xs"
                      title={iSigned ? t('approvals.alreadySignedTitle', { me }) : ''}>
                      {busy === key ? <Spinner size={13} /> : iSigned ? t('approvals.meSigned', { me }) : t('approvals.cosignAs', { me })}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          </>
        )}

        {msg && <p className="text-emerald-700 dark:text-emerald-300 text-sm mt-4">{msg}</p>}
        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
        <button onClick={load} className="text-gold hover:text-gold-soft text-xs mt-4 transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
      </section>
    </div>
  );
}
