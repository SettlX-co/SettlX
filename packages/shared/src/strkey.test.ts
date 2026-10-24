import { encodeEd25519PublicKey, decodeEd25519PublicKey, isEd25519PublicKey } from './strkey';

/**
 * Generated with `@stellar/stellar-sdk` rather than copied from a document:
 *
 *   Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1))
 *
 * Pinning against the real encoder is the point. An implementation that is
 * merely self-consistent produces addresses that round-trip here and are
 * rejected by the network.
 */
const RAW = Buffer.from('8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c', 'hex');
const ADDR = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';

describe('strkey', () => {
  it('encodes a known key to the address stellar-sdk produces', () => {
    expect(encodeEd25519PublicKey(RAW)).toBe(ADDR);
  });

  it('round-trips', () => {
    expect(Buffer.from(decodeEd25519PublicKey(ADDR))).toEqual(RAW);
  });

  it('produces a 56-character G address', () => {
    expect(ADDR).toHaveLength(56);
    expect(encodeEd25519PublicKey(new Uint8Array(32).fill(9))).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it('refuses an address whose checksum does not match', () => {
    // One character changed. Without the CRC this decodes to a different but
    // perfectly well-formed key, and a payout goes to an address nobody holds.
    const bad = ADDR.slice(0, -1) + (ADDR.endsWith('R') ? 'S' : 'R');
    expect(() => decodeEd25519PublicKey(bad)).toThrow(/checksum/);
  });

  it('refuses a seed address, which is the same length and a different thing', () => {
    // 'S...' is a SECRET seed. Accepting one here would mean an address field
    // silently holding a private key.
    const secret = 'SAFGAMN5Z6IHVI3IVEPIILS7ITZDYSCEPLN4FN5Z3IY63DRH4CIYEV2B';
    expect(() => decodeEd25519PublicKey(secret)).toThrow(/not an account address/);
  });

  it('refuses the wrong payload length', () => {
    expect(() => encodeEd25519PublicKey(new Uint8Array(31))).toThrow(/32 bytes/);
    expect(() => encodeEd25519PublicKey(new Uint8Array(33))).toThrow(/32 bytes/);
  });

  it('refuses characters that are not base32', () => {
    expect(() => decodeEd25519PublicKey('G' + '1'.repeat(55))).toThrow(/base32/);
  });
});

describe('isEd25519PublicKey', () => {
  // The suite's own verified vector, not a value copied from a document.

  it('accepts a real account address', () => {
    expect(isEd25519PublicKey(ADDR)).toBe(true);
  });

  // The case that caused this to exist: a SecureX address handed to code that
  // assumed Stellar, and sent to Horizon, which answered 400 every time.
  it('rejects an EVM address', () => {
    expect(isEd25519PublicKey('0xc43db6f44EfCb108497267E3Cc78233A08a8Df02')).toBe(false);
  });

  it('rejects a seed, which is the same length and a private key', () => {
    expect(isEd25519PublicKey(`S${ADDR.slice(1)}`)).toBe(false);
  });

  it('rejects a mistyped address whose checksum no longer matches', () => {
    const typo = `${ADDR.slice(0, 10)}${ADDR[10] === 'A' ? 'B' : 'A'}${ADDR.slice(11)}`;
    expect(isEd25519PublicKey(typo)).toBe(false);
  });

  it('rejects empty and obvious rubbish without throwing', () => {
    for (const v of ['', 'G', 'not an address', '12345']) {
      expect(isEd25519PublicKey(v)).toBe(false);
    }
  });
});
