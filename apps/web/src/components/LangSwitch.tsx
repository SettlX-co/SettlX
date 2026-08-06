import { useTranslation } from 'react-i18next';
import { Globe, Check } from 'lucide-react';
import { Modal } from './Modal';
import { useState } from 'react';

const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'Français' },
  { code: 'zh', label: '中文（简体）' },
  { code: 'uk', label: 'Українська' },
  { code: 'ru', label: 'Русский' },
];

/**
 * A modal grid instead of a small dropdown: the earlier dropdown was fine
 * for 2 languages but doesn't scale — 5 native-script labels of very
 * different widths (English vs 中文（简体）) need real room to sit next to
 * each other without truncating, and a popover anchored to a small header
 * button gets cramped and easy to mis-click through on mobile. The modal
 * pattern already used everywhere else in the app (Modal.tsx) handles both
 * for free.
 */
export function LangSwitch({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const current = LANGS.find((l) => l.code === value) ?? LANGS[0];

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 text-cream-dim hover:text-cream transition-colors text-xs px-2 py-1 rounded-md border border-ink-600 hover:border-gold/40"
        aria-haspopup="dialog"
      >
        <Globe size={13} />
        {current.code.toUpperCase()}
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)} maxWidth="max-w-sm">
          <h3 className="text-lg mb-1 pr-6">{t('language.title')}</h3>
          <div className="grid grid-cols-2 gap-2" role="listbox">
            {LANGS.map((l) => {
              const active = l.code === value;
              return (
                <button
                  key={l.code}
                  role="option"
                  aria-selected={active}
                  onClick={() => { onChange(l.code); setOpen(false); }}
                  className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-md text-sm text-left border transition-colors ${
                    active
                      ? 'border-gold/50 text-gold bg-gold/10'
                      : 'border-ink-600 text-cream-dim hover:text-cream hover:border-gold/30 hover:bg-ink-700/40'
                  }`}
                >
                  {l.label}
                  {active && <Check size={14} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}
