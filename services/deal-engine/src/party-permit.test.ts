import { checkPartyPermit, type PermitGateDeps } from './party-permit';

const pubCrypto = { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia' };
const HOLDER = '0x' + '12'.repeat(20);

/** A fake hot wallet: whether it may collect, and what applying a permit does. */
function fake(over: Partial<PermitGateDeps> & { collectable?: boolean; applyOk?: boolean } = {}) {
  const applied: unknown[] = [];
  let collectable = over.collectable ?? false;
  const deps: PermitGateDeps = {
    payoutReady: true,
    holder: async () => HOLDER,
    canCollect: async () => collectable,
    apply: async (_h, given) => {
      applied.push(given);
      if (over.applyOk === false) return { ok: false, status: 400, code: 'SIGNATURE_INVALID', error: 'the signature does not match your key for this deal' };
      collectable = true;
      return { ok: true };
    },
    ...over,
  };
  return { deps, applied };
}

describe('the payout and refund permit gate', () => {
  it('refuses the seller without a payout permit, and the buyer without a refund permit', async () => {
    expect(await checkPartyPermit(pubCrypto, 'SELLER', undefined, fake().deps))
      .toEqual(expect.objectContaining({ ok: false, status: 409, code: 'PAYOUT_PERMIT_REQUIRED' }));
    expect(await checkPartyPermit(pubCrypto, 'BUYER', {}, fake().deps))
      .toEqual(expect.objectContaining({ ok: false, status: 409, code: 'REFUND_PERMIT_REQUIRED' }));
  });

  it('applies a given permit, then lets the party through', async () => {
    const f = fake();
    const given = { signature: '0xsig', deadline: '9999999999' };
    expect(await checkPartyPermit(pubCrypto, 'SELLER', given, f.deps)).toEqual({ ok: true });
    expect(f.applied).toEqual([given]);
  });

  it('a party whose address is already collectable needs no new permit, and none is applied', async () => {
    const f = fake({ collectable: true });
    expect(await checkPartyPermit(pubCrypto, 'BUYER', { signature: '0xsig', deadline: '1' }, f.deps)).toEqual({ ok: true });
    expect(f.applied).toEqual([]);
  });

  it('a permit that does not check out is refused with its own code', async () => {
    const r = await checkPartyPermit(pubCrypto, 'BUYER', { signature: '0xbad', deadline: '9999999999' }, fake({ applyOk: false }).deps);
    expect(r).toEqual(expect.objectContaining({ ok: false, status: 400, code: 'SIGNATURE_INVALID' }));
    if (!r.ok) expect(r.error).toMatch(/^refund permit:/);
  });

  it('a deployment that cannot pay a public deal out says so, not that a permit is missing', async () => {
    const f = fake({ payoutReady: false });
    expect(await checkPartyPermit(pubCrypto, 'SELLER', { signature: '0xsig', deadline: '9' }, f.deps))
      .toEqual(expect.objectContaining({ ok: false, code: 'PUBLIC_FUNDING_NOT_READY' }));
    expect(f.applied).toEqual([]);
  });

  it('asks for the deal key first', async () => {
    expect(await checkPartyPermit(pubCrypto, 'SELLER', undefined, fake({ holder: async () => null }).deps))
      .toEqual(expect.objectContaining({ ok: false, code: 'DEAL_KEY_REQUIRED' }));
  });

  it('a secure deal and a public fiat deal never reach the chain', async () => {
    const touched: string[] = [];
    const deps = fake({
      payoutReady: false,
      holder: async () => { touched.push('holder'); return HOLDER; },
      canCollect: async () => { touched.push('canCollect'); return false; },
    }).deps;
    expect(await checkPartyPermit({ privacy: 'SECURE', rail: 'CRYPTO' }, 'SELLER', undefined, deps)).toEqual({ ok: true });
    expect(await checkPartyPermit({ privacy: 'PUBLIC', rail: 'FIAT' }, 'BUYER', undefined, deps)).toEqual({ ok: true });
    expect(touched).toEqual([]);
  });
});
