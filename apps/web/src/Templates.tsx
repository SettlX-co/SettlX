import { useEffect, useState } from 'react';
import { api, COUNTRIES } from './api';
import type { DocumentTemplate, OfficialDocType } from './api';
import { useTranslation } from 'react-i18next';
import { X, FileStack } from 'lucide-react';
import { TableSkeleton } from './components/Loading';
import { ConfirmDialog } from './components/Modal';

const DOC_TYPES: OfficialDocType[] = [
  'PURCHASE_CONTRACT', 'LETTER_OF_CREDIT', 'DEPOSIT_CERTIFICATE',
  'PROFORMA_INVOICE', 'COMMERCIAL_INVOICE', 'DELIVERY_NOTE', 'PACKING_LIST',
  'CERTIFICATE_OF_ORIGIN', 'INSURANCE_CERTIFICATE', 'CONTRACT_AMENDMENT',
];

type FieldRow = { label: string; value: string };
type FormState = {
  id: string | null; docType: OfficialDocType; countryCode: string;
  label: string; extraClauseText: string; extraFields: FieldRow[];
};

function emptyForm(): FormState {
  return { id: null, docType: 'PURCHASE_CONTRACT', countryCode: '', label: '', extraClauseText: '', extraFields: [] };
}

export function Templates() {
  const { t, i18n } = useTranslation();
  const [templates, setTemplates] = useState<DocumentTemplate[]>([]);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [listLoading, setListLoading] = useState(true);

  const load = () => api.listTemplates().then(setTemplates).catch((e) => setErr(e.message)).finally(() => setListLoading(false));
  useEffect(() => { load(); }, []);

  const countryLabel = (code: string | null) =>
    code ? (COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code) : t('templates.defaultForType');

  const edit = (tpl: DocumentTemplate) => {
    setForm({
      id: tpl.id, docType: tpl.docType, countryCode: tpl.countryCode ?? '',
      label: tpl.label, extraClauseText: tpl.extraClauseText ?? '',
      extraFields: tpl.extraFields.length ? tpl.extraFields : [],
    });
    setMsg(''); setErr('');
  };
  const resetForm = () => { setForm(emptyForm()); setMsg(''); setErr(''); };

  const addField = () => setForm((f) => ({ ...f, extraFields: [...f.extraFields, { label: '', value: '' }] }));
  const removeField = (i: number) => setForm((f) => ({ ...f, extraFields: f.extraFields.filter((_, j) => j !== i) }));
  const setField = (i: number, patch: Partial<FieldRow>) =>
    setForm((f) => ({ ...f, extraFields: f.extraFields.map((row, j) => (j === i ? { ...row, ...patch } : row)) }));

  const save = async () => {
    if (!form.label.trim()) { setErr(t('templates.labelRequired')); return; }
    setBusy(true); setErr(''); setMsg('');
    try {
      const saved = await api.saveTemplate({
        docType: form.docType,
        countryCode: form.countryCode || undefined,
        label: form.label.trim(),
        extraClauseText: form.extraClauseText.trim() || undefined,
        extraFields: form.extraFields.filter((f) => f.label.trim() || f.value.trim()),
      });
      setMsg(t('templates.saved'));
      await load();
      edit(saved);
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const preview = async () => {
    setPreviewBusy(true); setErr('');
    // Open the tab synchronously on the click gesture, then point it at the
    // blob once ready — an async window.open() after the fetch resolves gets
    // blocked as a popup by most browsers.
    const tab = window.open('', '_blank');
    try {
      const blob = await api.previewTemplate({
        docType: form.docType,
        countryCode: form.countryCode || undefined,
        lang: i18n.language === 'fr' ? 'fr' : 'en',
        extraClauseText: form.extraClauseText.trim() || undefined,
        extraFields: form.extraFields.filter((f) => f.label.trim() || f.value.trim()),
      });
      const url = URL.createObjectURL(blob);
      if (tab) tab.location.href = url;
      else window.open(url, '_blank');
    } catch (e: any) { setErr(e.message); tab?.close(); }
    finally { setPreviewBusy(false); }
  };

  const [removing, setRemoving] = useState<DocumentTemplate | null>(null);
  const remove = async (id: string) => {
    setBusy(true); setErr('');
    try {
      await api.deleteTemplate(id);
      if (form.id === id) resetForm();
      await load();
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); setRemoving(null); }
  };

  const onUpload = async (files: FileList | null) => {
    if (!files || files.length === 0 || !form.id) return;
    setUploadBusy(true); setErr('');
    try {
      await api.uploadTemplateReferenceFile(form.id, files[0]);
      await load();
      const refreshed = await api.getTemplate(form.id);
      edit(refreshed);
    } catch (e: any) { setErr(e.message); }
    finally { setUploadBusy(false); }
  };

  const current = form.id ? templates.find((tp) => tp.id === form.id) : null;

  return (
    <div className="space-y-6">
      <section className="panel p-6">
        <h2 className="text-2xl mb-1">{t('templates.heading')}</h2>
        <p className="text-cream-dim text-sm">{t('templates.subtitle')}</p>
        <div className="hr-gold !mx-0 !my-4" />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block">
            <span className="label block mb-1.5">{t('templates.docType')}</span>
            <select className="field w-full" value={form.docType}
              onChange={(e) => setForm({ ...form, docType: e.target.value as OfficialDocType })}>
              {DOC_TYPES.map((d) => <option key={d} value={d}>{t(`officialDocs.type.${d}`)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="label block mb-1.5">{t('templates.country')}</span>
            <select className="field w-full" value={form.countryCode}
              onChange={(e) => setForm({ ...form, countryCode: e.target.value })}>
              <option value="">{t('templates.defaultForType')}</option>
              {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{i18n.language === 'fr' ? c.fr : c.en}</option>)}
            </select>
          </label>
        </div>

        <label className="block mt-4">
          <span className="label block mb-1.5">{t('templates.label')}</span>
          <input className="field w-full" placeholder={t('templates.labelPlaceholder')}
            value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
        </label>

        <label className="block mt-4">
          <span className="label block mb-1.5">{t('templates.extraClause')}</span>
          <textarea className="field w-full min-h-24" placeholder={t('templates.extraClausePlaceholder')}
            value={form.extraClauseText} onChange={(e) => setForm({ ...form, extraClauseText: e.target.value })} />
        </label>

        <div className="mt-4">
          <div className="flex items-center justify-between mb-2">
            <span className="label">{t('templates.extraFields')}</span>
            <button onClick={addField} className="text-gold hover:text-gold-soft text-sm">+ {t('templates.addField')}</button>
          </div>
          {form.extraFields.length === 0 && <p className="text-cream-dim/60 text-sm">{t('templates.noFields')}</p>}
          <div className="space-y-2">
            {form.extraFields.map((f, i) => (
              <div key={i} className="flex gap-2">
                <input className="field flex-1" placeholder={t('templates.fieldLabel')}
                  value={f.label} onChange={(e) => setField(i, { label: e.target.value })} />
                <input className="field flex-1" placeholder={t('templates.fieldValue')}
                  value={f.value} onChange={(e) => setField(i, { value: e.target.value })} />
                <button onClick={() => removeField(i)} className="icon-btn hover:!text-red-400" aria-label={t('common.remove')}><X size={14} /></button>
              </div>
            ))}
          </div>
        </div>

        {form.id && (
          <div className="mt-4 rounded-md border border-ink-600 p-3">
            <span className="label block mb-2">{t('templates.referenceFile')}</span>
            {current?.referenceFilename ? (
              <>
                <div className="flex items-center gap-3 text-sm">
                  <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer"
                    href={api.templateReferenceFileUrl(form.id)}>{current.referenceFilename}</a>
                  <span className="font-mono text-[11px] text-cream-dim/60">{current.referenceSha256?.slice(0, 20)}…</span>
                </div>
                {current.referenceTextPreview ? (
                  <details className="mt-2" open>
                    <summary className="text-cream-dim text-xs cursor-pointer hover:text-cream">{t('templates.textPreview')}</summary>
                    <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap text-xs text-cream-dim bg-ink-900/60 rounded-md p-3 border border-ink-600">
                      {current.referenceTextPreview}
                    </pre>
                  </details>
                ) : (
                  <p className="text-cream-dim/60 text-xs mt-2">{t('templates.noTextPreview')}</p>
                )}
              </>
            ) : (
              <p className="text-cream-dim/60 text-sm mb-2">{t('templates.noReferenceFile')}</p>
            )}
            <label className="btn inline-block cursor-pointer mt-2 text-sm">
              {uploadBusy ? t('templates.uploading') : t('templates.uploadReferenceFile')}
              <input type="file" className="hidden" onChange={(e) => { onUpload(e.target.files); e.currentTarget.value = ''; }} />
            </label>
            <p className="text-cream-dim/60 text-xs mt-2">{t('templates.referenceFileHint')}</p>
          </div>
        )}

        {err && <p className="text-red-600 dark:text-red-400 text-sm mt-4">{err}</p>}
        {msg && <p className="text-emerald-700 dark:text-emerald-300 text-sm mt-4">{msg}</p>}

        <div className="flex items-center gap-3 mt-5">
          <button disabled={busy} className="btn-gold" onClick={save}>
            {busy ? t('deals.creating') : form.id ? t('templates.update') : t('templates.create')}
          </button>
          <button disabled={previewBusy} className="btn" onClick={preview} title={t('templates.previewHint')}>
            {previewBusy ? t('templates.previewing') : t('templates.preview')}
          </button>
          {form.id && <button onClick={resetForm} className="text-cream-dim hover:text-cream text-sm px-2">{t('templates.newTemplate')}</button>}
        </div>
      </section>

      <section className="panel p-6">
        <h3 className="text-lg mb-4">{t('templates.existing')}</h3>
        {listLoading && templates.length === 0 ? (
          <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]"><TableSkeleton rows={3} cols={5} /></table>
          </div>
        ) : templates.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
            <FileStack size={28} strokeWidth={1.5} />
            <p className="text-sm">{t('templates.none')}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="border-b border-ink-600">
                <th className="label text-left py-2 font-normal">{t('templates.docType')}</th>
                <th className="label text-left py-2 font-normal">{t('templates.country')}</th>
                <th className="label text-left py-2 font-normal">{t('templates.label')}</th>
                <th className="label text-left py-2 font-normal">{t('templates.updated')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {templates.map((tp) => (
                <tr key={tp.id} className="border-b border-ink-600/50 hover:bg-ink-700/40 transition-colors">
                  <td className="py-2 text-cream">{t(`officialDocs.type.${tp.docType}`)}</td>
                  <td className="py-2 text-cream-dim">{countryLabel(tp.countryCode)}</td>
                  <td className="py-2 text-cream-dim">{tp.label}</td>
                  <td className="py-2 text-cream-dim/70 text-xs">{new Date(tp.updatedAt).toLocaleDateString()}</td>
                  <td className="py-2 text-right whitespace-nowrap">
                    <button onClick={() => edit(tp)} className="text-gold hover:text-gold-soft mr-4">{t('common.open')}</button>
                    <button onClick={() => setRemoving(tp)} className="text-cream-dim hover:text-red-400">{t('common.remove')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </section>

      {removing && (
        <ConfirmDialog
          title={t('templates.confirmRemoveTitle')}
          message={t('templates.confirmRemoveMessage', { label: removing.label })}
          confirmLabel={t('common.remove')}
          cancelLabel={t('common.cancel')}
          danger
          busy={busy}
          onConfirm={() => remove(removing.id)}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  );
}
