import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

/**
 * A native checkbox is kept for state/keyboard/accessibility but visually
 * hidden (`sr-only`) — `accent-color` alone still renders the browser's own
 * square, which doesn't take a border-radius or the gold gradient like every
 * other control in the app. The visible box is a sibling `<span>` driven by
 * `peer-checked`/`peer-focus-visible`.
 */
export function Checkbox({ checked, onChange, disabled, label, hint }: {
  checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: ReactNode; hint?: ReactNode;
}) {
  return (
    <label className={`inline-flex items-center gap-3 ${disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}>
      <span className="relative inline-flex shrink-0">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          className={`w-[18px] h-[18px] rounded-[5px] border flex items-center justify-center transition-all duration-150
            peer-focus-visible:ring-2 peer-focus-visible:ring-gold/40 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-ink-900
            ${checked ? 'border-transparent' : 'border-ink-600 bg-ink-900'}`}
          style={checked ? { backgroundImage: 'var(--gradient-gold)' } : undefined}
        >
          {checked && <Check size={13} strokeWidth={3} className="text-ink-900" />}
        </span>
      </span>
      {label && (
        <span className="text-sm text-cream">
          {label}
          {hint && <span className="block text-cream-dim/70 text-xs">{hint}</span>}
        </span>
      )}
    </label>
  );
}
