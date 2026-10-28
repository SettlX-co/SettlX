import { useEffect, useState } from 'react';
import { Modal } from './components/Modal';
import { api, type CompanyDocumentKind } from './api';
import { useTranslation } from 'react-i18next';
import { useToast } from './toast';
import { Spinner } from './components/Loading';
import { StatusPill, type PillTone } from './components/StatusPill';
import { ShieldCheck, Eye, Trash2, RefreshCw } from 'lucide-react';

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
  documentBackOnFile?: boolean;
  documentCheck?: DocumentCheck | null;
  sanctionsCheck?: SanctionsCheck | null;
  selfieOnFile?: boolean;
  livenessCheck?: LivenessCheck | null;
  submittedAt: string;
  // Know your business; see deal-engine kyc/kyb.ts and kyc/registry.ts.
  companyCountry?: string | null;
  lei?: string | null;
  registryCheck?: RegistryCheck | null;
  companyDocuments?: Array<{ kind: CompanyDocumentKind; uploadedAt: string }>;
  people?: Person[];
  ownersDeclaredAt?: string | null;
  missing?: string[];
};

type Person = {
  id: string; isOwner: boolean; isDirector: boolean; sharePct: number | null;
  legalName: string | null; dateOfBirth: string | null; nationality: string | null; documentType: string | null;
  documentOnFile: boolean; documentBackOnFile: boolean; documentCheck: DocumentCheck | null;
};

type RegistryCheck =
  | { state: 'running'; startedAt: string }
  | {
      state: 'done'; checkedAt: string; source: 'GLEIF' | 'SIRENE' | 'COMPANIES_HOUSE' | null; found: boolean;
      reason?: 'not_found' | 'lookup_failed' | 'no_identifier';
      officialName?: string | null; status?: 'active' | 'inactive' | 'unknown'; registrationNumber?: string | null;
      lei?: string | null; incorporatedOn?: string | null; address?: string | null;
      name?: 'match' | 'partial' | 'mismatch'; number?: 'match' | 'mismatch' | 'unknown';
    };

/** The server's rule (registryUnconfirmed in server.ts): approving past it needs a note. */
const registryConfirmed = (c: RegistryCheck | null | undefined) =>
  !!c && c.state === 'done' && c.found && c.status !== 'inactive' && c.name === 'match' && c.number !== 'mismatch';

/** The selfie check; see deal-engine kyc/face/. */
type LivenessCheck = {
  state: 'done'; checkedAt: string;
  verdict: 'passed' | 'failed';
  sameFace: boolean; sameFaceDistance: number | null;
  document: 'match' | 'uncertain' | 'no_match' | 'no_document_face';
  documentDistance: number | null;
  steps: Array<{ challenge: string; faces: number; yaw: number | null; met: boolean }>;
};

/** Screening against the official lists; see deal-engine kyc/sanctions/. */
type SanctionsCheck = {
  state: 'done'; screenedAt: string;
  status: 'clear' | 'review' | 'unavailable';
  hits: Array<{
    source: string; ref: string; listedName: string; screenedName: string; score: number; programme: string;
    birthYear: 'match' | 'differs' | 'unknown'; nationality: 'match' | 'differs' | 'unknown'; discounted: boolean;
  }>;
  lists: Array<{ source: string; fetchedAt: string | null; stale: boolean }>;
  /** Politically exposed persons; never part of `status`. */
  pep?: { status: 'clear' | 'review' | 'unavailable'; hits: SanctionsCheck['hits']; fetchedAt: string | null; stale: boolean };
};

type Agreement = 'match' | 'partial' | 'mismatch' | 'not_given' | 'not_on_document';
/** What the server read off the document; see deal-engine kyc/document-check.ts. */
type DocumentCheck =
  | { state: 'running'; startedAt: string }
  | { state: 'error'; at: string; reason: string }
  | {
      state: 'done'; checkedAt: string;
      verdict: 'consistent' | 'needs_attention' | 'unreadable';
      side: 'front' | 'back' | null;
      mrz: null | {
        format: string; valid: boolean; checkDigitsValid: boolean; corrections: number;
        lastName: string | null; firstName: string | null; birthDate: string | null;
        expirationDate: string | null; nationality: string | null; issuingState: string | null;
      };
      comparison: null | {
        name: Agreement; dateOfBirth: Agreement; documentNumber: Agreement;
        country: Agreement; documentType: Agreement; expiry: 'valid' | 'expired' | 'unknown';
      };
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
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const [erasing, setErasing] = useState<Submission | null>(null);
  const [lists, setLists] = useState<{ ready: boolean; lists: Array<{ source: string; fetchedAt: string | null; lastError: string | null }> } | null>(null);
  const [pep, setPep] = useState<Awaited<ReturnType<typeof api.pepStatus>> | null>(null);
  useEffect(() => {
    api.sanctionsLists().then(setLists).catch(() => setLists(null));
    api.pepStatus().then(setPep).catch(() => setPep(null));
  }, []);
  const nameOf = (r: Submission) => r.companyName || r.legalName || r.userId.slice(0, 8);

  const load = () =>
    api.listKyc(filter === 'PENDING' ? 'PENDING' : undefined)
      .then((r) => setRows(r as Submission[]))
      .catch(() => setRows([]));
  useEffect(() => { load(); }, [filter]);

  // A check takes seconds; while any is running, look again shortly so the
  // result appears without a manual refresh.
  const anyRunning = !!rows?.some((r) => r.documentCheck?.state === 'running' || r.registryCheck?.state === 'running'
    || r.people?.some((p) => p.documentCheck?.state === 'running'));
  useEffect(() => {
    if (!anyRunning) return;
    const id = setTimeout(load, 4000);
    return () => clearTimeout(id);
  }, [anyRunning, rows]);

  const recheck = async (row: Submission) => {
    setBusy(row.id + 'CHECK');
    try {
      await api.runKycCheck(row.id);
      toast.success(t('kycQueue.check.rerunStarted'));
      await load();
    } catch (e: any) {
      toast.error(e?.message ?? t('kycQueue.check.rerunFailed'));
    } finally { setBusy(''); }
  };

  const decide = async (row: Submission, decision: 'APPROVE' | 'REJECT') => {
    const note = (notes[row.id] ?? '').trim();
    // Mirrors the server rule rather than trusting it: a rejection with no
    // reason leaves the applicant nothing to act on.
    if (decision === 'REJECT' && !note) {
      toast.error(t('kycQueue.reasonRequired'));
      return;
    }
    // Same rules as the server: an incomplete company file cannot be approved;
    // approving past a possible sanctions or PEP match, an unscreened
    // applicant, or a company no registry confirmed needs the reason written down.
    if (decision === 'APPROVE') {
      const refusal = row.missing?.length ? t('kycQueue.kyb.incomplete', { items: row.missing.map((m) => t('kyb.missing.' + m)).join(', ') })
        : note ? null
        : row.sanctionsCheck?.status !== 'clear' ? t('kycQueue.sanctions.reasonRequired')
        : row.sanctionsCheck?.pep?.status !== 'clear' ? t('kycQueue.pep.reasonRequired')
        : !registryConfirmed(row.registryCheck) ? t('kycQueue.kyb.registryReasonRequired')
        : null;
      if (refusal) { toast.error(refusal); return; }
    }
    setBusy(row.id + decision);
    try {
      await api.decideKyc(row.id, decision, note || undefined);
      toast.success(t(decision === 'APPROVE' ? 'kycQueue.approved' : 'kycQueue.rejected'));
      await load();
    } catch (e: any) {
      const code = e?.body?.code;
      toast.error(code === 'SANCTIONS_UNRESOLVED' ? t('kycQueue.sanctions.reasonRequired')
        : code === 'PEP_UNRESOLVED' ? t('kycQueue.pep.reasonRequired')
        : code === 'REGISTRY_UNCONFIRMED' ? t('kycQueue.kyb.registryReasonRequired')
        : code === 'KYB_INCOMPLETE' ? t('kycQueue.kyb.incomplete', { items: (e.body.missing ?? []).map((m: string) => t('kyb.missing.' + m)).join(', ') })
        : e?.message ?? t('kycQueue.failed'));
    } finally { setBusy(''); }
  };

  const recheckRegistry = async (row: Submission) => {
    setBusy(row.id + 'REGISTRY');
    try { await api.recheckRegistry(row.id); await load(); }
    catch (e: any) { toast.error(e?.message ?? t('kycQueue.failed')); }
    finally { setBusy(''); }
  };

  const recheckPerson = async (p: Person) => {
    setBusy(p.id + 'CHECK');
    try { await api.recheckKybPerson(p.id); toast.success(t('kycQueue.check.rerunStarted')); await load(); }
    catch (e: any) { toast.error(e?.message ?? t('kycQueue.check.rerunFailed')); }
    finally { setBusy(''); }
  };

  const rescreen = async (row: Submission) => {
    setBusy(row.id + 'SCREEN');
    try {
      await api.screenKyc(row.id);
      await load();
    } catch (e: any) {
      toast.error(e?.message ?? t('kycQueue.sanctions.screenFailed'));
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

      {lists && (
        <p className="text-cream-dim/70 text-xs">
          {lists.ready
            ? t('kycQueue.sanctions.listsAsOf', {
                lists: lists.lists.map((l) => `${l.source} ${l.fetchedAt ? new Date(l.fetchedAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB') : '—'}`).join(' · '),
              })
            : t('kycQueue.sanctions.listsNotReady')}
        </p>
      )}
      {pep && (
        <p className="text-cream-dim/70 text-xs">
          {!pep.enabled ? t('kycQueue.pep.disabled')
            : pep.ready ? t('kycQueue.pep.dataAsOf', {
                date: pep.fetchedAt ? new Date(pep.fetchedAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB') : '—',
                count: pep.entries.toLocaleString(),
              })
            : t('kycQueue.pep.notReady')}
          {pep.ready && pep.stale && <span className="text-red-600 dark:text-red-400"> · {t('kycQueue.sanctions.stale')}</span>}
        </p>
      )}

      {rows.length === 0 && (
        <section className="panel p-6">
          <p className="text-cream-dim/60 text-sm">{t('kycQueue.empty')}</p>
        </section>
      )}

      {rows.map((r) => (
        <section key={r.id} className="panel p-6 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-cream text-lg">{nameOf(r)}</div>
              <div className="text-cream-dim text-sm mt-0.5">
                {r.registrationNumber ? `${r.registrationNumber}` : ''}
                {r.companyCountry ? ` · ${r.companyCountry}` : ''}
                {r.lei ? ` · LEI ${r.lei}` : ''}
              </div>
              <div className="text-cream-dim text-sm">
                {t('kycQueue.kyb.applicant', { name: r.legalName ?? '—' })}
                {r.countryCode ? ` · ${r.countryCode}` : ''}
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

          {r.status !== 'ERASED' && !!r.missing?.length && (
            <p className="text-sm text-gold">{t('kycQueue.kyb.incomplete', { items: r.missing.map((m) => t('kyb.missing.' + m)).join(', ') })}</p>
          )}
          {r.status !== 'ERASED' && (
            <CompanySummary row={r} readOnly={readOnly} busy={busy === r.id + 'REGISTRY'}
              onRecheck={() => recheckRegistry(r)}
              onView={(kind) => setViewing({ title: `${nameOf(r)} · ${t('kyb.doc.' + kind)}`, load: () => api.kybCompanyDocument(r.id, kind) })} />
          )}
          {r.status !== 'ERASED' && (
            <PeopleSummary people={r.people ?? []} readOnly={readOnly} busy={busy}
              onRecheck={recheckPerson}
              onView={(p, side) => setViewing({ title: `${p.legalName ?? ''} · ${t(side === 'back' ? 'kycQueue.viewBack' : 'kycQueue.viewDocument')}`, load: () => api.kybPersonDocument(p.id, side) })} />
          )}
          {r.status !== 'ERASED' && r.documentCheck && <CheckSummary check={r.documentCheck} />}
          {r.status !== 'ERASED' && <LivenessSummary check={r.livenessCheck ?? null} />}
          {r.status !== 'ERASED' && (
            <SanctionsSummary check={r.sanctionsCheck ?? null}
              onRescreen={readOnly ? undefined : () => rescreen(r)} busy={busy === r.id + 'SCREEN'} />
          )}
          {r.status !== 'ERASED' && <PepSummary check={r.sanctionsCheck?.pep ?? null} />}

          {/* SettlX only: Delubac reads the queue but has no use for the
              passport itself, and the server refuses it the scan. */}
          {!readOnly && r.status !== 'ERASED' && (
            <div className="flex flex-wrap gap-2">
              {r.documentOnFile && (
                <button onClick={() => setViewing({ title: nameOf(r), load: () => api.kycDocument(r.id, 'front') })} className="btn text-sm inline-flex items-center gap-1.5">
                  <Eye size={14} aria-hidden="true" />
                  {r.documentBackOnFile ? t('kycQueue.viewFront') : t('kycQueue.viewDocument')}
                </button>
              )}
              {r.documentBackOnFile && (
                <button onClick={() => setViewing({ title: nameOf(r), load: () => api.kycDocument(r.id, 'back') })} className="btn text-sm inline-flex items-center gap-1.5">
                  <Eye size={14} aria-hidden="true" />{t('kycQueue.viewBack')}
                </button>
              )}
              {r.selfieOnFile && (
                <button onClick={() => setViewing({ title: nameOf(r), load: () => api.kycDocument(r.id, 'selfie') })} className="btn text-sm inline-flex items-center gap-1.5">
                  <Eye size={14} aria-hidden="true" />{t('kycQueue.viewSelfie')}
                </button>
              )}
              {(r.documentOnFile || r.documentBackOnFile) && (
                <button disabled={!!busy || r.documentCheck?.state === 'running'} onClick={() => recheck(r)}
                  className="btn text-sm inline-flex items-center gap-1.5">
                  {busy === r.id + 'CHECK' ? <Spinner size={13} /> : <RefreshCw size={14} aria-hidden="true" />}
                  {t('kycQueue.check.rerun')}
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

      {viewing && <DocumentViewer viewing={viewing} onClose={() => setViewing(null)} />}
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

const AGREEMENT_TONE: Record<Agreement, PillTone> = {
  match: 'emerald', partial: 'gold', mismatch: 'red', not_given: 'neutral', not_on_document: 'neutral',
};

/** YYMMDD as printed in the MRZ, shown as DD/MM/YY: the century is not on the document. */
const mrzDate = (d: string | null) => (d && /^\d{6}$/.test(d) ? `${d.slice(4, 6)}/${d.slice(2, 4)}/${d.slice(0, 2)}` : '—');

/**
 * The server's reading of the document, for the reviewer. It points at what
 * to look at; it never decides. A reviewer still opens the scan.
 */
function CheckSummary({ check }: { check: DocumentCheck }) {
  const { t } = useTranslation();
  if (check.state === 'running') {
    return <p className="text-cream-dim text-sm inline-flex items-center gap-2"><Spinner size={13} />{t('kycQueue.check.running')}</p>;
  }
  if (check.state === 'error') {
    return <p className="text-red-600 dark:text-red-400 text-sm">{t('kycQueue.check.error')}</p>;
  }
  const verdictTone: PillTone = check.verdict === 'consistent' ? 'emerald' : check.verdict === 'needs_attention' ? 'gold' : 'neutral';
  const c = check.comparison;
  return (
    <div className="rounded border border-ink-600 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">{t('kycQueue.check.title')}</span>
        <StatusPill label={t('kycQueue.check.verdict.' + check.verdict)} tone={verdictTone} />
        {check.mrz && (
          <span className="text-cream-dim text-xs">
            {check.mrz.checkDigitsValid ? t('kycQueue.check.checkDigitsOk') : t('kycQueue.check.checkDigitsFailed')}
            {check.side ? ` · ${t('kycQueue.check.readFrom.' + check.side)}` : ''}
          </span>
        )}
      </div>
      {check.mrz && (
        <p className="text-cream-dim text-xs">
          {t('kycQueue.check.readOnDocument', {
            name: [check.mrz.firstName, check.mrz.lastName].filter(Boolean).join(' ') || '—',
            dob: mrzDate(check.mrz.birthDate),
            expiry: mrzDate(check.mrz.expirationDate),
          })}
        </p>
      )}
      {c && (
        <div className="flex flex-wrap gap-1.5">
          {(['name', 'dateOfBirth', 'documentNumber', 'country', 'documentType'] as const).map((f) => (
            <StatusPill key={f}
              label={`${t('kycQueue.check.field.' + f)}: ${t('kycQueue.check.agreement.' + c[f])}`}
              tone={AGREEMENT_TONE[c[f]]} />
          ))}
          <StatusPill
            label={`${t('kycQueue.check.field.expiry')}: ${t('kycQueue.check.expiry.' + c.expiry)}`}
            tone={c.expiry === 'valid' ? 'emerald' : c.expiry === 'expired' ? 'red' : 'neutral'} />
        </div>
      )}
      {check.verdict === 'unreadable' && <p className="text-cream-dim text-xs">{t('kycQueue.check.unreadableHint')}</p>}
    </div>
  );
}

const MATCH_TONE: Record<LivenessCheck['document'], PillTone> = {
  match: 'emerald', uncertain: 'gold', no_match: 'red', no_document_face: 'neutral',
};

/**
 * The selfie check, for the reviewer: whether a live person did the turns,
 * and how close their face is to the document's. Open both photos to judge.
 */
function LivenessSummary({ check }: { check: LivenessCheck | null }) {
  const { t } = useTranslation();
  return (
    <div className="rounded border border-ink-600 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">{t('kycQueue.liveness.title')}</span>
        {!check
          ? <StatusPill label={t('kycQueue.liveness.notDone')} tone="gold" />
          : <>
              <StatusPill label={t('kycQueue.liveness.verdict.' + check.verdict)} tone={check.verdict === 'passed' ? 'emerald' : 'red'} />
              <StatusPill label={t('kycQueue.liveness.document.' + check.document)} tone={MATCH_TONE[check.document]} />
            </>}
      </div>
      {check && (
        <p className="text-cream-dim text-xs">
          {t('kycQueue.liveness.detail', {
            steps: check.steps.filter((s) => s.met).length, total: check.steps.length,
            same: check.sameFaceDistance ?? '—', doc: check.documentDistance ?? '—',
          })}
        </p>
      )}
    </div>
  );
}

const LIST_TONE: Record<SanctionsCheck['status'], PillTone> = { clear: 'emerald', review: 'red', unavailable: 'gold' };

/**
 * The sanctions screen, for the reviewer. Every match is shown, discounted
 * ones included, so the reviewer can disagree with a discount.
 */
function SanctionsSummary({ check, onRescreen, busy }: {
  check: SanctionsCheck | null; onRescreen?: () => void; busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="rounded border border-ink-600 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">{t('kycQueue.sanctions.title')}</span>
        {check
          ? <StatusPill label={t('kycQueue.sanctions.status.' + check.status)} tone={LIST_TONE[check.status]} />
          : <StatusPill label={t('kycQueue.sanctions.notScreened')} tone="gold" />}
        {check?.lists.some((l) => l.stale) && (
          <span className="text-xs text-red-600 dark:text-red-400">{t('kycQueue.sanctions.stale')}</span>
        )}
        {onRescreen && (
          <button disabled={busy} onClick={onRescreen} className="ml-auto text-xs text-gold hover:underline inline-flex items-center gap-1">
            {busy ? <Spinner size={11} /> : <RefreshCw size={12} aria-hidden="true" />}{t('kycQueue.sanctions.rescreen')}
          </button>
        )}
      </div>
      {check && <HitList hits={check.hits} />}
      {check?.status === 'review' && <p className="text-cream-dim text-xs">{t('kycQueue.sanctions.reviewHint')}</p>}
    </div>
  );
}

/** Every match, discounted ones included, so the reviewer can disagree with a discount. */
function HitList({ hits }: { hits: SanctionsCheck['hits'] }) {
  const { t } = useTranslation();
  if (!hits.length) return null;
  return (
    <ul className="space-y-1.5">
      {hits.map((h) => (
        <li key={h.ref} className={`text-xs leading-relaxed ${h.discounted ? 'text-cream-dim/60' : 'text-cream'}`}>
          <span className="font-mono">{h.ref}</span>
          {' · '}<b>{h.listedName}</b>
          {' · '}{t('kycQueue.sanctions.similarity', { pct: Math.round(h.score * 100) })}
          {h.programme ? ` · ${h.programme}` : ''}
          {' · '}{t('kycQueue.sanctions.birthYear.' + h.birthYear)}
          {' · '}{t('kycQueue.sanctions.nationality.' + h.nationality)}
          {h.screenedName ? ` · ${t('kycQueue.sanctions.against', { name: h.screenedName })}` : ''}
          {h.discounted && <> {' · '}<i>{t('kycQueue.sanctions.discounted')}</i></>}
        </li>
      ))}
    </ul>
  );
}

/**
 * The PEP screen. A match is someone to look at more closely, never a refusal:
 * the reviewer records who it is and why the business is acceptable.
 */
function PepSummary({ check }: { check: NonNullable<SanctionsCheck['pep']> | null }) {
  const { t } = useTranslation();
  return (
    <div className="rounded border border-ink-600 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">{t('kycQueue.pep.title')}</span>
        {check
          ? <StatusPill label={t('kycQueue.pep.status.' + check.status)} tone={check.status === 'clear' ? 'emerald' : 'gold'} />
          : <StatusPill label={t('kycQueue.sanctions.notScreened')} tone="gold" />}
        {check?.stale && <span className="text-xs text-red-600 dark:text-red-400">{t('kycQueue.sanctions.stale')}</span>}
      </div>
      {check && <HitList hits={check.hits} />}
      {check?.status === 'review' && <p className="text-cream-dim text-xs">{t('kycQueue.pep.reviewHint')}</p>}
    </div>
  );
}

const AGREE_TONE: Record<string, PillTone> = { match: 'emerald', partial: 'gold', mismatch: 'red', unknown: 'neutral' };

/** The company: what a free registry says about it, and its documents. */
function CompanySummary({ row, readOnly, busy, onRecheck, onView }: {
  row: Submission; readOnly: boolean; busy: boolean; onRecheck: () => void; onView: (kind: CompanyDocumentKind) => void;
}) {
  const { t } = useTranslation();
  const c = row.registryCheck;
  return (
    <div className="rounded border border-ink-600 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">{t('kycQueue.kyb.registry')}</span>
        {!c ? <StatusPill label={t('kycQueue.kyb.notChecked')} tone="gold" />
          : c.state === 'running' ? <span className="text-cream-dim text-xs inline-flex items-center gap-1"><Spinner size={11} />{t('kycQueue.kyb.checking')}</span>
          : c.found ? <>
              <StatusPill label={t('kycQueue.kyb.foundIn', { source: t('kycQueue.kyb.source.' + c.source) })} tone="emerald" />
              <StatusPill label={t('kycQueue.kyb.companyStatus.' + (c.status ?? 'unknown'))} tone={c.status === 'active' ? 'emerald' : c.status === 'inactive' ? 'red' : 'neutral'} />
              <StatusPill label={`${t('kycQueue.kyb.name')}: ${t('kycQueue.kyb.agree.' + c.name)}`} tone={AGREE_TONE[c.name ?? 'unknown']} />
              <StatusPill label={`${t('kycQueue.kyb.number')}: ${t('kycQueue.kyb.agree.' + c.number)}`} tone={AGREE_TONE[c.number ?? 'unknown']} />
            </>
          : <StatusPill label={t('kycQueue.kyb.reason.' + (c.reason ?? 'not_found'))} tone="gold" />}
        {!readOnly && (
          <button disabled={busy} onClick={onRecheck} className="ml-auto text-xs text-gold hover:underline inline-flex items-center gap-1">
            {busy ? <Spinner size={11} /> : <RefreshCw size={12} aria-hidden="true" />}{t('kycQueue.kyb.recheck')}
          </button>
        )}
      </div>
      {c?.state === 'done' && c.found && (
        <p className="text-cream-dim text-xs">
          {[c.officialName, c.registrationNumber, c.lei ? `LEI ${c.lei}` : null, c.incorporatedOn, c.address].filter(Boolean).join(' · ')}
        </p>
      )}
      {c?.state === 'done' && !c.found && <p className="text-cream-dim text-xs">{t('kycQueue.kyb.readExtract')}</p>}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="label">{t('kyb.documentsTitle')}</span>
        {(row.companyDocuments ?? []).length === 0 && <span className="text-cream-dim text-xs">{t('kycQueue.kyb.noDocuments')}</span>}
        {(row.companyDocuments ?? []).map((d) => readOnly
          ? <StatusPill key={d.kind} label={t('kyb.doc.' + d.kind)} tone="neutral" />
          : (
            <button key={d.kind} onClick={() => onView(d.kind)} className="btn text-xs inline-flex items-center gap-1.5">
              <Eye size={12} aria-hidden="true" />{t('kyb.doc.' + d.kind)}
            </button>
          ))}
      </div>
      <p className="text-cream-dim text-xs">{row.ownersDeclaredAt ? t('kycQueue.kyb.declared') : t('kycQueue.kyb.notDeclared')}</p>
    </div>
  );
}

/** The owners and directors, each with what was read off their document. */
function PeopleSummary({ people, readOnly, busy, onRecheck, onView }: {
  people: Person[]; readOnly: boolean; busy: string; onRecheck: (p: Person) => void; onView: (p: Person, side: 'front' | 'back') => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="rounded border border-ink-600 p-3 space-y-3">
      <span className="label">{t('kyb.peopleTitle')}</span>
      {!people.length && <p className="text-cream-dim text-xs">{t('kycQueue.kyb.noPeople')}</p>}
      {people.map((p) => (
        <div key={p.id} className="space-y-1.5 border-t border-ink-600/60 pt-2 first-of-type:border-0 first-of-type:pt-0">
          <p className="text-sm text-cream">
            {p.legalName}
            <span className="text-cream-dim text-xs">
              {' · '}{[p.isOwner ? `${t('kyb.owner')} ${t('kyb.sharePct', { pct: p.sharePct })}` : null, p.isDirector ? t('kyb.director') : null].filter(Boolean).join(' · ')}
              {` · ${p.nationality ?? '—'} · ${p.dateOfBirth ?? '—'}`}
            </span>
          </p>
          {p.documentCheck ? <CheckSummary check={p.documentCheck} /> : <p className="text-cream-dim text-xs">{t('kycQueue.noDocument')}</p>}
          {!readOnly && (p.documentOnFile || p.documentBackOnFile) && (
            <div className="flex flex-wrap gap-2">
              {p.documentOnFile && (
                <button onClick={() => onView(p, 'front')} className="btn text-xs inline-flex items-center gap-1.5">
                  <Eye size={12} aria-hidden="true" />{p.documentBackOnFile ? t('kycQueue.viewFront') : t('kycQueue.viewDocument')}
                </button>
              )}
              {p.documentBackOnFile && (
                <button onClick={() => onView(p, 'back')} className="btn text-xs inline-flex items-center gap-1.5">
                  <Eye size={12} aria-hidden="true" />{t('kycQueue.viewBack')}
                </button>
              )}
              <button disabled={!!busy || p.documentCheck?.state === 'running'} onClick={() => onRecheck(p)} className="btn text-xs inline-flex items-center gap-1.5">
                {busy === p.id + 'CHECK' ? <Spinner size={11} /> : <RefreshCw size={12} aria-hidden="true" />}{t('kycQueue.check.rerun')}
              </button>
            </div>
          )}
        </div>
      ))}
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
type Viewing = { title: string; load: () => Promise<Blob> };

function DocumentViewer({ viewing, onClose }: { viewing: Viewing; onClose: () => void }) {
  const { t } = useTranslation();
  const [state, setState] = useState<{ url: string; type: string } | { error: string } | null>(null);

  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    viewing.load()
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
  }, [viewing]);

  const title = viewing.title;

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
