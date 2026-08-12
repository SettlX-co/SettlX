import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from './api';
import type { MfaFactor, MfaStatus } from './api';
import { useTranslation } from 'react-i18next';
import { PageHeader } from './components/PageHeader';
import { ConfirmDialog } from './components/Modal';
import { Spinner, CardSkeleton } from './components/Loading';
import { useToast } from './toast';
import { ShieldCheck, Smartphone, KeyRound, Trash2, RefreshCw, Copy, Download, CheckCircle2 } from 'lucide-react';

function FactorRow({ factor, onRemove }: { factor: MfaFactor; onRemove: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between panel-flat p-4">
      <div className="flex items-center gap-3 min-w-0">
        <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
          <Smartphone size={16} />
        </span>
        <div className="min-w-0">
          <div className="text-cream text-sm truncate">{factor.label || t('security.authenticatorApp')}</div>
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

function EnrollTotp({ onEnrolled }: { onEnrolled: (recoveryCodes: string[]) => void }) {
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
      <div className="panel p-6 space-y-3">
        <div className="flex items-start gap-3">
          <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
            <Smartphone size={16} />
          </span>
          <div>
            <h3 className="text-cream font-medium">{t('security.setupTitle')}</h3>
            <p className="text-cream-dim text-sm mt-1">{t('security.setupHint')}</p>
          </div>
        </div>
        <button onClick={begin} disabled={busy} className="btn-gold text-sm inline-flex items-center gap-2">
          {busy && <Spinner size={13} />}{t('security.setupButton')}
        </button>
        {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      </div>
    );
  }

  return (
    <div className="panel p-6 space-y-4">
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
    </div>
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
  const [regenBusy, setRegenBusy] = useState(false);
  const [confirmingRegen, setConfirmingRegen] = useState(false);

  const load = () => api.mfaStatus().then(setStatus).catch(() => {}).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  const totpFactors = status?.factors.filter((f) => f.kind === 'TOTP') ?? [];

  const onEnrolled = (codes: string[]) => {
    setFreshRecoveryCodes(codes);
    load();
    toast.success(t('security.enrolledToast'));
  };

  const doRemove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      await api.mfaRemoveFactor(removing.id);
      toast.success(t('security.removedToast'));
      setRemoving(null);
      load();
    } catch (e: any) {
      toast.error(e.message);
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
              <section className="panel p-6">
                <div className="flex items-center gap-2 text-sm">
                  <ShieldCheck size={16} className={status?.factors.length ? 'text-emerald-600 dark:text-emerald-400' : 'text-cream-dim/60'} />
                  <span className="text-cream">
                    {status?.factors.length
                      ? t('security.statusEnabled', { count: status.factors.length })
                      : t('security.statusDisabled')}
                  </span>
                </div>
              </section>

              {totpFactors.length > 0 && (
                <section className="space-y-3">
                  <h3 className="label">{t('security.appsHeading')}</h3>
                  <div className="space-y-2.5">
                    {totpFactors.map((f) => (
                      <FactorRow key={f.id} factor={f} onRemove={() => setRemoving(f)} />
                    ))}
                  </div>
                </section>
              )}

              <EnrollTotp onEnrolled={onEnrolled} />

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
          onConfirm={doRemove}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  );
}
