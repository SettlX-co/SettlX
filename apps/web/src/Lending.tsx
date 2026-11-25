import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import type { AdminLoanRow, LendingOverview, LoanStatus } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { bpsOfPercent } from './fee-percent';
import { LOAN_TONE, loanRefusal, moneyOf, positiveAmount, rateOf } from './loan-ui';

const FILTERS: Record<string, LoanStatus[]> = {
  REQUESTED: ['REQUESTED'], OFFERED: ['OFFERED', 'ACCEPTED'], ACTIVE: ['DISBURSED'], OVERDUE: ['OVERDUE'],
  CLOSED: ['REPAID', 'WRITTEN_OFF', 'DECLINED', 'CANCELLED'],
};
type Open = { id: string; kind: 'offer' | 'decline' | 'writeOff' } | null;

/** SettlX's lending desk (deal loans): the lender wallet, what is out and earned, and the loan queue. */
export function Lending({ onOpenDeal }: { onOpenDeal: (id: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [filter, setFilter] = useState('REQUESTED');
  const [rows, setRows] = useState<AdminLoanRow[] | null>(null);
  const [overview, setOverview] = useState<LendingOverview | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [form, setForm] = useState({ principal: '', rate: '', termDays: '', note: '' });
  const [busy, setBusy] = useState('');
  const load = () => {
    api.adminLoans(FILTERS[filter]).then((r) => setRows(r.loans)).catch((e) => toast.error(e.message));
    api.lendingOverview().then(setOverview).catch((e) => toast.error(e.message));
  };
  // A new filter shows its own rows, not the last filter's while they load.
  useEffect(() => { setRows(null); setOpen(null); load(); }, [filter]);

  const act = async (label: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(label);
    try { await fn(); toast.success(ok); setOpen(null); load(); }
    catch (e: any) { toast.error(loanRefusal(e, t) ?? e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };
  const start = (l: AdminLoanRow, kind: NonNullable<Open>['kind']) => {
    setOpen({ id: l.id, kind });
    setForm({ principal: l.principal ?? l.requestedAmount, rate: l.aprBps == null ? '' : String(l.aprBps / 100), termDays: String(l.termDays), note: '' });
  };
  const aprBps = bpsOfPercent(form.rate, 0, 10_000);
  const principal = positiveAmount(form.principal);
  const termOk = /^\d+$/.test(form.termDays) && Number(form.termDays) >= 1;
  const offerOk = aprBps !== null && principal !== null && termOk;
  const money = (v: string | null) => (v == null ? '—' : `${moneyOf(v)} USDC`);
  const outstanding = (s: LoanStatus) => s === 'DISBURSED' || s === 'OVERDUE';

  return (
    <div className="space-y-6">
      <PageHeader title={t('lending.title')} subtitle={t('lending.subtitle')} />
      {overview && (
        <section className="panel p-6 grid gap-4 sm:grid-cols-3">
          <div><span className="label block">{t('lending.lenderBalance')}</span><p>{overview.enabled ? money(overview.lenderBalance) : t('lending.disabled')}</p>
            {overview.lenderAddress && <p className="text-xs text-cream-dim break-all">{overview.lenderAddress}</p>}</div>
          <div><span className="label block">{t('lending.outstanding')}</span><p>{money(overview.outstandingPrincipal)}</p></div>
          <div><span className="label block">{t('lending.interestEarned')}</span><p>{money(overview.interestEarned)}</p></div>
          <div><span className="label block">{t('lending.waiting')}</span><p>{money(overview.acceptedPrincipal)}</p></div>
          <div><span className="label block">{t('lending.excess')}</span><p>{money(overview.depositExcess)}</p></div>
          {overview.devnet && overview.enabled && (
            <div className="flex items-end">
              <button className="btn text-sm" disabled={!!busy}
                onClick={() => act('fund', () => api.devnetFundLender('100000'), t('lending.devnetFunded'))}>
                {busy === 'fund' ? <Spinner size={13} /> : t('lending.devnetFund')}
              </button>
            </div>
          )}
        </section>
      )}

      <div className="flex flex-wrap gap-2">
        {Object.keys(FILTERS).map((f) => (
          <button key={f} className={`btn text-sm ${filter === f ? 'btn-gold' : ''}`} onClick={() => setFilter(f)}>{t(`lending.filter.${f}`)}</button>
        ))}
      </div>

      <section className="panel p-0 overflow-x-auto">
        {rows === null ? <div className="p-6"><Spinner /></div> : rows.length === 0 ? <p className="p-6 text-cream-dim">{t('lending.empty')}</p> : (
          <table className="w-full text-sm">
            <thead><tr className="text-left text-cream-dim">
              {['deal', 'borrower', 'requested', 'offer', 'owed', 'due', 'status'].map((c) => <th key={c} className="p-3">{t(`lending.col.${c}`)}</th>)}
              <th className="p-3" />
            </tr></thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} className="border-t border-white/5 align-top">
                  <td className="p-3"><button className="underline" onClick={() => onOpenDeal(l.dealId)}>{l.dealReference ?? l.dealId.slice(0, 8)}</button></td>
                  <td className="p-3">{l.borrowerName ?? '—'}</td>
                  <td className="p-3">{money(l.requestedAmount)} · {l.termDays} d</td>
                  <td className="p-3">{l.principal ? `${money(l.principal)} · ${rateOf(l.aprBps)}%` : '—'}</td>
                  <td className="p-3">{outstanding(l.status) ? money(l.owed) : '—'}</td>
                  <td className="p-3">{l.dueAt ? new Date(l.dueAt).toLocaleDateString() : '—'}</td>
                  <td className="p-3"><StatusPill label={t(`loans.status.${l.status}`)} tone={LOAN_TONE[l.status]} /></td>
                  <td className="p-3 space-y-2 min-w-[16rem]">
                    <div className="flex flex-wrap gap-2">
                      {(l.status === 'REQUESTED' || l.status === 'OFFERED') && <>
                        <button className="btn-gold text-xs" onClick={() => start(l, 'offer')}>{t('lending.offer')}</button>
                        <button className="btn text-xs" onClick={() => start(l, 'decline')}>{t('lending.decline')}</button>
                      </>}
                      {outstanding(l.status) && (
                        <button className="btn text-xs" onClick={() => start(l, 'writeOff')}>{t('lending.writeOff')}</button>
                      )}
                    </div>
                    {l.note && <p className="text-xs text-cream-dim whitespace-pre-wrap">{l.note}</p>}
                    {open?.id === l.id && open.kind === 'offer' && (
                      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (!offerOk) return;
                        void act('offer', () => api.offerLoan(l.id, { principal, aprBps, termDays: Number(form.termDays) }), t('lending.offered')); }}>
                        <label className="block"><span className="label">{t('lending.offerAmount')}</span>
                          <input className="field w-full" inputMode="decimal" value={form.principal} aria-invalid={principal === null} onChange={(e) => setForm({ ...form, principal: e.target.value })} /></label>
                        <label className="block"><span className="label">{t('lending.rate')}</span>
                          <input className="field w-full" inputMode="decimal" value={form.rate} aria-invalid={aprBps === null} onChange={(e) => setForm({ ...form, rate: e.target.value })} /></label>
                        <label className="block"><span className="label">{t('lending.termDays')}</span>
                          <input className="field w-full" inputMode="numeric" value={form.termDays} aria-invalid={!termOk} onChange={(e) => setForm({ ...form, termDays: e.target.value.replace(/\D/g, '') })} /></label>
                        <button className="btn-gold text-xs" disabled={!!busy || !offerOk}>{busy === 'offer' ? <Spinner size={13} /> : t('lending.send')}</button>
                      </form>
                    )}
                    {open?.id === l.id && open.kind !== 'offer' && (
                      <form className="space-y-2" onSubmit={(e) => { e.preventDefault();
                        const call = open.kind === 'decline' ? () => api.declineLoan(l.id, form.note.trim()) : () => api.writeOffLoan(l.id, form.note.trim());
                        void act(open.kind, call, open.kind === 'decline' ? t('lending.declined') : t('lending.writtenOff')); }}>
                        <label className="block"><span className="label">{open.kind === 'decline' ? t('lending.declineNote') : t('lending.writeOffNote')}</span>
                          <textarea className="field w-full" rows={2} maxLength={1000} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
                        <button className="btn text-xs" disabled={!!busy || !form.note.trim()}>
                          {busy === open.kind ? <Spinner size={13} /> : open.kind === 'decline' ? t('lending.decline') : t('lending.writeOff')}
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
