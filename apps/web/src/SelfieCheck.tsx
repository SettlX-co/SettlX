import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, CheckCircle2, RefreshCw } from 'lucide-react';
import { api } from './api';
import { Spinner } from './components/Loading';

/**
 * The applicant's half of the selfie check: take one photo per instruction.
 *
 * Everything that decides the check happens on the server, which picked the
 * order of the instructions and measures each photo itself. This component
 * only shows the camera, says what to do, and photographs the moment.
 *
 * The preview is mirrored, because a mirror is what people expect to see.
 * The photos are NOT: they are taken from the camera's own image, which is
 * what the server's left and right are defined against.
 */

type Challenge = 'straight' | 'turn_left' | 'turn_right';
type Phase =
  | { name: 'idle' }
  | { name: 'running'; step: number; count: number; challenges: Challenge[] }
  | { name: 'uploading' }
  | { name: 'passed' }
  | { name: 'retry'; message: string };

const COUNTDOWN = 3;

export function SelfieCheck({ onPassed }: { onPassed: () => void }) {
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });

  const stopCamera = () => {
    stream.current?.getTracks().forEach((tr) => tr.stop());
    stream.current = null;
  };
  useEffect(() => stopCamera, []);

  const capture = (): Promise<Blob> => new Promise((resolve, reject) => {
    const v = video.current;
    if (!v || !v.videoWidth) { reject(new Error('camera not ready')); return; }
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d')!.drawImage(v, 0, 0);
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('capture failed'))), 'image/jpeg', 0.9);
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const run = async () => {
    let session: { sessionId: string; challenges: Challenge[] };
    try {
      session = await api.startLiveness();
    } catch (e: any) {
      setPhase({ name: 'retry', message: e?.body?.code === 'DOCUMENT_REQUIRED' ? t('selfie.documentFirst') : e?.message ?? t('selfie.failed') });
      return;
    }
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
      });
    } catch {
      setPhase({ name: 'retry', message: t('selfie.noCamera') });
      return;
    }
    // The <video> mounts with the running phase; give it the stream once it exists.
    setPhase({ name: 'running', step: 0, count: COUNTDOWN, challenges: session.challenges });
    await sleep(50);
    if (video.current) {
      video.current.srcObject = stream.current;
      await video.current.play().catch(() => undefined);
    }
    await sleep(800);

    const photos: Blob[] = [];
    try {
      for (let i = 0; i < session.challenges.length; i++) {
        for (let n = COUNTDOWN; n > 0; n--) {
          setPhase({ name: 'running', step: i, count: n, challenges: session.challenges });
          await sleep(1000);
        }
        photos.push(await capture());
      }
    } catch {
      stopCamera();
      setPhase({ name: 'retry', message: t('selfie.failed') });
      return;
    }
    stopCamera();
    setPhase({ name: 'uploading' });
    try {
      const r = await api.completeLiveness(session.sessionId, photos);
      if (r.passed) { setPhase({ name: 'passed' }); onPassed(); }
      else setPhase({ name: 'retry', message: t('selfie.retry.' + (r.retry ?? 'not_confirmed')) });
    } catch (e: any) {
      setPhase({
        name: 'retry',
        message: e?.body?.code === 'LIVENESS_SESSION_INVALID' ? t('selfie.expired') : e?.message ?? t('selfie.failed'),
      });
    }
  };

  if (phase.name === 'passed') {
    return (
      <p className="text-emerald-700 dark:text-emerald-300 text-sm inline-flex items-center gap-1">
        <CheckCircle2 size={14} />{t('selfie.done')}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {phase.name === 'running' && (
        <div className="space-y-2">
          <div className="relative w-full max-w-md aspect-video rounded overflow-hidden bg-black">
            <video ref={video} muted playsInline className="w-full h-full object-cover" style={{ transform: 'scaleX(-1)' }} />
            <div className="absolute inset-x-0 bottom-0 p-3 bg-black/60 text-center">
              <p className="text-white text-base font-medium">{t('selfie.step.' + phase.challenges[phase.step])}</p>
              <p className="text-white/80 text-sm">
                {t('selfie.progress', { step: phase.step + 1, total: phase.challenges.length })} · {phase.count}
              </p>
            </div>
          </div>
        </div>
      )}
      {phase.name === 'uploading' && (
        <p className="text-cream-dim text-sm inline-flex items-center gap-2"><Spinner size={13} />{t('selfie.checking')}</p>
      )}
      {phase.name === 'retry' && <p className="text-red-600 dark:text-red-400 text-sm">{phase.message}</p>}
      {(phase.name === 'idle' || phase.name === 'retry') && (
        <button onClick={run} className="btn inline-flex items-center gap-2 w-fit text-sm">
          {phase.name === 'retry' ? <RefreshCw size={14} /> : <Camera size={14} />}
          {phase.name === 'retry' ? t('selfie.tryAgain') : t('selfie.start')}
        </button>
      )}
    </div>
  );
}
