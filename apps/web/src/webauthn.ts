/**
 * The browser half of the WebAuthn ceremonies.
 *
 * The server speaks `@simplewebauthn/server`'s JSON dialect: every binary
 * field is base64url, and the browser's `PublicKeyCredential` speaks
 * ArrayBuffers. This module is the translation, in both directions, and
 * nothing else.
 *
 * ## Why not `@simplewebauthn/browser`
 *
 * It would do exactly this. It is also a runtime dependency added to a
 * bundle for ~80 lines of encoding, in a workspace whose install has to keep
 * working offline.
 *
 * The risk that swap would address is the JSON field names drifting from
 * what the server's verifier reads. `apps/web` has no test runner, so that
 * is pinned from the side that does: `webauthn-wire-format.test.ts` in
 * services/deal-engine reads this file and the verifier together and fails
 * if either side renames a field.
 *
 * ## The challenge is round-tripped, not remembered
 *
 * Every `begin` hands back options containing a challenge the server has
 * recorded; the matching `complete` must send that same challenge string
 * back alongside the credential. The server looks it up, consumes it once,
 * and refuses it thereafter. So callers keep the options object until the
 * ceremony finishes -- see the `challenge` field in each result here.
 */

/**
 * base64url (no padding) -> bytes.
 *
 * Returns `Uint8Array<ArrayBuffer>` rather than plain `Uint8Array`: the DOM's
 * `BufferSource` excludes a view over a `SharedArrayBuffer`, and the
 * unparameterised type admits one. The array is allocated here, so the
 * narrower type is simply the truth.
 */
function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** bytes -> base64url (no padding), which is what the server parses. */
function toB64url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let bin = '';
  // Chunked because String.fromCharCode(...bytes) is capped by the engine's
  // argument limit -- around 100k in V8, lower in Safari -- and nothing
  // bounds the size of an attestation object here. The chunk size is free to
  // be anything: btoa runs once, below, over the assembled string, so no
  // base64 group is ever split.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Is there a WebAuthn API here at all? A plain http:// origin has none. */
export function webauthnSupported(): boolean {
  return typeof window !== 'undefined'
    && typeof window.PublicKeyCredential === 'function'
    && !!navigator.credentials?.get;
}

/**
 * Is a built-in authenticator -- Touch ID, Windows Hello, Android biometrics
 * -- present on this device?
 *
 * Used only to choose the WORDS shown to the user: offering "use your
 * fingerprint" on a desktop with a USB key attached is wrong, and offering
 * nothing because no platform authenticator exists would hide a security key
 * that works perfectly. Never used to decide whether the ceremony may run.
 */
export async function platformAuthenticatorAvailable(): Promise<boolean> {
  if (!webauthnSupported()) return false;
  try {
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

type CredDescriptorJSON = { id: string; type?: string; transports?: string[] };

export interface RegistrationOptionsJSON {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { alg: number; type: 'public-key' }[];
  timeout?: number;
  excludeCredentials?: CredDescriptorJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

export interface AssertionOptionsJSON {
  challenge: string;
  rpId?: string;
  timeout?: number;
  allowCredentials?: CredDescriptorJSON[];
  userVerification?: UserVerificationRequirement;
}

function descriptors(list?: CredDescriptorJSON[]): PublicKeyCredentialDescriptor[] | undefined {
  return list?.map((c) => ({
    id: fromB64url(c.id),
    type: 'public-key' as const,
    transports: c.transports as AuthenticatorTransport[] | undefined,
  }));
}

/**
 * Turn a thrown ceremony error into something a person can act on.
 *
 * The DOM gives one exception type for "you cancelled", "you took too long"
 * and "this key is already registered", and the raw message is written for a
 * browser engineer. Left alone it surfaces in the UI as a sentence that
 * reads like a crash.
 */
export function describeCeremonyError(e: unknown, verb: string): string {
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError') {
    return `The ${verb} was cancelled or timed out. Try again when you are ready.`;
  }
  if (name === 'InvalidStateError') {
    return 'This device is already registered on your account.';
  }
  if (name === 'SecurityError') {
    // Nearly always the rpID not matching the page's origin -- a deployment
    // fault, not something the user can fix by retrying.
    return 'This site is not allowed to use passkeys. Contact support.';
  }
  if (name === 'AbortError') return `The ${verb} was cancelled.`;
  return (e as Error)?.message ?? `The ${verb} failed.`;
}

/**
 * Run a registration, returning the JSON the server's verifier reads plus the
 * challenge to send back with it.
 */
export async function createCredential(options: RegistrationOptionsJSON) {
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: fromB64url(options.challenge),
      user: {
        ...options.user,
        id: fromB64url(options.user.id),
      },
      excludeCredentials: descriptors(options.excludeCredentials),
    } as PublicKeyCredentialCreationOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No credential was created.');

  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    challenge: options.challenge,
    response: {
      id: cred.id,
      rawId: toB64url(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: toB64url(r.clientDataJSON),
        attestationObject: toB64url(r.attestationObject),
        // Reported by the authenticator, stored by the server, and replayed
        // in `allowCredentials` later so the browser knows which transport
        // to prompt for. Absent on older ones, hence the guard.
        transports: typeof r.getTransports === 'function' ? r.getTransports() : undefined,
      },
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    },
  };
}

/**
 * Run an assertion -- the ceremony behind both passkey login and step-up.
 */
export async function getAssertion(options: AssertionOptionsJSON, prfSalt?: Uint8Array) {
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...options,
      challenge: fromB64url(options.challenge),
      allowCredentials: descriptors(options.allowCredentials),
      // The PRF extension is attached HERE rather than arriving in `options`,
      // and that is deliberate. The salt lives in the caller's wrapped vault
      // blob, so routing it through the server would move a value that started
      // in this browser — and the server's options are JSON, which turns a
      // Uint8Array inside `extensions` into {"0":12,"1":88,…} instead of
      // base64url. Attaching it locally keeps it a real BufferSource.
      ...(prfSalt ? { extensions: { prf: { eval: { first: prfSalt } } } } : {}),
    } as PublicKeyCredentialRequestOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was provided.');

  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    challenge: options.challenge,
    response: {
      id: cred.id,
      rawId: toB64url(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: toB64url(r.clientDataJSON),
        authenticatorData: toB64url(r.authenticatorData),
        signature: toB64url(r.signature),
        userHandle: r.userHandle ? toB64url(r.userHandle) : undefined,
      },
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    },
  };
}

/** Exported for the encoding tests only. */
export const __testing = { fromB64url, toB64url };
