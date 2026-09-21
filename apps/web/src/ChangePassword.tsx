import { useState } from 'react';

/**
 * Change your own password.
 *
 * Serves two situations with one screen, because they are the same action:
 *
 *   - **Forced.** The account was issued a password somebody else chose. The
 *     server refuses every other route with 428 until it is replaced, so this
 *     screen is shown instead of the app rather than inside it.
 *   - **Voluntary.** From Security, at any time.
 *
 * The difference is the copy and whether the rest of the app is reachable
 * behind it -- not the request, which is identical.
 */

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

export default function ChangePassword({
  forced = false,
  onDone,
}: {
  /** True when the server is refusing everything else until this is done. */
  forced?: boolean;
  onDone?: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState(false);

  const submit = async () => {
    setError(undefined);
    // Checked here only to save a round trip. The server checks all of it
    // again, because a client-side rule is a convenience and not a control.
    if (next.length < 12) return setError('Use at least 12 characters.');
    if (next !== confirm) return setError('The two new passwords do not match.');
    if (next === current) return setError('The new password must differ from the current one.');

    setBusy(true);
    try {
      const res = await fetch(`${BASE}/v1/auth/password`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `${res.status}`);
      }
      setCurrent(''); setNext(''); setConfirm('');
      setOk(true);
      // The server issued a fresh session without the lock. Reloading is the
      // simplest way to pick it up everywhere rather than threading a new
      // token through every screen's state.
      if (forced) setTimeout(() => window.location.reload(), 900);
      onDone?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" style={forced ? { maxWidth: 520, margin: '8vh auto' } : undefined}>
      <header>
        <h1 className="text-cream text-xl font-semibold">
          {forced ? 'Change your password to continue' : 'Change your password'}
        </h1>
        {forced && (
          <p className="text-cream-dim text-sm mt-1">
            This password was issued to you rather than chosen by you &mdash; it has been typed
            into a terminal and written down somewhere. Nothing else in SettlX is reachable
            until it is replaced.
          </p>
        )}
      </header>

      <div className="panel p-4 space-y-3">
        <div>
          <label className="label block">Current password</label>
          <input className="field w-full" type="password" autoComplete="current-password"
            value={current} onChange={(e) => setCurrent(e.target.value)} />
        </div>
        <div>
          <label className="label block">New password</label>
          <input className="field w-full" type="password" autoComplete="new-password"
            placeholder="at least 12 characters"
            value={next} onChange={(e) => setNext(e.target.value)} />
        </div>
        <div>
          <label className="label block">Confirm new password</label>
          <input className="field w-full" type="password" autoComplete="new-password"
            value={confirm} onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
        </div>

        <button className="btn-gold" onClick={submit}
          disabled={busy || !current || !next || !confirm}>
          {busy ? 'Changing…' : 'Change password'}
        </button>

        {error && <p className="text-sm" style={{ color: 'rgb(var(--c-gold))' }}>{error}</p>}
        {ok && <p className="text-cream text-sm">Password changed.</p>}
      </div>

      {forced && (
        <p className="text-cream-dim text-xs">
          This is not your signing passphrase. That one protects your deal keys, is never sent
          to SettlX, and is set on the Key vault screen once you are in.
        </p>
      )}
    </div>
  );
}
