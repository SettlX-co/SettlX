/**
 * Small brand mark used next to the "SettlX" wordmark (header, login) and as
 * the favicon — a clean geometric "X" (the letter the brand is built on),
 * with one stroke breaking for the other at the crossing so it reads as
 * woven/settled rather than a flat X mark from any icon set.
 */
export function Logomark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="8" className="fill-ink-800 stroke-gold/30" strokeWidth="1" />
      {/* back stroke: bottom-left to top-right, unbroken */}
      <path d="M9 23L23 9" className="stroke-gold-soft" strokeWidth="3.1" strokeLinecap="round" />
      {/* front stroke: top-left to bottom-right, gapped where it crosses the other */}
      <path d="M9 9L13.4 13.4" className="stroke-gold" strokeWidth="3.1" strokeLinecap="round" />
      <path d="M18.6 18.6L23 23" className="stroke-gold" strokeWidth="3.1" strokeLinecap="round" />
    </svg>
  );
}
