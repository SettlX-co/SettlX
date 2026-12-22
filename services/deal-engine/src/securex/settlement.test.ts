import { ethers } from 'ethers';
import { mlDsa65FromSeed } from '@settlx/shared';
import {
  DepositPendingError, FUNDING_PERMIT_MARGIN_SECS, FundingPermitStaleError, PqBindingError, RiderMismatchError, RiderUnavailableError, SecurexSettlement,
  TopUpFundingError, TopUpRefusedError, TopUpRelayError, TopUpSettlingError, type SettlementDeps, type SettlementDeal, type TopUpAccount, type TransferStanding,
} from './settlement';
import { payloadFor, chainDealId, type SecurexEnv } from './actions';
import { NONCE } from './nonces';
import { AccountShortError } from '../accounts/ledger';
import { LoanNotCoveredError } from '../loans/disburse';
import { RiderPlanError } from '../b2b/rider';

const buyerKey = ethers.Wallet.createRandom();
const sellerKey = ethers.Wallet.createRandom();
const platform = ethers.Wallet.createRandom();

const env: SecurexEnv = {
  chainId: 90210n, escrow: '0x' + 'ee'.repeat(20), decimals: 6, platform: platform.address,
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: '0x' + 'cc'.repeat(20) },
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    value: { owner, value, deadline },
  }),
};

const deal: SettlementDeal = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', totalAmount: '1000.00', feeBps: 200,
  buyerId: 'b', sellerId: 's', rail: 'CRYPTO', timelockWindowSecs: 30 * 86400,
  escrowContractId: null,
};
const milestones = [{ id: 'm1', seq: 1, pct: 60 }, { id: 'm2', seq: 2, pct: 40 }];

/** The rider the fake escrow holds (DealEscrow.riderOf): none until setRider. */
const NO_RIDER = { payee: ethers.ZeroAddress, outstanding: 0n, nonces: [] as bigint[], amounts: [] as bigint[] };
const rider = { on: NO_RIDER };
beforeEach(() => { rider.on = NO_RIDER; });

function harness(over: Partial<SettlementDeps> = {}, chainState = 'Active', buyerBalance: bigint | (() => bigint) = 0n) {
  const calls: Array<[string, ...any[]]> = [];
  const stored: Record<string, Record<string, { signature: string; meta: any }>> = {};
  const sx = {
    createDeal: async (a: any) => { calls.push(['createDeal', a]); return { txHash: '0xc' }; },
    permitAndFund: async (...a: any[]) => { calls.push(['permitAndFund', ...a]); return { txHash: '0xf' }; },
    activateDeal: async (...a: any[]) => { calls.push(['activateDeal', ...a]); return { txHash: '0xa' }; },
    releaseTo: async (...a: any[]) => { calls.push(['releaseTo', ...a]); return { txHash: '0xr' }; },
    chargeBuffer: async (...a: any[]) => { calls.push(['chargeBuffer', ...a]); return { txHash: '0xb' }; },
    permitAndTopUp: async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); return { txHash: '0xt' }; },
    nonceUsed: async () => false,
    pqBindingOf: async () => ({ verifier: ethers.ZeroAddress, commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash] }),
    refundDeal: async (...a: any[]) => { calls.push(['refundDeal', ...a]); return { txHash: '0xd' }; },
    devnetIssue: async (...a: any[]) => { calls.push(['devnetIssue', ...a]); return { txHash: '0xi' }; },
    tokenBalance: async () => (typeof buyerBalance === 'function' ? buyerBalance() : buyerBalance),
    riderOf: async () => rider.on,
    setRider: async (...a: any[]) => { calls.push(['setRider', ...a]); rider.on = { payee: a[1], outstanding: 0n, nonces: a[2], amounts: a[3] }; return { txHash: '0xs' }; },
    readDeal: async () => ({
      buyer: buyerKey.address, state: chainState, total: 1_000_000_000n, released: 0n, buffer: 100_000_000n, bufferSpent: 20_000_000n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 86400),
    }),
  };
  const deps: SettlementDeps = {
    sx: sx as any,
    env: async () => env,
    dealKey: async (u) => (u === 'b' ? buyerKey.address : u === 's' ? sellerKey.address : null),
    signatures: async (_d, action) => stored[action] ?? {},
    platform: () => platform,
    milestones: async () => milestones,
    dealPq: async () => null,
    partyKey: async (u) => (u === 'b' ? { address: buyerKey.address, pqPublicKey: null } : u === 's' ? { address: sellerKey.address, pqPublicKey: null } : null),
    platformSign: async (p, _seat) => platform.signTypedData(p.domain, p.types as any, p.value),
    platformPqPublicKey: () => new Uint8Array(1952),
    platformPqCommitments: () => [],
    pqVerifier: () => null,
    pqBindingMismatch: async () => undefined,
    ...over,
  };
  return { s: new SecurexSettlement(deps), calls, stored };
}

const parties = { buyer: buyerKey.address, seller: sellerKey.address };
async function sig(w: ethers.Wallet, action: any, extra: any = {}) {
  const p = await payloadFor(env, { ...deal, milestones, ...parties }, action, extra);
  return w.signTypedData(p.domain, p.types as any, p.value);
}

describe('creating the escrow', () => {
  it('waits for both parties to have registered a key for the deal', async () => {
    const { s } = harness({ dealKey: async (u) => (u === 'b' ? buyerKey.address : null) });
    await expect(s.provision(deal)).rejects.toThrow(/seller/);
  });

  it('creates it with the parties\' deal addresses, the SettlX seat and the base-unit money', async () => {
    const { s, calls } = harness();
    const r = await s.provision(deal);
    const [, a] = calls.find((c) => c[0] === 'createDeal')!;
    expect(a).toMatchObject({
      dealId: chainDealId(deal.id), buyer: buyerKey.address, seller: sellerKey.address, platform: platform.address,
      total: 1_000_000_000n, buffer: 100_000_000n, fee: 20_000_000n, contentHash: ethers.keccak256('0x'),
    });
    expect(r.contractId).toBe(chainDealId(deal.id));
  });

  it("creates a public fiat deal: its escrow is in its currency's mirror token", async () => {
    const { s, calls } = harness();
    await s.provision({ ...deal, rail: 'FIAT', privacy: 'PUBLIC' });
    expect(calls.map((c) => c[0])).toContain('createDeal');
  });

  it('refuses a secure deal funded by bank transfer', async () => {
    const { s, calls } = harness();
    await expect(s.provision({ ...deal, rail: 'FIAT', privacy: 'SECURE' })).rejects.toThrow(/secure deals are in crypto/);
    expect(calls).toEqual([]);
  });
});

describe('funding and activating', () => {
  it('issues devnet test funds, relays the buyer\'s permit, then activates with both signatures', async () => {
    const { s, calls, stored } = harness();
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    stored.permit = { BUYER: { signature: await sig(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(deadline) }), meta: { permitDeadline: deadline } } };
    stored.activate = {
      BUYER: { signature: await sig(buyerKey, { kind: 'activate' }), meta: null },
      SELLER: { signature: await sig(sellerKey, { kind: 'activate' }), meta: null },
    };
    await s.fund({ ...deal, escrowContractId: chainDealId(deal.id) });
    expect(calls.map((c) => c[0])).toEqual(['devnetIssue', 'permitAndFund', 'activateDeal']);
    expect(calls[0][1]).toBe(buyerKey.address);
    expect(calls[0][2]).toBe(1_100_000_000n);
    expect(calls[1]).toEqual(['permitAndFund', chainDealId(deal.id), buyerKey.address, BigInt(deadline), stored.permit.BUYER.signature]);
    expect(calls[2][2]).toBe(NONCE.activate);
  });

  async function signedFunding(stored: Record<string, any>, secsLeft = 3600) {
    const deadline = Math.floor(Date.now() / 1000) + secsLeft;
    stored.permit = { BUYER: { signature: await sig(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(deadline) }), meta: { permitDeadline: deadline } } };
    stored.activate = {
      BUYER: { signature: await sig(buyerKey, { kind: 'activate' }), meta: null },
      SELLER: { signature: await sig(sellerKey, { kind: 'activate' }), meta: null },
    };
  }

  describe('the buyer\'s funding permit, checked before anything moves', () => {
    // A permit that lapses (or no longer matches the deal address's permit nonce) would let the buyer's part and a
    // SettlX loan reach the deal address and then the escrow pull revert, leaving SettlX's money on a key the buyer holds.
    function watched(over: Partial<SettlementDeps> = {}) {
      const moved: string[] = [];
      const h = harness({
        loanToPayIn: async () => 500_000_000n,
        disburseLoan: async () => { moved.push('disburse'); },
        fundFromAccount: async () => { moved.push('account'); },
        ...over,
      });
      return { ...h, moved };
    }

    it('refuses a permit that has expired, or expires within the margin, before the buyer\'s part or the loan', async () => {
      for (const secsLeft of [-30, 60, FUNDING_PERMIT_MARGIN_SECS - 5]) {
        const { s, stored, calls, moved } = watched();
        await signedFunding(stored, secsLeft);
        const e = await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) }).catch((x) => x);
        expect(e).toBeInstanceOf(FundingPermitStaleError);
        expect(e.message).toMatch(/approves? the funding again/);
        expect(moved).toEqual([]);
        expect(calls).toEqual([]);
      }
    });

    it('refuses a permit the deal address no longer matches (its permit nonce moved)', async () => {
      const { s, stored, calls, moved } = watched({
        env: async () => ({ ...env, permitPayload: (owner, value, deadline) => env.permitPayload(owner, value + 1n, deadline) }),
      });
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toBeInstanceOf(FundingPermitStaleError);
      expect(moved).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('fails closed when the permit cannot be checked', async () => {
      const { s, stored, calls, moved } = watched({
        env: async () => ({ ...env, permitPayload: async () => { throw new Error('rpc down'); } }),
      });
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toThrow('rpc down');
      expect(moved).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('lets a permit with time to spare through', async () => {
      let balance = 0n;
      const moved: string[] = [];
      const { s, stored } = harness({
        loanToPayIn: async () => 500_000_000n,
        disburseLoan: async () => { moved.push('disburse'); },
        fundFromAccount: async (_d, _a, missing) => { moved.push('account'); balance += missing; },
      }, 'Active', () => balance);
      await signedFunding(stored, FUNDING_PERMIT_MARGIN_SECS + 60);
      // The loan here delivers nothing, so the funding stops at the re-read after it: both steps ran.
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toThrow(/not funded/);
      expect(moved).toEqual(['account', 'disburse']);
    });
  });

  describe('with an accepted SettlX loan of 500', () => {
    // The ruling on spec §2.5 (Decision 7): the buyer's own part is brought first, the loan is paid in last,
    // just before the escrow pulls the funding, and the balance is read again to cover all of it.
    function financed(over: Partial<SettlementDeps> = {}, start = 0n, delivers?: bigint) {
      let balance = start;
      const order: string[] = [];
      const fromAccount: Array<[string, bigint]> = [];
      /** What the funding told the loan the deal address still lacked. */
      const shorts: bigint[] = [];
      const h = harness({
        loanToPayIn: async () => 500_000_000n,
        // The loan pays in what it is asked for (as loans/disburse.ts does), unless a test fixes what it delivers.
        disburseLoan: async (_d, addr, short) => { order.push(`disburse ${addr === buyerKey.address}`); shorts.push(short); balance += delivers ?? short; },
        fundFromAccount: async (_d, addr, missing) => { order.push('account'); fromAccount.push([addr, missing]); balance += missing; },
        ...over,
      }, 'Active', () => balance);
      return { ...h, order, fromAccount, shorts };
    }

    // The final review's I1: the address loses money between the read the buyer's part was worked out from and the read
    // before the loan (the buyer moved some off their own key). The loan cannot cover that, so SettlX lends nothing.
    it('lends nothing when the deal address dropped below the buyer\'s part between its two reads', async () => {
      let balance = 0n;
      const order: string[] = [];
      const { s, stored, calls } = harness({
        loanToPayIn: async () => 500_000_000n,
        disburseLoan: async () => { order.push('disburse'); },
        fundFromAccount: async (_d, _addr, missing) => { order.push('account'); balance += missing - 100_000_000n; },
      }, 'Active', () => balance);
      await signedFunding(stored);
      const e = await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) }).catch((x) => x);
      expect(e).toBeInstanceOf(LoanNotCoveredError);
      expect(order).toEqual(['account']);
      expect(calls).toEqual([]);
    });

    it('asks the loan for what the deal address lacks once the buyer\'s part is in: the principal', async () => {
      const { s, stored, shorts } = financed();
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) });
      expect(shorts).toEqual([500_000_000n]);
    });

    it('asks the loan for nothing when a public buyer\'s deposit brought the whole funding before the loan was accepted', async () => {
      const { s, stored, calls, order, shorts } = financed({}, 1_100_000_000n);
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) });
      expect(order).toEqual(['disburse true']);
      expect(shorts).toEqual([0n]);
      expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
    });

    it('asks the loan only for the rest when a deposit brought more than the buyer\'s part', async () => {
      const { s, stored, calls, shorts } = financed({}, 800_000_000n);
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) });
      expect(shorts).toEqual([300_000_000n]);
      expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
    });

    it('brings the buyer\'s part from the account first, then pays the loan in, then funds', async () => {
      const { s, stored, calls, order, fromAccount } = financed();
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) });
      expect(order).toEqual(['account', 'disburse true']);
      expect(fromAccount).toEqual([[buyerKey.address, 600_000_000n]]);
      expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
    });

    it('pays nothing in when the account cannot bring the buyer\'s part', async () => {
      const { s, stored, calls, order } = financed({
        fundFromAccount: async () => { order.push('account'); throw new AccountShortError('100', '600'); },
      });
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toBeInstanceOf(AccountShortError);
      expect(order).toEqual(['account']);
      expect(calls).toEqual([]);
    });

    it('pays nothing in while a public buyer\'s deposit has not brought their part', async () => {
      const { s, stored, calls, order } = financed({}, 100_000_000n);
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) }))
        .rejects.toMatchObject({ code: 'DEPOSIT_PENDING', shortfall: 500_000_000n });
      expect(order).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('funds a public deal whose deposit brought the buyer\'s part, paying the loan in last', async () => {
      const { s, stored, calls, order } = financed({}, 600_000_000n);
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) });
      expect(order).toEqual(['disburse true']);
      expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
    });

    it('does not fund when the loan cannot be paid in after the buyer\'s part', async () => {
      const { s, stored, calls, order } = financed({
        disburseLoan: async () => { order.push('disburse'); throw new Error('the lender wallet is short'); },
      });
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toThrow(/lender/);
      expect(order).toEqual(['account', 'disburse']);
      expect(calls).toEqual([]);
    });

    it('reads the balance again after the loan, and does not fund when it falls short', async () => {
      const { s, stored, calls } = financed({}, 0n, 0n);
      await signedFunding(stored);
      await expect(s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) })).rejects.toThrow(/holds 600/);
      expect(calls).toEqual([]);
    });

    it('asks nothing of the loan once it is on the deal address', async () => {
      const { s, stored, order, fromAccount } = financed({ loanToPayIn: async () => 0n }, 500_000_000n);
      await signedFunding(stored);
      await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) });
      expect(order).toEqual(['account']);
      expect(fromAccount).toEqual([[buyerKey.address, 600_000_000n]]);
    });
  });

  it('funds from what a deposit brought, with no test money', async () => {
    const { s, calls, stored } = harness({ depositOpened: async () => true }, 'Active', 1_100_000_000n);
    await signedFunding(stored);
    await s.fund({ ...deal, escrowContractId: chainDealId(deal.id) });
    expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
  });

  it('waits for a deposit the buyer opened, rather than issuing test money', async () => {
    const { s, calls, stored } = harness({ depositOpened: async () => true }, 'Active', 100_000_000n);
    await signedFunding(stored);
    await expect(s.fund({ ...deal, escrowContractId: chainDealId(deal.id) }))
      .rejects.toMatchObject({ code: 'DEPOSIT_PENDING', shortfall: 1_000_000_000n });
    expect(calls).toEqual([]);
  });

  // Platform modes part B: a public deal is funded from its own deposit, on
  // its own chain. No account pays for it and no test money tops it up.
  it('a public deal that is short waits for its deposit: the account is never asked', async () => {
    const fromAccount: any[] = [];
    const { s, calls, stored } = harness({ fundFromAccount: async (...a) => { fromAccount.push(a); } }, 'Active', 100_000_000n);
    await signedFunding(stored);
    await expect(s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) }))
      .rejects.toMatchObject({ code: 'DEPOSIT_PENDING', shortfall: 1_000_000_000n });
    expect(fromAccount).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a public deal with no deposit opened is not given test money either', async () => {
    const { s, calls, stored } = harness({ depositOpened: async () => false }, 'Active', 0n);
    await signedFunding(stored);
    await expect(s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) }))
      .rejects.toMatchObject({ code: 'DEPOSIT_PENDING', shortfall: 1_100_000_000n });
    expect(calls).toEqual([]);
  });

  it('a public deal whose deposit has fully arrived is funded from it, with no top-up', async () => {
    const fromAccount: any[] = [];
    const { s, calls, stored } = harness({ fundFromAccount: async (...a) => { fromAccount.push(a); } }, 'Active', 1_100_000_000n);
    await signedFunding(stored);
    await s.fund({ ...deal, privacy: 'PUBLIC', escrowContractId: chainDealId(deal.id) });
    expect(fromAccount).toEqual([]);
    expect(calls.map((c) => c[0])).toEqual(['permitAndFund', 'activateDeal']);
  });

  it('a secure deal that is short is still topped up from the account', async () => {
    const fromAccount: any[] = [];
    const { s, stored } = harness({ fundFromAccount: async (_d, addr, missing) => { fromAccount.push([addr, missing]); } }, 'Active', 100_000_000n);
    await signedFunding(stored);
    await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) });
    expect(fromAccount).toEqual([[buyerKey.address, 1_000_000_000n]]);
  });

  it('refuses to fund before the buyer has signed the permit', async () => {
    const { s } = harness();
    await expect(s.fund({ ...deal, escrowContractId: chainDealId(deal.id) })).rejects.toThrow(/permit/);
  });
});

describe('funding a back-to-back sale', () => {
  const plan = { payee: '0x' + 'ab'.repeat(20), nonces: [101n, 102n], amounts: [5n, 7n], signature: '0xsig' };
  const sale = { ...deal, escrowContractId: chainDealId(deal.id), b2bRole: 'SALE' };

  async function signed(stored: Record<string, any>) {
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    stored.permit = { BUYER: { signature: await sig(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(deadline) }), meta: { permitDeadline: deadline } } };
    stored.activate = {
      BUYER: { signature: await sig(buyerKey, { kind: 'activate' }), meta: null },
      SELLER: { signature: await sig(sellerKey, { kind: 'activate' }), meta: null },
    };
  }

  it('sets the rider before any money moves, once, and records it', async () => {
    const set: string[] = [];
    const { s, calls, stored } = harness({ riderPlan: async () => plan, riderSet: async (_d, tx) => { set.push(tx); } });
    await signed(stored);
    await s.fund(sale);
    expect(calls.map((c) => c[0])).toEqual(['setRider', 'devnetIssue', 'permitAndFund', 'activateDeal']);
    expect(calls[0].slice(1)).toEqual([sale.escrowContractId, plan.payee, plan.nonces, plan.amounts, NONCE.rider, plan.signature]);
    expect(set).toEqual(['0xs']);
  });

  it('sets it even before the funding permit is looked at: a finalisation that stops there leaves the rider in place', async () => {
    const { s, calls } = harness({ riderPlan: async () => plan });
    await expect(s.fund(sale)).rejects.toThrow(/permit/);
    expect(calls.map((c) => c[0])).toEqual(['setRider']);
  });

  it('does not set it again when the escrow already holds the same rider', async () => {
    rider.on = { payee: plan.payee.toUpperCase().replace('0X', '0x'), outstanding: 12n, nonces: plan.nonces, amounts: plan.amounts };
    const { s, calls, stored } = harness({ riderPlan: async () => plan });
    await signed(stored);
    await s.fund(sale);
    expect(calls.map((c) => c[0])).toEqual(['devnetIssue', 'permitAndFund', 'activateDeal']);
  });

  it('funds nothing when the escrow holds another rider, and raises the alarm with the reason only', async () => {
    for (const [other, reason] of [
      [{ payee: plan.payee, outstanding: 12n, nonces: plan.nonces, amounts: [5n, 8n] }, 'TABLE'],
      [{ payee: '0x' + 'cd'.repeat(20), outstanding: 12n, nonces: plan.nonces, amounts: plan.amounts }, 'PAYEE'],
      [{ payee: plan.payee, outstanding: 5n, nonces: [101n], amounts: [5n] }, 'TABLE'],
    ] as const) {
      rider.on = other as any;
      const alarms: unknown[] = [];
      const { s, calls, stored } = harness({ riderPlan: async () => plan, riderMismatch: async (d, r) => { alarms.push([d.id, r]); } });
      await signed(stored);
      const e = await s.fund(sale).catch((x) => x);
      expect(e).toBeInstanceOf(RiderMismatchError);
      expect(e.reason).toBe(reason);
      expect(alarms).toEqual([[sale.id, reason]]);
      expect(calls.map((c) => c[0])).toEqual([]);
    }
  });

  it('refuses the mismatch even when its alarm cannot be written', async () => {
    rider.on = { payee: plan.payee, outstanding: 12n, nonces: plan.nonces, amounts: [5n, 8n] };
    const { s, stored } = harness({ riderPlan: async () => plan, riderMismatch: async () => { throw new Error('db down'); } });
    await signed(stored);
    await expect(s.fund(sale)).rejects.toBeInstanceOf(RiderMismatchError);
  });

  it('settles a setRider that lost a race at once, by reading the rider back', async () => {
    // Another finalisation's setRider landed first: this one reverts, and the rider on chain decides now.
    for (const [landed, outcome] of [
      [{ payee: plan.payee, outstanding: 0n, nonces: plan.nonces, amounts: plan.amounts }, 'funded'],
      [{ payee: plan.payee, outstanding: 0n, nonces: plan.nonces, amounts: [5n, 9n] }, 'mismatch'],
    ] as const) {
      rider.on = NO_RIDER;
      const h = harness({ riderPlan: async () => plan });
      (h.s as any).d.sx.setRider = async (...a: any[]) => {
        h.calls.push(['setRider', ...a]);
        rider.on = landed as any;
        throw new Error('execution reverted: RiderAlreadySet');
      };
      await signed(h.stored);
      if (outcome === 'funded') {
        await h.s.fund(sale);
        expect(h.calls.map((c) => c[0])).toEqual(['setRider', 'devnetIssue', 'permitAndFund', 'activateDeal']);
      } else {
        await expect(h.s.fund(sale)).rejects.toBeInstanceOf(RiderMismatchError);
        expect(h.calls.map((c) => c[0])).toEqual(['setRider']);
      }
    }
  });

  it('sets a missing rider on an escrow already funded, when asked before its activation, once', async () => {
    const { s, calls } = harness({ riderPlan: async () => plan });
    await s.ensureRider(sale);
    await s.ensureRider(sale);
    expect(calls.map((c) => c[0])).toEqual(['setRider']);
  });

  it('funds nothing when the rider read back after setting it is not the plan', async () => {
    // An escrow that takes setRider and then reads back another table (a concurrent setter, a node out of step).
    const h = harness({ riderPlan: async () => plan });
    const sx = (h.s as any).d.sx;
    const setRider = sx.setRider;
    sx.setRider = async (...a: any[]) => { const r = await setRider(...a); rider.on = { ...rider.on, amounts: [5n, 6n] }; return r; };
    await signed(h.stored);
    await expect(h.s.fund(sale)).rejects.toBeInstanceOf(RiderMismatchError);
    expect(h.calls.map((c) => c[0])).toEqual(['setRider']);
  });

  it('funds nothing, and sets nothing, when the plan cannot be had: the trader signs the carve-out again', async () => {
    const { s, calls, stored } = harness({ riderPlan: async () => { throw new RiderPlanError('the trader signs the carve-out again'); } });
    await signed(stored);
    await expect(s.fund(sale)).rejects.toBeInstanceOf(RiderPlanError);
    expect(calls).toEqual([]);
  });

  it('funds nothing when the escrow cannot be read or the rider not set, and says so in general terms', async () => {
    const boom = new Error('connect ECONNREFUSED http://10.0.0.5:8545');
    for (const over of [{ riderOf: async () => { throw boom; } }, { setRider: async () => { throw boom; } }]) {
      const h = harness({ riderPlan: async () => plan });
      Object.assign((h.s as any).d.sx, over);
      await signed(h.stored);
      const e = await h.s.fund(sale).catch((x) => x);
      expect(e).toBeInstanceOf(RiderUnavailableError);
      expect(e.message).not.toContain('10.0.0.5');
      expect(e.cause).toBe(boom);
      expect(h.calls.map((c) => c[0])).toEqual([]);
    }
    // A plan that failed on a read, not on the trader: the same.
    const h = harness({ riderPlan: async () => { throw boom; } });
    await signed(h.stored);
    await expect(h.s.fund(sale)).rejects.toBeInstanceOf(RiderUnavailableError);
    expect(h.calls).toEqual([]);
  });

  it('funds on when the audit of the rider fails: the rider is on the escrow either way', async () => {
    const { s, calls, stored } = harness({ riderPlan: async () => plan, riderSet: async () => { throw new Error('db down'); } });
    await signed(stored);
    await s.fund(sale);
    expect(calls.map((c) => c[0])).toEqual(['setRider', 'devnetIssue', 'permitAndFund', 'activateDeal']);
  });

  it('funds an ordinary deal without asking the escrow for a rider', async () => {
    const asked: string[] = [];
    const { s, calls, stored } = harness({ riderPlan: async () => null });
    (s as any).d.sx.riderOf = async () => { asked.push('riderOf'); return NO_RIDER; };
    await signed(stored);
    await s.fund({ ...deal, escrowContractId: chainDealId(deal.id) });
    expect(calls.map((c) => c[0])).toEqual(['devnetIssue', 'permitAndFund', 'activateDeal']);
    expect(asked).toEqual([]);
  });
});

describe('releasing a milestone', () => {
  it('sends the seller\'s stored signature and a fresh SettlX signature, for the tranche', async () => {
    const { s, calls, stored } = harness();
    stored['release-1'] = { SELLER: { signature: await sig(sellerKey, { kind: 'release', seq: 1 }), meta: null } };
    await s.releaseMilestone({ ...deal, escrowContractId: chainDealId(deal.id) }, 'm1', ['SELLER', 'SETTLX']);
    const [, id, to, amount, nonce, sigs] = calls.find((c) => c[0] === 'releaseTo')!;
    expect([id, to, amount, nonce]).toEqual([chainDealId(deal.id), sellerKey.address, 600_000_000n, NONCE.release(1)]);
    const p = await payloadFor(env, { ...deal, milestones, ...parties }, { kind: 'release', seq: 1 });
    const signers = sigs.map((x: string) => ethers.verifyTypedData(p.domain, p.types as any, p.value, x));
    expect(signers.sort()).toEqual([sellerKey.address, platform.address].sort());
  });

  it('refuses when an approving party has not signed', async () => {
    const { s } = harness();
    await expect(s.releaseMilestone({ ...deal, escrowContractId: chainDealId(deal.id) }, 'm1', ['BUYER', 'SETTLX']))
      .rejects.toThrow(/buyer/);
  });
});

describe('charging the guaranty fund', () => {
  it('pays the SettlX seat with the buyer\'s signature and SettlX\'s', async () => {
    const { s, calls, stored } = harness();
    stored['charge-2'] = { BUYER: { signature: await sig(buyerKey, { kind: 'charge', seq: 2 }, { chargeAmount: 150_000_000n }), meta: { amount: '150000000' } } };
    await s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2);
    const [, , to, amount, nonce] = calls.find((c) => c[0] === 'chargeBuffer')!;
    expect([to, amount, nonce]).toEqual([platform.address, 150_000_000n, NONCE.charge(2)]);
  });

  it('charges a re-inspection with its own signature and nonce', async () => {
    const { s, calls, stored } = harness();
    stored['charge-2-1'] = { BUYER: { signature: await sig(buyerKey, { kind: 'charge', seq: 2, slot: 1 }, { chargeAmount: 90_000_000n }), meta: { amount: '90000000' } } };
    await s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2, 1);
    const [, , to, amount, nonce] = calls.find((c) => c[0] === 'chargeBuffer')!;
    expect([to, amount, nonce]).toEqual([platform.address, 90_000_000n, NONCE.charge(2, 1)]);
  });

  it("does not take the first order's signature for a re-inspection", async () => {
    const { s, stored } = harness();
    stored['charge-2'] = { BUYER: { signature: await sig(buyerKey, { kind: 'charge', seq: 2 }, { chargeAmount: 150_000_000n }), meta: { amount: '150000000' } } };
    await expect(s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2, 1)).rejects.toThrow(/buyer has not approved/);
  });

  it('refuses to charge before the buyer has agreed', async () => {
    const { s } = harness();
    await expect(s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2)).rejects.toThrow(/buyer has not approved/);
  });
});

/** The caller's hold on the top-up row (securex/settlement.ts TopUpHold). */
const hold = { id: 'row', claim: 'c1' };

/** The buyer's account for a top-up, as a ledger entry and a list of hot-wallet transfers. */
function account(o: { debited?: bigint; transfers?: Array<{ amount: bigint; standing: TransferStanding }> } = {}) {
  const a = { debited: o.debited ?? 0n, sent: [...(o.transfers ?? [])], log: [] as unknown[][] };
  const acct: TopUpAccount = {
    debited: async () => a.debited,
    debit: async (_d, seq, amount, hold) => { a.log.push(['debit', seq, amount, hold.claim]); a.debited = amount; },
    transfers: async () => a.sent,
    transfer: async (_d, seq, to, amount, hold) => {
      a.log.push(['transfer', seq, to, amount, hold.claim]);
      a.sent.push({ amount, standing: 'MINED' });
    },
    reverse: async (_d, seq, amount, hold) => { a.log.push(['reverse', seq, amount, hold.claim]); },
  };
  return { a, acct };
}

describe('topping the fund up', () => {
  const t = { seq: 2, amount: 50_000_000n, permitDeadline: 9_999n, permitSignature: '0xp', topUpSignature: '0xs', hold };
  const live = { ...deal, escrowContractId: chainDealId(deal.id) };

  it('relays the permit and the top-up, paid from what the deal address holds', async () => {
    const { s, calls } = harness({}, 'Active', 60_000_000n);
    expect(await s.topUp(live, t)).toEqual({ txHash: '0xt', source: 'DEAL_ADDRESS' });
    const [, dealId, owner, amount, deadline, permitSig, nonce, sig] = calls.find((c) => c[0] === 'permitAndTopUp')!;
    expect([dealId, owner, amount, deadline, permitSig, nonce, sig])
      .toEqual([live.escrowContractId, buyerKey.address, 50_000_000n, 9_999n, '0xp', NONCE.topUp(2), '0xs']);
    expect(calls.some((c) => c[0] === 'devnetIssue')).toBe(false);
  });

  it("brings what is missing from the buyer's account on a secure deal, debited for this top-up", async () => {
    const { a, acct } = account();
    const { s } = harness({ topUpAccount: acct }, 'Active', 10_000_000n);
    expect((await s.topUp(live, t)).source).toBe('ACCOUNT');
    expect(a.log).toEqual([['debit', 2, 40_000_000n, 'c1'], ['transfer', 2, buyerKey.address, 40_000_000n, 'c1']]);
  });

  it('asks the escrow before any money moves, and moves none when it would refuse', async () => {
    for (const state of ['Settled', 'Refunded']) {
      const { a, acct } = account();
      const { s, calls } = harness({ topUpAccount: acct }, state, 0n);
      const e = await s.topUp(live, t).catch((x) => x);
      expect(e).toBeInstanceOf(TopUpRefusedError);
      expect(e.closed).toBe(true);
      expect([a.log, calls.filter((c) => c[0] === 'permitAndTopUp')]).toEqual([[], []]);
    }
    const { a, acct } = account();
    const { s } = harness({ topUpAccount: acct }, 'Active', 0n);
    (s as any).d.sx.readDeal = async () => ({ buyer: sellerKey.address, state: 'Active' });
    const e = await s.topUp(live, t).catch((x) => x);
    expect(e).toBeInstanceOf(TopUpRefusedError);
    expect(e.closed).toBe(false);
    expect(a.log).toEqual([]);
  });

  it('sends nothing while an earlier transfer for the top-up may still land', async () => {
    const { a, acct } = account({ debited: 40_000_000n, transfers: [{ amount: 40_000_000n, standing: 'PENDING' }] });
    const { s, calls } = harness({ topUpAccount: acct }, 'Active', 10_000_000n);
    await expect(s.topUp(live, t)).rejects.toBeInstanceOf(TopUpSettlingError);
    expect([a.log, calls.filter((c) => c[0] === 'permitAndTopUp')]).toEqual([[], []]);
  });

  it('sends again, under the one debit, only what an earlier transfer that failed did not bring', async () => {
    const { a, acct } = account({ debited: 40_000_000n, transfers: [{ amount: 40_000_000n, standing: 'FAILED' }] });
    const { s } = harness({ topUpAccount: acct }, 'Active', 10_000_000n);
    expect((await s.topUp(live, t)).source).toBe('ACCOUNT');
    expect(a.log).toEqual([['transfer', 2, buyerKey.address, 40_000_000n, 'c1']]);
  });

  // N6: what a retry sends is measured on the ledger, never on the address balance.
  it('delivers everything debited and not yet delivered, even when money reached the address between attempts', async () => {
    const { a, acct } = account({ debited: 40_000_000n, transfers: [
      { amount: 15_000_000n, standing: 'MINED' }, { amount: 25_000_000n, standing: 'FAILED' },
    ] });
    // The address now holds 55: the top-up could land without the 25, but the 25 was debited for it.
    const { s } = harness({ topUpAccount: acct }, 'Active', 55_000_000n);
    expect((await s.topUp(live, t)).source).toBe('ACCOUNT');
    expect(a.log).toEqual([['transfer', 2, buyerKey.address, 25_000_000n, 'c1']]);
  });

  it('debits nothing and sends nothing when the address already holds the amount and nothing was debited', async () => {
    const { a, acct } = account();
    const { s } = harness({ topUpAccount: acct }, 'Active', 60_000_000n);
    expect((await s.topUp(live, t)).source).toBe('DEAL_ADDRESS');
    expect(a.log).toEqual([]);
  });

  it('never sends more for one top-up than was debited for it', async () => {
    // 40 was debited and delivered, then left the address: sending it again would pay twice.
    const { a, acct } = account({ debited: 40_000_000n, transfers: [{ amount: 40_000_000n, standing: 'MINED' }] });
    const { s, calls } = harness({ topUpAccount: acct }, 'Active', 10_000_000n);
    await expect(s.topUp(live, t)).rejects.toBeInstanceOf(TopUpFundingError);
    expect([a.log, calls.filter((c) => c[0] === 'permitAndTopUp')]).toEqual([[], []]);
  });

  it('uses test money on the devnet when there are no accounts', async () => {
    const { s, calls } = harness({}, 'Active', 0n);
    expect((await s.topUp(live, t)).source).toBe('TEST_MONEY');
    const [, to, amount] = calls.find((c) => c[0] === 'devnetIssue')!;
    expect([to, amount]).toEqual([buyerKey.address, 50_000_000n]);
  });

  it('tops a public deal up only from what its deal address holds', async () => {
    const { s, calls } = harness({}, 'Active', 10_000_000n);
    await expect(s.topUp({ ...live, privacy: 'PUBLIC' }, t)).rejects.toBeInstanceOf(DepositPendingError);
    expect(calls.some((c) => c[0] === 'permitAndTopUp')).toBe(false);
  });

  // The confirmation of the first relay is lost: the escrow may or may not have
  // taken it. The retry asks the escrow, and relays again only under the SAME
  // nonce, so the nonce-once rule lets at most one of the two land.
  it('retries a top-up whose confirmation was lost under the same nonce', async () => {
    const { s, calls } = harness({}, 'Active', 60_000_000n);
    const sx = (s as any).d.sx;
    sx.permitAndTopUp = async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); throw new Error('no receipt within 40s'); };
    await expect(s.topUp(live, t)).rejects.toBeInstanceOf(TopUpRelayError);
    sx.permitAndTopUp = async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); return { txHash: '0xt2' }; };
    expect(await s.topUp(live, t)).toEqual({ txHash: '0xt2', source: 'DEAL_ADDRESS' });
    const nonces = calls.filter((c) => c[0] === 'permitAndTopUp').map((c) => c[6]);
    expect(nonces).toEqual([NONCE.topUp(2), NONCE.topUp(2)]);
  });

  it('moves nothing and relays nothing when the escrow already took the nonce', async () => {
    const { a, acct } = account();
    const { s, calls } = harness({ topUpAccount: acct }, 'Active', 0n);
    (s as any).d.sx.nonceUsed = async (_d: string, op: string, nonce: bigint) => op === 'TopUpBuffer' && nonce === NONCE.topUp(2);
    expect(await s.topUp(live, t)).toEqual({ txHash: null, source: 'ALREADY_LANDED' });
    expect(a.log).toEqual([]);
    expect(calls.some((c) => c[0] === 'permitAndTopUp' || c[0] === 'devnetIssue')).toBe(false);
  });

  it('says a failure before anything was relayed is not a relay error', async () => {
    const { s } = harness({}, 'Active', 0n);
    await expect(s.topUp({ ...live, privacy: 'PUBLIC' }, t)).rejects.not.toBeInstanceOf(TopUpRelayError);
  });
});

describe('what became of a pending top-up', () => {
  const live = { ...deal, escrowContractId: chainDealId(deal.id) };

  it('is landed when the escrow took its nonce, open while the escrow still takes top-ups', async () => {
    const { s } = harness({ topUpAccount: account({ debited: 40_000_000n }).acct }, 'Active');
    expect(await s.resolveTopUp(live, 2, hold)).toEqual({ kind: 'open' });
    (s as any).d.sx.nonceUsed = async (_d: string, op: string) => op === 'TopUpBuffer';
    expect(await s.resolveTopUp(live, 2, hold)).toEqual({ kind: 'landed' });
  });

  it('is void once the escrow closed with its nonce unused, and gives back what was debited and never delivered', async () => {
    const { a, acct } = account({ debited: 40_000_000n, transfers: [
      { amount: 15_000_000n, standing: 'MINED' }, { amount: 25_000_000n, standing: 'FAILED' },
    ] });
    const { s } = harness({ topUpAccount: acct }, 'Settled');
    expect(await s.resolveTopUp(live, 2, hold)).toEqual({ kind: 'void', returned: 25_000_000n, delivered: 15_000_000n });
    // The 15 that reached the address is the sweep's to return once the top-up is no longer pending.
    expect(a.log).toEqual([['reverse', 2, 25_000_000n, 'c1']]);
  });

  it('waits while a transfer for it may still land, even on a closed escrow', async () => {
    const { a, acct } = account({ debited: 40_000_000n, transfers: [{ amount: 40_000_000n, standing: 'PENDING' }] });
    const { s } = harness({ topUpAccount: acct }, 'Refunded');
    expect(await s.resolveTopUp(live, 2, hold)).toEqual({ kind: 'settling' });
    expect(a.log).toEqual([]);
  });

  it('proves it moved nothing only with no debit and the nonce unused, both read', async () => {
    expect(await harness({ topUpAccount: account().acct }).s.topUpMovedNothing(live, 2)).toBe(true);
    expect(await harness({ topUpAccount: account({ debited: 1n }).acct }).s.topUpMovedNothing(live, 2)).toBe(false);
    const landed = harness({ topUpAccount: account().acct }).s;
    (landed as any).d.sx.nonceUsed = async (_d: string, op: string) => op === 'TopUpBuffer';
    expect(await landed.topUpMovedNothing(live, 2)).toBe(false);
    const blind = harness({ topUpAccount: account().acct }).s;
    (blind as any).d.sx.nonceUsed = async () => { throw new Error('rpc down'); };
    await expect(blind.topUpMovedNothing(live, 2)).rejects.toThrow(/rpc down/);
  });
});

describe('refunding and closing', () => {
  it('refunds with the approvers\' signatures', async () => {
    const { s, calls, stored } = harness();
    stored.refund = { BUYER: { signature: await sig(buyerKey, { kind: 'refund' }), meta: null } };
    await s.refund({ ...deal, escrowContractId: chainDealId(deal.id) }, ['BUYER', 'SETTLX']);
    expect(calls.find((c) => c[0] === 'refundDeal')![2]).toBe(NONCE.refund);
  });

  it('reports what came back to the buyer once the deal has settled', async () => {
    const { s } = harness({}, 'Settled');
    expect(await s.close({ ...deal, escrowContractId: chainDealId(deal.id) })).toEqual({ txHash: '', amount: '80.0' });
  });

  it('refuses to close a deal the escrow has not settled', async () => {
    const { s } = harness({}, 'Active');
    await expect(s.close({ ...deal, escrowContractId: chainDealId(deal.id) })).rejects.toThrow(/Active/);
  });
});

describe('a hybrid deal in settlement', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const core = require('@securex/core');
  const buyerPq = mlDsa65FromSeed(new Uint8Array(32).fill(1)).publicKey;
  const sellerPq = mlDsa65FromSeed(new Uint8Array(32).fill(2)).publicKey;
  const platformPq = mlDsa65FromSeed(new Uint8Array(32).fill(3)).publicKey;
  const VERIFIER = '0x9D1685Acb4e6d61b3804872dda48060DE5DBE7AA';
  const commitments = [core.pqKeyHash(buyerPq), core.pqKeyHash(sellerPq), core.pqKeyHash(platformPq)];
  const fundedDeal = { ...deal, escrowContractId: chainDealId(deal.id) };

  function hybridDeps(over: Partial<SettlementDeps> & { binding?: any } = {}) {
    const { binding, ...rest } = over as any;
    const platformSign = jest.fn(async (p: any, _seat: string | null) => platform.signTypedData(p.domain, p.types as any, p.value));
    const mismatches: string[] = [];
    const h = harness({
      dealPq: async () => ({ scheme: 2 }),
      partyKey: async (u: string) => (u === 'b'
        ? { address: buyerKey.address, pqPublicKey: ethers.hexlify(buyerPq) }
        : u === 's' ? { address: sellerKey.address, pqPublicKey: ethers.hexlify(sellerPq) } : null),
      platformPqPublicKey: () => platformPq,
      platformPqCommitments: () => [commitments[2].toLowerCase()],
      pqVerifier: () => VERIFIER,
      platformSign,
      pqBindingMismatch: async (_d, reason) => { mismatches.push(reason); },
      ...rest,
    });
    return { ...h, platformSign, mismatches, binding };
  }
  // The harness' sx is closed over; a binding answer is set through an override of the harness sx.
  function withBinding(binding: any, over: Partial<SettlementDeps> = {}) {
    const h = hybridDeps(over);
    (h.s as any).d.sx.pqBindingOf = async () => binding;
    return h;
  }
  const good = { verifier: VERIFIER, commitments };

  it('create the escrow with createHybrid and the three commitments in seat order', async () => {
    const { s, calls } = hybridDeps();
    await s.provision(deal);
    const [, a] = calls.find((c) => c[0] === 'createDeal')!;
    expect(a).toMatchObject({ pq: { scheme: 2, commitments } });
  });

  it('refuse to create a hybrid deal while a party has no post-quantum key', async () => {
    const { s, calls } = hybridDeps({ partyKey: async (u: string) => ({ address: u === 'b' ? buyerKey.address : sellerKey.address, pqPublicKey: null }) });
    await expect(s.provision(deal)).rejects.toThrow(/post-quantum key/);
    expect(calls.map((c) => c[0])).not.toContain('createDeal');
  });

  it('a legacy deal is created without pq', async () => {
    const { s, calls } = harness();
    await s.provision(deal);
    expect(calls.find((c) => c[0] === 'createDeal')![1].pq).toBeUndefined();
  });

  it('fund nothing when the escrow binds another verifier or another key, and raise the alarm', async () => {
    for (const [binding, reason] of [
      [{ verifier: '0x' + '11'.repeat(20), commitments }, 'VERIFIER'],
      [{ verifier: VERIFIER, commitments: [commitments[1], commitments[0], commitments[2]] }, 'KEYS'],
    ] as const) {
      const { s, calls, mismatches } = withBinding(binding);
      await expect(s.fund(fundedDeal)).rejects.toMatchObject({ code: 'PQ_BINDING_MISMATCH' });
      await expect(s.fund(fundedDeal)).rejects.toBeInstanceOf(PqBindingError);
      expect(calls.map((c) => c[0])).toEqual([]);
      expect(mismatches[0]).toBe(reason);
    }
  });

  it('refuses when SettlX publishes no verifier', async () => {
    const { s, calls } = withBinding(good, { pqVerifier: () => null });
    await expect(s.fund(fundedDeal)).rejects.toMatchObject({ code: 'PQ_BINDING_MISMATCH' });
    expect(calls).toEqual([]);
  });

  it('a matching binding passes the check (the funding goes on to the permit)', async () => {
    const { s } = withBinding(good);
    await expect(s.fund(fundedDeal)).rejects.toThrow(/funding permit/);
  });

  it('a legacy deal on a legacy escrow (zero verifier) is funded as before (the funding goes on to the permit)', async () => {
    const { s } = harness();
    await expect(s.fund(fundedDeal)).rejects.toThrow(/funding permit/);
  });

  it('fund nothing when the deal is recorded legacy but its escrow names a verifier, and raise the alarm', async () => {
    const { s, calls, mismatches } = withBinding(good, { dealPq: async () => null });
    const e = await s.fund(fundedDeal).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(PqBindingError);
    expect(e.message).toBe('the escrow is a post-quantum deal but this deal is recorded as legacy: not funded');
    expect(calls).toEqual([]);
    expect(mismatches).toEqual(['VERIFIER']);
  });

  it("sign the SettlX seat's part of a quorum through platformSign, with the key hash the escrow recorded for its seat", async () => {
    const { s, platformSign, stored, calls } = withBinding(good);
    stored['release-1'] = { SELLER: { signature: await sig(sellerKey, { kind: 'release', seq: 1 }), meta: null } };
    await s.releaseMilestone(fundedDeal, 'm1', ['SELLER', 'SETTLX']);
    expect(platformSign).toHaveBeenCalledWith(expect.anything(), commitments[2]);
    expect(calls.map((c) => c[0])).toContain('releaseTo');
  });

  it("sign a legacy deal's quorum ECDSA-only, with no seat key hash", async () => {
    const platformSign = jest.fn(async (p: any, _seat: string | null) => platform.signTypedData(p.domain, p.types as any, p.value));
    const { s, stored } = harness({ platformSign });
    stored['release-1'] = { SELLER: { signature: await sig(sellerKey, { kind: 'release', seq: 1 }), meta: null } };
    await s.releaseMilestone(fundedDeal, 'm1', ['SELLER', 'SETTLX']);
    expect(platformSign).toHaveBeenCalledWith(expect.anything(), null);
  });

  it('fund a deal created with a retired SettlX seat key that is still configured, and sign it with that key', async () => {
    const retired = core.pqKeyHash(mlDsa65FromSeed(new Uint8Array(32).fill(9)).publicKey);
    const binding = { verifier: VERIFIER, commitments: [commitments[0], commitments[1], retired] };
    const held = withBinding(binding, { platformPqCommitments: () => [commitments[2].toLowerCase(), retired.toLowerCase()] });
    await expect(held.s.fund(fundedDeal)).rejects.toThrow(/funding permit/);
    held.stored['release-1'] = { SELLER: { signature: await sig(sellerKey, { kind: 'release', seq: 1 }), meta: null } };
    await held.s.releaseMilestone(fundedDeal, 'm1', ['SELLER', 'SETTLX']);
    expect(held.platformSign).toHaveBeenCalledWith(expect.anything(), retired);
    // The same deal with that seed no longer configured: SettlX cannot sign for its seat, so nothing is funded.
    const gone = withBinding(binding);
    await expect(gone.s.fund(fundedDeal)).rejects.toBeInstanceOf(PqBindingError);
    expect(gone.calls).toEqual([]);
    expect(gone.mismatches).toEqual(['KEYS']);
  });
});
