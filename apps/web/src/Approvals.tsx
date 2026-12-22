import { useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { StatusPill, proposalKindTone, proposalKindLabel } from './components/StatusPill';
import { CheckCircle2, GitPullRequest } from 'lucide-react';
import { Spinner } from './components/Loading';
import { RefreshCw, Inbox } from 'lucide-react';
import { PageHeader } from './components/PageHeader';
import { fmtAmount } from './format';
import { usePolling } from './usePolling';

// Mirrors EXPECTED_APPROVERS in DealDetail.tsx: Delubac custodies fiat and no
// longer votes, so releases and finalisations are SettlX plus the buyer.
// Refunds still take Delubac — see approvers.ts for why the buyer must not
// approve the return of their own escrowed funds.
const EXPECTED_APPROVERS: Record<string, readonly string[]> = {
  RELEASE: ['BUYER', 'SELLER', 'SETTLX'],
  REFUND: ['BUYER', 'SELLER', 'SETTLX'],
  FINALISE: ['BUYER', 'SETTLX'],
};
// Expected, plus anyone who actually signed and is not expected: proposals
// raised before the change carry a real DELUBAC approval, and dropping it from
// the display would misreport what happened.
const chipsFor = (kind: string, signed: Set<string>) => {
  const expected = EXPECTED_APPROVERS[kind] ?? ['BUYER', 'SELLER', 'SETTLX'];
  return [...expected, ...[...signed].filter((a) => !expected.includes(a))];
};

type Kind = 'RELEASE' | 'REFUND' | 'FINALISE';

type Row = {
  dealId: string; reference?: string; kind: Kind; state?: string; privacy?: string;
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
  usePolling(load, 30_000);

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
    <div>
      <PageHeader
        title={t('approvals.consoleTitle')}
        subtitle={t('approvals.subtitle')}
        action={
          <div className="flex items-center gap-2">
            <span className="label">{t('approvals.signedInAs')}</span>
            <span className="px-2.5 py-0.5 rounded-full border border-gold/40 text-gold text-[11px] tracking-wide">
              {me ?? '—'}
            </span>
          </div>
        }
      />
      <section className="panel p-6">
        {loading && rows.length === 0 ? (
          <div className="space-y-2.5">
            {Array.from({ length: 3 }).map((_, i) => <div key={i} className="panel-flat h-20 animate-pulse" />)}
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <Inbox size={28} strokeWidth={1.5} />
            <p>{t('approvals.noProposals')}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {[...rows].sort((a, b) => {
              const unsigned = (r: Row) => (me ? !new Set(r.approvals.map((x) => x.approver)).has(me) : false);
              return Number(unsigned(b)) - Number(unsigned(a));
            }).map((row) => {
              const signedBy = new Set(row.approvals.map((a) => a.approver));
              const iSigned = me ? signedBy.has(me) : true; // disable if we can't tell who we are
              const key = row.dealId + row.kind;
              return (
                <div key={key} className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 rounded-2xl transition-colors ${
                  iSigned ? 'bg-ink-900/40 border border-ink-600/60' : 'bg-gold/[0.06] border-2 border-gold/50'
                }`} style={iSigned ? undefined : { boxShadow: 'var(--shadow-gold)' }}>
                  <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                    <span className="w-11 h-11 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                      <GitPullRequest size={17} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-cream-dim">{row.reference ?? row.dealId.slice(0, 8)}</span>
                        <StatusPill label={proposalKindLabel(t, row.kind)} tone={proposalKindTone(row.kind)} />
                        {row.privacy === 'SECURE' && <StatusPill label={t('modes.mode.SECURE')} tone="gold" />}
                      </div>
                      <div className="text-cream text-sm mt-1">{row.totalAmount ? fmtAmount(row.totalAmount, row.fundingCurrency) : '—'} {row.fundingCurrency}→{row.payoutCurrency}</div>
                      <div className="flex gap-1.5 mt-1.5">
                        {chipsFor(row.kind, signedBy).map((a) => (
                          <span key={a} className={`px-2 py-0.5 rounded-full border text-[10px] tracking-wide inline-flex items-center gap-1 ${
                            signedBy.has(a) ? 'border-emerald-600/50 text-emerald-700 dark:border-emerald-400/40 dark:text-emerald-300' : 'border-ink-600 text-cream-dim/50'
                          }`}>{signedBy.has(a) && <CheckCircle2 size={11} />}{a}</span>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-4 shrink-0 sm:justify-end">
                    <button onClick={() => onOpen(row.dealId)} className="text-gold hover:text-gold-soft text-sm transition-colors">{t('common.open')}</button>
                    <button
                      onClick={() => cosign(row)}
                      disabled={!!busy || iSigned}
                      className="btn-gold text-sm"
                      title={iSigned ? t('approvals.alreadySignedTitle', { me }) : ''}>
                      {busy === key ? <Spinner size={13} /> : iSigned ? t('approvals.meSigned', { me }) : t('approvals.cosignAs', { me })}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {msg && <p className="text-emerald-700 dark:text-emerald-300 text-sm mt-4">{msg}</p>}
        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
        <button onClick={load} className="text-gold hover:text-gold-soft text-xs mt-4 transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
      </section>
    </div>
  );
}
