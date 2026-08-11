import { Loader2 } from 'lucide-react';

export function Spinner({ size = 14, className = '' }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={`animate-spin ${className}`} />;
}

/** A single pulsing placeholder bar — the building block for skeletons. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded bg-ink-600/50 ${className}`} />;
}

/** Placeholder shaped like the KPI `Tile` cards on Dashboard/Treasury. */
export function TileSkeleton() {
  return (
    <div className="panel p-6">
      <Skeleton className="h-3 w-24 mb-3" />
      <Skeleton className="h-8 w-16" />
    </div>
  );
}

/** Placeholder shaped like a stacked list card (Control mission list, etc.). */
export function CardSkeleton() {
  return (
    <div className="panel p-4 space-y-2">
      <div className="flex items-center justify-between">
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-4 w-14 rounded-full" />
      </div>
      <Skeleton className="h-4 w-40" />
    </div>
  );
}

/**
 * Whole-app placeholder shown during the initial session check — mirrors the
 * real sidebar + dashboard-grid shape so the transition into the actual
 * Shell reads as a continuation, not a jarring swap. Replaces what used to
 * be a bare centered spinner.
 */
export function AppShellSkeleton() {
  return (
    <div className="min-h-screen bg-ink-900 md:flex">
      <div className="hidden md:flex w-64 shrink-0 min-h-screen bg-ink-900 border-r border-ink-600 flex-col justify-between p-4">
        <div>
          <div className="flex items-center gap-2.5 px-2 py-1.5">
            <Skeleton className="w-7 h-7 rounded-full shrink-0" />
            <Skeleton className="h-4 w-24" />
          </div>
          <div className="mt-6 flex flex-col gap-1.5">
            {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-9 w-full rounded-xl" />)}
          </div>
        </div>
        <Skeleton className="h-24 w-full rounded-2xl" />
      </div>
      <div className="flex-1 min-w-0">
        <main className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-10 py-6 sm:py-10 space-y-6">
          <Skeleton className="h-7 w-40" />
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => <div key={i} className="panel-flat h-40 animate-pulse" />)}
          </div>
        </main>
      </div>
    </div>
  );
}

/** Placeholder shaped like DealDetail's header card + tab strip, shown while the deal itself loads. */
export function DealHeaderSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-4 w-24" />
      <div className="panel p-6 space-y-5">
        <div className="flex items-center justify-between">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
        <div className="flex items-center gap-6">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex flex-col items-center gap-1.5">
              <Skeleton className="w-[18px] h-[18px] rounded-full" />
              <Skeleton className="h-2.5 w-12" />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-9 w-full" />)}
        </div>
      </div>
      <div className="flex gap-2">
        {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-8 w-24 rounded-full" />)}
      </div>
      <div className="space-y-2.5">
        {Array.from({ length: 3 }).map((_, i) => <div key={i} className="panel-flat h-16 animate-pulse" />)}
      </div>
    </div>
  );
}
