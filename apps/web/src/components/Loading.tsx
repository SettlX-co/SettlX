import { Loader2 } from 'lucide-react';

export function Spinner({ size = 14, className = '' }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={`animate-spin ${className}`} />;
}

/** Full section/page loading state: centered spinner + muted label. */
export function PageLoader({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-16 text-cream-dim/60 text-sm">
      <Spinner size={16} />
      <span>{label}</span>
    </div>
  );
}

/** A single pulsing placeholder bar — the building block for skeletons. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded bg-ink-600/50 ${className}`} />;
}

/** Placeholder rows shaped like a data table, shown while the real rows load. */
export function TableSkeleton({ rows = 4, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <tbody>
      {Array.from({ length: rows }).map((_, r) => (
        <tr key={r} className="border-b border-ink-600/50">
          {Array.from({ length: cols }).map((_, c) => (
            <td key={c} className="px-6 py-3">
              <Skeleton className={`h-4 ${c === 0 ? 'w-24' : 'w-16'}`} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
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
