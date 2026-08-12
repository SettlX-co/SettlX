import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api';
import { fmtMoney } from './format';
import { useTranslation } from 'react-i18next';
import { dealStateTone, dealStateLabel, TONE_BAR_CLASS } from './components/StatusPill';
import { TileSkeleton, Skeleton } from './components/Loading';
import { TrendingUp, Users, AlertTriangle, Landmark, RefreshCw, Wand2, X } from 'lucide-react';
import { PageHeader } from './components/PageHeader';
import { useSession } from './session';
import { useOnboarding } from './useOnboarding';

type Kpis = Awaited<ReturnType<typeof api.dashboardKpis>>;

// Fixed display order for the deals-by-state chart — never re-sorted by
// count, so a bar's position stays stable as data changes (fixed categorical
// order, not cycled).
const STATE_ORDER = ['DRAFT', 'PROPOSED', 'ACCEPTED', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'DISPUTED', 'REFUNDED', 'RELEASED'];

function Tile({ label, value, hint, onClick }: { label: string; value: ReactNode; hint?: string; onClick?: () => void }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      onClick={onClick}
      className={`panel p-6 min-w-0 text-left w-full ${onClick ? 'hover:border-gold/40 hover:-translate-y-0.5 transition-transform cursor-pointer' : ''}`}
    >
      <div className="label mb-2.5">{label}</div>
      <div className="text-2xl font-semibold text-gold tracking-tight break-words leading-tight">{value}</div>
      {hint && <div className="text-cream-dim/60 text-xs mt-1.5">{hint}</div>}
    </Tag>
  );
}

// Number stays gold (the KPI headline), the currency ticker stays a dim
// secondary label — gluing both into one gold string reads as one long
// bright block instead of "a number, with its unit".
function Money({ amount, ccy }: { amount: string; ccy: string }) {
  return <>{fmtMoney(amount)} <span className="text-base text-cream-dim/60 font-normal">{ccy}</span></>;
}

function fmtDuration(secs: number | null, t: (k: string, o?: any) => string): string {
  if (secs == null) return '—';
  const days = secs / 86400;
  if (days >= 1) return t('dashboard.durationDays', { days: days.toFixed(1) });
  const hours = secs / 3600;
  if (hours >= 1) return t('dashboard.durationHours', { hours: hours.toFixed(1) });
  return t('dashboard.durationMinutes', { minutes: Math.max(1, Math.round(secs / 60)) });
}

function fmtPct(n: number, total: number): string {
  return total > 0 ? `${((n / total) * 100).toFixed(0)}%` : '—';
}

type NavTarget = 'deals' | 'disputes' | 'treasury' | 'control';

export function Dashboard({ onNavigate }: { onNavigate?: (view: NavTarget) => void }) {
  const { t } = useTranslation();
  const { session } = useSession();
  const onboardingKey = session?.email ? `settlx.onboarding.dashboard.${session.email}` : null;
  const { show: showOnboarding, dismiss: dismissOnboarding } = useOnboarding(onboardingKey);
  const [data, setData] = useState<Kpis | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    api.dashboardKpis().then(setData).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const byStateMap = new Map((data?.volume.byState ?? []).map((r) => [r.state, r]));
  const totalDeals = (data?.volume.byState ?? []).reduce((s, r) => s + r.count, 0);
  const maxCount = Math.max(1, ...(data?.volume.byState ?? []).map((r) => r.count));
  const totalUsdcVolume = (data?.volume.byState ?? [])
    .reduce((s, r) => s + Number(r.totalAmount || 0), 0);

  const acceptRate = data
    ? (() => {
        const accepted = data.controllers.byStatus.find((s) => s.status === 'ACCEPTED')?.count ?? 0;
        const paid = data.controllers.byStatus.find((s) => s.status === 'PAID')?.count ?? 0;
        const declined = data.controllers.byStatus.find((s) => s.status === 'DECLINED')?.count ?? 0;
        const total = data.controllers.byStatus.reduce((s, r) => s + r.count, 0);
        return { total, notDeclined: accepted + paid, declined };
      })()
    : null;

  return (
    <div>
      <PageHeader
        title={t('dashboard.heading')}
        subtitle={t('dashboard.subtitle')}
        action={
          <button onClick={load} className="btn text-sm inline-flex items-center gap-2">
            <RefreshCw size={14} />{t('common.refresh')}
          </button>
        }
      />

      <div className="space-y-6">
      {showOnboarding && (
        <section className="panel p-5 border-gold/30 relative">
          <button onClick={dismissOnboarding} aria-label={t('common.close')}
            className="icon-btn absolute top-3 right-3"><X size={14} /></button>
          <div className="flex items-start gap-3 pr-8">
            <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
              <Wand2 size={16} />
            </span>
            <div>
              <h3 className="text-cream font-medium">{t('dashboard.onboardingTitle')}</h3>
              <p className="text-cream-dim text-sm mt-1">{t('dashboard.onboardingBody')}</p>
            </div>
          </div>
        </section>
      )}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}

      {loading && !data && (
        <>
          <section className="space-y-4">
            <Skeleton className="h-3 w-40" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {Array.from({ length: 4 }).map((_, i) => <TileSkeleton key={i} />)}
            </div>
          </section>
          <section className="space-y-4">
            <Skeleton className="h-3 w-40" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {Array.from({ length: 4 }).map((_, i) => <TileSkeleton key={i} />)}
            </div>
          </section>
        </>
      )}

      {data && (
        <>
          {/* --- volume / activity --- */}
          <section className="space-y-4">
            <h3 className="label inline-flex items-center gap-1.5"><TrendingUp size={13} />{t('dashboard.volumeHeading')}</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Tile label={t('dashboard.totalDeals')} value={String(totalDeals)}
                onClick={onNavigate ? () => onNavigate('deals') : undefined} />
              <Tile label={t('dashboard.totalVolume')} value={fmtMoney(String(totalUsdcVolume))} hint={t('dashboard.totalVolumeHint')} />
              <Tile label={t('dashboard.avgDraftToProposed')} value={fmtDuration(data.volume.avgSecsDraftToProposed, t)} />
              <Tile label={t('dashboard.avgProposedToAccepted')} value={fmtDuration(data.volume.avgSecsProposedToAccepted, t)} />
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Tile label={t('dashboard.avgAcceptedToActive')} value={fmtDuration(data.volume.avgSecsAcceptedToActive, t)}
                hint={data.volume.avgSecsAcceptedToActive == null ? t('dashboard.newColumnHint') : undefined} />
              <Tile label={t('dashboard.avgActiveToCompleted')} value={fmtDuration(data.volume.avgSecsActiveToCompleted, t)}
                hint={data.volume.avgSecsActiveToCompleted == null ? t('dashboard.newColumnHint') : undefined} />
            </div>

            {/* deals by state — horizontal bars, fixed order, status-tone colored */}
            <div className="panel p-6 space-y-2">
              {STATE_ORDER.filter((s) => byStateMap.has(s)).map((s) => {
                const row = byStateMap.get(s)!;
                const tone = dealStateTone(s);
                return (
                  <div key={s} className="flex items-center gap-3 text-sm">
                    <span className="w-24 text-cream-dim text-xs font-sans truncate" title={dealStateLabel(t, s)}>{dealStateLabel(t, s)}</span>
                    <div className="flex-1 h-2 rounded-full bg-ink-600 overflow-hidden">
                      <div className={`h-full rounded-full transition-all duration-500 ease-out ${TONE_BAR_CLASS[tone]}`} style={{ width: `${(row.count / maxCount) * 100}%` }} />
                    </div>
                    <span className="w-8 text-right text-cream-dim/70 text-xs font-sans">{row.count}</span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* --- controllers --- */}
          <section className="space-y-4">
            <h3 className="label inline-flex items-center gap-1.5"><Users size={13} />{t('dashboard.controllersHeading')}</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Tile label={t('dashboard.controllerCount')} value={String(data.controllers.controllerCount)} />
              <Tile label={t('dashboard.missionSuccessRate')}
                value={acceptRate ? fmtPct(acceptRate.notDeclined, acceptRate.total) : '—'}
                hint={acceptRate ? t('dashboard.missionSuccessHint', { declined: acceptRate.declined }) : undefined} />
              <Tile label={t('dashboard.avgAcceptTime')} value={fmtDuration(data.controllers.avgAcceptSecs, t)} />
              <Tile label={t('dashboard.avgRatingTrust')}
                value={`${data.controllers.avgRating?.toFixed(2) ?? '—'} / ${data.controllers.avgTrustScore?.toFixed(0) ?? '—'}`} />
            </div>
          </section>

          {/* --- disputes / SLA --- */}
          <section className="space-y-4">
            <h3 className="label inline-flex items-center gap-1.5"><AlertTriangle size={13} />{t('dashboard.disputesHeading')}</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Tile label={t('dashboard.disputeRate')} value={fmtPct(data.disputes.everDisputed, data.disputes.totalMilestones)}
                hint={t('dashboard.disputeRateHint', { count: data.disputes.everDisputed, total: data.disputes.totalMilestones })} />
              <Tile label={t('dashboard.currentlyDisputed')} value={String(data.disputes.currentlyDisputed)}
                onClick={onNavigate ? () => onNavigate('disputes') : undefined} />
              <Tile label={t('dashboard.avgResolutionTime')} value={fmtDuration(data.disputes.avgResolutionSecs, t)} />
              <Tile label={t('dashboard.staleDisputes')} value={String(data.disputes.staleDisputes)} hint={t('dashboard.staleDisputesHint')}
                onClick={onNavigate ? () => onNavigate('disputes') : undefined} />
            </div>
          </section>

          {/* --- treasury (summary; see Treasury page for full detail) --- */}
          <section className="space-y-4">
            <h3 className="label inline-flex items-center gap-1.5"><Landmark size={13} />{t('dashboard.treasuryHeading')}</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Tile label={t('treasury.escrowTvlUsdc')} value={<Money amount={data.treasury.escrowTvl.USDC} ccy="USDC" />} />
              <Tile label={t('treasury.escrowTvlEurc')} value={<Money amount={data.treasury.escrowTvl.EURC} ccy="EURC" />} />
              <Tile label={t('treasury.activeDeals')} value={String(data.treasury.activeDealCount)}
                onClick={onNavigate ? () => onNavigate('treasury') : undefined} />
              <Tile label={t('treasury.feeAccount')} value={
                <div className="space-y-0.5">
                  <div><Money amount={data.treasury.feeAccount.USDC} ccy="USDC" /></div>
                  <div><Money amount={data.treasury.feeAccount.EURC} ccy="EURC" /></div>
                </div>
              } />
            </div>
          </section>
        </>
      )}
      </div>
    </div>
  );
}
