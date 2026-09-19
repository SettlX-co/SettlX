import {
  accountSalt,
  dealSalt,
  derivePrivateKey,
  isValidScalar,
  toHex,
  webcryptoPbkdf2,
  type Pbkdf2,
} from './deal-key';

const b = (hex: string) => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** n, the group order: the first value that is NOT a valid private key. */
const N_HEX = 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141';

describe('isValidScalar', () => {
  // These are the whole reason the function is exported. PBKDF2 cannot be
  // asked to produce zero or an out-of-range scalar, so going through the
  // derivation could never reach either branch -- and an untested branch in
  // key derivation is one that fails for one user, once, unreproducibly.
  it('rejects zero', () => {
    expect(isValidScalar(b('00'.repeat(32)))).toBe(false);
  });

  it('rejects n itself', () => {
    // Off-by-one country. A private key must be strictly less than n; a `<=`
    // here would admit n, whose public point is the identity.
    expect(isValidScalar(b(N_HEX))).toBe(false);
  });

  it('accepts n - 1', () => {
    expect(isValidScalar(b(N_HEX.slice(0, 62) + '40'))).toBe(true);
  });

  it('rejects everything above n, including all-ones', () => {
    expect(isValidScalar(b('ff'.repeat(32)))).toBe(false);
  });

  it('accepts one', () => {
    expect(isValidScalar(b('00'.repeat(31) + '01'))).toBe(true);
  });

  it('rejects a seed that is not 32 bytes, on LENGTH and not on value', () => {
    // These two are chosen so that the length guard is the ONLY thing that can
    // reject them. The first version of this test used 31 zero bytes and 33
    // 0x01 bytes -- but 31 zeros is the scalar 0 and 33 bytes of 0x01 is far
    // above n, so both were already rejected on value, and deleting the length
    // guard entirely left the suite green. An inert test for a real guard.
    //
    // 31 bytes of 0x11 is the perfectly valid scalar 0x1111...11, just eight
    // bits short of a key. 33 bytes with a leading zero is the same valid
    // scalar with a byte of padding. Both must be refused anyway: a caller
    // that hands over the wrong length has a bug, and silently accepting it
    // yields a key with less entropy than the caller believes it has.
    expect(isValidScalar(b('11'.repeat(31)))).toBe(false);
    expect(isValidScalar(b('00' + '11'.repeat(32)))).toBe(false);
  });
});

describe('derivePrivateKey', () => {
  it('uses the bare salt when the first attempt is valid', async () => {
    const seen: string[] = [];
    const stub: Pbkdf2 = async (_p, salt) => {
      seen.push(salt);
      return b('11'.repeat(32));
    };
    const key = await derivePrivateKey(stub, 'correct horse', 'settlx:deal:d1');
    expect(seen).toEqual(['settlx:deal:d1']);
    expect(toHex(key)).toBe(`0x${'11'.repeat(32)}`);
  });

  it('re-derives with a counter when the first attempt is not a valid scalar', async () => {
    // The branch that will never run in production and must work anyway. A
    // derivation that throws for one unlucky passphrase leaves that user
    // permanently unable to open their deal, with nothing to reproduce.
    const seen: string[] = [];
    const stub: Pbkdf2 = async (_p, salt) => {
      seen.push(salt);
      return salt.endsWith(':1') ? b('22'.repeat(32)) : b('00'.repeat(32));
    };
    const key = await derivePrivateKey(stub, 'pw', 'settlx:deal:d1');
    expect(seen).toEqual(['settlx:deal:d1', 'settlx:deal:d1:1']);
    expect(toHex(key)).toBe(`0x${'22'.repeat(32)}`);
  });

  it('refuses a pbkdf2 that does not return 32 bytes', async () => {
    // Silently accepting 16 bytes would produce a key with half the entropy
    // its caller believes it has, and it would still sign and still verify.
    const short: Pbkdf2 = async () => b('11'.repeat(16));
    await expect(derivePrivateKey(short, 'pw', 'settlx:deal:d1')).rejects.toThrow(/not 32/);
  });

  it('gives up rather than looping forever on a broken pbkdf2', async () => {
    const always: Pbkdf2 = async () => b('00'.repeat(32));
    await expect(derivePrivateKey(always, 'pw', 'settlx:deal:d1')).rejects.toThrow(/256 derivations/);
  });
});

describe('the derivation as a whole, over real PBKDF2', () => {
  it('is deterministic: the same passphrase and deal give the same key', async () => {
    const a = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-1'));
    const c = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-1'));
    expect(toHex(a)).toBe(toHex(c));
  });

  it('gives a DIFFERENT key per deal, which is the entire point', async () => {
    // "A wallet minted for each deal." If this ever fails, every deal of a
    // user shares one address and an observer links them by reading the chain.
    const one = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-1'));
    const two = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-2'));
    expect(toHex(one)).not.toBe(toHex(two));
  });

  it('separates a deal key from the account key of the same user', async () => {
    const acct = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', accountSalt('u1'));
    const deal = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('u1'));
    // The salts differ by prefix, not only by id -- otherwise account `u1` and
    // deal `u1` would collide, and the namespaces are caller-supplied strings.
    expect(toHex(acct)).not.toBe(toHex(deal));
  });

  it('gives a different key for a different passphrase on the same deal', async () => {
    const one = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-1'));
    const two = await derivePrivateKey(webcryptoPbkdf2, 'staple battery', dealSalt('deal-1'));
    expect(toHex(one)).not.toBe(toHex(two));
  });

  it('is pinned to a vector, so a parameter change cannot pass silently', async () => {
    // PBKDF2 iteration count, hash and salt encoding are all invisible in the
    // output: change any of them and every existing key changes with it, every
    // registered public key stops matching, and every test above still passes
    // because they only compare derivations to each other. This one does not.
    const key = await derivePrivateKey(webcryptoPbkdf2, 'correct horse', dealSalt('deal-1'));
    expect(toHex(key)).toBe(VECTOR_DEAL_1);
  });
});

/**
 * Generated once, with the parameters this module documents: PBKDF2-SHA256,
 * 210,000 iterations, 256 bits, salt `settlx:deal:deal-1`, passphrase
 * `correct horse`. If this constant has to change, a deployed user's keys
 * changed with it.
 */
const VECTOR_DEAL_1 = '0x77215d5631dee884bc1d957f90195460a369442bb40987022a62ede62ee32779';
