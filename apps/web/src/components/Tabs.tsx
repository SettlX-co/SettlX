import { useLayoutEffect, useRef, useState } from 'react';

export interface TabItem {
  key: string;
  label: string;
  badge?: number;
  /** Small dot instead of a count — e.g. "something needs your signature". */
  dot?: boolean;
}

/**
 * Shared horizontal tab bar — the one place a page switches between grouped
 * content instead of stacking every section vertically. Active tab gets a
 * gold underline that slides between positions (measured via refs, not a
 * fixed-width css transition, since tab labels vary in width); scrolls
 * horizontally on narrow screens rather than wrapping (wrapping tabs read as
 * broken, not responsive).
 */
export function Tabs({ tabs, active, onChange }: {
  tabs: TabItem[]; active: string; onChange: (key: string) => void;
}) {
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[active];
    if (el) setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
  }, [active, tabs.length]);

  return (
    <div className="border-b border-ink-600 overflow-x-auto">
      <div className="relative flex gap-6 min-w-max">
        {tabs.map((t) => {
          const isActive = t.key === active;
          return (
            <button
              key={t.key}
              ref={(el) => { btnRefs.current[t.key] = el; }}
              onClick={() => onChange(t.key)}
              className={`relative py-3 text-sm font-sans whitespace-nowrap transition-colors duration-200 inline-flex items-center gap-1.5 ${
                isActive ? 'text-gold' : 'text-cream-dim hover:text-cream'
              }`}
            >
              {t.label}
              {typeof t.badge === 'number' && t.badge > 0 && (
                <span className={`text-[11px] rounded-full px-1.5 py-0.5 leading-none transition-colors duration-200 ${
                  isActive ? 'bg-gold/20 text-gold' : 'bg-ink-600 text-cream-dim'
                }`}>
                  {t.badge}
                </span>
              )}
              {t.dot && <span className="w-1.5 h-1.5 rounded-full bg-red-500" />}
            </button>
          );
        })}
        {indicator && (
          <span
            className="absolute -bottom-px h-0.5 rounded-full transition-all duration-300 ease-out"
            style={{ left: indicator.left, width: indicator.width, backgroundImage: 'var(--gradient-gold)' }}
          />
        )}
      </div>
    </div>
  );
}
