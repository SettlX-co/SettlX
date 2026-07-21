import { useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';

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

  const load = () => api.openProposals().then(setRows).catch((e) => setErr(e.message));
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

  const badgeCls = (kind: Kind) =>
    kind === 'RELEASE' ? 'border-gold/40 text-gold'
    : kind === 'REFUND' ? 'border-red-500/40 text-red-300'
    : 'border-steel/50 text-steel'; // FINALISE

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

        {rows.length === 0 ? (
          <p className="text-cream-dim/60">{t('approvals.noProposals')}</p>
        ) : (
          <table className="w-full text-sm">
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
                    <td>
                      <span className={`inline-block px-2.5 py-0.5 rounded-full border text-[11px] tracking-wide ${badgeCls(row.kind)}`}>
                        {row.kind}
                      </span>
                    </td>
                    <td className="text-cream">{row.totalAmount} {row.fundingCurrency}→{row.payoutCurrency}</td>
                    <td>
                      <div className="flex gap-1.5">
                        {APPROVERS.map((a) => (
                          <span key={a} className={`px-2 py-0.5 rounded-full border text-[10px] tracking-wide ${
                            signedBy.has(a) ? 'border-emerald-400/40 text-emerald-300' : 'border-ink-600 text-cream-dim/50'
                          }`}>{signedBy.has(a) ? '✓ ' : ''}{a}</span>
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
                        {busy === key ? '…' : iSigned ? t('approvals.meSigned', { me }) : t('approvals.cosignAs', { me })}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {msg && <p className="text-emerald-300 text-sm mt-4">{msg}</p>}
        {err && <p className="text-red-400 text-sm mt-4">{err}</p>}
        <button onClick={load} className="text-gold hover:text-gold-soft text-xs mt-4 transition-colors">{t('common.refresh')}</button>
      </section>
    </div>
  );
}
