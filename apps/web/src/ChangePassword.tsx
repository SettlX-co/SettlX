import { useEffect, useState } from 'react';
import { api, type MfaStatus } from './api';
import { useSession } from './session';
import { getAssertion, webauthnSupported, platformAuthenticatorAvailable, describeCeremonyError } from './webauthn';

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
 *
 * ## Two ways to prove it is you
 *
 * The server will not change a password on the session cookie alone: a
 * stolen session becomes permanent the moment it can take over the password,
 * because that locks the real owner out of even reporting it. So one of two
 * factors is required, and this screen offers both -- the current password,
 * or a passkey (Touch ID, Windows Hello, a security key).
 *
 * The passkey button appears only when one is actually enrolled. Offering a
 * ceremony that can only end in "no credentials available" is worse than not
 * offering it.
 */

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
  const [busy, setBusy] = useState<'password' | 'passkey' | null>(null);
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState(false);

  const { session } = useSession();
  const [mfa, setMfa] = useState<MfaStatus>();
  const [platform, setPlatform] = useState(false);

  useEffect(() => {
    // Both are best-effort: a failure here must not block the password path,
    // which is the one that always works.
    api.mfaStatus().then(setMfa).catch(() => undefined);
    platformAuthenticatorAvailable().then(setPlatform).catch(() => undefined);
  }, []);

  const hasPasskey = Boolean(
    mfa?.webAuthnConfigured && mfa.factors.some((f) => f.kind === 'WEBAUTHN') && webauthnSupported(),
  );

  /** Everything both paths check before spending a round trip or a ceremony. */
  const validate = (): string | null => {
    // Checked here only to save a round trip. The server checks all of it
    // again, because a client-side rule is a convenience and not a control.
    if (next.length < 12) return 'Use at least 12 characters.';
    if (next !== confirm) return 'The two new passwords do not match.';
    return null;
  };

  const finish = () => {
    setCurrent(''); setNext(''); setConfirm('');
    setOk(true);
    // The server issued a fresh session without the lock. Reloading is the
    // simplest way to pick it up everywhere rather than threading a new
    // token through every screen's state.
    if (forced) setTimeout(() => window.location.reload(), 900);
    onDone?.();
  };

  const withPassword = async () => {
    setError(undefined);
    const bad = validate();
    if (bad) return setError(bad);
    if (next === current) return setError('The new password must differ from the current one.');

    setBusy('password');
    try {
      await api.changePassword({ currentPassword: current, newPassword: next });
      finish();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const withPasskey = async () => {
    setError(undefined);
    const bad = validate();
    if (bad) return setError(bad);

    setBusy('passkey');
    try {
      // The operation names what this assertion is FOR. The server binds the
      // challenge to it and refuses to accept it for anything else, so a
      // passkey tap collected here cannot be replayed to release a deal.
      const options = await api.mfaStepUpBegin({ op: 'change-password', subjectId: session?.sub ?? '' });
      const { challenge, response } = await getAssertion(options);
      await api.changePassword({ newPassword: next, stepUp: { challenge, response } });
      finish();
    } catch (e) {
      setError(describeCeremonyError(e, 'passkey check'));
    } finally {
      setBusy(null);
    }
  };

  const filled = next.length > 0 && confirm.length > 0;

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
          <label className="label block">New password</label>
          <input className="field w-full" type="password" autoComplete="new-password"
            placeholder="at least 12 characters"
            value={next} onChange={(e) => setNext(e.target.value)} />
        </div>
        <div>
          <label className="label block">Confirm new password</label>
          <input className="field w-full" type="password" autoComplete="new-password"
            value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </div>

        <hr style={{ borderColor: 'rgb(var(--c-line))' }} />

        <p className="text-cream-dim text-xs">
          Confirm it is you. {hasPasskey
            ? 'Your current password, or your passkey.'
            : 'Enter your current password.'}
        </p>

        <div>
          <label className="label block">Current password</label>
          <input className="field w-full" type="password" autoComplete="current-password"
            value={current} onChange={(e) => setCurrent(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') withPassword(); }} />
        </div>

        <div className="flex gap-2 items-center flex-wrap">
          <button className="btn-gold" onClick={withPassword}
            disabled={busy !== null || !current || !filled}>
            {busy === 'password' ? 'Changing…' : 'Change password'}
          </button>

          {hasPasskey && (
            <button className="btn" onClick={withPasskey} disabled={busy !== null || !filled}>
              {busy === 'passkey'
                ? 'Waiting for your device…'
                : platform ? 'Use biometrics instead' : 'Use your passkey instead'}
            </button>
          )}
        </div>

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
