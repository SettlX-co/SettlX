import { useEffect, useState } from 'react';
import { api } from './api';
import { useTranslation } from 'react-i18next';
import { useToast } from './toast';
import { Spinner } from './components/Loading';
import { StatusPill } from './components/StatusPill';
import { ShieldCheck, Upload, CheckCircle2 } from 'lucide-react';

/**
 * Identity verification, which gates deal creation.
 *
 * The order the product promises is: create an account, verify, then trade. So
 * this has to be reachable and legible BEFORE a party has done anything else —
 * the second screen a new account sees, not a settings sub-tab they discover
 * only after being refused.
 */
type Kyc = {
  status: 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'NOT_APPLICABLE';
  tier?: number;
  legalName?: string | null;
  companyName?: string | null;
  countryCode?: string | null;
  documentType?: string | null;
  reviewNote?: string | null;
  documentOnFile?: boolean;
};

const statusTone = (s: string) =>
  s === 'APPROVED' ? 'ok' : s === 'REJECTED' ? 'bad' : s === 'PENDING' ? 'warn' : 'muted';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label block mb-1.5">{label}</span>
      {children}
    </label>
  );
}

export function Verification() {
  const { t } = useTranslation();
  const toast = useToast();
  const [kyc, setKyc] = useState<Kyc | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [form, setForm] = useState({
    legalName: '', companyName: '', registrationNumber: '',
    dateOfBirth: '', countryCode: '', documentType: 'passport' as 'passport' | 'national_id',
    documentNumber: '',
  });

  const load = () => api.kycMe().then((k) => setKyc(k as Kyc)).catch(() => setKyc(null));
  useEffect(() => { load(); }, []);

  const submit = async () => {
    setBusy('form'); setErr('');
    try {
      await api.submitKyc(form);
      toast.success(t('kyc.submitted'));
      await load();
    } catch (e: any) {
      setErr(e?.message ?? t('kyc.submitFailed'));
    } finally { setBusy(''); }
  };

  const upload = async (file: File) => {
    setBusy('file'); setErr('');
    try {
      await api.uploadKycDocument(file);
      toast.success(t('kyc.documentUploaded'));
      await load();
    } catch (e: any) {
      // The server reads the file's first bytes, so a renamed file is caught
      // there; say which formats work rather than echoing the refusal.
      setErr(e?.body?.code === 'UNSUPPORTED_DOCUMENT_TYPE'
        ? t('kyc.unsupportedType')
        : e?.message ?? t('kyc.uploadFailed'));
    } finally { setBusy(''); }
  };

  if (!kyc) return <div className="panel p-6"><Spinner size={16} /></div>;
  if (kyc.status === 'NOT_APPLICABLE') return null;

  const approved = kyc.status === 'APPROVED';
  const pending = kyc.status === 'PENDING';
  // A rejection is the one state that must reopen the form: the applicant is
  // being asked to fix something, so the fields have to become editable again.
  const canEdit = kyc.status === 'NONE' || kyc.status === 'REJECTED';

  return (
    <div className="space-y-4 max-w-2xl">
      <section className="panel p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-xl inline-flex items-center gap-2">
            <ShieldCheck size={18} className="text-gold" />{t('kyc.title')}
          </h2>
          <StatusPill label={t('kyc.status.' + kyc.status)} tone={statusTone(kyc.status) as any} />
        </div>
        <div className="hr-gold !mx-0 !my-4" />
        <p className="text-cream-dim text-sm">{t('kyc.explain.' + kyc.status)}</p>
        {kyc.status === 'REJECTED' && kyc.reviewNote && (
          <p className="text-red-600 dark:text-red-300 text-sm mt-2">{kyc.reviewNote}</p>
        )}
        {approved && (
          <p className="text-emerald-700 dark:text-emerald-300 text-sm mt-2 inline-flex items-center gap-1">
            <CheckCircle2 size={14} />{t('kyc.approvedFor', { name: kyc.companyName || kyc.legalName || '' })}
          </p>
        )}
      </section>

      {canEdit && (
        <section className="panel p-6 space-y-4">
          <h3 className="text-lg">{t('kyc.formTitle')}</h3>
          <div className="hr-gold !mx-0" />
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label={t('kyc.legalName')}>
              <input className="field w-full" value={form.legalName}
                onChange={(e) => setForm((f) => ({ ...f, legalName: e.target.value }))} />
            </Field>
            <Field label={t('kyc.companyName')}>
              <input className="field w-full" value={form.companyName}
                onChange={(e) => setForm((f) => ({ ...f, companyName: e.target.value }))} />
            </Field>
            <Field label={t('kyc.registrationNumber')}>
              <input className="field w-full" value={form.registrationNumber}
                onChange={(e) => setForm((f) => ({ ...f, registrationNumber: e.target.value }))} />
            </Field>
            <Field label={t('kyc.country')}>
              <input className="field w-full" maxLength={2} placeholder="FR" value={form.countryCode}
                onChange={(e) => setForm((f) => ({ ...f, countryCode: e.target.value.toUpperCase() }))} />
            </Field>
            <Field label={t('kyc.dateOfBirth')}>
              <input className="field w-full" type="date" value={form.dateOfBirth}
                onChange={(e) => setForm((f) => ({ ...f, dateOfBirth: e.target.value }))} />
            </Field>
            <Field label={t('kyc.documentType')}>
              <div className="grid grid-cols-2 gap-2">
                {(['passport', 'national_id'] as const).map((d) => (
                  <button key={d} type="button" onClick={() => setForm((f) => ({ ...f, documentType: d }))}
                    className={form.documentType === d ? 'btn-gold text-sm' : 'btn text-sm'}>
                    {t('kyc.doc.' + d)}
                  </button>
                ))}
              </div>
            </Field>
            <Field label={t('kyc.documentNumber')}>
              <input className="field w-full" value={form.documentNumber}
                onChange={(e) => setForm((f) => ({ ...f, documentNumber: e.target.value }))} />
            </Field>
          </div>
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button disabled={!!busy || form.legalName.trim().length < 2 || form.countryCode.length !== 2}
            onClick={submit} className="btn-gold inline-flex items-center gap-2">
            {busy === 'form' && <Spinner size={14} />}{t('kyc.submit')}
          </button>
        </section>
      )}

      {(pending || canEdit) && (
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('kyc.documentTitle')}</h3>
          <div className="hr-gold !mx-0" />
          <p className="text-cream-dim text-sm">{t('kyc.documentHint')}</p>
          {kyc.documentOnFile && (
            <p className="text-emerald-700 dark:text-emerald-300 text-sm inline-flex items-center gap-1">
              <CheckCircle2 size={14} />{t('kyc.documentOnFile')}
            </p>
          )}
          <label className="btn inline-flex items-center gap-2 cursor-pointer w-fit">
            {busy === 'file' ? <Spinner size={13} /> : <Upload size={14} />}
            {t('kyc.chooseFile')}
            <input type="file" className="hidden" accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ''; }} />
          </label>
        </section>
      )}
    </div>
  );
}
