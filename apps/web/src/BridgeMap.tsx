import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { api, type BridgeMap as Map, type StuckPayout, type UnconfirmedPayout, type UncreditedPayments } from './api';
import { Spinner } from './components/Loading';
import { fmtAmount, fmtMoney } from './format';
import { railLabel } from './rail-names';
import { useSession } from './session';
import { fmtBtc } from './btc';
import { BtcChainRows, BtcSecurexCard } from './BtcReserves';
import { BtcPaymentLine, BtcSweeps, BtcUnconfirmed, BtcUncreditedList } from './BtcOperator';

const m = (v: string) => fmtMoney(v, 2);

/**
 * Where every unit is, across the bridges (operators).
 *
 * Each origin chain holds the collateral: deposit addresses not yet swept,
 * the hot wallet, the vaults SettlX can move (what sits in vaults it cannot
 * is shown apart, as at risk, and counts as no collateral); SecureX holds what
 * was minted against it: in the platform's hot wallet (company accounts), in
 * escrow (live deals), and on deal addresses not yet collected. Two checks
 * must always hold. Bitcoin is in BTC, in cards and checks of its own.
 */
export function BridgeMap() {
  const { t } = useTranslation();
  const { session } = useSession();
  const [map, setMap] = useState<Map | null>(null);
  const [stuck, setStuck] = useState<StuckPayout[]>([]);
  const [uncredited, setUncredited] = useState<UncreditedPayments | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedPayout[]>([]);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const act = async (label: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(label); setNote('');
    try { await fn(); setNote(done); }
    catch (e: any) { setNote(e?.body?.code === 'ALREADY_PAID' ? t('bridgeMap.alreadyPaid') : (e?.body?.error ?? e?.message ?? String(e))); }
    finally { setBusy(''); void api.stuckPayouts().then(setStuck).catch(() => {}); }
  };
  const loadPayouts = () => {
    void api.stuckPayouts().then(setStuck).catch(() => {});
    void api.unconfirmedBitcoinPayouts().then(setUnconfirmed).catch(() => {});
    void api.uncreditedBitcoin().then(setUncredited).catch(() => {});
  };
  const gaveUp = (text: string) => { setNote(text); loadPayouts(); };
  useEffect(() => {
    const load = () => {
      loadPayouts();
      return api.bridgeMap().then((x) => { setMap(x); setError(''); }).catch((e) => setError(e?.body?.error ?? e?.message ?? String(e)));
    };
    void load();
    const h = setInterval(load, 15_000);
    return () => clearInterval(h);
  }, []);
  if (error && !map) return null;
  if (!map) return null;
  // STUCK payouts need an operator. HELD ones are a public deal's payout
  // waiting for the party's wallet to be able to receive: retried by
  // themselves, never retried or returned by hand, and no fault of ours.
  const stuckRows = stuck.filter((w) => w.status !== 'HELD');
  // A Bitcoin payout is held for its payment, not its wallet: it has a list and a hint of its own.
  const heldRows = stuck.filter((w) => w.status === 'HELD' && w.currency !== 'BTC');
  const heldBtc = stuck.filter((w) => w.status === 'HELD' && w.currency === 'BTC');
  /** A payout in its own currency: a Bitcoin one is in BTC. */
  const amountOf = (w: StuckPayout) => `${fmtAmount(w.amount, w.currency)} ${w.currency ?? 'USDC'}`;
  // Only SettlX's operators may give a Bitcoin transaction up.
  const canAct = session?.institution === 'SETTLX';
  const btcPayment = (w: StuckPayout) => w.currency === 'BTC' && w.redemptionRef
    && <BtcPaymentLine network={w.network} redemptionRef={w.redemptionRef} payment={w.payment ?? null} canAct={canAct} onDone={gaveUp} />;
  const heldRow = (w: StuckPayout) => (
    <div key={w.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
      <p>
        {amountOf(w)} · {railLabel(w.network)} → <span className="font-mono text-xs">{w.destination}</span>
        {w.deal && <span className="text-cream-dim"> · {w.deal.reference ?? w.deal.id.slice(0, 8)}</span>}
        <span className="text-cream-dim"> · {w.purpose === 'PUBLIC_REFUND' ? t('bridgeMap.heldRefund') : t('bridgeMap.heldPayout')}
          {w.milestoneSeq != null ? ` #${w.milestoneSeq}` : ''} · {new Date(w.updatedAt).toLocaleString()}</span>
      </p>
      {w.error && <p className="text-cream-dim text-xs break-all">{w.error}</p>}
      {btcPayment(w)}
    </div>
  );
  const check = (ok: boolean, label: string, detail?: string) => (
    <p className={`flex items-center gap-2 text-sm ${ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>
      {ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}{label}{detail && <span className="text-cream-dim"> · {detail}</span>}
    </p>
  );
  const row = (label: string, value: string, strong = false) => (
    <div className="flex justify-between gap-4 py-1 border-b border-ink-600/50 text-sm">
      <span className="text-cream-dim">{label}</span><span className={strong ? 'text-cream font-medium' : 'text-cream'}>{m(value)}</span>
    </div>
  );
  return (
    <section className="panel p-6 space-y-4">
      <div>
        <h2 className="text-cream text-lg">{t('bridgeMap.title')}</h2>
        <p className="text-cream-dim text-sm">{t('bridgeMap.hint')}</p>
      </div>
      <div className="space-y-1">
        {check(map.checks.everythingMintedIsBacked, t('bridgeMap.backed'))}
        {check(map.checks.noStuckPayouts, map.checks.noStuckPayouts ? t('bridgeMap.noStuck') : t('bridgeMap.someStuck', { count: stuckRows.length }))}
        {heldRows.length > 0 && (
          <p className="flex items-center gap-2 text-sm text-cream-dim">
            <AlertTriangle size={15} />{t('bridgeMap.heldPublic', { count: heldRows.length })}
          </p>
        )}
        {heldBtc.length > 0 && (
          <p className="flex items-center gap-2 text-sm text-cream-dim"><AlertTriangle size={15} />{t('btc.ops.heldCount', { count: heldBtc.length })}</p>
        )}
        {check(map.checks.hotWalletEqualsAccounts, t('bridgeMap.accountsMatch'),
          map.checks.hotWalletEqualsAccounts ? undefined : t('bridgeMap.difference', { diff: map.checks.hotWalletMinusAccounts }))}
        {map.checks.btcUnread && check(false, t('btc.ops.mirrorUnread'))}
        {map.checks.btcMintedIsBacked !== undefined && check(map.checks.btcMintedIsBacked, t('btc.ops.backed'))}
        {map.checks.btcHotWalletEqualsPayouts !== undefined && check(map.checks.btcHotWalletEqualsPayouts, t('btc.ops.payoutsMatch'),
          map.checks.btcHotWalletEqualsPayouts ? undefined : t('btc.ops.payoutsDiffer', { diff: fmtBtc(map.checks.btcHotWalletMinusPayouts ?? '') }))}
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {map.chains.map((c) => (
          <div key={c.network} className="rounded-xl border border-ink-600 p-4">
            <h3 className="text-cream font-medium mb-2">{railLabel(c.network)}</h3>
            {c.unavailable ? <p className="text-sm text-amber-700 dark:text-amber-300">{t('bridgeMap.unavailable')}</p> : c.currency === 'BTC' ? (<>
            <BtcChainRows c={c} />
            <div className="mt-2">{check(c.covered, c.covered ? t('bridgeMap.covered') : t('bridgeMap.notCovered'))}</div>
            </>) : (<>
            {row(t('bridgeMap.inDepositAddresses'), c.inDepositAddresses)}
            {row(t('bridgeMap.hot'), c.hot)}
            {row(t('bridgeMap.vaults', { count: c.vaults.filter((v) => v.movable).length }), c.inVaults)}
            {row(t('bridgeMap.held'), c.held, true)}
            {Number(c.atRisk) > 0 && (
              <div className="flex justify-between gap-4 py-1 border-b border-ink-600/50 text-sm text-red-600 dark:text-red-400">
                <span>{t('bridgeMap.atRisk')}</span><span className="font-medium">{m(c.atRisk)}</span>
              </div>
            )}
            {row(t('bridgeMap.owed'), c.owed)}
            {Number(c.reserved ?? 0) > 0 && row(t('bridgeMap.reserved'), c.reserved!)}
            {row(t('bridgeMap.minted'), c.mintedOnSecurex, true)}
            <div className="mt-2">{check(c.covered, c.covered ? t('bridgeMap.covered') : t('bridgeMap.notCovered'))}</div>
            </>)}
            {!!c.sweeps?.length && <BtcSweeps network={c.network} sweeps={c.sweeps} canAct={canAct} onDone={gaveUp} />}
          </div>
        ))}
        <div className="rounded-xl border border-gold/40 p-4">
          <h3 className="text-cream font-medium mb-2">SecureX</h3>
          {row(t('bridgeMap.mintedTotal'), map.securex.minted, true)}
          {row(t('bridgeMap.platformHot'), map.securex.hotWallet.balance)}
          {row(t('bridgeMap.companyAccounts'), map.securex.companyAccounts)}
          {row(t('bridgeMap.inEscrow'), map.securex.inEscrow)}
          {row(t('bridgeMap.onDealAddresses'), map.securex.onDealAddresses)}
          {Number(map.securex.testMoney) > 0 && row(t('bridgeMap.testMoney'), map.securex.testMoney)}
          {Number(map.securex.earlierOrigins) > 0 && row(t('bridgeMap.earlierOrigins'), map.securex.earlierOrigins)}
          {Number(map.securex.mintedOutsideIssuer) > 0 && row(t('bridgeMap.mintedOutsideIssuer'), map.securex.mintedOutsideIssuer)}
          <p className="mt-2 font-mono text-[11px] text-cream-dim break-all">{map.securex.hotWallet.address}</p>
        </div>
        <BtcSecurexCard s={map.securex} />
      </div>
      {stuckRows.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-cream font-medium">{t('bridgeMap.stuckTitle')}</h3>
          <p className="text-cream-dim text-sm">{t('bridgeMap.stuckHint')}</p>
          {stuckRows.map((w) => (
            <div key={w.id} className="rounded-xl border border-red-500/40 p-3 text-sm space-y-1">
              <p>
                {amountOf(w)} · {railLabel(w.network)} → <span className="font-mono text-xs">{w.destination}</span>
                <span className="text-cream-dim"> · {t('bridgeMap.attempts', { count: w.attempts })} · {new Date(w.updatedAt).toLocaleString()}</span>
              </p>
              {w.error && <p className="text-cream-dim text-xs break-all">{w.error}</p>}
              {btcPayment(w)}
              <div className="flex gap-2">
                <button className="btn text-sm" disabled={!!busy} onClick={() => act(`retry-${w.id}`, () => api.retryPayout(w.id), t('bridgeMap.retried'))}>
                  {busy === `retry-${w.id}` ? <Spinner size={13} /> : t('bridgeMap.retry')}
                </button>
                {/* No account holds BTC: the server refuses to give a Bitcoin payout back (RETURN_REFUSED). */}
                {w.currency !== 'BTC' && (
                  <button className="btn-gold text-sm" disabled={!!busy} onClick={() => act(`return-${w.id}`, () => api.returnPayout(w.id), t('bridgeMap.returned'))}>
                    {busy === `return-${w.id}` ? <Spinner size={13} /> : t('bridgeMap.returnToAccount')}
                  </button>
                )}
              </div>
              {w.currency === 'BTC' && <p className="text-cream-dim text-xs">{t('btc.ops.noReturn')}</p>}
            </div>
          ))}
        </div>
      )}
      {heldRows.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-cream font-medium">{t('bridgeMap.heldTitle')}</h3>
          <p className="text-cream-dim text-sm">{t('bridgeMap.heldHint')}</p>
          {heldRows.map(heldRow)}
        </div>
      )}
      {heldBtc.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-cream font-medium">{t('btc.ops.heldTitle')}</h3>
          <p className="text-cream-dim text-sm">{t('btc.ops.heldHint')}</p>
          {heldBtc.map(heldRow)}
        </div>
      )}
      <BtcUncreditedList list={uncredited} />
      <BtcUnconfirmed rows={unconfirmed} canAct={canAct} onDone={gaveUp} />
      {note && <p className="text-sm">{note}</p>}
    </section>
  );
}
