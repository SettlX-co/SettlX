import { PartyKeyMissingError, partyCustody, resolvePartyAddress } from './party-address';

const VAULT_ADDR = 'GD4B3GHI5NNCCV2Y3X5BB7EFGOJDVR243RROUKMQPD5MIQAHXDPBJK2T';
const CUSTODIAL = 'GB6XRLU6DFSPHEVN6YJMXIX4BI5ZMHKR776I2ZVKIMF32I354SQ4FYBW';

const saved = process.env.PARTY_CUSTODY;
afterEach(() => {
  if (saved === undefined) delete process.env.PARTY_CUSTODY;
  else process.env.PARTY_CUSTODY = saved;
});

describe('partyCustody', () => {
  it('defaults to platform', () => {
    delete process.env.PARTY_CUSTODY;
    expect(partyCustody()).toBe('platform');
  });

  it('accepts vault', () => {
    process.env.PARTY_CUSTODY = 'vault';
    expect(partyCustody()).toBe('vault');
  });

  // A typo falling back to `platform` would keep the platform signing for
  // parties on a deployment that meant to stop, with nothing downstream
  // looking wrong.
  it('throws on an unrecognised value rather than defaulting', () => {
    process.env.PARTY_CUSTODY = 'valut';
    expect(() => partyCustody()).toThrow(/must be "platform" or "vault"/);
  });
});

describe('resolvePartyAddress', () => {
  const makeDeps = (over: Partial<Record<string, unknown>> = {}) => ({
    walletForDeal: jest.fn(async () => CUSTODIAL),
    getSigningKey: jest.fn(async () => ({
      publicKeyJwk: { crv: 'ed25519', publicKey: 'aa'.repeat(32), address: VAULT_ADDR },
    })),
    ...over,
  }) as any;

  it('uses the custodial wallet under platform custody', async () => {
    process.env.PARTY_CUSTODY = 'platform';
    const deps = makeDeps();
    expect(await resolvePartyAddress(deps, 'u1', 'd1', { mayCreate: true })).toBe(CUSTODIAL);
    expect(deps.walletForDeal).toHaveBeenCalledWith('u1', 'd1', { mayCreate: true });
    expect(deps.getSigningKey).not.toHaveBeenCalled();
  });

  it('uses the registered key under vault custody', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const deps = makeDeps();
    expect(await resolvePartyAddress(deps, 'u1', 'd1', { mayCreate: true })).toBe(VAULT_ADDR);
    expect(deps.getSigningKey).toHaveBeenCalledWith('u1', 'd1');
    // Creating a custodial wallet here would provision one nobody ever uses
    // and pay its reserves.
    expect(deps.walletForDeal).not.toHaveBeenCalled();
  });

  // The failure that matters most. Falling back would name an address the
  // party does not hold, on an escrow about to be funded.
  it('refuses rather than falling back when no key is registered', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const deps = makeDeps({ getSigningKey: jest.fn(async () => null) });
    await expect(resolvePartyAddress(deps, 'u1', 'd1', {}))
      .rejects.toThrow(PartyKeyMissingError);
    expect(deps.walletForDeal).not.toHaveBeenCalled();
  });

  it('refuses a secp256k1 key, which is a SecureX address', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const deps = makeDeps({
      getSigningKey: jest.fn(async () => ({
        publicKeyJwk: { crv: 'secp256k1', publicKey: '0x02' + 'aa'.repeat(32), address: '0xabc' },
      })),
    });
    await expect(resolvePartyAddress(deps, 'u1', 'd1', {})).rejects.toThrow(/not ed25519/);
  });

  it('refuses a record with no address', async () => {
    process.env.PARTY_CUSTODY = 'vault';
    const deps = makeDeps({
      getSigningKey: jest.fn(async () => ({ publicKeyJwk: { crv: 'ed25519', publicKey: 'aa' } })),
    });
    await expect(resolvePartyAddress(deps, 'u1', 'd1', {})).rejects.toThrow(/not ed25519/);
  });
});
