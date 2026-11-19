import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Copy } from 'lucide-react';
import { INSPECTION_FILE_KINDS, INSPECTION_VERDICTS } from '@settlx/shared';
import type { InspectionFileKind, InspectionVerdict } from '@settlx/shared';
import { api } from './api';
import type { InspectionOrderDetail, InspectionQueueRow } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import { Checkbox } from './components/Checkbox';
import { ConfirmDialog } from './components/Modal';
import { SelectModal } from './components/SelectModal';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { usePolling } from './usePolling';
import { inspectionRefusal } from './inspection-refusal';

const ENDED = new Set(['CLOSED', 'CANCELLED']);
const emptyOffer = () => ({
  company: '', providerRef: '', price: '', proposedDate: '', validUntil: '', accreditation: '', rating: '', includes: '', excludes: '',
});
type OfferForm = ReturnType<typeof emptyOffer>;
const orNull = (v: string) => (v.trim() ? v.trim() : null);

/**
 * The SettlX operator's inspection console: the order queue, and each order
 * carried to outspection.com by hand -- the request laid out as Outspection's
 * form, ready to copy, then Outspection's reference, the offers, the
 * inspection date once paid, the files, the result per criterion and the
 * verdict -- and the refunds a cancellation after acceptance leaves owing,
 * paid by SettlX outside the escrow; an order whose charge the parties spent
 * paying someone else is cancelled owing nothing. SettlX operators only
 * (server: requireSettlx).
 */
export function Inspections({ onOpenDeal }: { onOpenDeal: (dealId: string) => void }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<InspectionQueueRow[]>([]);
  const [showEnded, setShowEnded] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [settling, setSettling] = useState(false);
  const toast = useToast();
  const load = () => { api.inspectionQueue(showEnded).then((r) => { setRows(r); setErr(''); }).catch((e) => setErr(e.message)); };
  useEffect(() => { load(); }, [showEnded]);
  usePolling(load, 30_000);

  // Top-ups the buyers signed that the chain has not yet confirmed: asks it again, deal by deal. Never charges anything twice.
  const settleTopUps = async () => {
    setSettling(true);
    try {
      const r = await api.reconcileTopUps();
      toast.success(t('inspections.console.topUpsSettled', { count: r.reconciled.length }));
    } catch (e: any) { toast.error(inspectionRefusal(e, t) ?? e.message); }
    finally { setSettling(false); }
  };

  if (openId) return <OrderPage orderId={openId} onBack={() => { setOpenId(null); load(); }} onOpenDeal={onOpenDeal} />;
  return (
    <div>
      <PageHeader title={t('inspections.console.title')} subtitle={t('inspections.console.subtitle')} />
      <section className="panel p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Checkbox checked={showEnded} onChange={setShowEnded} label={t('inspections.console.showEnded')} />
          <button className="btn text-sm" disabled={settling} onClick={settleTopUps}>
            {settling ? <Spinner size={13} /> : t('inspections.console.settleTopUps')}
          </button>
        </div>
        {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
        {rows.length === 0 ? <p className="text-cream-dim text-sm">{t('inspections.console.empty')}</p> : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-cream-dim text-xs">
                <th className="py-2">{t('inspections.console.deal')}</th><th>{t('inspections.console.milestone')}</th>
                <th>{t('inspections.console.status')}</th><th>{t('inspections.console.next')}</th><th>{t('inspections.console.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-ink-600/60 cursor-pointer hover:bg-ink-700/30" onClick={() => setOpenId(r.id)}>
                  <td className="py-2 text-cream">{r.dealReference}</td>
                  <td>#{r.milestoneSeq} {r.milestoneTitle}</td>
                  <td>
                    <StatusPill label={t(`inspections.status.${r.status}`)}
                      tone={r.nextActor === 'OPERATOR' ? 'gold' : ENDED.has(r.status) ? 'neutral' : 'steel'} />
                  </td>
                  <td>{r.nextActor ? t(`inspections.console.actor.${r.nextActor}`) : '—'}</td>
                  <td className="text-cream-dim text-xs">{new Date(r.updatedAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function OrderPage({ orderId, onBack, onOpenDeal }: { orderId: string; onBack: () => void; onOpenDeal: (dealId: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [d, setD] = useState<InspectionOrderDetail | null>(null);
  const [busy, setBusy] = useState('');
  const [externalRef, setExternalRef] = useState('');
  const [offer, setOffer] = useState<OfferForm>(emptyOffer());
  const [date, setDate] = useState('');
  const [kind, setKind] = useState<InspectionFileKind>('REPORT_PDF');
  const [results, setResults] = useState<Record<string, { measured: string; ok: boolean; comment: string }>>({});
  const [verdict, setVerdict] = useState<InspectionVerdict | ''>('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [settleOpen, setSettleOpen] = useState(false);
  const [cancelFee, setCancelFee] = useState('');
  const [refundRef, setRefundRef] = useState('');

  const load = async () => {
    const x = await api.inspectionOrder(orderId);
    setD(x);
    setExternalRef((v) => v || x.order.externalRef || '');
    setDate((v) => v || x.order.scheduledFor || '');
  };
  useEffect(() => { load().catch((e) => toast.error(inspectionRefusal(e, t) ?? e.message)); }, [orderId]);

  /** One console step: run it, say so, reload the order. The operator reads the server's sentence on a refusal. */
  const step = async (label: string, fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(label);
    try { await fn(); after?.(); toast.success(t('inspections.console.saved')); await load(); }
    catch (e: any) { toast.error(inspectionRefusal(e, t) ?? e.message); }
    finally { setBusy(''); }
  };

  if (!d) return <Spinner />;
  const { order, deal, milestone, summary, foreignPayee } = d;
  const s = order.status;
  // An accepted order is charged once the fund's charge is recorded: until then the fee may or may not have been taken, so
  // the server refuses scheduling, files and cancellation, and the operator checks the charge first.
  const awaitsCharge = s === 'ACCEPTED' && order.chargeTx === null;
  const charged = (s === 'ACCEPTED' && !awaitsCharge) || s === 'SCHEDULED';
  const cancellable = s === 'REQUESTED' || s === 'QUOTING' || s === 'QUOTED' || charged;
  const row = (name: string) => results[name] ?? { measured: '', ok: true, comment: '' };
  const setRow = (name: string, patch: Partial<{ measured: string; ok: boolean; comment: string }>) =>
    setResults((r) => ({ ...r, [name]: { ...row(name), ...patch } }));
  const reportReady = !!verdict && milestone.criteria.every((c) => row(c.name).measured.trim())
    && order.files.some((f) => f.kind === 'REPORT_PDF');
  const copy = async () => { await navigator.clipboard.writeText(summary.text); toast.success(t('common.copied')); };
  const field = (key: keyof OfferForm, label: string, type = 'text') => (
    <label className="block" key={key}>
      <span className="label block mb-1.5">{label}</span>
      <input type={type} className="field w-full" value={offer[key]} onChange={(e) => setOffer({ ...offer, [key]: e.target.value })} />
    </label>
  );

  return (
    <div className="space-y-6">
      <button className="text-cream-dim hover:text-cream text-sm inline-flex items-center gap-1.5" onClick={onBack}>
        <ArrowLeft size={14} />{t('inspections.console.back')}
      </button>
      <PageHeader title={`${deal.reference} · #${milestone.seq} ${milestone.title}`}
        subtitle={<StatusPill label={t(`inspections.status.${s}`)} tone={ENDED.has(s) ? 'neutral' : 'gold'} />}
        action={<button className="btn text-sm" onClick={() => onOpenDeal(deal.id)}>{t('inspections.console.openDeal')}</button>} />

      <section className="panel p-6 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-lg">{t('inspections.console.summary')}</h3>
          <button className="btn text-sm inline-flex items-center gap-1.5" onClick={copy}><Copy size={14} />{t('inspections.console.copy')}</button>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-[16rem_1fr] gap-x-4 gap-y-1.5 text-sm">
          {summary.fields.map((f) => (
            <Fragment key={f.label}>
              <dt className="text-cream-dim">{f.label}</dt>
              <dd className="text-cream select-all">{f.value}</dd>
            </Fragment>
          ))}
        </dl>
      </section>

      {(s === 'REQUESTED' || s === 'QUOTING' || s === 'QUOTED') && (
        <section className="panel p-6 space-y-3">
          <label className="block max-w-md">
            <span className="label block mb-1.5">{t('inspections.console.externalRef')}</span>
            <input className="field w-full" value={externalRef} onChange={(e) => setExternalRef(e.target.value)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !externalRef.trim()}
            onClick={() => step('ref', () => api.markInspectionQuoting(order.id, externalRef.trim()))}>
            {busy === 'ref' ? <Spinner size={13} /> : t('inspections.console.saveRef')}
          </button>
        </section>
      )}

      <section className="panel p-6 space-y-3">
        <h3 className="text-lg">{t('inspections.offers')}</h3>
        {order.offers.length === 0 ? <p className="text-cream-dim text-sm">{t('inspections.noOffers')}</p> : (
          <ul className="space-y-1.5 text-sm">
            {order.offers.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center gap-2">
                <span className="text-cream">{o.company}</span>
                <span>{o.price} {o.currency}</span>
                {o.validUntil && <span className="text-cream-dim text-xs">{t('inspections.validUntil')}: {o.validUntil}</span>}
                <StatusPill label={t(`inspections.offerStatus.${o.status}`)}
                  tone={o.status === 'ACCEPTED' ? 'emerald' : o.status === 'OPEN' ? 'gold' : 'neutral'} />
              </li>
            ))}
          </ul>
        )}
        {(s === 'QUOTING' || s === 'QUOTED') && (
          <div className="space-y-3 pt-3 border-t border-ink-600/60">
            <span className="label block">{t('inspections.console.addOffer')}</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {field('company', t('inspections.console.company'))}
              {field('providerRef', t('inspections.console.providerRef'))}
              {field('price', t('inspections.console.price', { currency: deal.currency }))}
              {field('proposedDate', t('inspections.proposedDate'), 'date')}
              {field('validUntil', t('inspections.validUntil'), 'date')}
              {field('accreditation', t('inspections.accreditation'))}
              {field('rating', t('inspections.console.rating'))}
              {field('includes', t('inspections.includes'))}
              {field('excludes', t('inspections.excludes'))}
            </div>
            <button className="btn-gold text-sm" disabled={!!busy || !offer.company.trim() || !offer.price.trim()}
              onClick={() => step('offer', () => api.addInspectionOffer(order.id, {
                company: offer.company.trim(), price: offer.price.trim(), currency: deal.currency,
                providerRef: orNull(offer.providerRef), proposedDate: orNull(offer.proposedDate), validUntil: orNull(offer.validUntil),
                accreditation: orNull(offer.accreditation), rating: orNull(offer.rating),
                includes: orNull(offer.includes), excludes: orNull(offer.excludes),
              }), () => setOffer(emptyOffer()))}>
              {busy === 'offer' ? <Spinner size={13} /> : t('inspections.console.saveOffer')}
            </button>
          </div>
        )}
      </section>

      {foreignPayee && (
        // The buyer and the seller spent the order's charge paying someone else: no fee to confirm, nothing owed either way.
        // The server proves it from the chain again before it cancels anything.
        <section className="panel p-6 space-y-3">
          <p className="text-sm text-cream-dim">{t('inspections.console.foreignPayee')}</p>
          <button className="btn text-sm border-red-500/40 hover:border-red-400 hover:text-red-300" disabled={!!busy}
            onClick={() => setSettleOpen(true)}>
            {t('inspections.console.settleForeign')}
          </button>
        </section>
      )}
      {settleOpen && (
        <ConfirmDialog title={t('inspections.console.settleForeignTitle')} message={t('inspections.console.settleForeignBody')}
          confirmLabel={t('inspections.console.settleForeign')} cancelLabel={t('common.cancel')} danger busy={busy === 'settleForeign'}
          onCancel={() => setSettleOpen(false)}
          onConfirm={() => step('settleForeign', () => api.settleForeignInspectionCharge(order.id), () => setSettleOpen(false))} />
      )}

      {awaitsCharge && !foreignPayee && (
        <section className="panel p-6 space-y-3">
          <p className="text-sm text-cream-dim">{t('inspections.chargeConfirming')}</p>
          {order.chargeAttemptAt && (
            <button className="btn text-sm" disabled={!!busy} onClick={() => step('reconcile', () => api.reconcileInspectionCharge(order.id))}>
              {busy === 'reconcile' ? <Spinner size={13} /> : t('inspections.console.reconcileCharge')}
            </button>
          )}
        </section>
      )}

      {charged && (
        <section className="panel p-6 space-y-3">
          <p className="text-sm text-cream-dim">{t('inspections.feeCharged', { fee: order.feeAmount ?? '0', currency: deal.currency })}</p>
          <label className="block max-w-xs">
            <span className="label block mb-1.5">{t('inspections.console.scheduleDate')}</span>
            <input type="date" className="field w-full" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !date}
            onClick={() => step('schedule', () => api.scheduleInspection(order.id, date))}>
            {busy === 'schedule' ? <Spinner size={13} /> : t('inspections.console.markScheduled')}
          </button>
        </section>
      )}

      {(charged || s === 'REPORTED') && (
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.files')}</h3>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-56">
              <span className="label block mb-1.5">{t('inspections.console.fileKind')}</span>
              <SelectModal value={kind} options={INSPECTION_FILE_KINDS.map((k) => ({ value: k, label: t(`inspections.fileKind.${k}`) }))}
                placeholder={t('inspections.console.fileKind')} title={t('inspections.console.fileKind')}
                onChange={(v) => setKind(v as InspectionFileKind)} />
            </label>
            <label className="btn text-sm cursor-pointer">
              {busy === 'upload' ? <Spinner size={13} /> : t('inspections.console.upload')}
              <input type="file" className="hidden" disabled={!!busy} onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) step('upload', () => api.uploadInspectionFile(order.id, kind, f));
              }} />
            </label>
          </div>
          <ul className="text-sm space-y-1">
            {order.files.map((f) => (
              <li key={f.id} className="text-cream-dim">
                {t('inspections.fileVersion', { kind: t(`inspections.fileKind.${f.kind}`), version: f.version })} · {f.filename}
                {' · '}<span className="font-mono text-xs">sha256 {f.sha256.slice(0, 16)}…</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s === 'SCHEDULED' && (
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.results')}</h3>
          <div className="space-y-2">
            {milestone.criteria.map((c) => (
              <div key={c.name} className="grid grid-cols-1 sm:grid-cols-[12rem_10rem_auto_1fr] gap-2 items-center">
                <span className="text-sm text-cream">
                  {c.name} <span className="text-cream-dim text-xs">{[c.target, c.limit].filter(Boolean).join(' / ')} {c.unit}</span>
                </span>
                <input className="field" placeholder={t('inspections.measured')} value={row(c.name).measured}
                  onChange={(e) => setRow(c.name, { measured: e.target.value })} />
                <Checkbox checked={row(c.name).ok} onChange={(ok) => setRow(c.name, { ok })} label={t('inspections.within')} />
                <input className="field" placeholder={t('inspections.comment')} value={row(c.name).comment}
                  onChange={(e) => setRow(c.name, { comment: e.target.value })} />
              </div>
            ))}
          </div>
          <label className="block w-56">
            <span className="label block mb-1.5">{t('inspections.console.verdict')}</span>
            <SelectModal value={verdict} options={INSPECTION_VERDICTS.map((v) => ({ value: v, label: t(`inspections.verdict.${v}`) }))}
              placeholder={t('inspections.console.verdict')} title={t('inspections.console.verdict')}
              onChange={(v) => setVerdict(v as InspectionVerdict)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !reportReady}
            onClick={() => step('publish', () => api.publishInspectionReport(order.id, verdict as InspectionVerdict,
              milestone.criteria.map((c) => ({
                criterion: c.name, measured: row(c.name).measured.trim(), ok: row(c.name).ok, comment: row(c.name).comment.trim() || null,
              }))))}>
            {busy === 'publish' ? <Spinner size={13} /> : t('inspections.console.publish')}
          </button>
        </section>
      )}

      {s === 'REPORTED' && (
        <section className="panel p-6 flex flex-wrap items-center gap-3">
          {order.verdict && (
            <StatusPill label={t(`inspections.verdict.${order.verdict}`)}
              tone={order.verdict === 'PASS' ? 'emerald' : order.verdict === 'FAIL' ? 'red' : 'gold'} />
          )}
          <button className="btn text-sm" disabled={!!busy} onClick={() => step('close', () => api.closeInspection(order.id))}>
            {busy === 'close' ? <Spinner size={13} /> : t('inspections.console.close')}
          </button>
        </section>
      )}

      {s === 'CANCELLED' && order.refundDue && (
        // The escrow cannot put money back into the fund: SettlX pays this outside it, and records the payment here.
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.console.refundTitle')}</h3>
          <p className="text-sm text-cream-dim">{t('inspections.console.refundDue', {
            fee: order.feeAmount ?? '0', kept: order.cancellationFee ?? '0',
            due: order.refundDue, currency: deal.currency,
          })}</p>
          {order.refundPaidAt ? (
            <p className="text-sm text-emerald-700 dark:text-emerald-300">
              {t('inspections.console.refundPaidLine', { date: new Date(order.refundPaidAt).toLocaleDateString(), reference: order.refundRef ?? '' })}
            </p>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              <label className="block w-80">
                <span className="label block mb-1.5">{t('inspections.console.refundReference')}</span>
                <input className="field w-full" value={refundRef} onChange={(e) => setRefundRef(e.target.value)} />
              </label>
              <button className="btn-gold text-sm" disabled={!!busy || !refundRef.trim()}
                onClick={() => step('refund', () => api.markInspectionRefundPaid(order.id, refundRef.trim()), () => setRefundRef(''))}>
                {busy === 'refund' ? <Spinner size={13} /> : t('inspections.console.markRefundPaid')}
              </button>
            </div>
          )}
        </section>
      )}

      {/* The usual cancellation is refused on such an order: what its charge took is no fee to work a refund out from. */}
      {cancellable && !foreignPayee && (
        <div>
          <button className="btn text-sm border-red-500/40 hover:border-red-400 hover:text-red-300" disabled={!!busy}
            onClick={() => { setCancelFee(''); setCancelOpen(true); }}>
            {t('inspections.console.cancel')}
          </button>
        </div>
      )}
      {cancelOpen && (
        <ConfirmDialog title={t('inspections.console.cancelTitle')} message={t('inspections.console.cancelBody')}
          confirmLabel={t('inspections.console.cancel')} cancelLabel={t('common.cancel')} danger busy={busy === 'cancel'}
          confirmDisabled={charged && !cancelFee.trim()}
          onCancel={() => setCancelOpen(false)}
          onConfirm={() => step('cancel', () => api.cancelInspection(order.id, charged ? cancelFee.trim() : null), () => setCancelOpen(false))}>
          {charged && (
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.console.cancellationFee', { currency: deal.currency })}</span>
              <input className="field w-full" value={cancelFee} onChange={(e) => setCancelFee(e.target.value)} />
            </label>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
