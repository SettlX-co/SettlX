import { useState } from 'react';
import { api, COUNTRIES, INCOTERMS } from '../api';
import type { Currency, Contact, Incoterm, SettlementMethod } from '../api';
import { useTranslation } from 'react-i18next';
import { Modal } from './Modal';
import { Checkbox } from './Checkbox';
import { SellerPicker } from './SellerPicker';
import { SelectModal } from './SelectModal';
import { Spinner } from './Loading';
import { StepperProgress } from './Stepper';
import { Sparkles, X, CheckCircle2 } from 'lucide-react';

const TIMELOCK_OPTIONS = [
  { labelKey: 'deals.days14', secs: 14 * 86400 },
  { labelKey: 'deals.days30', secs: 30 * 86400 },
  { labelKey: 'deals.days60', secs: 60 * 86400 },
  { labelKey: 'deals.days90', secs: 90 * 86400 },
  { labelKey: 'deals.days120', secs: 120 * 86400 },
  { labelKey: 'deals.days180', secs: 180 * 86400 },
];

const PRODUCT_TYPES = ['AGRI', 'METALS', 'MACHINERY', 'TEXTILE', 'CHEMICALS', 'ENERGY', 'OTHER'];

type MilestoneRow = { title: string; pct: number };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label block mb-1.5">{label}</span>
      {children}
    </label>
  );
}

/**
 * Quick deal creation: seller + amount + description is enough to submit —
 * everything else (Incoterm, governing law, LC, multi-milestone split) is an
 * optional "advanced" fold, closed by default. The backend only allows
 * editing milestones/terms while the deal is still DRAFT (locked at submit),
 * so unlike documents there's no "add it later" path for those — a single
 * 100% milestone is created automatically when the advanced split isn't used.
 */
type DealForm = {
  sellerId: string;
  assetDescription: string;
  totalAmount: string;
  fundingCurrency: Currency;
  payoutCurrency: Currency;
  fundingMethod: SettlementMethod;
  payoutMethod: SettlementMethod;
  timelockWindowSecs: number;
  productType: string;
  destinationPort: string;
  lcMode: boolean;
  buyerCountry: string;
  governingLawCountry: string;
  incoterm: Incoterm | '';
  hsCode: string;
  originCountry: string;
  destinationCountry: string;
};

export function CreateDealModal({ sellers, buyerEmail, initial, onClose, onCreated, onInviteSeller, onVerify }: {
  sellers: Contact[];
  buyerEmail?: string;
  // Pre-fills the form — used by "Duplicate this deal" on DealDetail. Only
  // the amount is deliberately left for the user to re-type, everything else
  // (seller, terms) carries over as-is.
  initial?: Partial<DealForm>;
  onClose: () => void;
  onCreated: (dealId: string) => void;
  // returns new seller's userId, or null if cancelled — the current category
  // is passed through so an invited seller is tagged with it right away.
  onInviteSeller: (productTypes?: string[]) => Promise<string | null>;
  /**
   * Take the user to identity verification.
   *
   * Deals already checks KYC before opening this modal -- but that check
   * treats a FAILED lookup as "not blocked", so a network blip means the
   * form opens, gets filled in, and is refused by the server at the end.
   * Without this the user is left holding a completed form and a sentence
   * telling them what is wrong but not where to go.
   */
  onVerify?: () => void;
}) {
  const { t, i18n } = useTranslation();

  const [form, setForm] = useState<DealForm>(() => ({
    sellerId: '',
    assetDescription: '',
    totalAmount: '100.00',
    fundingCurrency: 'EURC',
    payoutCurrency: 'USDC',
    fundingMethod: 'CRYPTO',
    payoutMethod: 'CRYPTO',
    timelockWindowSecs: TIMELOCK_OPTIONS[2].secs,
    productType: 'AGRI',
    destinationPort: '',
    lcMode: false,
    buyerCountry: '',
    governingLawCountry: '',
    incoterm: '',
    hsCode: '',
    originCountry: '',
    destinationCountry: '',
    ...initial,
  }));
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [customMilestones, setCustomMilestones] = useState(false);
  const [milestones, setMilestones] = useState<MilestoneRow[]>([{ title: '', pct: 100 }]);

  const [showAi, setShowAi] = useState(false);
  const [aiDescription, setAiDescription] = useState('');
  const [aiBusy, setAiBusy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // Kept beside the message: the same 403 text is not worth branching on, and
  // matching on prose would break the moment it is translated.
  const [errCode, setErrCode] = useState<string | null>(null);

  // A seller with no categories set is "unspecified" — still shown for every
  // category, rather than hidden until someone gets around to tagging them.
  const sellersForCategory = sellers.filter((s) => s.productTypes.length === 0 || s.productTypes.includes(form.productType));
  const selectedSeller = sellers.find((c) => c.userId === form.sellerId);
  const sellerCountry = selectedSeller?.country;
  // Always a string. Returning `string | undefined` forced every call site to
  // append its own `?? code` fallback, and the one place that forgot broke the
  // production build — TypeScript cannot narrow `code` through the call, so a
  // guarded caller still sees `undefined`.
  const countryLabel = (code?: string): string =>
    COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code ?? '';
  const effectiveGoverningLaw = form.governingLawCountry || sellerCountry || '';

  const countryOptions = COUNTRIES.map((c) => ({ value: c.code, label: i18n.language === 'fr' ? c.fr : c.en }));
  const governingLawOptions = [
    { value: '', label: sellerCountry ? t('deals.governingLawDefault', { country: countryLabel(sellerCountry) }) : t('deals.governingLawNoDefault') },
    ...countryOptions,
  ];
  const productTypeOptions = PRODUCT_TYPES.map((p) => ({ value: p, label: t(`deals.product.${p}`) }));
  const CURRENCY_OPTIONS = [{ value: 'EURC', label: 'EURC' }, { value: 'USDC', label: 'USDC' }];
  const SETTLEMENT_METHOD_OPTIONS = [
    { value: 'CRYPTO', label: t('deals.methodCrypto') },
    { value: 'FIAT', label: t('deals.methodFiat') },
  ];
  const incotermOptions = [
    { value: '', label: t('deals.incotermNone') },
    ...INCOTERMS.map((i) => ({ value: i, label: `${i} — ${t(`deals.incotermLabel.${i}`)}` })),
  ];

  const pctSum = milestones.reduce((s, m) => s + (Number(m.pct) || 0), 0);
  const pctOk = pctSum === 100;
  // Summing to 100 doesn't rule out {-50, 150} — each share needs its own
  // bound, mirroring the server-side check in replaceMilestones().
  const pctSharesOk = milestones.every((m) => m.pct > 0 && m.pct <= 100);
  const milestonesNamed = milestones.every((m) => m.title.trim().length > 0);
  const milestonesValid = !customMilestones || (pctOk && pctSharesOk && milestonesNamed);

  const setMilestone = (i: number, patch: Partial<MilestoneRow>) =>
    setMilestones((ms) => ms.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const addMilestone = () => setMilestones((ms) => [...ms, { title: '', pct: 0 }]);
  const removeMilestone = (i: number) =>
    setMilestones((ms) => (ms.length > 1 ? ms.filter((_, j) => j !== i) : ms));

  // Mirrors the server's totalAmount pattern (digits, optional 2-decimal
  // fraction) plus a > 0 check — a mistyped or negative amount should fail
  // right here with a plain "check the amount" hint, not a raw HTTP 400.
  const amountValid = /^\d+(\.\d{1,2})?$/.test(form.totalAmount.trim()) && Number(form.totalAmount) > 0;
  // The goods and where they travel: anti-money-laundering rules require them
  // of every deal, and the server refuses a deal without them.
  const hsValid = /^[0-9]{6}([0-9]{2}){0,2}$/.test(form.hsCode);
  const step1Valid = !!form.sellerId && !!form.buyerCountry && amountValid
    && hsValid && !!form.originCountry && !!form.destinationCountry;
  const stepValid = { 1: step1Valid, 2: milestonesValid, 3: true } as const;
  const stepTitleKey = { 1: 'deals.step1Title', 2: 'deals.step2Title', 3: 'deals.step3Title' } as const;
  const stepHintKey = { 1: 'deals.step1Hint', 2: 'deals.step2Hint', 3: 'deals.step3Hint' } as const;
  const ready = step1Valid && amountValid && milestonesValid && !busy;

  const runAutofill = async () => {
    if (!aiDescription.trim()) return;
    setErr(''); setAiBusy(true);
    try {
      const fields = await api.assistantAutofill(aiDescription.trim());
      setForm((f) => ({
        ...f,
        assetDescription: fields.assetDescription || f.assetDescription,
        totalAmount: fields.totalAmount || f.totalAmount,
        fundingCurrency: fields.fundingCurrency || f.fundingCurrency,
        payoutCurrency: fields.payoutCurrency || f.payoutCurrency,
        fundingMethod: fields.fundingMethod || f.fundingMethod,
        payoutMethod: fields.payoutMethod || f.payoutMethod,
        timelockWindowSecs: fields.timelockWindowSecs || f.timelockWindowSecs,
        productType: fields.productType || f.productType,
        destinationPort: fields.destinationPort || f.destinationPort,
        lcMode: fields.lcMode,
        buyerCountry: fields.buyerCountry || f.buyerCountry,
        governingLawCountry: fields.governingLawCountry || f.governingLawCountry,
        incoterm: (fields.incoterm as Incoterm | '') || f.incoterm,
      }));
      if (fields.milestones?.length) {
        setCustomMilestones(true);
        setMilestones(fields.milestones.map((m) => ({ title: m.title, pct: m.pct })));
      }
      setShowAi(false);
      setAiDescription('');
    } catch (e: any) {
      setErr(e.message || t('assistant.error'));
    } finally {
      setAiBusy(false);
    }
  };

  const create = async () => {
    setErr(''); setBusy(true);
    try {
      const deal = await api.createDeal({
        sellerId: form.sellerId,
        assetDescription: form.assetDescription || undefined,
        totalAmount: form.totalAmount,
        fundingCurrency: form.fundingCurrency,
        payoutCurrency: form.payoutCurrency,
        fundingMethod: form.fundingMethod,
        payoutMethod: form.payoutMethod,
        productType: form.productType || undefined,
        destinationPort: form.destinationPort.length === 5 ? form.destinationPort : undefined,
        lcMode: form.lcMode,
        buyerCountry: form.buyerCountry,
        governingLawCountry: form.governingLawCountry || undefined,
        incoterm: form.incoterm || undefined,
        hsCode: form.hsCode, originCountry: form.originCountry, destinationCountry: form.destinationCountry,
      });
      await api.setTerms(deal.id, { timelockWindowSecs: form.timelockWindowSecs });
      const finalMilestones = customMilestones
        ? milestones.map((m, i) => ({ seq: i + 1, title: m.title.trim(), pct: Math.round(m.pct) }))
        : [{ seq: 1, title: t('deals.defaultMilestoneTitle'), pct: 100 }];
      await api.setMilestones(deal.id, finalMilestones);
      // Auto-submit — the quick path goes straight to the seller instead of
      // sitting as a DRAFT the buyer has to remember to send.
      await api.submitDeal(deal.id);
      onCreated(deal.id);
    } catch (e: any) {
      setErr(e.message);
      setErrCode(e?.body?.code ?? null);
    } finally {
      setBusy(false);
    }
  };

  const fundingMethodLabel = SETTLEMENT_METHOD_OPTIONS.find((o) => o.value === form.fundingMethod)?.label ?? form.fundingMethod;
  const payoutMethodLabel = SETTLEMENT_METHOD_OPTIONS.find((o) => o.value === form.payoutMethod)?.label ?? form.payoutMethod;
  const refundWindowLabel = TIMELOCK_OPTIONS.find((o) => o.secs === form.timelockWindowSecs);
  const incotermLabel = form.incoterm ? incotermOptions.find((o) => o.value === form.incoterm)?.label : t('deals.incotermNone');

  return (
    <Modal onClose={onClose} maxWidth="max-w-2xl">
      <h3 className="text-xl pr-6">{t('deals.createTitle')}</h3>
      {buyerEmail && <p className="text-cream-dim text-sm">{t('deals.youAreBuyer')} · {buyerEmail}</p>}
      <div className="hr-gold !mx-0 !my-1" />

      <StepperProgress label={t('deals.stepOf', { n: step, total: 3 })} step={step} total={3} />

      <div className="max-h-[55vh] overflow-y-auto pr-1 -mr-1 space-y-4">
        <div>
          <h4 className="text-lg font-semibold text-cream">{t(stepTitleKey[step])}</h4>
          <p className="text-cream-dim text-sm mt-1">{t(stepHintKey[step])}</p>
        </div>

        {step === 1 && (
          <>
            <div className="flex justify-end">
              <button type="button" onClick={() => setShowAi((s) => !s)}
                className="btn text-sm inline-flex items-center gap-1.5">
                <Sparkles size={14} className="text-gold" />{t('assistant.autofillButton')}
              </button>
            </div>
            {showAi && (
              <div className="panel-flat p-4 space-y-2">
                <textarea className="field w-full min-h-20" placeholder={t('assistant.autofillPlaceholder')}
                  value={aiDescription} onChange={(e) => setAiDescription(e.target.value)} disabled={aiBusy} />
                <div className="flex items-center justify-between">
                  <span className="text-cream-dim/60 text-xs">{t('assistant.autofillHint')}</span>
                  <button type="button" onClick={runAutofill} disabled={aiBusy || !aiDescription.trim()}
                    className="btn-gold text-sm inline-flex items-center gap-1.5">
                    {aiBusy && <Spinner size={13} />}{t('assistant.autofillSubmit')}
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('deals.productType')}>
                <SelectModal value={form.productType} options={productTypeOptions} placeholder={t('deals.productType')}
                  title={t('deals.productType')}
                  onChange={(productType) => setForm((f) => ({
                    ...f,
                    productType,
                    // The seller picked for the old category may not trade in
                    // the new one — dropping the selection forces a deliberate
                    // re-pick instead of silently keeping a mismatched seller.
                    sellerId: selectedSeller && (selectedSeller.productTypes.length === 0 || selectedSeller.productTypes.includes(productType))
                      ? f.sellerId : '',
                  }))} />
              </Field>
              <Field label={t('deals.seller')}>
                <SellerPicker sellers={sellersForCategory} value={form.sellerId}
                  category={form.productType} categoryLabel={t(`deals.product.${form.productType}`)}
                  onChange={(sellerId) => setForm({ ...form, sellerId })}
                  onInvite={() => onInviteSeller([form.productType])} />
              </Field>
              <Field label={t('deals.asset')}>
                <input className="field" value={form.assetDescription} placeholder={t('deals.assetPlaceholder')}
                  onChange={(e) => setForm({ ...form, assetDescription: e.target.value })} />
              </Field>
              <Field label={t('deals.amount')}>
                <input className="field" value={form.totalAmount} onChange={(e) => setForm({ ...form, totalAmount: e.target.value })} />
                {form.totalAmount.trim().length > 0 && !amountValid && (
                  <p className="text-red-600 dark:text-red-400 text-xs mt-1">{t('deals.amountInvalid')}</p>
                )}
              </Field>
              <Field label={t('deals.funding')}>
                <SelectModal value={form.fundingCurrency} options={CURRENCY_OPTIONS} placeholder={t('deals.funding')}
                  title={t('deals.funding')} onChange={(v) => setForm({ ...form, fundingCurrency: v as Currency })} />
              </Field>
              <Field label={t('deals.payout')}>
                <SelectModal value={form.payoutCurrency} options={CURRENCY_OPTIONS} placeholder={t('deals.payout')}
                  title={t('deals.payout')} onChange={(v) => setForm({ ...form, payoutCurrency: v as Currency })} />
              </Field>
              <Field label={t('deals.buyerCountry')}>
                <SelectModal value={form.buyerCountry} options={countryOptions} placeholder={t('deals.selectCountry')}
                  title={t('deals.buyerCountry')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
                  onChange={(buyerCountry) => setForm({ ...form, buyerCountry })} />
              </Field>
              <Field label={t('deals.hsCode')}>
                <input className="field font-mono" value={form.hsCode} placeholder="080131" maxLength={10} inputMode="numeric"
                  onChange={(e) => setForm({ ...form, hsCode: e.target.value.replace(/[^0-9]/g, '') })} />
                {form.hsCode.length > 0 && !hsValid && (
                  <p className="text-red-600 dark:text-red-400 text-xs mt-1">{t('deals.hsCodeInvalid')}</p>
                )}
              </Field>
              <Field label={t('deals.originCountry')}>
                <SelectModal value={form.originCountry} options={countryOptions} placeholder={t('deals.selectCountry')}
                  title={t('deals.originCountry')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
                  onChange={(originCountry) => setForm({ ...form, originCountry })} />
              </Field>
              <Field label={t('deals.destinationCountry')}>
                <SelectModal value={form.destinationCountry} options={countryOptions} placeholder={t('deals.selectCountry')}
                  title={t('deals.destinationCountry')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
                  onChange={(destinationCountry) => setForm({ ...form, destinationCountry })} />
              </Field>
              <p className="sm:col-span-2 text-cream-dim/60 text-xs">{t('deals.complianceHint')}</p>
            </div>
          </>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('deals.destinationPort')}>
                <input className="field uppercase" value={form.destinationPort} placeholder="SNDKR"
                  maxLength={5}
                  onChange={(e) => setForm({ ...form, destinationPort: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })} />
              </Field>
              <Field label={t('deals.refundWindow')}>
                <SelectModal value={String(form.timelockWindowSecs)}
                  options={TIMELOCK_OPTIONS.map((o) => ({ value: String(o.secs), label: t(o.labelKey) }))}
                  placeholder={t('deals.refundWindow')} title={t('deals.refundWindow')}
                  onChange={(v) => setForm({ ...form, timelockWindowSecs: Number(v) })} />
              </Field>
              <Field label={t('deals.fundingMethod')}>
                <SelectModal value={form.fundingMethod} options={SETTLEMENT_METHOD_OPTIONS}
                  placeholder={t('deals.fundingMethod')} title={t('deals.fundingMethod')}
                  onChange={(v) => setForm({ ...form, fundingMethod: v as SettlementMethod })} />
              </Field>
              <Field label={t('deals.payoutMethod')}>
                <SelectModal value={form.payoutMethod} options={SETTLEMENT_METHOD_OPTIONS}
                  placeholder={t('deals.payoutMethod')} title={t('deals.payoutMethod')}
                  onChange={(v) => setForm({ ...form, payoutMethod: v as SettlementMethod })} />
              </Field>
              <Field label={t('deals.sellerCountry')}>
                <input className="field" readOnly disabled
                  value={sellerCountry ? countryLabel(sellerCountry) : t('deals.selectSellerFirst')} />
              </Field>
              <Field label={t('deals.governingLaw')}>
                <SelectModal value={form.governingLawCountry} options={governingLawOptions} placeholder={t('deals.selectCountry')}
                  title={t('deals.governingLaw')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
                  onChange={(governingLawCountry) => setForm({ ...form, governingLawCountry })} />
              </Field>
              <Field label={t('deals.incoterm')}>
                <SelectModal value={form.incoterm} options={incotermOptions} placeholder={t('deals.incotermNone')}
                  title={t('deals.incoterm')} onChange={(incoterm) => setForm({ ...form, incoterm: incoterm as Incoterm | '' })} />
              </Field>
            </div>
            {effectiveGoverningLaw && (
              <p className="text-cream-dim/70 text-xs">
                {t('deals.governingLawPreview', { country: countryLabel(effectiveGoverningLaw) })}
              </p>
            )}
            <Checkbox checked={form.lcMode} onChange={(v) => setForm({ ...form, lcMode: v })}
              label={t('deals.lcMode')} hint={t('deals.lcModeHint')} />

            <div className="pt-2 border-t border-ink-600/60">
              <Checkbox checked={customMilestones} onChange={setCustomMilestones}
                label={t('deals.splitMilestones')} hint={t('deals.splitMilestonesHint')} />
              {customMilestones && (
                <div className="mt-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="label">{t('deals.milestonesHeading')}</span>
                    <span className={`text-sm inline-flex items-center gap-1 ${pctOk ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>
                      {t('deals.total')}: {pctSum}% {pctOk ? <CheckCircle2 size={14} /> : t('deals.mustEqual100')}
                    </span>
                  </div>
                  {milestones.map((m, i) => {
                    const shareOk = m.pct > 0 && m.pct <= 100;
                    return (
                    <div key={i} className="flex gap-3 items-center">
                      <span className="text-cream-dim text-xs w-6">{i + 1}</span>
                      <input className="field flex-1" placeholder={t('deals.milestonePlaceholder')}
                        value={m.title} onChange={(e) => setMilestone(i, { title: e.target.value })} />
                      <input type="number" min={0} max={100} className={`field w-24 ${shareOk ? '' : '!border-red-500/60'}`} placeholder="%"
                        value={m.pct} onChange={(e) => setMilestone(i, { pct: Number(e.target.value) })} />
                      <button onClick={() => removeMilestone(i)} disabled={milestones.length <= 1}
                        className="icon-btn hover:!text-red-400 disabled:opacity-30" aria-label={t('common.remove')}><X size={14} /></button>
                    </div>
                    );
                  })}
                  <button onClick={addMilestone} type="button" className="text-gold hover:text-gold-soft text-sm">{t('deals.addMilestone')}</button>
                </div>
              )}
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5 panel-flat p-4">
              <ReviewRow label={t('deals.productType')} value={t(`deals.product.${form.productType}`)} />
              <ReviewRow label={t('deals.seller')} value={selectedSeller?.name ?? t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.asset')} value={form.assetDescription || t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.amount')} value={`${form.totalAmount} ${form.fundingCurrency}`} />
              <ReviewRow label={t('deals.funding')} value={form.fundingCurrency} />
              <ReviewRow label={t('deals.payout')} value={form.payoutCurrency} />
              <ReviewRow label={t('deals.buyerCountry')} value={form.buyerCountry ? (countryLabel(form.buyerCountry) ?? form.buyerCountry) : t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.destinationPort')} value={form.destinationPort || t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.hsCode')} value={form.hsCode} />
              <ReviewRow label={t('deals.originCountry')} value={countryLabel(form.originCountry) ?? form.originCountry} />
              <ReviewRow label={t('deals.destinationCountry')} value={countryLabel(form.destinationCountry) ?? form.destinationCountry} />
              <ReviewRow label={t('deals.refundWindow')} value={refundWindowLabel ? t(refundWindowLabel.labelKey) : t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.fundingMethod')} value={fundingMethodLabel} />
              <ReviewRow label={t('deals.payoutMethod')} value={payoutMethodLabel} />
              <ReviewRow label={t('deals.governingLaw')} value={effectiveGoverningLaw ? countryLabel(effectiveGoverningLaw) : t('deals.reviewNotSet')} />
              <ReviewRow label={t('deals.incoterm')} value={incotermLabel ?? t('deals.incotermNone')} />
              <ReviewRow label={t('deals.lcMode')} value={form.lcMode ? t('deals.reviewYes') : t('deals.reviewNo')} />
            </div>
            <div className="panel-flat p-4">
              <span className="label block mb-2">{t('deals.milestonesHeading')}</span>
              <ul className="text-sm text-cream space-y-1">
                {(customMilestones ? milestones : [{ title: t('deals.defaultMilestoneTitle'), pct: 100 }]).map((m, i) => (
                  <li key={i} className="flex justify-between">
                    <span className="text-cream-dim">{i + 1}. {m.title || t('deals.reviewNotSet')}</span>
                    <span>{m.pct}%</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>

      {err && (
        <div className="space-y-2">
          <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>
          {errCode === 'KYC_REQUIRED' && onVerify && (
            <button className="btn text-sm" onClick={() => { onClose(); onVerify(); }}>
              {t('deals.goVerify')}
            </button>
          )}
        </div>
      )}

      <div className="flex items-center justify-between pt-3 border-t border-ink-600">
        {step > 1 ? (
          <button onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)} className="text-cream-dim hover:text-cream text-sm px-2">
            {t('common.back')}
          </button>
        ) : (
          <button onClick={onClose} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        )}
        {step < 3 ? (
          <button onClick={() => setStep((s) => (s + 1) as 1 | 2 | 3)} disabled={!stepValid[step]} className="btn-gold">
            {t('common.continue')}
          </button>
        ) : (
          <button onClick={create} disabled={!ready} className="btn-gold inline-flex items-center gap-2">
            {busy && <Spinner size={14} />}{busy ? t('deals.creating') : t('deals.createAndSend')}
          </button>
        )}
      </div>
    </Modal>
  );
}

function ReviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <span className="block text-[11px] uppercase tracking-wide text-cream-dim/70">{label}</span>
      <span className="block text-sm text-cream truncate">{value}</span>
    </div>
  );
}
