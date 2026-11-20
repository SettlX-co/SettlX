import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import { api, type WithdrawalLatest } from './api';
import { isEvmNetwork, railLabel, txUrl } from './rail-names';
import { evmChain } from '@settlx/shared';
import { fmtMoney } from './format';

/**
 * My latest withdrawal, live, part by part, until the money is confirmed on
 * the other side:
 *
 *   asked -> burned on SecureX -> (waiting for a refill from the vaults) ->
 *   paid on the chain -> confirmations (Ethereum) -> done
 *
 * A chronometer runs from the request; a countdown estimates what is left
 * from the refill's ready time, the chain's block time and the 15-second pass.
 */

const m = (v: string) => fmtMoney(v, 6);
const mmss = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
type Leg = WithdrawalLatest['legs'][number];
type StepState = 'done' | 'active' | 'waiting' | 'problem';

/** Nothing more will happen to this part. */
export function legFinal(l: Leg): boolean {
  if (l.status === 'FAILED' || l.status === 'RETURNED') return true;
  if (l.status !== 'PAID') return false;
  return !l.paid?.confirmations || l.paid.confirmations.have >= l.paid.confirmations.need;
}

export function WithdrawProgress({ onAllDone }: { onAllDone?: () => void }) {
  const { t } = useTranslation();
  const [w, setW] = useState<WithdrawalLatest | null>(null);
  const [now, setNow] = useState(Date.now());
  const doneOnce = useRef(false);
  const finishedAt = useRef<number | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const x = await api.accountWithdrawalLatest();
        if (stop) return;
        setW(x);
        if (x.legs.length && x.legs.every(legFinal)) {
          finishedAt.current ??= Date.now();
          if (!doneOnce.current) { doneOnce.current = true; onAllDone?.(); }
        }
      } catch { /* the next poll tries again */ }
    };
    void load();
    const poll = setInterval(() => { if (!doneOnce.current) void load(); }, 3000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { stop = true; clearInterval(poll); clearInterval(tick); };
  }, [onAllDone]);

  if (!w || !w.legs.length || !w.requestedAt) return null;
  const allDone = w.legs.every(legFinal);
  const start = new Date(w.requestedAt).getTime();
  const end = allDone ? (finishedAt.current ?? now) : now;
  const pass = w.passSeconds / 2 + 2;

  const leftFor = (l: Leg): number => {
    if (legFinal(l)) return 0;
    if (l.status === 'STUCK') return NaN;
    const conf = (evmChain(l.network)?.confirmations ?? 0) * l.blockSeconds;
    if (l.status === 'REQUESTED') return pass + 5 + l.blockSeconds + conf;
    if (l.status === 'BURNED') {
      const refill = l.waitingForFunds?.refillReadyAt ? (new Date(l.waitingForFunds.refillReadyAt).getTime() - now) / 1000 : 0;
      return Math.max(0, refill) + pass + l.blockSeconds + conf;
    }
    const c = l.paid?.confirmations;
    return c ? (c.need - c.have) * l.blockSeconds : 0;
  };
  const lefts = w.legs.map(leftFor).filter((x) => !Number.isNaN(x));
  const left = allDone ? null : lefts.length ? Math.max(...lefts) : null;
  const stuck = w.legs.some((l) => l.status === 'STUCK');

  const stepsFor = (l: Leg) => {
    const rail = railLabel(l.network);
    const s: Array<{ state: StepState; label: string; detail?: React.ReactNode }> = [];
    s.push({ state: 'done', label: t('withdrawProgress.asked') });
    const burned = !!l.burnTx || ['BURNED', 'PAID', 'STUCK'].includes(l.status);
    s.push({
      state: burned ? 'done' : l.status === 'FAILED' ? 'problem' : 'active',
      label: t('withdrawProgress.burned'),
      detail: l.status === 'FAILED' ? <span className="text-red-600 dark:text-red-400">{t('withdrawProgress.failed')}</span> : undefined,
    });
    if (l.status === 'FAILED') return s;
    if (l.waitingForFunds) {
      const ready = l.waitingForFunds.refillReadyAt ? new Date(l.waitingForFunds.refillReadyAt).getTime() : null;
      s.push({
        state: 'active', label: t('withdrawProgress.refill', { rail }),
        detail: ready ? (ready > now ? t('withdrawProgress.refillIn', { time: mmss((ready - now) / 1000) }) : t('withdrawProgress.refillDue'))
          : t('withdrawProgress.refillPlanned'),
      });
    }
    if (l.status === 'STUCK') {
      s.push({ state: 'problem', label: t('rails.status.STUCK'), detail: l.error ?? undefined });
      return s;
    }
    if (l.status === 'RETURNED') {
      s.push({ state: 'done', label: t('rails.status.RETURNED') });
      return s;
    }
    const paid = l.status === 'PAID';
    s.push({
      state: paid ? 'done' : burned && !l.waitingForFunds ? 'active' : 'waiting',
      label: t('withdrawProgress.paid', { rail }),
      detail: paid && l.payTx && /^(0x)?[0-9a-f]{64}$/i.test(l.payTx) ? (
        <>
          {l.paid?.block ? t('depositProgress.inBlock', { block: l.paid.block.toLocaleString() }) + ' · ' : ''}
          <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={txUrl(l.network, l.payTx) ?? undefined}>{t('dealDetail.tx')}</a>
        </>
      ) : !paid && l.attempts > 0 ? t('withdrawProgress.retrying', { count: l.attempts }) : undefined,
    });
    if (isEvmNetwork(l.network)) {
      const c = l.paid?.confirmations;
      s.push({
        state: c && c.have >= c.need ? 'done' : paid ? 'active' : 'waiting',
        label: t('depositProgress.confirmations', { have: c ? Math.min(c.have, c.need) : 0, need: c?.need ?? evmChain(l.network)?.confirmations ?? 3 }),
        detail: (
          <span className="inline-flex gap-1 align-middle">
            {Array.from({ length: c?.need ?? evmChain(l.network)?.confirmations ?? 3 }).map((_, i) => (
              <span key={i} className={`inline-block w-6 h-1.5 rounded-full transition-colors duration-700 ${
                c && i < c.have ? 'bg-gold' : paid && c && i === c.have ? 'bg-gold/40 animate-pulse' : 'bg-ink-600'}`} />
            ))}
          </span>
        ),
      });
    }
    s.push({ state: legFinal(l) ? 'done' : 'waiting', label: t('withdrawProgress.received', { net: m(l.net) }) });
    return s;
  };

  const doneSteps = w.legs.reduce((n, l) => n + stepsFor(l).filter((x) => x.state === 'done').length, 0);
  const allSteps = w.legs.reduce((n, l) => n + stepsFor(l).length, 0);

  return (
    <div className="rounded-xl border border-gold/30 bg-gold/[0.03] p-4 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm text-cream">
          {allDone ? t('withdrawProgress.done') : stuck ? t('withdrawProgress.someStuck') : t('withdrawProgress.title', { count: w.legs.length })}
        </p>
        <div className="flex items-baseline gap-4 font-mono text-sm">
          <span className="text-cream" title={t('withdrawProgress.elapsed')}>⏱ {mmss((end - start) / 1000)}</span>
          {left !== null && <span className="text-gold">{left > 1 ? t('depositProgress.left', { time: mmss(left) }) : t('depositProgress.anyMoment')}</span>}
        </div>
      </div>
      <div className="h-1 w-full rounded-full bg-ink-600 overflow-hidden">
        <div className={`h-full bg-gold transition-all duration-1000 ${allDone ? '' : 'animate-pulse'}`} style={{ width: `${(doneSteps / allSteps) * 100}%` }} />
      </div>
      {w.legs.map((l) => (
        <div key={l.id} className="space-y-2">
          <p className="text-sm">
            <span className="text-cream">{m(l.amount)} USDC</span>
            <span className="text-cream-dim"> → {railLabel(l.network)} </span>
            <span className="font-mono text-xs">{l.destination.slice(0, 6)}…{l.destination.slice(-4)}</span>
          </p>
          <ol className="space-y-1.5 pl-1">
            {stepsFor(l).map((s, i) => (
              <li key={i} className="flex items-start gap-2.5 text-sm">
                <span className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center shrink-0 transition-all duration-500 ${
                  s.state === 'done' ? 'bg-gold text-ink-900'
                    : s.state === 'active' ? 'border-2 border-gold text-gold shadow-[0_0_0_4px_rgba(216,178,106,0.15)] animate-pulse'
                    : s.state === 'problem' ? 'border-2 border-red-500 text-red-500'
                    : 'border border-ink-600 text-cream-dim/50'}`}>
                  {s.state === 'done' ? <Check size={12} strokeWidth={3} /> : s.state === 'active' ? <Loader2 size={11} className="animate-spin" />
                    : s.state === 'problem' ? <AlertTriangle size={11} /> : null}
                </span>
                <span className="min-w-0">
                  <span className={s.state === 'waiting' ? 'text-cream-dim/60' : 'text-cream'}>{s.label}</span>
                  {s.detail && <span className="block text-cream-dim text-xs mt-0.5 break-all">{s.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </div>
  );
}
