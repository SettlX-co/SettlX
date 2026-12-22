import { checkHybridSettings, hybridSetting, pqVerifierSetting, securexPqOf, type DealPq, type PqDealDeps } from './pq-deal';

const VERIFIER = '0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA';
const pqKey = { crv: 'secp256k1', address: '0x' + '11'.repeat(20), publicKey: '0x02' + '22'.repeat(32), pq: { scheme: 'ML-DSA-65', publicKey: '0x' + 'ab'.repeat(1952) } };
const plainKey = { crv: 'secp256k1', address: '0x' + '33'.repeat(20), publicKey: '0x02' + '44'.repeat(32) };

function deps(on: boolean, keys: Record<string, unknown> = {}, o: { binding?: { verifier: string } | null; stored?: DealPq } = {}) {
  const saved: Array<[string, unknown]> = [];
  const asked: string[] = [];
  const d: PqDealDeps = {
    hybridOn: () => on,
    keyOf: async (userId) => (keys[userId] as any) ?? null,
    chainBinding: async (escrowId) => { asked.push(escrowId); return o.binding === undefined ? { verifier: ZERO } : o.binding; },
    // First writer wins: `stored` stands for a decision another writer stored first.
    save: async (dealId, pq) => { saved.push([dealId, pq]); return o.stored !== undefined ? o.stored : pq; },
  };
  return { d, saved, asked };
}
const ZERO = '0x' + '00'.repeat(20);
const ESCROW = '0x' + 'aa'.repeat(32);
const deal = (over: any = {}) => ({ id: 'deal-1', buyerId: 'b', sellerId: 's', escrowContractId: null, context: {}, ...over });

describe('which SecureX deals are hybrid', () => {
  it('keeps a stored decision, hybrid or legacy, without asking anything', async () => {
    const { d, saved } = deps(false);
    expect(await securexPqOf(d, deal({ context: { securexPq: { scheme: 2 } } }))).toEqual({ scheme: 2 });
    expect(await securexPqOf(d, deal({ context: { securexPq: null } }))).toBeNull();
    expect(saved).toEqual([]);
  });

  it('makes a new deal hybrid when the switch is on and no party registered a key without one, and stores it', async () => {
    const { d, saved } = deps(true, { b: pqKey });
    expect(await securexPqOf(d, deal())).toEqual({ scheme: 2 });
    expect(saved).toEqual([['deal-1', { scheme: 2 }]]);
  });

  it('leaves a new deal legacy when the switch is off or a party registered a plain key', async () => {
    expect(await securexPqOf(deps(false).d, deal())).toBeNull();
    const { d, saved, asked } = deps(true, { b: pqKey, s: plainKey });
    expect(await securexPqOf(d, deal())).toBeNull();
    expect(saved).toEqual([['deal-1', null]]);
    expect(asked).toEqual([]);
  });

  it("decides a deal whose escrow exists from the escrow's own binding, switch or keys aside, and stores it", async () => {
    // A legacy escrow (zero verifier, or nothing answered): legacy, even with the switch on and both keys post-quantum.
    for (const binding of [{ verifier: ZERO }, null]) {
      const { d, saved, asked } = deps(true, { b: pqKey, s: pqKey }, { binding });
      expect(await securexPqOf(d, deal({ escrowContractId: ESCROW }))).toBeNull();
      expect(asked).toEqual([ESCROW]);
      expect(saved).toEqual([['deal-1', null]]);
    }
    // A hybrid escrow: hybrid, even with the switch off and a party's plain key (the chain is the record).
    const { d, saved } = deps(false, { b: plainKey }, { binding: { verifier: VERIFIER } });
    expect(await securexPqOf(d, deal({ escrowContractId: ESCROW }))).toEqual({ scheme: 2 });
    expect(saved).toEqual([['deal-1', { scheme: 2 }]]);
  });

  it('stores nothing when the escrow cannot be read: the read fails, and the next one decides', async () => {
    const saved: unknown[] = [];
    const d: PqDealDeps = {
      hybridOn: () => true, keyOf: async () => null,
      chainBinding: async () => { throw new Error('rpc down'); },
      save: async (_id, pq) => { saved.push(pq); return pq; },
    };
    await expect(securexPqOf(d, deal({ escrowContractId: ESCROW }))).rejects.toThrow('rpc down');
    expect(saved).toEqual([]);
  });

  it('answers the decision stored, not its own, when another writer stored one first', async () => {
    expect(await securexPqOf(deps(true, { b: pqKey }, { stored: null }).d, deal())).toBeNull();
    expect(await securexPqOf(deps(false, {}, { stored: { scheme: 2 } }).d, deal())).toEqual({ scheme: 2 });
  });
});

describe('the deployment switch', () => {
  afterEach(() => { delete process.env.SECUREX_HYBRID; delete process.env.SECUREX_PQ_VERIFIER; });
  it('is off when unset, on with a verifier, and refuses anything else', () => {
    expect(hybridSetting()).toBeNull();
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    expect(() => hybridSetting()).toThrow(/SECUREX_PQ_VERIFIER/);
    process.env.SECUREX_PQ_VERIFIER = VERIFIER.toLowerCase();
    expect(hybridSetting()).toEqual({ verifier: VERIFIER });
    process.env.SECUREX_HYBRID = 'slh-dsa';
    expect(() => hybridSetting()).toThrow(/ml-dsa-65/);
  });
});

describe('the published verifier', () => {
  afterEach(() => { delete process.env.SECUREX_HYBRID; delete process.env.SECUREX_PQ_VERIFIER; });
  it('is read whenever it is set, switch or not, checksummed; an in-flight hybrid deal is funded after the switch is off', () => {
    expect(pqVerifierSetting()).toBeNull();
    process.env.SECUREX_PQ_VERIFIER = VERIFIER.toLowerCase();
    expect(hybridSetting()).toBeNull();
    expect(pqVerifierSetting()).toBe(VERIFIER);
    process.env.SECUREX_PQ_VERIFIER = '0x1234';
    expect(() => pqVerifierSetting()).toThrow(/SECUREX_PQ_VERIFIER/);
  });
});

describe('the hybrid settings, checked at startup', () => {
  const SEED_ERROR = 'SECUREX_PLATFORM_PQ_SEED must be 32 bytes of 0x-prefixed hex';
  const okKey = () => ({ publicKey: new Uint8Array(1952) });
  const badKey = (msg: string) => () => { throw new Error(msg); };
  afterEach(() => { delete process.env.SECUREX_HYBRID; delete process.env.SECUREX_PQ_VERIFIER; });

  it('requires nothing new with the switch unset, and does not ask for the seat key', () => {
    const asked = jest.fn(badKey('not set'));
    expect(() => checkHybridSettings(asked)).not.toThrow();
    expect(asked).not.toHaveBeenCalled();
  });

  it('refuses a switch value other than ml-dsa-65', () => {
    process.env.SECUREX_HYBRID = 'slh-dsa';
    process.env.SECUREX_PQ_VERIFIER = VERIFIER;
    expect(() => checkHybridSettings(okKey)).toThrow(/SECUREX_HYBRID must be ml-dsa-65/);
  });

  it('refuses the switch on without a valid verifier', () => {
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    expect(() => checkHybridSettings(okKey)).toThrow(/SECUREX_PQ_VERIFIER/);
    process.env.SECUREX_PQ_VERIFIER = '0x' + '12'.repeat(19);
    expect(() => checkHybridSettings(okKey)).toThrow(/SECUREX_PQ_VERIFIER/);
  });

  it('refuses a verifier that is set but not an address, switch or not', () => {
    process.env.SECUREX_PQ_VERIFIER = 'not-an-address';
    expect(() => checkHybridSettings(okKey)).toThrow(/SECUREX_PQ_VERIFIER/);
  });

  it("refuses the switch on without the SettlX seat's post-quantum seed, or with a malformed one, never echoing it", () => {
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    process.env.SECUREX_PQ_VERIFIER = VERIFIER;
    const secret = '0x' + 'zz'.repeat(32);
    for (const thrown of ['SECUREX_PLATFORM_PQ_SEED is not set', `${SEED_ERROR} ${secret}`]) {
      let msg = '';
      try { checkHybridSettings(badKey(thrown)); } catch (e: any) { msg = e.message; expect(e.cause).toBeUndefined(); }
      expect(msg).toMatch(/SECUREX_PLATFORM_PQ_SEED/);
      expect(msg).not.toContain('zz');
    }
  });

  it('refuses a malformed retired seed whatever the switch, and lets a valid list through', () => {
    const msg = 'SECUREX_PLATFORM_PQ_SEEDS_RETIRED entry 2 must be 32 bytes of 0x-prefixed hex';
    expect(() => checkHybridSettings(okKey, badKey(msg))).toThrow(msg);
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    process.env.SECUREX_PQ_VERIFIER = VERIFIER;
    expect(() => checkHybridSettings(okKey, badKey(msg))).toThrow(msg);
    const listed = jest.fn(() => []);
    expect(() => checkHybridSettings(okKey, listed)).not.toThrow();
    expect(listed).toHaveBeenCalledTimes(1);
  });

  it('passes with the switch on, a valid verifier and a seat key that derives', () => {
    process.env.SECUREX_HYBRID = 'ml-dsa-65';
    process.env.SECUREX_PQ_VERIFIER = VERIFIER.toLowerCase();
    const asked = jest.fn(okKey);
    expect(() => checkHybridSettings(asked)).not.toThrow();
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
