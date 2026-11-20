import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardCheck } from 'lucide-react';
import { api } from '../api';
import type { InspectionInboxItem } from '../api';
import { usePolling } from '../usePolling';
import { StatusPill } from './StatusPill';

/**
 * The inspection steps waiting on this buyer or seller across their deals:
 * how an inspection reaches whoever acts next, the app having no push channel
 * (server: GET /v1/inspections/inbox). Nothing shows when nothing waits.
 */
export function InspectionInbox({ onOpen }: { onOpen: (dealId: string) => void }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<InspectionInboxItem[]>([]);
  const load = () => { api.inspectionInbox().then(setItems).catch(() => { /* a failed poll keeps what was shown */ }); };
  useEffect(() => { load(); }, []);
  usePolling(load, 30_000);
  if (items.length === 0) return null;
  return (
    <section className="panel p-5 mb-6 border-gold/30">
      <h3 className="text-sm font-medium mb-3 inline-flex items-center gap-2">
        <ClipboardCheck size={15} className="text-gold" />{t('inspections.inboxTitle')}
      </h3>
      <ul className="space-y-1.5">
        {items.map((i) => (
          <li key={`${i.dealId}-${i.seq}-${i.kind}`}>
            <button className="text-sm text-cream hover:text-gold text-left inline-flex items-center gap-2" onClick={() => onOpen(i.dealId)}>
              {t(`inspections.inbox.${i.kind}`, { reference: i.reference, seq: i.seq })}
              {i.verdict && (
                <StatusPill label={t(`inspections.verdict.${i.verdict}`)}
                  tone={i.verdict === 'PASS' ? 'emerald' : i.verdict === 'FAIL' ? 'red' : 'gold'} />
              )}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
