import { ethers } from 'ethers';

/**
 * This browser's vault-share key.
 *
 * ## Why it is stored rather than derived
 *
 * Its whole job is to survive the loss of the passkey. A device share derived
 * from the passkey — or from anything the passkey protects — would back up
 * nothing: the case it exists for is exactly the case where that input is
 * gone.
 *
 * So it is a random key, written once, and kept. Clearing site data destroys
 * it. That is the documented cost of the device holder and it is why the
 * user's exported share exists as a last resort: losing both is the one state
 * recovery cannot reach.
 *
 * ## Why secp256k1 and not the chain's curve
 *
 * `@securex/core` wraps shares to compressed secp256k1 public keys with ECIES.
 * This key never signs anything and never touches a chain — it is a key
 * *wrapping* key, and its curve is dictated by the share crypto rather than by
 * where the user's deals settle.
 */

export const DEVICE_HOLDER_STORAGE_KEY = 'settlx.device-holder.v1';

/**
 * The slice of `Storage` this needs.
 *
 * Narrowed to two methods so it can be tested without a DOM, and so callers in
 * `packages/shared` — which is bundled for the browser but built in Node —
 * never reach for a global that may not exist.
 */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DeviceHolder {
  /** Compressed secp256k1, the form ECIES wraps to. */
  readonly publicKey: string;
  readonly privateKey: string;
}

function fromPrivateKey(privateKey: string): DeviceHolder {
  const w = new ethers.Wallet(privateKey);
  return { publicKey: w.signingKey.compressedPublicKey, privateKey: w.privateKey };
}

/**
 * The device share key for this browser, creating it on first use.
 *
 * Never throws for a storage problem. A private window, blocked site data or a
 * corrupted entry all produce a fresh in-memory key instead: the share simply
 * is not persisted, which recovery survives because two of three still works.
 * Failing here would stop a user creating a vault at all, over a value they
 * never chose and cannot fix.
 */
export function deviceHolderKey(store: KeyStore): DeviceHolder {
  let stored: string | null = null;
  try {
    stored = store.getItem(DEVICE_HOLDER_STORAGE_KEY);
  } catch {
    // Site data is unreadable. Fall through to a fresh key.
  }

  if (stored) {
    try {
      return fromPrivateKey(stored);
    } catch {
      // A corrupted entry is indistinguishable from none, and overwriting it
      // loses this device's share — survivable — where throwing is not.
    }
  }

  const fresh = ethers.Wallet.createRandom();
  try {
    store.setItem(DEVICE_HOLDER_STORAGE_KEY, fresh.privateKey);
  } catch {
    // Not persisted. This tab still has a usable share for the split it is
    // about to perform; the next tab will generate its own.
  }
  return fromPrivateKey(fresh.privateKey);
}
