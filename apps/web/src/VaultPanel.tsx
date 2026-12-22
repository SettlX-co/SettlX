import { useCallback, useEffect, useState } from 'react';
import { isUnlocked, lock } from './signing';
import { createVaultWithPasskey, unlockVaultWithPasskey } from './vault-unlock';
import { fetchHolderKeys, fetchVault, storeVault, type StoredVault } from './vault-client';

/**
 * The key vault: create it, open it, write down the recovery code.
 *
 * ## Why this screen exists rather than a button on the settlement page
 *
 * The vault is the only thing standing between a user and every deal key they
 * will ever have, and it has a lifecycle — created once, opened per session,
 * recovered when a device is lost. A button on another screen can do the
 * second of those and quietly imply the rest are impossible.
 *
 * ## Nothing here asks for a passphrase
 *
 * The key comes from the passkey's PRF output, derived inside the
 * authenticator and never released. There is deliberately no passphrase path
 * to fall back to: offering one would set the security of every vault to
 * whichever the attacker preferred.
 *
 * ## The recovery code, and why the user must be made to keep it
 *
 * Two of three shares restore the vault, and they are held by the user, this
 * browser, and the platform. The platform holds **one**, so it cannot recover
 * anyone unaided — it was two until 2026-09-23, which meant two colluding
 * admins held every deal key of every user.
 *
 * The user's share is opened by their recovery code: both of its keys derive
 * from the code (`userHolderKeysFromCode`), not from the vault. The code is
 * generated at creation, shown here once, and stored nowhere — not on the
 * server, not in this browser. The common case is covered without it: lose
 * the passkey, and this browser's share plus the platform's restores the
 * vault. Lose the passkey *and* this browser — a wiped laptop, cleared site
 * data — and the code plus the platform's share is the way back. Nobody can
 * show the code again, the platform included, so this screen says so.
 */
/**
 * The recovery code between creation and "I have written it down", with the user it belongs to.
 *
 * Module scope, not component state, because the code cannot be shown again once lost and this screen does not live
 * long: leaving the vault view, or a session expiry that drops the app back to Login, unmounts it. Here it lasts as
 * long as the tab. Memory only: never stored, never sent.
 */
let pendingCode: { userId: string; code: string } | null = null;

export default function VaultPanel({ userId }: { userId: string }) {
  const [stored, setStored] = useState<StoredVault | null>();
  const [loadErr, setLoadErr] = useState<string>();
  const [unlocked, setUnlocked] = useState(isUnlocked());
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState<string>();

  const [recoveryCode, setRecoveryCode] = useState<string | undefined>(() => {
    if (pendingCode && pendingCode.userId !== userId) pendingCode = null;
    return pendingCode?.code;
  });

  const acknowledge = () => { pendingCode = null; setRecoveryCode(undefined); };

  // Closing or reloading the tab is the one loss left: ask first.
  useEffect(() => {
    if (!recoveryCode) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [recoveryCode]);

  const refresh = useCallback(async () => {
    try {
      setStored(await fetchVault());
      setLoadErr(undefined);
    } catch (e) {
      setLoadErr((e as Error).message);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(undefined); setOk(undefined);
    try { await fn(); } catch (e) { setError((e as Error).message); }
    finally { setBusy(undefined); }
  };

  const doCreate = () => run('create', async () => {
    // The platform supplies one holder key. The other two are this browser's
    // and the user's own, from the recovery code `createVaultWithPasskey`
    // generates. A vault split to fewer than three holders could never be
    // recovered, so `fetchHolderKeys` refuses rather than returning a partial set.
    const { platform, platformKem } = await fetchHolderKeys();
    const core = await import('@securex/core');
    const created = await createVaultWithPasskey(core as never, userId, platform, platformKem);

    // Held before the POST: a vault stored by the server whose reply never arrived must still show its code, since a
    // second POST is refused (409) and no other code can be issued for it.
    pendingCode = { userId, code: created.recoveryCode };
    try {
      await storeVault(created);
    } catch (e) {
      const now = await fetchVault().catch(() => null);
      const same = !!now && JSON.stringify(now.commitments) === JSON.stringify(created.commitments);
      if (!same) { pendingCode = null; throw e; }
    }
    setUnlocked(true);
    setRecoveryCode(created.recoveryCode);
    await refresh();
    setOk('Vault created. Write down your recovery code below: it is shown only this once.');
  });

  const doUnlock = () => run('unlock', async () => {
    if (!stored) throw new Error('no vault to open');
    await unlockVaultWithPasskey(stored.wrapped);
    setUnlocked(true);
    setOk('Vault open for this tab.');
  });

  // Locking does not throw the recovery code away: the Lock button waits for "I have written it down" instead.
  const doLock = () => { lock(); setUnlocked(false); setOk('Locked.'); };

  const codePanel = recoveryCode && (
    <div className="panel-flat border-l-2 border-gold p-3 space-y-2">
      <h2 className="text-cream font-medium">Your recovery code: write it down now</h2>
      <p className="text-cream-dim text-sm max-w-2xl">
        Two of three keys restore your vault: this code, this browser and SettlX.{' '}
        <strong className="text-cream">SettlX holds one</strong>, so it cannot recover you on
        its own. Lose your passkey and this browser still restores you. Lose <em>both</em> — a
        wiped laptop, cleared site data — and this code, with SettlX, is the way back.
      </p>
      <p className="text-cream-dim text-sm max-w-2xl">
        <strong className="text-cream">It is shown only this once.</strong> SettlX does not keep
        it and cannot show it again. Write it on paper, or put it in a password manager:
        anywhere but this device.
      </p>
      <div
        className="log font-mono text-lg tracking-wider select-all"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(3, max-content)', columnGap: '1.25rem', rowGap: '0.25rem' }}
        aria-label="Recovery code"
      >
        {recoveryCode.split('-').map((group, i) => <span key={i}>{group}</span>)}
      </div>
      <p className="text-cream-dim text-xs">
        Letters and digits only; O and 0, I and 1 are read alike when you type it back.
      </p>
      <button className="btn" onClick={acknowledge}>
        I have written it down
      </button>
    </div>
  );

  /*
   * The error BEFORE the loading state, and that order is the fix.
   *
   * `stored` starts `undefined` and only leaves it on a successful fetch, so
   * it was carrying two meanings at once: "not loaded yet" and "the load
   * failed". `refresh` sets `loadErr` and leaves `stored` alone, and this
   * early return fired first — so a failed load rendered "Loading your
   * vault…" for as long as the screen stayed open, and `loadErr` was state
   * that could never reach the page.
   *
   * The session case is handled upstream now (`reportUnauthorized` in
   * vault-client.ts drops the app back to Login), so what reaches here is a
   * real fault: the server is down, the request was blocked, the body did not
   * parse. Those deserve saying, and a retry rather than a reload — the vault
   * is a local-state screen and reloading it loses the unlock.
   */
  if (loadErr !== undefined) {
    return (
      <div className="space-y-3">
        {codePanel}
        <p className="text-red-400 text-sm">Could not load your vault: {loadErr}</p>
        <button type="button" className="btn" onClick={() => void refresh()}>
          Try again
        </button>
      </div>
    );
  }

  if (stored === undefined) {
    return <p className="text-cream-dim text-sm">Loading your vault…</p>;
  }

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-cream text-xl font-semibold">Your key vault</h1>
        <p className="text-cream-dim text-sm mt-1 max-w-2xl">
          One secret, held by you, from which every deal key is derived. Your passkey is
          what unlocks it — SettlX stores the vault and can open neither.
        </p>
      </header>

      {loadErr && <p className="text-cream-dim text-sm">Could not read your vault: {loadErr}</p>}

      <div className="panel p-4 space-y-3">
        {!stored && (
          <>
            <h2 className="text-cream font-medium">Create your vault</h2>
            <p className="text-cream-dim text-sm max-w-xl">
              Your passkey holds the key. There is nothing to invent, nothing to type and
              nothing to remember — the key is derived inside your device&rsquo;s secure
              element and never leaves it, so SettlX cannot open your vault even though it
              stores it.
            </p>
            <div className="flex flex-wrap gap-2">
              <button className="btn-gold" onClick={doCreate} disabled={!!busy}>
                {busy === 'create' ? 'Creating…' : 'Create vault with passkey'}
              </button>
            </div>
          </>
        )}

        {stored && !unlocked && (
          <>
            <h2 className="text-cream font-medium">Unlock for this tab</h2>
            <div className="flex flex-wrap gap-2">
              <button className="btn-gold" onClick={doUnlock} disabled={!!busy}>
                {busy === 'unlock' ? 'Opening…' : 'Unlock with passkey'}
              </button>
            </div>
          </>
        )}

        {stored && unlocked && (
          <>
            <h2 className="text-cream font-medium">Vault open</h2>
            <p className="text-cream-dim text-sm max-w-xl">
              Your deal keys derive from the vault secret, so they never change. Every
              address you have registered and every deal already on chain stays exactly as
              it is — including after a recovery.
            </p>
            <div className="flex gap-2 pt-1">
              <button
                className="btn" onClick={doLock} disabled={!!recoveryCode}
                title={recoveryCode ? 'Write down your recovery code first' : undefined}
              >
                Lock this tab
              </button>
            </div>
          </>
        )}

        {error && <p className="text-sm" style={{ color: 'rgb(var(--c-gold))' }}>{error}</p>}
        {ok && <p className="text-cream text-sm">{ok}</p>}
      </div>

      {codePanel}

      {stored && !recoveryCode && (
        <p className="text-cream-dim text-sm max-w-2xl">
          Your recovery code was shown once, when this vault was created. SettlX does not keep it
          and cannot show it again: with your passkey and this browser both gone, it is what
          recovers your vault.
        </p>
      )}

      {stored && (
        <p className="text-cream-dim text-xs">
          Vault version {stored.version} · created {new Date(stored.createdAt ?? Date.now()).toLocaleString()}
        </p>
      )}
    </div>
  );
}
