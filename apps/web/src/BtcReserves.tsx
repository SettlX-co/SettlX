import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { BridgeMap, RailReserves } from './api';
import { addBtc, fmtBtc, isPositive } from './btc';
import { railLabel } from './rail-names';

/**
 * The Bitcoin rail in the operators' panels. Every figure is in BTC and says
 * so: none is ever in a dollar column or added to one. Its treasury is one
 * key with no vault behind it, so all of it is shown as at risk.
 */
const btc = (v: string) => `${fmtBtc(v)} BTC`;

function Row({ label, value, strong, risk }: { label: string; value: string; strong?: boolean; risk?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 py-1 border-b border-ink-600/50 text-sm ${risk ? 'text-red-600 dark:text-red-400' : ''}`}>
      <span className={risk ? '' : 'text-cream-dim'}>{label}</span>
      <span className={`whitespace-nowrap ${risk ? 'font-medium' : strong ? 'text-cream font-medium' : 'text-cream'}`}>{btc(value)}</span>
    </div>
  );
}

/** A Bitcoin network on the map of the bridges, the treasury against what was minted on it. */
export function BtcChainRows({ c }: { c: BridgeMap['chains'][number] }) {
  const { t } = useTranslation();
  return (
    <>
      <Row label={t('btc.ops.treasury')} value={c.held} strong />
      {isPositive(c.atRisk) && <Row label={t('btc.ops.atRisk')} value={c.atRisk} risk />}
      {c.free !== undefined && <Row label={t('btc.ops.free')} value={c.free} />}
      <Row label={t('bridgeMap.owed')} value={c.owed} />
      {isPositive(c.reserved ?? '0') && <Row label={t('bridgeMap.reserved')} value={c.reserved!} />}
      <Row label={t('bridgeMap.minted')} value={c.mintedOnSecurex} strong />
    </>
  );
}

/** Where the BTC minted on SecureX is: its own card, beside the dollars' and never in it. */
export function BtcSecurexCard({ s }: { s: BridgeMap['securex'] }) {
  const { t } = useTranslation();
  if (!s.btc && !s.btcDealAddressesUnread) return null;
  return (
    <div className="rounded-xl border border-gold/40 p-4">
      <h3 className="text-cream font-medium mb-2">{t('btc.ops.securex')}</h3>
      {s.btc && (
        <>
          <Row label={t('bridgeMap.mintedTotal')} value={s.btc.minted} strong />
          <Row label={t('btc.ops.toPayOut')} value={s.btc.hotWallet} />
          <Row label={t('bridgeMap.inEscrow')} value={s.btc.inEscrow} />
          <Row label={t('bridgeMap.onDealAddresses')} value={s.btc.onDealAddresses} />
          {isPositive(s.btc.earlierOrigins) && <Row label={t('bridgeMap.earlierOrigins')} value={s.btc.earlierOrigins} />}
        </>
      )}
      {!!s.btcDealAddressesUnread && (
        <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">{t('btc.ops.unread', { count: s.btcDealAddressesUnread })}</p>
      )}
      <p className="mt-2 text-cream-dim text-xs">{t('btc.ops.apart')}</p>
    </div>
  );
}

/** A Bitcoin network in the reserves: no vaults to list and none to replace. */
export function BtcReserve({ r }: { r: RailReserves }) {
  const { t } = useTranslation();
  const line = (text: ReactNode) => <p>{text}</p>;
  if (r.unavailable) {
    return (
      <div className="panel p-5 space-y-3 text-sm">
        <h3 className="font-medium">{railLabel(r.network)}</h3>
        <p className="text-amber-700 dark:text-amber-300">{t('btc.ops.unavailable')}</p>
      </div>
    );
  }
  const figures = { held: btc(r.held), owed: btc(addBtc([r.backing, r.owed])) };
  return (
    <div className="panel p-5 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{railLabel(r.network)}</h3>
        <span className={r.covered ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}>
          {t(r.covered ? 'reserves.covered' : 'reserves.notCovered', figures)}
        </span>
      </div>
      {isPositive(r.shortfall) && <p className="text-red-600 dark:text-red-400">{t('reserves.toMakeGood', { amount: btc(r.shortfall) })}</p>}
      {line(<>{t('btc.ops.treasuryHolds', { amount: btc(r.hot.balance) })}{' '}
        <span className="font-mono text-xs text-cream-dim break-all">{r.hot.address}</span></>)}
      <p className="text-red-600 dark:text-red-400">{t('btc.ops.noVault')}</p>
      {line(r.maxTreasury ? t('btc.ops.ceiling', { amount: btc(r.maxTreasury) }) : t('btc.ops.noCeiling'))}
      {isPositive(r.reserved ?? '0') && line(t('btc.ops.reserved', { amount: btc(r.reserved!) }))}
      <p className="text-cream-dim text-xs">{t('btc.ops.apart')}</p>
    </div>
  );
}
