import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { INSPECTION_PACKING_TYPES, INSPECTION_QUANTITY_UNITS, INSPECTION_SCOPES, parseInspectionTerms } from '@settlx/shared';
import type {
  InspectionCriterion, InspectionGoods, InspectionPackingType, InspectionQuantityUnit, InspectionScope, InspectionTerms,
} from '@settlx/shared';
import { Checkbox } from './Checkbox';
import { SelectModal } from './SelectModal';

/** A milestone's inspection as the buyer drafts it; null when the milestone is not inspected. */
export type InspectionDraft = InspectionTerms | null;

/** The server's own rule (parseInspectionTerms), so the form never sends what the server refuses. */
export function inspectionDraftValid(d: InspectionDraft): boolean {
  return d === null || parseInspectionTerms(d).ok;
}

const EMPTY_CRITERION: InspectionCriterion = { name: '', target: '', limit: '', unit: '' };

/**
 * The Inspection toggle under a milestone, opening the quantity and packing
 * to inspect (Outspection's form asks for both, and they become terms the
 * seller accepts), the scopes and the contract criteria.
 */
export function InspectionTermsEditor({ value, onChange }: { value: InspectionDraft; onChange: (v: InspectionDraft) => void }) {
  const { t } = useTranslation();
  const setScope = (s: InspectionScope, on: boolean) => {
    if (!value) return;
    onChange({ ...value, scopes: on ? [...value.scopes, s] : value.scopes.filter((x) => x !== s) });
  };
  const setCriterion = (i: number, patch: Partial<InspectionCriterion>) => {
    if (!value) return;
    onChange({ ...value, criteria: value.criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  };
  const setGoods = (patch: Partial<InspectionGoods>) => {
    if (!value) return;
    onChange({ ...value, goods: { ...value.goods, ...patch } });
  };
  return (
    <div className="mt-2 pl-9 space-y-3">
      <Checkbox checked={value !== null} label={t('inspections.toggle')} hint={t('inspections.toggleHint')}
        onChange={(on) => onChange(on ? {
          scopes: ['quantity', 'condition'], criteria: [], goods: { quantity: '', unit: 't', packing: 'bulk', packingDetail: '' },
        } : null)} />
      {value && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.quantity')}</span>
              <input className="field w-full" inputMode="decimal" value={value.goods.quantity}
                onChange={(e) => setGoods({ quantity: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.unit')}</span>
              <SelectModal value={value.goods.unit}
                options={INSPECTION_QUANTITY_UNITS.map((u) => ({ value: u, label: t(`inspections.units.${u}`) }))}
                placeholder={t('inspections.unit')} title={t('inspections.unit')}
                onChange={(v) => setGoods({ unit: v as InspectionQuantityUnit })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.packing')}</span>
              <SelectModal value={value.goods.packing}
                options={INSPECTION_PACKING_TYPES.map((p) => ({ value: p, label: t(`inspections.packingTypes.${p}`) }))}
                placeholder={t('inspections.packing')} title={t('inspections.packing')}
                onChange={(v) => setGoods({ packing: v as InspectionPackingType })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.packingDetail')}</span>
              <input className="field w-full" value={value.goods.packingDetail}
                onChange={(e) => setGoods({ packingDetail: e.target.value })} />
            </label>
          </div>
          <div>
            <span className="label block mb-1.5">{t('inspections.scopesLabel')}</span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {INSPECTION_SCOPES.map((s) => (
                <Checkbox key={s} checked={value.scopes.includes(s)} onChange={(on) => setScope(s, on)} label={t(`inspections.scope.${s}`)} />
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <span className="label block">{t('inspections.criteriaLabel')}</span>
            {value.criteria.map((c, i) => (
              <div key={i} className="grid grid-cols-[1fr_5rem_5rem_4rem_auto] gap-2 items-center">
                <input className="field" placeholder={t('inspections.criterionName')} value={c.name}
                  onChange={(e) => setCriterion(i, { name: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionTarget')} value={c.target}
                  onChange={(e) => setCriterion(i, { target: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionLimit')} value={c.limit}
                  onChange={(e) => setCriterion(i, { limit: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionUnit')} value={c.unit}
                  onChange={(e) => setCriterion(i, { unit: e.target.value })} />
                <button type="button" className="icon-btn hover:!text-red-400" aria-label={t('common.remove')}
                  onClick={() => onChange({ ...value, criteria: value.criteria.filter((_, j) => j !== i) })}><X size={14} /></button>
              </div>
            ))}
            <p className="text-cream-dim/60 text-xs">{t('inspections.criteriaHint')}</p>
            <button type="button" className="text-gold hover:text-gold-soft text-sm"
              onClick={() => onChange({ ...value, criteria: [...value.criteria, { ...EMPTY_CRITERION }] })}>
              {t('inspections.addCriterion')}
            </button>
          </div>
          {!inspectionDraftValid(value) && <p className="text-red-600 dark:text-red-400 text-xs">{t('inspections.termsInvalid')}</p>}
        </div>
      )}
    </div>
  );
}
