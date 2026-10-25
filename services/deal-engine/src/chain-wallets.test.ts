import { activeChain, provisionAddress, chainOf } from './chain-wallets';

const ORIGINAL = process.env.CHAIN;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CHAIN;
  else process.env.CHAIN = ORIGINAL;
});

describe('activeChain', () => {
  it('defaults to stellar, the incumbent', () => {
    delete process.env.CHAIN;
    expect(activeChain()).toBe('stellar');
  });

  it('refuses a value it does not recognise instead of picking one', () => {
    // A typo in a deployment's env must not silently settle deals on a chain
    // nobody chose. `CHAIN=securx` should stop the service, not fall through
    // to Stellar and quietly provision funded accounts on it.
    process.env.CHAIN = 'securx';
    expect(() => activeChain()).toThrow(/must be "stellar" or "securex"/);
  });

  it('is case- and whitespace-insensitive, because env files are hand-edited', () => {
    process.env.CHAIN = ' SecureX ';
    expect(activeChain()).toBe('securex');
  });
});

describe('provisionAddress on SecureX', () => {
  beforeEach(() => { process.env.CHAIN = 'securex'; });

  it('returns a well-formed address with no Stellar concepts attached', async () => {
    const w = await provisionAddress();
    expect(w.publicKey).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // Trustlines and a disabled master key are Stellar's. Reporting them as
    // true here would tell the rest of the service that setup it never did had
    // happened -- and nothing downstream would ever find out otherwise.
    expect(w.usdcTrustline).toBe(false);
    expect(w.eurcTrustline).toBe(false);
    expect(w.masterKeyDisabled).toBe(false);
  });

  it('marks the address UNCLAIMED, so placeholders are findable in one query', async () => {
    // These rows are a staging post until the client registers the key it
    // actually holds. If they were indistinguishable from real addresses,
    // nobody could answer "which deals are still pointing at a placeholder?"
    expect((await provisionAddress()).status).toBe('UNCLAIMED');
  });

  it('gives a different address every time', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) seen.add((await provisionAddress()).publicKey);
    expect(seen.size).toBe(20);
  });

  it('DISCARDS the private key: the address is one nobody can sign with', async () => {
    // The load-bearing property, and the reason this is safe rather than lazy.
    //
    // The platform cannot know a party's real address until that party's
    // browser registers it, and it must not invent one: an address the
    // platform holds the key to is an address the platform can sign as, which
    // makes the escrow's 2-of-3 decorative. An unsignable placeholder fails
    // closed instead -- if any path mistakes it for a party address, the
    // escrow rejects the signature and the deal stops.
    //
    // Asserted structurally, because that is the only way to assert it: the
    // returned shape has nowhere to put a private key, so no caller can
    // obtain one, whatever the implementation does internally.
    const w = await provisionAddress();
    expect(Object.keys(w).sort()).toEqual([
      'eurcTrustline', 'masterKeyDisabled', 'publicKey', 'status', 'usdcTrustline',
    ]);
    expect(JSON.stringify(w)).not.toMatch(/privateKey|mnemonic|secret/i);
  });

  it('does not touch @settlx/settlement', async () => {
    // Stellar's provisioning creates and funds an account and costs real XLM.
    // If this path ever reached it, a SecureX deployment would be spending on
    // a chain it does not use -- and would fail wherever Stellar credentials
    // are absent, which on a SecureX deployment is everywhere.
    jest.resetModules();
    const settlement = require.resolve('@settlx/settlement');
    const before = require.cache[settlement];
    await provisionAddress();
    expect(require.cache[settlement]).toBe(before);
  });
});

describe('chainOf', () => {
  it('reads the chain stamped on the deal', () => {
    expect(chainOf({ settlementChain: 'securex' })).toBe('securex');
    expect(chainOf({ settlementChain: 'stellar' })).toBe('stellar');
  });

  // Every deal written before the column existed settled on Stellar, except
  // the SecureX demo's, which recorded its chain in the context instead.
  it('treats an unstamped deal as Stellar, unless the demo marked it', () => {
    expect(chainOf({})).toBe('stellar');
    expect(chainOf({ context: { chain: 'securex' } })).toBe('securex');
  });

  // Switching a deployment to SecureX must not move deals already on Stellar.
  it('does not follow the deployment setting', () => {
    process.env.CHAIN = 'securex';
    expect(chainOf({ settlementChain: 'stellar' })).toBe('stellar');
  });
});
