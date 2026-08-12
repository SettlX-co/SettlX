import { useEffect, useRef } from 'react';

/**
 * Calls `fn` every `intervalMs` while the tab is visible — the only signal
 * this app has that a counterparty (or the other governance institution)
 * moved a deal forward, short of every page carrying its own websocket.
 * Paused on `document.hidden` so a backgrounded tab doesn't keep hammering
 * the API, and resumes with an immediate call the moment it's foregrounded
 * again, since that's exactly when the data is most likely stale.
 */
export function usePolling(fn: () => void, intervalMs: number) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer) return;
      timer = setInterval(() => fnRef.current(), intervalMs);
    };
    const stop = () => {
      if (timer) { clearInterval(timer); timer = null; }
    };
    const onVisibility = () => {
      if (document.hidden) { stop(); return; }
      fnRef.current();
      start();
    };
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs]);
}
