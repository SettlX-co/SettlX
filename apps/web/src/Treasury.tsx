import { ReservesPanel } from './ReservesPanel';
import { BridgeMap } from './BridgeMap';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api';
import type { BtcEscrow } from './api';
import { fmtAmount } from './format';
import { useTranslation } from 'react-i18next';
import { TileSkeleton } from './components/Loading';
import { RefreshCw } from 'lucide-react';
import { PageHeader } from './components/PageHeader';

type Overview = {
  escrowTvl: { USDC: string; EURC: string };
  activeDealCount: number;
  feeAccount: { USDC: string; EURC: string };
  btc?: BtcEscrow;
};

function Tile({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="panel p-6 min-w-0">
      <div className="label mb-2">{label}</div>
      <div className="text-2xl font-semibold text-gold tracking-tight break-words leading-tight">{value}</div>
      {hint && <div className="text-cream-dim/60 text-xs mt-1">{hint}</div>}
    </div>
  );
}

// Number stays gold (the KPI headline), the currency ticker stays a dim
// secondary label — gluing both into one gold string reads as one long
// bright block instead of "a number, with its unit".
function Money({ amount, ccy }: { amount: string; ccy: string }) {
  return <>{fmtAmount(amount, ccy)} <span className="text-base text-cream-dim/60 font-normal">{ccy}</span></>;
}

export function Treasury() {
  const { t } = useTranslation();
  const [data, setData] = useState<Overview | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    api.treasuryOverview().then(setData).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  return (
    <div>
      <PageHeader
        title={t('treasury.heading')}
        subtitle={t('treasury.subtitle')}
        action={
          <button onClick={load} className="btn text-sm inline-flex items-center gap-2">
            <RefreshCw size={14} />{t('common.refresh')}
          </button>
        }
      />

      <BridgeMap />
      <ReservesPanel />

      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {loading && !data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => <TileSkeleton key={i} />)}
        </div>
      )}

      {data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Tile label={t('treasury.escrowTvlUsdc')} value={<Money amount={data.escrowTvl.USDC} ccy="USDC" />} hint={t('treasury.tvlHint')} />
          <Tile label={t('treasury.escrowTvlEurc')} value={<Money amount={data.escrowTvl.EURC} ccy="EURC" />} hint={t('treasury.tvlHint')} />
          {data.btc && (
            <Tile label={t('btc.ops.tvl')} hint={t('btc.ops.tvlHint', { count: data.btc.activeDealCount })}
              value={data.btc.escrowTvl === null ? <span className="text-base text-cream-dim font-normal">{t('btc.ops.tvlUnread')}</span> : <Money amount={data.btc.escrowTvl} ccy="BTC" />} />
          )}
          <Tile label={t('treasury.activeDeals')} value={String(data.activeDealCount)} />
          <Tile label={t('treasury.feeAccount')} value={
            <div className="space-y-0.5">
              <div><Money amount={data.feeAccount.USDC} ccy="USDC" /></div>
              <div><Money amount={data.feeAccount.EURC} ccy="EURC" /></div>
            </div>
          } />
        </div>
      )}
    </div>
  );
}
