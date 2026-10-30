import { eraseClosedDeals, type EraserDeps, type OnChainDeal } from './eraser';

const ZERO = '0x0000000000000000000000000000000000000000';

function world(over: Partial<{ state: string; balances: Record<string, bigint>; pending: number; partySig: boolean; closedAgoMs: number; privacy: string | null }> = {}) {
  const calls: string[] = [];
  const attested = new Set<bigint>();
  let chain: OnChainDeal = { state: over.state ?? 'Settled', buyer: '0xB', seller: '0xS' };
  const balances = over.balances ?? {};
  const deps: EraserDeps = {
    candidates: async () => [{
      id: 'd1', closedAt: new Date(Date.now() - (over.closedAgoMs ?? 600_000)),
      ...(over.privacy !== undefined ? { privacy: over.privacy } : {}),
    }],
    readDeal: async () => { calls.push('read'); return chain; },
    balance: async (a) => balances[a] ?? 0n,
    pendingWithdrawals: async () => over.pending ?? 0,
    partyAttestation: async () => (over.partySig === false ? null : { nonce: 702n, signature: '0xseller' }),
    platformAttestation: async () => ({ nonce: 703n, signature: '0xplatform' }),
    attest: async (_id, nonce) => {
      calls.push(`attest ${nonce}`);
      attested.add(nonce);
      if (attested.size >= 2) chain = { ...chain, state: 'Shredded' };
    },
    purge: async () => { calls.push('purge'); chain = { ...chain, buyer: ZERO, seller: ZERO }; },
    erase: async () => { calls.push('erase'); },
    graceMs: 300_000,
  };
  return { deps, calls };
}

describe('erasing closed deals', () => {
  it('shreds with SettlX and one party, purges the escrow, then erases', async () => {
    const w = world();
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 1 });
    expect(w.calls).toEqual(['read', 'attest 703', 'attest 702', 'read', 'purge', 'erase']);
  });

  it('never touches a public deal: no read, no attestation, no purge, no erase', async () => {
    const w = world({ privacy: 'PUBLIC' });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(w.calls).toEqual([]);
  });

  it('erases a secure deal, and one from before the stamp (secure)', async () => {
    for (const privacy of ['SECURE', null]) {
      const w = world({ privacy });
      expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 1 });
      expect(w.calls).toContain('erase');
    }
  });

  it('only erases in the database when the escrow is already purged', async () => {
    const w = world();
    await eraseClosedDeals(w.deps);
    w.calls.length = 0;
    await eraseClosedDeals(w.deps);
    expect(w.calls).toEqual(['read', 'erase']);
  });

  it('waits while money is left, a withdrawal runs, the grace period lasts, or no party has attested', async () => {
    for (const w of [
      world({ balances: { '0xS': 1n } }),
      world({ pending: 1 }),
      world({ closedAgoMs: 1_000 }),
      world({ partySig: false }),
      world({ state: 'Active' }),
    ]) {
      expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
      expect(w.calls.filter((c) => c !== 'read')).toEqual([]);
    }
  });
});
