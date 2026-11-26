// The repository guards that stand between a request and a write, checked
// against a mocked database (no Postgres-backed test exists in this package,
// as in deal.repository.modes.test.ts): what each query filters on is read
// from the drizzle operators, which are mocked to say what they were given.
//
//   - eraseDeal refuses a public deal before reading or writing anything;
//   - the eraser's sweep picks secure deals only;
//   - a bank account money may still be wired to cannot change currency or be
//     deleted: a running deal names it, a wire order to it is still to be
//     sent, or the party's deal address it is stamped for is still open;
//   - verifying a bank account approves the details the operator saw.

type Cond = { op: string; args: unknown[] };
const selects: Array<{ where?: unknown; table?: unknown; join?: { table: unknown; on: unknown } }> = [];
const selectResults: unknown[][] = [];
const updates: Array<{ set: Record<string, unknown>; where?: unknown }> = [];
let updateResult: unknown[] = [];
const log: string[] = [];
/** What raw statements (db.execute) answer, in order, and the statements themselves. */
const executeResults: unknown[][] = [];
const executed: unknown[] = [];

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  const cond = (op: string) => (...args: unknown[]): Cond => ({ op, args });
  return {
    ...actual,
    eq: cond('eq'), and: cond('and'), or: cond('or'), isNull: cond('isNull'),
    inArray: cond('inArray'), notInArray: cond('notInArray'),
  };
});

jest.mock('./db/client', () => {
  const select = () => {
    const entry: { where?: unknown; table?: unknown; join?: { table: unknown; on: unknown } } = {};
    selects.push(entry);
    const q: any = {
      from: (t: unknown) => { entry.table = t; return q; },
      innerJoin: (t: unknown, on: unknown) => { entry.join = { table: t, on }; return q; },
      where: (w: unknown) => { entry.where = w; return q; },
      limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const update = () => ({
    set: (set: Record<string, unknown>) => {
      const entry: { set: Record<string, unknown>; where?: unknown } = { set };
      updates.push(entry);
      const q: any = {
        where: (w: unknown) => { entry.where = w; return q; },
        returning: () => q,
        then: (res: (v: unknown) => unknown) => res(updateResult),
      };
      return q;
    },
  });
  const transaction = async () => { log.push('transaction'); throw new Error('stopped at the transaction'); };
  // Each column is its own name, so a condition reads as `deals.privacy`;
  // a table says its name as `__table`, so `from` and `innerJoin` can be read.
  const tableProxy = (table: string) => new Proxy({ __table: table }, {
    get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`),
  });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  const execute = async (q: unknown) => { executed.push(q); return executeResults.shift() ?? []; };
  return { db: { select, update, transaction, execute, delete: () => { log.push('delete'); return { where: async () => {} }; } }, schema };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
}));

import { DealRepository, DEPOSIT_WATCH_DAYS } from './deal.repository';

const repo = new DealRepository();
beforeEach(() => {
  selects.length = 0; selectResults.length = 0; updates.length = 0; updateResult = []; log.length = 0;
  executeResults.length = 0; executed.length = 0;
});

/** Every condition in a where clause, flattened through and/or. */
function conds(w: unknown): Cond[] {
  const c = w as Cond;
  if (!c || typeof c !== 'object' || !('op' in c)) return [];
  return c.op === 'and' || c.op === 'or' ? c.args.flatMap(conds) : [c];
}
const has = (w: unknown, op: string, ...args: unknown[]) =>
  conds(w).some((c) => c.op === op && JSON.stringify(c.args) === JSON.stringify(args));

describe('eraseDeal', () => {
  it('refuses a public deal before reading or deleting anything else', async () => {
    selectResults.push([{ privacy: 'PUBLIC' }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow(/public deal is never erased/);
    expect(selects).toHaveLength(1);
    expect(has(selects[0].where, 'eq', 'deals.id', 'd1')).toBe(true);
    expect(log).toEqual([]);
    expect(updates).toEqual([]);
  });
  it('goes on to erase a secure deal', async () => {
    selectResults.push([{ privacy: 'SECURE' }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow('stopped at the transaction');
    expect(log).toEqual(['transaction']);
  });
  it('and a deal from before the stamp, which the migration made secure', async () => {
    selectResults.push([{ privacy: null }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow('stopped at the transaction');
  });
});

describe('the eraser sweep', () => {
  it('picks closed, unerased SecureX deals that are secure, and no other', async () => {
    selectResults.push([]);
    await repo.closedUnerasedSecurexDeals();
    const w = selects[0].where;
    expect(has(w, 'eq', 'deals.privacy', 'SECURE')).toBe(true);
    expect(has(w, 'eq', 'deals.settlementChain', 'securex')).toBe(true);
    expect(has(w, 'isNull', 'deals.erasedAt')).toBe(true);
    // Combined with and, never or: a public deal cannot slip through another branch.
    expect((w as Cond).op).toBe('and');
    expect(conds(w).some((c) => c.op === 'eq' && c.args[0] === 'deals.privacy' && c.args[1] !== 'SECURE')).toBe(false);
  });
});

describe('the purchase eraser (b2b/eraser.ts)', () => {
  it('leaves purchase deals off the escrow eraser: they have no escrow to read', async () => {
    selectResults.push([]);
    await repo.closedUnerasedSecurexDeals();
    expect(JSON.stringify((selects[0].where as Cond).args)).toContain("IS DISTINCT FROM 'PURCHASE'");
  });
  it('picks closed, unerased purchase deals', async () => {
    selectResults.push([]);
    await repo.closedUnerasedPurchaseDeals();
    const w = selects[0].where;
    expect((w as Cond).op).toBe('and');
    expect(has(w, 'eq', 'deals.b2bRole', 'PURCHASE')).toBe(true);
    expect(has(w, 'isNull', 'deals.erasedAt')).toBe(true);
    expect(has(w, 'inArray', 'deals.state', ['COMPLETED', 'REFUNDED', 'CANCELLED'])).toBe(true);
  });
  it("counts a deal's wire orders the bank has not sent", async () => {
    selectResults.push([{ n: 2 }]);
    expect(await repo.unsentWireOrderCount('p1')).toBe(2);
    expect(has(selects[0].where, 'eq', 'fiatWireOrders.dealId', 'p1')).toBe(true);
    expect(JSON.stringify(selects[0].where)).toContain("<> 'SENT'");
  });
  it('reads the pair from either side: its supplier payouts and every link, never the sale\'s trader address', async () => {
    selectResults.push([], [], [{ status: 'DUE' }]);
    executeResults.push([{ side: 'PURCHASE', state: 'CLOSED' }]);
    const x = await repo.owedBeforeEraseOf('d1');
    expect(x.supplierPayouts).toEqual([{ status: 'DUE' }]);
    expect(x.links).toEqual([{ side: 'PURCHASE', state: 'CLOSED' }]);
    // The trader's address holds only the trader's money: nothing about it is read (spec 2026-11-26 D14).
    expect(x).not.toHaveProperty('saleAddressOpen');
    expect(executed).toHaveLength(1);
    const w = selects[2].where as Cond;
    expect(w.op).toBe('or');
    expect(has(w, 'eq', 'b2bSupplierPayouts.saleDealId', 'd1') && has(w, 'eq', 'b2bSupplierPayouts.purchaseDealId', 'd1')).toBe(true);
    // Every link, a cancelled one too: a sale waits until each of its purchases is erased.
    const links = JSON.stringify(executed[0]);
    expect(links).not.toContain('CANCELLED');
    expect(links).not.toContain('FOR UPDATE');
    // deal_links.b2b_held is gone (migration 0042): no collected money is held on a link.
    expect(links).not.toContain('b2b_held');
  });
  it("reads a purchase's sale for the eraser's release check: its escrow and its milestones not recorded as released", async () => {
    executeResults.push([{ escrow: '0xe', seqs: ['2', 3] }]);
    expect(await repo.saleReleasesOfPurchase('p1')).toEqual({ escrowDealId: '0xe', seqs: [2, 3] });
    const q = JSON.stringify(executed[0]);
    // The purchase's link, unless cancelled: a cancelled link's sale is no longer this purchase's.
    expect(q).toContain('l.purchase_deal_id = ');
    expect(q).toContain('"p1"');
    expect(q).toContain("l.state <> 'CANCELLED'");
    expect(q).toContain('s.escrow_contract_id');
    expect(q).toContain("m.state <> 'RELEASED'");
  });
  it('reads no sale for a purchase without a live link or whose sale has no escrow', async () => {
    executeResults.push([]);
    expect(await repo.saleReleasesOfPurchase('p1')).toBeNull();
  });
  it('watches the sales of pairs not erased yet, with their escrow and their milestones not recorded as released', async () => {
    executeResults.push([{ sale: 's1', escrow: '0xe', seqs: [1, '2'], terminal: false }, { sale: 's2', escrow: '0xf', seqs: [1], terminal: true }]);
    expect(await repo.salesToWatchForReleases()).toEqual([
      { saleDealId: 's1', escrowDealId: '0xe', seqs: [1, 2], terminal: false },
      { saleDealId: 's2', escrowDealId: '0xf', seqs: [1], terminal: true },
    ]);
    const q = JSON.stringify(executed[0]);
    expect(q).toContain("l.state IN ('ACTIVE', 'CLOSED')");
    // An escrow refunded, settled or never funded releases nothing more (b2b/unrecorded.ts reads it once more only).
    expect(q).toContain("s.state IN ('REFUNDED', 'COMPLETED', 'CANCELLED')");
    expect(q).toContain('s.escrow_contract_id IS NOT NULL');
    expect(q).toContain("m.state <> 'RELEASED'");
  });
  it('finds the completed sales whose purchase is still active', async () => {
    selectResults.push([{ saleDealId: 's1' }]);
    expect(await repo.completedSalesWithActivePurchase()).toEqual(['s1']);
    const w = selects[0].where;
    expect(has(w, 'eq', 'deals.state', 'COMPLETED')).toBe(true);
    expect(has(w, 'eq', 'dealLinks.state', 'ACTIVE')).toBe(true);
    expect(has(selects[0].join?.on, 'eq', 'deals.id', 'dealLinks.saleDealId')).toBe(true);
  });
  it('finds the refunded sales whose purchase is still active', async () => {
    selectResults.push([{ saleDealId: 's1' }]);
    expect(await repo.refundedSalesWithActivePurchase()).toEqual(['s1']);
    const w = selects[0].where;
    expect(has(w, 'eq', 'deals.state', 'REFUNDED')).toBe(true);
    expect(has(w, 'eq', 'dealLinks.state', 'ACTIVE')).toBe(true);
    expect(has(selects[0].join?.on, 'eq', 'deals.id', 'dealLinks.saleDealId')).toBe(true);
  });
});

describe('saveBankAccount', () => {
  const input = { id: 'a1', holderName: 'H', accountNumber: 'FR76', currency: 'EUR' };
  it('refuses to edit an account a deal that is not over names, and writes nothing', async () => {
    selectResults.push([{ id: 'a1' }], [{ id: 'deal-1' }]);
    await expect(repo.saveBankAccount('u1', input)).rejects.toThrow('bank account in use');
    expect(updates).toEqual([]);
    // The second read is the in-use check: deals naming the account, not over.
    const w = selects[1].where;
    expect(has(w, 'eq', 'deals.buyerBankAccountId', 'a1')).toBe(true);
    expect(has(w, 'eq', 'deals.sellerBankAccountId', 'a1')).toBe(true);
    expect(conds(w).some((c) => c.op === 'notInArray' && c.args[0] === 'deals.state')).toBe(true);
  });
  it('says not found for an account that is not the caller\'s, before saying anything about its deals', async () => {
    selectResults.push([]);
    await expect(repo.saveBankAccount('u1', input)).rejects.toThrow('bank account not found');
    expect(selects).toHaveLength(1);
    expect(updates).toEqual([]);
  });
  it('edits an account no running deal names, and clears its verification', async () => {
    selectResults.push([{ id: 'a1' }], []);
    updateResult = [{ id: 'a1', userId: 'u1', currency: 'EUR' }];
    await repo.saveBankAccount('u1', input);
    expect(updates).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ verifiedAt: null, verifiedBy: null });
  });
});

describe('a bank account money may still be wired to', () => {
  const change = { id: 'a1', holderName: 'H', accountNumber: 'FR76', currency: 'USD' };
  const tableOf = (i: number) => (selects[i].table as any)?.__table;
  it('cannot change currency while a wire order to it is still to be sent, though every deal naming it is over', async () => {
    selectResults.push([{ id: 'a1', currency: 'EUR' }], [], [{ id: 'o-1' }]);
    await expect(repo.saveBankAccount('u1', change)).rejects.toThrow('bank account in use');
    expect(updates).toEqual([]);
    expect(tableOf(2)).toBe('fiatWireOrders');
    const w = selects[2].where;
    expect(has(w, 'eq', 'fiatWireOrders.bankAccountId', 'a1')).toBe(true);
    // Queued, held, or returned and to be sent again: a sent order owes nothing more.
    expect(has(w, 'inArray', 'fiatWireOrders.status', ['QUEUED', 'HELD', 'RETURNED'])).toBe(true);
  });
  it('cannot change currency while the deal address of the party it is stamped for is still open', async () => {
    selectResults.push([{ id: 'a1', currency: 'EUR' }], [], [], [{ id: 'k-buyer' }]);
    await expect(repo.saveBankAccount('u1', change)).rejects.toThrow('bank account in use');
    expect(updates).toEqual([]);
    expect(tableOf(3)).toBe('signingKeys');
    expect(selects[3].join?.on).toEqual({ op: 'eq', args: ['signingKeys.dealId', 'deals.id'] });
    const w = selects[3].where as Cond;
    expect(has(w, 'isNull', 'signingKeys.closedAt')).toBe(true);
    // Each party's account with that party's own key, never the other's.
    const branches = w.args[1] as Cond;
    expect(branches.op).toBe('or');
    expect(branches.args).toEqual([
      { op: 'and', args: [{ op: 'eq', args: ['deals.sellerBankAccountId', 'a1'] }, { op: 'eq', args: ['signingKeys.subjectId', 'deals.sellerId'] }] },
      { op: 'and', args: [{ op: 'eq', args: ['deals.buyerBankAccountId', 'a1'] }, { op: 'eq', args: ['signingKeys.subjectId', 'deals.buyerId'] }] },
    ]);
  });
  it('changes currency once no deal, wire order or open deal address needs it', async () => {
    selectResults.push([{ id: 'a1', currency: 'EUR' }], [], [], []);
    updateResult = [{ id: 'a1', userId: 'u1', currency: 'USD' }];
    await repo.saveBankAccount('u1', change);
    expect(selects).toHaveLength(4);
    expect(updates).toHaveLength(1);
  });
  it('keeps its details editable whatever pays to it: only a currency change asks', async () => {
    selectResults.push([{ id: 'a1', currency: 'USD' }]);
    updateResult = [{ id: 'a1', userId: 'u1', currency: 'USD' }];
    await repo.saveBankAccount('u1', change);
    expect(selects).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ verifiedAt: null, verifiedBy: null });
  });
  it('cannot be deleted while a wire order to it is still to be sent', async () => {
    selectResults.push([{ id: 'a1' }], [], [{ id: 'o-1' }]);
    expect(await repo.deleteBankAccount('u1', 'a1')).toBe('in_use');
    expect(log).toEqual([]);
  });
  it('cannot be deleted while the deal address it is stamped for is still open', async () => {
    selectResults.push([{ id: 'a1' }], [], [], [{ id: 'k-seller' }]);
    expect(await repo.deleteBankAccount('u1', 'a1')).toBe('in_use');
    expect(log).toEqual([]);
  });
  it('is deleted once nothing may be wired to it', async () => {
    selectResults.push([{ id: 'a1' }], [], [], []);
    expect(await repo.deleteBankAccount('u1', 'a1')).toBe('deleted');
    expect(log).toEqual(['delete']);
  });
});

describe('closing a public fiat deal\'s buyer address', () => {
  const sqlText = (w: unknown) => JSON.stringify(w);
  it('closes it in one statement, only while no arrival waits to be issued and as many are issued as the pass counted', async () => {
    updateResult = [{ id: 'k-buyer' }];
    expect(await repo.closeBuyerDealKey('k-buyer', 'd1', 2)).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0].set.closedAt).toBeInstanceOf(Date);
    const w = updates[0].where as Cond;
    expect(w.op).toBe('and');
    expect(has(w, 'eq', 'signingKeys.id', 'k-buyer')).toBe(true);
    expect(has(w, 'isNull', 'signingKeys.closedAt')).toBe(true);
    const [notWaiting, sameIssued] = w.args.slice(2).map(sqlText);
    expect(notWaiting).toContain('NOT EXISTS (SELECT 1 FROM fiat_arrivals a WHERE ');
    expect(notWaiting).toContain('a.issued_at IS NULL');
    expect(notWaiting).toContain("a.status = 'CONFIRMED'");
    expect(notWaiting).toContain('"d1"');
    expect(sameIssued).toContain('(SELECT count(*)::int FROM fiat_arrivals a WHERE ');
    expect(sameIssued).toContain('a.issued_at IS NOT NULL) = ');
    expect(sameIssued).toContain('"d1"');
    expect(sameIssued).toMatch(/,2[,\]]/);
  });
  it('says so when it did not close (an arrival came meanwhile, or it was closed already)', async () => {
    updateResult = [];
    expect(await repo.closeBuyerDealKey('k-buyer', 'd1', 0)).toBe(false);
  });
  it('reads the deal\'s confirmed arrivals, counted', async () => {
    selectResults.push([{ unissued: 1, issued: 3 }]);
    expect(await repo.arrivalReading('d1')).toEqual({ unissued: 1, issued: 3 });
    const w = selects[0].where;
    expect(has(w, 'eq', 'fiatArrivals.dealId', 'd1')).toBe(true);
    expect(has(w, 'eq', 'fiatArrivals.status', 'CONFIRMED')).toBe(true);
  });
});

describe('pendingMoneyFor: what keeps a secure user secure', () => {
  const text = (w: unknown) => JSON.stringify(w);
  it('counts every deposit the watcher can still credit, whatever its status', async () => {
    const latest = Date.parse('2026-10-30T12:00:00.000Z');
    selectResults.push([{ n: 2, latest }], [{ n: 0 }]);
    const r = await repo.pendingMoneyFor('u1');
    expect(r.openDepositIntents).toBe(2);
    // The block lifts when the latest one leaves the watcher's window.
    expect(r.depositsCreditableUntil?.toISOString())
      .toBe(new Date(latest + DEPOSIT_WATCH_DAYS * 86_400_000).toISOString());
    const w = selects[0].where;
    expect(has(w, 'eq', 'depositIntents.userId', 'u1')).toBe(true);
    // No status filter: an EXPIRED or CREDITED intent is still watched, and still credited.
    expect(conds(w).some((c) => c.op === 'eq' && c.args[0] === 'depositIntents.status')).toBe(false);
    expect(text(w)).toContain('IS NOT NULL');
    expect(text(w)).toContain(`interval '${DEPOSIT_WATCH_DAYS} days'`);
  });
  it('uses the watcher\'s own window', async () => {
    selectResults.push([]);
    await repo.watchedDealDeposits('stellar-testnet');
    expect(JSON.stringify(selects[0].where)).toContain(`interval '${DEPOSIT_WATCH_DAYS} days'`);
  });
  it('names no date when nothing can be credited', async () => {
    selectResults.push([{ n: 0, latest: null }], [{ n: 1 }]);
    expect(await repo.pendingMoneyFor('u1')).toEqual({ openDepositIntents: 0, depositsCreditableUntil: null, pendingWithdrawals: 1 });
  });
});

describe('verifyBankAccount', () => {
  it('approves the account only as the operator saw it', async () => {
    const seen = new Date('2026-10-30T12:00:00.123Z');
    updateResult = [];
    expect(await repo.verifyBankAccount('a1', 'op-1', seen)).toBeNull();
    const w = updates[0].where as Cond;
    expect(w.op).toBe('and');
    expect(has(w, 'eq', 'bankAccounts.id', 'a1')).toBe(true);
    // The other half is the timestamp match, to the millisecond the page was given.
    const stamp = JSON.stringify((w.args[1] as any)?.queryChunks ?? w.args[1]);
    expect(stamp).toContain('2026-10-30T12:00:00.123Z');
    expect(stamp).toContain('date_trunc');
  });
  it('returns the account when it matched', async () => {
    updateResult = [{ id: 'a1', userId: 'u1', verifiedBy: 'op-1' }];
    expect(await repo.verifyBankAccount('a1', 'op-1', new Date())).toMatchObject({ id: 'a1', verifiedBy: 'op-1' });
    expect(updates[0].set).toMatchObject({ verifiedBy: 'op-1' });
  });
});

describe('disputing a milestone', () => {
  // The route read the milestone's state, then writes DISPUTED: a release recorded in between must never be overwritten.
  it('writes DISPUTED only on a milestone still in a state it may be disputed from', async () => {
    updateResult = [{ id: 'm1' }];
    const at = new Date();
    expect(await repo.disputeMilestone('m1', ['PENDING', 'CLAIMED', 'ACCEPTED'], { disputeReason: 'docs', disputedAt: at, preDisputeState: 'PENDING' })).toBe(true);
    expect(updates[0].set).toMatchObject({ state: 'DISPUTED', disputeReason: 'docs', disputedAt: at, preDisputeState: 'PENDING' });
    expect(has(updates[0].where, 'eq', 'milestones.id', 'm1')).toBe(true);
    expect(has(updates[0].where, 'inArray', 'milestones.state', ['PENDING', 'CLAIMED', 'ACCEPTED'])).toBe(true);
  });

  it('answers false when the milestone moved on meanwhile (no row written)', async () => {
    updateResult = [];
    expect(await repo.disputeMilestone('m1', ['CLAIMED'], { disputeReason: '', disputedAt: new Date() })).toBe(false);
  });
});

describe('the repair of a sale cancelled or sent back with its purchase still live', () => {
  it('finds the sales CANCELLED or back in DRAFT whose link is still LINKED', async () => {
    selectResults.push([{ saleDealId: 's1' }]);
    expect(await repo.endedSalesWithLivePurchase()).toEqual(['s1']);
    const w = selects[0].where;
    expect(has(w, 'eq', 'dealLinks.state', 'LINKED')).toBe(true);
    expect(has(w, 'inArray', 'deals.state', ['CANCELLED', 'DRAFT'])).toBe(true);
    expect(has(selects[0].join?.on, 'eq', 'deals.id', 'dealLinks.saleDealId')).toBe(true);
  });
});

describe('whether the platform log already holds an event', () => {
  it('reads the platform rows of that type and compares their opened payloads', async () => {
    selectResults.push([
      { id: 1, dealId: null, eventType: 'B2B_RELEASE_UNRECORDED', payload: { saleDealId: 's1', chainReleased: '900', dbReleased: '600' } },
      { id: 2, dealId: null, eventType: 'B2B_RELEASE_UNRECORDED', payload: { saleDealId: 's1', chainReleased: '1000', dbReleased: '600' } },
    ]);
    expect(await repo.platformAuditHas('B2B_RELEASE_UNRECORDED', { saleDealId: 's1', chainReleased: '1000', dbReleased: '600' })).toBe(true);
    const w = selects[0].where;
    expect(has(w, 'isNull', 'auditEvents.dealId')).toBe(true);
    expect(has(w, 'eq', 'auditEvents.eventType', 'B2B_RELEASE_UNRECORDED')).toBe(true);
  });

  it('answers false when no row matches every field', async () => {
    selectResults.push([{ id: 1, dealId: null, eventType: 'B2B_RELEASE_UNRECORDED', payload: { saleDealId: 's1', chainReleased: '900', dbReleased: '600' } }]);
    expect(await repo.platformAuditHas('B2B_RELEASE_UNRECORDED', { saleDealId: 's1', chainReleased: '1000', dbReleased: '600' })).toBe(false);
  });
});
