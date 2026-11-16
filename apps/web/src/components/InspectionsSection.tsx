import { useTranslation } from 'react-i18next';
import type { Deal, DealInspections } from '../api';
import { InspectionSiteForm, InspectionSiteSummary, InspectionTermsSummary } from './InspectionSiteForm';

/**
 * A deal's inspected milestones. While the deal is negotiated (DRAFT,
 * PROPOSED) each shows its terms and the site form, editable by the buyer and
 * the seller; once agreed, its terms and its site.
 */
export function InspectionsSection({ deal, data, me, onChanged }: {
  deal: Deal; data: DealInspections;
  /** The session's identity on this deal: BUYER, SELLER, or an operator's institution. */
  me?: string;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const negotiating = deal.state === 'DRAFT' || deal.state === 'PROPOSED';
  const party = me === 'BUYER' || me === 'SELLER';
  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-4">{t('inspections.title')}</h3>
      <div className="space-y-4">
        {data.milestones.map((m) => negotiating ? (
          <InspectionSiteForm key={m.seq} dealId={deal.id} milestone={m} editable={party} onSaved={onChanged} />
        ) : (
          <div key={m.seq} className="rounded-xl border border-ink-600 p-4 space-y-2">
            <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: m.seq, title: m.title })}</div>
            <InspectionTermsSummary milestone={m} />
            <InspectionSiteSummary milestone={m} />
          </div>
        ))}
      </div>
    </section>
  );
}
