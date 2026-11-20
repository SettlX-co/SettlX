// Single source of truth for the small colored status pill used everywhere in
// the app (deal state, milestone state, mission status, amendment status,
// governance proposal kind). Before this component existed, each page had its
// own copy-pasted color mapping — DealDetail's own deal-state pill in
// particular never matched any of them and was permanently gray regardless of
// state.
export type PillTone = 'emerald' | 'gold' | 'steel' | 'red' | 'neutral';

// The light-mode pastel Tailwind shades (emerald-300/red-300 etc.) read at
// ~9-11:1 contrast on the dark ink-900 background but collapse to ~1.4-1.8:1
// on the light background — near-invisible. `gold`/`steel`/`neutral` are fine
// as-is (theme-aware CSS variables); only the stock Tailwind reds/emeralds
// need an explicit darker light-mode shade via `dark:`.
const TONE_CLASS: Record<PillTone, string> = {
  emerald: 'border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-300',
  gold: 'border-gold/35 bg-gold/10 text-gold',
  steel: 'border-steel/40 bg-steel/10 text-steel',
  red: 'border-red-600/40 bg-red-600/10 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300',
  neutral: 'border-ink-600 bg-ink-600/20 text-cream-dim',
};

// Solid-fill equivalents of the same tones, for bars/dots/lines (not just
// pill borders/text) — used by DealTimeline and the KPI dashboard chart.
export const TONE_BAR_CLASS: Record<PillTone, string> = {
  emerald: 'bg-emerald-600 dark:bg-emerald-400',
  gold: 'bg-gold',
  steel: 'bg-steel',
  red: 'bg-red-600 dark:bg-red-400',
  neutral: 'bg-ink-600',
};

export function StatusPill({ label, tone }: { label: string; tone: PillTone }) {
  // A deal/milestone/mission changing state is the single most important
  // "something happened" moment in the app — a silent re-render read as a
  // glitch, not an update. Re-keying on `label` remounts the span whenever
  // the status text actually changes (not on every parent re-render), which
  // replays the `animate-pill-in` entrance defined in index.css.
  return (
    <span key={label}
      className={`inline-block px-2.5 py-0.5 rounded-full border text-[11px] font-sans font-medium tracking-wide whitespace-nowrap transition-colors duration-300 animate-pill-in ${TONE_CLASS[tone]}`}>
      {label}
    </span>
  );
}

export function dealStateTone(state: string): PillTone {
  switch (state) {
    case 'RELEASED': case 'COMPLETED': return 'emerald';
    case 'ACTIVE': return 'steel';
    case 'PROPOSED': case 'ACCEPTED': case 'REFUNDED': return 'gold';
    case 'CANCELLED': case 'DISPUTED': return 'red';
    default: return 'neutral'; // DRAFT + legacy KYC/escrow/inspection states
  }
}

export function milestoneStateTone(state: string): PillTone {
  switch (state) {
    case 'RELEASED': return 'emerald';
    case 'ACCEPTED': return 'steel';
    case 'CLAIMED': return 'gold';
    case 'DISPUTED': return 'red';
    default: return 'neutral'; // PENDING
  }
}

export function missionStatusTone(status: string): PillTone {
  switch (status) {
    case 'PAID': return 'emerald';
    case 'ACCEPTED': return 'steel';
    case 'SUBMITTED': return 'gold';
    case 'DECLINED': return 'red';
    default: return 'neutral'; // ASSIGNED
  }
}

export function amendmentStatusTone(status: string): PillTone {
  switch (status) {
    case 'ACCEPTED': return 'emerald';
    case 'REJECTED': return 'red';
    default: return 'gold'; // PROPOSED
  }
}

export function bankTransferStatusTone(status: string): PillTone {
  switch (status) {
    case 'CONFIRMED': return 'emerald';
    case 'REJECTED': return 'red';
    default: return 'gold'; // PENDING
  }
}

/** A public fiat deal's wire out: queued for the bank, sent, or held (returned, or its account to verify again). */
export function wireOrderStatusTone(status: string): PillTone {
  switch (status) {
    case 'SENT': return 'emerald';
    case 'RETURNED': case 'HELD': return 'red';
    default: return 'gold'; // QUEUED
  }
}

/** A wire that arrived at the bank: matched to a deal, unmatched (to send back), or sent back. */
export function arrivalStatusTone(status: string): PillTone {
  switch (status) {
    case 'CONFIRMED': return 'emerald';
    case 'UNMATCHED': return 'red';
    default: return 'neutral'; // RETURNED
  }
}

export function proposalKindTone(kind: string): PillTone {
  switch (kind) {
    case 'REFUND': return 'red';
    case 'FINALISE': return 'steel';
    default: return 'gold'; // RELEASE
  }
}

// Raw enum values (DRAFT, PROPOSED, DISPUTED…) are internal state names, not
// something a first-time user should have to decode — these translate them
// to plain language everywhere a StatusPill shows one. `defaultValue: state`
// means an unmapped or legacy state (e.g. old data predating a status
// rename) still renders instead of showing a missing-translation key.
type T = (key: string, opts?: Record<string, unknown>) => string;

export function dealStateLabel(t: T, state: string): string {
  // Reuses the `timeline.*` keys already maintained for the lifecycle
  // stepper (DealTimeline) so the pill and the stepper never say two
  // different things for the same state.
  return t(`timeline.${state.toLowerCase()}`, { defaultValue: state });
}
export function milestoneStateLabel(t: T, state: string): string {
  return t(`milestoneState.${state}`, { defaultValue: state });
}
export function missionStatusLabel(t: T, status: string): string {
  return t(`missionStatus.${status}`, { defaultValue: status });
}
export function amendmentStatusLabel(t: T, status: string): string {
  return t(`amendmentStatus.${status}`, { defaultValue: status });
}
export function bankTransferStatusLabel(t: T, status: string): string {
  return t(`bankTransferStatus.${status}`, { defaultValue: status });
}
export function wireOrderStatusLabel(t: T, status: string): string {
  return t(`fiatDeal.status.${status}`, { defaultValue: status });
}
export function arrivalStatusLabel(t: T, status: string): string {
  return t(`bankDesk.arrivalStatus.${status}`, { defaultValue: status });
}
export function proposalKindLabel(t: T, kind: string): string {
  return t(`proposalKind.${kind}`, { defaultValue: kind });
}
