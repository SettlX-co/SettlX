import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { B2bPurchaseView, Deal, Milestone } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { fmtMoney } from '../format';
import { StatusPill } from './StatusPill';
import type { PillTone } from './StatusPill';
import { Spinner } from './Loading';
import { useToast } from '../toast';

const STATUS_TONE: Record<string, PillTone> = { WAITING: 'neutral', RELEASED: 'gold', PAID: 'emerald', REFUNDED: 'red' };
const OUTCOME_TONE: Record<string, PillTone> = { PASS: 'emerald', FAIL: 'red', CONDITIONAL: 'gold' };

/**
 * A purchase deal (spec §6). The supplier: covered in escrow or not, how they are paid, and for each milestone the
 * sale's status and inspection outcome (nothing else of the sale). The trader and SettlX: the sale it belongs to and
 * the margins; SettlX closes a dispute on a milestone from here.
 */
export function B2bPurchasePanel({ deal, milestones, me, isSettlx, onReload, onOpenDeal }: {
  deal: Deal; milestones: Milestone[]; me?: string; isSettlx: boolean; onReload: () => unknown; onOpenDeal?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const view = deal.b2b?.side === 'PURCHASE' ? (deal.b2b as B2bPurchaseView) : null;
  if (!view) return null;
  const title = (seq: number) => milestones.find((m) => m.seq === seq)?.title ?? '';
  const resolve = async (seq: number) => {
    setBusy(seq); setErr('');
    try { await api.resolvePurchaseDispute(deal.id, seq); toast.success(t('b2b.purchase.resolved')); await onReload(); }
    catch (e: any) { setErr(b2bRefusal(e, t) ?? e.message); }
    finally { setBusy(null); }
  };

  return (
    <section className="panel p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg inline-flex items-center gap-2"><ShieldCheck size={18} className="text-gold" />{t('b2b.purchase.title')}</h3>
        <StatusPill label={view.covered ? t('b2b.purchase.covered') : t('b2b.purchase.notCovered')} tone={view.covered ? 'emerald' : 'neutral'} />
      </div>
      {me === 'SELLER' && <p className="text-cream-dim text-sm">{t('b2b.purchase.paidWhen')}</p>}
      {view.supplierChannel && (
        <p className="text-sm"><span className="label mr-2">{t('b2b.purchase.paidTo')}</span>{t(`b2b.purchase.channel.${view.supplierChannel}`)}</p>
      )}
      {view.saleDealId && onOpenDeal && (
        <button className="btn text-sm" onClick={() => onOpenDeal(view.saleDealId!)}>{t('b2b.purchase.openSale')}</button>
      )}
      <table className="w-full text-sm">
        <thead><tr className="text-cream-dim text-left">
          <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.purchase.saleStatus')}</th><th>{t('b2b.purchase.inspection')}</th>
          {view.margins && <th>{t('b2b.sale.margin')}</th>}
          {isSettlx && <th />}
        </tr></thead>
        <tbody>{view.milestones.map((m) => {
          const disputed = milestones.find((x) => x.seq === m.seq)?.state === 'DISPUTED';
          const margin = view.margins?.find((x) => x.seq === m.seq)?.margin;
          return (
            <tr key={m.seq} className="border-t border-ink-600/60">
              <td className="py-1">{m.seq} · {title(m.seq)}</td>
              <td><StatusPill label={t(`b2b.purchase.status.${m.saleStatus}`)} tone={STATUS_TONE[m.saleStatus]} /></td>
              <td>{m.inspectionOutcome ? <StatusPill label={t(`b2b.purchase.outcome.${m.inspectionOutcome}`)} tone={OUTCOME_TONE[m.inspectionOutcome]} /> : '—'}</td>
              {view.margins && <td>{margin ? fmtMoney(margin) : '—'}</td>}
              {isSettlx && <td>{disputed && (
                <button className="btn text-xs" disabled={busy !== null} onClick={() => resolve(m.seq)}>
                  {busy === m.seq ? <Spinner size={12} /> : t('b2b.purchase.resolve')}
                </button>
              )}</td>}
            </tr>
          );
        })}</tbody>
      </table>
      {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
    </section>
  );
}
