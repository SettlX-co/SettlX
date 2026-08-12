import { useEffect, useState } from 'react';

/**
 * First-run "here's how this works" banner, dismissed once and remembered
 * per browser. `key` should be unique per page+identity (e.g. include the
 * user id) so dismissing one role's banner doesn't hide another's.
 */
export function useOnboarding(key: string | null) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (key) setShow(localStorage.getItem(key) !== '1');
  }, [key]);
  const dismiss = () => {
    setShow(false);
    if (key) localStorage.setItem(key, '1');
  };
  return { show, dismiss };
}
