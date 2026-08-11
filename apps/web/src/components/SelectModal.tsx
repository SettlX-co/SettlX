import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from './Modal';
import { Search, CheckCircle2 } from 'lucide-react';
import { ChevronDown } from 'lucide-react';

export type PickerOption = { value: string; label: string; hint?: string };

/**
 * Generic searchable-modal replacement for a plain <select> — same pattern
 * as the seller picker, generalized to any option list, used as the single
 * dropdown UI everywhere in the app (including short lists like currency)
 * so every field looks and behaves the same regardless of option count.
 */
export function SelectModal({ value, options, placeholder, title, searchPlaceholder, emptyLabel, onChange }: {
  value: string;
  options: PickerOption[];
  placeholder: string;
  title: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const selected = options.find((o) => o.value === value);
  const q = query.trim().toLowerCase();
  const filtered = q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;

  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
    setQuery('');
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="field flex items-center justify-between text-left">
        <span className={`truncate ${selected ? '' : 'text-cream-dim/50'}`}>{selected ? selected.label : placeholder}</span>
        <ChevronDown size={14} className="text-cream-dim/60 shrink-0" />
      </button>

      {open && (
        <Modal onClose={() => setOpen(false)} maxWidth="max-w-md">
          <h3 className="text-lg pr-6">{title}</h3>
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-cream-dim/50 pointer-events-none" />
            <input autoFocus className="field !pl-9" placeholder={searchPlaceholder ?? t('common.search')}
              value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>

          <div className="max-h-80 overflow-y-auto -mx-1 px-1 space-y-1">
            {filtered.length === 0 ? (
              <p className="text-cream-dim/60 text-sm text-center py-8">{emptyLabel ?? t('common.noResults')}</p>
            ) : filtered.map((o) => {
              const isSelected = o.value === value;
              return (
                <button key={o.value || '__empty__'} type="button" onClick={() => pick(o.value)}
                  className={`flex items-center justify-between gap-3 w-full px-3.5 py-2.5 rounded-xl text-left text-sm transition-colors ${
                    isSelected ? 'bg-gold/10 text-gold' : 'text-cream hover:bg-ink-700/50'
                  }`}>
                  <span className="min-w-0">
                    <span className="truncate block">{o.label}</span>
                    {o.hint && <span className="text-cream-dim/60 text-xs block truncate">{o.hint}</span>}
                  </span>
                  {isSelected && <CheckCircle2 size={15} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}
