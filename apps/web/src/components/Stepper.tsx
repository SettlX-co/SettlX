/**
 * Progress bar + "Step X of Y" label for a multi-step form.
 *
 * Extracted from Control.tsx's mission-submission wizard, which had this
 * inlined — pulled out so CreateDealModal (and any future multi-step form)
 * gets the same look for free instead of a slightly-drifted copy.
 */
export function StepperProgress({ label, step, total }: { label: string; step: number; total: number }) {
  return (
    <div>
      <div className="flex items-center justify-between text-xs text-cream-dim mb-1.5">
        <span>{label}</span>
        <span>{Math.round((step / total) * 100)}%</span>
      </div>
      <div className="w-full bg-ink-600 h-2 rounded-full overflow-hidden">
        <div className="h-full bg-gold rounded-full transition-all duration-300 ease-out" style={{ width: `${(step / total) * 100}%` }} />
      </div>
    </div>
  );
}
