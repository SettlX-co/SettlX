import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';
import type { DealPayouts, PublicPayout } from './api';
import { btcPayoutParts, fmtBtc } from './btc';
import { txUrl } from './rail-names';
import { StatusPill } from './components/StatusPill';
import type { PillTone } from './components/StatusPill';

/** A Bitcoin payment is PAID once it is broadcast, hours before nobody can undo it: the words say "sent", never "paid". */
const TONE: Record<PublicPayout['status'], PillTone> = { REQUESTED: 'neutral', BURNED: 'gold', PAID: 'emerald', HELD: 'red' };

/**
 * What a deal in BTC has paid out, and what waits. Each payout says what the
 * transfer fee and the miner fee took and what is left. Money the miner fee
 * holds back is told apart from money a wallet cannot take: the first is
 * nobody's fault and leaves by itself.
 */
export function BtcPayouts({ payouts, me, purposeLabel }: {
  payouts: DealPayouts; me: 'BUYER' | 'SELLER'; purposeLabel: (p: PublicPayout) => string;
}) {
  const { t } = useTranslation();
  const held = payouts.heldAmounts ?? [];
  const waiting = payouts.waitingForWallet ?? [];
  if (!payouts.payouts.length && !held.length && !waiting.length) return <p className="text-cream-dim text-sm">{t('rails.public.noPayouts')}</p>;
  return (
    <>
      {held.map((h, i) => (
        <div key={`held-${i}`} className="rounded-xl border border-ink-600 p-3 text-sm flex items-start gap-3">
          <Clock size={16} className="text-gold shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-medium">{h.party === me ? t('btc.held.mine', { amount: fmtBtc(h.amount) }) : t(`btc.held.${h.party}`, { amount: fmtBtc(h.amount) })}</p>
            <p className="text-cream-dim text-xs">{t(`btc.held.${h.reason}`)}</p>
          </div>
        </div>
      ))}
      {waiting.map((w, i) => (
        <div key={`wallet-${i}`} className="rounded-xl border border-red-500/40 p-3 text-sm space-y-1">
          <p className="font-medium">{w.party === me ? t('rails.public.waitingMine') : t(`rails.public.waitingOther.${w.party}`)}</p>
          <p className="text-cream-dim text-xs">{t(w.party === me ? 'btc.wallet.mineBody' : 'btc.wallet.otherBody', { amount: fmtBtc(w.amount) })}</p>
        </div>
      ))}
      {payouts.payouts.length > 0 && (
        <ul className="space-y-2">
          {payouts.payouts.map((p) => {
            const parts = btcPayoutParts(p, payouts.withdrawFeeBps);
            const link = p.payTx ? txUrl(p.network, p.payTx) : null;
            return (
              <li key={p.id} className="rounded-xl border border-ink-600 p-3 text-sm space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-cream">{purposeLabel(p)}</span>
                  <StatusPill label={t(`btc.out.status.${p.status}`)} tone={TONE[p.status]} />
                </div>
                <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                  <span className="text-cream">{t(p.status === 'PAID' ? 'btc.out.sent' : 'btc.out.toSend', { net: fmtBtc(p.net) })}</span>
                  {p.payTx && (link
                    ? <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer" href={link}>{t('dealDetail.tx')}</a>
                    : <span className="font-mono text-xs text-cream-dim" title={p.payTx}>{p.payTx.slice(0, 10)}…</span>)}
                  <span className="text-cream-dim/70 text-xs">{new Date(p.updatedAt).toLocaleString()}</span>
                </div>
                <p className="text-cream-dim text-xs">
                  {parts ? t('btc.out.parts', { gross: fmtBtc(p.gross), transfer: parts.transferFee, miner: parts.minerFee })
                    : t('btc.out.partsOne', { gross: fmtBtc(p.gross), fee: fmtBtc(p.fee) })}
                </p>
                <p className="text-cream-dim/70 text-xs font-mono break-all">→ {p.destination}</p>
                {p.status === 'HELD' && (p.heldReason === 'WALLET' ? (
                  // The wallet's fault, said as such; the server's own words speak of a trustline Bitcoin does not have.
                  <p className="text-red-600 dark:text-red-400 text-xs">{t(p.party === me ? 'btc.wallet.mineBody' : 'btc.wallet.otherBody', { amount: fmtBtc(p.net) })}</p>
                ) : (
                  <div className="text-xs space-y-0.5">
                    <p className="text-red-600 dark:text-red-400">{t('rails.public.heldPayment')}</p>
                    {p.error && <p className="text-cream-dim/70 break-words">{p.error}</p>}
                  </div>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {payouts.payouts.some((p) => p.status === 'PAID') && <p className="text-cream-dim text-xs">{t('btc.out.finality')}</p>}
    </>
  );
}
