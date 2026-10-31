import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Check, Copy, Landmark } from 'lucide-react';
import { api } from './api';
import type { Deal, DealWire, DealWireOrder } from './api';
import { ensureReturnPermit, securexRefusal, withDealKey } from './securex-sign';
import { Spinner } from './components/Loading';
import { StatusPill, wireOrderStatusLabel, wireOrderStatusTone } from './components/StatusPill';
import { fmtMoney } from './format';
import { modeRefusal } from './mode-refusal';

/** Bank money: whole cents. */
const money = (v: string) => fmtMoney(v);
/** Token amounts, at the mirror token's precision. */
const units = (v: string) => fmtMoney(v, 6);
/** A bank date (YYYY-MM-DD) in the reader's own format. */
const day = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString();

/**
 * A public fiat deal's money, by bank wire.
 *
 * The buyer wires the deal's bank, to its custody account, with the deal's
 * own reference; the bank's operators confirm each arrival, and what arrives
 * (less 0.2%) funds the deal. Every payout to the seller and every refund to
 * the buyer leaves as a wire order to the party's bank account, sent by the
 * bank. Both parties see every arrival and every wire order with its status;
 * money that waits for a party's bank account says so to that party only.
 *
 * `me` is null for an operator: everything shown, nothing to do.
 */
export function PublicFiatPanel({ deal, me, finalise, busy: actionBusy, onApprove, onProfile }: {
  deal: Deal; me: 'BUYER' | 'SELLER' | null;
  /** The deal's finalisation proposal, if any: funding is approved by signing it. */
  finalise: { status: string; approvals: Array<{ approver: string }> } | null;
  /** Another action on the deal page is running. */
  busy: string;
  /** Sign activation and the permits, then propose or co-sign finalisation. */
  onApprove: () => void;
  /** Opens the profile, where bank accounts are kept. */
  onProfile?: () => void;
}) {
  const { t } = useTranslation();
  const [wire, setWire] = useState<DealWire | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');

  const beforeFunding = deal.state === 'ACCEPTED';
  const iAmBuyer = me === 'BUYER';

  const refresh = useCallback(async () => {
    try { setWire(await api.dealWire(deal.id)); setFailed(false); } catch { setFailed(true); }
  }, [deal.id]);

  useEffect(() => {
    void refresh();
    const h = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(h);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<DealWire>) => {
    setBusy(label); setError('');
    try { setWire(await fn()); }
    catch (e: any) { setError(modeRefusal(e, t, 'accept')?.text ?? securexRefusal(e) ?? e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(''); }
  };

  // The refund permit first, signed with the key vault (registering the deal
  // key if this is the buyer's first step): whatever arrives can then always
  // be wired back to the buyer's bank account, even if SettlX cancels.
  const openWire = () => run('open', () => withDealKey(deal.id, async () => {
    await ensureReturnPermit(deal.id);
    return api.openDealWire(deal.id);
  }));

  const copy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied((c) => (c === key ? '' : c)), 1500);
  };

  const pct = (bps: number) => String(bps / 100);
  const currency = wire?.currency ?? deal.currency ?? '';
  const missing = !!wire && Number(wire.missing) > 0;
  const approved = !!finalise && finalise.approvals.some((a) => a.approver === 'BUYER');

  const purposeLabel = (o: DealWireOrder) => {
    const base = o.purpose === 'PAYOUT' ? t('fiatDeal.purpose.PAYOUT') : t(`fiatDeal.reason.${o.reason ?? 'REFUND'}`);
    return o.milestoneSeq != null ? `${base} · ${t('fiatDeal.milestone', { seq: o.milestoneSeq })}` : base;
  };

  // A render helper, not a component: a component defined here would remount on every refresh.
  const detail = (k: string, label: string, value: string, mono = true) => (
    <div key={k} className="flex items-end justify-between gap-2 min-w-0">
      <div className="min-w-0">
        <span className="label block mb-0.5">{label}</span>
        <span className={`${mono ? 'font-mono' : ''} text-cream break-all`}>{value}</span>
      </div>
      <button className="btn !p-1.5 shrink-0" onClick={() => copy(k, value)} title={t('common.copy')} aria-label={`${t('common.copy')}: ${label}`}>
        {copied === k ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </div>
  );

  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-1 inline-flex items-center gap-1.5"><Landmark size={16} className="text-gold" />{t('fiatDeal.heading')}</h3>
      {wire && <p className="text-cream-dim text-sm">{t('fiatDeal.fundedBy', { bank: wire.bank.name })}</p>}
      <div className="hr-gold !mx-0 !my-4" />

      <div className="text-sm">
        <div className="label mb-1">{t('fiatDeal.feesLabel')}</div>
        <p>{t('fiatDeal.dealFee', { pct: pct(deal.feeBps) })}</p>
        <p className="text-cream-dim text-xs">{t('fiatDeal.transferFee', { pct: pct(wire?.transferFeeBps ?? 20) })}</p>
      </div>

      {!wire && failed && (
        <p className="mt-5 text-sm text-red-600 dark:text-red-400">{t('fiatDeal.unavailable')}</p>
      )}
      {!wire && !failed && <div className="mt-5"><Spinner size={16} /></div>}

      {/* ---- money that waits for a bank account: each party sees its own ---- */}
      {wire && wire.waitingForBankAccount.map((w) => (
        <div key={w.party} className="mt-5 rounded-xl border border-red-500/40 p-3 text-sm space-y-1">
          <p className="font-medium">{w.party === me ? t('fiatDeal.waitingMine') : t(`fiatDeal.waitingOther.${w.party}`)}</p>
          <p className="text-cream-dim text-xs">{t(`fiatDeal.problem.${w.problem}`)}</p>
          {w.party === me && onProfile && (
            <button className="text-gold hover:text-gold-soft text-xs" onClick={onProfile}>{t('fiatDeal.openAccounts')}</button>
          )}
        </div>
      ))}

      {/* ---- the seller before funding ---- */}
      {wire && me === 'SELLER' && beforeFunding && (
        <p className="mt-5 text-sm text-cream-dim">{t('fiatDeal.sellerWaiting')}</p>
      )}

      {/* ---- the buyer pays by wire ---- */}
      {wire && iAmBuyer && beforeFunding && (
        <div className="mt-6 space-y-4">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowDownToLine size={15} className="text-gold" />{t('fiatDeal.payHeading')}</h4>

          {!wire.expected ? (
            <div className="space-y-2">
              <p className="text-cream-dim text-sm">{t('fiatDeal.openHint')}</p>
              <button disabled={!!busy} className="btn-gold text-sm" onClick={openWire}>
                {busy === 'open' ? <Spinner size={13} /> : t('fiatDeal.open')}
              </button>
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-gold/30 p-4 space-y-3 text-sm">
                <p className="text-cream">{t('fiatDeal.sendExactly', { amount: money(wire.expected.amount), currency })}</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  {detail('holder', t('fiatDeal.holder'), wire.bank.accountHolder, false)}
                  {detail('account', t('fiatDeal.accountNumber'), wire.bank.accountNumber)}
                  {wire.bank.bic && detail('bic', t('fiatDeal.bic'), wire.bank.bic)}
                  {wire.bank.bankName && detail('bank', t('fiatDeal.bankName'), wire.bank.bankName, false)}
                  {detail('amount', t('fiatDeal.amount', { currency }), wire.expected.amount)}
                  {detail('reference', t('fiatDeal.reference'), wire.expected.reference)}
                </div>
                <ul className="text-xs text-cream-dim list-disc pl-5 space-y-1">
                  <li>{t('fiatDeal.referenceHint')}</li>
                  <li>{t('fiatDeal.feeHint', { pct: pct(wire.transferFeeBps) })}</li>
                </ul>
                <div className="flex flex-wrap items-center gap-3">
                  {wire.expected.buyerSentAt ? (
                    <p className="text-cream-dim text-xs flex items-center gap-1.5">
                      <Check size={13} className="text-emerald-600 dark:text-emerald-400" />
                      {t('fiatDeal.sentOn', { date: new Date(wire.expected.buyerSentAt).toLocaleDateString() })}
                    </p>
                  ) : (
                    <button disabled={!!busy} className="btn text-sm" onClick={() => run('sent', () => api.wireSentByBuyer(deal.id))}>
                      {busy === 'sent' ? <Spinner size={13} /> : t('fiatDeal.iSent')}
                    </button>
                  )}
                </div>
              </div>

              <p className="text-sm">{t('fiatDeal.received', { received: units(wire.received), needed: units(wire.needed), currency })}</p>
              {missing ? (
                <p className="text-sm text-cream-dim">{t('fiatDeal.missing', { amount: money(wire.missingWire), currency })}</p>
              ) : (
                <p className="text-sm flex items-center gap-1.5"><Check size={14} className="text-emerald-600 dark:text-emerald-400" />{t('fiatDeal.arrived')}</p>
              )}

              {approved ? (
                <p className="text-cream-dim text-sm">{t('fiatDeal.approvedWaiting')}</p>
              ) : (
                <div className="space-y-2">
                  <p className="text-cream-dim text-xs">
                    {missing ? t('fiatDeal.approveWhenArrived', { amount: money(wire.missingWire), currency }) : t('fiatDeal.approveHint')}
                  </p>
                  <button disabled={!!actionBusy || missing} className="btn-gold text-sm inline-flex items-center gap-2" onClick={onApprove}>
                    {actionBusy ? <Spinner size={13} /> : t('fiatDeal.approve')}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ---- wires in: each arrival the bank confirmed ---- */}
      {wire && wire.arrivals.length > 0 && (
        <div className="mt-6 space-y-3">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowDownToLine size={15} className="text-gold" />{t('fiatDeal.arrivalsHeading')}</h4>
          <ul className="space-y-2">
            {wire.arrivals.map((a) => (
              <li key={a.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-cream">{money(a.amount)} {currency}</span>
                  <span className="text-cream-dim text-xs">{t('fiatDeal.valueDate', { date: day(a.valueDate) })}</span>
                </div>
                <p className="text-cream-dim text-xs">{t('fiatDeal.bankRef', { ref: a.bankRef })}</p>
                <p className="text-cream-dim/70 text-xs">
                  {a.issuedAt && a.issued
                    ? t('fiatDeal.credited', { amount: units(a.issued), currency })
                    : t('fiatDeal.crediting')}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ---- wires out: payouts and refunds, each an order the bank sends ---- */}
      {wire && (wire.orders.length > 0 || !['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(deal.state)) && (
        <div className="mt-6 space-y-3">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowUpFromLine size={15} className="text-gold" />{t('fiatDeal.ordersHeading')}</h4>
          {wire.orders.length === 0 ? (
            <p className="text-cream-dim text-sm">{t('fiatDeal.noOrders')}</p>
          ) : (
            <ul className="space-y-2">
              {wire.orders.map((o) => (
                <li key={o.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-cream">{purposeLabel(o)}</span>
                    {o.keptAsFee
                      ? <StatusPill label={t('fiatDeal.keptAsFee')} tone="neutral" />
                      : <StatusPill label={wireOrderStatusLabel(t, o.status)} tone={wireOrderStatusTone(o.status)} />}
                  </div>
                  {o.keptAsFee ? (
                    <p className="text-cream-dim text-xs">{t('fiatDeal.keptAsFeeHint', { amount: units(o.gross), currency })}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                        {/* Wired once the bank sent it; until then (queued, held, returned) still to wire. */}
                        <span>{t(o.status === 'SENT' ? 'fiatDeal.netWired' : 'fiatDeal.netToWire', { amount: money(o.net), currency })}</span>
                        <span className="text-cream-dim text-xs">{t('fiatDeal.fee', { fee: units(o.fee), gross: units(o.gross) })}</span>
                      </div>
                      {o.bankRef && o.sentDate && (
                        <p className="text-cream-dim text-xs">{t('fiatDeal.sentRef', { ref: o.bankRef, date: day(o.sentDate) })}</p>
                      )}
                      {o.status === 'HELD' && (
                        <p className="text-xs text-red-600 dark:text-red-400">{t(`fiatDeal.held.${o.heldReason ?? 'ACCOUNT'}`)}</p>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && <p className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
