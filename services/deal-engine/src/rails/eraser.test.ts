import { INSPECTION_ORDER_STATUSES } from '@settlx/shared';
import { eraseClosedDeals, owedOnInspectionsOrTopUps, type EraserDeps, type InspectionsAndTopUps, type OnChainDeal } from './eraser';

const ZERO = '0x0000000000000000000000000000000000000000';

function world(over: Partial<{ state: string; balances: Record<string, bigint>; pending: number; partySig: boolean; closedAgoMs: number; privacy: string | null; unissued: number; inspections: InspectionsAndTopUps }> = {}) {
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
    unissuedArrivals: async () => over.unissued ?? 0,
    inspectionsAndTopUps: async () => over.inspections ?? { orders: [], topUps: [] },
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

  it("waits while a confirmed wire is not issued yet: its tokens are still to reach the buyer's deal address", async () => {
    // Every balance reads zero, yet the bank holds money the deal key is owed.
    const w = world({ unissued: 1 });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(w.calls.filter((c) => c !== 'read')).toEqual([]);
    // Already purged on chain: the database (and the deal's keys) still stay.
    const purged = world({ unissued: 1 });
    await purged.deps.purge('d1');
    purged.calls.length = 0;
    expect(await eraseClosedDeals(purged.deps)).toEqual({ erased: 0 });
    expect(purged.calls).not.toContain('erase');
  });
});

describe('a deal that still owes on its inspections or top-ups', () => {
  const order = (status: string, refundDue: string | null = null, refundPaidAt: Date | null = null) => ({ status, refundDue, refundPaidAt });
  const owing: Array<[string, InspectionsAndTopUps]> = [
    ...['SIGNED', 'UNCONFIRMED'].map((status): [string, InspectionsAndTopUps] => [`a ${status} top-up`, { orders: [], topUps: [{ status: 'DONE' }, { status }] }]),
    ...INSPECTION_ORDER_STATUSES.filter((st) => st !== 'CLOSED' && st !== 'CANCELLED').map((status): [string, InspectionsAndTopUps] => [`a ${status} order`, { orders: [order('CLOSED'), order(status)], topUps: [] }]),
    ['a cancelled order whose refund is not paid', { orders: [order('CANCELLED', '400.00')], topUps: [] }],
  ];

  // Erasing deletes the orders and top-ups, and with them a refund SettlX
  // owes the buyer or a debit no one reversed.
  it.each(owing)('is not erased, nor shredded on chain, while it has %s', async (_what, inspections) => {
    expect(owedOnInspectionsOrTopUps(inspections)).not.toBeNull();
    const w = world({ inspections });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(w.calls.filter((c) => c !== 'read')).toEqual([]);
  });

  it('owes nothing once its orders are closed or cancelled with any refund paid and its top-ups done, failed or void', () => {
    expect(owedOnInspectionsOrTopUps({
      orders: [order('CLOSED'), order('CANCELLED'), order('CANCELLED', '0.00'), order('CANCELLED', '400.00', new Date())],
      topUps: [{ status: 'DONE' }, { status: 'FAILED' }, { status: 'VOID' }],
    })).toBeNull();
  });

  it('is erased on a later pass once what it owed is settled', async () => {
    const inspections: InspectionsAndTopUps = { orders: [order('CANCELLED', '400.00')], topUps: [{ status: 'UNCONFIRMED' }] };
    const w = world({ inspections });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    inspections.topUps = [{ status: 'VOID' }];
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    inspections.orders = [order('CANCELLED', '400.00', new Date())];
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 1 });
    expect(w.calls).toContain('erase');
  });
});

describe('why a deal is not erased yet', () => {
  function logged(over: Parameters<typeof world>[0]) {
    const w = world(over);
    const lines: string[] = [];
    w.deps.log = (msg) => { lines.push(msg); };
    return { w, lines };
  }

  // Without a line, a deal that never goes looks like a deal the eraser never saw.
  it.each([
    ['the grace period lasts', { closedAgoMs: 1_000 }, 'within the grace period'],
    ['the escrow has not closed it', { state: 'Active' }, 'not closed on the escrow'],
    ['a withdrawal runs', { pending: 1 }, 'a withdrawal is still running'],
    ['a confirmed wire is not issued', { unissued: 1 }, 'a confirmed wire is not issued yet'],
    ['money is left on a deal address', { balances: { '0xS': 1n } }, 'money is left on a deal address'],
    ['an inspection order is open', { inspections: { orders: [{ status: 'REPORTED', refundDue: null, refundPaidAt: null }], topUps: [] } }, 'an inspection order is still open'],
    ['a top-up is not settled', { inspections: { orders: [], topUps: [{ status: 'UNCONFIRMED' }] } }, 'a guaranty-fund top-up is not settled'],
  ] as const)('says so, at most once a pass, when %s', async (_what, over, reason) => {
    const { w, lines } = logged(over as any);
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(lines).toEqual([`deal d1: not erased yet: ${reason}`]);
    // The next pass says it again: an operator reading today's log sees why.
    await eraseClosedDeals(w.deps);
    expect(lines).toHaveLength(2);
  });

  it('names no address, amount or signature', async () => {
    const { w, lines } = logged({ balances: { '0xS': 5n } });
    await eraseClosedDeals(w.deps);
    expect(lines.join('\n')).not.toMatch(/0xS|0xB|5n|\b5\b/);
  });

  it('says nothing of a public deal, which is never erased by design', async () => {
    const { w, lines } = logged({ privacy: 'PUBLIC' });
    await eraseClosedDeals(w.deps);
    expect(lines).toEqual([]);
  });
});
