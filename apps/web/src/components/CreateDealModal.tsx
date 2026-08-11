import { useState } from 'react';
import { api, COUNTRIES, INCOTERMS } from '../api';
import type { Currency, Contact, Incoterm, SettlementMethod } from '../api';
import { useTranslation } from 'react-i18next';
import { Modal } from './Modal';
import { Checkbox } from './Checkbox';
import { Spinner } from './Loading';
import { Sparkles, ChevronDown, X, CheckCircle2 } from 'lucide-react';

const TIMELOCK_OPTIONS = [
  { labelKey: 'deals.days14', secs: 14 * 86400 },
  { labelKey: 'deals.days30', secs: 30 * 86400 },
  { labelKey: 'deals.days60', secs: 60 * 86400 },
  { labelKey: 'deals.days90', secs: 90 * 86400 },
];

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
export function CreateDealModal({ sellers, buyerEmail, onClose, onCreated, onInviteSeller }: {
  sellers: Contact[];
  buyerEmail?: string;
  onClose: () => void;
  onCreated: (dealId: string) => void;
  onInviteSeller: () => Promise<string | null>; // returns new seller's userId, or null if cancelled
}) {
  const { t, i18n } = useTranslation();

  const [form, setForm] = useState({
    sellerId: '',
    assetDescription: '',
    totalAmount: '100.00',
    fundingCurrency: 'EURC' as Currency,
    payoutCurrency: 'USDC' as Currency,
    fundingMethod: 'CRYPTO' as SettlementMethod,
    payoutMethod: 'CRYPTO' as SettlementMethod,
    timelockWindowSecs: TIMELOCK_OPTIONS[2].secs,
    productType: 'AGRI',
    destinationPort: '',
    lcMode: false,
    buyerCountry: '',
    governingLawCountry: '',
    incoterm: '' as Incoterm | '',
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customMilestones, setCustomMilestones] = useState(false);
  const [milestones, setMilestones] = useState<MilestoneRow[]>([{ title: '', pct: 100 }]);

  const [showAi, setShowAi] = useState(false);
  const [aiDescription, setAiDescription] = useState('');
  const [aiBusy, setAiBusy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const selectedSeller = sellers.find((c) => c.userId === form.sellerId);
  const sellerCountry = selectedSeller?.country;
  const countryLabel = (code?: string) => COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code;
  const effectiveGoverningLaw = form.governingLawCountry || sellerCountry || '';

  const pctSum = milestones.reduce((s, m) => s + (Number(m.pct) || 0), 0);
  const pctOk = pctSum === 100;
  const milestonesNamed = milestones.every((m) => m.title.trim().length > 0);
  const milestonesValid = !customMilestones || (pctOk && milestonesNamed);

  const setMilestone = (i: number, patch: Partial<MilestoneRow>) =>
    setMilestones((ms) => ms.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const addMilestone = () => setMilestones((ms) => [...ms, { title: '', pct: 0 }]);
  const removeMilestone = (i: number) =>
    setMilestones((ms) => (ms.length > 1 ? ms.filter((_, j) => j !== i) : ms));

  const ready = !!form.sellerId && !!form.buyerCountry && !!form.totalAmount && milestonesValid && !busy;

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
        setAdvancedOpen(true);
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

  const invite = async () => {
    const newSellerId = await onInviteSeller();
    if (newSellerId) setForm((f) => ({ ...f, sellerId: newSellerId }));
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
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} maxWidth="max-w-2xl">
      <h3 className="text-xl pr-6">{t('deals.createTitle')}</h3>
      {buyerEmail && <p className="text-cream-dim text-sm">{t('deals.youAreBuyer')} · {buyerEmail}</p>}
      <div className="hr-gold !mx-0 !my-1" />

      <div className="max-h-[65vh] overflow-y-auto pr-1 -mr-1 space-y-4">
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
          <Field label={t('deals.seller')}>
            <div className="flex gap-2">
              <select className="field flex-1" value={form.sellerId}
                onChange={(e) => setForm({ ...form, sellerId: e.target.value })}>
                <option value="">{t('deals.selectSeller')}</option>
                {sellers.map((c) => (
                  <option key={c.id} value={c.userId}>
                    {c.name}{c.ratingCount > 0 ? ` — ★${(c.ratingSum / c.ratingCount).toFixed(1)} (${c.ratingCount})` : ''}
                  </option>
                ))}
              </select>
              <button type="button" onClick={invite}
                className="text-gold hover:text-gold-soft text-sm whitespace-nowrap px-2">{t('deals.newSeller')}</button>
            </div>
          </Field>
          <Field label={t('deals.asset')}>
            <input className="field" value={form.assetDescription} placeholder={t('deals.assetPlaceholder')}
              onChange={(e) => setForm({ ...form, assetDescription: e.target.value })} />
          </Field>
          <Field label={t('deals.amount')}>
            <input className="field" value={form.totalAmount} onChange={(e) => setForm({ ...form, totalAmount: e.target.value })} />
          </Field>
          <Field label={t('deals.productType')}>
            <select className="field" value={form.productType} onChange={(e) => setForm({ ...form, productType: e.target.value })}>
              {['AGRI', 'METALS', 'MACHINERY', 'TEXTILE', 'CHEMICALS', 'ENERGY', 'OTHER'].map((p) => (
                <option key={p} value={p}>{t(`deals.product.${p}`)}</option>
              ))}
            </select>
          </Field>
          <Field label={t('deals.funding')}>
            <select className="field" value={form.fundingCurrency} onChange={(e) => setForm({ ...form, fundingCurrency: e.target.value as Currency })}>
              <option>EURC</option><option>USDC</option>
            </select>
          </Field>
          <Field label={t('deals.payout')}>
            <select className="field" value={form.payoutCurrency} onChange={(e) => setForm({ ...form, payoutCurrency: e.target.value as Currency })}>
              <option>USDC</option><option>EURC</option>
            </select>
          </Field>
          <Field label={t('deals.buyerCountry')}>
            <select className="field" value={form.buyerCountry}
              onChange={(e) => setForm({ ...form, buyerCountry: e.target.value })}>
              <option value="">{t('deals.selectCountry')}</option>
              {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{i18n.language === 'fr' ? c.fr : c.en}</option>)}
            </select>
          </Field>
        </div>

        <button type="button" onClick={() => setAdvancedOpen((o) => !o)}
          className="w-full flex items-center justify-between px-4 py-2.5 rounded-xl border border-ink-600 text-sm text-cream-dim hover:text-cream hover:bg-ink-700/30 transition-colors">
          {t('deals.advancedDetails')}
          <ChevronDown size={16} className={`transition-transform ${advancedOpen ? 'rotate-180' : ''}`} />
        </button>

        {advancedOpen && (
          <div className="space-y-4 border border-ink-600 rounded-xl p-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('deals.destinationPort')}>
                <input className="field uppercase" value={form.destinationPort} placeholder="SNDKR"
                  maxLength={5}
                  onChange={(e) => setForm({ ...form, destinationPort: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })} />
              </Field>
              <Field label={t('deals.refundWindow')}>
                <select className="field" value={form.timelockWindowSecs}
                  onChange={(e) => setForm({ ...form, timelockWindowSecs: Number(e.target.value) })}>
                  {TIMELOCK_OPTIONS.map((o) => <option key={o.secs} value={o.secs}>{t(o.labelKey)}</option>)}
                </select>
              </Field>
              <Field label={t('deals.fundingMethod')}>
                <select className="field" value={form.fundingMethod}
                  onChange={(e) => setForm({ ...form, fundingMethod: e.target.value as SettlementMethod })}>
                  <option value="CRYPTO">{t('deals.methodCrypto')}</option>
                  <option value="FIAT">{t('deals.methodFiat')}</option>
                </select>
              </Field>
              <Field label={t('deals.payoutMethod')}>
                <select className="field" value={form.payoutMethod}
                  onChange={(e) => setForm({ ...form, payoutMethod: e.target.value as SettlementMethod })}>
                  <option value="CRYPTO">{t('deals.methodCrypto')}</option>
                  <option value="FIAT">{t('deals.methodFiat')}</option>
                </select>
              </Field>
              <Field label={t('deals.sellerCountry')}>
                <input className="field" readOnly disabled
                  value={sellerCountry ? countryLabel(sellerCountry) : t('deals.selectSellerFirst')} />
              </Field>
              <Field label={t('deals.governingLaw')}>
                <select className="field" value={form.governingLawCountry}
                  onChange={(e) => setForm({ ...form, governingLawCountry: e.target.value })}>
                  <option value="">
                    {sellerCountry ? t('deals.governingLawDefault', { country: countryLabel(sellerCountry) }) : t('deals.governingLawNoDefault')}
                  </option>
                  {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{i18n.language === 'fr' ? c.fr : c.en}</option>)}
                </select>
              </Field>
              <Field label={t('deals.incoterm')}>
                <select className="field" value={form.incoterm}
                  onChange={(e) => setForm({ ...form, incoterm: e.target.value as Incoterm | '' })}>
                  <option value="">{t('deals.incotermNone')}</option>
                  {INCOTERMS.map((i) => <option key={i} value={i}>{i} — {t(`deals.incotermLabel.${i}`)}</option>)}
                </select>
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
                  {milestones.map((m, i) => (
                    <div key={i} className="flex gap-3 items-center">
                      <span className="text-cream-dim text-xs w-6">{i + 1}</span>
                      <input className="field flex-1" placeholder={t('deals.milestonePlaceholder')}
                        value={m.title} onChange={(e) => setMilestone(i, { title: e.target.value })} />
                      <input type="number" min={0} max={100} className="field w-24" placeholder="%"
                        value={m.pct} onChange={(e) => setMilestone(i, { pct: Number(e.target.value) })} />
                      <button onClick={() => removeMilestone(i)} disabled={milestones.length <= 1}
                        className="icon-btn hover:!text-red-400 disabled:opacity-30" aria-label={t('common.remove')}><X size={14} /></button>
                    </div>
                  ))}
                  <button onClick={addMilestone} type="button" className="text-gold hover:text-gold-soft text-sm">{t('deals.addMilestone')}</button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}

      <div className="flex items-center justify-between pt-3 border-t border-ink-600">
        <button onClick={onClose} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={create} disabled={!ready} className="btn-gold inline-flex items-center gap-2">
          {busy && <Spinner size={14} />}{busy ? t('deals.creating') : t('deals.createAndSend')}
        </button>
      </div>
    </Modal>
  );
}
