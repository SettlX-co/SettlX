import { useEffect, useState } from 'react';
import { api, COUNTRIES, INCOTERMS } from './api';
import type { Deal, Currency, Contact, Incoterm } from './api';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { StatusPill, dealStateTone } from './components/StatusPill';
import { dealProgressRatio } from './components/DealTimeline';
import { CheckCircle2, X, Search, Inbox } from 'lucide-react';
import { TableSkeleton } from './components/Loading';

const TIMELOCK_OPTIONS = [
  { labelKey: 'deals.days14', secs: 14 * 86400 },
  { labelKey: 'deals.days30', secs: 30 * 86400 },
  { labelKey: 'deals.days60', secs: 60 * 86400 },
  { labelKey: 'deals.days90', secs: 90 * 86400 },
];

const DEAL_STATES = [
  'DRAFT', 'PROPOSED', 'ACCEPTED', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'DISPUTED', 'REFUNDED', 'RELEASED',
];
const PAGE_SIZE = 20;

type MilestoneRow = { title: string; pct: number };
type DocRow = { filename: string; sha256: string };

export function Deals({ onOpen }: { onOpen: (id: string) => void }) {
  const { session } = useSession();
  const { t, i18n } = useTranslation();
  const isBuyer = session?.role === 'CUSTOMER' && session?.party === 'BUYER';

  const [deals, setDeals] = useState<Deal[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [q, setQ] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [listLoading, setListLoading] = useState(true);

  const [form, setForm] = useState({
    sellerId: '',
    assetDescription: '',
    totalAmount: '100.00',
    fundingCurrency: 'EURC' as Currency,
    payoutCurrency: 'USDC' as Currency,
    timelockWindowSecs: TIMELOCK_OPTIONS[2].secs, // 60 days default
    productType: 'AGRI',
    destinationPort: '',
    lcMode: false,
    buyerCountry: '',
    governingLawCountry: '', // '' = follow the seller's country (default rule)
    incoterm: '' as Incoterm | '',
  });
  const [milestones, setMilestones] = useState<MilestoneRow[]>([
    { title: 'Shipment dispatched', pct: 50 },
    { title: 'Goods received', pct: 50 },
  ]);
  const [docs, setDocs] = useState<DocRow[]>([]);

  // --- invite a new seller ---
  const [showInvite, setShowInvite] = useState(false);
  const [inviteForm, setInviteForm] = useState({ name: '', email: '' });
  const [inviteLink, setInviteLink] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteErr, setInviteErr] = useState('');

  const load = () =>
    api.listDeals({ q: q || undefined, state: stateFilter || undefined, offset, limit: PAGE_SIZE })
      .then((r) => { setDeals(r.items); setTotal(r.total); })
      .catch((e) => setErr(e.message))
      .finally(() => setListLoading(false));
  const loadContacts = () => api.contacts().then(setContacts).catch(() => {});
  useEffect(() => { load(); }, [offset, stateFilter]);
  useEffect(() => { if (isBuyer) loadContacts(); }, [isBuyer]);
  // debounce free-text search — reset to page 1 and reload after the user pauses typing
  useEffect(() => {
    const t = setTimeout(() => { setOffset(0); load(); }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const sellers = contacts.filter((c) => c.role === 'SELLER' || c.role === 'BOTH');
  const selectedSeller = contacts.find((c) => c.userId === form.sellerId);
  const sellerCountry = selectedSeller?.country;
  const countryLabel = (code?: string) => COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code;
  const effectiveGoverningLaw = form.governingLawCountry || sellerCountry || '';

  const openInvite = () => {
    setShowInvite(true);
    setInviteLink('');
    setInviteErr('');
    setInviteForm({ name: '', email: '' });
  };

  const sendInvite = async () => {
    setInviteErr(''); setInviteBusy(true);
    try {
      const r = await api.inviteSeller({ name: inviteForm.name.trim(), email: inviteForm.email.trim() });
      await loadContacts();                            // refresh so the new seller appears
      setForm((f) => ({ ...f, sellerId: r.userId }));  // auto-select them
      setInviteLink(r.link);                           // show the magic link to copy
    } catch (e: any) {
      setInviteErr(e.message);
    } finally {
      setInviteBusy(false);
    }
  };

  // --- milestone helpers ---
  const pctSum = milestones.reduce((s, m) => s + (Number(m.pct) || 0), 0);
  const pctOk = pctSum === 100;
  const milestonesNamed = milestones.every((m) => m.title.trim().length > 0);

  const setMilestone = (i: number, patch: Partial<MilestoneRow>) =>
    setMilestones((ms) => ms.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const addMilestone = () => setMilestones((ms) => [...ms, { title: '', pct: 0 }]);
  const removeMilestone = (i: number) =>
    setMilestones((ms) => (ms.length > 1 ? ms.filter((_, j) => j !== i) : ms));

  // --- document upload: hash client-side, anchor metadata only ---
  const onFiles = async (files: FileList | null) => {
    if (!files) return;
    const added: DocRow[] = [];
    for (const f of Array.from(files)) {
      const buf = await f.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buf);
      const sha256 = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
      added.push({ filename: f.name, sha256 });
    }
    setDocs((d) => [...d, ...added]);
  };
  const removeDoc = (i: number) => setDocs((d) => d.filter((_, j) => j !== i));

  const ready = !!form.sellerId && !!form.buyerCountry && pctOk && milestonesNamed && !busy;

  const create = async () => {
    setErr(''); setMsg(''); setBusy(true);
    try {
      // 1. create DRAFT shell — no fee field; server applies the platform fee
      const deal = await api.createDeal({
        sellerId: form.sellerId,
        assetDescription: form.assetDescription || undefined,
        totalAmount: form.totalAmount,
        fundingCurrency: form.fundingCurrency,
        payoutCurrency: form.payoutCurrency,
        productType: form.productType || undefined,
        destinationPort: form.destinationPort.length === 5 ? form.destinationPort : undefined,
        lcMode: form.lcMode,
        buyerCountry: form.buyerCountry,
        governingLawCountry: form.governingLawCountry || undefined,
        incoterm: form.incoterm || undefined,
      });
      // 2. terms (timelock window; the controller is auto-assigned by scoring at finalisation)
      await api.setTerms(deal.id, {
        timelockWindowSecs: form.timelockWindowSecs,
      });
      // 3. milestone schedule
      await api.setMilestones(
        deal.id,
        milestones.map((m, i) => ({ seq: i + 1, title: m.title.trim(), pct: Math.round(m.pct) })),
      );
      // 4. anchor document hashes
      for (const d of docs) await api.addDocument(deal.id, d);

      setMsg(t('deals.draftCreated', { reference: deal.reference }));
      setDocs([]);
      await load();
      onOpen(deal.id);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      {isBuyer && (
        <section className="panel p-6">
          <h2 className="text-2xl mb-1">{t('deals.createTitle')}</h2>
          <p className="text-cream-dim text-sm">{t('deals.youAreBuyer')} · {session?.email}</p>
          <div className="hr-gold !mx-0 !my-4" />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t('deals.seller')}>
              <div className="flex gap-2">
                <select className="field flex-1" value={form.sellerId}
                  onChange={(e) => setForm({ ...form, sellerId: e.target.value })}>
                  <option value="">{t('deals.selectSeller')}</option>
                  {sellers.map((c) => <option key={c.id} value={c.userId}>{c.name}</option>)}
                </select>
                <button type="button" onClick={openInvite}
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
            <Field label={t('deals.destinationPort')}>
              <input className="field uppercase" value={form.destinationPort} placeholder="SNDKR"
                maxLength={5}
                onChange={(e) => setForm({ ...form, destinationPort: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })} />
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
            <Field label={t('deals.refundWindow')}>
              <select className="field" value={form.timelockWindowSecs}
                onChange={(e) => setForm({ ...form, timelockWindowSecs: Number(e.target.value) })}>
                {TIMELOCK_OPTIONS.map((o) => <option key={o.secs} value={o.secs}>{t(o.labelKey)}</option>)}
              </select>
            </Field>
            <Field label={t('deals.buyerCountry')}>
              <select className="field" value={form.buyerCountry}
                onChange={(e) => setForm({ ...form, buyerCountry: e.target.value })}>
                <option value="">{t('deals.selectCountry')}</option>
                {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{i18n.language === 'fr' ? c.fr : c.en}</option>)}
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
              <span className="text-cream-dim/60 text-xs mt-1 block">{t('deals.governingLawHint')}</span>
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
            <p className="text-cream-dim/70 text-xs mt-2">
              {t('deals.governingLawPreview', { country: countryLabel(effectiveGoverningLaw) })}
            </p>
          )}
          {/* --- LC toggle --- */}
          <label className="flex items-center gap-3 mt-4 cursor-pointer">
            <input
              type="checkbox"
              checked={form.lcMode}
              onChange={(e) => setForm({ ...form, lcMode: e.target.checked })}
              className="accent-gold"
            />
            <span className="text-sm text-cream">{t('deals.lcMode')}</span>
            <span className="text-cream-dim/70 text-xs">{t('deals.lcModeHint')}</span>
          </label>

          {/* --- milestones --- */}
          <div className="hr-gold !mx-0 !my-5" />
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-lg">{t('deals.milestonesHeading')}</h3>
            <span className={`text-sm inline-flex items-center gap-1 ${pctOk ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>
              {t('deals.total')}: {pctSum}% {pctOk ? <CheckCircle2 size={14} /> : t('deals.mustEqual100')}
            </span>
          </div>
          <div className="space-y-2">
            {milestones.map((m, i) => (
              <div key={i} className="flex gap-3 items-center">
                <span className="text-cream-dim text-xs w-6">{i + 1}</span>
                <input className="field flex-1" placeholder={t('deals.milestonePlaceholder')}
                  value={m.title} onChange={(e) => setMilestone(i, { title: e.target.value })} />
                <input type="number" min={0} max={100} className="field w-24" placeholder="%"
                  value={m.pct} onChange={(e) => setMilestone(i, { pct: Number(e.target.value) })} />
                <span className="text-cream-dim text-xs w-28 text-right">
                  {((Number(m.pct) || 0) / 100 * Number(form.totalAmount || 0)).toFixed(2)} {form.fundingCurrency}
                </span>
                <button onClick={() => removeMilestone(i)} disabled={milestones.length <= 1}
                  className="text-cream-dim hover:text-red-400 disabled:opacity-30 px-2"><X size={14} /></button>
              </div>
            ))}
          </div>
          <button onClick={addMilestone} className="text-gold hover:text-gold-soft text-sm mt-3">{t('deals.addMilestone')}</button>

          {/* --- documents --- */}
          <div className="hr-gold !mx-0 !my-5" />
          <h3 className="text-lg mb-3">{t('deals.documents')}</h3>
          <label className="btn-gold inline-block cursor-pointer">
            {t('deals.addDocuments')}
            <input
              type="file"
              multiple
              className="hidden"
              onChange={(e) => { onFiles(e.target.files); e.currentTarget.value = ''; }}
            />
          </label>
          {docs.length === 0 && <span className="text-cream-dim/70 text-sm ml-3">{t('deals.noDocuments')}</span>}
          {docs.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {docs.map((d, i) => (
                <li key={i} className="flex items-center gap-3 text-sm">
                  <span className="text-cream">{d.filename}</span>
                  <span className="font-mono text-[11px] text-cream-dim/70">{d.sha256.slice(0, 16)}…</span>
                  <button onClick={() => removeDoc(i)} className="text-cream-dim hover:text-red-400">{t('common.remove')}</button>
                </li>
              ))}
            </ul>
          )}

          <div className="mt-6 flex items-center gap-4">
            <button onClick={create} disabled={!ready} className="btn-gold">
              {busy ? t('deals.creating') : t('deals.create')}
            </button>
            {!pctOk && <span className="text-cream-dim/70 text-sm">{t('deals.mustSum100')}</span>}
          </div>
          {err && <p className="text-red-600 dark:text-red-400 text-sm mt-3">{err}</p>}
          {msg && <p className="text-emerald-700 dark:text-emerald-300 text-sm mt-3">{msg}</p>}

          {/* --- invite seller modal --- */}
          {showInvite && (
            <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 px-6"
              onClick={() => setShowInvite(false)}>
              <div className="panel p-6 w-full max-w-md space-y-4" onClick={(e) => e.stopPropagation()}>
                <h3 className="text-xl">{t('deals.inviteSeller')}</h3>
                <p className="text-cream-dim text-sm">{t('deals.inviteHint')}</p>
                <Field label={t('deals.inviteName')}>
                  <input className="field" value={inviteForm.name}
                    onChange={(e) => setInviteForm({ ...inviteForm, name: e.target.value })} />
                </Field>
                <Field label={t('deals.inviteEmail')}>
                  <input className="field" type="email" value={inviteForm.email}
                    onChange={(e) => setInviteForm({ ...inviteForm, email: e.target.value })} />
                </Field>

                {inviteErr && <p className="text-red-600 dark:text-red-400 text-sm">{inviteErr}</p>}

                {!inviteLink ? (
                  <div className="flex gap-3">
                    <button onClick={sendInvite}
                      disabled={inviteBusy || !inviteForm.name.trim() || !inviteForm.email.trim()}
                      className="btn-gold">{inviteBusy ? t('deals.creating') : t('deals.createGetLink')}</button>
                    <button onClick={() => setShowInvite(false)} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-emerald-700 dark:text-emerald-300 text-sm">{t('deals.sellerCreated')}</p>
                    <div className="flex gap-2">
                      <input readOnly className="field flex-1 font-mono text-xs" value={inviteLink} />
                      <button onClick={() => navigator.clipboard.writeText(inviteLink)}
                        className="text-gold hover:text-gold-soft text-sm px-2">{t('common.copy')}</button>
                    </div>
                    <button onClick={() => setShowInvite(false)} className="btn-gold">{t('common.done')}</button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      <section className="panel">
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 pt-6 pb-4">
          <h2 className="text-2xl">{t('deals.title')}</h2>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-cream-dim/50 pointer-events-none" />
              <input className="field text-sm !pl-8" placeholder={t('deals.searchPlaceholder')}
                value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <select className="field text-sm" value={stateFilter}
              onChange={(e) => { setStateFilter(e.target.value); setOffset(0); }}>
              <option value="">{t('deals.allStates')}</option>
              {DEAL_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
        </div>
        <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[560px]">
          <thead>
            <tr className="border-y border-ink-600">
              <th className="label text-left px-6 py-3 font-normal">{t('deals.reference')}</th>
              <th className="label text-left py-3 font-normal">{t('deals.state')}</th>
              <th className="label text-left py-3 font-normal">{t('deals.amount')}</th>
              <th className="label text-left py-3 font-normal">{t('deals.fx')}</th>
              <th></th>
            </tr>
          </thead>
          {listLoading && deals.length === 0 ? <TableSkeleton rows={5} cols={5} /> : <tbody>
            {deals.map((d) => (
              <tr key={d.id} className="border-b border-ink-600/50 hover:bg-ink-700/40 transition-colors">
                <td className="px-6 py-3 font-mono text-xs text-cream-dim">{d.reference}</td>
                <td>
                  <StatusPill label={d.state} tone={dealStateTone(d.state)} />
                  {!['CANCELLED', 'DISPUTED', 'REFUNDED'].includes(d.state) && (
                    <div className="mt-1 h-1 w-16 rounded-full bg-ink-600 overflow-hidden">
                      <div className="h-full bg-gold" style={{ width: `${dealProgressRatio(d) * 100}%` }} />
                    </div>
                  )}
                </td>
                <td className="text-cream">{d.totalAmount} {d.fundingCurrency}</td>
                <td className="text-cream-dim">{d.fundingCurrency}→{d.payoutCurrency}</td>
                <td className="px-6 py-3 text-right">
                  <button onClick={() => onOpen(d.id)} className="text-gold hover:text-gold-soft transition-colors">{t('common.open')}</button>
                </td>
              </tr>
            ))}
            {deals.length === 0 && (
              <tr><td colSpan={5} className="px-6 py-10 text-cream-dim/60">
                <div className="flex flex-col items-center gap-2">
                  <Inbox size={28} strokeWidth={1.5} />
                  <span>{t('deals.noDeals')}</span>
                </div>
              </td></tr>
            )}
          </tbody>}
        </table>
        </div>
        {total > 0 && (
          <div className="flex items-center justify-between px-6 py-4 text-xs text-cream-dim/70">
            <span>{t('deals.pageSummary', { from: offset + 1, to: Math.min(offset + PAGE_SIZE, total), total })}</span>
            <div className="flex gap-3">
              <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                className="text-gold hover:text-gold-soft disabled:opacity-30 disabled:pointer-events-none transition-colors">
                {t('deals.prevPage')}
              </button>
              <button disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}
                className="text-gold hover:text-gold-soft disabled:opacity-30 disabled:pointer-events-none transition-colors">
                {t('deals.nextPage')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label block mb-1.5">{label}</span>
      {children}
    </label>
  );
}

