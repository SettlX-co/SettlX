import {
  isPublicPurpose, planPublicMoves, publicPayoutNonce, publicPayoutsTick, publicRedemptionSeed, publicWalletReceives, type PublicDealKey, type PublicPayoutDeps, type PublicPayoutRow, type PublicPlanInput,
} from './public-payouts';
import { withdrawNet } from './fees';

const SELLER_WALLET = '0x00000000000000000000000000000000000000A1';
const BUYER_WALLET = '0x00000000000000000000000000000000000000B2';

function input(over: Partial<PublicPlanInput> = {}, deal: Partial<PublicPlanInput['deal']> = {}): PublicPlanInput {
  return {
    deal: {
      id: 'd1', privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia',
      sellerPayoutWallet: SELLER_WALLET, buyerRefundWallet: BUYER_WALLET, state: 'ACTIVE', ...deal,
    },
    sellerBalance: 0n, buyerBalance: 0n, buyerStillFunding: false, ...over,
  };
}

describe('isPublicPurpose', () => {
  it("is a public deal's payout or refund, or a back-to-back supplier's wallet payout, and never an account withdrawal", () => {
    expect(['PUBLIC_PAYOUT', 'PUBLIC_REFUND', 'B2B_SUPPLIER', 'ACCOUNT', null, undefined].map(isPublicPurpose))
      .toEqual([true, true, true, false, false, false]);
  });
});

describe('planPublicMoves', () => {
  it('pays everything on the seller deal address to the payout wallet, on the deal chain', () => {
    expect(planPublicMoves({ ...input({ sellerBalance: 700n }), latestReleasedSeq: 2 })).toEqual([{
      dealId: 'd1', party: 'SELLER', network: 'ethereum-sepolia', destination: SELLER_WALLET,
      gross: 700n, purpose: 'PUBLIC_PAYOUT', milestoneSeq: 2,
    }]);
  });

  it('leaves the milestone out when none is known to be released', () => {
    const [m] = planPublicMoves(input({ sellerBalance: 700n }));
    expect(m.milestoneSeq).toBeUndefined();
  });

  it('refunds what is on the buyer deal address once the deal is past funding', () => {
    expect(planPublicMoves(input({ buyerBalance: 30n }))).toEqual([{
      dealId: 'd1', party: 'BUYER', network: 'ethereum-sepolia', destination: BUYER_WALLET,
      gross: 30n, purpose: 'PUBLIC_REFUND',
    }]);
  });

  it('moves nothing from the buyer while the buyer is still funding', () => {
    expect(planPublicMoves(input({ buyerBalance: 30n, buyerStillFunding: true }))).toEqual([]);
  });

  it('still pays the seller while the buyer is funding', () => {
    const moves = planPublicMoves(input({ sellerBalance: 5n, buyerBalance: 30n, buyerStillFunding: true }));
    expect(moves.map((m) => m.party)).toEqual(['SELLER']);
  });

  it('pays both parties in one pass', () => {
    const moves = planPublicMoves(input({ sellerBalance: 5n, buyerBalance: 30n }));
    expect(moves.map((m) => m.purpose)).toEqual(['PUBLIC_PAYOUT', 'PUBLIC_REFUND']);
  });

  it('moves nothing for a secure deal', () => {
    expect(planPublicMoves(input({ sellerBalance: 5n, buyerBalance: 30n }, { privacy: 'SECURE' }))).toEqual([]);
  });

  it('moves nothing for a public fiat deal', () => {
    expect(planPublicMoves(input({ sellerBalance: 5n, buyerBalance: 30n }, { rail: 'FIAT' }))).toEqual([]);
  });

  it('moves nothing for a public deal with no chain', () => {
    expect(planPublicMoves(input({ sellerBalance: 5n }, { chain: null as any }))).toEqual([]);
  });

  it('moves nothing when a stamped wallet is missing, and says which', () => {
    const missing: string[] = [];
    const moves = planPublicMoves(
      input({ sellerBalance: 5n, buyerBalance: 30n }, { sellerPayoutWallet: null, buyerRefundWallet: null }),
      (dealId, party) => missing.push(`${dealId}:${party}`),
    );
    expect(moves).toEqual([]);
    expect(missing).toEqual(['d1:SELLER', 'd1:BUYER']);
  });

  it('moves nothing when the addresses are empty', () => {
    expect(planPublicMoves(input())).toEqual([]);
  });
});

const HOT = '0xHot';

function key(over: Partial<PublicDealKey> = {}): PublicDealKey {
  return {
    id: 'k-seller', subject_id: 'u-seller', deal_id: 'd1', public_key_jwk: '0xSellerAddr',
    state: 'ACTIVE', buyer_id: 'u-buyer', seller_id: 'u-seller', escrow_contract_id: 'esc1', privacy: 'PUBLIC',
    rail: 'CRYPTO', chain: 'ethereum-sepolia', seller_payout_wallet: SELLER_WALLET, buyer_refund_wallet: BUYER_WALLET,
    released_seq: 1, ...over,
  };
}
const buyerKey = (over: Partial<PublicDealKey> = {}) => key({ id: 'k-buyer', subject_id: 'u-buyer', public_key_jwk: '0xBuyerAddr', ...over });

/** A fake SecureX, hot wallet and repository: transfers are logged like the token's Transfer events. */
function world(keys: PublicDealKey[], balances: Record<string, bigint>, escrowState = 'Funded') {
  const bal = new Map(Object.entries(balances));
  const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint }> = [];
  const rows: PublicPayoutRow[] = [];
  const audits: Array<{ type: string; payload: any }> = [];
  const closed: string[] = [];
  const calls: string[] = [];
  const permitted = new Set(['0xSellerAddr', '0xBuyerAddr']);
  /** account_entries refs of kind DEAL_RETURN. */
  const dealReturns = new Set<string>();
  const deps: PublicPayoutDeps = {
    repo: {
      openSecurexDealKeys: async () => keys.filter((k) => !closed.includes(k.id)),
      publicCollectRefs: async (dealId) => rows.filter((r) => r.dealId === dealId).map((r) => r.collectRef),
      recordPublicPayout: async (row) => {
        if (rows.some((r) => r.collectRef === row.collectRef)) return false;
        rows.push(row);
        return true;
      },
      collectRefOwner: async (ref) => rows.find((r) => r.collectRef === ref)?.dealId ?? null,
      dealReturnRefsAmong: async (refs) => new Set(refs.filter((r) => dealReturns.has(r))),
      closeDealKey: async (id) => { closed.push(id); },
      recordAudit: async (_d, _a, type, payload) => { audits.push({ type, payload }); },
    },
    sx: {
      tokenBalance: async (a) => bal.get(a) ?? 0n,
      readDeal: async () => ({ state: escrowState }),
    },
    hotWallet: {
      address: HOT,
      ensureIssuerApproval: async () => { calls.push('approve issuer'); },
      canCollect: async (owner) => permitted.has(owner),
      collect: async (from, amount) => {
        calls.push(`collect ${from} ${amount}`);
        bal.set(from, (bal.get(from) ?? 0n) - amount);
        const tx = `0xtx${transfers.length + 1}`;
        transfers.push({ from, ref: `${tx}:0`, tx, amount });
        return tx;
      },
      collectedFrom: async (from) => transfers.filter((t) => t.from === from),
    },
    addressOf: (jwk) => String(jwk),
    canReceive: async () => true,
    redemption: async (_n, _d, _g, collectRef) => ({ redemptionRef: `ref:${collectRef}`, payoutNonce: '7' }),
    log: () => {},
    now: () => 1_000_000_000_000,
  };
  return { deps, bal, transfers, rows, audits, closed, calls, permitted, dealReturns };
}
const collects = (calls: string[]) => calls.filter((c) => c.startsWith('collect'));

describe('publicPayoutsTick', () => {
  it('collects a released tranche and queues it to the payout wallet, less the transfer fee', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000_000n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.calls).toEqual(['approve issuer', 'collect 0xSellerAddr 1000000']);
    expect(w.rows).toEqual([{
      dealId: 'd1', userId: 'u-seller', party: 'SELLER', holder: HOT, network: 'ethereum-sepolia', destination: SELLER_WALLET,
      gross: '1000000', fee: '2000', net: withdrawNet(1_000_000n).toString(),
      redemptionRef: 'ref:0xtx1:0', payoutNonce: '7', permitDeadline: String(1_000_000_000 + 365 * 86_400),
      permitSignature: '0x', intentSignature: '', purpose: 'PUBLIC_PAYOUT', milestoneSeq: 1, reason: null, collectRef: '0xtx1:0',
    }]);
    expect(w.audits.map((a) => a.type)).toEqual(['PUBLIC_PAYOUT_QUEUED']);
  });

  it('never queues the same collection twice', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000_000n });
    await publicPayoutsTick(w.deps);
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.rows).toHaveLength(1);
    expect(collects(w.calls)).toHaveLength(1);
  });

  it('queues a collection a crash left unrecorded, without collecting again', async () => {
    const w = world([key(), buyerKey()], {});
    w.transfers.push({ from: '0xSellerAddr', ref: '0xold:3', tx: '0xold', amount: 500n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.calls).toEqual([]);
    expect(w.rows.map((r) => [r.collectRef, r.gross])).toEqual([['0xold:3', '500']]);
  });

  it('counts nothing when the database already holds that collection', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n });
    w.deps.repo.publicCollectRefs = async () => [];
    w.rows.push({ collectRef: '0xtx1:0' } as PublicPayoutRow);
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
  });

  it('leaves the buyer deal address alone while the escrow is not funded yet', async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Created');
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.calls).toEqual([]);
  });

  it('leaves the buyer deal address alone while there is no escrow yet', async () => {
    const w = world([key({ escrow_contract_id: null }), buyerKey({ escrow_contract_id: null })], { '0xBuyerAddr': 900n });
    await publicPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
  });

  it('refunds what is left on the buyer deal address once the escrow is funded', async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Funded');
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.purpose, r.destination, r.milestoneSeq, r.userId, r.reason])).toEqual([
      ['BUYER', 'PUBLIC_REFUND', BUYER_WALLET, null, 'u-buyer', 'OVERPAYMENT'],
    ]);
  });

  it('refunds a cancelled deal whose escrow never took the deposit', async () => {
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], { '0xBuyerAddr': 900n }, 'Created');
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => r.purpose)).toEqual(['PUBLIC_REFUND']);
  });

  it('collects nothing to a wallet that cannot receive, and marks the deal once', async () => {
    const w = world([key({ deal_id: 'd-blocked' }), buyerKey({ deal_id: 'd-blocked' })], { '0xSellerAddr': 10n });
    w.deps.canReceive = async () => false;
    await publicPayoutsTick(w.deps);
    await publicPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(w.audits.map((a) => a.type)).toEqual(['PUBLIC_PAYOUT_BLOCKED']);
    expect(w.bal.get('0xSellerAddr')).toBe(10n);
  });

  it('waits, blaming nobody, when it cannot tell whether the wallet can receive', async () => {
    const w = world([key({ deal_id: 'd-unknown' }), buyerKey({ deal_id: 'd-unknown' })], { '0xSellerAddr': 10n });
    w.deps.canReceive = async () => null;
    await publicPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.audits).toEqual([]);
  });

  it('collects nothing without the party permit', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n });
    w.permitted.clear();
    await publicPayoutsTick(w.deps);
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
  });

  it('never touches a secure deal (the account sweep does)', async () => {
    const w = world([key({ privacy: 'SECURE' }), buyerKey({ privacy: 'SECURE' })], { '0xSellerAddr': 10n, '0xBuyerAddr': 5n });
    w.transfers.push({ from: '0xSellerAddr', ref: '0xsec:0', tx: '0xsec', amount: 7n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.calls).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(w.closed).toEqual([]);
  });

  it('closes the deal addresses once the deal is over and they are empty', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n, '0xBuyerAddr': 3n }, 'Settled');
    await publicPayoutsTick(w.deps);
    expect(w.rows).toHaveLength(2);
    expect(w.closed.sort()).toEqual(['k-buyer', 'k-seller']);
  });

  it('keeps a deal address open while a collection from it is not recorded', async () => {
    const w = world([key(), buyerKey()], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xorphan:0', tx: '0xorphan', amount: 5n });
    w.deps.redemption = async () => null;
    await publicPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-buyer']);
  });

  it('lets the Issuer burn from the hot wallet before collecting anything (the payer burns with no permit)', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n, '0xBuyerAddr': 3n });
    await publicPayoutsTick(w.deps);
    expect(w.calls[0]).toBe('approve issuer');
    expect(w.calls.filter((c) => c === 'approve issuer')).toHaveLength(1);
  });

  it('collects nothing when the Issuer approval fails', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n });
    w.deps.hotWallet!.ensureIssuerApproval = async () => { throw new Error('rpc down'); };
    await publicPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual([]);
  });

  it('ignores, and reports, a key that belongs to neither party of the deal', async () => {
    const stranger = key({ id: 'k-x', subject_id: 'u-stranger', public_key_jwk: '0xStrangerAddr' });
    const w = world([key(), buyerKey(), stranger], { '0xStrangerAddr': 50n });
    w.permitted.add('0xStrangerAddr');
    w.transfers.push({ from: '0xStrangerAddr', ref: '0xs:0', tx: '0xs', amount: 9n });
    const logs: string[] = [];
    w.deps.log = (m) => { logs.push(m); };
    await publicPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual([]);
    expect(w.rows).toEqual([]);
    expect(logs.some((l) => /neither party/.test(l))).toBe(true);
  });

  it('pays the seller key as the seller and nothing else: a third key is not the seller', async () => {
    const stranger = key({ id: 'k-x', subject_id: 'u-stranger', public_key_jwk: '0xStrangerAddr' });
    const w = world([stranger, key(), buyerKey()], { '0xSellerAddr': 10n, '0xStrangerAddr': 50n });
    w.permitted.add('0xStrangerAddr');
    await publicPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual(['collect 0xSellerAddr 10']);
    expect(w.rows.map((r) => r.userId)).toEqual(['u-seller']);
  });

  it('raises an alarm, and keeps the address open, when another deal already holds that collection', async () => {
    const w = world([key({ deal_id: 'd-conflict' }), buyerKey({ deal_id: 'd-conflict' })], {}, 'Settled');
    w.rows.push({ dealId: 'd-other', collectRef: '0xdup:0' } as PublicPayoutRow);
    w.transfers.push({ from: '0xSellerAddr', ref: '0xdup:0', tx: '0xdup', amount: 5n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.audits.map((a) => a.type)).toEqual(['PUBLIC_COLLECT_CONFLICT']);
    expect(w.audits[0].payload).toMatchObject({ ref: '0xdup:0', heldBy: 'PUBLIC_PAYOUT of another deal', otherDealId: 'd-other' });
    expect(w.closed).toEqual(['k-buyer']);
  });

  it('never queues a transfer the account ledger already credited as DEAL_RETURN, and raises an alarm', async () => {
    const w = world([key({ deal_id: 'd-ledger' }), buyerKey({ deal_id: 'd-ledger' })], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xacct:2', tx: '0xacct', amount: 5n });
    w.dealReturns.add('0xacct:2');
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(w.rows).toEqual([]);
    expect(w.audits.map((a) => [a.type, a.payload.heldBy])).toEqual([['PUBLIC_COLLECT_CONFLICT', 'DEAL_RETURN']]);
    expect(w.closed).toEqual(['k-buyer']);
  });

  it.each([
    ['Funded', 'ACTIVE', 'OVERPAYMENT'],
    ['Active', 'ACTIVE', 'OVERPAYMENT'],
    ['Settled', 'COMPLETED', 'BUFFER'],
    ['Refunded', 'REFUNDED', 'REFUND'],
    ['Disputed', 'DISPUTED', 'REFUND'],
    ['Created', 'CANCELLED', 'REFUND'],
  ])('gives a refund collected with the escrow %s (deal %s) the reason %s', async (escrow, state, reason) => {
    const w = world([key({ state }), buyerKey({ state })], { '0xBuyerAddr': 9n }, escrow);
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => r.reason)).toEqual([reason]);
  });

  it('does nothing without a hot wallet', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n });
    w.deps.hotWallet = null;
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
  });
});

describe('publicWalletReceives', () => {
  const G = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

  it('refuses a malformed or zero EVM wallet and accepts a checksummed one, without asking Stellar', async () => {
    const stellar = jest.fn();
    expect(await publicWalletReceives('ethereum-sepolia', '0x0000000000000000000000000000000000000000', stellar)).toBe(false);
    expect(await publicWalletReceives('ethereum-sepolia', '0x123', stellar)).toBe(false);
    expect(await publicWalletReceives('ethereum-sepolia', SELLER_WALLET, stellar)).toBe(true);
    expect(stellar).not.toHaveBeenCalled();
  });

  it('asks Stellar whether the account exists and trusts USDC', async () => {
    expect(await publicWalletReceives('stellar-testnet', G, async () => true)).toBe(true);
    expect(await publicWalletReceives('stellar-testnet', G, async () => false)).toBe(false);
    expect(await publicWalletReceives('stellar-testnet', 'GNOTAKEY', async () => true)).toBe(false);
  });

  it('cannot tell during a Horizon outage, or with no Stellar rail', async () => {
    expect(await publicWalletReceives('stellar-testnet', G, async () => { throw new Error('502'); })).toBeNull();
    expect(await publicWalletReceives('stellar-testnet', G, null)).toBeNull();
  });
});

describe('public payout references', () => {
  it('are the same for the same collection and differ between collections', () => {
    expect(publicRedemptionSeed('0xa:0')).toBe(publicRedemptionSeed('0xa:0'));
    expect(publicRedemptionSeed('0xa:0')).not.toBe(publicRedemptionSeed('0xa:1'));
    expect(publicPayoutNonce('0xa:0')).toBe(publicPayoutNonce('0xa:0'));
    expect(publicPayoutNonce('0xa:0') < 2n ** 64n).toBe(true);
  });
});
