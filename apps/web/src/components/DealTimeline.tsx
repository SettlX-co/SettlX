import { CheckCircle2, Circle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Deal } from '../api';
import type { PillTone } from './StatusPill';

// The "happy path" of a deal, in order. Each step's timestamp lives on a real
// column (createdAt/proposedAt/sellerAcceptedAt/activatedAt/completedAt) —
// no fabricated dates. A step is "reached" purely from whether its timestamp
// is set, so this stays accurate even for deals that predate a given column
// (they simply show as not-yet-reached beyond whatever was already recorded).
const HAPPY_PATH: Array<{ state: string; labelKey: string; at: (d: Deal) => string | null | undefined }> = [
  { state: 'DRAFT', labelKey: 'timeline.draft', at: (d) => d.createdAt },
  { state: 'PROPOSED', labelKey: 'timeline.proposed', at: (d) => d.proposedAt },
  { state: 'ACCEPTED', labelKey: 'timeline.accepted', at: (d) => d.sellerAcceptedAt },
  { state: 'ACTIVE', labelKey: 'timeline.active', at: (d) => d.activatedAt },
  { state: 'COMPLETED', labelKey: 'timeline.completed', at: (d) => d.completedAt },
];

const BRANCH_STATES = new Set(['CANCELLED', 'DISPUTED', 'REFUNDED']);

const DOT_CLASS: Record<PillTone, string> = {
  emerald: 'bg-emerald-600 dark:bg-emerald-400 border-emerald-600 dark:border-emerald-400',
  gold: 'bg-gold border-gold',
  steel: 'bg-steel border-steel',
  red: 'bg-red-600 dark:bg-red-400 border-red-600 dark:border-red-400',
  neutral: 'bg-transparent border-ink-600',
};
const TEXT_CLASS: Record<PillTone, string> = {
  emerald: 'text-emerald-700 dark:text-emerald-300',
  gold: 'text-gold',
  steel: 'text-steel',
  red: 'text-red-700 dark:text-red-300',
  neutral: 'text-cream-dim/60',
};

function branchTone(state: string): PillTone {
  return state === 'REFUNDED' ? 'gold' : 'red'; // CANCELLED/DISPUTED = red, REFUNDED = gold (matches StatusPill)
}

// Compact 0..1 progress fraction for list rows (no room for a full stepper
// there). Branch states (cancelled/disputed/refunded) are excluded from the
// happy-path count entirely — they get their own render in the caller.
export function dealProgressRatio(deal: Deal): number {
  const reachedCount = HAPPY_PATH.filter((step) =>
    step.state === 'COMPLETED' ? deal.state === 'COMPLETED' : !!step.at(deal)).length;
  return reachedCount / HAPPY_PATH.length;
}

export function DealTimeline({ deal }: { deal: Deal }) {
  const { t, i18n } = useTranslation();
  const branch = BRANCH_STATES.has(deal.state) ? deal.state : null;
  const currentIdx = HAPPY_PATH.findIndex((s) => s.state === deal.state);

  const fmt = (iso?: string | null) =>
    iso ? new Date(iso).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB', { day: '2-digit', month: 'short' }) : null;

  return (
    <div className="flex items-start overflow-x-auto py-1">
      {HAPPY_PATH.map((step, i) => {
        const isLast = i === HAPPY_PATH.length - 1 && !branch;
        const at = step.at(deal);
        const reached = step.state === 'COMPLETED' ? deal.state === 'COMPLETED' : !!at;
        const current = !branch && i === currentIdx;
        return (
          <div key={step.state} className="flex items-center flex-shrink-0">
            <div className="flex flex-col items-center gap-1 w-20">
              {reached ? (
                <CheckCircle2 size={18} className={TEXT_CLASS.emerald} />
              ) : (
                <Circle size={18} className={current ? `${TEXT_CLASS.gold} fill-gold/20` : 'text-ink-600'} />
              )}
              <span className={`text-[11px] tracking-wide text-center ${current ? 'text-gold' : reached ? 'text-cream' : 'text-cream-dim/60'}`}>
                {t(step.labelKey)}
              </span>
              <span className="text-[10px] text-cream-dim/50">{fmt(at) ?? '—'}</span>
            </div>
            {!isLast && (
              <div className={`h-px w-8 sm:w-12 -mt-5 ${reached ? 'bg-emerald-600 dark:bg-emerald-400' : 'bg-ink-600'}`} />
            )}
          </div>
        );
      })}
      {branch && (
        <div className="flex items-center flex-shrink-0">
          <div className={`h-px w-8 sm:w-12 -mt-5 ${DOT_CLASS[branchTone(branch)].split(' ')[0]}`} />
          <div className="flex flex-col items-center gap-1 w-24">
            <div className={`w-[18px] h-[18px] rounded-full border-2 ${DOT_CLASS[branchTone(branch)]}`} />
            <span className={`text-[11px] tracking-wide text-center font-medium ${TEXT_CLASS[branchTone(branch)]}`}>
              {t(`timeline.${branch.toLowerCase()}`)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
