import { ethers } from 'ethers';

/**
 * How a top-up stands after each way it can fail, through the live wiring
 * (securex/runtime.ts securexSettlement, with its real fundFromAccount) and
 * runTopUp, which records the row. A top-up is FAILED only when nothing
 * moved; where money may have moved it stays UNCONFIRMED and its retry, under
 * the same number and debit reference, completes it without a second debit;
 * once it landed it is never recorded as failed.
 */

const ledger: Array<{ userId: string; kind: string; amount: string; ref: string }> = [];
const accountBalance = new Map<string, number>();
const transfers: Array<{ to: string; amount: bigint; ok: boolean }> = [];
let transferFails: 'no' | 'lost' | 'landed-but-lost' = 'no';
const chainBalance = new Map<string, bigint>();

jest.mock('../securex.service', () => ({
  securex: () => ({
    escrow: '0x' + 'ee'.repeat(20),
    sx: { chainId: async () => 90210n, tokenDecimals: async () => 6, permitDigest: async () => ({}) },
  }),
}));
jest.mock('../accounts/hot-wallet', () => ({
  hotWallet: () => ({ address: '0xHot' }),
  transferFromHot: async (_hw: unknown, to: string, amount: bigint) => {
    const mode = transferFails;
    transferFails = 'no';
    if (mode === 'landed-but-lost') chainBalance.set(to, (chainBalance.get(to) ?? 0n) + amount);
    transfers.push({ to, amount, ok: mode === 'no' });
    if (mode !== 'no') throw new Error('no receipt within 40s');
    chainBalance.set(to, (chainBalance.get(to) ?? 0n) + amount);
    return '0xhot';
  },
}));
jest.mock('../accounts/ledger', () => {
  const actual = jest.requireActual('../accounts/ledger');
  return {
    ...actual,
    // As the real debit: once per (kind, ref), refused when the account is short.
    debit: async (e: { userId: string; kind: string; amount: string; ref: string }) => {
      if (ledger.some((x) => x.kind === e.kind && x.ref === e.ref)) return false;
      const have = accountBalance.get(e.userId) ?? 0;
      if (have < Number(e.amount)) throw new actual.AccountShortError(String(have), e.amount);
      accountBalance.set(e.userId, have - Number(e.amount));
      ledger.push(e);
      return true;
    },
  };
});

import { securexSettlement } from './runtime';
import { AccountShortError } from '../accounts/ledger';
import { NONCE } from './nonces';
import { runTopUp, topUpSlot, type TopUpResult } from './top-up';
import { chainDealId } from './actions';

process.env.SECUREX_PLATFORM_KEY = ethers.Wallet.createRandom().privateKey;

const buyer = ethers.Wallet.createRandom().address;
const deal = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', totalAmount: '1000.00', feeBps: 200, buyerId: 'u-buyer', sellerId: 'u-seller',
  rail: 'CRYPTO', privacy: 'SECURE', escrowContractId: chainDealId('6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90'),
};
const t = { seq: 2, amount: 50_000_000n, permitDeadline: 9_999n, permitSignature: '0xp', topUpSignature: '0xs' };

let relayed: bigint[] = [];
let landedNonces = new Set<bigint>();
function settlement() {
  return securexSettlement({} as any, null, {
    dealKey: async (u) => (u === 'u-buyer' ? buyer : null),
    sx: {
      nonceUsed: async (_d: string, nonce: bigint) => landedNonces.has(nonce),
      tokenBalance: async (who: string) => chainBalance.get(who) ?? 0n,
      permitAndTopUp: async (_d: string, owner: string, amount: bigint, _pd: bigint, _ps: string, nonce: bigint) => {
        relayed.push(nonce);
        chainBalance.set(owner, (chainBalance.get(owner) ?? 0n) - amount);
        landedNonces.add(nonce);
        return { txHash: '0xt' };
      },
    } as any,
  });
}

function recorder(over: { failOn?: (r: TopUpResult) => boolean; auditFails?: boolean } = {}) {
  const results: string[] = [];
  const logs: string[] = [];
  return {
    results, logs,
    record: {
      result: async (_id: string, r: TopUpResult) => {
        if (over.failOn?.(r)) { results.push(`${r.status}!`); throw new Error('the database went away'); }
        results.push(r.status);
      },
      audit: async () => { if (over.auditFails) throw new Error('the audit chain is locked'); },
      log: (m: string) => { logs.push(m); },
    },
  };
}

beforeEach(() => {
  ledger.length = 0; transfers.length = 0; chainBalance.clear(); accountBalance.clear();
  transferFails = 'no'; relayed = []; landedNonces = new Set();
  accountBalance.set('u-buyer', 1000);
  chainBalance.set(buyer, 10_000_000n);
});

describe("the hot wallet's transfer failing after the account was debited", () => {
  it('leaves the top-up UNCONFIRMED, and its retry completes the transfer without a second debit', async () => {
    transferFails = 'lost';
    const first = recorder();
    expect(await runTopUp('row', () => settlement().topUp(deal, t), first.record)).toMatchObject({ kind: 'unconfirmed' });
    expect(first.results).toEqual(['UNCONFIRMED']);
    expect(ledger).toEqual([{ userId: 'u-buyer', kind: 'DEAL_TOPUP', amount: '40.0', ref: `topup:${deal.id}:2`, dealId: deal.id }]);
    expect(relayed).toEqual([]);

    const retry = recorder();
    expect(await runTopUp('row', () => settlement().topUp(deal, t), retry.record))
      .toEqual({ kind: 'done', txHash: '0xt', source: 'ACCOUNT' });
    expect(retry.results).toEqual(['DONE']);
    expect(ledger).toHaveLength(1);
    expect(accountBalance.get('u-buyer')).toBe(960);
    expect(transfers.map((x) => [x.amount, x.ok])).toEqual([[40_000_000n, false], [40_000_000n, true]]);
    expect(relayed).toEqual([NONCE.topUp(2)]);
  });

  it('sends nothing more when the lost transfer had in fact arrived', async () => {
    transferFails = 'landed-but-lost';
    expect(await runTopUp('row', () => settlement().topUp(deal, t), recorder().record)).toMatchObject({ kind: 'unconfirmed' });
    expect(await runTopUp('row', () => settlement().topUp(deal, t), recorder().record))
      .toEqual({ kind: 'done', txHash: '0xt', source: 'DEAL_ADDRESS' });
    expect(ledger).toHaveLength(1);
    expect(transfers).toHaveLength(1);
    expect(relayed).toEqual([NONCE.topUp(2)]);
  });
});

describe('an account that cannot cover the top-up', () => {
  it('fails it with nothing moved, and the next top-up takes a new number', async () => {
    accountBalance.set('u-buyer', 5);
    const r = recorder();
    const out = await runTopUp('row', () => settlement().topUp(deal, t), r.record);
    expect(out.kind).toBe('failed');
    expect((out as any).error).toBeInstanceOf(AccountShortError);
    expect(r.results).toEqual(['FAILED']);
    expect([ledger, transfers, relayed]).toEqual([[], [], []]);
    const rows = [{ id: 'a', seq: 0, status: 'DONE', amountBase: '1' }, { id: 'b', seq: 1, status: 'DONE', amountBase: '1' },
      { id: 'c', seq: 2, status: 'FAILED', amountBase: '50000000' }];
    expect(topUpSlot(rows, null, 50_000_000n)).toEqual({ kind: 'new', seq: 3 });
  });
});

describe('the bookkeeping after a top-up landed', () => {
  it('never records it failed when the DONE write throws: it is left for a retry to find it landed', async () => {
    const r = recorder({ failOn: (x) => x.status === 'DONE' });
    expect(await runTopUp('row', () => settlement().topUp(deal, { ...t, amount: 5_000_000n }), r.record))
      .toEqual({ kind: 'done', txHash: '0xt', source: 'DEAL_ADDRESS' });
    expect(r.results).toEqual(['DONE!', 'UNCONFIRMED']);
    expect(r.logs).toHaveLength(1);
    // The retry asks the escrow, finds the nonce taken and records it done with nothing moved.
    const retry = recorder();
    expect(await runTopUp('row', () => settlement().topUp(deal, { ...t, amount: 5_000_000n }), retry.record))
      .toEqual({ kind: 'done', txHash: null, source: 'ALREADY_LANDED' });
    expect(retry.results).toEqual(['DONE']);
    expect(relayed).toEqual([NONCE.topUp(2)]);
  });

  it('keeps it DONE when only the audit event cannot be written', async () => {
    const r = recorder({ auditFails: true });
    expect(await runTopUp('row', () => settlement().topUp(deal, { ...t, amount: 5_000_000n }), r.record))
      .toMatchObject({ kind: 'done' });
    expect(r.results).toEqual(['DONE']);
    expect(r.logs).toEqual(['the top-up landed but its audit event could not be written']);
  });
});
