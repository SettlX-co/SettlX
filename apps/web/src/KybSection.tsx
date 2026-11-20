import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload, CheckCircle2, Plus, Pencil, Trash2 } from 'lucide-react';
import { api, type CompanyDocumentKind, type KybPersonInput } from './api';
import { useToast } from './toast';
import { Spinner } from './components/Loading';

/**
 * Know your business, the applicant's side: the company's documents, its
 * beneficial owners and directors (each with an identity document), and the
 * declaration that the owners listed are all of them. The server screens
 * everyone named and reads every document; the applicant sees only what is
 * on file and what is still missing.
 */

export type KybPerson = Required<Omit<KybPersonInput, 'documentNumber'>> & {
  documentOnFile: boolean; documentBackOnFile: boolean;
};

const KINDS: CompanyDocumentKind[] = ['REGISTRY_EXTRACT', 'ARTICLES', 'OWNERSHIP'];
const ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';

function useUploadError() {
  const { t } = useTranslation();
  // The server reads the file's first bytes, so a renamed file is caught
  // there; say which formats work rather than echoing the refusal.
  return (e: any) => (e?.body?.code === 'UNSUPPORTED_DOCUMENT_TYPE' ? t('kyc.unsupportedType') : e?.message ?? t('kyc.uploadFailed'));
}

function FileButton({ busy, onFile, label }: { busy: boolean; onFile: (f: File) => void; label: string }) {
  return (
    <label className="btn inline-flex items-center gap-2 cursor-pointer w-fit text-sm">
      {busy ? <Spinner size={13} /> : <Upload size={14} />}
      {label}
      <input type="file" className="hidden" accept={ACCEPT}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
    </label>
  );
}

const OnFile = ({ text }: { text: string }) => (
  <span className="text-emerald-700 dark:text-emerald-300 text-sm inline-flex items-center gap-1"><CheckCircle2 size={14} />{text}</span>
);

export function CompanyDocuments({ onFile, reload }: { onFile: Array<{ kind: string }>; reload: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const toast = useToast();
  const uploadError = useUploadError();
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const have = new Set(onFile.map((d) => d.kind));

  const upload = async (kind: CompanyDocumentKind, file: File) => {
    setBusy(kind); setErr('');
    try {
      await api.uploadCompanyDocument(file, kind);
      toast.success(t('kyb.uploaded'));
      await reload();
    } catch (e) { setErr(uploadError(e)); } finally { setBusy(''); }
  };

  return (
    <section className="panel p-6 space-y-3">
      <h3 className="text-lg">{t('kyb.documentsTitle')}</h3>
      <div className="hr-gold !mx-0" />
      <p className="text-cream-dim text-sm">{t('kyb.documentsHint')}</p>
      <div className="space-y-3">
        {KINDS.map((k) => (
          <div key={k} className="flex flex-wrap items-center gap-3">
            <span className="text-cream text-sm min-w-[14rem] flex-1">{t('kyb.doc.' + k)}</span>
            <FileButton busy={busy === k} onFile={(f) => upload(k, f)} label={have.has(k) ? t('kyc.replaceFile') : t('kyc.chooseFile')} />
            {have.has(k) && <OnFile text={t('kyc.documentOnFile')} />}
          </div>
        ))}
      </div>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </section>
  );
}

const EMPTY: KybPersonInput = {
  isOwner: true, isDirector: false, sharePct: null, legalName: '', dateOfBirth: '', nationality: '', documentType: 'passport', documentNumber: '',
};

export function OwnersAndDirectors({ people, declared, reload }: { people: KybPerson[]; declared: boolean; reload: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const toast = useToast();
  const uploadError = useUploadError();
  const [editing, setEditing] = useState<KybPersonInput | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const shares = people.filter((p) => p.isOwner).reduce((s, p) => s + Number(p.sharePct ?? 0), 0);

  const run = async (label: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(label); setErr('');
    try { await fn(); if (done) toast.success(done); await reload(); return true; }
    catch (e: any) { setErr(label.startsWith('doc-') ? uploadError(e) : e?.message ?? t('kyc.submitFailed')); return false; }
    finally { setBusy(''); }
  };

  const save = async () => {
    if (!editing) return;
    const p = { ...editing, sharePct: editing.isOwner ? Number(editing.sharePct) : null, documentNumber: editing.documentNumber || undefined };
    if (await run('save', () => api.saveKybPerson(p), t('kyb.saved'))) setEditing(null);
  };

  const roles = (p: KybPerson) => [
    p.isOwner ? `${t('kyb.owner')} ${t('kyb.sharePct', { pct: Number(p.sharePct).toLocaleString() })}` : null,
    p.isDirector ? t('kyb.director') : null,
  ].filter(Boolean).join(' · ');

  return (
    <section className="panel p-6 space-y-4">
      <h3 className="text-lg">{t('kyb.peopleTitle')}</h3>
      <div className="hr-gold !mx-0" />
      <p className="text-cream-dim text-sm">{t('kyb.peopleHint')}</p>

      {people.map((p) => (
        <div key={p.id} className="rounded-xl border border-ink-600 p-3 space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-cream">{p.legalName}</p>
              <p className="text-cream-dim text-xs">{roles(p)} · {p.nationality} · {p.dateOfBirth}</p>
            </div>
            <div className="flex gap-2">
              <button className="btn text-xs inline-flex items-center gap-1" disabled={!!busy}
                onClick={() => setEditing({ ...p, documentNumber: '' })}><Pencil size={12} />{t('kyb.edit')}</button>
              <button className="btn text-xs inline-flex items-center gap-1 hover:text-red-300 hover:border-red-400" disabled={!!busy}
                onClick={() => run('del-' + p.id, () => api.deleteKybPerson(p.id))}>
                {busy === 'del-' + p.id ? <Spinner size={11} /> : <Trash2 size={12} />}{t('kyb.remove')}
              </button>
            </div>
          </div>
          {/* An ID card's machine-readable lines are on its back: both sides. */}
          <div className="flex flex-wrap items-center gap-3">
            {(p.documentType === 'national_id' ? (['front', 'back'] as const) : (['front'] as const)).map((side) => {
              const on = side === 'back' ? p.documentBackOnFile : p.documentOnFile;
              const what = p.documentType === 'national_id' ? t(side === 'back' ? 'kyc.sideBack' : 'kyc.sideFront') : t('kyc.sidePassport');
              return (
                <span key={side} className="inline-flex flex-wrap items-center gap-2">
                  <FileButton busy={busy === `doc-${p.id}-${side}`} label={`${what} · ${on ? t('kyc.replaceFile') : t('kyc.chooseFile')}`}
                    onFile={(f) => run(`doc-${p.id}-${side}`, () => api.uploadKybPersonDocument(p.id, f, side), t('kyb.uploaded'))} />
                  {on && <OnFile text={t('kyc.documentOnFile')} />}
                </span>
              );
            })}
          </div>
        </div>
      ))}

      {editing ? (
        <div className="rounded-xl border border-gold/40 p-3 space-y-3">
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={editing.isOwner}
              onChange={(e) => setEditing({ ...editing, isOwner: e.target.checked })} />{t('kyb.owner')}</label>
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={editing.isDirector}
              onChange={(e) => setEditing({ ...editing, isDirector: e.target.checked })} />{t('kyb.director')}</label>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block text-sm"><span className="label block mb-1.5">{t('kyc.legalName')}</span>
              <input className="field w-full" value={editing.legalName} onChange={(e) => setEditing({ ...editing, legalName: e.target.value })} /></label>
            {editing.isOwner && (
              <label className="block text-sm"><span className="label block mb-1.5">{t('kyb.share')}</span>
                <input className="field w-full" inputMode="decimal" value={editing.sharePct ?? ''}
                  onChange={(e) => setEditing({ ...editing, sharePct: e.target.value === '' ? null : (e.target.value as any) })} /></label>
            )}
            <label className="block text-sm"><span className="label block mb-1.5">{t('kyc.dateOfBirth')}</span>
              <input className="field w-full" type="date" value={editing.dateOfBirth} onChange={(e) => setEditing({ ...editing, dateOfBirth: e.target.value })} /></label>
            <label className="block text-sm"><span className="label block mb-1.5">{t('kyb.nationality')}</span>
              <input className="field w-full" maxLength={2} placeholder="SN" value={editing.nationality}
                onChange={(e) => setEditing({ ...editing, nationality: e.target.value.toUpperCase() })} /></label>
            <div className="text-sm"><span className="label block mb-1.5">{t('kyc.documentType')}</span>
              <div className="grid grid-cols-2 gap-2">
                {(['passport', 'national_id'] as const).map((d) => (
                  <button key={d} type="button" onClick={() => setEditing({ ...editing, documentType: d })}
                    className={editing.documentType === d ? 'btn-gold text-sm' : 'btn text-sm'}>{t('kyc.doc.' + d)}</button>
                ))}
              </div>
            </div>
            <label className="block text-sm"><span className="label block mb-1.5">{t('kyc.documentNumber')}</span>
              <input className="field w-full" value={editing.documentNumber ?? ''} onChange={(e) => setEditing({ ...editing, documentNumber: e.target.value })} /></label>
          </div>
          <div className="flex gap-2">
            <button className="btn-gold text-sm" disabled={!!busy || editing.legalName.trim().length < 2 || editing.nationality.length !== 2 || !editing.dateOfBirth
              || (!editing.isOwner && !editing.isDirector) || (editing.isOwner && !(Number(editing.sharePct) > 0))} onClick={save}>
              {busy === 'save' ? <Spinner size={13} /> : t('kyb.save')}
            </button>
            <button className="btn text-sm" onClick={() => { setEditing(null); setErr(''); }}>{t('kyb.cancel')}</button>
          </div>
        </div>
      ) : (
        <button className="btn text-sm inline-flex items-center gap-1.5" onClick={() => setEditing({ ...EMPTY })}>
          <Plus size={14} />{t('kyb.addPerson')}
        </button>
      )}

      {people.some((p) => p.isOwner) && <p className="text-cream-dim text-xs">{t('kyb.totalShares', { pct: shares.toLocaleString() })}</p>}
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={declared} disabled={busy === 'declare'}
          onChange={(e) => run('declare', () => api.declareOwners(e.target.checked))} />
        <span>{t('kyb.declaration')}</span>
      </label>
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </section>
  );
}
