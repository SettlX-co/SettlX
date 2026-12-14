import { useCallback, useEffect, useState } from 'react';
import { isUnlocked, lock } from './signing';
import { createVaultWithPasskey, unlockVaultWithPasskey } from './vault-unlock';
import { fetchHolderKeys, fetchVault, storeVault, type StoredVault } from './vault-client';

/**
 * The key vault: create it, open it, keep the recovery share.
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
 * ## The recovery share, and why the user must be made to keep it
 *
 * Two of three shares restore the vault, and they are held by the user, this
 * browser, and the platform. The platform holds **one**, so it cannot recover
 * anyone unaided — it was two until 2026-09-23, which meant two colluding
 * admins held every deal key of every user.
 *
 * What that costs the user is the thing this screen has to say out loud. The
 * common case is covered without them keeping anything: lose the passkey, and
 * this browser's share plus the platform's restores the vault. But lose the
 * passkey *and* this browser — a wiped laptop, cleared site data — and the
 * only remaining pair needs the share below. Nobody can reconstruct it for
 * them, the platform included.
 */
export default function VaultPanel({ userId }: { userId: string }) {
  const [stored, setStored] = useState<StoredVault | null>();
  const [loadErr, setLoadErr] = useState<string>();
  const [unlocked, setUnlocked] = useState(isUnlocked());
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState<string>();

  const [showShare, setShowShare] = useState<string>();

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
    // and the user's own — derived from the vault that does not exist yet,
    // which is why `createVaultWithPasskey` owns the ordering. A vault split to
    // fewer than three holders could never be recovered, so `fetchHolderKeys`
    // refuses rather than returning a partial set.
    const { platform, platformKem } = await fetchHolderKeys();
    const core = await import('@securex/core');
    const created = await createVaultWithPasskey(core as never, userId, platform, platformKem);

    await storeVault(created);
    setUnlocked(true);
    await refresh();

    const fresh = await fetchVault();
    setShowShare(fresh?.share ?? undefined);
    setOk('Vault created. Keep the recovery share below.');
  });

  const doUnlock = () => run('unlock', async () => {
    if (!stored) throw new Error('no vault to open');
    await unlockVaultWithPasskey(stored.wrapped);
    setUnlocked(true);
    setOk('Vault open for this tab.');
  });

  const doLock = () => { lock(); setUnlocked(false); setShowShare(undefined); setOk('Locked.'); };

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
              <button className="btn" onClick={doLock}>Lock this tab</button>
            </div>
          </>
        )}

        {error && <p className="text-sm" style={{ color: 'rgb(var(--c-gold))' }}>{error}</p>}
        {ok && <p className="text-cream text-sm">{ok}</p>}
      </div>

      {(showShare ?? stored?.share) && (
        <div className="panel-flat border-l-2 border-gold p-3 space-y-2">
          <h2 className="text-cream font-medium">Your recovery share</h2>
          <p className="text-cream-dim text-sm max-w-2xl">
            Two of three shares restore your vault, and they are held by you, this browser
            and SettlX. <strong className="text-cream">SettlX holds one</strong>, so it
            cannot recover you on its own. Lose your passkey and this browser still restores
            you. Lose <em>both</em> — a wiped laptop, cleared site data — and this share is
            the only way back. Nobody can reconstruct it for you. Keep it somewhere else: a
            password manager, on paper, anywhere but here.
          </p>
          <div className="log font-mono text-xs" style={{ wordBreak: 'break-all' }}>
            {showShare ?? stored?.share}
          </div>
          <button className="btn" onClick={() => navigator.clipboard?.writeText(showShare ?? stored?.share ?? '')}>
            Copy
          </button>
        </div>
      )}

      {stored && (
        <p className="text-cream-dim text-xs">
          Vault version {stored.version} · created {new Date(stored.createdAt ?? Date.now()).toLocaleString()}
        </p>
      )}
    </div>
  );
}
