import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2 } from 'lucide-react';
import { api, type DepositProgress as Progress, type RailNetwork } from './api';
import { btcOfSats } from './btc';
import { railKey, railKind, railLabel, txUrl } from './rail-names';

/**
 * A deposit, live: each step ticks as it happens on the chains, with a
 * chronometer since the payment left and a countdown to the credit.
 *
 *   EVM:     payment sent -> in a block -> 1/n ... n/n confirmations (the chain's own n) -> minted on SecureX -> credited
 *   Stellar:  payment sent -> final on Stellar (no confirmations to wait for) -> minted -> credited
 *   Bitcoin:  payment sent -> seen (in the mempool or a block) -> 1/n ... n/n confirmations -> counted on the deal. Told by the
 *             API's own words for it (`bitcoin`), which a deposit paid in several times has too.
 *
 * The countdown is an estimate from the chain's block time and the
 * watcher's cycle; it is corrected every time a new block or step arrives.
 */

const mmss = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

type StepState = 'done' | 'active' | 'waiting';

export function DepositProgress({ depositId, dealId, network, sentAt, onCredited }: {
  depositId: string;
  /** A deposit made for a deal (a public crypto deal's buyer): it ends when minted to the deal address, with no account to credit. */
  dealId?: string;
  network: RailNetwork;
  /** When this browser sent the payment (or asked the test wallet to), if it did. */
  sentAt?: number;
  onCredited?: () => void;
}) {
  const { t } = useTranslation();
  const [p, setP] = useState<Progress | null>(null);
  const [now, setNow] = useState(Date.now());
  // When each confirmation count was first seen, to count down from the latest block.
  const lastBlockSeenAt = useRef<{ have: number; at: number } | null>(null);
  const creditedOnce = useRef(false);
  // When the payment was first seen deep enough: the forwarding countdown runs from there.
  const deepSince = useRef<number | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const x = dealId ? await api.dealDepositProgress(dealId, depositId) : await api.depositProgress(depositId);
        if (stop) return;
        if (x.confirmations && (!lastBlockSeenAt.current || lastBlockSeenAt.current.have !== x.confirmations.have)) {
          lastBlockSeenAt.current = { have: x.confirmations.have, at: Date.now() };
        }
        setP(x);
        // On Bitcoin a part counted is not the end while another is on its way.
        if ((x.bitcoin ? x.bitcoin.state === 'credited' : x.credited) && !creditedOnce.current) { creditedOnce.current = true; onCredited?.(); }
      } catch { /* the next poll tries again */ }
    };
    void load();
    const poll = setInterval(() => { if (!creditedOnce.current) void load(); }, 3000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { stop = true; clearInterval(poll); clearInterval(tick); };
  }, [depositId, dealId, onCredited]);

  if (!p) return null;
  const kind = railKind(network);
  const stellar = kind === 'stellar';
  const bitcoin = kind === 'bitcoin';
  const btcState = p.bitcoin?.state;
  const btcDone = btcState === 'credited' || btcState === 'reorganised';
  const finished = bitcoin ? btcDone : !!p.credited;
  const conf = p.confirmations;
  const confirmedDeep = stellar ? !!p.paid : (!!conf && conf.have >= conf.need) || (bitcoin && btcDone);
  // A plain transfer to the receiving address is forwarded into the deposit
  // contract once confirmed, and that deposit is confirmed in turn.
  const viaAddress = p.via === 'address';
  const fwd = p.forwarded;
  const readyToMint = viaAddress ? !!fwd && fwd.confirmations.have >= fwd.confirmations.need : confirmedDeep;
  if (confirmedDeep && deepSince.current === null) deepSince.current = now;
  const paidAt = p.paid?.at ? new Date(p.paid.at).getTime() : null;
  const start = sentAt ?? paidAt ?? null;
  const end = finished && p.credited ? new Date(p.credited.at).getTime() : now;

  // What is left, in seconds: blocks still to come, then about half a watcher pass, then the credit.
  let left: number | null = null;
  // Held for room in the treasury: nobody can say for how long.
  if (!finished && p.paid && btcState !== 'held') {
    const pass = p.passSeconds / 2 + 2;
    const sinceBlock = lastBlockSeenAt.current ? (now - lastBlockSeenAt.current.at) / 1000 : 0;
    // Forwarding: a little gas, an approval and the deposit, about three blocks; then its own confirmations.
    const forwardLeg = viaAddress && conf ? 3 * p.blockSeconds + conf.need * p.blockSeconds : 0;
    if (!confirmedDeep && conf) {
      left = (conf.need - conf.have) * p.blockSeconds - sinceBlock + pass + forwardLeg;
    } else if (viaAddress && !fwd && conf) {
      left = forwardLeg + pass - (now - (deepSince.current ?? now)) / 1000;
    } else if (viaAddress && fwd && !readyToMint) {
      left = (fwd.confirmations.need - fwd.confirmations.have) * p.blockSeconds + pass;
    } else if (!p.minted || bitcoin) {
      left = pass - (lastBlockSeenAt.current ? (now - lastBlockSeenAt.current.at) / 1000 : 0);
    } else {
      left = 3;
    }
  }

  const steps: Array<{ key: string; state: StepState; label: string; detail?: React.ReactNode }> = [];
  steps.push({
    key: 'sent', state: p.paid || sentAt ? 'done' : 'active',
    label: t('depositProgress.sent'),
    detail: !p.paid && !sentAt ? t('depositProgress.waitingForPayment') : undefined,
  });
  steps.push({
    key: 'onchain', state: p.paid ? 'done' : sentAt ? 'active' : 'waiting',
    label: viaAddress ? t('depositProgress.receivedAtAddress') : bitcoin ? t('btc.progress.seen', { chain: railLabel(network) }) : t(`depositProgress.onChain.${railKey(network)}`, { chain: railLabel(network) }),
    detail: p.bitcoin?.payments.length ? (
      <>
        {p.bitcoin.payments.map((x) => (
          <span key={`${x.txid}:${x.vout}`} className="block">
            {btcOfSats(x.sats)} BTC{x.blockHeight === null ? '' : ` · ${t('depositProgress.inBlock', { block: x.blockHeight.toLocaleString() })}`}
            {' · '}{txUrl(network, x.txid)
              ? <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={txUrl(network, x.txid)!}>{t('dealDetail.tx')}</a>
              : <span className="font-mono" title={x.txid}>{x.txid.slice(0, 10)}…</span>}
          </span>
        ))}
      </>
    ) : p.paid ? (
      <>
        {p.paid.block ? t('depositProgress.inBlock', { block: p.paid.block.toLocaleString() }) : t('depositProgress.final')}
        {' · '}<a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={txUrl(network, p.paid.tx) ?? undefined}>{t('dealDetail.tx')}</a>
      </>
    ) : bitcoin ? t('btc.progress.waiting') : sentAt ? t('depositProgress.waitingForBlock', { seconds: p.blockSeconds }) : undefined,
  });
  if (!stellar && conf) {
    steps.push({
      key: 'confirmations', state: confirmedDeep ? 'done' : p.paid ? 'active' : 'waiting',
      label: t('depositProgress.confirmations', { have: Math.min(conf.have, conf.need), need: conf.need }),
      detail: (
        <>
        {bitcoin && p.paid && !confirmedDeep && <span className="block mb-1">{t('btc.progress.confirming')}</span>}
        <span className="inline-flex gap-1 align-middle">
          {Array.from({ length: conf.need }).map((_, i) => (
            <span key={i} className={`inline-block w-6 h-1.5 rounded-full transition-colors duration-700 ${
              i < conf.have ? 'bg-gold' : p.paid && i === conf.have ? 'bg-gold/40 animate-pulse' : 'bg-ink-600'}`} />
          ))}
        </span>
        </>
      ),
    });
  }
  if (viaAddress) {
    steps.push({
      key: 'forwarded', state: fwd ? (readyToMint ? 'done' : 'active') : confirmedDeep ? 'active' : 'waiting',
      label: t('depositProgress.forwarded'),
      detail: fwd ? (
        <>
          {t('depositProgress.forwardedIn', { block: fwd.block.toLocaleString(), have: Math.min(fwd.confirmations.have, fwd.confirmations.need), need: fwd.confirmations.need })}
          {' · '}<a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={txUrl(network, fwd.tx) ?? undefined}>{t('dealDetail.tx')}</a>
        </>
      ) : confirmedDeep ? t('depositProgress.forwarding', { n: conf?.need ?? 1 }) : undefined,
    });
  }
  steps.push({
    key: 'minted', state: (bitcoin ? btcDone : p.minted) ? 'done' : readyToMint ? 'active' : 'waiting',
    label: t(bitcoin ? 'btc.progress.counted' : dealId ? 'depositProgress.mintedDeal' : 'depositProgress.minted'),
    detail: btcState === 'held' ? t('btc.progress.held') : btcState === 'reorganised' ? t('btc.progress.reorganised')
      : readyToMint && !(bitcoin ? btcDone : p.minted) ? t('depositProgress.waitingForWatcher', { seconds: p.passSeconds }) : undefined,
  });
  // On a deal there is no account to credit: minted to the deal address is the end.
  if (!dealId) {
    steps.push({
      key: 'credited', state: p.credited ? 'done' : p.minted ? 'active' : 'waiting',
      label: t('depositProgress.credited'),
    });
  }
  const doneCount = steps.filter((s) => s.state === 'done').length;

  return (
    <div className="rounded-xl border border-gold/30 bg-gold/[0.03] p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm text-cream">
          {finished ? t(dealId ? 'depositProgress.doneDeal' : 'depositProgress.done') : t('depositProgress.title')}
        </p>
        <div className="flex items-baseline gap-4 font-mono text-sm">
          {start !== null && (
            <span className="text-cream" title={t('depositProgress.elapsed')}>⏱ {mmss((end - start) / 1000)}</span>
          )}
          {left !== null && (
            <span className="text-gold" title={t('depositProgress.remaining')}>
              {left > 1 ? t('depositProgress.left', { time: mmss(left) }) : t('depositProgress.anyMoment')}
            </span>
          )}
        </div>
      </div>
      <div className="h-1 w-full rounded-full bg-ink-600 overflow-hidden">
        <div className={`h-full bg-gold transition-all duration-1000 ${finished ? '' : 'animate-pulse'}`}
          style={{ width: `${(doneCount / steps.length) * 100}%` }} />
      </div>
      <ol className="space-y-2">
        {steps.map((s) => (
          <li key={s.key} className="flex items-start gap-2.5 text-sm">
            <span className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center shrink-0 transition-all duration-500 ${
              s.state === 'done' ? 'bg-gold text-ink-900'
                : s.state === 'active' ? 'border-2 border-gold text-gold shadow-[0_0_0_4px_rgba(216,178,106,0.15)] animate-pulse'
                : 'border border-ink-600 text-cream-dim/50'}`}>
              {s.state === 'done' ? <Check size={12} strokeWidth={3} /> : s.state === 'active' ? <Loader2 size={11} className="animate-spin" /> : null}
            </span>
            <span className="min-w-0">
              <span className={s.state === 'waiting' ? 'text-cream-dim/60' : 'text-cream'}>{s.label}</span>
              {s.detail && <span className="block text-cream-dim text-xs mt-0.5">{s.detail}</span>}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
