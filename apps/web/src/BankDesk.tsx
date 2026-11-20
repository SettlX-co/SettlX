import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, ArrowDownToLine, ArrowUpFromLine, Scale, Inbox } from 'lucide-react';
import { api } from './api';
import type { BankDesk as Desk, DeskExpectedWire, DeskWireOrder, BackingRow } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill, arrivalStatusLabel, arrivalStatusTone, wireOrderStatusLabel, wireOrderStatusTone } from './components/StatusPill';
import { Modal, ConfirmDialog } from './components/Modal';
import { SelectModal } from './components/SelectModal';
import { Spinner, CardSkeleton } from './components/Loading';
import { useToast } from './toast';
import { fmtMoney } from './format';
import { usePolling } from './usePolling';

type T = (key: string, opts?: Record<string, unknown>) => string;

/**
 * The bank desk's refusals, said in words (`bankDesk.refusal.<CODE>`). Matched
 * on the code, never on the English message, so a translated desk says the
 * same thing.
 */
const DESK_REFUSAL = new Set([
  'NOT_THIS_BANK',             // only the bank's own operators act on its wires
  'ARRIVAL_ALREADY_CONFIRMED', // this bank reference is already recorded
  'WIRE_NOT_EXPECTED',         // the deal is over, or can no longer take money
  'ARRIVAL_NOT_UNMATCHED',     // only an unmatched wire is sent back
  'WIRE_ORDER_NOT_QUEUED',     // already sent, or held: do not send
  'WIRE_ORDER_NOT_SENT',       // never sent, or already returned
  'CURRENCY_NOT_OFFERED',      // the bank does not hold that currency
]);

function deskError(e: any, t: T): string {
  const code = e?.body?.code;
  if (typeof code === 'string' && DESK_REFUSAL.has(code)) return t(`bankDesk.refusal.${code}`);
  return e?.body?.error ?? e?.message ?? String(e);
}

/** Today, as the server reads a bank date (UTC, YYYY-MM-DD). */
const today = () => new Date().toISOString().slice(0, 10);
const money = (v: string | null) => (v === null ? '—' : fmtMoney(v));
const units = (v: string | null) => (v === null ? '—' : fmtMoney(v, 6));
const day = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString() : '—');

/**
 * The bank desk. A partner bank's own operators confirm the wires that arrive
 * for public fiat deals, send and return the wire orders out of them, and
 * report what their custody account holds; SettlX sees every bank's desk and
 * acts on none (`actsFor` null: everything read-only).
 */
export function BankDesk() {
  const { t } = useTranslation();
  const toast = useToast();
  const [desk, setDesk] = useState<Desk | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [arrivalFor, setArrivalFor] = useState<DeskExpectedWire | null>(null);
  const [unmatchedOpen, setUnmatchedOpen] = useState(false);
  const [sentFor, setSentFor] = useState<DeskWireOrder | null>(null);
  const [returnFor, setReturnFor] = useState<DeskWireOrder | null>(null);
  const [returnBusy, setReturnBusy] = useState(false);
  const [returnErr, setReturnErr] = useState('');
  const [rowBusy, setRowBusy] = useState('');

  const load = useCallback(async () => {
    try { setDesk(await api.bankDesk()); setLoadErr(''); }
    catch (e: any) { setLoadErr(e?.message ?? String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 30_000);

  if (!desk) {
    return (
      <div>
        <PageHeader title={t('bankDesk.title')} />
        {loadErr ? <p className="text-red-600 dark:text-red-400 text-sm">{loadErr}</p> : <CardSkeleton />}
      </div>
    );
  }

  const acts = !!desk.actsFor;
  // SettlX sees every bank: each row says whose it is.
  const showBank = !acts;
  const queued = desk.orders.filter((o) => o.status === 'QUEUED');
  const sent = desk.orders.filter((o) => o.status === 'SENT');
  const held = desk.orders.filter((o) => o.status === 'HELD' || o.status === 'RETURNED');
  const currencies = [...new Set(desk.backing.map((r) => r.currency))];

  const purpose = (o: DeskWireOrder) => {
    const base = o.purpose === 'PAYOUT' ? t('fiatDeal.purpose.PAYOUT') : t(`fiatDeal.reason.${o.reason ?? 'REFUND'}`);
    return o.milestoneSeq != null ? `${base} · ${t('fiatDeal.milestone', { seq: o.milestoneSeq })}` : base;
  };

  const markReturned = async () => {
    if (!returnFor) return;
    setReturnBusy(true); setReturnErr('');
    try {
      await api.wireReturned(returnFor.id);
      toast.success(t('bankDesk.orders.returnedToast', { reference: returnFor.wireReference }));
      setReturnFor(null);
      await load();
    } catch (e: any) { setReturnErr(deskError(e, t)); }
    finally { setReturnBusy(false); }
  };

  const arrivalReturned = async (id: string) => {
    setRowBusy(id);
    try { await api.arrivalReturned(id); await load(); }
    catch (e: any) { toast.error(deskError(e, t)); }
    finally { setRowBusy(''); }
  };

  const th = 'py-2 pr-3 font-normal whitespace-nowrap';
  const td = 'py-2.5 pr-3 align-top';

  return (
    <div>
      <PageHeader
        title={t('bankDesk.title')}
        subtitle={acts ? t('bankDesk.subtitle', { bank: desk.actsFor!.name }) : t('bankDesk.readOnly')}
        action={
          <button onClick={() => void load()} className="btn text-sm inline-flex items-center gap-2">
            <RefreshCw size={14} />{t('common.refresh')}
          </button>
        }
      />
      <div className="space-y-6">
        {/* ---- wires in: expected for deals, and what arrived ---- */}
        <Section icon={<ArrowDownToLine size={17} className="text-gold" />} title={t('bankDesk.expected.title')} hint={t('bankDesk.expected.hint')}
          action={acts ? <button className="btn text-sm" onClick={() => setUnmatchedOpen(true)}>{t('bankDesk.unmatched.record')}</button> : undefined}>
          {desk.expected.length === 0 ? <Empty text={t('bankDesk.expected.none')} /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-cream-dim text-xs">
                  <th className={th}>{t('bankDesk.col.deal')}</th>
                  {showBank && <th className={th}>{t('bankDesk.col.bank')}</th>}
                  <th className={th}>{t('bankDesk.col.buyer')}</th>
                  <th className={th}>{t('bankDesk.col.wireReference')}</th>
                  <th className={th}>{t('bankDesk.col.amount')}</th>
                  <th className={th}>{t('bankDesk.col.received')}</th>
                  <th className={th}>{t('bankDesk.col.missing')}</th>
                  <th className={th}>{t('bankDesk.col.buyerSent')}</th>
                  {acts && <th className={th} />}
                </tr></thead>
                <tbody>
                  {desk.expected.map((w) => (
                    <tr key={w.id} className="border-t border-ink-600/60">
                      <td className={`${td} font-mono text-xs`}>{w.dealReference}</td>
                      {showBank && <td className={td}>{w.bankCode}</td>}
                      <td className={td}>{w.buyerName || '—'}</td>
                      <td className={`${td} font-mono text-xs text-gold`}>{w.reference}</td>
                      <td className={`${td} whitespace-nowrap`}>{money(w.amount)} {w.currency}</td>
                      <td className={`${td} whitespace-nowrap`}>{money(w.received)}</td>
                      <td className={`${td} whitespace-nowrap`}>{Number(w.missing) > 0 ? money(w.missing) : <span className="text-emerald-700 dark:text-emerald-300">{t('bankDesk.expected.complete')}</span>}</td>
                      <td className={`${td} whitespace-nowrap text-cream-dim`}>{w.buyerSentAt ? new Date(w.buyerSentAt).toLocaleDateString() : '—'}</td>
                      {acts && (
                        <td className={`${td} text-right`}>
                          <button className="btn-gold !py-1 !px-3 text-xs whitespace-nowrap" onClick={() => setArrivalFor(w)}>{t('bankDesk.expected.confirm')}</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h4 className="label mt-6 mb-2">{t('bankDesk.arrivals.title')}</h4>
          {desk.arrivals.length === 0 ? <Empty text={t('bankDesk.arrivals.none')} /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-cream-dim text-xs">
                  <th className={th}>{t('bankDesk.col.valueDate')}</th>
                  {showBank && <th className={th}>{t('bankDesk.col.bank')}</th>}
                  <th className={th}>{t('bankDesk.col.bankRef')}</th>
                  <th className={th}>{t('bankDesk.col.amount')}</th>
                  <th className={th}>{t('bankDesk.col.deal')}</th>
                  <th className={th}>{t('bankDesk.col.status')}</th>
                  {acts && <th className={th} />}
                </tr></thead>
                <tbody>
                  {desk.arrivals.map((a) => (
                    <tr key={a.id} className="border-t border-ink-600/60">
                      <td className={`${td} whitespace-nowrap`}>{day(a.valueDate)}</td>
                      {showBank && <td className={td}>{a.bankCode}</td>}
                      <td className={`${td} font-mono text-xs`}>{a.bankRef}</td>
                      <td className={`${td} whitespace-nowrap`}>{money(a.amount)} {a.currency}</td>
                      <td className={td}>
                        {a.dealReference ? <span className="font-mono text-xs">{a.dealReference}</span> : <span className="text-cream-dim">{t('bankDesk.arrivals.noDeal')}</span>}
                        {a.note && <span className="block text-cream-dim text-xs mt-0.5">{a.note}</span>}
                      </td>
                      <td className={td}>
                        <StatusPill label={arrivalStatusLabel(t, a.status)} tone={arrivalStatusTone(a.status)} />
                        {a.status === 'CONFIRMED' && !a.issuedAt && <span className="block text-cream-dim text-xs mt-0.5">{t('bankDesk.arrivals.issuing')}</span>}
                      </td>
                      {acts && (
                        <td className={`${td} text-right`}>
                          {a.status === 'UNMATCHED' && (
                            <button className="btn !py-1 !px-3 text-xs whitespace-nowrap" disabled={rowBusy === a.id} onClick={() => void arrivalReturned(a.id)}>
                              {rowBusy === a.id ? <Spinner size={12} /> : t('bankDesk.arrivals.returned')}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {/* ---- wires out: orders to send, sent, held ---- */}
        <Section icon={<ArrowUpFromLine size={17} className="text-gold" />} title={t('bankDesk.orders.title')} hint={t('bankDesk.orders.hint')}>
          {queued.length === 0 ? <Empty text={t('bankDesk.orders.none')} /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-cream-dim text-xs">
                  <th className={th}>{t('bankDesk.col.deal')}</th>
                  {showBank && <th className={th}>{t('bankDesk.col.bank')}</th>}
                  <th className={th}>{t('bankDesk.col.to')}</th>
                  <th className={th}>{t('bankDesk.col.net')}</th>
                  <th className={th}>{t('bankDesk.col.wireReference')}</th>
                  {acts && <th className={th} />}
                </tr></thead>
                <tbody>
                  {queued.map((o) => (
                    <tr key={o.id} className="border-t border-ink-600/60">
                      <td className={td}>
                        <span className="font-mono text-xs">{o.dealReference}</span>
                        <span className="block text-cream-dim text-xs mt-0.5">{purpose(o)}</span>
                      </td>
                      {showBank && <td className={td}>{o.bankCode}</td>}
                      <td className={td}><Destination o={o} t={t} /></td>
                      <td className={`${td} whitespace-nowrap`}>{money(o.net)} {o.currency}</td>
                      <td className={`${td} font-mono text-xs text-gold`}>{o.wireReference}</td>
                      {acts && (
                        <td className={`${td} text-right`}>
                          <button className="btn-gold !py-1 !px-3 text-xs whitespace-nowrap" disabled={!o.destination.accountNumber || o.net === null}
                            onClick={() => setSentFor(o)}>{t('bankDesk.orders.markSent')}</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {sent.length > 0 && (
            <>
              <h4 className="label mt-6 mb-2">{t('bankDesk.orders.sentTitle')}</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-cream-dim text-xs">
                    <th className={th}>{t('bankDesk.col.deal')}</th>
                    {showBank && <th className={th}>{t('bankDesk.col.bank')}</th>}
                    <th className={th}>{t('bankDesk.col.net')}</th>
                    <th className={th}>{t('bankDesk.col.bankRef')}</th>
                    <th className={th}>{t('bankDesk.col.sentDate')}</th>
                    {acts && <th className={th} />}
                  </tr></thead>
                  <tbody>
                    {sent.map((o) => (
                      <tr key={o.id} className="border-t border-ink-600/60">
                        <td className={td}>
                          <span className="font-mono text-xs">{o.dealReference}</span>
                          <span className="block text-cream-dim text-xs mt-0.5">{purpose(o)} · {o.wireReference}</span>
                        </td>
                        {showBank && <td className={td}>{o.bankCode}</td>}
                        <td className={`${td} whitespace-nowrap`}>{money(o.net)} {o.currency}</td>
                        <td className={`${td} font-mono text-xs`}>{o.bankRef ?? '—'}</td>
                        <td className={`${td} whitespace-nowrap`}>{day(o.sentDate)}</td>
                        {acts && (
                          <td className={`${td} text-right`}>
                            <button className="btn !py-1 !px-3 text-xs whitespace-nowrap border-red-500/40 hover:border-red-400 hover:text-red-300"
                              onClick={() => { setReturnErr(''); setReturnFor(o); }}>{t('bankDesk.orders.markReturned')}</button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {held.length > 0 && (
            <>
              <h4 className="label mt-6 mb-2">{t('bankDesk.orders.heldTitle')}</h4>
              <ul className="space-y-2">
                {held.map((o) => (
                  <li key={o.id} className="rounded-xl border border-red-500/30 p-3 text-sm space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <span className="font-mono text-xs">{o.dealReference}</span>
                        <span className="text-cream-dim text-xs"> · {purpose(o)} · {o.wireReference}{showBank ? ` · ${o.bankCode}` : ''}</span>
                      </span>
                      <span className="flex items-center gap-2">
                        <span className="whitespace-nowrap">{money(o.net)} {o.currency}</span>
                        <StatusPill label={wireOrderStatusLabel(t, o.status)} tone={wireOrderStatusTone(o.status)} />
                      </span>
                    </div>
                    <p className="text-xs text-red-600 dark:text-red-400">{t(`bankDesk.held.${o.heldReason ?? 'ACCOUNT'}`)}</p>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>

        {/* ---- custody: what the account should hold, against what the bank reports ---- */}
        <Section icon={<Scale size={17} className="text-gold" />} title={t('bankDesk.custody.title')} hint={t('bankDesk.custody.hint')}>
          {desk.backing.length === 0 ? <Empty text={t('bankDesk.custody.none')} /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-cream-dim text-xs">
                  {showBank && <th className={th}>{t('bankDesk.col.bank')}</th>}
                  <th className={th}>{t('bankDesk.col.currency')}</th>
                  <th className={th}>{t('bankDesk.custody.tokens')}</th>
                  <th className={th}>{t('bankDesk.custody.expectedNow')}</th>
                  <th className={th}>{t('bankDesk.custody.reported')}</th>
                  <th className={th}>{t('bankDesk.custody.expectedThen')}</th>
                  <th className={th}>{t('bankDesk.custody.difference')}</th>
                </tr></thead>
                <tbody>
                  {desk.backing.map((r) => <BackingLine key={`${r.bankId}:${r.currency}`} r={r} showBank={showBank} t={t} td={td} />)}
                </tbody>
              </table>
            </div>
          )}
          {acts && currencies.length > 0 && (
            <CustodyForm currencies={currencies} onReported={(backing) => setDesk((d) => (d ? { ...d, backing } : d))} />
          )}
        </Section>
      </div>

      {arrivalFor && (
        <ArrivalForm wire={arrivalFor} onClose={() => setArrivalFor(null)}
          onDone={async () => { setArrivalFor(null); toast.success(t('bankDesk.expected.confirmedToast')); await load(); }} />
      )}
      {unmatchedOpen && (
        <UnmatchedForm currencies={currencies} onClose={() => setUnmatchedOpen(false)}
          onDone={async () => { setUnmatchedOpen(false); toast.success(t('bankDesk.unmatched.recordedToast')); await load(); }} />
      )}
      {sentFor && (
        <SentForm order={sentFor} onClose={() => setSentFor(null)}
          onDone={async () => { setSentFor(null); toast.success(t('bankDesk.orders.sentToast')); await load(); }}
          onChanged={load} />
      )}
      {returnFor && (
        <ConfirmDialog
          title={t('bankDesk.orders.returnTitle')}
          message={t('bankDesk.orders.returnBody', { reference: returnFor.wireReference, amount: money(returnFor.net), currency: returnFor.currency })}
          confirmLabel={t('bankDesk.orders.markReturned')}
          cancelLabel={t('common.cancel')}
          danger busy={returnBusy}
          onConfirm={() => void markReturned()}
          onCancel={() => !returnBusy && setReturnFor(null)}
        >
          {returnErr && <p className="text-red-600 dark:text-red-400 text-sm">{returnErr}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}

function Section({ icon, title, hint, action, children }: { icon: ReactNode; title: string; hint: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel p-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg inline-flex items-center gap-2">{icon}{title}</h3>
        {action}
      </div>
      <p className="text-cream-dim text-sm">{hint}</p>
      {children}
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-2 py-6 text-cream-dim/60">
      <Inbox size={22} strokeWidth={1.5} />
      <p className="text-sm">{text}</p>
    </div>
  );
}

/** Where a wire order goes. Empty while its account cannot be paid: the order is then held, never sent. */
function Destination({ o, t }: { o: DeskWireOrder; t: T }) {
  const d = o.destination;
  if (!d.accountNumber) return <span className="text-red-600 dark:text-red-400 text-xs">{t('bankDesk.held.ACCOUNT')}</span>;
  return (
    <div className="text-xs space-y-0.5">
      <p className="text-cream text-sm">{d.holderName}</p>
      <p className="font-mono">{d.accountNumber}</p>
      {(d.bic || d.bankName) && <p className="text-cream-dim">{[d.bic, d.bankName].filter(Boolean).join(' · ')}</p>}
    </div>
  );
}

function BackingLine({ r, showBank, t, td }: { r: BackingRow; showBank: boolean; t: T; td: string }) {
  const off = r.difference !== null && Number(r.difference) !== 0;
  return (
    <tr className="border-t border-ink-600/60">
      {showBank && <td className={td}>{r.bankCode}</td>}
      <td className={`${td} font-mono`}>{r.currency}</td>
      <td className={`${td} whitespace-nowrap`}>
        {r.unavailable ? <span className="text-amber-700 dark:text-amber-300 text-xs">{t('bankDesk.custody.unavailable')}</span> : units(r.tokensInCirculation)}
      </td>
      <td className={`${td} whitespace-nowrap`}>{money(r.expectedNow)}</td>
      <td className={`${td} whitespace-nowrap`}>
        {r.reported ? (
          <>
            {money(r.reported.balance)}
            <span className="block text-cream-dim text-xs">{t('bankDesk.custody.asOf', { date: day(r.reported.asOf) })}</span>
          </>
        ) : <span className="text-cream-dim">{t('bankDesk.custody.notReported')}</span>}
      </td>
      <td className={`${td} whitespace-nowrap`}>{r.reported ? money(r.reported.expected) : '—'}</td>
      <td className={`${td} whitespace-nowrap ${off ? 'text-red-600 dark:text-red-400 font-medium' : ''}`}>{money(r.difference)}</td>
    </tr>
  );
}

/** A bank's operator reports what its custody account holds for one currency, as of a date. */
function CustodyForm({ currencies, onReported }: { currencies: string[]; onReported: (backing: BackingRow[]) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [currency, setCurrency] = useState(currencies.length === 1 ? currencies[0] : '');
  const [balance, setBalance] = useState('');
  const [asOf, setAsOf] = useState(today());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ready = !!currency && /^\d+(\.\d{1,2})?$/.test(balance.trim()) && !!asOf;

  const submit = async () => {
    if (!ready) return;
    setBusy(true); setErr('');
    try {
      const r = await api.reportCustody({ currency, balance: balance.trim(), asOf });
      onReported(r.backing);
      setBalance('');
      toast.success(t('bankDesk.custody.reportedToast', { currency }));
    } catch (e: any) {
      // 503: SecureX cannot be read, so the balance the account should hold is unknown; nothing was recorded.
      setErr(e?.status === 503 ? t('bankDesk.custody.unreachable') : deskError(e, t));
    } finally { setBusy(false); }
  };

  return (
    <form className="mt-4 rounded-xl border border-ink-600 p-4 space-y-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h4 className="font-medium text-sm">{t('bankDesk.custody.reportTitle')}</h4>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <span className="label block mb-1">{t('bankDesk.col.currency')}</span>
          <SelectModal value={currency} options={currencies.map((c) => ({ value: c, label: c }))}
            placeholder={t('bankDesk.pickCurrency')} title={t('bankDesk.col.currency')} onChange={setCurrency} />
        </div>
        <label className="block">
          <span className="label block mb-1">{t('bankDesk.custody.balance')}</span>
          <input className="field w-full" inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} />
        </label>
        <label className="block">
          <span className="label block mb-1">{t('bankDesk.custody.asOfLabel')}</span>
          <input className="field w-full" type="date" max={today()} value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </label>
      </div>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      <button type="submit" className="btn-gold text-sm" disabled={!ready || busy}>{busy ? <Spinner size={13} /> : t('bankDesk.custody.report')}</button>
    </form>
  );
}

/** The fields an arrival is recorded with: amount, value date, the bank's own reference, a note. */
function ArrivalFields({ v, set }: {
  v: { amount: string; valueDate: string; bankRef: string; note: string };
  set: (patch: Partial<{ amount: string; valueDate: string; bankRef: string; note: string }>) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block">
        <span className="label block mb-1">{t('bankDesk.col.amount')}</span>
        <input className="field w-full" inputMode="decimal" value={v.amount} onChange={(e) => set({ amount: e.target.value })} />
      </label>
      <label className="block">
        <span className="label block mb-1">{t('bankDesk.col.valueDate')}</span>
        <input className="field w-full" type="date" max={today()} value={v.valueDate} onChange={(e) => set({ valueDate: e.target.value })} />
      </label>
      <label className="block sm:col-span-2">
        <span className="label block mb-1">{t('bankDesk.col.bankRef')}</span>
        <input className="field w-full font-mono" value={v.bankRef} maxLength={64} onChange={(e) => set({ bankRef: e.target.value })} />
        <span className="text-cream-dim/60 text-xs mt-1 block">{t('bankDesk.bankRefHint')}</span>
      </label>
      <label className="block sm:col-span-2">
        <span className="label block mb-1">{t('bankDesk.note')}</span>
        <input className="field w-full" value={v.note} maxLength={300} onChange={(e) => set({ note: e.target.value })} />
      </label>
    </div>
  );
}

const amountOk = (a: string) => /^\d+(\.\d{1,2})?$/.test(a.trim()) && Number(a) > 0;

/** Confirm a wire that landed for a deal: once per bank reference, after a passkey check. */
function ArrivalForm({ wire, onClose, onDone }: { wire: DeskExpectedWire; onClose: () => void; onDone: () => void | Promise<void> }) {
  const { t } = useTranslation();
  const [v, setV] = useState({ amount: Number(wire.missing) > 0 ? wire.missing : '', valueDate: today(), bankRef: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (patch: Partial<typeof v>) => setV((x) => ({ ...x, ...patch }));
  const ready = amountOk(v.amount) && !!v.valueDate && !!v.bankRef.trim();
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.confirmArrival(wire.id, { amount: v.amount.trim(), valueDate: v.valueDate, bankRef: v.bankRef.trim(), ...(v.note.trim() ? { note: v.note.trim() } : {}) });
      await onDone();
    } catch (e: any) { setErr(deskError(e, t)); setBusy(false); }
  };
  return (
    <Modal onClose={() => !busy && onClose()} maxWidth="max-w-lg">
      <h3 className="text-lg pr-6">{t('bankDesk.expected.confirmTitle')}</h3>
      <p className="text-cream-dim text-sm">
        {t('bankDesk.expected.confirmBody', { deal: wire.dealReference, reference: wire.reference, amount: fmtMoney(wire.amount), currency: wire.currency })}
      </p>
      <ArrivalFields v={v} set={set} />
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onClose} disabled={busy} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={() => void submit()} disabled={busy || !ready} className="btn-gold">{busy ? <Spinner size={14} /> : t('bankDesk.expected.confirm')}</button>
      </div>
    </Modal>
  );
}

/** A wire that matches no expected wire: recorded, so the custody account adds up, and sent back by the bank. */
function UnmatchedForm({ currencies, onClose, onDone }: { currencies: string[]; onClose: () => void; onDone: () => void | Promise<void> }) {
  const { t } = useTranslation();
  const [currency, setCurrency] = useState(currencies.length === 1 ? currencies[0] : '');
  const [v, setV] = useState({ amount: '', valueDate: today(), bankRef: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (patch: Partial<typeof v>) => setV((x) => ({ ...x, ...patch }));
  const ready = !!currency && amountOk(v.amount) && !!v.valueDate && !!v.bankRef.trim();
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.recordUnmatched({ currency, amount: v.amount.trim(), valueDate: v.valueDate, bankRef: v.bankRef.trim(), ...(v.note.trim() ? { note: v.note.trim() } : {}) });
      await onDone();
    } catch (e: any) { setErr(deskError(e, t)); setBusy(false); }
  };
  return (
    <Modal onClose={() => !busy && onClose()} maxWidth="max-w-lg">
      <h3 className="text-lg pr-6">{t('bankDesk.unmatched.title')}</h3>
      <p className="text-cream-dim text-sm">{t('bankDesk.unmatched.body')}</p>
      <div>
        <span className="label block mb-1">{t('bankDesk.col.currency')}</span>
        <SelectModal value={currency} options={currencies.map((c) => ({ value: c, label: c }))}
          placeholder={t('bankDesk.pickCurrency')} title={t('bankDesk.col.currency')} onChange={setCurrency} />
      </div>
      <ArrivalFields v={v} set={set} />
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onClose} disabled={busy} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={() => void submit()} disabled={busy || !ready} className="btn-gold">{busy ? <Spinner size={14} /> : t('bankDesk.unmatched.record')}</button>
      </div>
    </Modal>
  );
}

/** Mark a wire order sent, with the bank's own reference and the date, after a passkey check. Its tokens are then burned. */
function SentForm({ order, onClose, onDone, onChanged }: {
  order: DeskWireOrder; onClose: () => void; onDone: () => void | Promise<void>;
  /** The order changed meanwhile (held, say): the desk reloads behind the dialog. */
  onChanged: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [bankRef, setBankRef] = useState('');
  const [sentDate, setSentDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ready = !!bankRef.trim() && !!sentDate;
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.wireSent(order.id, { bankRef: bankRef.trim(), sentDate });
      await onDone();
    } catch (e: any) {
      setErr(deskError(e, t));
      setBusy(false);
      if (e?.body?.code === 'WIRE_ORDER_NOT_QUEUED') await onChanged();
    }
  };
  const d = order.destination;
  return (
    <Modal onClose={() => !busy && onClose()} maxWidth="max-w-lg">
      <h3 className="text-lg pr-6">{t('bankDesk.orders.sentTitleOne')}</h3>
      <div className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
        <p>{t('bankDesk.orders.sentBody', { amount: money(order.net), currency: order.currency, reference: order.wireReference })}</p>
        <p className="text-cream">{d.holderName}</p>
        <p className="font-mono text-xs">{d.accountNumber}</p>
        {(d.bic || d.bankName) && <p className="text-cream-dim text-xs">{[d.bic, d.bankName].filter(Boolean).join(' · ')}</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label block mb-1">{t('bankDesk.col.bankRef')}</span>
          <input className="field w-full font-mono" value={bankRef} maxLength={64} onChange={(e) => setBankRef(e.target.value)} />
        </label>
        <label className="block">
          <span className="label block mb-1">{t('bankDesk.col.sentDate')}</span>
          <input className="field w-full" type="date" max={today()} value={sentDate} onChange={(e) => setSentDate(e.target.value)} />
        </label>
      </div>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onClose} disabled={busy} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={() => void submit()} disabled={busy || !ready} className="btn-gold">{busy ? <Spinner size={14} /> : t('bankDesk.orders.markSent')}</button>
      </div>
    </Modal>
  );
}
