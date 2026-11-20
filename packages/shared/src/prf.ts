/**
 * Reading a passkey's PRF output.
 *
 * PRF is the WebAuthn extension that lets an authenticator derive a stable
 * secret from a salt without releasing its key. SettlX wraps a user's vault
 * under it, so this handful of lines is the only path between a passkey and
 * every deal key that user has.
 *
 * It lives in `@settlx/shared` rather than in `apps/web`, which is where it is
 * called from, because `apps/web` has no test runner. The rule worth pinning is
 * that an authenticator which did not evaluate PRF produces a NAMED failure
 * rather than a key derived from nothing.
 */

/**
 * The authenticator returned no PRF result.
 *
 * There is no passphrase fallback by design, so this is terminal for that
 * device rather than a prompt to try something weaker. Failing closed is the
 * point: a silent fallback is how a hardware-backed key quietly becomes a
 * password nobody chose.
 */
export class PrfUnsupportedError extends Error {
  constructor(detail = 'this device did not derive a key from its passkey') {
    super(detail);
    this.name = 'PrfUnsupportedError';
  }
}

/** Anything `PublicKeyCredential.getClientExtensionResults()` might hand back. */
type ExtensionResults = {
  prf?: { enabled?: boolean; results?: { first?: unknown; second?: unknown } };
};

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  // A DataView or a typed array over the right buffer is still the same bytes.
  if (ArrayBuffer.isView(value)) {
    const v = value as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}

/**
 * The first PRF output from a completed ceremony.
 *
 * Throws rather than returning null. A caller that got `null` here would have
 * to decide what to do with it, and the only safe decision is to stop — so the
 * decision is made once, here, where the reason can be stated.
 */
export function prfOutputFrom(results: unknown): Uint8Array {
  const prf = (results as ExtensionResults | null | undefined)?.prf;
  if (!prf) {
    throw new PrfUnsupportedError(
      'this device did not evaluate PRF. A passkey that cannot derive a key ' +
        'cannot open a vault, and there is no weaker way in.',
    );
  }
  const bytes = asBytes(prf.results?.first);
  if (!bytes) {
    // `enabled: true` with no result means the authenticator supports PRF but
    // was not asked to evaluate it — a caller that forgot the salt. Worth
    // distinguishing, because the remedy is a code change and not a new device.
    throw new PrfUnsupportedError(
      prf.enabled
        ? 'the passkey supports PRF but was not asked to evaluate it: no salt was sent'
        : 'this device did not evaluate PRF, so it cannot open a vault',
    );
  }
  if (bytes.length < 32) {
    throw new PrfUnsupportedError(
      `a PRF output of ${bytes.length} bytes is too short to key a vault`,
    );
  }
  return bytes;
}
