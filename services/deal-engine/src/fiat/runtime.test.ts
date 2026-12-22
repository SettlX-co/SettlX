jest.mock('../db/client', () => ({ db: {}, schema: {} }));

import { fiatTick, type FiatTickDeps } from './runtime';
import type { FiatChain } from './moves';
import { SYSTEM_SENT, buyerKeyMayClose, type FiatDealKey, type FiatPayoutDeps, type WireOrderRow } from './payouts';
import { deskShows } from './desk';
import { bankOrigin } from './banks';
import { arrivalDepositRef, wireRedemptionRef, wireReissueRef } from './amounts';
import { moneyAuditTarget } from '../b2b/view';

const EUR = '0x00000000000000000000000000000000000000E1';
const HOT = '0x00000000000000000000000000000000000000F0';
const BUYER_ADDR = '0xBuyerAddr';
const BANK = { id: 'bank-delubac', code: 'DELUBAC', name: 'Banque Delubac', active: true };
const BUYER_ACCOUNT = '00000000-0000-0000-0000-0000000000b2';

/** A fake repository holding arrivals and wire orders, and a fake chain that moves balances. */
function world() {
  const balances = new Map<string, bigint>();
  const calls: unknown[][] = [];
  const audits: Array<{ type: string; payload: any; party?: string; dealId?: string | null }> = [];
  /** deals.b2b_role by deal id: what recordPartyMoneyAudit reads (a back-to-back sale's is 'SALE'). */
  const roles = new Map<string, string>();
  const arrivals: any[] = [];
  const orders: any[] = [];
  // Deal key ids the payout pass closed; reopenDealKey opens the buyer's again.
  const closedKeys: string[] = [];
  const accounts = new Map<string, any>([[BUYER_ACCOUNT, { id: BUYER_ACCOUNT, userId: 'u-buyer', currency: 'EUR', verifiedAt: new Date('2026-10-01') }]]);
  const chain: FiatChain = {
    issue: async (token, to, amount, origin, ref) => {
      calls.push(['issue', token, to, amount, origin, ref]);
      balances.set(to, (balances.get(to) ?? 0n) + amount);
      return { txHash: '0xissued' };
    },
    redeemFromHot: async (token, amount, origin, ref) => {
      calls.push(['redeem', token, amount, origin, ref]);
      return { txHash: '0xburned' };
    },
  };
  const repo: any = {
    arrivalsAwaitingIssue: async () => arrivals.filter((a) => a.status === 'CONFIRMED' && !a.issuedAt),
    getExpectedWire: async () => ({ id: 'w1', dealId: 'd1', recipient: BUYER_ADDR }),
    reopenDealKey: async (dealId: string) => {
      const i = dealId === 'd1' ? closedKeys.indexOf('k-buyer') : -1;
      if (i < 0) return null;
      closedKeys.splice(i, 1);
      calls.push(['reopen', 'k-buyer']);
      return 'k-buyer';
    },
    fiatCurrency: async () => ({ code: 'EUR', bankId: BANK.id, token: EUR }),
    getBankPartner: async () => BANK,
    setArrivalIssued: async (id: string, tx: string | null) => { const a = arrivals.find((x) => x.id === id); a.issuedAt = new Date(); a.issueTx = tx; },
    // The deal's state is never asked to issue an arrival.
    get: async () => { throw new Error('the deal is not read to issue an arrival'); },
    wireOrdersPendingChain: async () => orders.filter((o) => (['SENT', 'RETURNED'].includes(o.status) && !o.burnedAt) || (o.status === 'RETURNED' && !o.reissuedAt)),
    wireOrdersToRecheck: async () => orders.filter((o) => o.status === 'QUEUED' || o.status === 'HELD'),
    setWireOrderBurned: async (id: string, attempt: number, tx: string | null) => {
      const o = orders.find((x) => x.id === id);
      if (o.attempt !== attempt || o.burnedAt) return;
      o.burnedAt = new Date(); o.burnTx = tx;
    },
    setWireOrderReissued: async (id: string, tx: string | null) => {
      const o = orders.find((x) => x.id === id);
      Object.assign(o, { reissuedAt: new Date(), reissueTx: tx, status: 'HELD', heldReason: 'RETURNED' });
    },
    setWireOrderState: async (id: string, status: string, heldReason: string | null) => {
      const o = orders.find((x) => x.id === id);
      if (!['QUEUED', 'HELD'].includes(o.status)) return false;
      Object.assign(o, { status, heldReason });
      return true;
    },
    getBankAccount: async (id: string) => accounts.get(id) ?? null,
    recordAudit: async (dealId: string | null, _a: string, type: string, payload: unknown) => { audits.push({ type, payload, dealId }); },
    // A party's money event: the repository decides where it goes (b2b/view.ts moneyAuditTarget); here, for whom.
    recordPartyMoneyAudit: async (dealId: string, party: string, _a: string, type: string, payload: Record<string, unknown>) => {
      const at = moneyAuditTarget(dealId, roles.get(dealId), party);
      audits.push({ type, payload: { ...payload, ...at.extra }, party, dealId: at.dealId });
    },
  };
  return { balances, calls, audits, arrivals, orders, accounts, closedKeys, chain, repo, roles };
}

const order = (over: Record<string, unknown> = {}) => ({
  id: 'o-1', dealId: 'd1', bankId: BANK.id, currency: 'EUR', party: 'BUYER', userId: 'u-buyer', bankAccountId: BUYER_ACCOUNT,
  gross: '1000000000', status: 'QUEUED', heldReason: null, attempt: 0, burnedAt: null, returnedAt: null, reissuedAt: null, ...over,
});

describe('fiatTick', () => {
  it('issues a confirmed arrival to the buyer\'s deal address even though its deal was cancelled before it was issued', async () => {
    const w = world();
    w.arrivals.push({ id: 'a-1', status: 'CONFIRMED', issuedAt: null, expectedId: 'w1', dealId: 'd1', bankId: BANK.id, currency: 'EUR', issued: '499000000' });
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls).toEqual([['issue', EUR, BUYER_ADDR, 499_000_000n, bankOrigin('DELUBAC'), arrivalDepositRef('a-1')]]);
    expect(w.arrivals[0].issuedAt).toBeInstanceOf(Date);
  });

  it('then, in the same pass, wires that arrival back to the buyer\'s refund account as REFUND', async () => {
    const w = world();
    w.arrivals.push({ id: 'a-1', status: 'CONFIRMED', issuedAt: null, expectedId: 'w1', dealId: 'd1', bankId: BANK.id, currency: 'EUR', issued: '499000000' });
    const keys: FiatDealKey[] = [
      { id: 'k-seller', subject_id: 'u-seller', public_key_jwk: '0xSellerAddr' },
      { id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: BUYER_ADDR },
    ].map((k) => ({
      ...k, deal_id: 'd1', state: 'CANCELLED', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc1',
      privacy: 'PUBLIC', rail: 'FIAT', released_seq: null, currency: 'EUR', bank_id: BANK.id,
      seller_bank_account_id: '00000000-0000-0000-0000-0000000000a1', buyer_bank_account_id: BUYER_ACCOUNT,
    }));
    const rows: WireOrderRow[] = [];
    const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint }> = [];
    const closed: string[] = [];
    const payouts: FiatPayoutDeps = {
      repo: {
        openSecurexDealKeys: async () => keys.filter((k) => !closed.includes(k.id)),
        latestReleasedSeq: async () => null,
        wireCollectRefs: async () => rows.map((r) => r.collectRef),
        recordWireOrder: async (row) => { rows.push(row); return `o-${rows.length}`; },
        wireCollectRefOwner: async () => null,
        getBankAccount: w.repo.getBankAccount,
        arrivalReading: async () => ({ unissued: w.arrivals.filter((a) => !a.issuedAt).length, issued: w.arrivals.filter((a) => a.issuedAt).length }),
        closeDealKey: async (id) => { closed.push(id); },
        closeBuyerDealKey: async (id, _d, seen) => {
          if (!buyerKeyMayClose({ unissued: 0, issued: seen }, { unissued: w.arrivals.filter((a) => !a.issuedAt).length, issued: w.arrivals.filter((a) => a.issuedAt).length })) return false;
          closed.push(id);
          return true;
        },
        recordAudit: w.repo.recordAudit,
      },
      forCurrency: async () => ({
        decimals: 6,
        sx: { tokenBalance: async (a) => w.balances.get(a) ?? 0n, readDeal: async () => ({ state: 'Created' }) },
        hotWallet: {
          address: HOT,
          canCollect: async () => true,
          collect: async (from, amount) => {
            w.balances.set(from, (w.balances.get(from) ?? 0n) - amount);
            transfers.push({ from, ref: `0xc${transfers.length}:0`, tx: `0xc${transfers.length}`, amount });
            return `0xc${transfers.length - 1}`;
          },
          collectedFrom: async (from) => transfers.filter((t) => t.from === from).map((t) => ({ ...t, block: 1 })),
        },
      }),
      addressOf: (jwk) => String(jwk),
      log: () => {},
    };
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts });
    expect(rows.map((r) => [r.party, r.purpose, r.reason, r.gross, r.bankAccountId])).toEqual([['BUYER', 'REFUND', 'REFUND', '499000000', BUYER_ACCOUNT]]);
    expect(closed.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('opens the buyer\'s closed deal address again before issuing an arrival to it, so the pass refunds it and closes it again', async () => {
    const w = world();
    // The pass closed both addresses of the cancelled deal before the arrival came in.
    w.closedKeys.push('k-seller', 'k-buyer');
    w.arrivals.push({ id: 'a-1', status: 'CONFIRMED', issuedAt: null, expectedId: 'w1', dealId: 'd1', bankId: BANK.id, currency: 'EUR', issued: '499000000' });
    const keys: FiatDealKey[] = [
      { id: 'k-seller', subject_id: 'u-seller', public_key_jwk: '0xSellerAddr' },
      { id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: BUYER_ADDR },
    ].map((k) => ({
      ...k, deal_id: 'd1', state: 'CANCELLED', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc1',
      privacy: 'PUBLIC', rail: 'FIAT', released_seq: null, currency: 'EUR', bank_id: BANK.id,
      seller_bank_account_id: '00000000-0000-0000-0000-0000000000a1', buyer_bank_account_id: BUYER_ACCOUNT,
    }));
    const rows: WireOrderRow[] = [];
    const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint }> = [];
    const payouts: FiatPayoutDeps = {
      repo: {
        openSecurexDealKeys: async () => keys.filter((k) => !w.closedKeys.includes(k.id)),
        latestReleasedSeq: async () => null,
        wireCollectRefs: async () => rows.map((r) => r.collectRef),
        recordWireOrder: async (row) => { rows.push(row); return `o-${rows.length}`; },
        wireCollectRefOwner: async () => null,
        getBankAccount: w.repo.getBankAccount,
        arrivalReading: async () => ({ unissued: w.arrivals.filter((a) => !a.issuedAt).length, issued: w.arrivals.filter((a) => a.issuedAt).length }),
        closeDealKey: async (id) => { w.closedKeys.push(id); },
        closeBuyerDealKey: async (id, _d, seen) => {
          if (!buyerKeyMayClose({ unissued: 0, issued: seen }, { unissued: w.arrivals.filter((a) => !a.issuedAt).length, issued: w.arrivals.filter((a) => a.issuedAt).length })) return false;
          w.closedKeys.push(id);
          return true;
        },
        recordAudit: w.repo.recordAudit,
      },
      forCurrency: async () => ({
        decimals: 6,
        sx: { tokenBalance: async (a) => w.balances.get(a) ?? 0n, readDeal: async () => ({ state: 'Created' }) },
        hotWallet: {
          address: HOT,
          canCollect: async () => true,
          collect: async (from, amount) => {
            w.balances.set(from, (w.balances.get(from) ?? 0n) - amount);
            transfers.push({ from, ref: `0xr${transfers.length}:0`, tx: `0xr${transfers.length}`, amount });
            return `0xr${transfers.length - 1}`;
          },
          collectedFrom: async (from) => transfers.filter((t) => t.from === from).map((t) => ({ ...t, block: 1 })),
        },
      }),
      addressOf: (jwk) => String(jwk),
      log: () => {},
    };
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts });
    expect(w.calls.map((c) => c[0])).toEqual(['reopen', 'issue']);
    expect(w.audits.find((a) => a.type === 'FIAT_KEY_REOPENED')?.payload).toEqual({ arrivalId: 'a-1', keyId: 'k-buyer' });
    expect(rows.map((r) => [r.party, r.purpose, r.gross])).toEqual([['BUYER', 'REFUND', '499000000']]);
    expect(w.balances.get(BUYER_ADDR)).toBe(0n);
    expect(w.closedKeys.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('leaves an open deal address as it is when issuing (nothing reopened, nothing audited)', async () => {
    const w = world();
    w.arrivals.push({ id: 'a-1', status: 'CONFIRMED', issuedAt: null, expectedId: 'w1', dealId: 'd1', bankId: BANK.id, currency: 'EUR', issued: '499000000' });
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls.map((c) => c[0])).toEqual(['issue']);
    expect(w.audits).toEqual([]);
  });

  it('burns a sent order\'s gross from the hot wallet under the bank\'s origin, once per attempt', async () => {
    const w = world();
    w.orders.push(order({ status: 'SENT', attempt: 1 }));
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls).toEqual([['redeem', EUR, 1_000_000_000n, bankOrigin('DELUBAC'), wireRedemptionRef('o-1', 1)]]);
    expect(w.orders[0].burnTx).toBe('0xburned');
    // Written for the order's party: a back-to-back sale's trader's goes to the platform log, never the sale's history.
    expect(w.audits.map((a) => [a.type, a.party])).toEqual([['FIAT_WIRE_BURNED', 'BUYER']]);
  });

  it('issues a returned order\'s gross again to the hot wallet once, and holds the order', async () => {
    const w = world();
    w.orders.push(order({ status: 'RETURNED', attempt: 1, burnedAt: new Date(), returnedAt: new Date() }));
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls).toEqual([['issue', EUR, HOT, 1_000_000_000n, bankOrigin('DELUBAC'), wireReissueRef('o-1', 1)]]);
    expect(w.orders[0]).toMatchObject({ status: 'HELD', heldReason: 'RETURNED' });
  });

  it('burns a returned order whose burn never happened before issuing it again', async () => {
    const w = world();
    w.orders.push(order({ status: 'RETURNED', attempt: 1, burnedAt: null, returnedAt: new Date() }));
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls.map((c) => c[0])).toEqual(['redeem', 'issue']);
  });

  it('settles dust left on the buyer address after funding in the same pass: one order sent by the system, its gross burned', async () => {
    const w = world();
    w.balances.set(BUYER_ADDR, 6_640n);
    const keys: FiatDealKey[] = [
      { id: 'k-seller', subject_id: 'u-seller', public_key_jwk: '0xSellerAddr' },
      { id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: BUYER_ADDR },
    ].map((k) => ({
      ...k, deal_id: 'd1', state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc1',
      privacy: 'PUBLIC', rail: 'FIAT', released_seq: null, currency: 'EUR', bank_id: BANK.id,
      seller_bank_account_id: '00000000-0000-0000-0000-0000000000a1', buyer_bank_account_id: BUYER_ACCOUNT,
    }));
    const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint }> = [];
    const payouts: FiatPayoutDeps = {
      repo: {
        openSecurexDealKeys: async () => keys,
        latestReleasedSeq: async () => null,
        wireCollectRefs: async () => w.orders.map((o) => o.collectRef),
        recordWireOrder: async (row) => {
          const id = `o-${w.orders.length + 1}`;
          w.orders.push({ id, ...row, burnedAt: null, returnedAt: null, reissuedAt: null });
          return id;
        },
        wireCollectRefOwner: async () => null,
        getBankAccount: w.repo.getBankAccount,
        arrivalReading: async () => ({ unissued: 0, issued: 0 }),
        closeDealKey: async () => {},
        closeBuyerDealKey: async () => false,
        recordAudit: w.repo.recordAudit,
      },
      forCurrency: async () => ({
        decimals: 6,
        sx: { tokenBalance: async (a) => w.balances.get(a) ?? 0n, readDeal: async () => ({ state: 'Funded' }) },
        hotWallet: {
          address: HOT,
          canCollect: async () => true,
          collect: async (from, amount) => {
            w.balances.set(from, (w.balances.get(from) ?? 0n) - amount);
            transfers.push({ from, ref: `0xd${transfers.length}:0`, tx: `0xd${transfers.length}`, amount });
            return `0xd${transfers.length - 1}`;
          },
          collectedFrom: async (from) => transfers.filter((t) => t.from === from).map((t) => ({ ...t, block: 1 })),
        },
      }),
      addressOf: (jwk) => String(jwk),
      log: () => {},
    };
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts });
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts });
    expect(w.orders).toHaveLength(1);
    expect(w.orders[0]).toMatchObject({ status: 'SENT', sentBy: SYSTEM_SENT, attempt: 1, net: '0', burnTx: '0xburned' });
    expect(w.calls).toEqual([['redeem', EUR, 6_640n, bankOrigin('DELUBAC'), wireRedemptionRef('o-1', 1)]]);
    expect(w.audits.map((a) => a.type)).toEqual(['FIAT_WIRE_DUST_KEPT', 'FIAT_WIRE_BURNED']);
    expect(deskShows(w.orders[0])).toBe(false);
  });

  it('records a burn against the attempt it burned for (a stale call for an earlier attempt marks nothing)', async () => {
    const w = world();
    w.orders.push(order({ status: 'SENT', attempt: 2 }));
    await w.repo.setWireOrderBurned('o-1', 1, '0xold');
    expect(w.orders[0].burnedAt).toBeNull();
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls).toEqual([['redeem', EUR, 1_000_000_000n, bankOrigin('DELUBAC'), wireRedemptionRef('o-1', 2)]]);
    expect(w.orders[0].burnedAt).toBeInstanceOf(Date);
  });

  it('never burns or issues for a queued or held order', async () => {
    const w = world();
    w.orders.push(order({ id: 'o-q' }), order({ id: 'o-h', status: 'HELD', heldReason: 'ACCOUNT' }));
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.calls).toEqual([]);
  });

  it('holds a queued order whose account went unverified, and queues it again once SettlX verified it', async () => {
    const w = world();
    w.orders.push(order());
    w.accounts.get(BUYER_ACCOUNT).verifiedAt = null;
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.orders[0]).toMatchObject({ status: 'HELD', heldReason: 'ACCOUNT' });
    w.accounts.get(BUYER_ACCOUNT).verifiedAt = new Date();
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.orders[0]).toMatchObject({ status: 'QUEUED', heldReason: null });
    expect(w.audits.map((a) => [a.type, a.payload.problem ?? null])).toEqual([['FIAT_WIRE_ORDER_HELD', 'UNVERIFIED'], ['FIAT_WIRE_ORDER_REQUEUED', null]]);
  });

  it("writes a back-to-back sale's trader order held or queued again to the platform log, and the end buyer's to the sale", async () => {
    const w = world();
    w.roles.set('d1', 'SALE');
    // The trader's (SELLER) account is not one SettlX holds: held. The end buyer's goes unverified, then verified again.
    w.orders.push(order({ id: 'o-t', party: 'SELLER', userId: 'u-trader', bankAccountId: 'acc-trader' }), order({ id: 'o-b' }));
    w.accounts.get(BUYER_ACCOUNT).verifiedAt = null;
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    w.accounts.set('acc-trader', { id: 'acc-trader', userId: 'u-trader', currency: 'EUR', verifiedAt: new Date() });
    w.accounts.get(BUYER_ACCOUNT).verifiedAt = new Date();
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.audits.map((a) => [a.type, a.payload.orderId, a.dealId, a.payload.saleDealId ?? null])).toEqual([
      ['FIAT_WIRE_ORDER_HELD', 'o-t', null, 'd1'],
      ['FIAT_WIRE_ORDER_HELD', 'o-b', 'd1', null],
      ['FIAT_WIRE_ORDER_REQUEUED', 'o-t', null, 'd1'],
      ['FIAT_WIRE_ORDER_REQUEUED', 'o-b', 'd1', null],
    ]);
  });

  it('keeps a returned order held until the account is verified after the return', async () => {
    const w = world();
    const returnedAt = new Date('2026-10-20');
    w.orders.push(order({ status: 'HELD', heldReason: 'RETURNED', attempt: 1, burnedAt: returnedAt, returnedAt, reissuedAt: returnedAt }));
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.orders[0].status).toBe('HELD');
    w.accounts.get(BUYER_ACCOUNT).verifiedAt = new Date('2026-10-21');
    await fiatTick(w.repo, () => {}, { chain: w.chain, hot: HOT, payouts: null });
    expect(w.orders[0]).toMatchObject({ status: 'QUEUED', heldReason: null });
  });
});
