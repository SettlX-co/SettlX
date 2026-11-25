import { INSPECTION_ORDER_STATUSES } from '@settlx/shared';
import { eraseClosedDeals, owedBeforeErase, type EraserDeps, type OwedBeforeErase, type OnChainDeal } from './eraser';

const ZERO = '0x0000000000000000000000000000000000000000';

function world(over: Partial<{ id: string; shreds: boolean; attestThrows: boolean; state: string; balances: Record<string, bigint>; pending: number; partySig: boolean; closedAgoMs: number; privacy: string | null; unissued: number; inspections: OwedBeforeErase }> = {}) {
  const calls: string[] = [];
  const attested = new Set<bigint>();
  let chain: OnChainDeal = { state: over.state ?? 'Settled', buyer: '0xB', seller: '0xS' };
  const balances = over.balances ?? {};
  const deps: EraserDeps = {
    candidates: async () => [{
      id: over.id ?? 'd1', closedAt: new Date(Date.now() - (over.closedAgoMs ?? 600_000)),
      ...(over.privacy !== undefined ? { privacy: over.privacy } : {}),
    }],
    readDeal: async () => { calls.push('read'); return chain; },
    balance: async (a) => balances[a] ?? 0n,
    pendingWithdrawals: async () => over.pending ?? 0,
    unissuedArrivals: async () => over.unissued ?? 0,
    owedBeforeErase: async () => over.inspections ?? { orders: [], topUps: [] },
    partyAttestation: async () => (over.partySig === false ? null : { nonce: 702n, signature: '0xseller' }),
    platformAttestation: async () => ({ nonce: 703n, signature: '0xplatform' }),
    attest: async (_id, nonce) => {
      calls.push(`attest ${nonce}`);
      if (over.attestThrows) throw new Error('already attested');
      if (over.shreds === false) return;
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
  const owing: Array<[string, OwedBeforeErase]> = [
    ...['SIGNED', 'UNCONFIRMED'].map((status): [string, OwedBeforeErase] => [`a ${status} top-up`, { orders: [], topUps: [{ status: 'DONE' }, { status }] }]),
    ...INSPECTION_ORDER_STATUSES.filter((st) => st !== 'CLOSED' && st !== 'CANCELLED').map((status): [string, OwedBeforeErase] => [`a ${status} order`, { orders: [order('CLOSED'), order(status)], topUps: [] }]),
    ['a cancelled order whose refund is not paid', { orders: [order('CANCELLED', '400.00')], topUps: [] }],
  ];

  // Erasing deletes the orders and top-ups, and with them a refund SettlX
  // owes the buyer or a debit no one reversed.
  it.each(owing)('is not erased, nor shredded on chain, while it has %s', async (_what, inspections) => {
    expect(owedBeforeErase(inspections)).not.toBeNull();
    const w = world({ inspections });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(w.calls.filter((c) => c !== 'read')).toEqual([]);
  });

  it('owes nothing once its orders are closed or cancelled with any refund paid and its top-ups done, failed or void', () => {
    expect(owedBeforeErase({
      orders: [order('CLOSED'), order('CANCELLED'), order('CANCELLED', '0.00'), order('CANCELLED', '400.00', new Date())],
      topUps: [{ status: 'DONE' }, { status: 'FAILED' }, { status: 'VOID' }],
    })).toBeNull();
  });

  it('is erased on a later pass once what it owed is settled', async () => {
    const inspections: OwedBeforeErase = { orders: [order('CANCELLED', '400.00')], topUps: [{ status: 'UNCONFIRMED' }] };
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
  ] as const)('says so once, when %s, and not again on the next pass for the same reason', async (what, over, reason) => {
    const id = `once: ${what}`;
    const { w, lines } = logged({ ...(over as any), id });
    expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
    expect(lines).toEqual([`deal ${id}: not erased yet: ${reason}`]);
    // A pass every 15 seconds: the same reason each time would be thousands of lines a day for one deal.
    await eraseClosedDeals(w.deps);
    await eraseClosedDeals(w.deps);
    expect(lines).toHaveLength(1);
  });

  it('says it again when the reason changes, and when an earlier reason comes back', async () => {
    const inspections: OwedBeforeErase = { orders: [{ status: 'REPORTED', refundDue: null, refundPaidAt: null }], topUps: [] };
    const { w, lines } = logged({ id: 'changes', inspections });
    await eraseClosedDeals(w.deps);
    await eraseClosedDeals(w.deps);
    inspections.orders = [{ status: 'CANCELLED', refundDue: '400.00', refundPaidAt: null }];
    await eraseClosedDeals(w.deps);
    await eraseClosedDeals(w.deps);
    inspections.orders = [{ status: 'REPORTED', refundDue: null, refundPaidAt: null }];
    await eraseClosedDeals(w.deps);
    expect(lines).toEqual([
      'deal changes: not erased yet: an inspection order is still open',
      "deal changes: not erased yet: a cancelled inspection's refund is not paid",
      'deal changes: not erased yet: an inspection order is still open',
    ]);
  });

  it("tells each deal's reason apart, and the wait for a party's attestation once until the deal waits on something else", async () => {
    const a = logged({ id: 'deal-a', pending: 1 });
    const b = logged({ id: 'deal-b', pending: 1 });
    await eraseClosedDeals(a.w.deps);
    await eraseClosedDeals(b.w.deps);
    expect([...a.lines, ...b.lines]).toEqual([
      'deal deal-a: not erased yet: a withdrawal is still running', 'deal deal-b: not erased yet: a withdrawal is still running',
    ]);
    const c = logged({ id: 'deal-c', partySig: false });
    await eraseClosedDeals(c.w.deps);
    await eraseClosedDeals(c.w.deps);
    expect(c.lines).toEqual(["deal deal-c: closed, waiting for a party's attestation to erase it"]);
    const later = logged({ id: 'deal-c', pending: 1 });
    await eraseClosedDeals(later.w.deps);
    const again = logged({ id: 'deal-c', partySig: false });
    await eraseClosedDeals(again.w.deps);
    expect([...later.lines, ...again.lines]).toEqual([
      'deal deal-c: not erased yet: a withdrawal is still running', "deal deal-c: closed, waiting for a party's attestation to erase it",
    ]);
  });

  it('names no address, amount or signature', async () => {
    const { w, lines } = logged({ id: 'no-address', balances: { '0xS': 5n } });
    await eraseClosedDeals(w.deps);
    expect(lines).toEqual(['deal no-address: not erased yet: money is left on a deal address']);
    expect(lines.join('\n')).not.toMatch(/0xS|0xB|5n|\b5\b/);
  });

  it('says once that the attestations did not shred a deal, and once that an attestation was skipped, not every pass', async () => {
    const quiet = logged({ id: 'unshred', shreds: false });
    for (let pass = 0; pass < 3; pass++) await eraseClosedDeals(quiet.w.deps);
    expect(quiet.lines).toEqual(['deal unshred: attestations did not shred it; will retry']);

    // One line for each attestation skipped (SettlX's and the party's), once, not on every pass.
    const skipped = logged({ id: 'skipped', attestThrows: true });
    for (let pass = 0; pass < 3; pass++) await eraseClosedDeals(skipped.w.deps);
    expect(skipped.lines).toEqual([
      'deal skipped: attestation skipped', 'deal skipped: attestation skipped', 'deal skipped: attestations did not shred it; will retry',
    ]);
  });

  it('says nothing of a public deal, which is never erased by design', async () => {
    const { w, lines } = logged({ privacy: 'PUBLIC' });
    await eraseClosedDeals(w.deps);
    expect(lines).toEqual([]);
  });
});

describe('a back-to-back supplier payout still due', () => {
  it('keeps either deal of the pair from being erased', () => {
    expect(owedBeforeErase({ orders: [], topUps: [], supplierPayouts: [{ status: 'PAID' }, { status: 'DUE' }] }))
      .toBe('a back-to-back supplier payout is still due');
    expect(owedBeforeErase({ orders: [], topUps: [], supplierPayouts: [{ status: 'PAID' }] })).toBeNull();
    expect(owedBeforeErase({ orders: [], topUps: [] })).toBeNull();
  });
});

describe('a back-to-back pair not over', () => {
  const asPurchase = { side: 'PURCHASE' as const, state: 'CLOSED', held: '0' };
  const asSale = { side: 'SALE' as const, state: 'CLOSED', held: '0' };
  it('waits while money is held on the link or the sale could still be collected', () => {
    expect(owedBeforeErase({ orders: [], topUps: [], links: [{ ...asPurchase, held: '1' }] }))
      .toBe('money is held on the back-to-back link for the supplier or the trader');
    expect(owedBeforeErase({ orders: [], topUps: [], links: [asPurchase], saleAddressOpen: true }))
      .toBe("the back-to-back sale's trader address is still open");
    expect(owedBeforeErase({ orders: [], topUps: [], links: [asPurchase], saleAddressOpen: false })).toBeNull();
  });
  it("keeps a sale until its trader address is closed, even once its purchase is gone", () => {
    expect(owedBeforeErase({ orders: [], topUps: [], links: [], saleAddressOpen: true }))
      .toBe("the back-to-back sale's trader address is still open");
  });
  it('keeps a sale while any link of it is there: its purchase goes first and takes the link with it', () => {
    // The purchase's compliance record reads the pair from the link: erased first, the sale would take it away.
    for (const state of ['ACTIVE', 'CLOSED', 'CANCELLED']) {
      expect(owedBeforeErase({ orders: [], topUps: [], links: [{ ...asSale, state }], saleAddressOpen: false }))
        .toBe('its back-to-back purchase is not erased yet');
    }
    expect(owedBeforeErase({ orders: [], topUps: [], links: [], saleAddressOpen: false })).toBeNull();
  });
  it('keeps a closed sale whose supplier is owed, or whose purchase is still there, from being erased', async () => {
    for (const inspections of [
      { orders: [], topUps: [], supplierPayouts: [{ status: 'DUE' }], links: [] },
      { orders: [], topUps: [], supplierPayouts: [{ status: 'PAID' }], links: [asSale] },
    ]) {
      const w = world({ inspections });
      expect(await eraseClosedDeals(w.deps)).toEqual({ erased: 0 });
      expect(w.calls).not.toContain('erase');
    }
  });
});

describe('a deal with a loan', () => {
  const nothing = { orders: [], topUps: [] };
  it('waits while a loan is accepted and not paid in yet', () => {
    expect(owedBeforeErase({ ...nothing, loans: [{ status: 'ACCEPTED' }] } as any)).toBe('a loan on the deal is accepted and not paid in yet');
  });
  it('does not wait on a loan paid in, repaid, or never taken', () => {
    for (const status of ['DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF', 'DECLINED', 'CANCELLED']) {
      expect(owedBeforeErase({ ...nothing, loans: [{ status }] } as any)).toBeNull();
    }
  });
});
