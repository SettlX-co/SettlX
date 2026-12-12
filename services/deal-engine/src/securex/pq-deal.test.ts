import { hybridSetting, securexPqOf, type PqDealDeps } from './pq-deal';

const VERIFIER = '0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA';
const pqKey = { crv: 'secp256k1', address: '0x' + '11'.repeat(20), publicKey: '0x02' + '22'.repeat(32), pq: { scheme: 'ML-DSA-65', publicKey: '0x' + 'ab'.repeat(1952) } };
const plainKey = { crv: 'secp256k1', address: '0x' + '33'.repeat(20), publicKey: '0x02' + '44'.repeat(32) };

function deps(on: boolean, keys: Record<string, unknown> = {}) {
  const saved: Array<[string, unknown]> = [];
  const d: PqDealDeps = {
    hybridOn: () => on,
    keyOf: async (userId) => (keys[userId] as any) ?? null,
    save: async (dealId, pq) => { saved.push([dealId, pq]); },
  };
  return { d, saved };
}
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

  it('leaves a deal legacy when the switch is off, its escrow exists, or a party registered a plain key', async () => {
    expect(await securexPqOf(deps(false).d, deal())).toBeNull();
    expect(await securexPqOf(deps(true).d, deal({ escrowContractId: '0x' + 'aa'.repeat(32) }))).toBeNull();
    const { d, saved } = deps(true, { b: pqKey, s: plainKey });
    expect(await securexPqOf(d, deal())).toBeNull();
    expect(saved).toEqual([['deal-1', null]]);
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
