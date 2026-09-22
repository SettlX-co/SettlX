import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { Spinner } from './Loading';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Same overlay/panel shape already used ad hoc in Deals.tsx and DealDetail.tsx
// (invite-seller modal, document-generation modal) — factored out so new
// dialogs don't hand-roll `fixed inset-0 bg-black/60 ...` again, and so
// destructive actions and free-text prompts stop using native
// window.prompt()/window.confirm() (unstyled, blocking, breaks the app's look).
// Always renders a visible close X — closing via backdrop click alone isn't
// discoverable, especially on touch where there's no hover to hint at it.
//
// Portaled to document.body rather than rendered in place: a `fixed`
// element's containing block becomes its nearest ancestor with a
// transform/filter/backdrop-filter, not the viewport — App.tsx's sticky
// header uses `backdrop-blur-md`, so any modal opened from a control that
// lives inside that header (e.g. the language switcher) was being
// positioned and clipped against the ~60px header bar instead of centered
// on the screen. Portaling guarantees `fixed inset-0` always means the
// actual viewport, no matter where in the tree the trigger sits.
export function Modal({ onClose, children, maxWidth = 'max-w-md' }: { onClose: () => void; children: ReactNode; maxWidth?: string }) {
  const panelRef = useRef<HTMLDivElement>(null);

  // Keyboard users get trapped in the page behind the overlay without this:
  // Escape closes like every native dialog, Tab/Shift+Tab stay inside the
  // panel instead of walking back out into the (visually hidden) page, and
  // focus returns to whatever opened the modal once it's gone.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const focusable = () => panel ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) : [];
    (focusable()[0] ?? panel)?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [onClose]);

  return createPortal(
    // `data-portal-layer` marks this subtree as "inside the UI, outside the
    // DOM". Menus that dismiss on outside-click test `ref.contains(target)`,
    // and a portaled modal is never contained by the trigger's menu — so a
    // click on this overlay read as "outside", closed the menu, unmounted the
    // trigger and took this modal with it before the click could land. That is
    // what stopped the language switcher working once it moved inside the
    // profile menu. Dismissal handlers skip anything carrying this attribute.
    <div data-portal-layer className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 px-6 animate-fade-up" onClick={onClose}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className={`relative modal-surface p-6 w-full ${maxWidth} space-y-4 outline-none`}
        onClick={(e) => e.stopPropagation()}
      >
        <button onClick={onClose} className="icon-btn absolute top-3 right-3" aria-label="Close" title="Close">
          <X size={16} />
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  title, message, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel,
  children, confirmDisabled,
}: {
  title: string; message: string; confirmLabel: string; cancelLabel: string;
  danger?: boolean; busy?: boolean; onConfirm: () => void; onCancel: () => void;
  /**
   * Anything the confirmation itself needs to collect -- a password, an
   * alternative way to prove who is asking. Rendered between the message and
   * the buttons, so a dialog that costs a factor does not need its own
   * copy of this component.
   */
  children?: ReactNode;
  confirmDisabled?: boolean;
}) {
  return (
    <Modal onClose={onCancel}>
      <h3 className="text-lg">{title}</h3>
      <p className="text-cream-dim text-sm">{message}</p>
      {children}
      <div className="flex justify-end gap-3 pt-2">
        <button onClick={onCancel} className="text-cream-dim hover:text-cream text-sm px-2">{cancelLabel}</button>
        <button
          onClick={onConfirm}
          disabled={busy || confirmDisabled}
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
