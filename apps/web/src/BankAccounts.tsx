import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Landmark, Pencil, Trash2, Plus, AlertTriangle } from 'lucide-react';
import { api } from './api';
import type { BankAccount, BankAccountInput, MyProfile, Rails } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import { Modal, ConfirmDialog } from './components/Modal';
import { SelectModal } from './components/SelectModal';
import { RailsChoice } from './components/RailsChoice';
import { Spinner, CardSkeleton } from './components/Loading';
import { useToast } from './toast';

const emptyForm = (currency = '') => ({
  holderName: '', accountNumber: '', bic: '', bankName: '', currency, label: '',
});
type Form = ReturnType<typeof emptyForm>;

/**
 * The profile section of a customer: the rails they deal on, and the bank
 * accounts a fiat deal pays out to or refunds.
 *
 * SettlX checks each account's holder against the KYC company name and marks
 * it verified; only a verified account can be chosen for a payout or refund,
 * and any edit takes the mark away again.
 */
export function BankAccounts() {
  const { t } = useTranslation();
  const toast = useToast();
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [currencies, setCurrencies] = useState<string[]>([]);
  const [loadErr, setLoadErr] = useState('');
  const [railsBusy, setRailsBusy] = useState(false);
  const [railsErr, setRailsErr] = useState('');
  // `null` closed; an account being edited; or `'new'`.
  const [editing, setEditing] = useState<BankAccount | 'new' | null>(null);
  const [removing, setRemoving] = useState<BankAccount | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeErr, setRemoveErr] = useState('');

  const load = () => api.myProfile().then(setProfile).catch((e) => setLoadErr(e.message));
  useEffect(() => {
    load();
    // Any listed currency, with a mirror token or not: a deal is made only in one that has it.
    api.listedFiatCurrencies().then(setCurrencies).catch(() => setCurrencies([]));
  }, []);

  if (loadErr) return <p className="text-red-600 dark:text-red-400 text-sm">{loadErr}</p>;
  if (!profile) return <div className="max-w-2xl space-y-4"><CardSkeleton /></div>;

  const secure = profile.mode === 'SECURE';

  const chooseRails = async (rails: Rails) => {
    if (rails === profile.rails) return;
    setRailsBusy(true); setRailsErr('');
    try {
      setProfile(await api.setMyRails(rails));
      toast.success(t('modes.railsSaved'));
    } catch (e: any) {
      setRailsErr(e?.body?.code === 'RAIL_NOT_ALLOWED_SECURE' ? t('modes.railNotAllowedSecure') : e.message);
    } finally { setRailsBusy(false); }
  };

  const remove = async () => {
    if (!removing) return;
    setRemoveBusy(true); setRemoveErr('');
    try {
      await api.deleteBankAccount(removing.id);
      setRemoving(null);
      toast.success(t('bankAccounts.removed'));
      await load();
    } catch (e: any) {
      // BANK_ACCOUNT_IN_USE: a deal that is not over, a wire still to be sent or an open deal address needs this account.
      setRemoveErr(e?.body?.code === 'BANK_ACCOUNT_IN_USE' ? t('bankAccounts.inUse') : e.message);
    } finally { setRemoveBusy(false); }
  };

  return (
    <div className="max-w-2xl mx-auto">
      <PageHeader title={t('bankAccounts.title')} subtitle={t('bankAccounts.subtitle')} />
      <div className="space-y-6">
        <section className="panel p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 id="profile-rails-label" className="text-lg">{t('bankAccounts.railsTitle')}</h3>
            <StatusPill label={t(`modes.mode.${profile.mode}`)} tone={secure ? 'gold' : 'neutral'} />
          </div>
          <p className="text-cream-dim text-sm">{t('bankAccounts.railsHint')}</p>
          <RailsChoice value={profile.rails} onChange={chooseRails} busy={railsBusy} labelledBy="profile-rails-label"
            disabled={secure ? ['FIAT', 'BOTH'] : []} disabledHint={t('modes.secureCryptoOnly')} />
          {railsErr && <p className="text-red-600 dark:text-red-400 text-sm">{railsErr}</p>}
          {profile.pendingSecure && <p className="text-cream-dim text-sm">{t('modes.pendingSecure')}</p>}
        </section>

        <section className="panel p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-lg inline-flex items-center gap-2"><Landmark size={18} className="text-gold" />{t('bankAccounts.listTitle')}</h3>
            <button className="btn text-sm inline-flex items-center gap-1.5" onClick={() => setEditing('new')}>
              <Plus size={14} />{t('bankAccounts.add')}
            </button>
          </div>
          <p className="text-cream-dim text-sm">{t('bankAccounts.listHint')}</p>
          {profile.bankAccounts.length === 0 ? (
            <p className="text-cream-dim/60 text-sm text-center py-6">{t('bankAccounts.none')}</p>
          ) : (
            <div className="space-y-2">
              {profile.bankAccounts.map((a) => (
                <div key={a.id} className="flex items-center justify-between gap-3 p-4 bg-ink-900/40 border border-ink-600/60 rounded-2xl">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-cream truncate">{a.label || a.holderName}</span>
                      <StatusPill label={a.currency} tone="steel" />
                      <StatusPill label={a.verifiedAt ? t('bankAccounts.verified') : t('bankAccounts.awaiting')}
                        tone={a.verifiedAt ? 'emerald' : 'gold'} />
                    </div>
                    <div className="text-cream-dim text-xs mt-0.5 truncate font-mono">{a.accountNumber}</div>
                    <div className="text-cream-dim/70 text-xs truncate">
                      {a.holderName}{a.bankName ? ` · ${a.bankName}` : ''}{a.bic ? ` · ${a.bic}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button className="icon-btn" onClick={() => setEditing(a)}
                      aria-label={t('bankAccounts.edit')} title={t('bankAccounts.edit')}><Pencil size={15} /></button>
                    <button className="icon-btn hover:!text-red-400" onClick={() => { setRemoving(a); setRemoveErr(''); }}
                      aria-label={t('common.remove')} title={t('common.remove')}><Trash2 size={15} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {editing && (
        <AccountForm
          account={editing === 'new' ? null : editing}
          currencies={currencies}
          onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); toast.success(t('bankAccounts.saved')); await load(); }}
        />
      )}

      {removing && (
        <ConfirmDialog
          title={t('bankAccounts.removeTitle')}
          message={t('bankAccounts.removeBody', { name: removing.label || removing.holderName })}
          confirmLabel={t('common.remove')}
          cancelLabel={t('common.cancel')}
          danger busy={removeBusy}
          onConfirm={remove}
          onCancel={() => { setRemoving(null); setRemoveErr(''); }}
        >
          {removeErr && <p className="text-red-600 dark:text-red-400 text-sm">{removeErr}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}

/** Add an account, or change one: any change to a verified account asks SettlX to check it again. */
function AccountForm({ account, currencies, onClose, onSaved }: {
  account: BankAccount | null; currencies: string[];
  onClose: () => void; onSaved: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [form, setForm] = useState<Form>(account ? {
    holderName: account.holderName, accountNumber: account.accountNumber,
    bic: account.bic ?? '', bankName: account.bankName ?? '',
    currency: account.currency, label: account.label ?? '',
  } : emptyForm());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const ready = !!form.holderName.trim() && !!form.accountNumber.trim() && !!form.currency;

  const save = async () => {
    setBusy(true); setErr('');
    const input: BankAccountInput = {
      ...(account ? { id: account.id } : {}),
      holderName: form.holderName.trim(), accountNumber: form.accountNumber.trim(), currency: form.currency,
      bic: form.bic.trim() || undefined, bankName: form.bankName.trim() || undefined, label: form.label.trim() || undefined,
    };
    try {
      await api.saveBankAccount(input);
      await onSaved();
    } catch (e: any) {
      const code = e?.body?.code;
      // BANK_ACCOUNT_IN_USE: a deal that is not over, or a wire still to be sent, pays to this account, so its currency cannot change.
      setErr(code === 'CURRENCY_NOT_OFFERED'
        ? t('bankAccounts.currencyNotOffered', { currency: form.currency })
        : code === 'BANK_ACCOUNT_IN_USE' ? t('bankAccounts.inUseEdit') : e.message);
      setBusy(false);
    }
  };

  // The account's own currency stays selectable while it is being edited, even
  // if the bank has since dropped it from the list: the server decides on save.
  const options = [...new Set([...currencies, ...(account ? [account.currency] : [])])]
    .map((c) => ({ value: c, label: c }));

  return (
    <Modal onClose={onClose} maxWidth="max-w-lg">
      <h3 className="text-lg pr-6">{account ? t('bankAccounts.editTitle') : t('bankAccounts.addTitle')}</h3>
      {account?.verifiedAt && (
        <p className="text-sm inline-flex items-start gap-2 text-amber-700 dark:text-amber-300">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" />{t('bankAccounts.editVerifiedWarning')}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block sm:col-span-2">
          <span className="label block mb-1.5">{t('bankAccounts.holder')}</span>
          <input className="field w-full" value={form.holderName} onChange={(e) => set({ holderName: e.target.value })} autoFocus />
          <span className="text-cream-dim/60 text-xs mt-1 block">{t('bankAccounts.holderHint')}</span>
        </label>
        <label className="block sm:col-span-2">
          <span className="label block mb-1.5">{t('bankAccounts.accountNumber')}</span>
          <input className="field w-full font-mono" value={form.accountNumber} onChange={(e) => set({ accountNumber: e.target.value })} />
        </label>
        <label className="block">
          <span className="label block mb-1.5">{t('bankAccounts.bic')}</span>
          <input className="field w-full font-mono" value={form.bic} onChange={(e) => set({ bic: e.target.value })} />
        </label>
        <label className="block">
          <span className="label block mb-1.5">{t('bankAccounts.bank')}</span>
          <input className="field w-full" value={form.bankName} onChange={(e) => set({ bankName: e.target.value })} />
        </label>
        <div className="block">
          <span className="label block mb-1.5">{t('bankAccounts.currency')}</span>
          <SelectModal value={form.currency} options={options} placeholder={t('bankAccounts.pickCurrency')}
            title={t('bankAccounts.currency')} onChange={(currency) => set({ currency })} />
        </div>
        <label className="block">
          <span className="label block mb-1.5">{t('bankAccounts.label')}</span>
          <input className="field w-full" value={form.label} onChange={(e) => set({ label: e.target.value })} />
        </label>
      </div>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onClose} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={save} disabled={busy || !ready} className="btn-gold">
          {busy ? <Spinner size={14} /> : t('common.save')}
        </button>
      </div>
    </Modal>
  );
}
