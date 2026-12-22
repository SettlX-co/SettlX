import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';
import { ArrowDownToLine, ArrowUpFromLine, Building2, Check, Copy, Wallet as WalletIcon } from 'lucide-react';
import { api } from './api';
import type { Deal, DealFunding, DealPayouts, PublicPayout, RailNetwork } from './api';
import { DepositProgress } from './DepositProgress';
import { PayDepositModal } from './PayDepositModal';
import { railKind, railLabel, txUrl } from './rail-names';
import { securexRefusal, withDealKey } from './securex-sign';
import { Spinner } from './components/Loading';
import { StatusPill } from './components/StatusPill';
import type { PillTone } from './components/StatusPill';
import { fmtMoney } from './format';
import { modeRefusal } from './mode-refusal';
import { fmtBtc, isPositive } from './btc';
import { isBtcDeal } from './btc-deal';
import { BtcPayCard } from './BtcPayCard';
import { BtcPayouts } from './BtcPayouts';
import { TestNetworkNotice } from './components/TestNetworkNotice';

const m = (v: string) => fmtMoney(v, 6);
const SENT_KEY = 'settlx.deal.depositSentAt';
const load = <T,>(k: string, d: T): T => { try { return JSON.parse(sessionStorage.getItem(k) ?? '') as T; } catch { return d; } };
const save = (k: string, v: unknown) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* fine without */ } };

/** The status a payout or refund shows: queued (asked for), sent (burned on SecureX, being paid on the chain), paid, held. */
const STATUS_TONE: Record<PublicPayout['status'], PillTone> = { REQUESTED: 'neutral', BURNED: 'gold', PAID: 'emerald', HELD: 'red' };

/**
 * A public crypto deal's money, on its own chain.
 *
 * The buyer funds the deal from a deposit address for this deal on the deal's
 * chain only (no account is involved: a public user has none), and approves
 * funding once it has arrived. Every payout to the seller's wallet and every
 * refund to the buyer's wallet is listed here with its status and its
 * transaction, less the 0.2% transfer fee. A payout that waits for a wallet
 * that cannot receive says so to the person whose wallet it is.
 *
 * A deal in BTC goes the same way on Bitcoin, in BTC: its payment has its own
 * card (BtcPayCard), its payouts their own list (BtcPayouts).
 */
export function PublicDealPanel({ deal, me, finalise, busy: actionBusy, onApprove }: {
  deal: Deal; me: 'BUYER' | 'SELLER';
  /** The deal's finalisation proposal, if any: funding is approved by signing it. */
  finalise: { status: string; approvals: Array<{ approver: string }> } | null;
  /** Another action on the deal page is running. */
  busy: string;
  /** Sign activation and the permits, then propose or co-sign finalisation. */
  onApprove: () => void;
}) {
  const { t } = useTranslation();
  const chain = deal.chain ?? '';
  const chainName = railLabel(chain);
  const [funding, setFunding] = useState<DealFunding | null>(null);
  const [fundingFailed, setFundingFailed] = useState(false);
  /** The server cannot resolve the deal's currency now: its rail is off, nothing can be paid in. */
  const [paused, setPaused] = useState(false);
  const [payouts, setPayouts] = useState<DealPayouts | null>(null);
  const [payoutsFailed, setPayoutsFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [sentAt, setSentAt] = useState<Record<string, number>>(() => load(SENT_KEY, {}));
  const [seen, setSeen] = useState<Record<string, boolean>>({});
  const [way, setWay] = useState<'exchange' | null>(null);
  const [walletPopup, setWalletPopup] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [qr, setQr] = useState('');

  const beforeFunding = deal.state === 'ACCEPTED';
  const iAmBuyer = me === 'BUYER';

  const refresh = useCallback(async () => {
    if (iAmBuyer && beforeFunding) {
      try { setFunding(await api.securexDeposits(deal.id)); setFundingFailed(false); setPaused(false); }
      catch (e: any) { setFundingFailed(true); setPaused(e?.body?.code === 'CURRENCY_TOKEN_MISSING'); }
    }
    try { setPayouts(await api.dealPayouts(deal.id)); setPayoutsFailed(false); } catch { setPayoutsFailed(true); }
  }, [deal.id, iAmBuyer, beforeFunding]);

  useEffect(() => {
    void refresh();
    const h = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(h);
  }, [refresh]);

  const active = funding?.deposits.find((d) => d.status !== 'CREDITED');
  const rail = funding?.rails.find((r) => r.network === chain);
  const kind = rail?.kind ?? railKind(chain);
  const btc = isBtcDeal(deal);
  // Bitcoin off: the deal's token cannot be resolved, or its network is not among the rails. Nothing may be sent then.
  const btcPaused = btc && (paused || (!!funding && funding.rails.length === 0));
  const sent = !!active && (!!sentAt[active.id] || !!seen[active.id] || isPositive(active.received));
  const markSent = (id: string) => setSentAt((s) => { const n = { ...s, [id]: s[id] ?? Date.now() }; save(SENT_KEY, n); return n; });

  // Look for the payment on its chain while waiting: a transfer from an
  // exchange shows up without anyone clicking "I have sent it".
  useEffect(() => {
    if (!active || sent) return;
    let stop = false;
    const look = async () => {
      try { const p = await api.dealDepositProgress(deal.id, active.id); if (!stop && p.paid) setSeen((s) => ({ ...s, [active.id]: true })); } catch { /* next time */ }
    };
    void look();
    const h = setInterval(look, 5000);
    return () => { stop = true; clearInterval(h); };
  }, [deal.id, active?.id, sent]);

  useEffect(() => {
    setQr('');
    if (!active?.receiveAddress) return;
    QRCode.toDataURL(active.receiveAddress, { margin: 1, width: 160, color: { dark: '#1a1a1a', light: '#ffffff' } }).then(setQr).catch(() => {});
  }, [active?.receiveAddress]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setError('');
    try { await fn(); await refresh(); }
    catch (e: any) { setError(modeRefusal(e, t, 'accept', chain)?.text ?? securexRefusal(e) ?? e?.shortMessage ?? e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(''); }
  };

  const feePct = (bps: number) => String(bps / 100);
  const transferBps = payouts?.withdrawFeeBps ?? funding?.depositFeeBps ?? 20;
  const myWallet = iAmBuyer ? deal.buyerRefundWallet : deal.sellerPayoutWallet;
  const fundedOrBeyond = !beforeFunding && !['DRAFT', 'PROPOSED'].includes(deal.state);
  const fullyDeposited = !!funding && !isPositive(funding.shortfall);
  const approved = !!finalise && finalise.approvals.some((a) => a.approver === 'BUYER');
  const defaultReason = kind === 'stellar' ? t('rails.public.reasonStellar') : t('rails.public.reasonGeneric');

  const statusLabel = (s: PublicPayout['status']) => t(`rails.public.status.${s}`);
  const purposeLabel = (p: PublicPayout) => {
    const base = p.purpose === 'PUBLIC_PAYOUT'
      ? t('rails.public.payoutTo')
      : t(`rails.public.refundReason.${p.reason ?? 'REFUND'}`);
    return p.milestoneSeq != null ? `${base} · ${t('rails.public.milestone', { seq: p.milestoneSeq })}` : base;
  };

  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-1">{t('rails.public.heading')}</h3>
      <p className="text-cream-dim text-sm">{t('rails.public.subtitle', { chain: chainName })}</p>
      <div className="hr-gold !mx-0 !my-4" />

      {/* The buyer about to pay reads it on the payment card itself. */}
      {btc && !(iAmBuyer && active && !fullyDeposited) && <div className="mb-4"><TestNetworkNotice network={chain} /></div>}
      <div className="grid gap-3 sm:grid-cols-2 text-sm">
        <div>
          <div className="label mb-1">{t('rails.public.feesLabel')}</div>
          <p>{t('rails.public.dealFee', { pct: feePct(deal.feeBps) })}</p>
          <p className="text-cream-dim text-xs">{t('rails.public.transferFee', { pct: feePct(transferBps) })}</p>
          {btc && <p className="text-cream-dim text-xs">{t('btc.out.minerFee')}</p>}
        </div>
        {myWallet && (
          <div>
            <div className="label mb-1">{iAmBuyer ? t('rails.public.refundsGoTo') : t('rails.public.paidTo')}</div>
            <p className="font-mono text-xs break-all">{myWallet}</p>
            <p className="text-cream-dim text-xs">{chainName}</p>
          </div>
        )}
      </div>

      {/* ---- the seller before funding ---- */}
      {!iAmBuyer && beforeFunding && (
        <p className="mt-5 text-sm text-cream-dim">{t('rails.public.sellerWaiting', { chain: chainName })}</p>
      )}

      {btc && iAmBuyer && beforeFunding && !funding && !fundingFailed && (
        <p className="mt-5 text-sm text-cream-dim inline-flex items-center gap-2"><Spinner size={13} />{t('btc.fund.loading')}</p>
      )}
      {iAmBuyer && beforeFunding && btcPaused && !fullyDeposited && (
        <p className="mt-5 rounded-xl border border-amber-600/60 dark:border-amber-400/50 bg-amber-500/10 p-3 text-sm text-cream">{t('btc.fund.paused')}</p>
      )}
      {iAmBuyer && beforeFunding && !funding && fundingFailed && !btcPaused && (
        <p className="mt-5 text-sm text-red-600 dark:text-red-400">{t('rails.public.fundingUnavailable')}</p>
      )}

      {/* ---- the buyer funds on the deal's chain ---- */}
      {iAmBuyer && beforeFunding && funding && (!btcPaused || fullyDeposited) && (
        <div className="mt-6 space-y-4">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowDownToLine size={15} className="text-gold" />{t('rails.public.fundHeading', { chain: chainName })}</h4>
          <p className="text-sm">{btc
            ? t('btc.fund.needs', { needed: fmtBtc(funding.needed), balance: fmtBtc(funding.balance), fee: feePct(deal.feeBps) })
            : t('rails.public.needs', { needed: m(funding.needed), balance: m(funding.balance), fee: feePct(deal.feeBps) })}</p>

          {fullyDeposited ? (
            <div className="rounded-xl border border-gold/30 p-4 space-y-2">
              <p className="text-sm flex items-center gap-1.5"><Check size={14} className="text-emerald-600 dark:text-emerald-400" />{t('rails.public.arrived')}</p>
              {approved ? (
                <p className="text-cream-dim text-sm">{t('rails.public.approvedWaiting')}</p>
              ) : (
                <>
                  <p className="text-cream-dim text-xs">{t('rails.public.approveHint')}</p>
                  <button disabled={!!actionBusy} className="btn-gold text-sm inline-flex items-center gap-2" onClick={onApprove}>
                    {actionBusy ? <Spinner size={13} /> : t('rails.public.approve')}
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              {/* With a deposit open, "what to send" below says it; a missing of 0 above it would read as nothing to do. */}
              {!active && (
                <p className="text-sm text-cream-dim">
                  {btc ? t('btc.fund.missing', { missing: fmtBtc(funding.shortfall) }) : t('rails.public.missing', { missing: m(funding.shortfall) })}
                </p>
              )}

              {!active && (
                <div className="space-y-2">
                  <p className="text-cream-dim text-xs">{t(btc ? 'btc.fund.openHint' : 'rails.public.openHint', { pct: feePct(funding.depositFeeBps) })}</p>
                  <button disabled={!!busy || funding.rails.length === 0} className="btn-gold text-sm"
                    onClick={() => run('open', () => withDealKey(deal.id, () => api.openSecurexDeposit(deal.id, chain as RailNetwork)))}>
                    {busy === 'open' ? <Spinner size={13} /> : t('rails.public.open')}
                  </button>
                  {funding.rails.length === 0 && <p className="text-xs text-red-600 dark:text-red-400">{t('rails.public.noRail', { chain: chainName })}</p>}
                </div>
              )}

              {active && btc && (
                <div className="space-y-3">
                  {(!sent || active.status === 'PARTLY_CREDITED') && (
                    <BtcPayCard deposit={active} feePct={feePct(funding.depositFeeBps)}
                      onSent={active.status === 'PARTLY_CREDITED' ? undefined : () => markSent(active.id)} />
                  )}
                  {/* Once a part is counted the steps would all read as done: the card says what is missing instead. */}
                  {sent && active.status !== 'PARTLY_CREDITED' && (
                    <div className="space-y-2">
                      <DepositProgress key={active.id} dealId={deal.id} depositId={active.id} network={active.network} sentAt={sentAt[active.id]}
                        onCredited={() => { void refresh(); }} />
                      <button className="text-xs text-gold hover:text-gold-soft" onClick={() => setShowDetails((v) => !v)}>
                        {showDetails ? t('bringIn.hideDetails') : t('bringIn.showDetails')}
                      </button>
                      {showDetails && <BtcPayCard deposit={active} feePct={feePct(funding.depositFeeBps)} />}
                    </div>
                  )}
                </div>
              )}

              {active && !btc && (
                <div className="space-y-3">
                  <p className="text-cream">{t('bringIn.sendWhat', { amount: m(active.amount), chain: chainName })}</p>
                  <p className="text-cream-dim text-xs">{t('account.feeNote', { fee: m(active.fee), net: m(active.net), asset: 'USDC' })}</p>
                  {Number(active.received) > 0 && Number(active.credited) < Number(active.net) && (
                    <p className="text-sm">{t('rails.public.partly', { received: m(active.received), amount: m(active.amount) })}</p>
                  )}

                  {(!sent || active.status === 'PARTLY_CREDITED') && (kind === 'evm' ? (
                    <>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <button className="rounded-xl border border-ink-600 hover:border-gold/50 p-4 text-left space-y-1 transition-colors"
                          onClick={() => setWalletPopup(true)}>
                          <span className="flex items-center gap-2 text-cream"><WalletIcon size={16} className="text-gold" />{t('payModal.tabWallet')}</span>
                          <span className="block text-cream-dim text-xs">{t('bringIn.walletWay')}</span>
                        </button>
                        <button className={`rounded-xl border p-4 text-left space-y-1 transition-colors ${way === 'exchange' ? 'border-gold/60 bg-gold/[0.05]' : 'border-ink-600 hover:border-gold/50'}`}
                          onClick={() => setWay('exchange')}>
                          <span className="flex items-center gap-2 text-cream"><Building2 size={16} className="text-gold" />{t('payModal.tabExchange')}</span>
                          <span className="block text-cream-dim text-xs">{t('bringIn.exchangeWay')}</span>
                        </button>
                      </div>
                      {way === 'exchange' && active.receiveAddress && (
                        <div className="rounded-xl border border-gold/30 p-4 space-y-3">
                          <div className="flex flex-wrap items-center gap-4">
                            {qr && <img src={qr} alt="" className="w-[160px] h-[160px] rounded-lg bg-white p-1" />}
                            <div className="flex-1 min-w-[12rem] space-y-2 text-sm">
                              <p>{t('payModal.sendExactly', { amount: m(active.amount) })}</p>
                              <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{active.receiveAddress}</p>
                              <button className="btn text-xs inline-flex items-center gap-1.5" onClick={() => void navigator.clipboard?.writeText(active.receiveAddress!)}>
                                <Copy size={12} />{t('payModal.copyAddress')}
                              </button>
                            </div>
                          </div>
                          <ul className="text-xs text-cream-dim list-disc pl-5 space-y-1">
                            <li>{t('payModal.networkWarning', { chain: chainName })}</li>
                            <li>{t('rails.public.detected')}</li>
                          </ul>
                          <div className="flex flex-wrap gap-2">
                            <button className="btn-gold text-sm" onClick={() => markSent(active.id)}>{t('payModal.iSent')}</button>
                            {rail?.devnet && (
                              <button disabled={!!busy} className="btn text-sm"
                                onClick={() => run('simulate', async () => { await api.devnetPayDeposit(deal.id, active.id); markSent(active.id); })}>
                                {busy === 'simulate' ? <Spinner size={13} /> : t('payModal.simulate')}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                      {rail?.devnet && way !== 'exchange' && (
                        <button disabled={!!busy} className="text-xs text-cream-dim hover:text-cream"
                          onClick={() => run('devnet', async () => { await api.devnetPayDeposit(deal.id, active.id); markSent(active.id); })}>
                          {t('rails.devnetPay')}
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="rounded-xl border border-gold/30 p-4 space-y-2 text-sm">
                      <p>{t('rails.sendExactly', { amount: m(active.amount), asset: rail?.asset.code ?? 'USDC' })}</p>
                      <p className="text-cream-dim">{t('rails.toAccount')}</p>
                      <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{active.address}</p>
                      <p className="text-cream-dim text-xs">{t('rails.assetIssuer', { asset: rail?.asset.code ?? 'USDC' })} <span className="font-mono break-all">{rail?.asset.issuer}</span></p>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <button className="btn text-xs inline-flex items-center gap-1.5" onClick={() => void navigator.clipboard?.writeText(active.address)}><Copy size={12} />{t('payModal.copyAddress')}</button>
                        <button className="btn-gold text-sm" onClick={() => markSent(active.id)}>{t('payModal.iSent')}</button>
                        {rail?.devnet && (
                          <button disabled={!!busy} className="btn text-sm"
                            onClick={() => run('devnet', async () => { markSent(active.id); await api.devnetPayDeposit(deal.id, active.id); })}>
                            {busy === 'devnet' ? <Spinner size={13} /> : t('rails.devnetPay')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}

                  {sent && (
                    <div className="space-y-2">
                      <DepositProgress key={active.id} dealId={deal.id} depositId={active.id} network={active.network} sentAt={sentAt[active.id]}
                        onCredited={() => { void refresh(); }} />
                      <button className="text-xs text-gold hover:text-gold-soft" onClick={() => setShowDetails((v) => !v)}>
                        {showDetails ? t('bringIn.hideDetails') : t('bringIn.showDetails')}
                      </button>
                      {showDetails && (
                        <div className="text-xs text-cream-dim space-y-1 break-all">
                          <p>{t('bringIn.sendWhat', { amount: m(active.amount), chain: chainName })}</p>
                          {kind === 'stellar' ? <p className="font-mono">{active.address}</p> : (
                            <>
                              {active.receiveAddress && <p>{t('bringIn.receiveAddress')} <span className="font-mono">{active.receiveAddress}</span></p>}
                              <p>{t('rails.reference')} <span className="font-mono">{active.address}</span></p>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {walletPopup && (
                    <PayDepositModal deposit={active} devnet={!!rail?.devnet} testToken={!!rail?.testToken} initial="wallet" only="wallet"
                      onClose={() => setWalletPopup(false)} onSent={() => markSent(active.id)} />
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ---- what the deal has paid out and refunded ---- */}
      {btc && fundedOrBeyond && (
        <div className="mt-6 space-y-3">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowUpFromLine size={15} className="text-gold" />{t('rails.public.payoutsHeading')}</h4>
          {payouts ? <BtcPayouts payouts={payouts} me={me} purposeLabel={purposeLabel} />
            : payoutsFailed ? <p className="text-sm text-red-600 dark:text-red-400">{t('btc.out.unreadable')}</p>
            : <p className="text-sm text-cream-dim inline-flex items-center gap-2"><Spinner size={13} />{t('btc.out.loading')}</p>}
        </div>
      )}
      {!btc && fundedOrBeyond && payouts && (
        <div className="mt-6 space-y-3">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowUpFromLine size={15} className="text-gold" />{t('rails.public.payoutsHeading')}</h4>

          {(payouts.waitingForWallet ?? []).map((w) => (
            <div key={w.party} className="rounded-xl border border-red-500/40 p-3 text-sm space-y-1">
              <p className="font-medium">
                {w.party === me ? t('rails.public.waitingMine') : t(`rails.public.waitingOther.${w.party}`)}
              </p>
              <p className="text-cream-dim text-xs">
                {w.party === me
                  ? t('rails.public.waitingMineBody', { amount: m(w.amount), chain: chainName, reason: defaultReason })
                  : t('rails.public.waitingOtherBody', { amount: m(w.amount) })}
              </p>
            </div>
          ))}

          {payouts.payouts.length === 0 && (payouts.waitingForWallet ?? []).length === 0 ? (
            <p className="text-cream-dim text-sm">{t('rails.public.noPayouts')}</p>
          ) : (
            <ul className="space-y-2">
              {payouts.payouts.map((p) => (
                <li key={p.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-cream">{purposeLabel(p)}</span>
                    <StatusPill label={statusLabel(p.status)} tone={STATUS_TONE[p.status]} />
                  </div>
                  <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                    <span>{t('rails.public.sentNet', { net: m(p.net) })}</span>
                    <span className="text-cream-dim text-xs">{t('rails.public.feeOf', { fee: m(p.fee), gross: m(p.gross) })}</span>
                    {p.payTx && (txUrl(p.network, p.payTx)
                      ? <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer" href={txUrl(p.network, p.payTx)!}>{t('dealDetail.tx')}</a>
                      : <span className="font-mono text-xs text-cream-dim" title={p.payTx}>{p.payTx.slice(0, 10)}…</span>)}
                    <span className="text-cream-dim/70 text-xs">{new Date(p.updatedAt).toLocaleString()}</span>
                  </div>
                  <p className="text-cream-dim/70 text-xs font-mono break-all">→ {p.destination}</p>
                  {p.status === 'HELD' && (
                    <div className="text-xs space-y-0.5">
                      <p className="text-red-600 dark:text-red-400">
                        {p.heldReason === 'WALLET'
                          ? (p.party === me ? t('rails.public.heldMine', { reason: defaultReason }) : t('rails.public.heldOther'))
                          : t('rails.public.heldPayment')}
                      </p>
                      {p.error && <p className="text-cream-dim/70 break-words">{p.error}</p>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && <p className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
