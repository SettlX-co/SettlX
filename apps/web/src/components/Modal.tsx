import type { ReactNode } from 'react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { Spinner } from './Loading';

// Same overlay/panel shape already used ad hoc in Deals.tsx and DealDetail.tsx
// (invite-seller modal, document-generation modal) — factored out so new
// dialogs don't hand-roll `fixed inset-0 bg-black/60 ...` again, and so
// destructive actions and free-text prompts stop using native
// window.prompt()/window.confirm() (unstyled, blocking, breaks the app's look).
// Always renders a visible close X — closing via backdrop click alone isn't
// discoverable, especially on touch where there's no hover to hint at it.
export function Modal({ onClose, children, maxWidth = 'max-w-md' }: { onClose: () => void; children: ReactNode; maxWidth?: string }) {
  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 px-6 animate-fade-up" onClick={onClose}>
      <div className={`relative panel shadow-[var(--shadow-lg)] p-6 w-full ${maxWidth} space-y-4`} onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} className="icon-btn absolute top-3 right-3" aria-label="Close" title="Close">
          <X size={16} />
        </button>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title, message, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel,
}: {
  title: string; message: string; confirmLabel: string; cancelLabel: string;
  danger?: boolean; busy?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <Modal onClose={onCancel}>
      <h3 className="text-lg">{title}</h3>
      <p className="text-cream-dim text-sm">{message}</p>
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onCancel} className="text-cream-dim hover:text-cream text-sm px-2">{cancelLabel}</button>
        <button
          onClick={onConfirm}
          disabled={busy}
          className={danger ? 'btn border-red-600/50 text-red-700 dark:border-red-500/40 dark:text-red-300 hover:border-red-500' : 'btn-gold'}
        >
          {busy ? <Spinner size={14} /> : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

/** Replaces window.prompt(): a small modal with a textarea, used for reasons/notes. */
export function PromptDialog({
  title, hint, placeholder, confirmLabel, busy, onSubmit, onCancel,
}: {
  title: string; hint?: string; placeholder?: string; confirmLabel: string;
  busy?: boolean; onSubmit: (value: string) => void; onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState('');
  return (
    <Modal onClose={onCancel}>
      <h3 className="text-lg">{title}</h3>
      {hint && <p className="text-cream-dim text-sm">{hint}</p>}
      <textarea autoFocus className="field w-full min-h-24" placeholder={placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onCancel} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
        <button onClick={() => onSubmit(value)} disabled={busy} className="btn-gold">
          {busy ? <Spinner size={14} /> : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
