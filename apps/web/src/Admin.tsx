import { useEffect, useRef, useState } from 'react';
import { api, COUNTRIES } from './api';
import { bpsOfPercent } from './fee-percent';
import type { Person, CreatedPerson, ImportResult, AdminFees, FeeKey, AdminCurrency, BankPartnerRef, LendingKey, LendingSettings } from './api';
import { useTranslation } from 'react-i18next';
import { StatusPill } from './components/StatusPill';
import type { PillTone } from './components/StatusPill';
import { Modal } from './components/Modal';
import { Users, UploadCloud, Copy, CheckCircle2, XCircle, TrendingUp, PieChart, Globe2, Landmark, X, ChevronRight, Percent } from 'lucide-react';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { TONE_BAR_CLASS } from './components/StatusPill';
import { PageHeader } from './components/PageHeader';
import { SelectModal } from './components/SelectModal';
import { AdminUser } from './AdminUser';

type PartyRole = 'BUYER' | 'SELLER' | 'INSPECTOR';

// Cumulative headcount over time, one point per calendar day between the
// first and last account creation — a real trend line rather than a static
// total, so growth (or a stall) is visible at a glance.
function GrowthChart({ people }: { people: Person[] }) {
  const { t, i18n } = useTranslation();
  if (people.length === 0) return null;

  const dayKey = (iso: string) => iso.slice(0, 10);
  const sorted = [...people].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const firstDay = dayKey(sorted[0].createdAt);
  const lastDay = dayKey(sorted[sorted.length - 1].createdAt);

  const days: string[] = [];
  const cur = new Date(firstDay + 'T00:00:00Z');
  const end = new Date(lastDay + 'T00:00:00Z');
  while (cur <= end) { days.push(cur.toISOString().slice(0, 10)); cur.setUTCDate(cur.getUTCDate() + 1); }
  if (days.length === 0) days.push(firstDay);

  const countsByDay = new Map<string, number>();
  for (const p of sorted) { const k = dayKey(p.createdAt); countsByDay.set(k, (countsByDay.get(k) ?? 0) + 1); }

  let running = 0;
  const values = days.map((d) => { running += countsByDay.get(d) ?? 0; return running; });
  const max = Math.max(1, ...values);

  const W = 600, H = 160, PAD_X = 4, PAD_TOP = 10, PAD_BOTTOM = 24;
  const innerH = H - PAD_TOP - PAD_BOTTOM;
  const stepX = values.length > 1 ? (W - PAD_X * 2) / (values.length - 1) : 0;
  const coords = values.map((v, i) => [
    PAD_X + i * stepX,
    PAD_TOP + innerH - (v / max) * innerH,
  ]);
  const linePath = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [lastX, lastY] = coords[coords.length - 1];
  const [firstX] = coords[0];
  const areaPath = `${linePath} L${lastX.toFixed(1)},${PAD_TOP + innerH} L${firstX.toFixed(1)},${PAD_TOP + innerH} Z`;

  const fmt = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB', { day: '2-digit', month: 'short' });

  return (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <span className="text-2xl font-semibold text-gold tracking-tight">{people.length}</span>
        <span className="text-cream-dim/60 text-xs">{t('admin.growthRange', { from: fmt(firstDay), to: fmt(lastDay) })}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-36" preserveAspectRatio="none">
        <defs>
          <linearGradient id="admin-growth-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(var(--c-gold))" stopOpacity="0.35" />
            <stop offset="100%" stopColor="rgb(var(--c-gold))" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={PAD_X} x2={W - PAD_X} y1={PAD_TOP + innerH * f} y2={PAD_TOP + innerH * f}
            stroke="rgb(var(--c-ink-600))" strokeWidth="1" strokeDasharray="3 4" />
        ))}
        <path d={areaPath} fill="url(#admin-growth-fill)" />
        <path d={linePath} fill="none" stroke="rgb(var(--c-gold))" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={lastX} cy={lastY} r="4" fill="rgb(var(--c-gold))" />
      </svg>
      <div className="flex justify-between text-cream-dim/50 text-[11px] -mt-1">
        <span>{fmt(firstDay)}</span>
        <span>{fmt(lastDay)}</span>
      </div>
    </div>
  );
}

// Reuses the same label+bar+count row pattern as the Dashboard's "deals by
// state" chart, and the same tone→color mapping as the role pills in the
// directory table below, so a BUYER bar and a BUYER pill are always the same
// gold rather than two unrelated color choices for the same concept.
function BreakdownBars({ rows, toneOf }: { rows: Array<{ label: string; count: number }>; toneOf: (label: string) => PillTone }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <div className="space-y-2.5">
      {rows.map((r) => (
        <div key={r.label} className="flex items-center gap-3 text-sm">
          <span className="w-28 truncate text-cream-dim text-xs" title={r.label}>{r.label}</span>
          <div className="flex-1 h-2 rounded-full bg-ink-600 overflow-hidden">
            <div className={`h-full rounded-full transition-all duration-500 ease-out ${TONE_BAR_CLASS[toneOf(r.label)]}`}
              style={{ width: `${(r.count / max) * 100}%` }} />
          </div>
          <span className="w-6 text-right text-cream-dim/70 text-xs">{r.count}</span>
        </div>
      ))}
    </div>
  );
}

function emptyForm() {
  return { email: '', name: '', party: 'BUYER' as PartyRole, country: '', productTypes: '' };
}

const roleTone = (role: string): PillTone =>
  role === 'BUYER' ? 'gold' : role === 'SELLER' ? 'emerald' : role === 'INSPECTOR' ? 'steel' : 'neutral';

/**
 * The listed currencies (SettlX operators), each held by one partner bank.
 * A user can add a bank account in any listed currency; a new fiat deal can be
 * in one only once its mirror token is deployed (and its bank is active). A
 * currency is moved to another bank here; deals already made keep theirs.
 */
function BankCurrencies() {
  const { t } = useTranslation();
  const toast = useToast();
  const [rows, setRows] = useState<AdminCurrency[] | null>(null);
  const [banks, setBanks] = useState<BankPartnerRef[]>([]);
  const [code, setCode] = useState('');
  const [bankId, setBankId] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    api.adminFiatCurrencies().then(setRows).catch((e) => { setRows([]); toast.error(e.message); });
    api.adminBanks().then(setBanks).catch((e) => toast.error(e.message));
  }, []);

  const bankOptions = banks.map((b) => ({ value: b.id, label: b.active ? b.name : `${b.name} (${t('admin.currencies.bankInactive')})`, hint: b.code }));
  // The bank may be left out only when exactly one is active: the server picks it.
  const oneActive = banks.filter((b) => b.active).length === 1;
  const valid = /^[A-Za-z]{3}$/.test(code.trim()) && (!!bankId || oneActive);
  const add = async () => {
    if (!valid) return;
    setBusy('add');
    try {
      setRows(await api.addFiatCurrency(code.trim().toUpperCase(), bankId || undefined));
      setCode('');
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); }
  };
  const move = async (row: AdminCurrency, to: string) => {
    if (to === row.bankId) return;
    setBusy(`bank:${row.code}`);
    try {
      setRows(await api.setCurrencyBank(row.code, to));
      toast.success(t('admin.currencies.moved', { code: row.code }));
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); }
  };
  const remove = async (row: AdminCurrency) => {
    setBusy(row.code);
    try { setRows(await api.removeFiatCurrency(row.code)); }
    catch (e: any) {
      // CURRENCY_IN_USE: its mirror token keeps it listed, or a deal that is not over is in it.
      toast.error(e?.body?.code === 'CURRENCY_IN_USE'
        ? t(row.token ? 'admin.currencies.inUseToken' : 'admin.currencies.inUseDeal', { code: row.code })
        : e.message);
    }
    finally { setBusy(''); }
  };
  const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

  return (
    <section className="panel p-6 space-y-4">
      <h3 className="text-lg inline-flex items-center gap-2"><Landmark size={18} className="text-gold" />{t('admin.bankCurrenciesTitle')}</h3>
      <p className="text-cream-dim text-sm">{t('admin.bankCurrenciesHint')}</p>
      {rows === null ? (
        <div className="panel-flat h-10 animate-pulse" />
      ) : rows.length === 0 ? (
        <p className="text-cream-dim/60 text-sm">{t('admin.bankCurrenciesNone')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-cream-dim text-xs">
                <th className="py-2 pr-3 font-normal">{t('admin.currencies.code')}</th>
                <th className="py-2 pr-3 font-normal">{t('admin.currencies.bank')}</th>
                <th className="py-2 pr-3 font-normal">{t('admin.currencies.token')}</th>
                <th className="py-2 font-normal" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.code} className="border-t border-ink-600/60 align-top">
                  <td className="py-2.5 pr-3 font-mono text-cream">{r.code}</td>
                  <td className="py-2.5 pr-3 min-w-[12rem]">
                    {busy === `bank:${r.code}` ? <Spinner size={13} /> : (
                      <SelectModal value={r.bankId} options={bankOptions} placeholder={r.bankName ?? t('admin.currencies.pickBank')}
                        title={t('admin.currencies.bankFor', { code: r.code })} onChange={(v) => void move(r, v)} />
                    )}
                  </td>
                  <td className="py-2.5 pr-3">
                    {r.token ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-cream" title={r.token}>{short(r.token)}</span>
                        <StatusPill label={r.offered ? t('admin.currencies.offered') : t('admin.currencies.notOffered')}
                          tone={r.offered ? 'emerald' : 'neutral'} />
                      </div>
                    ) : (
                      <div className="space-y-0.5">
                        <p className="text-amber-700 dark:text-amber-300 text-xs">{t('admin.currencies.tokenMissing')}</p>
                        <p className="text-cream-dim text-xs">{t('admin.currencies.tokenHint')} <code className="font-mono">npm run fiat:token -- {r.code}</code></p>
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 text-right">
                    {/* A currency with a mirror token stays listed: its token is written once. */}
                    {!r.token && (
                      <button className="icon-btn !p-1 hover:!text-red-400" disabled={busy === r.code} onClick={() => void remove(r)}
                        aria-label={t('admin.removeCurrency', { code: r.code })} title={t('admin.removeCurrency', { code: r.code })}>
                        {busy === r.code ? <Spinner size={11} /> : <X size={14} />}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form className="flex flex-wrap items-center gap-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input className="field w-28 font-mono uppercase" maxLength={3} placeholder="EUR" value={code}
          aria-label={t('admin.currencyCode')} onChange={(e) => setCode(e.target.value)} />
        {banks.length > 0 && (
          <div className="min-w-[12rem]">
            <SelectModal value={bankId} options={bankOptions} placeholder={t('admin.currencies.pickBank')}
              title={t('admin.currencies.bank')} onChange={setBankId} />
          </div>
        )}
        <button type="submit" className="btn text-sm" disabled={!valid || busy === 'add'}>
          {busy === 'add' ? <Spinner size={13} /> : t('admin.addCurrency')}
        </button>
      </form>
    </section>
  );
}

/**
 * The platform's fees (SettlX operators). The deal fee is a setting for each
 * kind of deal, charged on deals created afterwards (a deal keeps the fee it
 * was created with); the transfer fee is fixed in the Ethereum deposit and
 * payout contracts, so it is shown and cannot be changed here.
 */
function Fees() {
  const { t } = useTranslation();
  const toast = useToast();
  const [fees, setFees] = useState<AdminFees | null>(null);
  const [draft, setDraft] = useState<Record<FeeKey, string>>({ dealFeeSecureBps: '', dealFeePublicBps: '', b2bFeeBps: '' });
  const [busy, setBusy] = useState<FeeKey | ''>('');
  const adopt = (f: AdminFees) => {
    setFees(f);
    setDraft({ dealFeeSecureBps: String(f.dealFeeSecureBps / 100), dealFeePublicBps: String(f.dealFeePublicBps / 100), b2bFeeBps: String(f.b2bFeeBps / 100) });
  };
  useEffect(() => { api.adminFees().then(adopt).catch((e) => toast.error(e.message)); }, []);

  // Within the server's own bounds, which it sends with the fees.
  const bpsOf = (percent: string) => (fees ? bpsOfPercent(percent, fees.minBps, fees.maxBps) : null);

  const save = async (key: FeeKey) => {
    const bps = bpsOf(draft[key]);
    if (bps === null) return;
    setBusy(key);
    try { adopt(await api.setAdminFee(key, bps)); toast.success(t('admin.fees.saved')); }
    catch (e: any) { toast.error(e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };

  const row = (key: FeeKey, label: string, hint: string) => {
    const bps = bpsOf(draft[key]);
    const changed = !!fees && bps !== null && bps !== fees[key];
    return (
      <form key={key} className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void save(key); }}>
        <label className="block">
          <span className="label block mb-1.5">{label}</span>
          <span className="flex items-center gap-2">
            <input className="field w-28" inputMode="decimal" value={draft[key]} aria-invalid={bps === null}
              onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))} />
            <span className="text-cream-dim text-sm">%</span>
          </span>
          <span className={`text-xs mt-1 block ${bps === null ? 'text-red-600 dark:text-red-400' : 'text-cream-dim/60'}`}>
            {bps === null ? t('admin.fees.invalid', { min: (fees?.minBps ?? 0) / 100, max: (fees?.maxBps ?? 0) / 100 }) : hint}
          </span>
        </label>
        <button type="submit" className="btn text-sm" disabled={!changed || busy !== ''}>
          {busy === key ? <Spinner size={13} /> : t('admin.fees.save')}
        </button>
      </form>
    );
  };

  return (
    <section className="panel p-6 space-y-4">
      <h3 className="text-lg inline-flex items-center gap-2"><Percent size={18} className="text-gold" />{t('lending.feesTitle')}</h3>
      <p className="text-cream-dim text-sm">{t('admin.fees.hint')}</p>
      {fees === null ? (
        <div className="panel-flat h-10 animate-pulse" />
      ) : (
        <div className="space-y-4">
          {row('dealFeeSecureBps', t('admin.fees.secure'), t('admin.fees.secureHint'))}
          {row('dealFeePublicBps', t('admin.fees.public'), t('admin.fees.publicHint'))}
          {row('b2bFeeBps', t('admin.fees.b2b'), t('admin.fees.b2bHint'))}
          <div>
            <span className="label block mb-1.5">{t('admin.fees.transfer')}</span>
            <p className="text-cream">{fees.transferFeeBps / 100}%</p>
            <p className="text-cream-dim/60 text-xs mt-1">{t('admin.fees.transferHint')}</p>
          </div>
        </div>
      )}
      <LendingSettingsRows />
    </section>
  );
}

/** The lending limits (deal loans): the most of a price SettlX finances, and the longest term. */
function LendingSettingsRows() {
  const { t } = useTranslation();
  const toast = useToast();
  const [s, setS] = useState<LendingSettings | null>(null);
  const [pct, setPct] = useState('');
  const [term, setTerm] = useState('');
  const [busy, setBusy] = useState<LendingKey | ''>('');
  const adopt = (v: LendingSettings) => { setS(v); setPct(String(v.loanMaxPct / 100)); setTerm(String(v.loanMaxTermDays)); };
  useEffect(() => { api.lendingSettings().then(adopt).catch((e) => toast.error(e.message)); }, []);
  if (!s) return null;
  const pctBps = bpsOfPercent(pct, s.bounds.loanMaxPct.min, s.bounds.loanMaxPct.max);
  const termOk = /^\d+$/.test(term) && Number(term) >= s.bounds.loanMaxTermDays.min && Number(term) <= s.bounds.loanMaxTermDays.max;
  const save = async (key: LendingKey, value: number) => {
    setBusy(key);
    try { adopt(await api.setLendingSetting(key, value)); toast.success(t('lending.saved')); }
    catch (e: any) { toast.error(e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };
  return (
    <div className="space-y-4 pt-2">
      <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); if (pctBps !== null) void save('loanMaxPct', pctBps); }}>
        <label className="block">
          <span className="label block mb-1.5">{t('lending.maxPct')}</span>
          <span className="flex items-center gap-2">
            <input className="field w-28" inputMode="decimal" value={pct} aria-invalid={pctBps === null} onChange={(e) => setPct(e.target.value)} />
            <span className="text-cream-dim text-sm">%</span>
          </span>
          <span className={`text-xs mt-1 block ${pctBps === null ? 'text-red-600 dark:text-red-400' : 'text-cream-dim/60'}`}>
            {pctBps === null ? t('lending.invalidPct', { min: s.bounds.loanMaxPct.min / 100, max: s.bounds.loanMaxPct.max / 100 }) : t('lending.maxPctHint')}
          </span>
        </label>
        <button type="submit" className="btn text-sm" disabled={pctBps === null || pctBps === s.loanMaxPct || busy !== ''}>
          {busy === 'loanMaxPct' ? <Spinner size={13} /> : t('admin.fees.save')}
        </button>
      </form>
      <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); if (termOk) void save('loanMaxTermDays', Number(term)); }}>
        <label className="block">
          <span className="label block mb-1.5">{t('lending.maxTerm')}</span>
          <input className="field w-28" inputMode="numeric" value={term} aria-invalid={!termOk} onChange={(e) => setTerm(e.target.value.replace(/\D/g, ''))} />
          <span className={`text-xs mt-1 block ${!termOk ? 'text-red-600 dark:text-red-400' : 'text-cream-dim/60'}`}>
            {!termOk ? t('lending.invalidTerm', { min: s.bounds.loanMaxTermDays.min, max: s.bounds.loanMaxTermDays.max }) : t('lending.maxTermHint')}
          </span>
        </label>
        <button type="submit" className="btn text-sm" disabled={!termOk || Number(term) === s.loanMaxTermDays || busy !== ''}>
          {busy === 'loanMaxTermDays' ? <Spinner size={13} /> : t('admin.fees.save')}
        </button>
      </form>
    </div>
  );
}

export function Admin() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [people, setPeople] = useState<Person[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(emptyForm());
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedPerson | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // A person's own page replaces the directory until the operator comes back.
  const [openUser, setOpenUser] = useState<string | null>(null);

  const load = () => api.listPeople().then(setPeople).catch((e) => toast.error(e.message)).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);
  const roleLabel = (role: string) => t(`admin.role${role[0]}${role.slice(1).toLowerCase()}`);

  const countryLabel = (code?: string | null) =>
    code ? (COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code) : '—';
  const countryOptions = COUNTRIES.map((c) => ({ value: c.code, label: i18n.language === 'fr' ? c.fr : c.en }));

  const create = async () => {
    if (!form.email.trim() || !form.name.trim()) return;
    setBusy(true);
    try {
      const person = await api.createPerson({
        email: form.email.trim(), name: form.name.trim(), party: form.party,
        country: form.country || undefined,
        ...(form.party === 'SELLER' ? { productTypes: form.productTypes } : {}),
      });
      setCreated(person);
      setForm(emptyForm());
      await load();
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(false); }
  };

  const onImport = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setImportBusy(true);
    try {
      const result = await api.importPeopleCsv(files[0]);
      setImportResult(result);
      toast.success(t('admin.importDone', { created: result.created, total: result.total }));
      await load();
    } catch (e: any) { toast.error(e.message); }
    finally { setImportBusy(false); }
  };

  const copy = (text: string) => { navigator.clipboard.writeText(text); toast.success(t('common.copied')); };

  const roleRows = (['BUYER', 'SELLER', 'INSPECTOR'] as const)
    .map((role) => ({ label: t(`admin.role${role[0]}${role.slice(1).toLowerCase()}`), count: people.filter((p) => p.role === role).length, role }))
    .filter((r) => r.count > 0);
  const roleToneByLabel = new Map(roleRows.map((r) => [r.label, roleTone(r.role)]));

  const countryCounts = new Map<string, number>();
  for (const p of people) { if (p.country) countryCounts.set(p.country, (countryCounts.get(p.country) ?? 0) + 1); }
  const countryRows = [...countryCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([code, count]) => ({ label: countryLabel(code), count }));

  if (openUser) return <AdminUser userId={openUser} onBack={() => { setOpenUser(null); load(); }} />;

  return (
    <div>
      <PageHeader title={t('admin.heading')} subtitle={t('admin.subtitle')} />
      <div className="space-y-6">
      <section className="panel p-6">
        <h3 className="text-lg mb-1 inline-flex items-center gap-2"><Users size={18} className="text-gold" />{t('admin.createSectionTitle')}</h3>
        <div className="hr-gold !mx-0 !my-4" />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block">
            <span className="label block mb-1.5">{t('admin.email')}</span>
            <input className="field w-full" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </label>
          <label className="block">
            <span className="label block mb-1.5">{t('admin.name')}</span>
            <input className="field w-full" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="block">
            <span className="label block mb-1.5">{t('admin.role')}</span>
            <SelectModal value={form.party}
              options={[
                // No inspector accounts: inspections are ordered through Outspection. Existing ones still list as inspectors.
                { value: 'BUYER', label: t('admin.roleBuyer') },
                { value: 'SELLER', label: t('admin.roleSeller') },
              ]}
              placeholder={t('admin.role')} title={t('admin.role')}
              onChange={(v) => setForm({ ...form, party: v as PartyRole })} />
          </label>
          <label className="block">
            <span className="label block mb-1.5">{t('admin.country')}</span>
            <SelectModal value={form.country} options={countryOptions} placeholder={t('deals.selectCountry')}
              title={t('admin.country')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
              onChange={(country) => setForm({ ...form, country })} />
          </label>
        </div>

        {form.party === 'SELLER' && (
          <div className="mt-4">
            <label className="block">
              <span className="label block mb-1.5">{t('admin.sellerProductTypes')}</span>
              <input className="field w-full" placeholder="AGRI|TEXTILE" value={form.productTypes}
                onChange={(e) => setForm({ ...form, productTypes: e.target.value })} />
              <span className="text-cream-dim/60 text-xs mt-1 block">{t('admin.sellerProductTypesHint')}</span>
            </label>
          </div>
        )}

        <div className="flex items-center gap-3 mt-5">
          <button disabled={busy || !form.email.trim() || !form.name.trim()} className="btn-gold" onClick={create}>
            {busy ? <Spinner size={13} /> : t('admin.create')}
          </button>
          <label className="btn inline-flex items-center gap-1.5 cursor-pointer text-sm">
            {importBusy ? <Spinner size={13} /> : <UploadCloud size={14} />}{t('admin.importCsv')}
            <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden"
              onChange={(e) => { onImport(e.target.files); e.currentTarget.value = ''; }} />
          </label>
        </div>
        <p className="text-cream-dim/60 text-xs mt-2">{t('admin.csvHint')}</p>
      </section>

      {!loading && people.length > 0 && (
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="panel p-6 lg:col-span-2">
            <h3 className="label mb-4 inline-flex items-center gap-1.5"><TrendingUp size={13} />{t('admin.growthTitle')}</h3>
            <GrowthChart people={people} />
          </div>
          <div className="panel p-6">
            <h3 className="label mb-4 inline-flex items-center gap-1.5"><PieChart size={13} />{t('admin.byRole')}</h3>
            <BreakdownBars rows={roleRows} toneOf={(label) => roleToneByLabel.get(label) ?? 'neutral'} />
          </div>
          {countryRows.length > 0 && (
            <div className="panel p-6 lg:col-span-3">
              <h3 className="label mb-4 inline-flex items-center gap-1.5"><Globe2 size={13} />{t('admin.byCountry')}</h3>
              <BreakdownBars rows={countryRows} toneOf={() => 'gold'} />
            </div>
          )}
        </section>
      )}

      <Fees />

      <BankCurrencies />

      <section className="panel p-6">
        <h3 className="text-lg mb-4">{t('admin.directory')}</h3>
        {loading && people.length === 0 ? (
          <div className="space-y-2">
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="panel-flat h-16 animate-pulse" />)}
          </div>
        ) : people.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <Users size={28} strokeWidth={1.5} />
            <p className="text-sm">{t('admin.none')}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {people.map((p) => (
              <button key={p.userId} type="button" onClick={() => setOpenUser(p.userId)}
                className="w-full text-left flex items-center justify-between gap-3 p-4 bg-ink-900/40 border border-ink-600/60 rounded-2xl hover:border-gold/40 transition-colors">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-10 h-10 rounded-full bg-gold/10 text-gold flex items-center justify-center text-xs font-semibold shrink-0 uppercase">
                    {p.name.slice(0, 2)}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-cream truncate">{p.name}</span>
                      <StatusPill label={roleLabel(p.role)} tone={roleTone(p.role)} />
                      {p.mode === 'SECURE' && <StatusPill label={t('modes.mode.SECURE')} tone="gold" />}
                    </div>
                    <div className="text-cream-dim text-xs mt-0.5 truncate">
                      {p.email ?? '—'} · {countryLabel(p.country)}
                      {p.role === 'SELLER' && p.productTypes.length > 0 && (
                        <span> · {p.productTypes.map((pt) => t(`deals.product.${pt}`)).join(', ')}</span>
                      )}
                    </div>
                  </div>
                </div>
                <span className="text-cream-dim text-xs shrink-0 inline-flex items-center gap-2">
                  {p.ratingCount > 0 ? `★${(p.ratingSum / p.ratingCount).toFixed(1)} (${p.ratingCount})` : '—'}
                  <ChevronRight size={14} aria-hidden />
                </span>
              </button>
            ))}
          </div>
        )}
      </section>
      </div>

      {created && (
        <Modal onClose={() => setCreated(null)}>
          <h3 className="text-lg inline-flex items-center gap-1.5"><CheckCircle2 size={16} className="text-emerald-600 dark:text-emerald-400" />{t('admin.accountCreated')}</h3>
          <p className="text-cream-dim text-sm">{t('admin.passwordOnceHint')}</p>
          <div className="space-y-2 text-sm">
            <div><span className="label block mb-0.5">{t('admin.email')}</span><span className="font-mono">{created.email}</span></div>
            <div className="flex items-center gap-2">
              <div><span className="label block mb-0.5">{t('admin.password')}</span><span className="font-mono text-gold">{created.password}</span></div>
              <button onClick={() => copy(created.password)} className="btn !p-1.5 mt-4" title={t('common.copy')} aria-label={t('common.copy')}><Copy size={12} /></button>
            </div>
          </div>
          <div className="flex justify-end pt-2">
            <button onClick={() => setCreated(null)} className="btn-gold">{t('common.close')}</button>
          </div>
        </Modal>
      )}

      {importResult && (
        <Modal onClose={() => setImportResult(null)} maxWidth="max-w-lg">
          <h3 className="text-lg">{t('admin.importResults')}</h3>
          <p className="text-cream-dim text-sm">
            {t('admin.importSummary', { created: importResult.created, failed: importResult.failed, total: importResult.total })}
          </p>
          <div className="max-h-72 overflow-y-auto space-y-1.5">
            {importResult.results.map((r) => (
              <div key={r.row} className="flex items-center justify-between text-sm panel !p-3">
                <span className="inline-flex items-center gap-1.5">
                  {r.status === 'created' ? <CheckCircle2 size={13} className="text-emerald-600 dark:text-emerald-400" /> : <XCircle size={13} className="text-red-600 dark:text-red-400" />}
                  {t('admin.rowLabel', { row: r.row })} — {r.email ?? '—'}
                </span>
                {r.status === 'created' ? (
                  <span className="flex items-center gap-1.5">
                    <span className="font-mono text-xs text-gold">{r.password}</span>
                    <button onClick={() => copy(r.password!)} className="icon-btn" title={t('common.copy')} aria-label={t('common.copy')}><Copy size={12} /></button>
                  </span>
                ) : (
                  <span className="text-red-600 dark:text-red-400 text-xs">{r.error}</span>
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-end pt-2">
            <button onClick={() => setImportResult(null)} className="btn-gold">{t('common.close')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
