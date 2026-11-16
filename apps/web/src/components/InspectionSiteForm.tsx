import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { INSPECTION_SITE_TYPES, parseInspectionSite, parseInspectionWindow } from '@settlx/shared';
import type { InspectionSite, InspectionSiteType, InspectionWindow } from '@settlx/shared';
import { api, COUNTRIES } from '../api';
import type { InspectionMilestoneView } from '../api';
import { inspectionRefusal } from '../inspection-refusal';
import { useToast } from '../toast';
import { SelectModal } from './SelectModal';
import { Spinner } from './Loading';

const EMPTY_SITE: InspectionSite = { country: '', city: '', siteType: 'port', address: '', contactName: '', contactPhone: '' };
const today = () => new Date().toISOString().slice(0, 10);

/** What the buyer asked to be checked on a milestone: the quantity and packing, the scopes and the contract criteria. */
export function InspectionTermsSummary({ milestone }: { milestone: InspectionMilestoneView }) {
  const { t } = useTranslation();
  const g = milestone.goods;
  return (
    <div className="text-sm space-y-1">
      {g && (
        <div className="text-cream-dim">
          {t('inspections.goodsLine', {
            quantity: g.quantity, unit: t(`inspections.units.${g.unit}`), packing: t(`inspections.packingTypes.${g.packing}`),
          })}{g.packingDetail ? ` (${g.packingDetail})` : ''}
        </div>
      )}
      <div className="text-cream-dim">
        {t('inspections.scopesLabel')}: {milestone.scopes.map((s) => t(`inspections.scope.${s}`)).join(', ')}
      </div>
      {milestone.criteria.length === 0 ? (
        <div className="text-cream-dim/60 text-xs">{t('inspections.noCriteria')}</div>
      ) : (
        <ul className="text-xs text-cream-dim list-disc pl-5">
          {milestone.criteria.map((c) => (
            <li key={c.name}>{c.name}: {[c.target, c.limit].filter(Boolean).join(' / ')} {c.unit}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Where and when the goods can be inspected, once given. */
export function InspectionSiteSummary({ milestone }: { milestone: InspectionMilestoneView }) {
  const { t, i18n } = useTranslation();
  const { site, window } = milestone;
  if (!site || !window) return <p className="text-cream-dim/60 text-xs">{t('inspections.siteMissing')}</p>;
  const country = COUNTRIES.find((c) => c.code === site.country)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? site.country;
  return (
    <div className="text-xs text-cream-dim space-y-0.5">
      <div>{t('inspections.siteLine', { siteType: t(`inspections.siteTypes.${site.siteType}`), address: site.address, city: site.city, country })}</div>
      <div>{t('inspections.windowLine', { from: window.from, to: window.to })}</div>
      <div>{t('inspections.contactLine', { name: site.contactName, phone: site.contactPhone })}</div>
    </div>
  );
}

/**
 * Where and when a milestone's goods can be inspected, entered by the seller
 * (or the buyer) while the deal is negotiated. The seller cannot accept the
 * deal until every inspected milestone has one (server: INSPECTION_SITE_REQUIRED).
 */
export function InspectionSiteForm({ dealId, milestone, editable, onSaved }: {
  dealId: string; milestone: InspectionMilestoneView; editable: boolean; onSaved: () => Promise<void> | void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [site, setSite] = useState<InspectionSite>(milestone.site ?? EMPTY_SITE);
  const [win, setWin] = useState<InspectionWindow>(milestone.window ?? { from: '', to: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const valid = parseInspectionSite(site).ok && parseInspectionWindow(win, today()).ok;
  const countryOptions = COUNTRIES.map((c) => ({ value: c.code, label: i18n.language === 'fr' ? c.fr : c.en }));
  const typeOptions = INSPECTION_SITE_TYPES.map((s) => ({ value: s, label: t(`inspections.siteTypes.${s}`) }));

  const save = async () => {
    setBusy(true); setErr('');
    try {
      await api.setInspectionSite(dealId, milestone.seq, site, win);
      toast.success(t('inspections.siteSaved'));
      await onSaved();
    } catch (e: any) {
      setErr(inspectionRefusal(e, t) ?? e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-ink-600 p-4 space-y-3">
      <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: milestone.seq, title: milestone.title })}</div>
      <InspectionTermsSummary milestone={milestone} />
      {!editable ? <InspectionSiteSummary milestone={milestone} /> : (
        <>
          <p className="text-cream-dim text-xs">{t('inspections.siteHint')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.country')}</span>
              <SelectModal value={site.country} options={countryOptions} placeholder={t('inspections.country')} title={t('inspections.country')}
                searchPlaceholder={t('deals.searchCountryPlaceholder')} onChange={(country) => setSite({ ...site, country })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.city')}</span>
              <input className="field w-full" value={site.city} onChange={(e) => setSite({ ...site, city: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.siteType')}</span>
              <SelectModal value={site.siteType} options={typeOptions} placeholder={t('inspections.siteType')} title={t('inspections.siteType')}
                onChange={(v) => setSite({ ...site, siteType: v as InspectionSiteType })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.address')}</span>
              <input className="field w-full" value={site.address} onChange={(e) => setSite({ ...site, address: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.contactName')}</span>
              <input className="field w-full" value={site.contactName} onChange={(e) => setSite({ ...site, contactName: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.contactPhone')}</span>
              <input type="tel" className="field w-full" value={site.contactPhone} onChange={(e) => setSite({ ...site, contactPhone: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.windowFrom')}</span>
              <input type="date" className="field w-full" min={today()} value={win.from} onChange={(e) => setWin({ ...win, from: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.windowTo')}</span>
              <input type="date" className="field w-full" min={win.from || today()} value={win.to} onChange={(e) => setWin({ ...win, to: e.target.value })} />
            </label>
          </div>
          {!valid && <p className="text-cream-dim/70 text-xs">{t('inspections.siteIncomplete')}</p>}
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button className="btn-gold text-sm" disabled={busy || !valid} onClick={save}>
            {busy ? <Spinner size={13} /> : t('inspections.saveSite')}
          </button>
        </>
      )}
    </div>
  );
}
