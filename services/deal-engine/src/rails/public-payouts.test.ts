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
  /** `block`: where the transfer was mined; 1 unless a test says otherwise. */
  const transfers: Array<{ from: string; ref: string; tx: string; amount: bigint; block?: number }> = [];
  const rows: PublicPayoutRow[] = [];
  const audits: Array<{ dealId: string | null; type: string; payload: any }> = [];
  const closed: string[] = [];
  const calls: string[] = [];
  const permitted = new Set(['0xSellerAddr', '0xBuyerAddr']);
  /** account_entries refs of kind DEAL_RETURN. */
  const dealReturns = new Set<string>();
  /** Collect refs another deal's loan repayment holds (loan_repayments PUBLIC_RETURN), with that deal. */
  const loanHeld = new Map<string, { dealId: string; heldBy: 'LOAN_REPAYMENT' }>();
  const deps: PublicPayoutDeps = {
    repo: {
      openSecurexDealKeys: async () => keys.filter((k) => !closed.includes(k.id)),
      latestReleasedSeq: async (dealId) => keys.find((k) => k.deal_id === dealId)?.released_seq ?? null,
      publicCollectRefs: async (dealId) => rows.filter((r) => r.dealId === dealId).map((r) => r.collectRef),
      recordPublicPayout: async (row) => {
        if (rows.some((r) => r.collectRef === row.collectRef)) return false;
        rows.push(row);
        return true;
      },
      collectRefOwner: async (ref) => {
        const row = rows.find((r) => r.collectRef === ref);
        return row ? { dealId: row.dealId, heldBy: 'PUBLIC_PAYOUT' as const } : loanHeld.get(ref) ?? null;
      },
      dealReturnRefsAmong: async (refs) => new Set(refs.filter((r) => dealReturns.has(r))),
      closeDealKey: async (id) => { closed.push(id); },
      closeBtcBuyerDealKey: async () => { throw new Error('asked of a BTC deal only'); },
      recordAudit: async (dealId, _a, type, payload) => { audits.push({ dealId, type, payload }); },
      bitcoinMoneyMoving: async () => { throw new Error('asked of a BTC deal only'); },
    },
    inDealToken: async () => null,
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
      collectedFrom: async (from) => transfers.filter((t) => t.from === from).map((t) => ({ block: 1, ...t })),
    },
    addressOf: (jwk) => String(jwk),
    canReceive: async () => true,
    redemption: async (_n, _d, _g, collectRef) => ({ redemptionRef: `ref:${collectRef}`, payoutNonce: '7' }),
    log: () => {},
    now: () => 1_000_000_000_000,
  };
  return { deps, bal, transfers, rows, audits, closed, calls, permitted, dealReturns, loanHeld };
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

  // The end-to-end run: the escrow had released milestone 1 when the balance was read, and the database when the deals were
  // listed had not; the payout said no milestone, and a second one would have said the first.
  it('names the milestone released by the time it records the payout, not by the time the pass began', async () => {
    const w = world([key({ released_seq: 1 }), buyerKey({ released_seq: 1 })], { '0xSellerAddr': 1_000_000n });
    w.deps.repo.latestReleasedSeq = async () => 2;
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.milestoneSeq])).toEqual([['SELLER', 2]]);
  });

  it('says why money came back from the escrow as it is when the refund is recorded, not as the pass found it', async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900_000n }, 'Active');
    // The last release lands after the pass read the escrow, before it read the balance it returned money to.
    const states = ['Active', 'Settled'];
    w.deps.sx.readDeal = async () => ({ state: states.length > 1 ? states.shift()! : states[0] });
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.party, r.reason])).toEqual([['BUYER', 'BUFFER']]);
  });

  // The end-to-end run on a chain that mines at once: the logs read just after the collection were those read just before
  // it, the address was empty and the deal over, so it was closed and the tranche never paid.
  it("keeps the address open while the collection it just made is not in the logs yet, and queues it on the next pass", async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000_000n }, 'Settled');
    const live = w.deps.hotWallet!.collectedFrom;
    w.deps.hotWallet!.collectedFrom = async () => [];
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
    expect(collects(w.calls)).toHaveLength(1);
    expect(w.closed).not.toContain('k-seller');
    w.deps.hotWallet!.collectedFrom = live;
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.rows.map((r) => [r.party, r.gross])).toEqual([['SELLER', '1000000']]);
    expect(collects(w.calls)).toHaveLength(1);
    expect(w.closed).toContain('k-seller');
  });

  // The logs one pass behind for good: the pass after the collection made none, and read an empty address.
  it('reads the logs again after the empty balance, just before closing: a collection found then is recorded first (M1)', async () => {
    const w = world([key(), buyerKey()], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xold:0', tx: '0xold', amount: 700n });
    const live = w.deps.hotWallet!.collectedFrom;
    let reads = 0;
    w.deps.hotWallet!.collectedFrom = async (from) => (from === '0xSellerAddr' && ++reads === 1 ? [] : live(from));
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.rows.map((r) => [r.party, r.gross])).toEqual([['SELLER', '700']]);
    expect(w.closed).toContain('k-seller');
  });

  it('and one that cannot be recorded keeps the address open (M1)', async () => {
    const w = world([key({ seller_payout_wallet: null }), buyerKey({ seller_payout_wallet: null })], {}, 'Settled');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xold2:0', tx: '0xold2', amount: 700n });
    const live = w.deps.hotWallet!.collectedFrom;
    let reads = 0;
    w.deps.hotWallet!.collectedFrom = async (from) => (from === '0xSellerAddr' && ++reads === 1 ? [] : live(from));
    await publicPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-buyer']);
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

  it('asks whether the wallet can receive this very amount: a rail with a dust limit answers by it', async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 10n });
    const asked: unknown[][] = [];
    w.deps.canReceive = async (...a: unknown[]) => { asked.push(a); return false; };
    await publicPayoutsTick(w.deps);
    expect(asked).toEqual([['ethereum-sepolia', SELLER_WALLET, 10n]]);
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

  it('never touches a BTC deal in the USD token: nothing read, collected or queued, and its addresses stay open once it is over', async () => {
    for (const state of ['Active', 'Settled']) {
      const over = { currency: 'BTC', chain: 'bitcoin-testnet', deal_id: `d-btc-${state}` };
      const w = world([key(over), buyerKey(over)], { '0xSellerAddr': 10n, '0xBuyerAddr': 0n }, state);
      w.transfers.push({ from: '0xSellerAddr', ref: '0xb:0', tx: '0xb', amount: 7n });
      const logs: string[] = [];
      w.deps.log = (m) => { logs.push(m); };
      expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 0 });
      await publicPayoutsTick(w.deps);
      expect([w.calls, w.rows, w.audits, w.closed]).toEqual([[], [], [], []]);
      expect(logs).toEqual([expect.stringMatching(/BTC/)]);
    }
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

  it("takes what a financed deal's buyer gets back for the loan first, and refunds only the rest", async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Funded');
    const repaid: Array<[string, string, bigint, string]> = [];
    w.deps.loans = {
      repayFromReturn: async (dealId, ref, amount, address) => { repaid.push([dealId, ref, amount, address]); return 600n; },
      collectRefsRepaid: async () => [],
    };
    await publicPayoutsTick(w.deps);
    expect(repaid).toHaveLength(1);
    expect(repaid[0][2]).toBe(900n);
    // The loan is checked against the buyer's own deal address.
    expect(repaid[0][3]).toBe('0xBuyerAddr');
    expect(w.rows.map((r) => [r.purpose, r.gross, r.collectRef])).toEqual([['PUBLIC_REFUND', '300', repaid[0][1]]]);
    expect(w.rows[0].fee).toBe((300n - withdrawNet(300n)).toString());
    expect(w.rows[0].net).toBe(withdrawNet(300n).toString());
    expect(w.audits.find((a) => a.type === 'PUBLIC_REFUND_QUEUED')?.payload.gross).toBe('300');
  });

  it('writes no refund row when the whole return went to the loan, and does not try again', async () => {
    // 'Funded' keeps the deal's keys open, so the second pass reads the collection again.
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Funded');
    const fully = new Set<string>();
    let calls = 0;
    w.deps.loans = {
      repayFromReturn: async (_d, ref) => { calls++; fully.add(ref); return 900n; },
      collectRefsRepaid: async () => [...fully],
    };
    await publicPayoutsTick(w.deps);
    await publicPayoutsTick(w.deps);
    expect(w.rows).toEqual([]);
    expect(calls).toBe(1);
  });

  it("never sends a seller's payout to the loan", async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000n });
    const repaid: string[] = [];
    w.deps.loans = { repayFromReturn: async (_d, ref) => { repaid.push(ref); return 0n; }, collectRefsRepaid: async () => [] };
    await publicPayoutsTick(w.deps);
    expect(repaid).toEqual([]);
    expect(w.rows.map((r) => r.purpose)).toEqual(['PUBLIC_PAYOUT']);
  });

  it("leaves a buyer's collection unrecorded, and the address open, while its loan cannot be repaid yet; the seller is still paid", async () => {
    const w = world([key({ state: 'CANCELLED', deal_id: 'dW' }), buyerKey({ state: 'CANCELLED', deal_id: 'dW' })], { '0xBuyerAddr': 900n, '0xSellerAddr': 50n }, 'Refunded');
    const logs: string[] = [];
    w.deps.log = (m) => { logs.push(m); };
    let wait = true;
    w.deps.loans = {
      repayFromReturn: async () => (wait ? 'waiting' : 100n),
      collectRefsRepaid: async () => [],
    };
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.purpose, r.gross])).toEqual([['PUBLIC_PAYOUT', '50']]);
    expect(w.closed).toEqual(['k-seller']);
    expect(logs.filter((m) => /waits on its loan/.test(m))).toHaveLength(1);
    wait = false;
    await publicPayoutsTick(w.deps);
    expect(w.rows.map((r) => [r.purpose, r.gross])).toEqual([['PUBLIC_PAYOUT', '50'], ['PUBLIC_REFUND', '800']]);
    expect(w.closed).toEqual(['k-seller', 'k-buyer']);
  });

  it('says a repayment that failed failed, not that it waits on its loan, and keeps that collection unrecorded', async () => {
    const w = world([key({ deal_id: 'dE' }), buyerKey({ deal_id: 'dE' })], { '0xBuyerAddr': 900n }, 'Funded');
    const logs: string[] = [];
    w.deps.log = (m) => { logs.push(m); };
    w.deps.loans = { repayFromReturn: async () => { throw new Error('connection reset'); }, collectRefsRepaid: async () => [] };
    await publicPayoutsTick(w.deps);
    expect(w.rows).toEqual([]);
    expect(logs.some((m) => /waits on its loan/.test(m))).toBe(false);
    expect(logs.some((m) => /repaying the loan from a collection failed/.test(m))).toBe(true);
  });

  it("never repays a loan from a collection that is already another deal's payout: one address shared by two deals", async () => {
    const w = world([key(), buyerKey()], {}, 'Funded');
    w.transfers.push({ from: '0xBuyerAddr', ref: '0xshared:0', tx: '0xshared', amount: 900n });
    w.rows.push({ dealId: 'd-other', collectRef: '0xshared:0' } as PublicPayoutRow);
    let asked = 0;
    w.deps.loans = { repayFromReturn: async () => { asked++; return 900n; }, collectRefsRepaid: async () => [] };
    await publicPayoutsTick(w.deps);
    expect(asked).toBe(0);
    expect(w.rows.filter((r) => r.dealId === 'd1')).toEqual([]);
    expect(w.audits.map((a) => [a.type, a.payload.ref, a.payload.heldBy])).toEqual([['PUBLIC_COLLECT_CONFLICT', '0xshared:0', 'PUBLIC_PAYOUT of another deal']]);
  });

  it("never pays a seller out of a collection another deal's loan took in full: it has no payout row, and the alarm names the loan", async () => {
    // Deal d1's seller address is shared with deal dA's financed buyer, whose loan took this collection whole.
    const w = world([key({ state: 'CANCELLED' }), buyerKey({ state: 'CANCELLED' })], {}, 'Refunded');
    w.transfers.push({ from: '0xSellerAddr', ref: '0xfull:0', tx: '0xfull', amount: 900n });
    w.loanHeld.set('0xfull:0', { dealId: 'dA', heldBy: 'LOAN_REPAYMENT' });
    await publicPayoutsTick(w.deps);
    expect(w.rows).toEqual([]);
    expect(w.audits.map((a) => [a.type, a.payload.ref, a.payload.party, a.payload.heldBy, a.payload.otherDealId]))
      .toEqual([['PUBLIC_COLLECT_CONFLICT', '0xfull:0', 'SELLER', 'a loan repayment of another deal', 'dA']]);
    // Kept open for an operator: the deal is over and the address empty, but a collection from it is unaccounted for.
    expect(w.closed).toEqual(['k-buyer']);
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

  it('asks the Bitcoin rail, only for an address of the deal network, and never Stellar', async () => {
    const TB = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
    const stellar = jest.fn();
    const asked: string[] = [];
    const bitcoin = (answer: boolean | null) => async (a: string) => { asked.push(a); return answer; };
    expect(await publicWalletReceives('bitcoin-testnet', TB, stellar, bitcoin(true))).toBe(true);
    expect(await publicWalletReceives('bitcoin-testnet', TB, stellar, bitcoin(false))).toBe(false);
    expect(await publicWalletReceives('bitcoin-testnet', TB, stellar, bitcoin(null))).toBeNull();
    expect(asked).toEqual([TB, TB, TB]);
    // A testnet address on a regtest deal, a malformed one: no, without asking.
    expect(await publicWalletReceives('bitcoin-regtest', TB, stellar, bitcoin(true))).toBe(false);
    expect(await publicWalletReceives('bitcoin-testnet', SELLER_WALLET, stellar, bitcoin(true))).toBe(false);
    expect(asked).toHaveLength(3);
    // No rail here, or an explorer that does not answer: cannot tell.
    expect(await publicWalletReceives('bitcoin-testnet', TB, stellar)).toBeNull();
    expect(await publicWalletReceives('bitcoin-testnet', TB, stellar, async () => { throw new Error('502'); })).toBeNull();
    expect(stellar).not.toHaveBeenCalled();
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

describe('a public back-to-back sale in the public payout pass', () => {
  it("pays the trader's sale address out to their wallet as any seller's, and writes that payout to the platform log, never the sale's", async () => {
    const w = world([key({ b2b_role: 'SALE' })], { '0xSellerAddr': 100_000n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.rows.map((r) => [r.party, r.purpose, r.gross])).toEqual([['SELLER', 'PUBLIC_PAYOUT', '100000']]);
    expect(w.audits.filter((a) => a.type === 'PUBLIC_PAYOUT_QUEUED').map((a) => [a.dealId, (a.payload as any).saleDealId]))
      .toEqual([[null, 'd1']]);
  });

  it("keeps the end buyer's refund on the sale's own history", async () => {
    const w = world([buyerKey({ b2b_role: 'SALE' })], { '0xBuyerAddr': 50_000n }, 'Refunded');
    await publicPayoutsTick(w.deps);
    expect(w.audits.filter((a) => a.type === 'PUBLIC_REFUND_QUEUED').map((a) => a.dealId)).toEqual(['d1']);
  });

  it("writes a trader's blocked payout and a conflict on their address to the platform log too", async () => {
    const blocked = world([key({ b2b_role: 'SALE', deal_id: 'd-sale-blocked' })], { '0xSellerAddr': 100_000n });
    blocked.deps.canReceive = async () => false;
    await publicPayoutsTick(blocked.deps);
    expect(blocked.audits.map((a) => [a.dealId, a.type, (a.payload as any).saleDealId])).toEqual([[null, 'PUBLIC_PAYOUT_BLOCKED', 'd-sale-blocked']]);
    const conflict = world([key({ b2b_role: 'SALE', deal_id: 'd-conflict-sale' })], {}, 'Settled');
    conflict.rows.push({ dealId: 'd-other', collectRef: '0xdup:0' } as PublicPayoutRow);
    conflict.transfers.push({ from: '0xSellerAddr', ref: '0xdup:0', tx: '0xdup', amount: 5n });
    await publicPayoutsTick(conflict.deps);
    expect(conflict.audits.map((a) => [a.dealId, a.type, (a.payload as any).saleDealId])).toEqual([[null, 'PUBLIC_COLLECT_CONFLICT', 'd-conflict-sale']]);
    // The collection another deal holds is never paid again, and the address stays open for an operator.
    expect(conflict.closed).toEqual([]);
  });

  it("never repays the end buyer's loan from the trader's money: only the buyer's returns go to it", async () => {
    const w = world([key({ b2b_role: 'SALE' }), buyerKey({ b2b_role: 'SALE' })], { '0xSellerAddr': 1_000n });
    const repaid: string[] = [];
    w.deps.loans = { repayFromReturn: async (_d, ref) => { repaid.push(ref); return 0n; }, collectRefsRepaid: async () => [] };
    await publicPayoutsTick(w.deps);
    expect(repaid).toEqual([]);
    expect(w.rows.map((r) => [r.party, r.purpose, r.gross])).toEqual([['SELLER', 'PUBLIC_PAYOUT', '1000']]);
  });

  it("closes the trader's address once the sale is over and it is empty, as any seller's", async () => {
    const w = world([key({ b2b_role: 'SALE', state: 'COMPLETED' })], { '0xSellerAddr': 1_000n }, 'Settled');
    await publicPayoutsTick(w.deps);
    expect(w.closed).toEqual(['k-seller']);
  });
});
