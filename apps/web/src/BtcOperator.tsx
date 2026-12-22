import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import type { BitcoinPayment, BitcoinSweep, RailNetwork, UnconfirmedPayout, UncreditedPayments } from './api';
import { fmtBtc } from './btc';
import { rescueRefusal, type Rescue } from './btc-rescue';
import { railLabel, txUrl } from './rail-names';
import { ConfirmDialog } from './components/Modal';

const CALL: Record<Rescue, (id: string) => ReturnType<typeof api.abandonBitcoinSweep>> = {
  sweep: (id) => api.abandonBitcoinSweep(id),
  unsigned: (id) => api.abandonUnsignedBitcoinPayment(id),
  conflicted: (id) => api.abandonConflictedBitcoinPayment(id),
};

function useAge(): (iso: string) => string {
  const { t } = useTranslation();
  return (iso) => {
    const min = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
    if (min < 60) return t('btc.ops.minutes', { n: min });
    return min < 1440 ? t('reserves.hours', { n: Math.floor(min / 60) }) : t('reserves.days', { n: Math.floor(min / 1440) });
  };
}

function TxLink({ network, txid }: { network: RailNetwork; txid: string | null }) {
  const { t } = useTranslation();
  if (!txid) return null;
  const url = txUrl(network, txid);
  return url ? <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={url}>{t('dealDetail.tx')}</a>
    : <span className="font-mono" title={txid}>{txid.slice(0, 10)}…</span>;
}

/**
 * Giving up the transaction of the row it sits on, offered only where the
 * server would accept it: when it applies and what it leaves to do, the same
 * again in the confirmation, then the passkey.
 */
function GiveUp({ action, id, canAct, onDone }: { action: Rescue; id: string; canAct: boolean; onDone: (text: string) => void }) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!canAct) return null;
  const giveUp = async () => {
    setBusy(true); setResult(null);
    // Said by the page as well: the row may leave this list, and what is left to do must stay on screen.
    try { await CALL[action](id); const text = t(`btc.rescue.${action}.done`); setResult({ ok: true, text }); onDone(text); }
    catch (e) { setResult({ ok: false, text: rescueRefusal(e, t) }); }
    finally { setBusy(false); setAsking(false); }
  };
  return (
    <div className="rounded-lg border border-ink-600 p-3 space-y-2">
      <p className="text-cream-dim text-xs">{t(`btc.rescue.${action}.when`)}</p>
      <p className="text-cream text-xs">{t(`btc.rescue.${action}.effect`)}</p>
      <button type="button" disabled={busy || result?.ok} onClick={() => setAsking(true)}
        className="btn text-sm border-red-600/50 text-red-700 dark:border-red-500/40 dark:text-red-300 hover:border-red-500">
        {t(`btc.rescue.${action}.title`)}
      </button>
      {result && <p role="status" className={`text-sm ${result.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>{result.text}</p>}
      {asking && (
        <ConfirmDialog danger busy={busy} title={t(`btc.rescue.${action}.title`)} message={t(`btc.rescue.${action}.effect`)}
          confirmLabel={t('btc.rescue.confirm')} cancelLabel={t('btc.rescue.keep')} onConfirm={() => void giveUp()} onCancel={() => { if (!busy) setAsking(false); }} />
      )}
    </div>
  );
}

/** Where a payout's payment on Bitcoin stands, and the way out of it when there is one. */
export function BtcPaymentLine({ network, redemptionRef, payment, canAct, onDone }: {
  network: RailNetwork; redemptionRef: string; payment: BitcoinPayment | null;
  /** A SettlX operator: the server refuses anyone else. */
  canAct: boolean; onDone: (text: string) => void;
}) {
  const { t } = useTranslation();
  const age = useAge();
  if (!payment) return <p className="text-cream-dim text-xs">{t('btc.ops.noPayment')}</p>;
  return (
    <div className="space-y-2">
      <p className="text-cream-dim text-xs">
        {t('btc.ops.paymentLine', { state: t(`btc.ops.payment.${payment.state}`), age: age(payment.createdAt) })}{' '}
        <TxLink network={network} txid={payment.txid} />
      </p>
      {payment.unchecked && <p className="text-amber-700 dark:text-amber-300 text-xs">{t('btc.ops.unchecked')}</p>}
      {payment.abandon && <GiveUp key={`${redemptionRef}:${payment.abandon}`} action={payment.abandon} id={redemptionRef} canAct={canAct} onDone={onDone} />}
    </div>
  );
}

/** A Bitcoin rail's open sweep, on its card of the map. */
export function BtcSweeps({ network, sweeps, canAct, onDone }: { network: RailNetwork; sweeps: BitcoinSweep[]; canAct: boolean; onDone: (text: string) => void }) {
  const { t } = useTranslation();
  const age = useAge();
  return sweeps.map((s) => (
    <div key={s.id} className="mt-3 space-y-2 text-sm">
      <div className="flex justify-between gap-4"><span className="text-cream-dim">{t('btc.ops.sweep')}</span><span className="text-cream whitespace-nowrap">{fmtBtc(s.amount)} BTC</span></div>
      <p className="text-cream-dim text-xs">{t('btc.ops.sweepLine', { state: t(`btc.ops.sweepState.${s.state}`), age: age(s.createdAt) })} <TxLink network={network} txid={s.txid} /></p>
      {s.unchecked && <p className="text-amber-700 dark:text-amber-300 text-xs">{t('btc.ops.unchecked')}</p>}
      {s.abandon && <GiveUp action="sweep" id={s.id} canAct={canAct} onDone={onDone} />}
    </div>
  ));
}

/** Bitcoin that came for a deal and is not credited: nothing in SettlX sends it back, so it is a person's to settle with the buyer. */
export function BtcUncreditedList({ list }: { list: UncreditedPayments | null }) {
  const { t } = useTranslation();
  const age = useAge();
  if (!list?.rows.length) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-cream font-medium">{t('btc.ops.uncredited')}</h3>
      <p className="text-cream-dim text-sm">{t('btc.ops.uncreditedHint')}</p>
      <ul className="rounded-xl border border-ink-600 divide-y divide-ink-600/50">
        {list.rows.map((p) => (
          <li key={`${p.txid}:${p.vout}`} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 p-3 text-sm">
            <span className="text-cream">{fmtBtc(p.amount)} BTC</span>
            <span className={p.kind === 'late' ? 'text-amber-700 dark:text-amber-300' : 'text-cream-dim'}>{t(`btc.ops.uncreditedKind.${p.kind}`)}</span>
            <span className="text-cream-dim font-mono text-xs">{p.deal ? p.deal.reference ?? p.deal.id.slice(0, 8) : t('btc.ops.noDeal')}</span>
            <span className="text-cream-dim text-xs">{t('btc.ops.seenAgo', { age: age(p.seenAt) })}</span>
            <TxLink network={p.network} txid={p.txid} />
          </li>
        ))}
      </ul>
      {list.total > list.rows.length && <p className="text-cream-dim text-xs">{t('btc.ops.uncreditedMore', { shown: list.rows.length, total: list.total })}</p>}
    </div>
  );
}

/** Payouts sent and not confirmed: a dead one is in no other list, since its row says paid. */
export function BtcUnconfirmed({ rows, canAct, onDone }: { rows: UnconfirmedPayout[]; canAct: boolean; onDone: (text: string) => void }) {
  const { t } = useTranslation();
  if (!rows.length) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-cream font-medium">{t('btc.ops.unconfirmed')}</h3>
      <p className="text-cream-dim text-sm">{t('btc.ops.unconfirmedHint')}</p>
      {rows.map((w) => (
        <div key={w.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
          <p>{fmtBtc(w.net)} BTC · {railLabel(w.network)} → <span className="font-mono text-xs break-all">{w.destination}</span></p>
          <BtcPaymentLine network={w.network} redemptionRef={w.redemptionRef} payment={w.payment} canAct={canAct} onDone={onDone} />
        </div>
      ))}
    </div>
  );
}
