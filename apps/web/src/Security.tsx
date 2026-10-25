import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from './api';
import type { MfaFactor, MfaStatus } from './api';
import { useTranslation } from 'react-i18next';
import { PageHeader } from './components/PageHeader';
import { ConfirmDialog } from './components/Modal';
import { Spinner, CardSkeleton } from './components/Loading';
import { useToast } from './toast';
import { ShieldCheck, Smartphone, KeyRound, Trash2, RefreshCw, Copy, Download, CheckCircle2, Fingerprint } from 'lucide-react';
import { createCredential, getAssertion, webauthnSupported, platformAuthenticatorAvailable, describeCeremonyError } from './webauthn';
import ChangePassword from './ChangePassword';
import { useSession } from './session';

function FactorRow({ factor, onRemove }: { factor: MfaFactor; onRemove: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between panel-flat p-4">
      <div className="flex items-center gap-3 min-w-0">
        <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
          {factor.kind === 'WEBAUTHN' ? <Fingerprint size={16} /> : <Smartphone size={16} />}
        </span>
        <div className="min-w-0">
          <div className="text-cream text-sm truncate">
            {factor.label || t(factor.kind === 'WEBAUTHN' ? 'security.passkey' : 'security.authenticatorApp')}
          </div>
          <div className="text-cream-dim/60 text-xs">
            {t('security.addedOn', { date: new Date(factor.createdAt).toLocaleDateString() })}
            {factor.lastUsedAt && ` · ${t('security.lastUsed', { date: new Date(factor.lastUsedAt).toLocaleDateString() })}`}
          </div>
        </div>
      </div>
      <button onClick={onRemove} className="icon-btn hover:!text-red-400 shrink-0" aria-label={t('common.remove')} title={t('common.remove')}>
        <Trash2 size={15} />
      </button>
    </div>
  );
}

/** Shown exactly once, right after a factor is first enrolled — the server never stores these in plaintext. */
function RecoveryCodesPanel({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const text = codes.join('\n');

  const copy = () => {
    navigator.clipboard.writeText(text);
    toast.success(t('common.copied'));
  };
  const download = () => {
    const blob = new Blob([`SettlX recovery codes\n${new Date().toISOString()}\n\n${text}\n`], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'settlx-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="panel !rounded-2xl p-6 space-y-4 border-gold/30">
      <div className="flex items-start gap-3">
        <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
          <KeyRound size={16} />
        </span>
        <div>
          <h3 className="text-cream font-medium">{t('security.recoveryCodesTitle')}</h3>
          <p className="text-cream-dim text-sm mt-1">{t('security.recoveryCodesHint')}</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 font-mono text-sm bg-ink-900/40 border border-ink-600/60 rounded-xl p-4">
        {codes.map((c) => <span key={c} className="text-cream">{c}</span>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={copy} className="btn text-sm inline-flex items-center gap-1.5"><Copy size={14} />{t('common.copy')}</button>
        <button onClick={download} className="btn text-sm inline-flex items-center gap-1.5"><Download size={14} />{t('security.download')}</button>
        <button onClick={onDone} className="btn-gold text-sm inline-flex items-center gap-1.5 ml-auto">
          <CheckCircle2 size={14} />{t('security.savedContinue')}
        </button>
      </div>
    </div>
  );
}

/**
 * One way of doing two-factor authentication, drawn as an OPTION inside the
 * shared two-factor panel rather than as a panel of its own.
 *
 * They used to be two full panels stacked one under the other, beneath a
 * status line that said "Set up an authenticator app below" -- which read as
 * two steps a user had to complete, and pointed at the weaker of the two.
 * Inside one panel, side by side, with "or" between them, they read as the
 * choice they are.
 */
function OptionFrame({ badge, badgeTone = 'gold', wide, children }: {
  badge?: string;
  badgeTone?: 'gold' | 'muted';
  /** Span both columns -- used while the authenticator QR code is showing. */
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`rounded-xl border border-ink-600 p-5 space-y-3 ${wide ? 'sm:col-span-2' : ''}`}>
      {badge && (
        <span className={`inline-block text-[11px] uppercase tracking-wider font-semibold rounded-full px-2 py-0.5 ${
          badgeTone === 'gold' ? 'bg-gold/10 text-gold border border-gold/30' : 'bg-ink-700/60 text-cream-dim border border-ink-600'
        }`}>
          {badge}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * Register a passkey -- Touch ID, Windows Hello, Android biometrics, or a
 * hardware security key.
 *
 * Stronger than the authenticator app below it and offered first for that
 * reason: TOTP resists SIM swap but is phishable, because a convincing login
 * page harvests the password and the code together. A passkey is bound to
 * the origin and cannot be replayed against another one.
 *
 * It is also the factor that unlocks the biometric route on the password
 * change -- without one enrolled, that screen can only accept a password.
 */
function EnrollPasskey({ onEnrolled, badge, note }: {
  onEnrolled: (recoveryCodes?: string[]) => void;
  badge?: string;
  /** A line under the hint saying why this option matters beyond sign-in. */
  note?: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [platform, setPlatform] = useState(false);

  useEffect(() => { platformAuthenticatorAvailable().then(setPlatform).catch(() => undefined); }, []);

  const enroll = async () => {
    setErr(''); setBusy(true);
    try {
      const options = await api.mfaWebAuthnRegisterBegin();
      const { challenge, response } = await createCredential(options);
      // Labelled by what the user will recognise it as later, in the list of
      // factors: "this laptop" is more use than a credential id.
      const label = platform ? t('security.passkeyThisDevice') : t('security.passkeySecurityKey');
      const r = await api.mfaWebAuthnRegisterComplete(challenge, response, label);
      if (!r.enrolled) { setErr(t('security.passkeyFailed')); return; }
      onEnrolled(r.recoveryCodes);
    } catch (e) {
      setErr(describeCeremonyError(e, t('security.passkeyCeremony')));
    } finally { setBusy(false); }
  };

  // Nothing to offer on an origin with no WebAuthn API at all -- an http://
  // page, or an old browser. Showing a button that throws on click is worse
  // than showing none.
  if (!webauthnSupported()) return null;

  return (
    <OptionFrame badge={badge}>
      <div className="flex items-start gap-3">
        <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
          <Fingerprint size={16} />
        </span>
        <div>
          <h3 className="text-cream font-medium">{t('security.passkeyTitle')}</h3>
          <p className="text-cream-dim text-sm mt-1">
            {platform ? t('security.passkeyHintPlatform') : t('security.passkeyHint')}
          </p>
          {note && <p className="text-gold/90 text-sm mt-2">{note}</p>}
        </div>
      </div>
      <button onClick={enroll} disabled={busy} className="btn-gold text-sm inline-flex items-center gap-2">
        {busy && <Spinner size={13} />}{busy ? t('security.passkeyWaiting') : t('security.passkeyButton')}
      </button>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </OptionFrame>
  );
}

function EnrollTotp({ onEnrolled, badge, onActive }: {
  onEnrolled: (recoveryCodes: string[]) => void;
  badge?: string;
  /** Told when setup starts, so the parent can drop the side-by-side layout. */
  onActive?: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const [begun, setBegun] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const begin = async () => {
    setErr(''); setBusy(true);
    try {
      const r = await api.mfaTotpBegin();
      setBegun(r);
      onActive?.(true);
      setQr(await QRCode.toDataURL(r.otpauthUrl, { margin: 1, width: 200 }));
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!begun || !code.trim()) return;
    setErr(''); setBusy(true);
    try {
      const r = await api.mfaTotpComplete(begun.secret, code.trim());
      if (!r.enrolled) { setErr(t('security.codeMismatch')); return; }
      onEnrolled(r.recoveryCodes);
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };

  if (!begun) {
    return (
      <OptionFrame badge={badge} badgeTone="muted">
        <div className="flex items-start gap-3">
          <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
            <Smartphone size={16} />
          </span>
          <div>
            <h3 className="text-cream font-medium">{t('security.setupTitle')}</h3>
            <p className="text-cream-dim text-sm mt-1">{t('security.setupHint')}</p>
          </div>
        </div>
        <button onClick={begin} disabled={busy} className="btn text-sm inline-flex items-center gap-2">
          {busy && <Spinner size={13} />}{t('security.setupButton')}
        </button>
        {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      </OptionFrame>
    );
  }

  return (
    <OptionFrame wide>
      <h3 className="text-cream font-medium">{t('security.scanTitle')}</h3>
      <div className="flex flex-col sm:flex-row gap-5 items-start">
        {qr && <img src={qr} alt={t('security.qrAlt')} width={160} height={160} className="rounded-lg border border-ink-600 shrink-0" />}
        <div className="space-y-3 flex-1 min-w-0">
          <div>
            <p className="text-cream-dim text-xs mb-1">{t('security.manualEntryHint')}</p>
            <code className="block font-mono text-xs text-gold break-all bg-ink-900/40 border border-ink-600/60 rounded-lg p-2.5">
              {begun.secret}
            </code>
          </div>
          <div>
            <label className="label block mb-1.5">{t('security.confirmCodeLabel')}</label>
            <input className="field w-40 text-center tracking-[0.3em] font-mono" inputMode="numeric" maxLength={6}
              value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              placeholder="------" autoFocus />
          </div>
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button onClick={confirm} disabled={busy || code.length !== 6} className="btn-gold text-sm inline-flex items-center gap-2">
            {busy && <Spinner size={13} />}{t('security.confirmButton')}
          </button>
        </div>
      </div>
    </OptionFrame>
  );
}

export function Security() {
  const { t } = useTranslation();
  const toast = useToast();
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [freshRecoveryCodes, setFreshRecoveryCodes] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState<MfaFactor | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  // Removing a factor costs a factor -- see the route. Collected in the
  // dialog rather than assumed from the session, which is precisely what a
  // stolen cookie would be.
  const [removePassword, setRemovePassword] = useState('');
  const [regenBusy, setRegenBusy] = useState(false);
  const [confirmingRegen, setConfirmingRegen] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  // While the authenticator QR code is up, the two options stop sitting side
  // by side: the code needs the room, and "or" beside a half-finished setup
  // reads as an invitation to start the other one.
  const [totpActive, setTotpActive] = useState(false);
  const { session } = useSession();
  const isOperator = session?.role === 'OPERATOR';

  const load = () => api.mfaStatus().then(setStatus).catch(() => {}).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  const totpFactors = status?.factors.filter((f) => f.kind === 'TOTP') ?? [];
  // Listed separately rather than folded into the list above: a factor the
  // account has but cannot see is a factor nobody can remove when the device
  // it lives on is lost.
  const passkeyFactors = status?.factors.filter((f) => f.kind === 'WEBAUTHN') ?? [];

  const onEnrolled = (codes: string[]) => {
    setFreshRecoveryCodes(codes);
    load();
    toast.success(t('security.enrolledToast'));
  };

  /**
   * A passkey registration, which returns recovery codes only when it is the
   * FIRST factor on the account -- re-issuing them on every registration
   * would silently invalidate the ones already written down. So the panel is
   * shown when there are codes, and skipped when there are not.
   */
  const onPasskeyEnrolled = (codes?: string[]) => {
    if (codes) setFreshRecoveryCodes(codes);
    load();
    toast.success(t('security.passkeyEnrolledToast'));
  };

  const finishRemove = (remaining: number) => {
    toast.success(remaining === 0 ? t('security.removedLastToast') : t('security.removedToast'));
    setRemoving(null);
    setRemovePassword('');
    load();
  };

  const doRemove = async () => {
    if (!removing || !removePassword) return;
    setRemoveBusy(true);
    try {
      const r = await api.mfaRemoveFactor(removing.id, { currentPassword: removePassword });
      finishRemove(r.factorsRemaining);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setRemoveBusy(false);
    }
  };

  /**
   * The same removal, proved with a passkey.
   *
   * Bound to the factor being removed, so an assertion collected to drop a
   * dead key cannot be turned against the one still protecting the account.
   */
  const doRemoveWithPasskey = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      const options = await api.mfaStepUpBegin({ op: 'remove-factor', factorId: removing.id });
      const { challenge, response } = await getAssertion(options);
      const r = await api.mfaRemoveFactor(removing.id, { stepUp: { challenge, response } });
      finishRemove(r.factorsRemaining);
    } catch (e: any) {
      toast.error(describeCeremonyError(e, t('security.passkeyCeremony')));
    } finally {
      setRemoveBusy(false);
    }
  };

  const regenerate = async () => {
    setConfirmingRegen(false);
    setRegenBusy(true);
    try {
      const r = await api.mfaRecoveryCodes();
      setFreshRecoveryCodes(r.recoveryCodes);
      load();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setRegenBusy(false);
    }
  };

  return (
    <div className="max-w-2xl">
      <PageHeader title={t('security.title')} subtitle={t('security.subtitle')} />

      {loading ? (
        <div className="space-y-4"><CardSkeleton /><CardSkeleton /></div>
      ) : (
        <div className="space-y-6">
          {freshRecoveryCodes ? (
            <RecoveryCodesPanel codes={freshRecoveryCodes} onDone={() => setFreshRecoveryCodes(null)} />
          ) : (
            <>
              {/*
                First, and above the MFA status, deliberately. A second
                factor layers on top of a password; if the password is weak
                or was handed to you, everything below it is protecting a
                door that is already open.
              */}
              <section className="panel p-6 space-y-3">
                <div>
                  <h3 className="text-cream font-medium">{t('security.passwordHeading')}</h3>
                  <p className="text-cream-dim text-sm mt-1">{t('security.passwordHint')}</p>
                </div>
                {changingPassword ? (
                  <ChangePassword onDone={() => { setChangingPassword(false); toast.success(t('security.passwordChanged')); }} />
                ) : (
                  <button className="btn text-sm" onClick={() => setChangingPassword(true)}>
                    {t('security.changePassword')}
                  </button>
                )}
              </section>

              {/*
                ONE panel for two-factor authentication, holding the status,
                the factors already registered, and the ways to add one --
                presented as a choice, because for a customer it is one.

                It is not a free choice for everyone, and the copy says so
                rather than flattening it:
                  - a customer may use either for sign-in, but only a passkey
                    opens the key vault, so the passkey is recommended and
                    says why;
                  - an operator must have a passkey (Authentication-Spec), so
                    for them it is required and the app is a backup only.
              */}
              <section className="panel p-6 space-y-5" aria-labelledby="two-factor-heading">
                <div className="space-y-2">
                  <h2 id="two-factor-heading" className="text-cream font-medium text-lg">{t('security.twoFactorTitle')}</h2>
                  <div className="flex items-center gap-2 text-sm">
                    <ShieldCheck size={16} className={status?.factors.length ? 'text-emerald-600 dark:text-emerald-400' : 'text-cream-dim/60'} />
                    <span className="text-cream">
                      {status?.factors.length
                        ? t('security.statusEnabled', { count: status.factors.length })
                        : t('security.statusDisabled')}
                    </span>
                  </div>
                  <p className="text-cream-dim text-sm">
                    {isOperator
                      ? t('security.twoFactorOperator')
                      : status?.factors.length
                        ? t('security.twoFactorChooseMore')
                        : t('security.twoFactorChoose')}
                  </p>
                </div>

                {(totpFactors.length > 0 || passkeyFactors.length > 0) && (
                  <div className="space-y-4">
                    {passkeyFactors.length > 0 && (
                      <div className="space-y-2.5">
                        <h3 className="label">{t('security.passkeysHeading')}</h3>
                        {passkeyFactors.map((f) => (
                          <FactorRow key={f.id} factor={f} onRemove={() => setRemoving(f)} />
                        ))}
                      </div>
                    )}
                    {totpFactors.length > 0 && (
                      <div className="space-y-2.5">
                        <h3 className="label">{t('security.appsHeading')}</h3>
                        {totpFactors.map((f) => (
                          <FactorRow key={f.id} factor={f} onRemove={() => setRemoving(f)} />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className={`relative grid gap-3 ${totpActive ? '' : 'sm:grid-cols-2'}`}>
                  <EnrollPasskey
                    onEnrolled={onPasskeyEnrolled}
                    badge={isOperator ? t('security.required') : t('security.recommended')}
                    note={isOperator ? undefined : t('security.passkeyVaultNote')}
                  />
                  {!totpActive && (
                    // The word between the two options is the whole point of
                    // this layout: without it two cards side by side still
                    // read as two things to do.
                    <span
                      aria-hidden="true"
                      className="hidden sm:flex absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10 w-9 h-9 items-center justify-center rounded-full bg-ink-800 border border-ink-600 text-cream-dim text-xs font-semibold uppercase"
                    >
                      {t('security.or')}
                    </span>
                  )}
                  <p className="sm:hidden text-center text-cream-dim text-xs uppercase tracking-wider">{t('security.or')}</p>
                  <EnrollTotp
                    onEnrolled={onEnrolled}
                    badge={isOperator ? t('security.backupOnly') : undefined}
                    onActive={setTotpActive}
                  />
                </div>
              </section>

              {status && status.factors.length > 0 && (
                <section className="panel p-6 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-cream font-medium">{t('security.recoveryHeading')}</h3>
                      <p className={`text-sm mt-1 ${status.recoveryCodesRemaining === 0 ? 'text-red-600 dark:text-red-400' : 'text-cream-dim'}`}>
                        {status.recoveryCodesRemaining === 0
                          ? t('security.recoveryNone')
                          : t('security.recoveryRemaining', { count: status.recoveryCodesRemaining })}
                      </p>
                    </div>
                    <button onClick={() => setConfirmingRegen(true)} disabled={regenBusy} className="btn text-sm inline-flex items-center gap-1.5 shrink-0">
                      {regenBusy ? <Spinner size={13} /> : <RefreshCw size={14} />}{t('security.regenerate')}
                    </button>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}

      {confirmingRegen && (
        <ConfirmDialog
          title={t('security.regenConfirmTitle')}
          message={t('security.regenConfirmBody')}
          confirmLabel={t('security.regenerate')}
          cancelLabel={t('common.cancel')}
          busy={regenBusy}
          onConfirm={regenerate}
          onCancel={() => setConfirmingRegen(false)}
        />
      )}

      {removing && (
        <ConfirmDialog
          title={t('security.removeConfirmTitle')}
          message={t('security.removeConfirmBody', { label: removing.label || t('security.authenticatorApp') })}
          confirmLabel={t('common.remove')}
          cancelLabel={t('common.cancel')}
          danger
          busy={removeBusy}
          confirmDisabled={!removePassword}
          onConfirm={doRemove}
          onCancel={() => { setRemoving(null); setRemovePassword(''); }}
        >
          <div className="space-y-2 pt-1">
            <label className="label block">{t('security.confirmWithPassword')}</label>
            <input className="field w-full" type="password" autoComplete="current-password" autoFocus
              value={removePassword} onChange={(e) => setRemovePassword(e.target.value)} />
            {passkeyFactors.length > 0 && webauthnSupported() && (
              <button type="button" className="btn text-sm w-full" disabled={removeBusy}
                onClick={doRemoveWithPasskey}>
                {t('security.confirmWithPasskey')}
              </button>
            )}
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
}
