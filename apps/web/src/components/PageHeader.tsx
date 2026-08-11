import type { ReactNode } from 'react';

/**
 * Standard page header: title + subtitle on the left, one primary action
 * (if any) pinned top-right — per DESIGN_GUIDELINES.md section 2B.
 */
export function PageHeader({ title, subtitle, action }: {
  title: ReactNode; subtitle?: ReactNode; action?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 mb-8">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-cream font-serif">{title}</h1>
        {subtitle && <p className="text-sm text-cream-dim mt-1">{subtitle}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
