import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BitcoinFunding, BitcoinUncredited, DealFunding } from './api';
import { fmtBtc, isPositive } from './btc';
import { btcScreen, markSent, unmark, type SentMarks } from './btc-funding';
import { BtcPayCard } from './BtcPayCard';
import { DepositProgress } from './DepositProgress';
import { railLabel, txUrl } from './rail-names';
import { Spinner } from './components/Loading';

const MARKS_KEY = 'settlx.deal.btcSentAt';
const readMarks = (): SentMarks => { try { return JSON.parse(localStorage.getItem(MARKS_KEY) ?? '') as SentMarks; } catch { return {}; } };
const writeMarks = (m: SentMarks) => { try { localStorage.setItem(MARKS_KEY, JSON.stringify(m)); } catch { /* the mark then lasts as long as the page */ } };

/** A payment that came and does not count: how much, why, and its transaction. */
function Uncounted({ text, network, txid }: { text: string; network: string; txid: string }) {
  const { t } = useTranslation();
  const url = txUrl(network, txid);
  return (
    <p className="rounded-xl border border-amber-600/60 dark:border-amber-400/50 bg-amber-500/10 p-3 text-sm text-cream">
      {text}{' '}
      {url ? <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={url}>{t('dealDetail.tx')}</a>
        : <span className="font-mono text-xs break-all">{txid}</span>}
    </p>
  );
}

/** What came and was not counted, too late or too small, and what to do about it: in every state of the deal. */
export function BtcUncounted({ network, uncredited, funding }: {
  network: string; uncredited: BitcoinUncredited;
  /** The deal is still being paid in: a payment too small then leaves as much to send. */
  funding: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-4 space-y-2">
      {uncredited.late.map((p) => <Uncounted key={p.txid} network={network} txid={p.txid} text={t('btc.fund.late', { amount: fmtBtc(p.amount) })} />)}
      {uncredited.tooSmall.map((p) => <Uncounted key={p.txid} network={network} txid={p.txid} text={t(funding ? 'btc.fund.tooSmall' : 'btc.fund.tooSmallAfter', { amount: fmtBtc(p.amount) })} />)}
    </div>
  );
}

/**
 * Paying into a deal in BTC. One thing at a time (btc-funding.ts): open an
 * address, send exactly this, wait for what is on its way, or stop paying an
 * address that reached its time limit and get another. What is on its way is
 * followed live beside it.
 */
export function BtcFundPanel({ dealId, network, funding, bitcoin, feePct, opening, onOpen, onChanged }: {
  dealId: string; network: string; funding: DealFunding; bitcoin: BitcoinFunding;
  /** The transfer fee as a percentage, for the texts. */
  feePct: string;
  opening: boolean; onOpen: () => void; onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [marks, setMarks] = useState<SentMarks>(readMarks);
  // The time limit is passed on a page left open too.
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const h = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(h); }, []);
  const mark = (m: SentMarks) => { writeMarks(m); setMarks(m); };
  const { show, pay, follow, sentAt } = btcScreen(bitcoin, marks, now);
  const deposit = funding.deposits.find((d) => d.id === pay?.depositId);
  const followed = funding.deposits.find((d) => d.id === follow);
  const open = (label: string) => (
    <button disabled={opening || funding.rails.length === 0} className="btn-gold text-sm" onClick={onOpen}>{opening ? <Spinner size={13} /> : label}</button>
  );

  return (
    <div className="space-y-3">
      {show === 'wait' && <p className="text-sm text-cream font-medium">{t('btc.fund.wait')}</p>}
      {show !== 'wait' && isPositive(bitcoin.onItsWay) && <p className="text-sm text-cream">{t('btc.fund.onItsWay', { amount: fmtBtc(bitcoin.onItsWay) })}</p>}
      {show === 'marked' && pay && (
        <div className="rounded-xl border border-gold/30 p-4 space-y-2 text-sm">
          <p className="text-cream">{t('btc.pay.marked', { amount: fmtBtc(pay.amount) })}</p>
          <button type="button" className="text-xs text-gold hover:text-gold-soft" onClick={() => mark(unmark(marks, pay))}>{t('btc.pay.unmark')}</button>
        </div>
      )}
      {followed && <DepositProgress key={followed.id} dealId={dealId} depositId={followed.id} network={followed.network} sentAt={sentAt} onCredited={onChanged} />}

      {show === 'open' && (
        <div className="space-y-2">
          <p className="text-sm text-cream-dim">{t('btc.fund.missing', { missing: fmtBtc(funding.shortfall) })}</p>
          <p className="text-cream-dim text-xs">{t('btc.fund.openHint', { pct: feePct })}</p>
          {open(t('rails.public.open'))}
          {funding.rails.length === 0 && <p className="text-xs text-red-600 dark:text-red-400">{t('rails.public.noRail', { chain: railLabel(network) })}</p>}
        </div>
      )}
      {show === 'new_address' && (
        <div className="rounded-xl border border-amber-600/60 dark:border-amber-400/50 bg-amber-500/10 p-4 space-y-2 text-sm">
          <p className="font-medium text-cream">{t('btc.fund.newTitle')}</p>
          <p className="text-cream">{t('btc.fund.newBody')}</p>
          <p className="text-cream">{t('btc.pay.already')}</p>
          {open(t('btc.fund.newButton'))}
        </div>
      )}
      {show === 'pay' && pay && (
        <BtcPayCard pay={pay} network={network} feePct={feePct} fee={pay.rest || !deposit ? null : { fee: deposit.fee, net: deposit.net }}
          onSent={() => mark(markSent(marks, pay, Date.now()))} />
      )}
    </div>
  );
}
