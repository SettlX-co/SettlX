import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { Rails } from '../api';

const OPTIONS: Rails[] = ['FIAT', 'CRYPTO', 'BOTH'];

/**
 * "I deal in: fiat / crypto / both" as a native radio group, so the keyboard
 * and screen readers get arrow-key selection for free. The visible card is a
 * sibling driven by `peer-checked`, the same trick Checkbox uses.
 *
 * `value` may be empty: registration makes the choice required, so nothing is
 * pre-selected there. `disabled` lists options that cannot be picked (a secure
 * account deals in crypto only), each shown with `disabledHint`.
 */
export function RailsChoice({ value, onChange, disabled = [], disabledHint, busy, labelledBy }: {
  value: Rails | '';
  onChange: (rails: Rails) => void;
  disabled?: Rails[];
  disabledHint?: string;
  busy?: boolean;
  /** The id of the element that names the group (the "I deal in" label). */
  labelledBy?: string;
}) {
  const { t } = useTranslation();
  const name = useId();
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      {OPTIONS.map((r) => {
        const off = disabled.includes(r) || !!busy;
        const checked = value === r;
        return (
          <label key={r} className={off ? 'cursor-not-allowed' : 'cursor-pointer'}>
            <input type="radio" name={name} value={r} checked={checked} disabled={off}
              onChange={() => onChange(r)} className="peer sr-only" />
            <span className={`block rounded-xl border px-3 py-2.5 text-sm font-sans transition-colors duration-150
              peer-focus-visible:ring-2 peer-focus-visible:ring-gold/40
              ${checked ? 'border-gold/60 bg-gold/10 text-gold' : 'border-ink-600 bg-ink-900/40 text-cream-dim'}
              ${off ? 'opacity-50' : 'hover:border-gold/40 hover:text-cream'}`}>
              <span className="block font-medium">{t(`modes.rails.${r}`)}</span>
              {disabled.includes(r) && disabledHint && (
                <span className="block text-[11px] mt-0.5 text-cream-dim/80">{disabledHint}</span>
              )}
            </span>
          </label>
        );
      })}
    </div>
  );
}
