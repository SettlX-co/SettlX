import { useEffect, useState } from 'react';
import { Modal } from './components/Modal';
import { api } from './api';
import { useTranslation } from 'react-i18next';
import { useToast } from './toast';
import { Spinner } from './components/Loading';
import { StatusPill, type PillTone } from './components/StatusPill';
import { ShieldCheck, Eye, Trash2 } from 'lucide-react';

/**
 * Operator review of identity submissions.
 *
 * Delubac reaches this page and can READ it — the custodian seeing who it is
 * holding funds for is the point — but it decides nothing, so `readOnly` hides
 * every control. A button that can only ever return 403 is worse than no
 * button: it implies an authority the account does not have.
 */
type Submission = {
  id: string;
  userId: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ERASED';
  tier: number;
  legalName?: string | null;
  companyName?: string | null;
  registrationNumber?: string | null;
  countryCode?: string | null;
  documentType?: string | null;
  reviewNote?: string | null;
  reviewedBy?: string | null;
  documentOnFile?: boolean;
  submittedAt: string;
};

// Named for the pill's own palette. This mapped to 'ok'/'bad'/'warn', which
// StatusPill has no classes for, so every status rendered uncoloured.
const tone = (s: string): PillTone =>
  s === 'APPROVED' ? 'emerald' : s === 'REJECTED' ? 'red' : s === 'ERASED' ? 'neutral' : 'gold';

export function KycQueue({ readOnly = false }: { readOnly?: boolean }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [rows, setRows] = useState<Submission[] | null>(null);
  const [filter, setFilter] = useState<'PENDING' | 'ALL'>('PENDING');
  const [busy, setBusy] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [viewing, setViewing] = useState<Submission | null>(null);
  const [erasing, setErasing] = useState<Submission | null>(null);

  const load = () =>
    api.listKyc(filter === 'PENDING' ? 'PENDING' : undefined)
      .then((r) => setRows(r as Submission[]))
      .catch(() => setRows([]));
  useEffect(() => { load(); }, [filter]);

  const decide = async (row: Submission, decision: 'APPROVE' | 'REJECT') => {
    const note = (notes[row.id] ?? '').trim();
    // Mirrors the server rule rather than trusting it: a rejection with no
    // reason leaves the applicant nothing to act on.
    if (decision === 'REJECT' && !note) {
      toast.error(t('kycQueue.reasonRequired'));
      return;
    }
    setBusy(row.id + decision);
    try {
      await api.decideKyc(row.id, decision, note || undefined);
      toast.success(t(decision === 'APPROVE' ? 'kycQueue.approved' : 'kycQueue.rejected'));
      await load();
    } catch (e: any) {
      toast.error(e?.message ?? t('kycQueue.failed'));
    } finally { setBusy(''); }
  };

  if (!rows) return <div className="panel p-6"><Spinner size={16} /></div>;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl inline-flex items-center gap-2">
          <ShieldCheck size={18} className="text-gold" />{t('kycQueue.title')}
        </h2>
        <div className="flex gap-2">
          {(['PENDING', 'ALL'] as const).map((f) => (
            <button key={f} onClick={() => setFilter(f)}
              className={filter === f ? 'btn-gold text-sm' : 'btn text-sm'}>
              {t('kycQueue.filter.' + f)}
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 && (
        <section className="panel p-6">
          <p className="text-cream-dim/60 text-sm">{t('kycQueue.empty')}</p>
        </section>
      )}

      {rows.map((r) => (
        <section key={r.id} className="panel p-6 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-cream text-lg">{r.companyName || r.legalName || r.userId.slice(0, 8)}</div>
              <div className="text-cream-dim text-sm mt-0.5">
                {r.legalName}
                {r.countryCode ? ` · ${r.countryCode}` : ''}
                {r.registrationNumber ? ` · ${r.registrationNumber}` : ''}
              </div>
              <div className="text-cream-dim/60 text-xs mt-1">
                {t('kycQueue.doc.' + (r.documentType ?? 'passport'))}
                {' · '}
                {r.documentOnFile ? t('kycQueue.documentOnFile') : t('kycQueue.noDocument')}
                {' · '}
                {new Date(r.submittedAt).toLocaleString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')}
              </div>
            </div>
            <StatusPill label={r.status} tone={tone(r.status)} />
          </div>

          {/* SettlX only: Delubac reads the queue but has no use for the
              passport itself, and the server refuses it the scan. */}
          {!readOnly && r.status !== 'ERASED' && (
            <div className="flex flex-wrap gap-2">
              {r.documentOnFile && (
                <button onClick={() => setViewing(r)} className="btn text-sm inline-flex items-center gap-1.5">
                  <Eye size={14} aria-hidden="true" />{t('kycQueue.viewDocument')}
                </button>
              )}
              <button onClick={() => setErasing(r)}
                className="btn text-sm inline-flex items-center gap-1.5 text-cream-dim hover:text-red-300 hover:border-red-400">
                <Trash2 size={14} aria-hidden="true" />{t('kycQueue.erase')}
              </button>
            </div>
          )}

          {r.status === 'PENDING' && !readOnly ? (
            <div className="space-y-2">
              <textarea className="field w-full text-sm" rows={2}
                placeholder={t('kycQueue.notePlaceholder')}
                value={notes[r.id] ?? ''}
                onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value }))} />
              <div className="flex gap-2">
                <button disabled={!!busy} onClick={() => decide(r, 'APPROVE')} className="btn-gold text-sm">
                  {busy === r.id + 'APPROVE' ? <Spinner size={13} /> : t('kycQueue.approve')}
                </button>
                <button disabled={!!busy} onClick={() => decide(r, 'REJECT')}
                  className="btn text-sm border-red-500/40 hover:border-red-400 hover:text-red-300">
                  {busy === r.id + 'REJECT' ? <Spinner size={13} /> : t('kycQueue.reject')}
                </button>
              </div>
            </div>
          ) : r.status === 'PENDING' ? (
            <p className="text-cream-dim/60 text-sm">{t('kycQueue.awaitingSettlx')}</p>
          ) : r.status === 'ERASED' ? (
            <p className="text-cream-dim text-sm">{t('kycQueue.erasedNote')}</p>
          ) : (
            <p className="text-cream-dim text-sm">
              {t('kycQueue.decidedBy', { who: r.reviewedBy ?? '—' })}
              {r.reviewNote ? ` — ${r.reviewNote}` : ''}
            </p>
          )}
        </section>
      ))}

      {viewing && <DocumentViewer submission={viewing} onClose={() => setViewing(null)} />}
      {erasing && (
        <EraseDialog
          submission={erasing}
          onClose={() => setErasing(null)}
          onErased={async () => { setErasing(null); await load(); }}
        />
      )}
    </div>
  );
}

/**
 * The applicant's ID scan, shown from memory.
 *
 * The bytes live in an object URL for as long as the dialog is open and are
 * released when it closes. Nothing offers to save the file: a reviewer needs
 * to look at it, not to keep a copy outside the platform.
 */
function DocumentViewer({ submission, onClose }: { submission: Submission; onClose: () => void }) {
  const { t } = useTranslation();
  const [state, setState] = useState<{ url: string; type: string } | { error: string } | null>(null);

  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    api.kycDocument(submission.id)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setState({ url, type: blob.type });
      })
      .catch((e: any) => {
        if (cancelled) return;
        const code = e?.body?.code;
        setState({
          error: code === 'DOCUMENT_INTEGRITY' ? t('kycQueue.documentIntegrity')
            : code === 'NO_DOCUMENT' ? t('kycQueue.noDocument')
              : e?.message ?? t('kycQueue.documentFailed'),
        });
      });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [submission.id]);

  const title = submission.companyName || submission.legalName || submission.userId.slice(0, 8);

  return (
    <Modal onClose={onClose} maxWidth="max-w-4xl">
      <div className="space-y-3">
        <div>
          <h3 className="text-cream text-lg">{t('kycQueue.documentTitle', { name: title })}</h3>
          <p className="text-cream-dim/70 text-xs mt-0.5">{t('kycQueue.documentLogged')}</p>
        </div>
        {!state && <div className="py-16 flex justify-center"><Spinner size={18} /></div>}
        {state && 'error' in state && (
          <p className="text-red-600 dark:text-red-400 text-sm py-6">{state.error}</p>
        )}
        {state && 'url' in state && (
          state.type === 'application/pdf'
            ? <iframe src={state.url} title={t('kycQueue.documentTitle', { name: title })}
                className="w-full h-[70vh] rounded border border-ink-600 bg-white" />
            : <img src={state.url} alt={t('kycQueue.documentTitle', { name: title })}
                className="max-h-[70vh] w-auto mx-auto rounded border border-ink-600" />
        )}
      </div>
    </Modal>
  );
}

/**
 * Erasing someone's identity data. A reason is required, because the reason
 * is what the audit log will have to show for it later.
 */
function EraseDialog({ submission, onClose, onErased }: {
  submission: Submission; onClose: () => void; onErased: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const title = submission.companyName || submission.legalName || submission.userId.slice(0, 8);

  const erase = async () => {
    if (!reason.trim()) { setErr(t('kycQueue.eraseReasonRequired')); return; }
    setBusy(true); setErr('');
    try {
      await api.eraseKyc(submission.id, reason.trim());
      toast.success(t('kycQueue.erased'));
      await onErased();
    } catch (e: any) {
      setErr(e?.body?.code === 'DOCUMENT_NOT_DELETABLE' ? t('kycQueue.notDeletable') : e?.message ?? t('kycQueue.eraseFailed'));
    } finally { setBusy(false); }
  };

  return (
    <Modal onClose={onClose}>
      <div className="space-y-3">
        <h3 className="text-cream text-lg">{t('kycQueue.eraseTitle', { name: title })}</h3>
        <p className="text-cream-dim text-sm leading-relaxed">{t('kycQueue.eraseBody')}</p>
        <label className="block">
          <span className="label">{t('kycQueue.eraseReason')}</span>
          <textarea id="kyc-erase-reason" className="field w-full text-sm mt-1" rows={2}
            value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-sm">{t('kycQueue.cancel')}</button>
          <button disabled={busy} onClick={erase}
            className="btn text-sm border-red-500/40 text-red-600 dark:text-red-300 hover:border-red-400">
            {busy ? <Spinner size={13} /> : t('kycQueue.eraseConfirm')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
