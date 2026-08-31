import { useEffect, useState } from 'react';
import { api } from './api';
import { useTranslation } from 'react-i18next';
import { useToast } from './toast';
import { Spinner } from './components/Loading';
import { StatusPill } from './components/StatusPill';
import { ShieldCheck } from 'lucide-react';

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
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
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

const tone = (s: string) => (s === 'APPROVED' ? 'ok' : s === 'REJECTED' ? 'bad' : 'warn');

export function KycQueue({ readOnly = false }: { readOnly?: boolean }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [rows, setRows] = useState<Submission[] | null>(null);
  const [filter, setFilter] = useState<'PENDING' | 'ALL'>('PENDING');
  const [busy, setBusy] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});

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
            <StatusPill label={r.status} tone={tone(r.status) as any} />
          </div>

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
          ) : (
            <p className="text-cream-dim text-sm">
              {t('kycQueue.decidedBy', { who: r.reviewedBy ?? '—' })}
              {r.reviewNote ? ` — ${r.reviewNote}` : ''}
            </p>
          )}
        </section>
      ))}
    </div>
  );
}
