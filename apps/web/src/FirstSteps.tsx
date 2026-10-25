import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Clock, AlertCircle, ArrowRight, X } from 'lucide-react';
import { api } from './api';

/**
 * What a newcomer has left to do before they can trade, worked out from where
 * they actually are.
 *
 * ## Why a checklist and not a banner
 *
 * The Deals screen already had a first-run banner, and it was static text
 * that assumed setup was finished: "hit New deal". A new customer cannot do
 * that yet -- deal creation is refused until their company is verified, and
 * on SecureX they cannot sign anything without a key vault, which cannot be
 * created without a passkey. The order matters and is not obvious, so this
 * lists it, says which steps are done, and sends each remaining one to the
 * screen that does it.
 *
 * ## What "done" means, step by step
 *
 *   account      always -- they are reading this signed in
 *   verify       KYC APPROVED (or NOT_APPLICABLE); PENDING/SUBMITTED is shown
 *                as in review, REJECTED as needing attention
 *   two-factor   at least one factor of either kind
 *   vault        a vault exists on the server
 *   first deal   the Deals list is not empty
 *
 * It disappears by itself once all five are done, and can be hidden earlier;
 * hiding is remembered per user, in this browser only.
 */

export type FirstStepsScreen = 'verification' | 'security' | 'vault' | 'howto';

type State = 'done' | 'todo' | 'review' | 'attention' | 'blocked';

export function FirstSteps({ userId, isBuyer, kycStatus, hasDeals, go, onVisible }: {
  userId: string;
  isBuyer: boolean;
  /** As `api.kycMe()` reports it; null while it has not loaded. */
  kycStatus: string | null;
  hasDeals: boolean;
  go: (screen: FirstStepsScreen) => void;
  /** Told whether the checklist is on screen, so the parent can hold back its own tip. */
  onVisible?: (visible: boolean) => void;
}) {
  const { t } = useTranslation();
  const hideKey = `settlx.firstSteps.hidden.${userId}`;
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(hideKey) === '1'; } catch { return false; }
  });
  const [factors, setFactors] = useState<{ kind: string }[] | null>(null);
  const [hasVault, setHasVault] = useState<boolean | null>(null);

  useEffect(() => {
    api.mfaStatus().then((s) => setFactors(s.factors)).catch(() => setFactors([]));
    // Dynamic, and deliberately: this component sits on the Deals screen in
    // the eager bundle, and the vault client is only wanted here for one
    // existence check. A static import is how a heavy module once ended up in
    // the main chunk and blanked the whole app.
    import('./vault-client')
      .then((m) => m.fetchVault())
      .then((v) => setHasVault(v !== null))
      .catch(() => setHasVault(false));
  }, []);

  const hasPasskey = (factors ?? []).some((f) => f.kind === 'WEBAUTHN');
  const verifyState: State =
    kycStatus === 'APPROVED' || kycStatus === 'NOT_APPLICABLE' ? 'done'
      : kycStatus === 'PENDING' || kycStatus === 'SUBMITTED' ? 'review'
        : kycStatus === 'REJECTED' ? 'attention'
          : 'todo';

  const steps: Array<{ key: string; state: State; target?: FirstStepsScreen; note?: string }> = [
    { key: 'account', state: 'done' },
    { key: 'verify', state: verifyState, target: 'verification' },
    { key: 'twoFactor', state: (factors?.length ?? 0) > 0 ? 'done' : 'todo', target: 'security' },
    {
      key: 'vault',
      // A vault cannot be created without a passkey: the vault page itself
      // refuses and sends the user to Security. Saying so here, before they
      // click, saves them the round trip.
      state: hasVault ? 'done' : hasPasskey ? 'todo' : 'blocked',
      target: hasVault ? undefined : hasPasskey ? 'vault' : 'security',
      note: !hasVault && !hasPasskey ? t('firstSteps.vault.needsPasskey') : undefined,
    },
    { key: isBuyer ? 'firstDealBuyer' : 'firstDealSeller', state: hasDeals ? 'done' : 'todo' },
  ];

  const total = steps.length;
  const done = steps.filter((s) => s.state === 'done').length;
  // Wait for both lookups before deciding anything: drawing the list and then
  // ticking boxes a moment later looks like the app changing its mind.
  const ready = factors !== null && hasVault !== null && kycStatus !== null;
  const visible = ready && !hidden && done < total;

  useEffect(() => { onVisible?.(visible); }, [visible, onVisible]);

  if (!visible) return null;

  const hide = () => {
    setHidden(true);
    try { localStorage.setItem(hideKey, '1'); } catch { /* private mode: hide for this visit only */ }
  };

  const nextIndex = steps.findIndex((s) => s.state !== 'done');

  return (
    <section className="panel p-6 mb-6 border-gold/30" aria-labelledby="first-steps-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="first-steps-title" className="font-serif text-2xl text-cream">{t('firstSteps.title')}</h2>
          <p className="text-cream-dim text-sm mt-1">{t('firstSteps.progress', { done, total })}</p>
        </div>
        <button type="button" onClick={hide} className="icon-btn" aria-label={t('firstSteps.hide')} title={t('firstSteps.hide')}>
          <X size={14} />
        </button>
      </div>

      <div className="mt-4 h-1 rounded-full bg-ink-600 overflow-hidden" aria-hidden="true">
        <div className="h-full bg-gold transition-all duration-500" style={{ width: `${(done / total) * 100}%` }} />
      </div>

      <ol className="mt-5 space-y-4">
        {steps.map((s, i) => {
          const isNext = i === nextIndex;
          return (
            <li key={s.key} className={`flex gap-4 ${s.state === 'done' ? 'opacity-60' : ''}`}>
              <StepMark state={s.state} index={i + 1} highlighted={isNext} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <h3 className={`font-medium ${s.state === 'done' ? 'text-cream-dim line-through decoration-ink-600' : 'text-cream'}`}>
                    {t(`firstSteps.${s.key}.title`)}
                  </h3>
                  {s.state === 'review' && <span className="text-xs text-cream-dim">{t('firstSteps.inReview')}</span>}
                  {s.state === 'attention' && <span className="text-xs text-red-600 dark:text-red-400">{t('firstSteps.needsAttention')}</span>}
                </div>
                {s.state !== 'done' && (
                  <>
                    <p className="text-cream-dim text-sm mt-1 leading-relaxed max-w-2xl">{t(`firstSteps.${s.key}.body`)}</p>
                    {s.note && <p className="text-gold/90 text-sm mt-1">{s.note}</p>}
                    {s.target && s.state !== 'review' && (
                      <button
                        type="button"
                        onClick={() => go(s.target!)}
                        className={`mt-2 text-sm inline-flex items-center gap-1.5 ${isNext ? 'btn-gold' : 'text-gold hover:underline'}`}
                      >
                        {t('firstSteps.go')} <ArrowRight size={14} aria-hidden="true" />
                      </button>
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <button type="button" onClick={() => go('howto')} className="mt-5 text-sm text-cream-dim hover:text-gold inline-flex items-center gap-1.5">
        {t('firstSteps.guide')} <ArrowRight size={14} aria-hidden="true" />
      </button>
    </section>
  );
}

function StepMark({ state, index, highlighted }: { state: State; index: number; highlighted: boolean }) {
  const base = 'shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold';
  if (state === 'done') {
    return <span className={`${base} bg-emerald-600/15 text-emerald-600 dark:text-emerald-400`}><Check size={14} aria-hidden="true" /></span>;
  }
  if (state === 'review') {
    return <span className={`${base} border border-ink-600 text-cream-dim`}><Clock size={13} aria-hidden="true" /></span>;
  }
  if (state === 'attention') {
    return <span className={`${base} bg-red-600/10 text-red-600 dark:text-red-400`}><AlertCircle size={14} aria-hidden="true" /></span>;
  }
  return (
    <span className={`${base} border ${highlighted ? 'border-gold text-gold' : 'border-ink-600 text-cream-dim'}`} aria-hidden="true">
      {index}
    </span>
  );
}
