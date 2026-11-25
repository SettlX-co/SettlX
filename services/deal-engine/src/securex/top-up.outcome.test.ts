import { ethers } from 'ethers';

/**
 * How a top-up stands after each way it can fail, through the live wiring
 * (securex/runtime.ts securexSettlement, with its real account wiring) and
 * runTopUp / reconcileTopUp, which record the row, then the account sweep.
 *
 * What must hold throughout: the buyer is never debited twice, SettlX never
 * pays twice, nothing is FAILED unless it is proven that nothing moved, and a
 * pending top-up always has a way out that gives the buyer back what it took.
 */

const ESCROW = '0x' + 'ee'.repeat(20);
const buyer = ethers.getAddress('0x' + 'b1'.repeat(20));

// The chain: the escrow's state and the top-up nonces it took, token balances, and the hot wallet's transfers.
const chain = {
  state: 'Active',
  nonces: new Set<bigint>(),
  balances: new Map<string, bigint>(),
  /** How many of the next nonceUsed reads throw. */
  nonceReadFails: 0,
  /** The next relay: lands and confirms, lands but its confirmation is lost, or is lost. */
  relay: 'ok' as 'ok' | 'landed-but-lost' | 'lost',
  relays: [] as bigint[],
  hot: {
    next: 0, latest: 0,
    mined: new Map<string, { to: string; amount: bigint; nonce: number }>(),
    inPool: new Map<string, { to: string; amount: bigint; nonce: number }>(),
    /** The next hot-wallet transfer: confirmed, or broadcast and its receipt never seen. */
    mode: 'ok' as 'ok' | 'lost',
    sent: [] as bigint[],
    /** Runs before the next transfer is written down: a stall, during which another caller acts. */
    beforeRecord: null as null | (() => Promise<void>),
  },
  /** Runs before the next debit: a stall, during which another caller acts. */
  beforeDebit: null as null | (() => Promise<void>),
};
function pay(to: string, amount: bigint) { chain.balances.set(to, (chain.balances.get(to) ?? 0n) + amount); }
function mine(tx: string) {
  const t = chain.hot.inPool.get(tx)!;
  chain.hot.inPool.delete(tx);
  chain.hot.mined.set(tx, t);
  chain.hot.latest = Math.max(chain.hot.latest, t.nonce + 1);
  pay(t.to, t.amount);
}
/** Another hot-wallet transaction takes the lost transfer's nonce: it can never be mined. */
function drop(tx: string) {
  const t = chain.hot.inPool.get(tx)!;
  chain.hot.inPool.delete(tx);
  chain.hot.latest = Math.max(chain.hot.latest, t.nonce + 1);
}

// The account ledger: one entry per (kind, ref), as the real one.
const ledger: Array<{ userId: string; kind: string; amount: string; ref: string }> = [];
const accountBalance = new Map<string, number>();
const collected: bigint[] = [];

jest.mock('../securex.service', () => ({
  securex: () => ({
    escrow: ESCROW,
    sx: {
      chainId: async () => 90210n, tokenDecimals: async () => 6, permitDigest: async () => ({}),
      tokenBalance: async (who: string) => chain.balances.get(who) ?? 0n,
      readDeal: async () => ({ state: chain.state }),
    },
  }),
}));
jest.mock('../accounts/hot-wallet', () => ({
  hotWallet: () => ({ address: '0xHot' }),
  transferFromHot: async () => { throw new Error('the funding path is not under test'); },
  transferFromHotRecorded: async (_hw: unknown, to: string, amount: bigint, record: (s: { tx: string; nonce: number }) => Promise<void>) => {
    const nonce = chain.hot.next++;
    const tx = `0xhot${nonce}`;
    const stall = chain.hot.beforeRecord;
    chain.hot.beforeRecord = null;
    if (stall) await stall();
    await record({ tx, nonce });
    chain.hot.sent.push(amount);
    chain.hot.inPool.set(tx, { to, amount, nonce });
    const mode = chain.hot.mode;
    chain.hot.mode = 'ok';
    if (mode === 'lost') throw new Error(`no receipt for ${tx} within 150000ms`);
    mine(tx);
    return tx;
  },
  transferStanding: async (_hw: unknown, s: { tx: string; nonce: number }) =>
    chain.hot.mined.has(s.tx) ? 'MINED' : chain.hot.latest > s.nonce ? 'FAILED' : 'PENDING',
  canCollect: async () => true,
  collect: async (_hw: unknown, from: string, amount: bigint) => {
    collected.push(amount);
    chain.balances.set(from, 0n);
    return '0xcollect';
  },
  collectedFrom: async () => collected.map((amount, i) => ({ ref: `0xcollect:${i}`, tx: '0xcollect', amount })),
}));
jest.mock('../accounts/ledger', () => {
  const actual = jest.requireActual('../accounts/ledger');
  const has = (kind: string, ref: string) => ledger.find((x) => x.kind === kind && x.ref === ref);
  return {
    ...actual,
    // As the real ones: the guard runs first, in the movement's transaction; one entry per (kind, ref).
    debit: async (e: { userId: string; kind: string; amount: string; ref: string }, guard?: (tx: unknown) => Promise<void>) => {
      const stall = chain.beforeDebit;
      chain.beforeDebit = null;
      if (stall) await stall();
      if (guard) await guard(undefined);
      if (has(e.kind, e.ref)) return false;
      const funds = accountBalance.get(e.userId) ?? 0;
      if (funds < Number(e.amount)) throw new actual.AccountShortError(String(funds), e.amount);
      accountBalance.set(e.userId, funds - Number(e.amount));
      ledger.push({ ...e, amount: `-${Number(e.amount).toFixed(6)}` });
      return true;
    },
    credit: async (e: { userId: string; kind: string; amount: string; ref: string }, guard?: (tx: unknown) => Promise<void>) => {
      if (guard) await guard(undefined);
      if (has(e.kind, e.ref)) return false;
      accountBalance.set(e.userId, (accountBalance.get(e.userId) ?? 0) + Number(e.amount));
      ledger.push({ ...e, amount: Number(e.amount).toFixed(6) });
      return true;
    },
    entryAmount: async (kind: string, ref: string) => has(kind, ref)?.amount ?? null,
  };
});
// No deal here is financed: the sweep's loan path for a buyer's return (loans/repay.ts) is the plain credit above.
jest.mock('../loans/repay', () => ({
  creditReturnRepayingLoan: async (e: unknown) => ({ credited: await jest.requireMock('../accounts/ledger').credit(e) }),
  loanDeliveredTo: () => async () => true,
}));

import { securexSettlement } from './runtime';
import { AccountShortError } from '../accounts/ledger';
import { accountsTick } from '../accounts/sweep';
import { NONCE } from './nonces';
import { TopUpClaimLostError, type TopUpHold } from './settlement';
import { STALE_SIGNED_SECS, pendingState, reconcileTopUp, runTopUp, topUpSlot, type TopUpBook, type TopUpResult } from './top-up';
import { chainDealId } from './actions';

process.env.SECUREX_PLATFORM_KEY = ethers.Wallet.createRandom().privateKey;

const deal = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', totalAmount: '1000.00', feeBps: 200, buyerId: 'u-buyer', sellerId: 'u-seller',
  rail: 'CRYPTO', privacy: 'SECURE', escrowContractId: chainDealId('6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90'),
};
const t = { seq: 2, amount: 50_000_000n, permitDeadline: 9_999n, permitSignature: '0xp', topUpSignature: '0xs' };
const ref = `topup:${deal.id}:2`;

// The top-up's row, as the repository keeps it (deal.repository.ts setFundTopUpResult, claimFundTopUp).
let row: {
  id: string; seq: number; amountBase: string; status: string; txHash: string | null; source: string | null;
  claim: string; updatedAt: Date; transfers: Array<{ tx: string; nonce: number; amount: string }>;
};
let claims = 0;
const audits: Array<{ event: string; txHash?: string | null; source?: string; returned?: bigint; delivered?: bigint }> = [];
const logs: string[] = [];
const closedKeys: string[] = [];
let resultFails: ((r: TopUpResult) => boolean) | null = null;

const holds = (hold: TopUpHold) => row.id === hold.id && row.claim === hold.claim && row.status === 'SIGNED';
const repo = {
  fundTopUpTransfers: async () => row.transfers,
  recordFundTopUpTransfer: async (hold: TopUpHold, s: { tx: string; nonce: number; amount: string }) => {
    if (!holds(hold)) throw new TopUpClaimLostError();
    row.transfers.push(s);
  },
  lockFundTopUpHold: async (_tx: unknown, hold: TopUpHold) => { if (!holds(hold)) throw new TopUpClaimLostError(); },
  // The sweep's view.
  uncreditedAccountDeposits: async () => [],
  failedUnburnedAccountWithdrawals: async () => [],
  openSecurexDealKeys: async () => (closedKeys.length ? [] : [{
    id: 'k-buyer', subject_id: 'u-buyer', deal_id: deal.id, public_key_jwk: { crv: 'secp256k1', address: buyer },
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: deal.escrowContractId, privacy: 'SECURE',
  }]),
  closeDealKey: async (id: string) => { closedKeys.push(id); },
  publicCollectRefsAmong: async () => new Set<string>(),
  recordAudit: async () => {},
  hasPendingTopUp: async () => row.status === 'SIGNED' || row.status === 'UNCONFIRMED',
} as any;

function settlement() {
  return securexSettlement(repo, null, {
    dealKey: async (u) => (u === 'u-buyer' ? buyer : null),
    sx: {
      nonceUsed: async (_d: string, op: string, nonce: bigint) => {
        if (chain.nonceReadFails > 0) { chain.nonceReadFails--; throw new Error('the RPC node is not answering'); }
        return op === 'TopUpBuffer' && chain.nonces.has(nonce);
      },
      readDeal: async () => ({ buyer, state: chain.state }),
      tokenBalance: async (who: string) => chain.balances.get(who) ?? 0n,
      permitAndTopUp: async (_d: string, owner: string, amount: bigint, _pd: bigint, _ps: string, nonce: bigint) => {
        chain.relays.push(nonce);
        const mode = chain.relay;
        chain.relay = 'ok';
        if (mode === 'lost' || chain.state !== 'Active') throw new Error('no receipt within 150000ms');
        chain.balances.set(owner, (chain.balances.get(owner) ?? 0n) - amount);
        chain.nonces.add(nonce);
        if (mode === 'landed-but-lost') throw new Error('no receipt within 150000ms');
        return { txHash: '0xtopup' };
      },
    } as any,
  });
}

/** As the route's book (securex/top-up-reconcile.ts topUpBook): every write checks the hold. */
function book(hold: TopUpHold): TopUpBook {
  const s = settlement();
  return {
    result: async (r) => {
      if (resultFails?.(r)) throw new Error('the database went away');
      if (!holds(hold)) return false;
      row.status = r.status;
      row.txHash = r.txHash ?? row.txHash;
      row.source = r.source === 'ALREADY_LANDED' ? (row.source ?? 'ALREADY_LANDED') : (r.source ?? row.source);
      row.updatedAt = new Date();
      return true;
    },
    movedNothing: () => s.topUpMovedNothing(deal, row.seq),
    resolve: () => s.resolveTopUp(deal, row.seq, hold),
    audit: async (event, d) => { audits.push({ event, ...d }); },
    log: (m) => { logs.push(m); },
  };
}

/** A new claim on the row, as insertFundTopUp and claimFundTopUp write one. */
function claimRow(): TopUpHold {
  row.status = 'SIGNED';
  row.claim = `c${++claims}`;
  row.updatedAt = new Date();
  return { id: row.id, claim: row.claim };
}

/** The buyer sends the top-up: a first attempt, or a retry of the pending row (claimed as the route claims it). */
async function attempt(retry = false) {
  if (retry) expect(pendingState(row)).toBe('retryable');
  const hold = claimRow();
  return runTopUp({ retry }, () => settlement().topUp(deal, { ...t, hold }), book(hold));
}

/** A read of the deal's top-ups, the operators' reconcile, or the sweep's. */
async function reconcile() {
  return reconcileTopUp(async () => (pendingState(row) === 'retryable' ? claimRow() : null), book);
}

const debits = () => ledger.filter((x) => x.kind === 'DEAL_TOPUP');
const reversals = () => ledger.filter((x) => x.kind === 'DEAL_TOPUP_REVERSED');
const sweep = () => accountsTick(repo, 6, () => {}, async () => { await reconcile(); });

beforeEach(() => {
  chain.state = 'Active'; chain.nonces.clear(); chain.balances.clear(); chain.nonceReadFails = 0; chain.relay = 'ok'; chain.relays = [];
  chain.hot.next = 0; chain.hot.latest = 0; chain.hot.mined.clear(); chain.hot.inPool.clear(); chain.hot.mode = 'ok'; chain.hot.sent = [];
  chain.hot.beforeRecord = null; chain.beforeDebit = null;
  ledger.length = 0; accountBalance.clear(); collected.length = 0; audits.length = 0; logs.length = 0; closedKeys.length = 0;
  resultFails = null; claims = 0;
  accountBalance.set('u-buyer', 1000);
  chain.balances.set(buyer, 10_000_000n);
  row = {
    id: 'row', seq: 2, amountBase: '50000000', status: 'SIGNED', txHash: null, source: null, claim: 'c0', updatedAt: new Date(), transfers: [],
  };
});

describe('a hot-wallet transfer whose receipt was not seen', () => {
  it('is waited for, never sent again while it may land, and counted once it has', async () => {
    chain.hot.mode = 'lost';
    expect(await attempt()).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
    expect(debits()).toEqual([{ userId: 'u-buyer', kind: 'DEAL_TOPUP', amount: '-40.000000', ref, dealId: deal.id }]);
    expect(row.transfers.map((s) => s.amount)).toEqual(['40000000']);

    // The buyer retries at once: the transfer is still in the pool, so nothing is sent.
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect(chain.hot.sent).toEqual([40_000_000n]);
    expect(chain.relays).toEqual([]);

    mine('0xhot0');
    expect(await attempt(true)).toEqual({ kind: 'done', txHash: '0xtopup', source: 'ACCOUNT', recorded: true });
    expect(chain.hot.sent).toEqual([40_000_000n]);
    expect(debits()).toHaveLength(1);
    expect(chain.relays).toEqual([NONCE.topUp(2)]);
    expect(audits.map((a) => a.event)).toEqual(['FUND_TOPPED_UP']);
  });

  it('is sent again, under the one debit, once it provably can never land', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    expect(await attempt(true)).toMatchObject({ kind: 'done', source: 'ACCOUNT' });
    expect(chain.hot.sent).toEqual([40_000_000n, 40_000_000n]);
    expect([...chain.hot.mined.values()].map((m) => m.amount)).toEqual([40_000_000n]);
    expect(debits()).toHaveLength(1);
    expect(accountBalance.get('u-buyer')).toBe(960);
  });

  // N6: money reaching the address between attempts does not shrink what the retry delivers.
  it('is sent again in full when money reached the address meanwhile, and what the relay leaves is swept back', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    pay(buyer, 30_000_000n); // the address now holds 40: the top-up would need only 10 more
    expect(await attempt(true)).toMatchObject({ kind: 'done', source: 'ACCOUNT' });
    expect(chain.hot.sent).toEqual([40_000_000n, 40_000_000n]);
    expect(chain.balances.get(buyer)).toBe(30_000_000n);
    await sweep();
    expect(collected).toEqual([30_000_000n]);
    // Debited 40, of which 10 went into the fund with the buyer's own 40; the 30 left over is credited back.
    expect(accountBalance.get('u-buyer')).toBe(990);
  });
});

describe('a retry that fails short of the relay', () => {
  // M6, and C1: the first attempt debited the account; the retry's first read fails.
  it('stays UNCONFIRMED, never FAILED, and a later retry completes it with the one debit', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    chain.nonceReadFails = 10;
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
    chain.nonceReadFails = 0;
    expect(await attempt(true)).toMatchObject({ kind: 'done', recorded: true });
    expect(debits()).toHaveLength(1);
    expect(chain.relays).toEqual([NONCE.topUp(2)]);
  });

  it('stays UNCONFIRMED even when the retry itself proves it moved nothing: an earlier attempt may have', async () => {
    accountBalance.set('u-buyer', 5);
    row.status = 'UNCONFIRMED';
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
  });
});

describe('a first attempt that fails short of the relay', () => {
  it('is FAILED when it provably moved nothing, and the next top-up takes a new number', async () => {
    accountBalance.set('u-buyer', 5);
    const out = await attempt();
    expect(out.kind).toBe('failed');
    expect((out as any).error).toBeInstanceOf(AccountShortError);
    expect(row.status).toBe('FAILED');
    expect([ledger, chain.hot.sent, chain.relays]).toEqual([[], [], []]);
    const rows = [{ id: 'a', seq: 0, status: 'DONE', amountBase: '1' }, { id: 'b', seq: 1, status: 'DONE', amountBase: '1' },
      { id: 'c', seq: 2, status: 'FAILED', amountBase: '50000000' }];
    expect(topUpSlot(rows, null, 50_000_000n)).toEqual({ kind: 'new', seq: 3 });
  });

  it('is left UNCONFIRMED when the proof cannot be read', async () => {
    chain.nonceReadFails = 3; // the attempt's own read, the proof's, and the look at what became of it
    expect(await attempt()).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
  });
});

describe('a top-up that landed but could not be recorded', () => {
  it('is answered as not recorded, never rewritten FAILED, and recorded DONE later with what was known of it, audited once', async () => {
    resultFails = (r) => r.status === 'DONE';
    expect(await attempt()).toEqual({ kind: 'done', txHash: '0xtopup', source: 'ACCOUNT', recorded: false });
    expect(row).toMatchObject({ status: 'UNCONFIRMED', txHash: '0xtopup', source: 'ACCOUNT' });
    expect(audits).toEqual([]);
    resultFails = null;

    // A retry whose first read fails: still not FAILED.
    chain.nonceReadFails = 10;
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
    chain.nonceReadFails = 0;

    // A read of the deal finds it landed.
    expect(await reconcile()).toMatchObject({ kind: 'done', source: 'ALREADY_LANDED', recorded: true });
    expect(row).toMatchObject({ status: 'DONE', txHash: '0xtopup', source: 'ACCOUNT' });
    expect(audits.map((a) => a.event)).toEqual(['FUND_TOPPED_UP']);
    expect(chain.relays).toEqual([NONCE.topUp(2)]);
    expect(debits()).toHaveLength(1);
  });

  it('keeps it DONE when only the audit event cannot be written', async () => {
    const hold = claimRow();
    const b = book(hold);
    b.audit = async () => { throw new Error('the audit chain is locked'); };
    expect(await runTopUp({ retry: false }, () => settlement().topUp(deal, { ...t, hold }), b)).toMatchObject({ kind: 'done', recorded: true });
    expect(row.status).toBe('DONE');
    expect(logs).toEqual(['the top-up landed but its audit event could not be written']);
  });
});

describe('a pending top-up on a deal that has closed', () => {
  it('becomes VOID, and the sweep then returns what reached the deal address to the buyer', async () => {
    chain.relay = 'lost';
    await attempt();
    expect(row.status).toBe('UNCONFIRMED');
    // Pending on a live deal: the sweep leaves the address alone.
    await accountsTick(repo, 6, () => {});
    expect(collected).toEqual([]);

    chain.state = 'Settled';
    expect(await reconcile()).toEqual({ kind: 'void', returned: 0n, delivered: 40_000_000n });
    expect(row.status).toBe('VOID');
    expect(audits).toEqual([{ event: 'FUND_TOP_UP_VOID', returned: 0n, delivered: 40_000_000n }]);

    await accountsTick(repo, 6, () => {});
    // The buyer's own 10 and the 40 brought for the top-up, both credited back.
    expect(collected).toEqual([50_000_000n]);
    expect(ledger.filter((x) => x.kind === 'DEAL_RETURN').map((x) => x.amount)).toEqual(['50.000000']);
    expect(accountBalance.get('u-buyer')).toBe(1010);
  });

  it('gives back from the hot wallet what was debited and never delivered', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    chain.state = 'Refunded';
    expect(await reconcile()).toEqual({ kind: 'void', returned: 40_000_000n, delivered: 0n });
    expect(reversals()).toEqual([
      { userId: 'u-buyer', kind: 'DEAL_TOPUP_REVERSED', amount: '40.000000', ref, dealId: deal.id },
    ]);
    expect(accountBalance.get('u-buyer')).toBe(1000);
    // Settled twice, given back once.
    row.status = 'UNCONFIRMED';
    await reconcile();
    expect(accountBalance.get('u-buyer')).toBe(1000);
  });

  it('is settled by the retry itself when the escrow closed before it', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    chain.state = 'Settled';
    expect(await attempt(true)).toEqual({ kind: 'void', returned: 40_000_000n, delivered: 0n });
    expect(row.status).toBe('VOID');
  });

  // N1 and N5: the sweep itself settles it, and never closes the address while a transfer of it may land.
  it('keeps the deal address open while a transfer for it may still land, then voids it and sweeps what landed', async () => {
    chain.balances.set(buyer, 0n);
    chain.hot.mode = 'lost';
    await attempt(); // 50 debited, its transfer still in the pool
    chain.state = 'Settled';

    await sweep();
    expect(row.status).toBe('UNCONFIRMED');
    expect(closedKeys).toEqual([]);

    mine('0xhot0');
    await sweep();
    expect(row.status).toBe('VOID');
    expect(reversals()).toEqual([]);
    expect(collected).toEqual([50_000_000n]);
    expect(closedKeys).toEqual(['k-buyer']);
    expect(accountBalance.get('u-buyer')).toBe(1000);
  });
});

describe('a holder taken over after stalling', () => {
  // N2: a retry debits, stalls past the bound; the escrow closes; a reconcile takes the row
  // over, gives the 40 back and voids it. The stalled retry must then send nothing.
  it('cannot send what a reconcile already gave back', async () => {
    row.status = 'UNCONFIRMED';
    chain.balances.set(buyer, 10_000_000n);
    chain.hot.beforeRecord = async () => {
      row.updatedAt = new Date(Date.now() - (STALE_SIGNED_SECS + 1) * 1000);
      chain.state = 'Settled';
      expect(await reconcile()).toEqual({ kind: 'void', returned: 40_000_000n, delivered: 0n });
    };
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect(chain.hot.sent).toEqual([]);
    expect(row.status).toBe('VOID');
    expect([debits().length, reversals().length]).toEqual([1, 1]);
    expect(accountBalance.get('u-buyer')).toBe(1000);
    await sweep();
    expect(accountBalance.get('u-buyer')).toBe(1010); // the buyer's own 10, nothing more
  });

  it('cannot debit once a reconcile took the row over', async () => {
    row.status = 'UNCONFIRMED';
    chain.beforeDebit = async () => {
      row.updatedAt = new Date(Date.now() - (STALE_SIGNED_SECS + 1) * 1000);
      chain.state = 'Settled';
      expect(await reconcile()).toEqual({ kind: 'void', returned: 0n, delivered: 0n });
    };
    expect(await attempt(true)).toMatchObject({ kind: 'unconfirmed' });
    expect([debits(), chain.hot.sent]).toEqual([[], []]);
    expect(accountBalance.get('u-buyer')).toBe(1000);
  });
});

describe('a top-up left SIGNED by a relayer that is gone', () => {
  it('is in flight within the bound, and reconciled like an unconfirmed one after it', async () => {
    chain.relay = 'landed-but-lost';
    resultFails = () => true; // the relayer dies: nothing is written after the relay
    await attempt().catch(() => undefined);
    resultFails = null;
    expect(row.status).toBe('SIGNED');
    expect(pendingState(row)).toBe('in-flight');
    expect(await reconcile()).toBeNull();
    expect(topUpSlot([row], null, 50_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_PENDING' });

    row.updatedAt = new Date(Date.now() - (STALE_SIGNED_SECS + 1) * 1000);
    expect(pendingState(row)).toBe('retryable');
    expect(topUpSlot([row], 2, 50_000_000n)).toEqual({ kind: 'retry', row });
    expect(await reconcile()).toMatchObject({ kind: 'done', recorded: true });
    expect(row.status).toBe('DONE');
    expect(chain.relays).toEqual([NONCE.topUp(2)]);
  });
});
