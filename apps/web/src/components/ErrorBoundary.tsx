import { Component } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';

/**
 * Nothing in this app catches a render-time exception — without this, any
 * unhandled bug (a null field on an unexpected API shape, a bad prop) takes
 * down the entire tree and leaves a blank white page with no way back short
 * of the user guessing to hit reload. React class components are still the
 * only way to implement componentDidCatch; there's no hook equivalent.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error('Unhandled render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="min-h-screen bg-ink-900 text-cream font-sans flex items-center justify-center px-6">
        <div className="panel p-8 max-w-sm w-full text-center space-y-4">
          <span className="inline-flex items-center justify-center w-11 h-11 rounded-full bg-red-500/10 border border-red-500/30 text-red-400">
            <AlertTriangle size={20} />
          </span>
          <div>
            <h2 className="text-xl">Something went wrong</h2>
            <p className="text-cream-dim text-sm mt-1.5">
              This page hit an unexpected error. Your data is safe — reloading usually fixes it.
            </p>
          </div>
          <button onClick={() => window.location.reload()} className="btn-gold w-full">
            Reload
          </button>
        </div>
      </div>
    );
  }
}
