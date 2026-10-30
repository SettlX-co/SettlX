import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { COUNTRIES } from '../api';
import type { Contact, Mode } from '../api';
import { Modal } from './Modal';
import { Search, Star, CheckCircle2, ChevronDown, UserPlus } from 'lucide-react';

/**
 * Seller picker as a searchable modal rather than a plain <select> — once a
 * buyer has dozens of sellers, scanning a native dropdown (no search, no
 * rating/country context) stops being usable. The trigger button mirrors
 * `.field` so it sits in a form exactly like any other input.
 */
export function SellerPicker({ sellers, value, onChange, onInvite, category, categoryLabel, buyerMode }: {
  sellers: Contact[];
  // A deal is between two users in the same mode (public or private), so only
  // sellers in the buyer's mode are listed. A seller the buyer invited for
  // private dealing is listed too, but waits for SettlX and cannot be picked.
  // Null while the buyer's mode is not known yet: the server enforces it anyway.
  buyerMode?: Mode | null;
  value: string;
  onChange: (userId: string) => void;
  onInvite: () => Promise<string | null>;
  // sellers[] is expected to already be filtered to this category by the
  // caller — category/categoryLabel are only used here to explain *why* the
  // list looks the way it does (subtitle, empty state).
  category?: string;
  categoryLabel?: string;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const inMode = (s: Contact) => !buyerMode || s.mode === buyerMode || !!s.pendingSecure;
  const everyone = sellers;
  sellers = everyone.filter(inMode);
  const selected = sellers.find((s) => s.userId === value);
  // A seller carried in from "Duplicate this deal" who is not in my mode (any
  // more): shown as unavailable, not silently dropped from the field.
  const unavailable = selected ? undefined : everyone.find((s) => s.userId === value);
  const emptiedByMode = everyone.length > 0 && sellers.length === 0;
  const countryLabel = (code?: string) => code ? (COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code) : null;

  const q = query.trim().toLowerCase();
  const filtered = q
    ? sellers.filter((s) => s.name.toLowerCase().includes(q) || (countryLabel(s.country) ?? '').toLowerCase().includes(q))
    : sellers;

  const invite = async () => {
    setOpen(false);
    const id = await onInvite();
    if (id) onChange(id);
  };

  const initials = (name: string) => name.trim().slice(0, 2).toUpperCase();

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="field flex items-center justify-between text-left">
        {selected ? (
          <span className="flex items-center gap-2 min-w-0">
            <span className="w-6 h-6 rounded-full bg-gold/10 text-gold flex items-center justify-center text-[10px] font-semibold shrink-0">
              {initials(selected.name)}
            </span>
            <span className="truncate">{selected.name}</span>
          </span>
        ) : unavailable ? (
          <span className="flex items-center gap-2 min-w-0 text-cream-dim">
            <span className="truncate line-through">{unavailable.name}</span>
            <span className="text-red-600 dark:text-red-400 text-xs shrink-0">{t('deals.sellerUnavailable')}</span>
          </span>
        ) : value ? (
          // Not in my contacts at all: the server lists only sellers in my
          // mode, so a duplicated deal's seller in the other one is not there.
          <span className="text-red-600 dark:text-red-400 text-xs">{t('deals.sellerUnavailable')}</span>
        ) : (
          <span className="text-cream-dim/50">{t('deals.selectSeller')}</span>
        )}
        <ChevronDown size={14} className="text-cream-dim/60 shrink-0" />
      </button>

      {open && (
        <Modal onClose={() => setOpen(false)} maxWidth="max-w-lg">
          <h3 className="text-lg pr-6">{t('deals.pickSellerTitle')}</h3>
          {categoryLabel && (
            <p className="text-cream-dim text-sm -mt-2">{t('deals.pickSellerForCategory', { category: categoryLabel })}</p>
          )}
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-cream-dim/50 pointer-events-none" />
            <input autoFocus className="field !pl-9" placeholder={t('deals.searchSellerPlaceholder')}
              value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>

          <div className="max-h-80 overflow-y-auto -mx-1 px-1 space-y-1.5">
            {filtered.length === 0 ? (
              <p className="text-cream-dim/60 text-sm text-center py-8">
                {emptiedByMode ? t('deals.noSellersInMode')
                  : categoryLabel ? t('deals.noSellersForCategory', { category: categoryLabel }) : t('deals.noSellersFound')}
              </p>
            ) : filtered.map((s) => {
              const isSelected = s.userId === value;
              const label = countryLabel(s.country);
              const isSpecialist = category ? s.productTypes.includes(category) : false;
              const waiting = !!s.pendingSecure;
              return (
                <button key={s.id} type="button" disabled={waiting} onClick={() => { onChange(s.userId); setOpen(false); }}
                  className={`flex items-center gap-3 w-full p-3 rounded-xl border text-left transition-colors ${
                    waiting ? 'border-ink-600/60 opacity-60 cursor-not-allowed'
                      : isSelected ? 'border-gold/50 bg-gold/5' : 'border-ink-600/60 hover:border-gold/30 hover:bg-ink-700/30'
                  }`}>
                  <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center text-xs font-semibold shrink-0">
                    {initials(s.name)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-cream text-sm truncate">{s.name}</div>
                    <div className="text-cream-dim text-xs mt-0.5 flex items-center gap-2">
                      {label && <span>{label}</span>}
                      {s.ratingCount > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <Star size={11} className="fill-gold text-gold" />
                          {(s.ratingSum / s.ratingCount).toFixed(1)} ({s.ratingCount})
                        </span>
                      )}
                      {isSpecialist && (
                        <span className="px-1.5 py-0.5 rounded-full border border-gold/35 text-gold text-[10px]">{categoryLabel}</span>
                      )}
                    </div>
                    {waiting && <div className="text-gold text-xs mt-1">{t('deals.sellerPendingSecure')}</div>}
                  </div>
                  {isSelected && <CheckCircle2 size={16} className="text-gold shrink-0" />}
                </button>
              );
            })}
          </div>

          <button type="button" onClick={invite}
            className="flex items-center justify-center gap-1.5 w-full text-gold hover:text-gold-soft text-sm pt-1">
            <UserPlus size={14} />{categoryLabel ? t('deals.newSellerForCategory', { category: categoryLabel }) : t('deals.newSeller')}
          </button>
        </Modal>
      )}
    </>
  );
}
