import { useCallback, useEffect, useState } from 'react';
import { deviceHolderKey } from '@settlx/shared';
import { isUnlocked, lock, recoveryHolderKey, useVault } from './signing';
import {
  changePassphrase, createVault, fetchHolderKeys, fetchVault, openVault,
  type StoredVault,
} from './vault-client';

/**
 * The key vault: set it up, open it, change the passphrase, keep the recovery
 * share.
 *
 * ## Why this screen exists rather than a password box on the settlement page
 *
 * The passphrase is not a login. It is the only thing standing between a user
 * and every deal key they will ever have, and it has a lifecycle — created
 * once, opened per session, changed when suspected, recovered when lost. A
 * box on another screen can do the second of those and quietly imply the rest
 * are impossible.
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

  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [nextPass, setNextPass] = useState('');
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
    if (pass.length < 12) {
      throw new Error('use at least 12 characters: this protects every deal key you will ever have');
    }
    if (pass !== confirm) throw new Error('the two passphrases do not match');

    // One holder key comes from the platform, one from this browser, and the
    // user's own from the account key they are about to derive. A vault split
    // to fewer than three holders could never be recovered, so
    // `fetchHolderKeys` refuses rather than returning a partial set.
    const { platform } = await fetchHolderKeys();
    const device = deviceHolderKey(localStorage).publicKey;

    // Chicken and egg, resolved in one order: generate the secret, hold it,
    // derive the account key from it, then split to all three holders.
    const core = await import('@securex/core');
    const secret = await createVaultWithSelfHolder(
      pass, core as never, { device, platform }, userId,
    );

    useVault(secret);
    setUnlocked(true);
    setPass(''); setConfirm('');
    await refresh();

    const fresh = await fetchVault();
    setShowShare(fresh?.share ?? undefined);
    setOk('Vault created. Keep the recovery share below.');
  });

  const doUnlock = () => run('unlock', async () => {
    if (!stored) throw new Error('no vault to open');
    const secret = await openVault(stored, pass).catch(() => {
      // AES-GCM's tag is the check, so a failure here means the passphrase is
      // wrong. Saying so plainly beats a decryption error nobody can act on.
      throw new Error('that passphrase does not open this vault');
    });
    useVault(secret);
    setUnlocked(true);
    setPass('');
    setOk('Vault open for this tab.');
  });

  const doChange = () => run('change', async () => {
    if (!stored) throw new Error('no vault');
    if (nextPass.length < 12) throw new Error('use at least 12 characters');
    await changePassphrase(stored, pass, nextPass);
    setPass(''); setNextPass('');
    await refresh();
    // Worth stating, because it is the surprising part and the reason the
    // vault exists: nothing the user has on chain moved.
    setOk('Passphrase changed. Every deal key is unchanged — nothing on chain moved.');
  });

  const doLock = () => { lock(); setUnlocked(false); setShowShare(undefined); setOk('Locked.'); };

  if (stored === undefined) {
    return <p className="text-cream-dim text-sm">Loading your vault…</p>;
  }

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-cream text-xl font-semibold">Your key vault</h1>
        <p className="text-cream-dim text-sm mt-1 max-w-2xl">
          One secret, held by you, from which every deal key is derived. Your passphrase
          only ever decrypts it — SettlX never sees either.
        </p>
      </header>

      {loadErr && <p className="text-cream-dim text-sm">Could not read your vault: {loadErr}</p>}

      <div className="panel p-4 space-y-3">
        {!stored && (
          <>
            <h2 className="text-cream font-medium">Set a signing passphrase</h2>
            <p className="text-cream-dim text-sm max-w-xl">
              <strong className="text-cream">Do not reuse your account password.</strong>{' '}
              SettlX sees that one every time you sign in. If they were the same secret, the
              platform could open your vault and the escrow&rsquo;s two-of-three would be
              decoration.
            </p>
            <div className="flex flex-wrap gap-2">
              <input className="field flex-1" type="password" autoComplete="new-password"
                placeholder="signing passphrase (12+ characters)"
                value={pass} onChange={(e) => setPass(e.target.value)} />
              <input className="field flex-1" type="password" autoComplete="new-password"
                placeholder="confirm"
                value={confirm} onChange={(e) => setConfirm(e.target.value)} />
              <button className="btn-gold" onClick={doCreate} disabled={!!busy || !pass || !confirm}>
                {busy === 'create' ? 'Creating…' : 'Create vault'}
              </button>
            </div>
          </>
        )}

        {stored && !unlocked && (
          <>
            <h2 className="text-cream font-medium">Unlock for this tab</h2>
            <div className="flex flex-wrap gap-2">
              <input className="field flex-1" type="password" autoComplete="current-password"
                placeholder="signing passphrase" value={pass}
                onChange={(e) => setPass(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') doUnlock(); }} />
              <button className="btn-gold" onClick={doUnlock} disabled={!!busy || !pass}>
                {busy === 'unlock' ? 'Opening…' : 'Unlock'}
              </button>
            </div>
          </>
        )}

        {stored && unlocked && (
          <>
            <h2 className="text-cream font-medium">Change the passphrase</h2>
            <p className="text-cream-dim text-sm max-w-xl">
              Your deal keys do not change. They derive from the vault secret, not from the
              passphrase — so every address you have registered and every deal already on
              chain stays exactly as it is.
            </p>
            <div className="flex flex-wrap gap-2">
              <input className="field flex-1" type="password" autoComplete="current-password"
                placeholder="current passphrase" value={pass}
                onChange={(e) => setPass(e.target.value)} />
              <input className="field flex-1" type="password" autoComplete="new-password"
                placeholder="new passphrase (12+)" value={nextPass}
                onChange={(e) => setNextPass(e.target.value)} />
              <button className="btn-gold" onClick={doChange} disabled={!!busy || !pass || !nextPass}>
                {busy === 'change' ? 'Changing…' : 'Change'}
              </button>
            </div>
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
            Two of three shares restore your vault if you forget the passphrase.{' '}
            <strong className="text-cream">SettlX holds the other two</strong>, so SettlX can
            already recover you on its own. This share is what lets recovery happen{' '}
            <em>without</em> SettlX being one of the two. Keep it somewhere the platform is
            not — a password manager, on paper, anywhere but here.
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

/**
 * Create a vault whose third holder is the user's own account key.
 *
 * The ordering is the fiddly part and it only works one way: the account key
 * derives FROM the vault secret, so the secret has to exist before its own
 * holder key can be computed, and the split has to happen after that. Hence a
 * helper rather than a call to `createVault` — which cannot know the user's
 * holder key because nothing does until the secret exists.
 */
async function createVaultWithSelfHolder(
  passphrase: string,
  core: Parameters<typeof createVault>[1],
  others: { device: string; platform: string },
  userId: string,
): Promise<Uint8Array> {
  const { newVaultSecret } = await import('@settlx/shared');
  const secret = newVaultSecret();

  // Hold the secret in this tab first, so the account key can be derived from
  // it, then split to all three holders including that key.
  useVault(secret);
  const self = await recoveryHolderKey(userId);

  return createVault(passphrase, core, {
    user: self.publicKey,
    device: others.device,
    platform: others.platform,
  }, secret);
}
