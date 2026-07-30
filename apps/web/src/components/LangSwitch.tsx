import { useEffect, useRef, useState } from 'react';
import { Globe, Check } from 'lucide-react';

const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'Français' },
];

/**
 * Replaces the native <select> for language — a native dropdown's option list
 * is rendered by the OS/browser, not by us, so it can't follow the app's
 * dark/light theme (it stayed light-on-white even in dark mode on most
 * platforms). This is a small custom button + panel, themed like every other
 * popover in the app (`.panel` shape), closes on outside click or Escape.
 */
export function LangSwitch({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = LANGS.find((l) => l.code === value) ?? LANGS[0];

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 text-cream-dim hover:text-cream transition-colors text-xs px-2 py-1 rounded-md border border-ink-600 hover:border-gold/40"
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <Globe size={13} />
        {current.code.toUpperCase()}
      </button>
      {open && (
        <div className="absolute right-0 mt-2 w-36 panel !rounded-lg p-1 z-40 animate-fade-up" role="listbox">
          {LANGS.map((l) => (
            <button
              key={l.code}
              role="option"
              aria-selected={l.code === value}
              onClick={() => { onChange(l.code); setOpen(false); }}
              className={`w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-md text-sm text-left transition-colors ${
                l.code === value ? 'text-gold bg-gold/10' : 'text-cream-dim hover:text-cream hover:bg-ink-700/60'
              }`}
            >
              {l.label}
              {l.code === value && <Check size={13} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
