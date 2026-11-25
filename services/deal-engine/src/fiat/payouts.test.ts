import {
  SYSTEM_SENT, accountProblem, buyerKeyMayClose, fiatPayoutsTick, planFiatMoves, wireOrderNext,
  type FiatDealKey, type FiatPayoutDeps, type FiatPlanInput, type WireOrderRow,
} from './payouts';
import { wireOrderAmounts } from './amounts';
import { fakeSplitPort } from '../b2b/fake-port.fixture';
import type { SplitContext } from '../b2b/split';

const SELLER_ACCOUNT = '00000000-0000-0000-0000-0000000000a1';
const BUYER_ACCOUNT = '00000000-0000-0000-0000-0000000000b2';

function input(over: Partial<FiatPlanInput> = {}, deal: Partial<FiatPlanInput['deal']> = {}): FiatPlanInput {
  return {
    deal: {
      id: 'd1', privacy: 'PUBLIC', rail: 'FIAT', currency: 'EUR', state: 'ACTIVE',
      sellerBankAccountId: SELLER_ACCOUNT, buyerBankAccountId: BUYER_ACCOUNT, ...deal,
    },
    sellerBalance: 0n, buyerBalance: 0n, buyerStillFunding: false, ...over,
  };
}

describe('buyerKeyMayClose', () => {
  it('closes only when nothing was or is waiting to be issued and nothing was issued since the reading', () => {
    expect(buyerKeyMayClose({ unissued: 0, issued: 2 }, { unissued: 0, issued: 2 })).toBe(true);
    expect(buyerKeyMayClose({ unissued: 0, issued: 0 }, { unissued: 0, issued: 0 })).toBe(true);
    // Issued since the reading: it may have landed after the balance was read.
    expect(buyerKeyMayClose({ unissued: 0, issued: 2 }, { unissued: 0, issued: 3 })).toBe(false);
    // Recorded since the reading, not issued yet.
    expect(buyerKeyMayClose({ unissued: 0, issued: 2 }, { unissued: 1, issued: 2 })).toBe(false);
    // Waiting already when read.
    expect(buyerKeyMayClose({ unissued: 1, issued: 0 }, { unissued: 0, issued: 1 })).toBe(false);
  });
});

describe('planFiatMoves', () => {
  it('pays everything on the seller deal address by wire to the seller\'s stamped account, for the latest released milestone', () => {
    expect(planFiatMoves({ ...input({ sellerBalance: 700n }), latestReleasedSeq: 2 })).toEqual([{
      dealId: 'd1', party: 'SELLER', bankAccountId: SELLER_ACCOUNT, gross: 700n, purpose: 'PAYOUT', milestoneSeq: 2,
    }]);
  });

  it('leaves the milestone out when none is known to be released', () => {
    const [m] = planFiatMoves(input({ sellerBalance: 700n }));
    expect(m.milestoneSeq).toBeUndefined();
  });

  it('refunds what is on the buyer deal address to the buyer\'s stamped account once the deal is past funding', () => {
    expect(planFiatMoves(input({ buyerBalance: 30n }))).toEqual([{
      dealId: 'd1', party: 'BUYER', bankAccountId: BUYER_ACCOUNT, gross: 30n, purpose: 'REFUND',
    }]);
  });

  it('moves nothing from the buyer while the buyer is still funding, and still pays the seller', () => {
    expect(planFiatMoves(input({ buyerBalance: 30n, buyerStillFunding: true }))).toEqual([]);
    expect(planFiatMoves(input({ sellerBalance: 5n, buyerBalance: 30n, buyerStillFunding: true })).map((m) => m.party)).toEqual(['SELLER']);
  });

  it('moves nothing for a secure deal, a public crypto deal or a fiat deal with no currency', () => {
    const both = { sellerBalance: 5n, buyerBalance: 30n };
    expect(planFiatMoves(input(both, { privacy: 'SECURE' }))).toEqual([]);
    expect(planFiatMoves(input(both, { rail: 'CRYPTO' }))).toEqual([]);
    expect(planFiatMoves(input(both, { currency: null }))).toEqual([]);
  });

  it('moves nothing when a stamped account is missing, and says which', () => {
    const missing: string[] = [];
    const moves = planFiatMoves(
      input({ sellerBalance: 5n, buyerBalance: 30n }, { sellerBankAccountId: null, buyerBankAccountId: null }),
      (dealId, party) => missing.push(`${dealId}:${party}`),
    );
    expect(moves).toEqual([]);
    expect(missing).toEqual(['d1:SELLER', 'd1:BUYER']);
  });

  it('moves nothing when the addresses are empty', () => {
    expect(planFiatMoves(input())).toEqual([]);
  });
});

describe('accountProblem', () => {
  const verified = { userId: 'u1', currency: 'EUR', verifiedAt: new Date('2026-10-01') };

  it('is null for the owner\'s verified account in the deal currency', () => {
    expect(accountProblem(verified, 'u1', 'EUR')).toBeNull();
    expect(accountProblem({ ...verified, currency: 'eur' }, 'u1', 'EUR')).toBeNull();
  });

  it('names what is wrong otherwise', () => {
    expect(accountProblem(null, 'u1', 'EUR')).toBe('MISSING');
    expect(accountProblem(verified, 'u2', 'EUR')).toBe('NOT_OWNER');
    expect(accountProblem({ ...verified, verifiedAt: null }, 'u1', 'EUR')).toBe('UNVERIFIED');
    expect(accountProblem(verified, 'u1', 'CHF')).toBe('WRONG_CURRENCY');
  });
});

describe('wireOrderNext', () => {
  const returnedAt = new Date('2026-10-20T10:00:00Z');
  const before = { verifiedAt: new Date('2026-10-19T10:00:00Z') };
  const after = { verifiedAt: new Date('2026-10-21T10:00:00Z') };

  it('holds a queued order whose account cannot be paid now, and leaves a payable one queued', () => {
    expect(wireOrderNext({ status: 'QUEUED', returnedAt: null }, null, 'MISSING')).toEqual({ status: 'HELD', heldReason: 'ACCOUNT' });
    expect(wireOrderNext({ status: 'QUEUED', returnedAt: null }, { verifiedAt: null }, 'UNVERIFIED')).toEqual({ status: 'HELD', heldReason: 'ACCOUNT' });
    expect(wireOrderNext({ status: 'QUEUED', returnedAt: null }, after, null)).toBeNull();
  });

  it('queues an order held for its account again once the account can be paid', () => {
    expect(wireOrderNext({ status: 'HELD', returnedAt: null }, after, null)).toEqual({ status: 'QUEUED', heldReason: null });
    expect(wireOrderNext({ status: 'HELD', returnedAt: null }, { verifiedAt: null }, 'UNVERIFIED')).toBeNull();
  });

  it('keeps a returned order held until SettlX verifies the account after the return', () => {
    expect(wireOrderNext({ status: 'HELD', returnedAt }, before, null)).toBeNull();
    expect(wireOrderNext({ status: 'HELD', returnedAt }, { verifiedAt: returnedAt }, null)).toBeNull();
    expect(wireOrderNext({ status: 'HELD', returnedAt }, after, null)).toEqual({ status: 'QUEUED', heldReason: null });
    expect(wireOrderNext({ status: 'HELD', returnedAt }, after, 'WRONG_CURRENCY')).toBeNull();
  });

  it('never moves an order that is sent or returned', () => {
    expect(wireOrderNext({ status: 'SENT', returnedAt: null }, after, 'UNVERIFIED')).toBeNull();
    expect(wireOrderNext({ status: 'SENT', returnedAt: null }, after, null)).toBeNull();
    expect(wireOrderNext({ status: 'RETURNED', returnedAt }, after, null)).toBeNull();
  });
});

const HOT = '0xHot';
const DECIMALS = 6;

function key(over: Partial<FiatDealKey> = {}): FiatDealKey {
  return {
    id: 'k-seller', subject_id: 'u-seller', deal_id: 'd1', public_key_jwk: '0xSellerAddr',
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc1', privacy: 'PUBLIC',
    rail: 'FIAT', chain: null, released_seq: 1,
    currency: 'EUR', bank_id: 'bank-delubac', seller_bank_account_id: SELLER_ACCOUNT, buyer_bank_account_id: BUYER_ACCOUNT,
    ...over,
  };
}
const buyerKey = (over: Partial<FiatDealKey> = {}) => key({ id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: '0xBuyerAddr', ...over });

type Account = { id: string; userId: string; currency: string; verifiedAt: Date | null };

/** A fake SecureX in the EUR token, hot wallet and repository: transfers are logged like the token's Transfer events. */
function world(keys: FiatDealKey[], balances: Record<string, bigint>, escrowState = 'Funded') {
  const bal = new Map(Object.entries(balances));
  /** `block`: where the transfer was mined; 1 unless a test says otherwise. */
  const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint; block?: number }> = [];
  const rows: WireOrderRow[] = [];
  const audits: Array<{ dealId: string | null; type: string; payload: any }> = [];
  const closed: string[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const permitted = new Set(['0xSellerAddr', '0xBuyerAddr']);
  const accounts = new Map<string, Account>([
    [SELLER_ACCOUNT, { id: SELLER_ACCOUNT, userId: 'u-seller', currency: 'EUR', verifiedAt: new Date('2026-10-01') }],
    [BUYER_ACCOUNT, { id: BUYER_ACCOUNT, userId: 'u-buyer', currency: 'EUR', verifiedAt: new Date('2026-10-01') }],
  ]);
  const unissued = new Map<string, number>();
  const issued = new Map<string, number>();
  const now = (dealId: string) => ({ unissued: unissued.get(dealId) ?? 0, issued: issued.get(dealId) ?? 0 });
  /** Called after each balance read: a concurrent arrival can be issued there. */
  const hooks: { afterBalanceRead?: (address: string) => void } = {};
  const tokens: Record<string, boolean> = { EUR: true };
  const deps: FiatPayoutDeps = {
    repo: {
      openSecurexDealKeys: async () => keys.filter((k) => !closed.includes(k.id)),
      wireCollectRefs: async (dealId) => rows.filter((r) => r.dealId === dealId).map((r) => r.collectRef),
      recordWireOrder: async (row) => {
        if (rows.some((r) => r.collectRef === row.collectRef)) return null;
        rows.push(row);
        return `o-${rows.length}`;
      },
      wireCollectRefOwner: async (ref) => rows.find((r) => r.collectRef === ref)?.dealId ?? null,
      getBankAccount: async (id) => accounts.get(id) ?? null,
      arrivalReading: async (dealId) => now(dealId),
      closeDealKey: async (id) => { closed.push(id); },
      // As the statement does: the decision against the arrivals as they are now.
      closeBuyerDealKey: async (id, dealId, issuedSeen) => {
        if (closed.includes(id) || !buyerKeyMayClose({ unissued: 0, issued: issuedSeen }, now(dealId))) return false;
        closed.push(id);
        return true;
      },
      recordAudit: async (dealId, _a, type, payload) => { audits.push({ dealId, type, payload }); },
    },
    forCurrency: async (currency) => (tokens[currency] ? {
      decimals: DECIMALS,
      sx: {
        tokenBalance: async (a) => { const v = bal.get(a) ?? 0n; hooks.afterBalanceRead?.(a); return v; },
        readDeal: async () => ({ state: escrowState }),
      },
      hotWallet: {
        address: HOT,
        canCollect: async (owner) => permitted.has(owner),
        collect: async (from, amount) => {
          calls.push(`collect ${from} ${amount}`);
          bal.set(from, (bal.get(from) ?? 0n) - amount);
          const tx = `0xtx${transfers.length + 1}`;
          transfers.push({ from, ref: `${tx}:0`, tx, amount });
          return tx;
        },
        collectedFrom: async (from) => transfers.filter((t) => t.from === from).map((t) => ({ block: 1, ...t })),
      },
    } : null),
    addressOf: (jwk) => String(jwk),
    log: (m) => { logs.push(m); },
  };
  return { deps, bal, transfers, rows, audits, closed, calls, logs, permitted, accounts, unissued, issued, hooks, tokens };
}
const collects = (calls: string[]) => calls.filter((c) => c.startsWith('collect'));

describe('fiatPayoutsTick', () => {
  it('collects a released tranche and records it once as a queued wire order to the seller\'s account, less 0.2% to the cent', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000_123_457n });
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.calls).toEqual(['collect 0xSellerAddr 1000123457']);
    const a = wireOrderAmounts(1_000_123_457n, DECIMALS);
    expect(a.net % 10_000n).toBe(0n);
    expect(w.rows).toEqual([{
      dealId: 'd1', bankId: 'bank-delubac', currency: 'EUR', party: 'SELLER', userId: 'u-seller', bankAccountId: SELLER_ACCOUNT,
      purpose: 'PAYOUT', reason: null, milestoneSeq: 1,
      gross: '1000123457', fee: a.fee.toString(), net: a.net.toString(),
      status: 'QUEUED', heldReason: null, attempt: 0, sentBy: null, collectRef: '0xtx1:0', collectTx: '0xtx1',
    }]);
    expect(w.audits.map((x) => x.type)).toEqual(['FIAT_PAYOUT_QUEUED']);
  });

  it('records nothing new on a second pass', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000_000n });
    await fiatPayoutsTick(w.deps);
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.rows).toHaveLength(1);
    expect(collects(w.calls)).toHaveLength(1);
  });

  it('records a collection a crash left unrecorded, without collecting again', async () => {
    const w = world([key(), buyerKey()], {});
    w.transfers.push({ from: '0xSellerAddr', ref: '0xold:3', tx: '0xold', amount: 500_000n });
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.calls).toEqual([]);
    expect(w.rows.map((r) => [r.collectRef, r.collectTx, r.gross, r.status])).toEqual([['0xold:3', '0xold', '500000', 'QUEUED']]);
  });

  it('raises FIAT_COLLECT_CONFLICT, records nothing and keeps the address open when another deal already holds the collection', async () => {
    const w = world([key({ deal_id: 'd-conflict' }), buyerKey({ deal_id: 'd-conflict' })], {}, 'Settled');
    w.rows.push({ dealId: 'd-other', collectRef: '0xdup:0' } as WireOrderRow);
    w.transfers.push({ from: '0xSellerAddr', ref: '0xdup:0', tx: '0xdup', amount: 5_000_000n });
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.rows.filter((r) => r.dealId === 'd-conflict')).toEqual([]);
    expect(w.audits.map((a) => a.type)).toEqual(['FIAT_COLLECT_CONFLICT']);
    expect(w.audits[0].payload).toMatchObject({ ref: '0xdup:0', otherDealId: 'd-other' });
    expect(w.closed).toEqual(['k-buyer']);
  });

  it.each([
    ['UNVERIFIED', (a: Account) => ({ ...a, verifiedAt: null })],
    ['NOT_OWNER', (a: Account) => ({ ...a, userId: 'u-someone-else' })],
    ['WRONG_CURRENCY', (a: Account) => ({ ...a, currency: 'CHF' })],
  ] as const)('leaves the money on the address while the stamped account is %s, and says so once', async (problem, change) => {
    const w = world([key({ deal_id: `d-${problem}` }), buyerKey({ deal_id: `d-${problem}` })], { '0xSellerAddr': 10_000_000n });
    w.accounts.set(SELLER_ACCOUNT, change(w.accounts.get(SELLER_ACCOUNT)!));
    await fiatPayoutsTick(w.deps);
    await fiatPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(w.bal.get('0xSellerAddr')).toBe(10_000_000n);
    expect(w.audits.map((a) => [a.type, a.payload])).toEqual([['FIAT_PAYOUT_WAITING_FOR_ACCOUNT', { party: 'SELLER', problem }]]);
  });

  it('leaves the money on the address when the stamped account is gone', async () => {
    const w = world([key({ deal_id: 'd-gone' }), buyerKey({ deal_id: 'd-gone' })], { '0xBuyerAddr': 10_000_000n });
    w.accounts.delete(BUYER_ACCOUNT);
    await fiatPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.audits.map((a) => [a.type, a.payload])).toEqual([['FIAT_PAYOUT_WAITING_FOR_ACCOUNT', { party: 'BUYER', problem: 'MISSING' }]]);
  });

  it('records HELD for its account a collection found on chain whose account went unverified meanwhile', async () => {
    const w = world([key(), buyerKey()], {});
    w.transfers.push({ from: '0xSellerAddr', ref: '0xmid:0', tx: '0xmid', amount: 7_000_000n });
    w.accounts.set(SELLER_ACCOUNT, { ...w.accounts.get(SELLER_ACCOUNT)!, verifiedAt: null });
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.collectRef, r.status, r.heldReason])).toEqual([['0xmid:0', 'HELD', 'ACCOUNT']]);
  });

  it('skips, and logs, a party that has not given the permit', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10_000_000n });
    w.permitted.clear();
    await fiatPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(w.logs.some((l) => /permit/.test(l))).toBe(true);
  });

  it('skips a currency with no token (or no hot wallet)', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10_000_000n }, 'Settled');
    w.tokens.EUR = false;
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.calls).toEqual([]);
    expect(w.closed).toEqual([]);
  });

  it('leaves the buyer deal address alone while the escrow is not funded yet', async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900_000n }, 'Created');
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.calls).toEqual([]);
  });

  it('refunds what is on the buyer deal address of a cancelled deal as REFUND, to the buyer\'s account', async () => {
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], { '0xBuyerAddr': 499_000_000n }, 'Created');
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.purpose, r.reason, r.bankAccountId, r.userId, r.milestoneSeq])).toEqual([
      ['BUYER', 'REFUND', 'REFUND', BUYER_ACCOUNT, 'u-buyer', null],
    ]);
    expect(w.audits.map((a) => a.type)).toEqual(['FIAT_REFUND_QUEUED']);
  });

  it.each([
    ['Funded', 'ACTIVE', 'OVERPAYMENT'],
    ['Settled', 'COMPLETED', 'BUFFER'],
    ['Refunded', 'REFUNDED', 'REFUND'],
  ])('gives a refund collected with the escrow %s (deal %s) the reason %s', async (escrow, state, reason) => {
    const w = world([key({ state }), buyerKey({ state })], { '0xBuyerAddr': 9_000_000n }, escrow);
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => r.reason)).toEqual([reason]);
  });

  it('closes the deal addresses once the deal is over, they are empty and every collection is recorded', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10_000_000n, '0xBuyerAddr': 3_000_000n }, 'Settled');
    await fiatPayoutsTick(w.deps);
    expect(w.rows).toHaveLength(2);
    expect(w.closed.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('keeps an address open while money waits on it for a bank account', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10_000_000n }, 'Settled');
    w.accounts.set(SELLER_ACCOUNT, { ...w.accounts.get(SELLER_ACCOUNT)!, verifiedAt: null });
    await fiatPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-buyer']);
  });

  it('keeps the buyer address of a cancelled deal open while a confirmed arrival is not issued to it yet', async () => {
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], {}, 'Created');
    w.unissued.set('d1', 1);
    await fiatPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-seller']);
    // Issued on the next fiat pass: then refunded as REFUND and closed.
    w.unissued.set('d1', 0);
    w.bal.set('0xBuyerAddr', 499_000_000n);
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.reason])).toEqual([['BUYER', 'REFUND']]);
    expect(w.closed.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('keeps the buyer address open when an arrival is issued to it after the pass read its balance, and refunds and closes it on the next pass', async () => {
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], {}, 'Created');
    // The race: the pass reads the buyer balance (0), then an arrival recorded
    // meanwhile is issued to it on chain and recorded issued, before the close.
    w.hooks.afterBalanceRead = (a) => {
      if (a !== '0xBuyerAddr' || w.issued.get('d1')) return;
      w.bal.set('0xBuyerAddr', 499_000_000n);
      w.issued.set('d1', 1);
    };
    await fiatPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-seller']);
    expect(w.logs).toContain('fiat payout: an arrival came to the buyer address since it was read; kept open for the next pass');
    w.hooks.afterBalanceRead = undefined;
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.reason, r.gross])).toEqual([['BUYER', 'REFUND', '499000000']]);
    expect(w.closed.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('keeps it open too when an arrival is recorded, not issued yet, after the reading', async () => {
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], {}, 'Created');
    w.hooks.afterBalanceRead = (a) => { if (a === '0xBuyerAddr') w.unissued.set('d1', 1); };
    await fiatPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-seller']);
  });

  it('records what is left under a cent on the buyer address after funding as dust kept as fee: settled at once, by the system, never for the bank to send', async () => {
    const w = world([key({ deal_id: 'd-dust' }), buyerKey({ deal_id: 'd-dust' })], { '0xBuyerAddr': 6_640n }, 'Funded');
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.calls).toEqual(['collect 0xBuyerAddr 6640']);
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]).toMatchObject({
      party: 'BUYER', purpose: 'REFUND', reason: 'OVERPAYMENT', gross: '6640', fee: '6640', net: '0',
      status: 'SENT', heldReason: null, attempt: 1, sentBy: SYSTEM_SENT, collectRef: '0xtx1:0',
    });
    expect(w.audits.map((a) => [a.type, a.payload])).toEqual([['FIAT_WIRE_DUST_KEPT', { orderId: 'o-1', gross: '6640' }]]);
    // A second pass records nothing more.
    await fiatPayoutsTick(w.deps);
    expect(w.rows).toHaveLength(1);
  });

  it('collects dust even while the stamped account cannot be paid: no wire goes out for it', async () => {
    const w = world([key({ deal_id: 'd-dust2' }), buyerKey({ deal_id: 'd-dust2' })], { '0xBuyerAddr': 6_640n }, 'Funded');
    w.accounts.set(BUYER_ACCOUNT, { ...w.accounts.get(BUYER_ACCOUNT)!, verifiedAt: null });
    await fiatPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.status, r.sentBy])).toEqual([['SENT', SYSTEM_SENT]]);
  });

  it('still records a normal order when a sub-cent remainder comes with a real refund', async () => {
    const w = world([key({ deal_id: 'd-real' }), buyerKey({ deal_id: 'd-real' })], { '0xBuyerAddr': 5_006_640n }, 'Funded');
    await fiatPayoutsTick(w.deps);
    const a = wireOrderAmounts(5_006_640n, DECIMALS);
    expect(a.net).toBe(4_990_000n);
    expect(w.rows.map((r) => [r.status, r.sentBy, r.attempt, r.net, r.fee])).toEqual([['QUEUED', null, 0, '4990000', a.fee.toString()]]);
    expect(w.audits.map((a) => a.type)).toEqual(['FIAT_REFUND_QUEUED']);
  });

  it('never touches a secure deal or a public crypto deal', async () => {
    for (const over of [{ privacy: 'SECURE' }, { rail: 'CRYPTO' }]) {
      const w = world([key(over), buyerKey(over)], { '0xSellerAddr': 10_000_000n, '0xBuyerAddr': 5_000_000n }, 'Settled');
      w.transfers.push({ from: '0xSellerAddr', ref: '0xsec:0', tx: '0xsec', amount: 7_000_000n });
      expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
      expect(w.calls).toEqual([]);
      expect(w.rows).toEqual([]);
      expect(w.closed).toEqual([]);
    }
  });

  it('ignores, and reports, a key that belongs to neither party of the deal', async () => {
    const stranger = key({ id: 'k-x', subject_id: 'u-stranger', public_key_jwk: '0xStrangerAddr' });
    const w = world([stranger, key(), buyerKey()], { '0xSellerAddr': 10_000_000n, '0xStrangerAddr': 50_000n });
    w.permitted.add('0xStrangerAddr');
    await fiatPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual(['collect 0xSellerAddr 10000000']);
    expect(w.rows.map((r) => r.userId)).toEqual(['u-seller']);
    expect(w.logs.some((l) => /neither party/.test(l))).toBe(true);
  });

  it('keeps an address open, recording nothing, when the deal has no stamped account for a collection', async () => {
    const w = world([key({ seller_bank_account_id: null }), buyerKey({ seller_bank_account_id: null })], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xorphan:0', tx: '0xorphan', amount: 5_000_000n });
    await fiatPayoutsTick(w.deps);
    expect(w.rows).toEqual([]);
    expect(w.closed).toEqual(['k-buyer']);
  });
});

describe('a public fiat back-to-back sale in the fiat payout pass', () => {
  const SUPPLIER_ACCOUNT = '00000000-0000-0000-0000-0000000000c3';
  const ctx = (over: Partial<SplitContext> = {}): SplitContext => ({
    linkId: 'l1', saleDealId: 'd1', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'WIRE',
    supplierWallet: null, supplierChain: null, supplierBankAccountId: SUPPLIER_ACCOUNT, currency: 'EUR', bankId: 'bank-delubac',
    sale: { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 100, state: 'RELEASED' }] },
    due: [{ id: 'p1', seq: 1, amount: 850_000_000n }], held: 0n, splitRefs: [], ...over,
  });
  // deals.b2b_role: the sale is routed by it, never by its link row (the purchase's erasure deletes that).
  const sale = (over: Partial<FiatDealKey> = {}) => key({ b2b_role: 'SALE', ...over });

  /** The pass with the split wired; the currency's chain view reads the seller address and what the escrow released to it. */
  function splitWorld(keys: FiatDealKey[], balances: Record<string, bigint>, c: SplitContext, released: bigint, escrowState = 'Active') {
    const w = world(keys, balances, escrowState);
    w.accounts.set(SUPPLIER_ACCOUNT, { id: SUPPLIER_ACCOUNT, userId: 'supplier', currency: 'EUR', verifiedAt: new Date('2026-10-01') });
    const f = fakeSplitPort(c);
    const chain = { released, block: 100, fail: null as string | null, viewed: [] as string[] };
    const alarms: Array<[string, bigint]> = [];
    const completed: string[] = [];
    const forCurrency = w.deps.forCurrency;
    w.deps.forCurrency = async (currency) => {
      const cur = await forCurrency(currency);
      return cur && {
        ...cur,
        saleChain: {
          chainView: async (a: string) => {
            chain.viewed.push(currency);
            if (chain.fail) throw new Error(chain.fail);
            return { balance: w.bal.get(a) ?? 0n, releasedToSeller: chain.released, block: chain.block };
          },
          releasedToSellerAt: async () => chain.released,
          hotWalletSendPending: async () => false,
        },
      };
    };
    w.deps.b2b = {
      port: f.port, sink: f.sink,
      divertAlarm: async (id, missing) => { alarms.push([id, missing]); },
      releaseUnrecordedAlarm: async () => {},
      completePurchase: async (id) => { completed.push(id); },
    };
    return { ...w, f, chain, alarms, completed };
  }

  it('orders one wire to the supplier and one to the trader out of one collection, read in the currency, and tells the sale\'s history nothing of it', async () => {
    const w = splitWorld([sale(), buyerKey({ b2b_role: 'SALE' })], { '0xSellerAddr': 1_000_000_000n }, ctx(), 1_000_000_000n);
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 2 });
    expect(collects(w.calls)).toEqual(['collect 0xSellerAddr 1000000000']);
    expect(w.rows).toEqual([]);
    expect(w.f.wires.map((o) => [o.dealId, o.party, o.userId, o.bankAccountId, o.gross, o.status, o.collectRef])).toEqual([
      ['purchase', 'SUPPLIER', 'supplier', SUPPLIER_ACCOUNT, '850000000', 'QUEUED', '0xtx1:0#b2b:p1'],
      ['d1', 'SELLER', 'u-seller', SELLER_ACCOUNT, '150000000', 'QUEUED', '0xtx1:0'],
    ]);
    expect(w.chain.viewed).toContain('EUR');
    expect(w.audits.map((a) => [a.dealId, a.type])).toEqual([[null, 'B2B_SPLIT']]);
    expect(await fiatPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.f.wires).toHaveLength(2);
  });

  it("holds the supplier's wire while their account cannot be paid, and still orders the trader's", async () => {
    const w = splitWorld([sale({ deal_id: 'd-unverified' })], { '0xSellerAddr': 1_000_000_000n }, ctx(), 1_000_000_000n);
    w.accounts.set(SUPPLIER_ACCOUNT, { id: SUPPLIER_ACCOUNT, userId: 'supplier', currency: 'EUR', verifiedAt: null });
    await fiatPayoutsTick(w.deps);
    expect(w.f.wires.map((o) => [o.party, o.status, o.heldReason])).toEqual([['SUPPLIER', 'HELD', 'ACCOUNT'], ['SELLER', 'QUEUED', null]]);
  });

  it('collects nothing while the escrow released more to the seller than the database recorded', async () => {
    const w = splitWorld([sale({ deal_id: 'd-ahead' })], { '0xSellerAddr': 1_000_000_000n },
      ctx({ sale: { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 100, state: 'ACCEPTED' }] } }), 1_000_000_000n);
    await fiatPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual([]);
    expect(w.f.wires).toEqual([]);
  });

  it('collects nothing when the chain cannot be read, and keeps the address open once the deal is over', async () => {
    const w = splitWorld([sale({ deal_id: 'd-dark', state: 'COMPLETED' })], {}, ctx(), 1_000_000_000n, 'Settled');
    w.chain.fail = 'rpc down';
    await fiatPayoutsTick(w.deps);
    expect(w.f.wires).toEqual([]);
    expect(w.closed).toEqual([]);
  });

  it('is never paid out the plain way without the split wired: nothing collected, nothing recorded, the address kept open', async () => {
    const w = world([sale({ deal_id: 'd-nowire', state: 'COMPLETED' })], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xsplit:0', tx: '0xsplit', amount: 1_000_000_000n });
    await fiatPayoutsTick(w.deps);
    await fiatPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(w.closed).toEqual([]);
    expect(w.logs.filter((m) => /back-to-back/.test(m))).toHaveLength(1);
  });

  it('raises the divert alarm, and completes the purchase of a completed sale with no row left due', async () => {
    const divert = splitWorld([sale({ deal_id: 'd-divert' })], {}, ctx(), 1_000_000_000n);
    await fiatPayoutsTick(divert.deps);
    expect(divert.alarms).toEqual([['d-divert', 1_000_000_000n]]);
    const done = splitWorld([sale({ deal_id: 'd-done', state: 'COMPLETED' })], {}, ctx({ due: [], splitRefs: ['0xs:0'] }), 1_000_000_000n, 'Settled');
    done.transfers.push({ from: '0xSellerAddr', ref: '0xs:0', tx: '0xs', amount: 1_000_000_000n });
    await fiatPayoutsTick(done.deps);
    expect(done.completed).toEqual(['d-done']);
    expect(done.closed).toEqual(['k-seller']);
  });
});
