import { useTranslation } from 'react-i18next';
import { ArrowRight } from 'lucide-react';
import { PageHeader } from './components/PageHeader';

/**
 * How the platform works, for someone about to make their first trade.
 *
 * ## The words live in the locale files, not here
 *
 * Every sentence is under `howto` in `locales/en.json`, read back with
 * `returnObjects`. That keeps this component about layout and keeps the copy
 * in the one place a translator works -- the app falls back to English for a
 * language that has no `howto` yet, so French, Russian and Ukrainian users get
 * the English text today and their own the moment it is added, with no change
 * here.
 *
 * ## What it describes is the product as it runs
 *
 * The journey below is the Deals flow -- New deal, Submit to seller, Accept
 * deal, fund, Claim delivered, release -- because that is where trades
 * happen. The SecureX screen is described as what it says it is: a
 * demonstration that plays all three seats in one tab. The money model is the
 * one both escrows now enforce: the buyer funds the price plus a 10% guaranty
 * fund, and the fee and the deal's costs come out of the fund, never the
 * price. If that changes, this copy is wrong until it is changed too.
 */

type Screen = 'deals' | 'verification' | 'security' | 'vault' | 'securex';

interface Step { title: string; body: string }
interface Section { id: string; eyebrow: string; title: string; steps: Step[] }
interface Fee { label: string; value: string; note: string }
interface Help { q: string; a: string }

/**
 * Which screen a step points at, keyed by section and step position. Screen
 * names are routing, not copy, so they stay in code rather than in the
 * translation files where a translator could break a link by translating it.
 */
const STEP_LINKS: Record<string, Record<number, Screen>> = {
  // Step 0 is registering, which anyone reading this has already done.
  setup: { 1: 'verification', 2: 'security', 3: 'vault' },
  session: { 0: 'vault' },
  agree: { 0: 'deals' },
};

export default function HowTo({ go, reachable }: {
  /** Opens a screen of the app. */
  go: (screen: Screen) => void;
  /**
   * The screens this user can actually open. An operator has no Key vault and
   * no Verification, and a link that changes nothing reads as a broken app.
   */
  reachable: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const glance = t('howto.glance', { returnObjects: true }) as Step[];
  const sections = t('howto.sections', { returnObjects: true }) as Section[];
  const fees = t('howto.fees', { returnObjects: true }) as Fee[];
  const privacy = t('howto.privacy', { returnObjects: true }) as string[];
  const help = t('howto.help', { returnObjects: true }) as Help[];

  const linkLabel: Record<Screen, string> = {
    deals: t('nav.deals'), verification: t('nav.verification'), security: t('nav.security'),
    vault: t('nav.vault'), securex: t('nav.securex'),
  };

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title={t('howto.title')} subtitle={t('howto.subtitle')} />

      <section aria-labelledby="howto-glance">
        <h2 id="howto-glance" className="label mb-3">{t('howto.glanceLabel')}</h2>
        <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {glance.map((g, i) => (
            <li key={g.title} className="panel p-5">
              <span className="font-serif text-3xl text-gold leading-none">{i + 1}</span>
              <h3 className="text-cream font-semibold mt-3">{g.title}</h3>
              <p className="text-cream-dim text-sm mt-1 leading-relaxed">{g.body}</p>
            </li>
          ))}
        </ol>
      </section>

      {sections.map((s) => (
        <section key={s.id} className="panel p-6" aria-labelledby={`howto-${s.id}`}>
          <p className="label text-gold">{s.eyebrow}</p>
          <h2 id={`howto-${s.id}`} className="font-serif text-2xl text-cream mt-1">{s.title}</h2>
          <ol className="mt-5 space-y-5">
            {s.steps.map((step, i) => {
              const target = STEP_LINKS[s.id]?.[i];
              return (
                <li key={step.title} className="flex gap-4">
                  <span
                    aria-hidden="true"
                    className="shrink-0 w-7 h-7 rounded-full border border-gold/40 text-gold text-xs font-semibold flex items-center justify-center"
                  >
                    {i + 1}
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-cream font-semibold">{step.title}</h3>
                    <p className="text-cream-dim text-sm mt-1 leading-relaxed max-w-2xl">{step.body}</p>
                    {target && reachable.has(target) && (
                      <button
                        type="button"
                        onClick={() => go(target)}
                        className="mt-2 inline-flex items-center gap-1.5 text-gold text-sm hover:underline"
                      >
                        {linkLabel[target]} <ArrowRight size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ))}

      <section className="panel p-6" aria-labelledby="howto-fees">
        <h2 id="howto-fees" className="font-serif text-2xl text-cream">{t('howto.feesTitle')}</h2>
        <dl className="mt-4 divide-y divide-ink-600">
          {fees.map((f) => (
            <div key={f.label} className="py-3 flex items-baseline justify-between gap-6">
              <div className="min-w-0">
                <dt className="text-cream text-sm">{f.label}</dt>
                {f.note && <p className="text-cream-dim text-xs mt-0.5">{f.note}</p>}
              </div>
              <dd className="font-serif text-2xl text-gold shrink-0">{f.value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-cream-dim text-sm mt-3">{t('howto.feesNote')}</p>
      </section>

      <section className="panel p-6" aria-labelledby="howto-privacy">
        <h2 id="howto-privacy" className="font-serif text-2xl text-cream">{t('howto.privacyTitle')}</h2>
        <ul className="mt-4 space-y-2 list-disc pl-5 marker:text-gold/60">
          {privacy.map((p) => (
            <li key={p} className="text-cream-dim text-sm leading-relaxed">{p}</li>
          ))}
        </ul>
      </section>

      {reachable.has('securex') && (
        <section className="panel p-6" aria-labelledby="howto-demo">
          <h2 id="howto-demo" className="font-serif text-2xl text-cream">{t('howto.demoTitle')}</h2>
          <p className="text-cream-dim text-sm mt-2 leading-relaxed max-w-2xl">{t('howto.demoBody')}</p>
          <button type="button" onClick={() => go('securex')} className="btn mt-4 inline-flex items-center gap-2">
            {linkLabel.securex} <ArrowRight size={14} aria-hidden="true" />
          </button>
        </section>
      )}

      <section className="panel p-6" aria-labelledby="howto-help">
        <h2 id="howto-help" className="font-serif text-2xl text-cream">{t('howto.helpTitle')}</h2>
        <dl className="mt-4 space-y-4">
          {help.map((h) => (
            <div key={h.q}>
              <dt className="text-cream text-sm font-semibold">{h.q}</dt>
              <dd className="text-cream-dim text-sm mt-1 leading-relaxed">{h.a}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
