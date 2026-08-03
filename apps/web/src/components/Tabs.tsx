export interface TabItem {
  key: string;
  label: string;
  badge?: number;
  /** Small dot instead of a count — e.g. "something needs your signature". */
  dot?: boolean;
}

/**
 * Shared horizontal tab bar — the one place a page switches between grouped
 * content instead of stacking every section vertically. The active-tab mark
 * is a `box-shadow: inset` (not a border/underline) — box-shadow never adds
 * to an element's box size, so it can't push the bar's height past its fixed
 * h-11 and overflow the page by a stray pixel (a border-bottom did exactly
 * that here before). Scrolls horizontally on narrow screens rather than
 * wrapping (wrapping tabs read as broken, not responsive).
 */
export function Tabs({ tabs, active, onChange }: {
  tabs: TabItem[]; active: string; onChange: (key: string) => void;
}) {
  return (
    <div className="border-b border-ink-600 overflow-x-auto">
      {/* h-11 is fixed regardless of content — a badge/dot appearing or
          disappearing (e.g. once async data loads) must never change the
          bar's height and shove the panel below it up or down. */}
      <div className="flex items-stretch gap-6 min-w-max h-11">
        {tabs.map((t) => {
          const isActive = t.key === active;
          return (
            <button
              key={t.key}
              onClick={() => onChange(t.key)}
              className={`text-sm font-sans whitespace-nowrap transition-colors duration-200 inline-flex items-center gap-1.5 ${
                isActive ? 'text-gold' : 'text-cream-dim hover:text-cream'
              }`}
              style={{ boxShadow: isActive ? 'inset 0 -2px 0 rgb(var(--c-gold))' : 'inset 0 -2px 0 transparent' }}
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
      </div>
    </div>
  );
}
