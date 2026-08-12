import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { Mission, ControllerProfile } from './api';
import { useTranslation } from 'react-i18next';
import { StatusPill, missionStatusTone, missionStatusLabel } from './components/StatusPill';
import { ArrowLeft, Star, Anchor, PackageCheck, ClipboardCheck, Wand2, X } from 'lucide-react';
import { Spinner, CardSkeleton, Skeleton } from './components/Loading';
import { PromptDialog } from './components/Modal';
import { Checkbox } from './components/Checkbox';
import { PageHeader } from './components/PageHeader';
import { useSession } from './session';
import { useOnboarding } from './useOnboarding';
import { usePolling } from './usePolling';

/**
 * Controller ("contrôleur") interface — mobile-first.
 * On-site flow: open mission → verify LC + delivery note + container contents
 * → photograph → submit. Payment lands on the controller's wallet on submit.
 */
export function Control() {
  const { t } = useTranslation();
  const { session } = useSession();
  const onboardingKey = session?.userId ? `settlx.onboarding.control.${session.userId}` : null;
  const { show: showOnboarding, dismiss: dismissOnboarding } = useOnboarding(onboardingKey);
  const [profile, setProfile] = useState<ControllerProfile | null>(null);
  const [missions, setMissions] = useState<Mission[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    try {
      const [p, ms] = await Promise.all([api.controllerMe().catch(() => null), api.missionsMine()]);
      setProfile(p);
      setMissions(ms);
    } catch (e: any) { setErr(e.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);
  usePolling(load, 30_000);

  const open = missions.find((m) => m.id === openId) ?? null;
  const earned = missions.filter((m) => m.status === 'PAID')
    .reduce((s, m) => s + Number(m.feeAmount ?? 0), 0);

  return (
    <div className="max-w-xl mx-auto">
      <PageHeader title={t('control.title')} />
      <div className="space-y-6">
      {showOnboarding && (
        <section className="panel p-5 border-gold/30 relative">
          <button onClick={dismissOnboarding} aria-label={t('common.close')}
            className="icon-btn absolute top-3 right-3"><X size={14} /></button>
          <div className="flex items-start gap-3 pr-8">
            <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
              <Wand2 size={16} />
            </span>
            <div>
              <h3 className="text-cream font-medium">{t('control.onboardingTitle')}</h3>
              <p className="text-cream-dim text-sm mt-1">{t('control.onboardingBody')}</p>
            </div>
          </div>
        </section>
      )}
      {/* profile strip */}
      <section className="panel p-5">
        {loading && !profile ? (
          <div className="space-y-3">
            <div className="flex justify-end"><Skeleton className="h-4 w-14" /></div>
            <div className="grid grid-cols-3 gap-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="flex flex-col items-center gap-1.5">
                  <Skeleton className="h-5 w-10" />
                  <Skeleton className="h-2.5 w-14" />
                </div>
              ))}
            </div>
            <Skeleton className="h-3 w-48 mx-auto" />
          </div>
        ) : profile && (
          <>
            <div className="flex items-center justify-end mb-1">
              <span className="text-gold text-sm inline-flex items-center gap-1">
                <Star size={14} className="fill-gold" /> {Number(profile.rating).toFixed(2)}
              </span>
            </div>
            <div className="mt-3 grid grid-cols-3 gap-3 text-center">
              <Stat label={t('control.missions')} value={String(profile.missionsCompleted)} />
              <Stat label={t('control.trust')} value={`${profile.trustScore}/100`} />
              <Stat label={t('control.earned')} value={`${earned.toFixed(0)} USDC`} />
            </div>
            <p className="text-cream-dim/70 text-xs mt-3">
              {t('control.ports')}: {profile.homePorts.join(', ') || '—'} · {t('control.products')}: {profile.productTypes.join(', ') || '—'}
            </p>
          </>
        )}
      </section>

      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}

      {!open && (
        <section className="space-y-3">
          <h3 className="label">{t('control.myMissions')}</h3>
          {loading && missions.length === 0 && (
            <>
              <CardSkeleton /><CardSkeleton /><CardSkeleton />
            </>
          )}
          {!loading && missions.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-10 text-cream-dim/60">
              <PackageCheck size={28} strokeWidth={1.5} />
              <p className="text-sm">{t('control.noMissions')}</p>
            </div>
          )}
          {[...missions].sort((a, b) => Number(b.status === 'ASSIGNED') - Number(a.status === 'ASSIGNED')).map((m) => {
            const needsResponse = m.status === 'ASSIGNED';
            return (
            <button key={m.id} onClick={() => setOpenId(m.id)}
              className={`flex items-start gap-3 p-4 w-full text-left rounded-2xl transition-all duration-200 ${
                needsResponse
                  ? 'bg-gold/[0.06] border-2 border-gold/50 hover:border-gold/70'
                  : 'bg-ink-900/40 border border-ink-600/60 hover:border-gold/30 hover:shadow-md'
              }`}
              style={needsResponse ? { boxShadow: 'var(--shadow-gold)' } : undefined}>
              <span className="w-11 h-11 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                <ClipboardCheck size={17} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-cream-dim">{m.deal?.reference}</span>
                  <StatusPill label={missionStatusLabel(t, m.status)} tone={missionStatusTone(m.status)} />
                </div>
                <div className="mt-1.5 text-cream text-sm truncate">
                  {m.deal?.assetDescription || m.deal?.productType || '—'}
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-cream-dim">
                  <span className="inline-flex items-center gap-1 truncate"><Anchor size={12} className="shrink-0" /> {m.deal?.destinationPort ?? '—'} · {t('control.milestone')} {m.milestone?.seq}: {m.milestone?.title}</span>
                  <span className="text-cream shrink-0">{Number(m.feeAmount ?? 0).toFixed(0)} USDC</span>
                </div>
              </div>
            </button>
            );
          })}
        </section>
      )}

      {open && <MissionDetail mission={open} onBack={() => { setOpenId(null); load(); }} onChanged={load} />}
      </div>
    </div>
  );
}

function MissionDetail({ mission, onBack, onChanged }: {
  mission: Mission; onBack: () => void; onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [checks, setChecks] = useState({
    lcVerified: mission.lcVerified,
    deliveryNoteVerified: mission.deliveryNoteVerified,
    contentsMatch: mission.contentsMatch,
  });
  const [notes, setNotes] = useState(mission.notes ?? '');
  const [buyerRating, setBuyerRating] = useState(mission.buyerRating ?? 0);
  const [sellerRating, setSellerRating] = useState(mission.sellerRating ?? 0);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [result, setResult] = useState<{ paidTxHash?: string; explorer?: string; paymentError?: string } | null>(null);
  const [declining, setDeclining] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const editable = mission.status === 'ASSIGNED' || mission.status === 'ACCEPTED';
  const allChecked = checks.lcVerified && checks.deliveryNoteVerified && checks.contentsMatch;
  const canSubmit = editable && allChecked && mission.photos.length > 0 && !busy;

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const stepValid = { 1: allChecked, 2: mission.photos.length > 0, 3: true } as const;
  const stepTitleKey = { 1: 'control.stepChecklistTitle', 2: 'control.stepPhotosTitle', 3: 'control.stepReviewTitle' } as const;
  const stepHintKey = { 1: 'control.stepChecklistHint', 2: 'control.stepPhotosHint', 3: 'control.stepReviewHint' } as const;

  const accept = async () => {
    setBusy('accept'); setErr('');
    try { await api.acceptMission(mission.id); onChanged(); }
    catch (e: any) { setErr(e.message); }
    finally { setBusy(''); }
  };

  const decline = async (reason: string) => {
    setBusy('decline'); setErr('');
    try { await api.declineMission(mission.id, reason); onBack(); }
    catch (e: any) { setErr(e.message); }
    finally { setBusy(''); setDeclining(false); }
  };

  // Best-effort device position; missions proceed without it if denied.
  const getGeo = () => new Promise<{ lat: number; lng: number } | undefined>((resolve) => {
    if (!navigator.geolocation) return resolve(undefined);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => resolve(undefined),
      { timeout: 4000, maximumAge: 60000 },
    );
  });

  const onPhotos = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy('photo'); setErr('');
    try {
      const geo = await getGeo();
      for (const f of Array.from(files)) await api.uploadMissionPhoto(mission.id, f, geo);
      onChanged();
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(''); }
  };

  const submit = async () => {
    setBusy('submit'); setErr('');
    try {
      const r = await api.submitMission(mission.id, {
        ...checks, notes,
        ...(buyerRating > 0 ? { buyerRating } : {}),
        ...(sellerRating > 0 ? { sellerRating } : {}),
      });
      setResult(r);
      onChanged();
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(''); }
  };

  return (
    <section className="panel p-5 space-y-5">
      <div className="flex items-center justify-between">
        <button onClick={onBack} className="text-cream-dim hover:text-cream text-sm inline-flex items-center gap-1">
          <ArrowLeft size={14} /> {t('common.back')}
        </button>
        <StatusPill label={missionStatusLabel(t, mission.status)} tone={missionStatusTone(mission.status)} />
      </div>

      <div>
        <p className="font-mono text-xs text-cream-dim">{mission.deal?.reference}</p>
        <h3 className="text-xl mt-1">{mission.deal?.assetDescription || mission.deal?.productType || '—'}</h3>
        <p className="text-cream-dim text-sm mt-1 inline-flex items-center gap-1">
          <Anchor size={12} /> {mission.deal?.destinationPort ?? '—'} · {mission.deal?.totalAmount} {mission.deal?.payoutCurrency}
          {mission.deal?.lcMode ? ` · ${t('control.lcDeal')}` : ''}
        </p>
        <p className="text-cream-dim text-sm">
          {t('control.milestone')} {mission.milestone?.seq}: {mission.milestone?.title} ({mission.milestone?.pct}%)
        </p>
        <p className="text-cream text-sm mt-1">{t('control.fee')}: {Number(mission.feeAmount ?? 0).toFixed(0)} USDC</p>
      </div>

      {mission.status === 'ASSIGNED' && (
        <div className="flex gap-2">
          <button onClick={accept} disabled={!!busy} className="btn-gold flex-1">
            {busy === 'accept' ? <Spinner size={13} /> : t('control.acceptMission')}
          </button>
          <button onClick={() => setDeclining(true)} disabled={!!busy}
            className="btn border-red-500/40 hover:border-red-400 hover:text-red-300">
            {busy === 'decline' ? <Spinner size={13} /> : t('control.declineMission')}
          </button>
        </div>
      )}

      {editable ? (
        <>
          {/* --- wizard progress --- */}
          <div>
            <div className="flex items-center justify-between text-xs text-cream-dim mb-1.5">
              <span>{t('control.stepOf', { n: step, total: 3 })}</span>
              <span>{Math.round((step / 3) * 100)}%</span>
            </div>
            <div className="w-full bg-ink-600 h-2 rounded-full overflow-hidden">
              <div className="h-full bg-gold rounded-full transition-all duration-300 ease-out" style={{ width: `${(step / 3) * 100}%` }} />
            </div>
          </div>

          <div className="border border-ink-600 rounded-2xl p-5 sm:p-6">
            <h4 className="text-lg font-semibold text-cream">{t(stepTitleKey[step])}</h4>
            <p className="text-cream-dim text-sm mt-1 mb-4">{t(stepHintKey[step])}</p>

            {step === 1 && (
              <div className="space-y-2">
                <Check label={t('control.lcRespected')} checked={checks.lcVerified}
                  onChange={(v) => setChecks({ ...checks, lcVerified: v })} />
                <Check label={t('control.deliveryNoteOk')} checked={checks.deliveryNoteVerified}
                  onChange={(v) => setChecks({ ...checks, deliveryNoteVerified: v })} />
                <Check label={t('control.contentsMatch')} checked={checks.contentsMatch}
                  onChange={(v) => setChecks({ ...checks, contentsMatch: v })} />
              </div>
            )}

            {step === 2 && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h5 className="label">{t('control.photos')} ({mission.photos.length})</h5>
                  <button onClick={() => fileRef.current?.click()} disabled={!!busy}
                    className="text-gold hover:text-gold-soft text-sm">
                    {busy === 'photo' ? t('control.uploading') : `+ ${t('control.addPhoto')}`}
                  </button>
                </div>
                <input ref={fileRef} type="file" accept="image/*" capture="environment" multiple
                  className="hidden" onChange={(e) => { onPhotos(e.target.files); e.currentTarget.value = ''; }} />
                {mission.photos.length === 0 && (
                  <p className="text-cream-dim/60 text-sm">{t('control.noPhotos')}</p>
                )}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {mission.photos.map((p) => (
                    <a key={p.id} href={api.missionPhotoUrl(mission.id, p.id)} target="_blank" rel="noreferrer"
                      className="block">
                      <img src={api.missionPhotoUrl(mission.id, p.id)} alt={p.filename}
                        className="w-full h-24 object-cover rounded-md border border-ink-600" />
                    </a>
                  ))}
                </div>
              </div>
            )}

            {step === 3 && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <h5 className="label">{t('control.rateParties')}</h5>
                  <div className="flex items-center justify-between panel !p-3">
                    <span className="text-sm text-cream">{t('control.rateBuyer')}</span>
                    <StarPicker value={buyerRating} onChange={setBuyerRating} />
                  </div>
                  <div className="flex items-center justify-between panel !p-3">
                    <span className="text-sm text-cream">{t('control.rateSeller')}</span>
                    <StarPicker value={sellerRating} onChange={setSellerRating} />
                  </div>
                </div>
                <div>
                  <h5 className="label mb-2">{t('control.notes')}</h5>
                  <textarea className="field w-full min-h-20" value={notes}
                    placeholder={t('control.notesPlaceholder')}
                    onChange={(e) => setNotes(e.target.value)} />
                </div>
              </div>
            )}

            <div className="flex items-center justify-between pt-5 mt-5 border-t border-ink-600">
              {step > 1 ? (
                <button onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}
                  className="bg-ink-700/60 text-cream hover:bg-ink-700 rounded-full px-5 py-2 text-sm font-medium transition-colors">
                  {t('common.back')}
                </button>
              ) : <span />}
              {step < 3 ? (
                <button onClick={() => setStep((s) => (s + 1) as 1 | 2 | 3)} disabled={!stepValid[step]}
                  className="btn-gold rounded-full px-6">
                  {t('control.continue')}
                </button>
              ) : (
                <button onClick={submit} disabled={!canSubmit} className="btn-gold rounded-full px-6">
                  {busy === 'submit' ? t('control.submitting') : t('control.validate')}
                </button>
              )}
            </div>
          </div>
          {step === 1 && !allChecked && <p className="text-cream-dim/70 text-xs text-center">{t('control.allChecksRequired')}</p>}
          {step === 2 && mission.photos.length === 0 && <p className="text-cream-dim/70 text-xs text-center">{t('control.photoRequired')}</p>}
        </>
      ) : (
        <div className="space-y-5">
          {/* --- read-only recap once the mission is no longer editable --- */}
          <div className="space-y-2">
            <h4 className="label">{t('control.checklist')}</h4>
            <Check label={t('control.lcRespected')} checked={checks.lcVerified} disabled onChange={() => {}} />
            <Check label={t('control.deliveryNoteOk')} checked={checks.deliveryNoteVerified} disabled onChange={() => {}} />
            <Check label={t('control.contentsMatch')} checked={checks.contentsMatch} disabled onChange={() => {}} />
          </div>
          <div>
            <h4 className="label mb-2">{t('control.photos')} ({mission.photos.length})</h4>
            {mission.photos.length === 0 ? (
              <p className="text-cream-dim/60 text-sm">{t('control.noPhotos')}</p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {mission.photos.map((p) => (
                  <a key={p.id} href={api.missionPhotoUrl(mission.id, p.id)} target="_blank" rel="noreferrer" className="block">
                    <img src={api.missionPhotoUrl(mission.id, p.id)} alt={p.filename}
                      className="w-full h-24 object-cover rounded-md border border-ink-600" />
                  </a>
                ))}
              </div>
            )}
          </div>
          {notes && (
            <div>
              <h4 className="label mb-1">{t('control.notes')}</h4>
              <p className="text-cream-dim text-sm whitespace-pre-wrap">{notes}</p>
            </div>
          )}
        </div>
      )}

      {(result?.paidTxHash || mission.paidTxHash) && (
        <div className="rounded-md border border-emerald-600/40 dark:border-emerald-400/30 p-3 text-sm">
          <p className="text-emerald-700 dark:text-emerald-300">{t('control.paid')} · {Number(mission.feeAmount ?? 0).toFixed(0)} USDC</p>
          <a className="text-gold hover:text-gold-soft text-xs break-all"
            href={result?.explorer ?? `https://stellar.expert/explorer/testnet/tx/${mission.paidTxHash}`}
            target="_blank" rel="noreferrer">
            {result?.paidTxHash ?? mission.paidTxHash}
          </a>
        </div>
      )}
      {result?.paymentError && <p className="text-red-600 dark:text-red-400 text-sm">{t('control.paymentError')}: {result.paymentError}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}

      {declining && (
        <PromptDialog
          title={t('control.declineMission')}
          hint={t('control.declineReason')}
          confirmLabel={t('control.declineMission')}
          busy={busy === 'decline'}
          onSubmit={decline}
          onCancel={() => setDeclining(false)}
        />
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-cream text-lg">{value}</div>
      <div className="label mt-0.5">{label}</div>
    </div>
  );
}

function StarPicker({ value, disabled, onChange }: {
  value: number; disabled?: boolean; onChange: (v: number) => void;
}) {
  return (
    <div className="flex items-center gap-1">
      {[1, 2, 3, 4, 5].map((n) => (
        <button key={n} type="button" disabled={disabled}
          onClick={() => onChange(n === value ? 0 : n)}
          className={disabled ? 'cursor-default' : 'cursor-pointer'}
          aria-label={`${n} star${n > 1 ? 's' : ''}`}>
          <Star size={16} className={n <= value ? 'fill-gold text-gold' : 'text-cream-dim/40'} />
        </button>
      ))}
    </div>
  );
}

function Check({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <div className={`panel !p-3 ${disabled ? 'opacity-70' : ''}`}>
      <Checkbox checked={checked} disabled={disabled} onChange={onChange} label={label} />
    </div>
  );
}

