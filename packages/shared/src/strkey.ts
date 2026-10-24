/**
 * Stellar strkey, for the two operations this workspace needs.
 *
 * Owned rather than imported. `@stellar/stellar-sdk` has this, and pulling it
 * into `@settlx/shared` would put the whole SDK into a browser bundle for two
 * functions. The format is small and fully pinned by the tests, which check
 * against an address the real SDK produced rather than against this code's own
 * output — an encoder that is merely self-consistent yields addresses that
 * round-trip locally and are rejected by the network.
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Version byte 6 << 3 = 0x30, which base32-encodes to a leading 'G'. */
const VERSION_ACCOUNT = 6 << 3;

/** CRC16-XModem, which is what strkey appends. */
function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    let code = (crc >>> 8) & 0xff;
    code ^= b & 0xff;
    code ^= code >>> 4;
    crc = ((crc << 8) & 0xffff) ^ ((code << 12) & 0xffff) ^ ((code << 5) & 0xffff) ^ code;
    crc &= 0xffff;
  }
  return crc & 0xffff;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error(`invalid base32 character ${JSON.stringify(ch)} in address`);
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/** A raw 32-byte Ed25519 public key as a Stellar `G...` address. */
export function encodeEd25519PublicKey(raw: Uint8Array): string {
  if (raw.length !== 32) {
    throw new Error(`an Ed25519 public key is 32 bytes, got ${raw.length}`);
  }
  const payload = new Uint8Array(33);
  payload[0] = VERSION_ACCOUNT;
  payload.set(raw, 1);

  const sum = crc16(payload);
  const full = new Uint8Array(35);
  full.set(payload);
  full[33] = sum & 0xff;          // little-endian, per the format
  full[34] = (sum >>> 8) & 0xff;
  return base32Encode(full);
}

/** The raw 32 bytes behind a `G...` address. */
export function decodeEd25519PublicKey(address: string): Uint8Array {
  const bytes = base32Decode(address);
  if (bytes.length !== 35) {
    throw new Error(`a Stellar account address decodes to 35 bytes, got ${bytes.length}`);
  }
  if (bytes[0] !== VERSION_ACCOUNT) {
    // Seeds ('S...') are the same length and a different thing entirely.
    // Accepting one would mean an address field quietly holding a private key.
    throw new Error(
      `not an account address: version byte 0x${bytes[0].toString(16)}, expected 0x${VERSION_ACCOUNT.toString(16)}`,
    );
  }
  const payload = bytes.subarray(0, 33);
  const given = bytes[33] | (bytes[34] << 8);
  // Without this, one mistyped character decodes to a different but perfectly
  // well-formed key — and a payout goes to an address nobody holds.
  if (crc16(payload) !== given) {
    throw new Error('address checksum does not match: this is not a valid Stellar address');
  }
  return payload.subarray(1);
}

/**
 * Is this a Stellar account address at all?
 *
 * Exists because a wallet address is not always a Stellar one. SettlX settles
 * on Stellar in one deployment and on SecureX — an EVM chain, so `0x…` and 20
 * bytes — in another, and the Wallet screen was asking Horizon about whichever
 * address it happened to be holding. Horizon answered 400 for every SecureX
 * address, repeatedly, which read in the console as a broken wallet and was
 * really a question asked of the wrong chain.
 *
 * Deliberately the full decode rather than a `startsWith('G')` test: the
 * length, the version byte and the CRC are what distinguish an address from a
 * seed or a typo, and a cheap prefix check would pass all three.
 */
export function isEd25519PublicKey(address: string): boolean {
  try {
    decodeEd25519PublicKey(address);
    return true;
  } catch {
    return false;
  }
}
