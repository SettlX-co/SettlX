import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { Deal, DealFinancing, LoanDeposit } from '../api';
import { LOAN_TONE, loanRefusal, moneyOf, positiveAmount, rateOf } from '../loan-ui';
import { Spinner } from './Loading';
import { StatusPill } from './StatusPill';

/**
 * Financing by SettlX (deal loans): the buyer asks for part of the price,
 * accepts SettlX's offer, and repays -- from the account, by deposit, and
 * first from anything the deal returns. The seller never sees this panel.
 * After a decline the reason is shown and the request form stays open.
 */
export function FinancingPanel({ deal, isBuyer, onChanged }: { deal: Deal; isBuyer: boolean; onChanged: () => Promise<void> | void }) {
  const { t } = useTranslation();
  const [data, setData] = useState<DealFinancing | null>(null);
  const [amount, setAmount] = useState('');
  const [term, setTerm] = useState('90');
  const [repay, setRepay] = useState('');
  const [network, setNetwork] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const [loadErr, setLoadErr] = useState('');
  const shown = useRef(deal.id);
  shown.current = deal.id;
  const currency = deal.fundingCurrency;
  // A response for a deal no longer shown is ignored. A refusal (403/404) means no panel; any other failure says so.
  const load = () => {
    const id = deal.id;
    return api.dealFinancing(id).then((d) => {
      if (shown.current !== id) return;
      setData(d); setLoadErr(''); setNetwork((n) => n || d.networks[0] || '');
    }).catch((e: any) => {
      if (shown.current !== id) return;
      setData(null);
      setLoadErr(e?.status === 403 || e?.status === 404 ? '' : (e?.body?.error ?? e?.message ?? 'error'));
    });
  };
  useEffect(() => { void load(); }, [deal.id, deal.state]);

  const act = async (label: string, fn: () => Promise<unknown>, doneText: string) => {
    setBusy(label); setErr(''); setDone('');
    try { await fn(); setDone(doneText); await load(); await onChanged(); }
    catch (e: any) { setErr(loanRefusal(e, t) ?? e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };

  if (loadErr && !data) return <p className="text-red-600 dark:text-red-400 text-sm lc-noprint">{t('loans.loadFailed')}</p>;
  if (!data || !data.enabled) return null;
  const loan = data.loan;
  const amountText = positiveAmount(amount);
  const repayText = positiveAmount(repay);
  const termOk = /^\d{1,4}$/.test(term) && Number(term) >= 1 && Number(term) <= data.maxTermDays;
  const outstanding = loan && (loan.status === 'DISBURSED' || loan.status === 'OVERDUE');
  // The money is out (or was): the principal is what SettlX lent, which a funding may have made less than the offer.
  const lent = loan && (loan.status === 'DISBURSED' || loan.status === 'OVERDUE' || loan.status === 'REPAID' || loan.status === 'WRITTEN_OFF');
  const secure = deal.privacy !== 'PUBLIC';
  const showForm = data.canRequest && isBuyer && (!loan || loan.status === 'DECLINED');
  // Nothing to show or do: an ordinary deal's page is unchanged.
  if (!loan && !showForm) return null;
  const btn = (label: string, text: string, onClick: () => void, disabled = false, kind = 'btn-gold') => (
    <button className={`${kind} text-sm`} disabled={!!busy || disabled} onClick={onClick}>{busy === label ? <Spinner size={13} /> : text}</button>
  );
  const depositLine = (d: LoanDeposit) => (
    <li key={d.id} className="space-y-1">
      <p>{t('loans.depositTo', { amount: moneyOf(d.amount), currency, network: d.network ?? '', address: d.address })}</p>
      {d.receiveAddress && <p className="text-cream-dim">{t('loans.depositReceive', { address: d.receiveAddress })}</p>}
      <p className="text-cream-dim">{t(`loans.depositStatus.${d.status}`, { defaultValue: d.status })}</p>
      {data.devnet && isBuyer && d.status === 'AWAITING' && loan
        && btn(`pay ${d.id}`, t('loans.devnetPay'), () => act(`pay ${d.id}`, () => api.devnetPayLoanDeposit(loan.id, d.id), t('loans.done.paid')), false, 'btn')}
    </li>
  );

  return (
    <section id="financing" className="panel p-6 lc-noprint space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-lg">{t('loans.title')}</h3>
        {loan && <StatusPill label={t(`loans.status.${loan.status}`)} tone={LOAN_TONE[loan.status]} />}
      </div>

      {deal.loanFinanced && deal.dealTotalDue && (
        <p className="text-sm">{t('loans.financedLine', {
          total: moneyOf(deal.dealTotalDue), financed: moneyOf(deal.loanFinanced), own: moneyOf(deal.buyerTotalDue ?? '0'), currency,
        })}</p>
      )}

      {loan && (
        <div className="space-y-2 text-sm">
          <p>{t('loans.requested', { amount: moneyOf(loan.requestedAmount), days: loan.termDays, currency })}</p>
          {loan.principal && loan.status !== 'DECLINED' && loan.status !== 'CANCELLED' && (
            <p>{t(lent ? 'loans.lent' : 'loans.offer', {
              amount: moneyOf(loan.principal), rate: rateOf(loan.aprBps), days: loan.termDays, interest: moneyOf(loan.interestAtTerm ?? '0'), currency,
            })}</p>
          )}
          {loan.status === 'DECLINED' && loan.note && <p>{t('loans.declinedNote', { note: loan.note })}</p>}
          {isBuyer && loan.status === 'OFFERED' && (
            <div className="flex flex-wrap gap-3">
              {btn('accept', t('loans.accept'), () => act('accept',
                () => api.acceptLoan(deal.id, { principal: loan.principal!, aprBps: loan.aprBps!, termDays: loan.termDays }), t('loans.done.accepted')))}
              {btn('cancel', t('loans.decline'), () => act('cancel', () => api.cancelLoan(deal.id), t('loans.done.cancelled')), false, 'btn')}
            </div>
          )}
          {isBuyer && (loan.status === 'REQUESTED' || loan.status === 'ACCEPTED')
            && btn('cancel', t('loans.withdraw'), () => act('cancel', () => api.cancelLoan(deal.id), t('loans.done.cancelled')), false, 'btn')}
          {outstanding && (
            <>
              {loan.dueAt && <p>{t('loans.due', { date: new Date(loan.dueAt).toLocaleDateString() })}</p>}
              <p>{t('loans.owed', {
                amount: moneyOf(loan.owed), principal: moneyOf(loan.principalUnpaid), interest: moneyOf(loan.interestUnpaid), currency,
              })}</p>
              <p className="text-cream-dim text-xs">{t('loans.autoRepay')}</p>
              {isBuyer && secure && (
                <div className="flex flex-wrap items-end gap-3">
                  <label className="block w-48">
                    <span className="label block mb-1.5">{t('loans.repayAmount', { currency })}</span>
                    <input className="field w-full" inputMode="decimal" value={repay} placeholder={loan.owed} onChange={(e) => setRepay(e.target.value)} />
                  </label>
                  {btn('repay', t('loans.repay'), () => act('repay', () => api.repayLoan(loan.id, repayText!), t('loans.done.repaid')), !repayText)}
                </div>
              )}
              {isBuyer && data.networks.length > 0 && (
                <div className="flex flex-wrap items-end gap-3">
                  <label className="block w-48">
                    <span className="label block mb-1.5">{t('loans.network')}</span>
                    <select className="field w-full" value={network} onChange={(e) => setNetwork(e.target.value)}>
                      {data.networks.map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </label>
                  {btn('deposit', t('loans.repayDeposit'), () => act('deposit', () => api.repayLoanDeposit(loan.id, network), t('loans.done.deposit')), !network, 'btn')}
                </div>
              )}
            </>
          )}
          {data.deposits.length > 0 && <ul className="text-xs space-y-2">{data.deposits.map(depositLine)}</ul>}
          {loan.repayments.length > 0 && (
            <div className="space-y-1">
              <span className="label block">{t('loans.repayments')}</span>
              <ul className="text-xs text-cream-dim space-y-1">
                {loan.repayments.map((r) => (
                  <li key={r.id}>{moneyOf(r.amount)} {currency} · {t(`loans.source.${r.source}`)} · {new Date(r.createdAt).toLocaleString()}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {showForm && (
        <>
          <p className="text-cream-dim text-xs">{t('loans.hint', { pct: data.maxPct / 100, max: moneyOf(data.maxAmount), days: data.maxTermDays, currency })}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-48">
              <span className="label block mb-1.5">{t('loans.amount', { currency })}</span>
              <input className="field w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <label className="block w-32">
              <span className="label block mb-1.5">{t('loans.term')}</span>
              <input className="field w-full" inputMode="numeric" value={term} onChange={(e) => setTerm(e.target.value.replace(/\D/g, ''))} />
            </label>
            {btn('request', t('loans.request'), () => act('request', () => api.requestLoan(deal.id, amountText!, Number(term)), t('loans.done.requested')), !amountText || !termOk)}
          </div>
        </>
      )}
      {done && <p className="text-emerald-700 dark:text-emerald-300 text-sm">{done}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </section>
  );
}
