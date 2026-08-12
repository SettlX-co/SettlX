// Convention (was previously an unwritten, page-by-page choice — see the
// round-2 UX audit): use a toast for a transient, already-completed action
// the user can just note and move on from (cosigned, refreshed, invited,
// removed). Use inline red text under the form for anything that blocks the
// user from proceeding — a rejected submission, a validation failure — since
// that needs to stay visible next to the field/button it explains, not
// disappear after 5 seconds.
import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCircle2, XCircle, X } from 'lucide-react';

type ToastKind = 'success' | 'error';
type ToastEntry = { id: number; kind: ToastKind; message: string };

const ToastCtx = createContext<{ push: (kind: ToastKind, message: string) => void } | null>(null);

const KIND_CLASS: Record<ToastKind, string> = {
  success: 'border-emerald-600/50 dark:border-emerald-400/40 text-emerald-700 dark:text-emerald-300',
  error: 'border-red-600/50 dark:border-red-500/40 text-red-700 dark:text-red-300',
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const push = useCallback((kind: ToastKind, message: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, message }]);
    setTimeout(() => dismiss(id), 5000);
  }, [dismiss]);

  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div className="fixed top-4 right-4 z-[100] w-full max-w-sm space-y-2 pointer-events-none">
        {toasts.map((t) => (
          <div key={t.id}
            className={`pointer-events-auto panel px-4 py-3 flex items-start gap-2.5 text-sm animate-[toast-in_.2s_ease-out] ${KIND_CLASS[t.kind]}`}>
            {t.kind === 'success' ? <CheckCircle2 size={16} className="flex-shrink-0 mt-0.5" /> : <XCircle size={16} className="flex-shrink-0 mt-0.5" />}
            <span className="flex-1 text-cream">{t.message}</span>
            <button onClick={() => dismiss(t.id)} className="icon-btn -mr-1 -mt-1 flex-shrink-0" aria-label="Dismiss"><X size={14} /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error('useToast() must be used within <ToastProvider>');
  return {
    success: (message: string) => ctx.push('success', message),
    error: (message: string) => ctx.push('error', message),
  };
}
