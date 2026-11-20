import { webcrypto } from 'crypto';
import { DEVICE_HOLDER_STORAGE_KEY, deviceHolderKey, type KeyStore } from './device-holder';

if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;

/** A `Storage`-shaped map. The real one is `localStorage`. */
function memoryStore(seed: Record<string, string> = {}): KeyStore {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
}

describe('deviceHolderKey', () => {
  it('creates a keypair on first use and reuses it after', () => {
    const store = memoryStore();
    const a = deviceHolderKey(store);
    const b = deviceHolderKey(store);
    expect(a.privateKey).toBe(b.privateKey);
    expect(a.publicKey).toBe(b.publicKey);
  });

  it('returns a compressed secp256k1 public key, which is what ECIES wraps to', () => {
    // The share crypto wraps to compressed secp256k1. An uncompressed key here
    // would be accepted by ethers and rejected by the wrapping, at vault
    // creation, for a user who has done nothing wrong.
    expect(deviceHolderKey(memoryStore()).publicKey).toMatch(/^0x0[23][0-9a-f]{64}$/);
  });

  it('persists under a versioned key so a format change is a new key, not a crash', () => {
    const store = memoryStore();
    deviceHolderKey(store);
    expect(store.getItem(DEVICE_HOLDER_STORAGE_KEY)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('replaces a corrupted entry rather than throwing', () => {
    // A browser that cannot produce a device share is still a browser the user
    // can work in: recovery survives losing this share. Throwing here would
    // lock them out of a session over a value they never touched.
    const store = memoryStore({ [DEVICE_HOLDER_STORAGE_KEY]: 'not-a-key' });
    expect(() => deviceHolderKey(store)).not.toThrow();
    expect(deviceHolderKey(store).publicKey).toMatch(/^0x0[23]/);
  });

  it('gives different browsers different keys', () => {
    expect(deviceHolderKey(memoryStore()).publicKey)
      .not.toBe(deviceHolderKey(memoryStore()).publicKey);
  });

  it('survives a store that throws, without losing the key for this tab', () => {
    // Private windows and blocked site data make localStorage throw. The share
    // is then not persisted, which recovery survives; failing the whole vault
    // creation would not be survivable.
    const throwing: KeyStore = {
      getItem: () => { throw new Error('site data blocked'); },
      setItem: () => { throw new Error('site data blocked'); },
    };
    const a = deviceHolderKey(throwing);
    expect(a.publicKey).toMatch(/^0x0[23]/);
  });
});
