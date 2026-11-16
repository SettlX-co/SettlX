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

// The chain: the escrow's state and nonces, token balances, and the hot wallet's transfers.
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
  },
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
    debit: async (e: { userId: string; kind: string; amount: string; ref: string }) => {
      if (has(e.kind, e.ref)) return false;
      const funds = accountBalance.get(e.userId) ?? 0;
      if (funds < Number(e.amount)) throw new actual.AccountShortError(String(funds), e.amount);
      accountBalance.set(e.userId, funds - Number(e.amount));
      ledger.push({ ...e, amount: `-${Number(e.amount).toFixed(6)}` });
      return true;
    },
    credit: async (e: { userId: string; kind: string; amount: string; ref: string }) => {
      if (has(e.kind, e.ref)) return false;
      accountBalance.set(e.userId, (accountBalance.get(e.userId) ?? 0) + Number(e.amount));
      ledger.push({ ...e, amount: Number(e.amount).toFixed(6) });
      return true;
    },
    entryAmount: async (kind: string, ref: string) => has(kind, ref)?.amount ?? null,
  };
});

import { securexSettlement } from './runtime';
import { AccountShortError } from '../accounts/ledger';
import { accountsTick } from '../accounts/sweep';
import { NONCE } from './nonces';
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
  updatedAt: Date; transfers: Array<{ tx: string; nonce: number; amount: string }>;
};
const audits: Array<{ event: string; txHash?: string | null; source?: string; returned?: bigint }> = [];
const logs: string[] = [];
let resultFails: ((r: TopUpResult) => boolean) | null = null;

const repo = {
  fundTopUpTransfers: async () => row.transfers,
  recordFundTopUpTransfer: async (_d: string, _s: number, s: { tx: string; nonce: number; amount: string }) => { row.transfers.push(s); },
  // The sweep's view.
  uncreditedAccountDeposits: async () => [],
  failedUnburnedAccountWithdrawals: async () => [],
  openSecurexDealKeys: async () => [{
    id: 'k-buyer', subject_id: 'u-buyer', deal_id: deal.id, public_key_jwk: { crv: 'secp256k1', address: buyer },
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: deal.escrowContractId, privacy: 'SECURE',
  }],
  closeDealKey: async () => {},
  publicCollectRefsAmong: async () => new Set<string>(),
  recordAudit: async () => {},
  hasPendingTopUp: async () => row.status === 'SIGNED' || row.status === 'UNCONFIRMED',
} as any;

function settlement() {
  return securexSettlement(repo, null, {
    dealKey: async (u) => (u === 'u-buyer' ? buyer : null),
    sx: {
      nonceUsed: async (_d: string, nonce: bigint) => {
        if (chain.nonceReadFails > 0) { chain.nonceReadFails--; throw new Error('the RPC node is not answering'); }
        return chain.nonces.has(nonce);
      },
      readDeal: async () => ({ buyer, state: chain.state }),
      tokenBalance: async (who: string) => chain.balances.get(who) ?? 0n,
      permitAndTopUp: async (_d: string, owner: string, amount: bigint, _pd: bigint, _ps: string, nonce: bigint) => {
        chain.relays.push(nonce);
        const mode = chain.relay;
        chain.relay = 'ok';
        if (mode === 'lost') throw new Error('no receipt within 150000ms');
        chain.balances.set(owner, (chain.balances.get(owner) ?? 0n) - amount);
        chain.nonces.add(nonce);
        if (mode === 'landed-but-lost') throw new Error('no receipt within 150000ms');
        return { txHash: '0xtopup' };
      },
    } as any,
  });
}

function book(): TopUpBook {
  const s = settlement();
  return {
    result: async (r, from) => {
      if (resultFails?.(r)) throw new Error('the database went away');
      if (!from.includes(row.status as any)) return false;
      row.status = r.status;
      row.txHash = r.txHash ?? row.txHash;
      row.source = r.source === 'ALREADY_LANDED' ? (row.source ?? 'ALREADY_LANDED') : (r.source ?? row.source);
      row.updatedAt = new Date();
      return true;
    },
    movedNothing: () => s.topUpMovedNothing(deal, row.seq),
    resolve: () => s.resolveTopUp(deal, row.seq),
    audit: async (event, d) => { audits.push({ event, ...d }); },
    log: (m) => { logs.push(m); },
  };
}

/** The buyer sends the top-up: a first attempt, or a retry of the pending row (claimed as the route claims it). */
async function attempt(retry = false) {
  if (retry) {
    expect(pendingState(row)).toBe('retryable');
    row.status = 'SIGNED';
    row.updatedAt = new Date();
  }
  return runTopUp({ retry }, () => settlement().topUp(deal, t), book());
}

/** A read of the deal's top-ups, or the operators' reconcile. */
async function reconcile() {
  return reconcileTopUp(async () => {
    if (pendingState(row) !== 'retryable') return false;
    row.status = 'SIGNED';
    row.updatedAt = new Date();
    return true;
  }, book());
}

const debits = () => ledger.filter((x) => x.kind === 'DEAL_TOPUP');

beforeEach(() => {
  chain.state = 'Active'; chain.nonces.clear(); chain.balances.clear(); chain.nonceReadFails = 0; chain.relay = 'ok'; chain.relays = [];
  chain.hot.next = 0; chain.hot.latest = 0; chain.hot.mined.clear(); chain.hot.inPool.clear(); chain.hot.mode = 'ok'; chain.hot.sent = [];
  ledger.length = 0; accountBalance.clear(); collected.length = 0; audits.length = 0; logs.length = 0; resultFails = null;
  accountBalance.set('u-buyer', 1000);
  chain.balances.set(buyer, 10_000_000n);
  row = { id: 'row', seq: 2, amountBase: '50000000', status: 'SIGNED', txHash: null, source: null, updatedAt: new Date(), transfers: [] };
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
    const b = book();
    b.audit = async () => { throw new Error('the audit chain is locked'); };
    expect(await runTopUp({ retry: false }, () => settlement().topUp(deal, t), b)).toMatchObject({ kind: 'done', recorded: true });
    expect(row.status).toBe('DONE');
    expect(logs).toEqual(['the top-up landed but its audit event could not be written']);
  });
});

describe('a pending top-up on a deal that has closed', () => {
  it('becomes VOID, and the sweep then returns what reached the deal address to the buyer', async () => {
    chain.relay = 'lost';
    await attempt();
    expect(row.status).toBe('UNCONFIRMED');
    // Pending: the sweep leaves the address alone.
    await accountsTick(repo, 6, () => {});
    expect(collected).toEqual([]);

    chain.state = 'Settled';
    expect(await reconcile()).toEqual({ kind: 'void', returned: 0n });
    expect(row.status).toBe('VOID');
    expect(audits).toEqual([{ event: 'FUND_TOP_UP_VOID', returned: 0n }]);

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
    expect(await reconcile()).toEqual({ kind: 'void', returned: 40_000_000n });
    expect(ledger.filter((x) => x.kind === 'DEAL_TOPUP_REVERSED')).toEqual([
      { userId: 'u-buyer', kind: 'DEAL_TOPUP_REVERSED', amount: '40.000000', ref, dealId: deal.id },
    ]);
    expect(accountBalance.get('u-buyer')).toBe(1000);
    // Settled twice, given back once.
    row.status = 'UNCONFIRMED';
    await reconcile();
    expect(accountBalance.get('u-buyer')).toBe(1000);
  });

  it('waits while a transfer for it may still land', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    chain.state = 'Settled';
    expect(await reconcile()).toMatchObject({ kind: 'unconfirmed' });
    expect(row.status).toBe('UNCONFIRMED');
    expect(ledger.filter((x) => x.kind === 'DEAL_TOPUP_REVERSED')).toEqual([]);
  });

  it('is settled by the retry itself when the escrow closed before it', async () => {
    chain.hot.mode = 'lost';
    await attempt();
    drop('0xhot0');
    chain.state = 'Settled';
    expect(await attempt(true)).toEqual({ kind: 'void', returned: 40_000_000n });
    expect(row.status).toBe('VOID');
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
