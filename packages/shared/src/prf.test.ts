import { PrfUnsupportedError, prfOutputFrom } from './prf';

const thirtyTwo = () => new Uint8Array(32).fill(9);

describe('prfOutputFrom', () => {
  it('reads the first result from an ArrayBuffer, which is what browsers return', () => {
    const buf = thirtyTwo().buffer;
    expect(Array.from(prfOutputFrom({ prf: { results: { first: buf } } })))
      .toEqual(Array.from(thirtyTwo()));
  });

  it('accepts a Uint8Array too', () => {
    expect(prfOutputFrom({ prf: { results: { first: thirtyTwo() } } })).toHaveLength(32);
  });

  it('reads a view without copying the rest of its buffer', () => {
    // A DataView or a subarray is still the same bytes. Getting this wrong
    // yields a key derived from neighbouring memory, which decrypts nothing
    // and looks like a corrupt vault.
    const backing = new Uint8Array(64).fill(1);
    backing.fill(9, 16, 48);
    const view = backing.subarray(16, 48);
    expect(Array.from(prfOutputFrom({ prf: { results: { first: view } } })))
      .toEqual(Array.from(thirtyTwo()));
  });

  it('names the failure when the authenticator did not evaluate PRF', () => {
    expect(() => prfOutputFrom({})).toThrow(PrfUnsupportedError);
    expect(() => prfOutputFrom(undefined)).toThrow(/no weaker way in/);
  });

  it('distinguishes a missing salt from an incapable device', () => {
    // Different remedies: one is a code change, the other is a new laptop.
    expect(() => prfOutputFrom({ prf: { enabled: true } })).toThrow(/no salt was sent/);
    expect(() => prfOutputFrom({ prf: { enabled: false } })).toThrow(/cannot open a vault/);
  });

  it('refuses an output too short to key a vault', () => {
    expect(() => prfOutputFrom({ prf: { results: { first: new Uint8Array(8) } } }))
      .toThrow(/too short/);
  });

  it('never returns a zero-length result silently', () => {
    expect(() => prfOutputFrom({ prf: { results: { first: new ArrayBuffer(0) } } }))
      .toThrow(PrfUnsupportedError);
  });
});
