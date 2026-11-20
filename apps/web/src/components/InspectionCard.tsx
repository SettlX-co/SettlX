import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { InspectionFileView, InspectionMilestoneView, InspectionOrderView } from '../api';
import { securexRefusal, signOfferFee } from '../securex-sign';
import { inspectionRefusal } from '../inspection-refusal';
import { fmtMoney } from '../format';
import { StatusPill } from './StatusPill';
import type { PillTone } from './StatusPill';
import { ConfirmDialog } from './Modal';
import { Spinner } from './Loading';
import { InspectionSiteSummary, InspectionTermsSummary } from './InspectionSiteForm';

const STEPS = ['REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED', 'REPORTED', 'CLOSED'] as const;
const VERDICT_TONE: Record<string, PillTone> = { PASS: 'emerald', CONDITIONAL: 'gold', FAIL: 'red' };

/** The order that speaks for the milestone: its latest one not cancelled, else its latest (as the server's release gate reads it). */
function currentOrder(orders: InspectionOrderView[]): InspectionOrderView | null {
  const live = orders.filter((o) => o.status !== 'CANCELLED');
  return live[live.length - 1] ?? orders[orders.length - 1] ?? null;
}

/** The server's MAX_CHARGE_SLOT: a milestone takes at most this many orders after its first, and a further reopen is refused. */
const MAX_ORDERS = 8;

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '');

/**
 * One inspected milestone of an agreed deal, for the buyer and the seller
 * (and SettlX, reading): the order's progress, the offers ranked by price
 * then date (the buyer accepts one by signing its fee), the report with its
 * verdict, results and files, and the buyer's choices on a conditional or a
 * failed result, or to waive the inspection.
 */
export function InspectionCard({ dealId, currency, milestone, orders, me, dealState, onChanged }: {
  dealId: string; currency: string; milestone: InspectionMilestoneView; orders: InspectionOrderView[];
  /** BUYER and SELLER act on their own steps; the buyer or SETTLX may open a missing order; anyone else reads. */
  me?: string;
  /** The deal's state: opening an order needs ACTIVE, a waiver ACCEPTED or ACTIVE, the fund's top-up panel ACTIVE or DISPUTED. */
  dealState: string;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  // The refusal's code: FUND_SHORT offers the way to the guaranty fund's top-up (components/TopUpPanel.tsx).
  const [errCode, setErrCode] = useState('');
  const [reserve, setReserve] = useState('');
  const [disputing, setDisputing] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [waiveOpen, setWaiveOpen] = useState(false);
  // The order view an unknown or still-settling charge was refused on: no second accept is offered until it changes.
  const [held, setHeld] = useState('');
  const isBuyer = me === 'BUYER';
  const order = currentOrder(orders);
  const released = milestone.state === 'RELEASED';
  const dealActive = dealState === 'ACTIVE';
  const topUpShown = dealState === 'ACTIVE' || dealState === 'DISPUTED';
  // The server refuses a waiver while an accepted offer's charge is unconfirmed (the fee may yet be handed back).
  const chargeUnconfirmed = orders.some((o) => o.status === 'ACCEPTED' && !o.chargeTx);
  const canWaive = isBuyer && (dealState === 'ACCEPTED' || dealState === 'ACTIVE') && !milestone.waivedAt && !released && !chargeUnconfirmed;

  const orderKey = order ? `${order.id}:${order.status}:${order.updatedAt}` : '';
  const act = async (label: string, fn: () => Promise<unknown>, holdOnCharge = false) => {
    setBusy(label); setErr(''); setErrCode('');
    try { await fn(); await onChanged(); }
    catch (e: any) {
      setErr(inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message);
      const code = e?.body?.code ?? '';
      setErrCode(code);
      if (holdOnCharge && (code === 'INSPECTION_CHARGE_UNCONFIRMED' || code === 'INSPECTION_CHARGE_SETTLING')) setHeld(orderKey);
      // A refusal often means the order moved meanwhile (an offer expired, a status changed): show it as it is now.
      try { await onChanged(); } catch { /* the refusal stays on screen */ }
    }
    finally { setBusy(''); }
  };
  // Held in memory and handed to the browser to save: the server sends it no-store.
  const download = async (f: InspectionFileView) => {
    try {
      const url = URL.createObjectURL(await api.inspectionFile(f.id));
      const a = document.createElement('a');
      a.href = url; a.download = f.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e: any) { setErr(inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message); }
  };
  const refundLine = (o: InspectionOrderView) => o.status === 'CANCELLED' && o.refundDue && (
    <p className="text-xs text-cream-dim">
      {/* The seller is not sent the reference: it names the buyer's account movements. */}
      {o.refundPaidAt
        ? o.refundRef
          ? t('inspections.refundPaid', { amount: fmtMoney(o.refundDue), currency, date: day(o.refundPaidAt), reference: o.refundRef })
          : t('inspections.refundPaidNoRef', { amount: fmtMoney(o.refundDue), currency, date: day(o.refundPaidAt) })
        : t('inspections.refundDue', { amount: fmtMoney(o.refundDue), currency })}
    </p>
  );
  const fileButtons = (o: InspectionOrderView) => o.files.length > 0 && (
    <ul className="flex flex-wrap gap-2">
      {o.files.map((f) => (
        <li key={f.id}>
          <button className="btn !py-1 !px-2 text-xs" title={`sha256 ${f.sha256}`} onClick={() => download(f)}>
            {t('inspections.fileVersion', { kind: t(`inspections.fileKind.${f.kind}`), version: f.version })} · {t('inspections.download')}
          </button>
        </li>
      ))}
    </ul>
  );
  // The milestone's other orders (a failed one before a reinspection, a cancelled one with its refund): what the buyer may still need.
  const earlier = order ? orders.filter((o) => o.id !== order.id) : [];

  const reached = order && order.status !== 'CANCELLED' ? STEPS.indexOf(order.status as (typeof STEPS)[number]) : -1;
  const accepted = order?.offers.find((o) => o.id === order.acceptedOfferId) ?? null;
  const reported = order?.status === 'REPORTED';
  const conditionalOpen = reported && order?.verdict === 'CONDITIONAL' && !order.conditionalAcceptedAt;
  const failed = order?.verdict === 'FAIL' && (order.status === 'REPORTED' || order.status === 'CLOSED');
  const canReopen = !!order && isBuyer && dealActive && orders.length <= MAX_ORDERS && !milestone.waivedAt && !released && (order.status === 'CANCELLED' || failed);

  return (
    <div className="rounded-xl border border-ink-600 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: milestone.seq, title: milestone.title })}</div>
        {order && <StatusPill label={t(`inspections.status.${order.status}`)} tone={order.status === 'CANCELLED' ? 'neutral' : 'gold'} />}
      </div>
      <InspectionTermsSummary milestone={milestone} />
      <InspectionSiteSummary milestone={milestone} />

      {milestone.waivedAt && <p className="text-xs text-cream-dim">{t('inspections.waived', { date: day(milestone.waivedAt) })}</p>}
      {!order && !milestone.waivedAt && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-xs text-cream-dim">{t(dealActive ? 'inspections.notOrderedActive' : 'inspections.notOrderedYet')}</p>
          {(me === 'SETTLX' || isBuyer) && dealActive && (
            <button className="btn !py-1 !px-3 text-xs" disabled={!!busy}
              onClick={() => act('open', () => api.reopenInspection(dealId, milestone.seq))}>
              {busy === 'open' ? <Spinner size={13} /> : t('inspections.createOrder')}
            </button>
          )}
        </div>
      )}

      {order && (
        <ol className="flex flex-wrap gap-1.5 text-[11px]">
          {STEPS.map((s, i) => (
            <li key={s} className={`px-2 py-0.5 rounded-full border ${i <= reached ? 'border-gold/40 text-gold' : 'border-ink-600 text-cream-dim/60'}`}>
              {t(`inspections.status.${s}`)}
            </li>
          ))}
        </ol>
      )}
      {order?.status === 'CANCELLED' && <p className="text-xs text-cream-dim">{t('inspections.cancelledNote')}</p>}
      {order && refundLine(order)}

      {order && (order.status === 'QUOTING' || order.status === 'QUOTED') && (
        <div className="space-y-2">
          <span className="label block">{t('inspections.offers')}</span>
          {order.offers.length === 0 ? <p className="text-xs text-cream-dim">{t('inspections.noOffers')}</p> : order.offers.map((o) => (
            <div key={o.id} className="rounded-lg border border-ink-600/70 p-3 text-sm flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-cream">{o.company} · {fmtMoney(o.price)} {o.currency}</div>
                <div className="text-xs text-cream-dim">
                  {[
                    o.proposedDate && `${t('inspections.proposedDate')}: ${o.proposedDate}`,
                    o.accreditation && `${t('inspections.accreditation')}: ${o.accreditation}`,
                    o.rating && `${t('inspections.rating')}: ${o.rating}/5`,
                    o.validUntil && `${t('inspections.validUntil')}: ${o.validUntil}`,
                  ].filter(Boolean).join(' · ')}
                </div>
                {o.includes && <div className="text-xs text-cream-dim">{t('inspections.includes')}: {o.includes}</div>}
                {o.excludes && <div className="text-xs text-cream-dim">{t('inspections.excludes')}: {o.excludes}</div>}
              </div>
              {o.status !== 'OPEN' ? (
                <StatusPill label={t(`inspections.offerStatus.${o.status}`)} tone="neutral" />
              ) : isBuyer && dealActive && order.status === 'QUOTED' && held !== orderKey && (
                <button className="btn-gold !py-1 !px-3 text-xs" disabled={!!busy}
                  onClick={() => act(`accept ${o.id}`, async () =>
                    api.acceptInspectionOffer(dealId, order.id, o.id, await signOfferFee(dealId, order.id, o.id, o.price)), true)}>
                  {busy === `accept ${o.id}` ? <Spinner size={13} /> : t('inspections.acceptAndSign')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {order?.feeAmount && order.status !== 'CANCELLED' && (order.chargeTx ? (
        <p className="text-xs text-cream-dim">
          {t('inspections.feeCharged', { fee: fmtMoney(order.feeAmount), currency })}{accepted ? ` · ${accepted.company}` : ''}
        </p>
      ) : (
        // feeAmount is set when the offer is accepted, before the charge is confirmed: say only what is known.
        <p className="text-xs text-cream-dim">{t('inspections.chargeConfirming')}</p>
      ))}
      {order?.status === 'SCHEDULED' && order.scheduledFor && (
        <p className="text-xs text-cream-dim">{t('inspections.scheduledFor', { date: order.scheduledFor })}</p>
      )}

      {order?.verdict && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="label">{t('inspections.results')}</span>
            <StatusPill label={t(`inspections.verdict.${order.verdict}`)} tone={VERDICT_TONE[order.verdict]} />
          </div>
          {order.results.length > 0 && (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-cream-dim text-left">
                  <th className="py-1">{t('inspections.criterionName')}</th><th>{t('inspections.measured')}</th>
                  <th>{t('inspections.limit')}</th><th>{t('inspections.results')}</th><th>{t('inspections.comment')}</th>
                </tr>
              </thead>
              <tbody>
                {order.results.map((r) => (
                  <tr key={r.id} className="border-t border-ink-600/60">
                    <td className="py-1 text-cream">{r.criterion}</td>
                    <td>{r.measured}</td>
                    <td>{r.limit ?? ''}</td>
                    <td className={r.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}>
                      {r.ok ? t('inspections.within') : t('inspections.outside')}
                    </td>
                    <td className="text-cream-dim">{r.comment ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {order.verdict === 'PASS' && <p className="text-xs text-emerald-700 dark:text-emerald-300">{t('inspections.pass')}</p>}
          {order.conditionalAcceptedAt && (
            <p className="text-xs text-cream-dim">{t('inspections.conditionalAccepted', { date: day(order.conditionalAcceptedAt) })}</p>
          )}
        </div>
      )}

      {order && order.files.length > 0 && (
        <div className="space-y-1">
          <span className="label block">{t('inspections.files')}</span>
          {fileButtons(order)}
        </div>
      )}

      {isBuyer && conditionalOpen && order && (
        <div className="space-y-2">
          <p className="text-sm">{t('inspections.conditionalPrompt')}</p>
          <textarea className="field w-full text-xs" rows={2} placeholder={t('inspections.reserveNote')}
            value={reserve} onChange={(e) => setReserve(e.target.value)} />
          <button className="btn-gold !py-1 !px-3 text-xs" disabled={!!busy}
            onClick={() => act('reserve', () => api.acceptInspectionWithReserve(dealId, order.id, reserve.trim()))}>
            {busy === 'reserve' ? <Spinner size={13} /> : t('inspections.acceptWithReserve')}
          </button>
        </div>
      )}
      {isBuyer && reported && failed && <p className="text-sm">{t('inspections.failPrompt')}</p>}
      {isBuyer && milestone.state !== 'DISPUTED' && (conditionalOpen || (reported && failed)) && (disputing ? (
        <div className="space-y-2">
          <textarea className="field w-full text-xs" rows={2} placeholder={t('inspections.disputeReason')}
            value={disputeReason} onChange={(e) => setDisputeReason(e.target.value)} />
          <div className="flex gap-2">
            <button className="btn !py-1 !px-3 text-xs border-red-500/40" disabled={!!busy || !disputeReason.trim()}
              onClick={() => act('dispute', async () => {
                await api.disputeMilestone(dealId, milestone.seq, disputeReason.trim());
                setDisputing(false);
              })}>
              {busy === 'dispute' ? <Spinner size={13} /> : t('inspections.dispute')}
            </button>
            <button className="text-cream-dim hover:text-cream text-xs" onClick={() => setDisputing(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      ) : (
        // The milestone dispute needs the seller's delivery claim first (server: milestone must be CLAIMED).
        <button className="btn !py-1 !px-3 text-xs border-red-500/40" disabled={!!busy || milestone.state !== 'CLAIMED'}
          title={milestone.state !== 'CLAIMED' ? t('inspections.disputeNeedsClaim') : undefined} onClick={() => setDisputing(true)}>
          {t('inspections.dispute')}
        </button>
      ))}

      <div className="flex flex-wrap gap-2">
        {canReopen && (
          <button className="btn !py-1 !px-3 text-xs" disabled={!!busy}
            onClick={() => act('reopen', () => api.reopenInspection(dealId, milestone.seq))}>
            {busy === 'reopen' ? <Spinner size={13} /> : t('inspections.reopen')}
          </button>
        )}
        {canWaive && (
          <button className="text-cream-dim hover:text-cream text-xs underline" disabled={!!busy} onClick={() => setWaiveOpen(true)}>
            {t('inspections.waive')}
          </button>
        )}
      </div>

      {earlier.length > 0 && (
        <div className="space-y-2 border-t border-ink-600/60 pt-2">
          {earlier.map((o) => (
            <div key={o.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill label={t(`inspections.status.${o.status}`)} tone={o.status === 'CANCELLED' ? 'neutral' : 'gold'} />
                {o.verdict && <StatusPill label={t(`inspections.verdict.${o.verdict}`)} tone={VERDICT_TONE[o.verdict]} />}
                <span className="text-xs text-cream-dim">{day(o.createdAt)}</span>
              </div>
              {refundLine(o)}
              {fileButtons(o)}
            </div>
          ))}
        </div>
      )}

      {waiveOpen && (
        <ConfirmDialog
          title={t('inspections.waiveTitle', { seq: milestone.seq })} message={t('inspections.waiveBody')}
          confirmLabel={t('inspections.waive')} cancelLabel={t('common.cancel')} danger busy={busy === 'waive'}
          onCancel={() => setWaiveOpen(false)}
          onConfirm={async () => { await act('waive', () => api.waiveInspection(dealId, milestone.seq)); setWaiveOpen(false); }} />
      )}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {errCode === 'FUND_SHORT' && isBuyer && topUpShown && (
        <button className="btn !py-1 !px-3 text-xs"
          onClick={() => document.getElementById('guaranty-fund')?.scrollIntoView({ behavior: 'smooth' })}>
          {t('inspections.topUpFund')}
        </button>
      )}
    </div>
  );
}
