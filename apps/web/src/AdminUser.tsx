import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Landmark, CheckCircle2 } from 'lucide-react';
import { api, COUNTRIES } from './api';
import { b2bRefusal } from './mode-refusal';
import type { AdminPerson, BankAccount, Mode } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import type { PillTone } from './components/StatusPill';
import { ConfirmDialog } from './components/Modal';
import { CardSkeleton, Spinner } from './components/Loading';
import { useToast } from './toast';

const kycTone = (s: string): PillTone =>
  s === 'APPROVED' ? 'emerald' : s === 'REJECTED' ? 'red' : s === 'PENDING' ? 'gold' : 'neutral';

/**
 * One person as a SettlX operator sees them: identity, KYC, mode and rails,
 * and bank accounts to verify. Only SettlX changes a mode or verifies an
 * account (the server enforces it, and writes each to the audit log).
 */
export function AdminUser({ userId, onBack }: { userId: string; onBack: () => void }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [view, setView] = useState<AdminPerson | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [switchTo, setSwitchTo] = useState<Mode | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  // The server's own sentence when it refuses (MODE_CHANGE_BLOCKED), shown in the confirmation.
  const [switchErr, setSwitchErr] = useState('');
  const [verifying, setVerifying] = useState('');
  // Why the last verification was refused, in the bank accounts section.
  const [verifyErr, setVerifyErr] = useState('');
  // The trader status (b2b/): which way the operator is switching it, and the server's refusal if any.
  const [traderTo, setTraderTo] = useState<boolean | null>(null);
  const [traderBusy, setTraderBusy] = useState(false);
  const [traderErr, setTraderErr] = useState('');

  useEffect(() => {
    setView(null); setLoadErr(''); setVerifyErr('');
    api.adminPerson(userId).then(setView).catch((e) => setLoadErr(e.message));
  }, [userId]);

  const countryLabel = (code?: string | null) =>
    code ? (COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code) : '—';

  const back = <button onClick={onBack} className="btn text-sm inline-flex items-center gap-1.5"><ArrowLeft size={14} />{t('common.back')}</button>;

  if (loadErr) return <div className="space-y-4"><p className="text-red-600 dark:text-red-400 text-sm">{loadErr}</p>{back}</div>;
  if (!view) return <div className="space-y-4"><CardSkeleton /></div>;

  const { person } = view;
  const kyc = view.kycStatus ?? 'NONE';
  // An account is verified against an approved KYC only (the server refuses otherwise).
  const kycApproved = kyc === 'APPROVED';
  // Going private sets the rails to crypto: fiat goes away only for a user who had it.
  const losesFiat = view.rails === 'FIAT' || view.rails === 'BOTH';
  const targetMode: Mode | null = view.mode ? (view.mode === 'SECURE' ? 'PUBLIC' : 'SECURE') : null;

  const closeSwitch = () => { setSwitchTo(null); setSwitchErr(''); };
  const confirmSwitch = async () => {
    if (!switchTo) return;
    setSwitchBusy(true); setSwitchErr('');
    try {
      setView(await api.setPersonMode(userId, switchTo));
      closeSwitch();
      toast.success(t('adminUser.modeChanged'));
    } catch (e: any) {
      // MODE_CHANGE_BLOCKED: secure to public is refused while the user holds a
      // balance or an unfinished secure deal. The server's own sentence says which.
      setSwitchErr(e?.body?.code === 'MODE_CHANGE_BLOCKED'
        ? t('adminUser.modeChangeBlocked', { reason: e.message })
        : t('adminUser.modeChangeFailed', { reason: e.message }));
    } finally { setSwitchBusy(false); }
  };

  const confirmTrader = async () => {
    if (traderTo === null) return;
    setTraderBusy(true); setTraderErr('');
    try {
      setView(await api.setPersonTrader(userId, traderTo));
      setTraderTo(null);
      toast.success(t('adminUser.traderChanged'));
    } catch (e: any) {
      // TRADER_KYC_REQUIRED, TRADER_HAS_OPEN_PAIRS: the app's own words for them.
      setTraderErr(b2bRefusal(e, t) ?? e.message);
    } finally { setTraderBusy(false); }
  };

  const verify = async (a: BankAccount) => {
    setVerifying(a.id); setVerifyErr('');
    try {
      // The account as this page shows it: the server refuses if it changed since.
      const done = await api.verifyBankAccount(a.id, a.updatedAt);
      setView((v) => v && { ...v, bankAccounts: v.bankAccounts.map((x) => (x.id === a.id ? done : x)) });
      toast.success(t('adminUser.verifiedToast'));
    } catch (e: any) {
      const code = e?.body?.code;
      if (code === 'BANK_ACCOUNT_CHANGED') {
        // The owner changed it after this page loaded: show what it is now.
        setVerifyErr(t('adminUser.verifyChanged'));
        api.adminPerson(userId).then(setView).catch(() => undefined);
      } else if (code === 'KYC_NOT_APPROVED') {
        setVerifyErr(t('adminUser.verifyKycNotApproved'));
      } else setVerifyErr(e.message);
    } finally { setVerifying(''); }
  };

  const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div><span className="label block mb-0.5">{label}</span><span className="text-sm text-cream break-words">{children}</span></div>
  );

  return (
    <div>
      <PageHeader title={person.name ?? person.email ?? '—'} subtitle={t('adminUser.subtitle')} action={back} />
      <div className="space-y-6">
        <section className="panel p-6">
          <h3 className="text-lg mb-4">{t('adminUser.identity')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Row label={t('admin.name')}>{person.name ?? '—'}</Row>
            <Row label={t('admin.email')}>{person.email ?? '—'}</Row>
            <Row label={t('admin.role')}>{person.role ? t(`admin.role${person.role[0]}${person.role.slice(1).toLowerCase()}`, { defaultValue: person.role }) : '—'}</Row>
            <Row label={t('admin.country')}>{countryLabel(person.country)}</Row>
            <Row label={t('adminUser.created')}>{person.createdAt ? new Date(person.createdAt).toLocaleDateString(i18n.language) : '—'}</Row>
            <div>
              <span className="label block mb-1">{t('adminUser.kyc')}</span>
              <StatusPill label={t(`kyc.status.${kyc}`, { defaultValue: kyc })} tone={kycTone(kyc)} />
            </div>
          </div>
        </section>

        <section className="panel p-6 space-y-4">
          <h3 className="text-lg">{t('adminUser.modeTitle')}</h3>
          {view.mode ? (
            <>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                <div>
                  <span className="label block mb-1">{t('adminUser.mode')}</span>
                  <StatusPill label={t(`modes.mode.${view.mode}`)} tone={view.mode === 'SECURE' ? 'gold' : 'neutral'} />
                </div>
                <div>
                  <span className="label block mb-1">{t('adminUser.rails')}</span>
                  <StatusPill label={view.rails ? t(`modes.rails.${view.rails}`) : '—'} tone="steel" />
                </div>
                {targetMode && (
                  <button className="btn text-sm ml-auto" onClick={() => { setSwitchTo(targetMode); setSwitchErr(''); }}>
                    {targetMode === 'SECURE' ? t('adminUser.makeSecure') : t('adminUser.makePublic')}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                <div>
                  <span className="label block mb-1">{t('adminUser.traderTitle')}</span>
                  <StatusPill label={view.trader ? t('adminUser.traderOn') : t('adminUser.traderOff')} tone={view.trader ? 'gold' : 'neutral'} />
                </div>
                <button className="btn text-sm ml-auto" onClick={() => { setTraderTo(!view.trader); setTraderErr(''); }}>
                  {view.trader ? t('adminUser.removeTrader') : t('adminUser.makeTrader')}
                </button>
              </div>
            </>
          ) : (
            <p className="text-cream-dim text-sm">{t('adminUser.noCustomer')}</p>
          )}
        </section>

        {view.mode && (
          <section className="panel p-6 space-y-4">
            <h3 className="text-lg inline-flex items-center gap-2"><Landmark size={18} className="text-gold" />{t('adminUser.banksTitle')}</h3>
            {view.bankAccounts.length === 0 ? (
              <p className="text-cream-dim/60 text-sm text-center py-4">{t('adminUser.noBanks')}</p>
            ) : (
              <div className="space-y-2">
                {view.bankAccounts.map((a) => (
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
                    {a.verifiedAt ? (
                      <CheckCircle2 size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden />
                    ) : (
                      <button className="btn-gold text-sm shrink-0" disabled={verifying === a.id || !kycApproved} onClick={() => verify(a)}>
                        {verifying === a.id ? <Spinner size={13} /> : t('adminUser.verify')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {verifyErr && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{verifyErr}</p>}
            {!kycApproved && view.bankAccounts.some((a) => !a.verifiedAt) && (
              <p className="text-amber-700 dark:text-amber-300 text-sm">{t('adminUser.verifyKycNotApproved')}</p>
            )}
            <p className="text-cream-dim text-sm">
              {t('adminUser.kycCompany')}{' '}
              <span className="text-cream">{view.kycCompanyName ?? '—'}</span>
              {view.kycLegalName && <span className="text-cream-dim/70"> ({t('adminUser.kycLegal')} {view.kycLegalName})</span>}
            </p>
            <p className="text-cream-dim/60 text-xs">{t('adminUser.verifyHint')}</p>
          </section>
        )}
      </div>

      {switchTo && (
        <ConfirmDialog
          title={switchTo === 'SECURE' ? t('adminUser.makeSecureTitle') : t('adminUser.makePublicTitle')}
          message={t('adminUser.confirmIntro', { name: person.name ?? person.email ?? '' })}
          confirmLabel={t('adminUser.confirm')}
          cancelLabel={t('common.cancel')}
          busy={switchBusy}
          onConfirm={confirmSwitch}
          onCancel={closeSwitch}
        >
          <ul className="list-disc pl-5 space-y-1.5 text-sm text-cream-dim">
            <li>{t('adminUser.consequenceRunning')}</li>
            {switchTo === 'SECURE'
              ? losesFiat && <li>{t('adminUser.consequenceFiatGone')}</li>
              : <li>{t('adminUser.consequenceShredded')}</li>}
          </ul>
          {switchErr && <p className="text-red-600 dark:text-red-400 text-sm">{switchErr}</p>}
        </ConfirmDialog>
      )}
      {traderTo !== null && (
        <ConfirmDialog
          title={traderTo ? t('adminUser.makeTraderTitle') : t('adminUser.removeTraderTitle')}
          message={t(traderTo ? 'adminUser.traderIntro' : 'adminUser.traderRemoveIntro', { name: person.name ?? person.email ?? '' })}
          confirmLabel={t('adminUser.traderConfirm')}
          cancelLabel={t('common.cancel')}
          busy={traderBusy}
          onConfirm={confirmTrader}
          onCancel={() => { setTraderTo(null); setTraderErr(''); }}
        >
          {traderErr && <p className="text-red-600 dark:text-red-400 text-sm">{traderErr}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}
