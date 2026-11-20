import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { FundTopUp, FundTopUps } from '../api';
import { securexRefusal, signTopUp } from '../securex-sign';
import { fundRefusal } from '../fund-refusal';
import { fmtMoney } from '../format';
import { Spinner } from './Loading';
import { StatusPill } from './StatusPill';
import type { PillTone } from './StatusPill';

const TONE: Record<FundTopUp['status'], PillTone> = {
  SIGNED: 'neutral', DONE: 'emerald', UNCONFIRMED: 'gold', FAILED: 'red', VOID: 'neutral',
};

/**
 * A live SecureX deal's guaranty fund: what is left in it, and for the buyer
 * a way to add to it (DealEscrow.topUpBuffer), so a cost above what is left
 * -- an inspection offer, typically -- can still be accepted. What the deal
 * does not spend goes back to the buyer when it closes.
 */
export function TopUpPanel({ dealId, currency, isBuyer, onChanged }: {
  dealId: string; currency: string; isBuyer: boolean; onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<FundTopUps | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const [listFailed, setListFailed] = useState(false);
  // A failed read keeps the last list and says so: the form is never offered on a list that is not known.
  const load = () => { api.fundTopUps(dealId).then((d) => { setData(d); setListFailed(false); }).catch(() => setListFailed(true)); };
  useEffect(() => { load(); }, [dealId]);
  // The server's rule (14 digits, 6 decimals); a decimal comma is taken for the point.
  const clean = amount.trim().replace(',', '.');
  const amountOk = /^\d{1,14}(\.\d{1,6})?$/.test(clean) && Number(clean) > 0;
  // A top-up sent but not confirmed is the only one that can be sent now: again, for its amount,
  // under its own number (server: it lands at most once).
  const pending = data?.topUps.find((u) => u.status === 'UNCONFIRMED') ?? null;
  // One being relayed now (or whose request timed out): the server refuses another until it is settled.
  const inFlight = data?.topUps.find((u) => u.status === 'SIGNED') ?? null;
  const canAdd = isBuyer && data != null && !listFailed && !pending && !inFlight;

  const submit = async (value: string) => {
    setBusy(true); setErr(''); setDone('');
    try {
      await api.topUpFund(dealId, await signTopUp(dealId, value));
      setAmount('');
      setDone(t('topUp.done'));
      load();
      await onChanged();
    } catch (e: any) {
      setErr(fundRefusal(e, t) ?? securexRefusal(e) ?? e.message);
      load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="guaranty-fund" className="panel p-6 lc-noprint space-y-3">
      <h3 className="text-lg">{t('topUp.title')}</h3>
      <p className="text-sm">
        {data?.left != null ? t('topUp.left', { amount: fmtMoney(data.left, 6), currency }) : t('topUp.leftUnknown')}
      </p>
      {listFailed && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-red-600 dark:text-red-400">
          <span>{t('topUp.listFailed')}</span>
          <button className="btn-gold text-sm" onClick={load}>{t('topUp.reload')}</button>
        </div>
      )}
      {isBuyer && !listFailed && inFlight && !pending && (
        <p className="text-sm">{t('topUp.inFlight', { amount: fmtMoney(inFlight.amount, 6), currency })}</p>
      )}
      {isBuyer && !listFailed && pending && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{t('topUp.pending', { amount: fmtMoney(pending.amount, 6), currency })}</span>
          <button className="btn-gold text-sm" disabled={busy} onClick={() => submit(pending.amount)}>
            {busy ? <Spinner size={13} /> : t('topUp.retry')}
          </button>
        </div>
      )}
      {canAdd && (
        <>
          <p className="text-cream-dim text-xs">{t('topUp.hint')} {t('topUp.amountRule')}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-48">
              <span className="label block mb-1.5">{t('topUp.amount', { currency })}</span>
              <input className="field w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <button className="btn-gold text-sm" disabled={busy || !amountOk} onClick={() => submit(clean)}>
              {busy ? <Spinner size={13} /> : t('topUp.submit')}
            </button>
          </div>
        </>
      )}
      {done && <p className="text-emerald-700 dark:text-emerald-300 text-sm">{done}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {data && data.topUps.length > 0 && (
        <div className="space-y-1">
          <span className="label block">{t('topUp.history')}</span>
          <ul className="text-xs text-cream-dim space-y-1">
            {data.topUps.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-2">
                <span>{fmtMoney(u.amount, 6)} {currency}</span>
                <StatusPill label={t(`topUp.status.${u.status}`)} tone={TONE[u.status]} />
                <span>{new Date(u.createdAt).toLocaleString()}</span>
                {u.status === 'VOID' && <span>{t('topUp.voidNote')}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
