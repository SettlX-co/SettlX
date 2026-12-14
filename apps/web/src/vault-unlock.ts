import {
  DEVICE_HOLDER_KEM_STORAGE_KEY, DEVICE_HOLDER_STORAGE_KEY, deviceHolderKemSeed, deviceHolderKey, newPrfSalt, newRecoveryCode,
  newVaultSecret, prfOutputFrom, splitVault, userHolderKeysFromCode,
  unwrapVaultWithPrf, wrapVaultWithPrf,
  type AnyWrappedVault, type PrfWrappedVault, type ShareCrypto, type VaultHolder,
} from '@settlx/shared';
import { getAssertion } from './webauthn';
import { useVault, userIdentity } from './signing';

/**
 * Opening and creating a vault with a passkey.
 *
 * ## There is no passphrase here, and no fallback
 *
 * The vault key comes from the WebAuthn PRF extension: the authenticator
 * derives a stable secret from a salt, inside its secure element, and releases
 * only that derived value — never the key. So the user remembers nothing, and
 * the secret cannot be phished, reused or typed into the wrong box.
 *
 * A device whose authenticator cannot do PRF gets a named error rather than a
 * passphrase prompt. That is a deliberate exclusion: offering a weaker way in
 * would set the security of every vault to the weaker one, and a user who fell
 * back once would never know they had.
 *
 * ## The salt never goes to the server
 *
 * It lives in the wrapped blob the client already holds. The server issues the
 * challenge and nothing else — it cannot compute the PRF output, so it cannot
 * open a vault it stores. See `POST /v1/vault/unlock/begin`.
 */

const BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:3000';

async function beginCeremony(): Promise<any> {
  const res = await fetch(`${BASE}/v1/vault/unlock/begin`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let parsed: { error?: string; code?: string } = {};
    try { parsed = JSON.parse(body); } catch { /* not JSON; fall back to the text */ }

    // The one refusal with a remedy the user can act on: they have no passkey.
    // Saying so beats a raw 409, because the fix is a screen away rather than
    // something to report.
    if (parsed.code === 'VAULT_PASSKEY_REQUIRED') {
      throw Object.assign(
        new Error('Register a passkey in Security first — it is what holds the key to your vault.'),
        { status: res.status, code: 'VAULT_PASSKEY_REQUIRED' },
      );
    }
    throw Object.assign(
      new Error(parsed.error || body || `${res.status} from /v1/vault/unlock/begin`),
      { status: res.status, code: parsed.code },
    );
  }
  return res.json();
}

function saltBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Evaluate the passkey's PRF for one salt.
 *
 * The output is returned rather than stored. Callers wipe it as soon as they
 * have derived from it, so a key to every deal the user has does not sit in a
 * module variable for the life of the tab — unlike the vault secret itself,
 * which has to.
 */
async function evaluatePrf(salt: Uint8Array): Promise<Uint8Array> {
  const options = await beginCeremony();
  const assertion = await getAssertion(options, salt);
  return prfOutputFrom(assertion.response.clientExtensionResults);
}

/** Open an existing vault for this tab. */
export async function unlockVaultWithPasskey(wrapped: AnyWrappedVault): Promise<void> {
  if (wrapped?.v !== 2) {
    throw new Error(
      'this vault was wrapped under a passphrase, not a passkey. It predates ' +
        'passkey unlock and has to be re-created.',
    );
  }
  const prf = await evaluatePrf(saltBytes(wrapped.salt));
  let secret: Uint8Array | undefined;
  try {
    secret = await unwrapVaultWithPrf(wrapped, prf);
    useVault(secret);
  } finally {
    prf.fill(0);
    secret?.fill(0);
  }
}

/**
 * Create this user's first vault, wrapped under their passkey.
 *
 * Returns, besides what the server stores, the user's recovery code: both keys
 * of the `user` recovery holder derive from it (`userHolderKeysFromCode`), so it
 * is what lets the user recover with the platform when the passkey and this
 * browser are both gone. It is returned to be shown once and is stored nowhere,
 * this browser and the server included.
 */
export async function createVaultWithPasskey(
  core: ShareCrypto,
  userId: string,
  platformHolderKey: string,
  platformKemKey: string,
): Promise<{
  wrapped: PrfWrappedVault; shares: Record<VaultHolder, string>; commitments: [string, string, string];
  accountAddress: string; recoveryCode: string;
}> {
  const salt = newPrfSalt();
  const prf = await evaluatePrf(salt);
  const secret = newVaultSecret();
  const recoveryCode = newRecoveryCode();
  let self: Awaited<ReturnType<typeof userHolderKeysFromCode>> | undefined;

  try {
    const wrapped = await wrapVaultWithPrf(secret, prf, salt);

    useVault(secret);
    // The user holder's two keys, ECIES and ML-KEM, from the recovery code under separate HKDF labels: never from the
    // vault, which is what recovery is for when nothing can open.
    self = await userHolderKeysFromCode(recoveryCode, userId);
    // The vault's account address, public, stored with it: what vault-recover checks a recovered secret against.
    const { address: accountAddress } = await userIdentity(userId);

    // The ML-KEM-768 holder keys, one per holder and none derived from a secp256k1 key (share-kem.ts): the user's
    // from the recovery code, this browser's from its own stored seed, the platform's as served. Loaded on demand,
    // like the other post-quantum code, and checked before anything is split.
    const kem = await import('@settlx/shared/share-kem');
    const platformKem = kem.decodeKemPublicKey(platformKemKey);
    const userSeed = self.kemSeed;
    const deviceSeed = deviceHolderKemSeed(localStorage);
    let userKem: { publicKey: Uint8Array; secretKey: Uint8Array } | undefined;
    let deviceKem: { publicKey: Uint8Array; secretKey: Uint8Array } | undefined;
    try {
      userKem = await kem.mlKem768FromSeed(userSeed);
      deviceKem = await kem.mlKem768FromSeed(deviceSeed);
    } finally {
      userSeed.fill(0);
      deviceSeed.fill(0);
      userKem?.secretKey.fill(0);
      deviceKem?.secretKey.fill(0);
    }

    // The device share is sealed to two keys this browser must keep. If it cannot store them (a private window,
    // blocked site data), the device share is dead the moment this tab closes: refuse rather than create a vault
    // with one fewer working recovery path than it appears to have.
    const deviceKey = deviceHolderKey(localStorage).publicKey;
    let kept = false;
    try {
      kept = !!localStorage.getItem(DEVICE_HOLDER_STORAGE_KEY) && !!localStorage.getItem(DEVICE_HOLDER_KEM_STORAGE_KEY);
    } catch { /* unreadable storage: not kept */ }
    if (!kept) {
      throw new Error(
        'this browser cannot keep its recovery key (private window or blocked site data). ' +
          'Open SettlX in a normal window that keeps site data, and create the vault there.',
      );
    }

    // splitVault CONSUMES the buffer it is given, so it gets a copy: the tab
    // still needs the secret it is holding.
    const rest = await splitVault(core, Buffer.from(secret), {
      user: self.eciesPublicKey,
      device: deviceKey,
      platform: platformHolderKey,
    });
    // Each ECIES-wrapped share is sealed again to its holder's ML-KEM key: the server refuses one that is not.
    const shares = await kem.sealVaultShares(rest.shares, {
      user: userKem!.publicKey, device: deviceKem!.publicKey, platform: platformKem,
    });

    return { wrapped, shares, commitments: rest.commitments as [string, string, string], accountAddress, recoveryCode };
  } finally {
    prf.fill(0);
    secret.fill(0);
    self?.eciesPrivateKey.fill(0);
    self?.kemSeed.fill(0);
  }
}
