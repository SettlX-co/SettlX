import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Repeat } from 'lucide-react';
import { api } from '../api';
import type { B2bSaleView, Contact, Deal, Milestone } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { cents, centsText, saleTranchesCents } from '../b2b-money';
import { canRecordRelease } from '../b2b-sale-actions';
import { fmtMoney } from '../format';
import { StatusPill, dealStateLabel } from './StatusPill';
import { Spinner } from './Loading';
import { useToast } from '../toast';

/**
 * A sale as its trader sees it (spec §6): while it is proposed with no purchase, "Buy for this sale" with the
 * margin per milestone as they type; once linked, the purchase's state, margins and the supplier's payouts.
 * The escrow pays the supplier's share of each released milestone straight to SettlX (the rider the trader signed at
 * acceptance), and SettlX pays the supplier from it; the trader is paid the rest like any seller.
 * Shown to nobody else: the end buyer only gets the "Back-to-back" pill and fee line (DealDetail.tsx). SettlX also
 * sees it, and on a sale whose escrow released money (live, disputed, refunded or completed) can record a release the
 * escrow made whose bookkeeping failed (the platform alarm B2B_RELEASE_UNRECORDED says which sale).
 */
export function B2bSalePanel({ deal, milestones, me, isSettlx, onReload, onOpenDeal }: {
  deal: Deal; milestones: Milestone[]; me?: string; isSettlx?: boolean; onReload: () => unknown; onOpenDeal?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const view = deal.b2b?.side === 'SALE' ? (deal.b2b as B2bSaleView) : null;
  // A purchase is never bought for as a sale, even when its supplier is a trader (server: B2B_SALE_NOT_LINKABLE).
  const canBuy = me === 'SELLER' && deal.state === 'PROPOSED' && deal.settlementChain === 'securex' && !view && deal.b2bRole !== 'PURCHASE';
  const canEdit = me === 'SELLER' && view?.linkState === 'LINKED' && view.purchaseState === 'DRAFT';
  const [trader, setTrader] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [open, setOpen] = useState(false);
  const [supplierId, setSupplierId] = useState('');
  const [asset, setAsset] = useState('');
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // SettlX: a release recorded on chain but not in the database.
  const unreleased = milestones.filter((m) => m.state !== 'RELEASED').sort((a, b) => a.seq - b.seq);
  // Any sale the release watch reads, a refunded one included (b2b-sale-actions.ts).
  const canRecord = !!view && canRecordRelease({ isSettlx: !!isSettlx, linkState: view.linkState ?? null, dealState: deal.state, unreleased: unreleased.length });
  const [recordSeq, setRecordSeq] = useState('');
  const [recordTx, setRecordTx] = useState('');
  const [recordBusy, setRecordBusy] = useState(false);
  const [recordErr, setRecordErr] = useState('');
  const recordRelease = async () => {
    setRecordBusy(true); setRecordErr('');
    try {
      await api.recordSaleRelease(deal.id, Number(recordSeq), recordTx.trim());
      toast.success(t('b2b.sale.record.done'));
      setRecordSeq(''); setRecordTx('');
      await onReload();
    } catch (e: any) {
      setRecordErr(b2bRefusal(e, t) ?? e?.body?.error ?? e.message);
    } finally { setRecordBusy(false); }
  };

  useEffect(() => {
    if (!canBuy) return;
    api.myProfile().then((p) => setTrader(!!p.trader)).catch(() => setTrader(false));
    api.contacts().then(setContacts).catch(() => setContacts([]));
  }, [canBuy]);

  const startEdit = () => {
    setAmounts(Object.fromEntries((view?.margins ?? []).map((m) => [m.seq, m.purchase.replace(/(\.\d{2})\d+$/, '$1')])));
    setErr(''); setOpen(true);
  };

  const tranches = saleTranchesCents(deal.totalAmount, milestones);
  const lines = [...milestones].sort((a, b) => a.seq - b.seq).map((m) => {
    // No tranches (a percentage that is not whole): no preview, the server checks the amounts alone.
    const sale = tranches ? tranches.get(m.seq) ?? 0n : null;
    const mine = cents(amounts[m.seq] ?? '');
    return { m, sale, mine, margin: mine === null || sale === null ? null : sale - mine };
  });
  const valid = lines.length > 0 && lines.every((l) => l.mine !== null && l.mine > 0n && (l.sale === null || l.mine <= l.sale)) && (!!view || !!supplierId);

  const submit = async () => {
    setBusy(true); setErr('');
    const body = lines.map((l) => ({ seq: l.m.seq, amount: (amounts[l.m.seq] ?? '').trim() }));
    try {
      if (view) await api.updatePurchase(deal.id, body);
      else {
        await api.createPurchase(deal.id, { supplierId, amounts: body, ...(asset.trim() ? { assetDescription: asset.trim() } : {}) });
        toast.success(t('b2b.sale.created'));
      }
      setOpen(false);
      await onReload();
    } catch (e: any) {
      setErr(b2bRefusal(e, t) ?? e.message);
    } finally { setBusy(false); }
  };

  if (!view && !(canBuy && trader)) return null;
  const suppliers = contacts.filter((c) => c.userId !== deal.buyerId && c.userId !== deal.sellerId);

  return (
    <section className="panel p-6 space-y-4">
      <h3 className="text-lg inline-flex items-center gap-2"><Repeat size={18} className="text-gold" />{t('b2b.sale.title')}</h3>
      {view ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="label">{t('b2b.sale.purchase')}</span>
            <StatusPill label={dealStateLabel(t, view.purchaseState)} tone={view.purchaseState === 'ACCEPTED' || view.purchaseState === 'ACTIVE' ? 'emerald' : 'gold'} />
            {onOpenDeal && <button className="btn text-sm" onClick={() => onOpenDeal(view.purchaseDealId)}>{t('b2b.sale.open')}</button>}
            {canEdit && !open && <button className="btn text-sm" onClick={startEdit}>{t('b2b.sale.edit')}</button>}
          </div>
          {deal.state === 'PROPOSED' && view.purchaseState !== 'ACCEPTED' && <p className="text-cream-dim text-sm">{t('b2b.sale.acceptAfter')}</p>}
          <table className="w-full text-sm">
            <thead><tr className="text-cream-dim text-left">
              <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.sale.salePays')}</th><th>{t('b2b.sale.amount')}</th><th>{t('b2b.sale.margin')}</th>
            </tr></thead>
            <tbody>{(view.margins ?? []).map((m) => (
              <tr key={m.seq} className="border-t border-ink-600/60">
                <td className="py-1">{m.seq}</td><td>{fmtMoney(m.sale)}</td><td>{fmtMoney(m.purchase)}</td><td>{fmtMoney(m.margin)}</td>
              </tr>
            ))}</tbody>
          </table>
          <div>
            <span className="label block mb-1">{t('b2b.sale.payouts')}</span>
            {view.payouts.length === 0 ? <p className="text-cream-dim/60 text-sm">{t('b2b.sale.noPayouts')}</p> : (
              <ul className="text-sm space-y-1">{view.payouts.map((p) => (
                <li key={p.seq} className="flex items-center gap-2">
                  <span>{p.seq}</span><span>{fmtMoney(p.amount)} {deal.fundingCurrency}</span>
                  <StatusPill label={t(`b2b.purchase.status.${p.status === 'PAID' ? 'PAID' : 'RELEASED'}`)} tone={p.status === 'PAID' ? 'emerald' : 'gold'} />
                </li>
              ))}</ul>
            )}
          </div>
          {canRecord && (
            <div className="space-y-2 border-t border-ink-600/60 pt-4">
              <span className="label block">{t('b2b.sale.record.title')}</span>
              <p className="text-cream-dim text-sm">{t('b2b.sale.record.hint')}</p>
              <div className="flex flex-wrap gap-3 items-end">
                <label className="block">
                  <span className="label block mb-1.5">{t('b2b.sale.milestone')}</span>
                  <select className="field" value={recordSeq} onChange={(e) => setRecordSeq(e.target.value)}>
                    <option value="">—</option>
                    {unreleased.map((m) => <option key={m.seq} value={String(m.seq)}>{m.seq} · {m.title}</option>)}
                  </select>
                </label>
                <label className="block flex-1 min-w-[16rem]">
                  <span className="label block mb-1.5">{t('b2b.sale.record.txHash')}</span>
                  <input className="field w-full font-mono text-xs" value={recordTx} placeholder="0x…" onChange={(e) => setRecordTx(e.target.value)} />
                </label>
                <button className="btn-gold" disabled={recordBusy || !recordSeq || !/^0x[0-9a-fA-F]{64}$/.test(recordTx.trim())} onClick={recordRelease}>
                  {recordBusy ? <Spinner size={13} /> : t('b2b.sale.record.button')}
                </button>
              </div>
              {recordErr && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{recordErr}</p>}
            </div>
          )}
        </>
      ) : !open ? (
        <>
          <p className="text-cream-dim text-sm">{t('b2b.sale.buyHint')}</p>
          <button className="btn-gold" onClick={() => { setErr(''); setOpen(true); }}>{t('b2b.sale.buy')}</button>
        </>
      ) : null}

      {open && (
        <div className="space-y-3">
          {!view && (
            <>
              <label className="block">
                <span className="label block mb-1.5">{t('b2b.sale.supplier')}</span>
                <select className="field w-full" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">{t('b2b.sale.pickSupplier')}</option>
                  {suppliers.map((c) => <option key={c.userId} value={c.userId}>{c.name}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="label block mb-1.5">{t('b2b.sale.assetDescription')}</span>
                <input className="field w-full" value={asset} onChange={(e) => setAsset(e.target.value)} />
              </label>
            </>
          )}
          <table className="w-full text-sm">
            <thead><tr className="text-cream-dim text-left">
              <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.sale.salePays')}</th><th>{t('b2b.sale.amount')}</th><th>{t('b2b.sale.margin')}</th>
            </tr></thead>
            <tbody>{lines.map((l) => (
              <tr key={l.m.seq} className="border-t border-ink-600/60">
                <td className="py-1">{l.m.seq} · {l.m.title}</td>
                <td>{l.sale === null ? '—' : centsText(l.sale)}</td>
                <td><input className="field w-28" inputMode="decimal" value={amounts[l.m.seq] ?? ''}
                  aria-invalid={l.mine === null || l.mine <= 0n || (l.sale !== null && l.mine > l.sale)}
                  onChange={(e) => setAmounts((a) => ({ ...a, [l.m.seq]: e.target.value }))} /></td>
                <td className={l.margin !== null && l.margin < 0n ? 'text-red-600 dark:text-red-400' : ''}>{l.margin === null ? '—' : centsText(l.margin)}</td>
              </tr>
            ))}</tbody>
          </table>
          <p className="text-cream-dim/60 text-xs">{t('b2b.sale.estimate')}</p>
          {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
          <div className="flex gap-3">
            <button className="btn-gold" disabled={!valid || busy} onClick={submit}>
              {busy ? <Spinner size={13} /> : view ? t('b2b.sale.save') : t('b2b.sale.create')}
            </button>
            <button className="btn" onClick={() => setOpen(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
    </section>
  );
}
