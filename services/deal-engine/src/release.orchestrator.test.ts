// --- mock @stellar/stellar-sdk ---
// The real package pulls in @noble/hashes, which ships ESM-only .js that
// Jest's default (CJS) transform can't parse without extra build tooling.
// Nothing under test here needs real Stellar cryptography — only that a
// given secret always derives the same public key (so assertions comparing
// "what pubkey did we mint/transfer to" stay meaningful) — so a tiny
// deterministic fake stands in for the whole SDK.
class FakeKeypair {
  private readonly _secret: string;
  constructor(secret: string) { this._secret = secret; }
  publicKey() { return `PUB_${this._secret}`; }
  secret() { return this._secret; }
  static fromSecret(secret: string) { return new FakeKeypair(secret); }
  private static counter = 0;
  static random() { return new FakeKeypair(`SECRET_${++FakeKeypair.counter}`); }
}
// Chainable enough to satisfy submitClassic's builder.addOperation(...).setTimeout(...).build()
// — used by the classic (non-Soroban) cross-currency funding path (fee
// payment + SDEX swap), which isn't itself under test here, only that
// fundBufferPool still runs and mints the right amount afterwards.
class FakeTransactionBuilder {
  addOperation() { return this; }
  setTimeout() { return this; }
  build() { return { sign: jest.fn() }; }
}
const fakeHorizonServer = {
  loadAccount: jest.fn(async () => ({})),
  submitTransaction: jest.fn(async () => ({ hash: 'tx-classic' })),
};
jest.mock('@stellar/stellar-sdk', () => ({
  __esModule: true,
  Keypair: FakeKeypair,
  Asset: jest.fn(),
  Operation: { payment: jest.fn(), changeTrust: jest.fn(), pathPaymentStrictReceive: jest.fn() },
  TransactionBuilder: FakeTransactionBuilder,
  Horizon: { Server: jest.fn(() => fakeHorizonServer) },
  Networks: { TESTNET: 'Test SDF Network ; September 2015' },
  BASE_FEE: '100',
}));

// --- mock every network-touching export of @settlx/settlement ---
// release.orchestrator.ts imports all of these at module load (some
// statically, `mintToAccount` dynamically via `await import(...)`) — Jest's
// module mock replaces the whole module for both call styles, so every name
// the file destructures needs a stub here even if a given test never
// exercises it.
const mockTransferToContract = jest.fn(async () => 'tx-transfer');
const mockMintToContract = jest.fn(async () => 'tx-mint-contract');
const mockMintToAccount = jest.fn(async () => 'tx-mint-account');
const mockEnsureTrustline = jest.fn(async () => 'tx-trustline');
const mockTokenBalance = jest.fn(async () => 0n);
const mockIsSettled = jest.fn(async () => false);
const mockPayThirdParty = jest.fn(async () => 'tx-third-party');
const mockPayPlatformFee = jest.fn(async () => 'tx-platform-fee');
const mockRefundEarly = jest.fn(async () => 'tx-refund');
const mockReleaseTranche = jest.fn(async () => 'tx-release');
const mockDeployEscrowInstance = jest.fn(async () => 'CONTRACT_NEW');
const mockReleasedStroops = jest.fn(async () => 0n);
const mockTotalStroops = jest.fn(async () => 0n);
// Default: a party-era escrow, whose signer set is buyer + seller + SettlX.
// Tests that need the legacy set (SettlX + Delubac + arbitration) override it.
const mockEscrowSigners = jest.fn(async () => [] as string[]);

jest.mock('@settlx/settlement', () => ({
  __esModule: true,
  deployEscrowInstance: (...a: any[]) => mockDeployEscrowInstance(...a),
  mintToContract: (...a: any[]) => mockMintToContract(...a),
  transferToContract: (...a: any[]) => mockTransferToContract(...a),
  releaseTranche: (...a: any[]) => mockReleaseTranche(...a),
  refundTimelock: jest.fn(),
  refundEarly: (...a: any[]) => mockRefundEarly(...a),
  payPlatformFee: (...a: any[]) => mockPayPlatformFee(...a),
  payThirdParty: (...a: any[]) => mockPayThirdParty(...a),
  isSettled: (...a: any[]) => mockIsSettled(...a),
  releasedStroops: (...a: any[]) => mockReleasedStroops(...a),
  totalStroops: (...a: any[]) => mockTotalStroops(...a),
  tokenBalance: (...a: any[]) => mockTokenBalance(...a),
  loadSponsorAccount: jest.fn(async () => ({})),
  ensureTrustline: (...a: any[]) => mockEnsureTrustline(...a),
  sacFor: (currency: string) => `SAC_${currency}`,
  sponsorKeypair: jest.fn(),
  issuerKeypair: jest.fn(),
  toI128Stroops: (d: string) => BigInt(Math.round(Number(d) * 1e7)),
  fromI128Stroops: (v: bigint) => (Number(v) / 1e7).toFixed(7),
  platformFeeBalances: jest.fn(),
  escrowDeadline: jest.fn(),
  escrowSigners: (...a: any[]) => mockEscrowSigners(...a),
  mintToAccount: (...a: any[]) => mockMintToAccount(...a),
}));

import { ReleaseOrchestrator } from './release.orchestrator';
import type { DealRepository } from './deal.repository';

const FEE_KP = FakeKeypair.random();
const BUFFER_KP = FakeKeypair.random();
const SETTLX_KP = FakeKeypair.random();
const DELUBAC_KP = FakeKeypair.random();
const ARBITRATION_KP = FakeKeypair.random();
const BUYER_WALLET = FakeKeypair.random().publicKey();
const SELLER_WALLET = FakeKeypair.random().publicKey();
const INSPECTOR_WALLET = FakeKeypair.random().publicKey();

beforeAll(() => {
  process.env.FEE_ACCOUNT_PUBKEY = FEE_KP.publicKey();
  process.env.FEE_ACCOUNT_SECRET = FEE_KP.secret();
  process.env.BUFFER_ACCOUNT_PUBKEY = BUFFER_KP.publicKey();
  process.env.BUFFER_ACCOUNT_SECRET = BUFFER_KP.secret();
  process.env.SETTLX_SECRET = SETTLX_KP.secret();
  process.env.DELUBAC_SECRET = DELUBAC_KP.secret();
  process.env.ARBITRATION_SECRET = ARBITRATION_KP.secret();
  process.env.ASSET_ISSUER_PUBKEY = FakeKeypair.random().publicKey();
  process.env.PLATFORM_SIGNER_SECRET = FakeKeypair.random().secret();
  process.env.FX_RATE_USDC_PER_EURC = '1.10';
});

beforeEach(() => {
  jest.clearAllMocks();
  // Party-era by default: the buyer is in the signer set, so releases are
  // signed by whichever two parties approved.
  mockEscrowSigners.mockResolvedValue([BUYER_WALLET, SELLER_WALLET, SETTLX_KP.publicKey()] as never);
});

// Local stroop helper — the real one lives in deal.repository.ts, but importing
// from there would drag in db/client and a live Postgres connection.
const stroops = (d: string | number) => Math.round(Number(d) * 1e7);

// Minimal fake repo: only the methods release.orchestrator.ts actually calls
// for the paths under test. Cast to DealRepository so the orchestrator's
// constructor is happy without dragging in a real Postgres connection.
//
// `reserveBufferSpend` deliberately models the REAL transactional semantics:
// it checks the ceiling and commits the debit together, with no `await`
// between them, exactly as `SELECT ... FOR UPDATE` + UPDATE in one transaction
// does. That is what makes the concurrency tests below meaningful — under the
// old design the check lived here and the debit lived in server.ts, so two
// interleaved callers both passed.
function fakeRepo(deal: Record<string, any>): DealRepository {
  const ledger: Array<Record<string, any>> = [];
  let seq = 0;

  return {
    get: jest.fn(async (id: string) => (id === deal.id ? deal : undefined)),
    walletForUser: jest.fn(async (userId: string) => {
      if (userId === deal.buyerId) return BUYER_WALLET;
      if (userId === deal.sellerId) return SELLER_WALLET;
      throw new Error(`no wallet stub for ${userId}`);
    }),
    // Per-deal addresses (§R10). These tests exercise the money paths, not the
    // address model, so the stub returns the same address either way — what
    // matters here is that the orchestrator asks per DEAL, and that `mayCreate`
    // is false once a contract exists, since the contract's buyer and seller
    // are immutable after deployment.
    walletForDeal: jest.fn(async (userId: string, _dealId: string, opts: any) => {
      if (deal.escrowContractId && opts?.mayCreate) {
        throw new Error('must not mint a new address for a deal that already has a contract');
      }
      if (userId === deal.buyerId) return BUYER_WALLET;
      if (userId === deal.sellerId) return SELLER_WALLET;
      throw new Error(`no wallet stub for ${userId}`);
    }),
    walletsForUser: jest.fn(async (userId: string) => [
      { publicKey: userId === deal.buyerId ? BUYER_WALLET : SELLER_WALLET, dealId: null },
    ]),
    bufferLedger: ledger,
    reserveBufferSpend: jest.fn(async (input: any) => {
      // --- atomic section: no await from here to the mutation ---
      if (input.dealId !== deal.id) throw new Error('deal not found');
      if (
        input.missionId != null &&
        ledger.some((r) => r.missionId === input.missionId && r.status !== 'VOID')
      ) {
        throw new Error('this mission has already been paid from the buffer');
      }
      const ceiling = stroops(input.ceilingUsdcFor(deal));
      const used = stroops(deal.bufferUsed ?? '0');
      const amount = stroops(input.amountUsdc);
      if (amount <= 0) throw new Error('buffer spend must be a positive amount');
      if (amount > ceiling - used) {
        throw new Error(
          `insufficient buffer remaining for this deal (${((ceiling - used) / 1e7).toFixed(7)} USDC available, ${input.amountUsdc} requested)`,
        );
      }
      const reservationId = `res-${++seq}`;
      // The contract's idempotency key. Assigned by a sequence in the real
      // repository so a retry reuses the ref its first attempt claimed.
      const payoutRef = seq;
      ledger.push({
        id: reservationId, missionId: input.missionId, amount: input.amountUsdc,
        status: 'RESERVED', payoutRef, kind: input.kind ?? 'THIRD_PARTY',
      });
      deal.bufferUsed = ((used + amount) / 1e7).toFixed(7);
      // --- end atomic section ---
      return { reservationId, payoutRef, remainingAfter: ((ceiling - used - amount) / 1e7).toFixed(7) };
    }),
    setEscrowContract: jest.fn(async () => undefined),
    settleBufferSpend: jest.fn(async (id: string, txHash: string) => {
      const row = ledger.find((r) => r.id === id);
      if (row) { row.status = 'SETTLED'; row.txHash = txHash; }
    }),
    markBufferSpendUnconfirmed: jest.fn(async (id: string, reason: string) => {
      const row = ledger.find((r) => r.id === id);
      if (row) { row.status = 'UNCONFIRMED'; row.failureReason = reason; }
    }),
    voidBufferSpend: jest.fn(async (id: string) => {
      const row = ledger.find((r) => r.id === id);
      if (!row || row.status === 'VOID') return;
      row.status = 'VOID';
      deal.bufferUsed = ((stroops(deal.bufferUsed ?? '0') - stroops(row.amount)) / 1e7).toFixed(7);
    }),
  } as unknown as DealRepository;
}

function baseDeal(overrides: Record<string, any> = {}) {
  return {
    id: 'deal-1',
    buyerId: 'buyer-1',
    sellerId: 'seller-1',
    totalAmount: '1000',
    feeAmount: '20',
    bufferAmount: '100', // 10% of 1000
    bufferUsed: '0',
    fundingCurrency: 'USDC',
    payoutCurrency: 'USDC',
    escrowContractId: 'CONTRACT123',
    ...overrides,
  };
}

describe('buffer collection at funding (fundEscrow)', () => {
  it('mints invoice + platform fee + the buffer, all three, for a same-currency deal', async () => {
    const deal = baseDeal();
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await orch.fundEscrow(deal.id);

    // invoice minted straight into the escrow contract
    expect(mockMintToContract).toHaveBeenCalledWith('SAC_USDC', deal.escrowContractId, '1000');
    // platform fee minted to the fee account
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', FEE_KP.publicKey(), '20');
    // the 10% buffer is minted into the pooled buffer account — THIS is the
    // fix: before it, funding a deal never touched the buffer at all.
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', BUFFER_KP.publicKey(), '100.0000000');
  });

  it('collects the buffer in USDC-equivalent for a cross-currency (EURC) deal', async () => {
    // EURC-funded, USDC-payout deal: bufferAmount is 10% of totalAmount in
    // EURC, but inspectors are only ever paid in USDC, so the buffer pool
    // must hold the USDC-converted amount, not the raw EURC figure.
    const deal = baseDeal({ fundingCurrency: 'EURC', totalAmount: '1000', bufferAmount: '100' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await orch.fundEscrow(deal.id);

    // 100 EURC * 1.10 USDC/EURC = 110 USDC
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', BUFFER_KP.publicKey(), '110.0000000');
  });
});

describe('paying an inspector out of the buffer (payFromBuffer)', () => {
  it('pays nothing from the guaranty fund of a SecureX deal: only the inspection fund port charges it', async () => {
    const deal = baseDeal({ settlementChain: 'securex' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await expect(orch.payFromBuffer(deal.id, 'mission-1', INSPECTOR_WALLET, '50'))
      .rejects.toThrow(/inspection fund/i);
    expect(mockTransferToContract).not.toHaveBeenCalled();
    expect(deal.bufferUsed).toBe('0');
  });

  it('transfers from the pooled buffer account, not a fresh mint, when within budget', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '30' }); // 70 remaining
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const { txHash } = await orch.payFromBuffer(deal.id, 'mission-1', INSPECTOR_WALLET, '50');

    expect(txHash).toBe('tx-transfer');
    expect(mockTransferToContract).toHaveBeenCalledWith(
      'SAC_USDC', BUFFER_KP.publicKey(), expect.anything(), INSPECTOR_WALLET, '50',
    );
    // must NOT have minted fresh funds for the inspector
    expect(mockMintToAccount).not.toHaveBeenCalled();
    // the debit is persisted by the reservation itself, not by the caller
    expect(deal.bufferUsed).toBe('80.0000000');
  });

  it('rejects a payment that would exceed THIS deal\'s remaining buffer', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '80' }); // 20 remaining
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await expect(orch.payFromBuffer(deal.id, 'mission-1', INSPECTOR_WALLET, '50'))
      .rejects.toThrow(/insufficient buffer/i);
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('never lets one deal dip into the shared pool beyond its own slice, even mid-range', async () => {
    // Exactly at the ceiling must succeed; one stroop over must not.
    const atCeiling = baseDeal({ id: 'deal-at', bufferAmount: '100', bufferUsed: '0' });
    const overCeiling = baseDeal({ id: 'deal-over', bufferAmount: '100', bufferUsed: '0' });

    await new ReleaseOrchestrator(fakeRepo(atCeiling)).payFromBuffer(atCeiling.id, 'm-at', INSPECTOR_WALLET, '100');
    expect(mockTransferToContract).toHaveBeenCalledTimes(1);

    await expect(
      new ReleaseOrchestrator(fakeRepo(overCeiling)).payFromBuffer(overCeiling.id, 'm-over', INSPECTOR_WALLET, '100.0000001'),
    ).rejects.toThrow(/insufficient buffer/i);
  });

  // Regression test for the critical audit finding. Previously the ceiling was
  // checked here and `bufferUsed` was incremented by the CALLER three awaits
  // later, so two concurrent submits both read the same stale figure, both
  // passed, and both paid — the excess coming out of other deals' slices,
  // because BUFFER_ACCOUNT is one pooled account.
  it('serializes concurrent payments so two cannot both spend the same remaining balance', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    // Two different missions, each 60 — together 120 against a 100 ceiling.
    const results = await Promise.allSettled([
      orch.payFromBuffer(deal.id, 'mission-a', INSPECTOR_WALLET, '60'),
      orch.payFromBuffer(deal.id, 'mission-b', INSPECTOR_WALLET, '60'),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toMatch(/insufficient buffer/i);
    expect(mockTransferToContract).toHaveBeenCalledTimes(1);
    expect(deal.bufferUsed).toBe('60.0000000');
  });

  it('refuses a second payment for a mission that has already been paid', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await orch.payFromBuffer(deal.id, 'mission-dup', INSPECTOR_WALLET, '20');
    await expect(orch.payFromBuffer(deal.id, 'mission-dup', INSPECTOR_WALLET, '20'))
      .rejects.toThrow(/already been paid/i);

    expect(mockTransferToContract).toHaveBeenCalledTimes(1);
    expect(deal.bufferUsed).toBe('20.0000000');
  });

  it('does NOT release the reservation when the transfer errors — an unconfirmed transfer may still have landed', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const repo = fakeRepo(deal);
    const orch = new ReleaseOrchestrator(repo);
    mockTransferToContract.mockRejectedValueOnce(new Error('rpc timeout') as never);

    await expect(orch.payFromBuffer(deal.id, 'mission-x', INSPECTOR_WALLET, '40')).rejects.toThrow(/rpc timeout/i);

    // Ceiling stays consumed: releasing it would let a retry pay twice if the
    // original transfer actually settled.
    expect(deal.bufferUsed).toBe('40.0000000');
    expect((repo as any).markBufferSpendUnconfirmed).toHaveBeenCalled();
    expect((repo as any).bufferLedger[0].status).toBe('UNCONFIRMED');
  });

  it('rejects a non-numeric amount instead of silently passing the ceiling check', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    // `Number('abc') > remaining` is false, so this used to sail straight past
    // the ceiling check and into a transfer.
    await expect(orch.payFromBuffer(deal.id, 'mission-nan', INSPECTOR_WALLET, 'abc'))
      .rejects.toThrow(/positive number/i);
    await expect(orch.payFromBuffer(deal.id, 'mission-neg', INSPECTOR_WALLET, '-10'))
      .rejects.toThrow(/positive number/i);
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });
});

describe('returning unused buffer to the buyer at completion — pooled deals (closeEscrow)', () => {
  it('transfers exactly the unused remainder to the buyer', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '35' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.closeEscrow(deal.id);

    expect(result).toEqual({ txHash: 'tx-transfer', amount: '65.0000000' });
    expect(mockTransferToContract).toHaveBeenCalledWith(
      'SAC_USDC', BUFFER_KP.publicKey(), expect.anything(), BUYER_WALLET, '65.0000000',
    );
  });

  it('sweeps nothing (and transfers nothing) once the buffer is fully used', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '100' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.closeEscrow(deal.id);

    expect(result).toBeNull();
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('degrades gracefully (no negative transfer) if bufferUsed ever overshoots bufferAmount', async () => {
    // Defensive case: should never happen once payFromBuffer's ceiling check
    // is in place, but the close must not attempt a negative-amount
    // transfer if it somehow does.
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '140' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.closeEscrow(deal.id);

    expect(result).toBeNull();
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('sweeps the USDC-converted remainder for a cross-currency deal, matching what was actually collected', async () => {
    const deal = baseDeal({ fundingCurrency: 'EURC', bufferAmount: '100', bufferUsed: '55' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.closeEscrow(deal.id);

    // ceiling in USDC = 100 * 1.10 = 110; used 55 (already USDC, inspector
    // fees are always USDC) -> remaining 55
    expect(result).toEqual({ txHash: 'tx-transfer', amount: '55.0000000' });
  });
});

// ---------------------------------------------------------------------------
// The buffer held BY THE CONTRACT (bufferLocation = 'ESCROW').
//
// Deals above keep bufferLocation undefined, i.e. the 'POOLED' default, and
// must go on behaving exactly as they did: their escrow instances were built
// with buffer_total = 0, so any contract-side buffer call would panic. That
// split is the whole reason the marker exists, so it is asserted here rather
// than assumed.
// ---------------------------------------------------------------------------
function escrowDeal(overrides: Record<string, any> = {}) {
  return baseDeal({ bufferLocation: 'ESCROW', ...overrides });
}

describe('provisioning a deal whose buffer lives in the contract', () => {
  it('passes the real buffer and fee to the constructor and marks the deal ESCROW', async () => {
    // Pre-provisioning: no contract yet. Leaving escrowContractId set here made
    // the fixture describe a state that cannot exist, which the idempotency
    // guard then correctly refused to provision.
    const deal = escrowDeal({ bufferLocation: 'POOLED', escrowContractId: null });
    const repo = fakeRepo(deal);

    await new ReleaseOrchestrator(repo).provisionEscrow(deal.id);

    expect(mockDeployEscrowInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        totalDecimal: '1000.0000000',
        bufferTotalDecimal: '100.0000000',
        platformFeeDecimal: '20.0000000',
        // The three parties to the trade. Any two move funds, so buyer and
        // seller can settle without SettlX and SettlX can unlock a stalled
        // deal — neither of which works if the platform holds two of three.
        signers: [BUYER_WALLET, SELLER_WALLET, SETTLX_KP.publicKey()],
        threshold: 2,
      }),
    );
    const deployed = mockDeployEscrowInstance.mock.calls[0][0] as any;
    expect(deployed.signers).not.toContain(DELUBAC_KP.publicKey());
    expect(deployed.signers).not.toContain(ARBITRATION_KP.publicKey());
    // The marker is written in the same call as the contract id — a deal
    // recorded as ESCROW against a buffer_total = 0 contract would panic on its
    // first ancillary payment.
    expect((repo as any).setEscrowContract).toHaveBeenCalledWith(
      deal.id, 'CONTRACT_NEW', expect.any(Number), 'ESCROW',
    );
  });

  it('refuses a deal whose platform fee is larger than its buffer, before any money moves', async () => {
    // The fee is drawn FROM the buffer, so this deal could never be closed:
    // the fee payment would panic and the surplus refund would never run.
    const deal = escrowDeal({ bufferLocation: 'POOLED', escrowContractId: null, bufferAmount: '10', feeAmount: '20' });

    await expect(new ReleaseOrchestrator(fakeRepo(deal)).provisionEscrow(deal.id))
      .rejects.toThrow(/exceeds the ancillary buffer/i);
    expect(mockDeployEscrowInstance).not.toHaveBeenCalled();
  });

  it('converts both figures to the payout currency for a cross-currency deal', async () => {
    const deal = escrowDeal({ bufferLocation: 'POOLED', escrowContractId: null, fundingCurrency: 'EURC', payoutCurrency: 'USDC' });

    await new ReleaseOrchestrator(fakeRepo(deal)).provisionEscrow(deal.id);

    // The contract holds USDC, so a EURC-denominated buffer/fee convert at the
    // same rate the invoice does: 100 * 1.10 and 20 * 1.10.
    expect(mockDeployEscrowInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        bufferTotalDecimal: '110.0000000',
        platformFeeDecimal: '22.0000000',
      }),
    );
  });
});

describe('funding a deal whose buffer lives in the contract', () => {
  it('mints invoice + buffer together into the contract and collects no fee', async () => {
    const deal = escrowDeal();
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.fundEscrow(deal.id);

    expect(mockMintToContract).toHaveBeenCalledWith('SAC_USDC', 'CONTRACT123', '1100.0000000');
    expect(mockMintToContract).toHaveBeenCalledTimes(1);
    // Nothing is minted to FEE_ACCOUNT or BUFFER_ACCOUNT any more: the fee now
    // comes out of the escrowed buffer at completion, which is what makes
    // "litigation accepted -> everything back to the buyer" true of it too.
    expect(mockMintToAccount).not.toHaveBeenCalled();
    expect(result.feeCollected).toBe('0');
  });

  it('still funds the pooled account for a deal provisioned before the switchover', async () => {
    const deal = baseDeal(); // bufferLocation defaults to POOLED
    await new ReleaseOrchestrator(fakeRepo(deal)).fundEscrow(deal.id);

    expect(mockMintToContract).toHaveBeenCalledWith('SAC_USDC', 'CONTRACT123', '1000');
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', BUFFER_KP.publicKey(), '100.0000000');
  });
});

describe('paying a third party out of a contract-held buffer', () => {
  it('goes through pay_third_party with the buyer authorising, not the pooled account', async () => {
    const deal = escrowDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const { txHash } = await orch.payFromBuffer(deal.id, 'mission-1', INSPECTOR_WALLET, '50');

    expect(txHash).toBe('tx-third-party');
    expect(mockPayThirdParty).toHaveBeenCalledWith(
      'CONTRACT123',
      expect.any(Array),
      // Custodial buyer wallet: the authorising ADDRESS is the buyer's, the
      // signing KEY is the platform's.
      { address: BUYER_WALLET, signer: expect.anything() },
      INSPECTOR_WALLET,
      '50.0000000',
      expect.any(Number),
    );
    expect(mockTransferToContract).not.toHaveBeenCalled();
    expect(deal.bufferUsed).toBe('50.0000000');
  });

  it('reuses one payout ref per reservation so a resubmission cannot pay twice', async () => {
    const deal = escrowDeal({ bufferAmount: '100' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await orch.payFromBuffer(deal.id, 'mission-a', INSPECTOR_WALLET, '10');
    await orch.payFromBuffer(deal.id, 'mission-b', INSPECTOR_WALLET, '10');

    const refs = mockPayThirdParty.mock.calls.map((c: any[]) => c[5]);
    expect(new Set(refs).size).toBe(2); // distinct payouts get distinct refs
    expect(refs.every((r: any) => Number.isInteger(r))).toBe(true);
  });

  it('caps third-party spend at the buffer NET of the platform fee', async () => {
    // buffer 100, fee 20 -> third parties may draw at most 80. Without this the
    // fee could be starved and the escrow would never close.
    const deal = escrowDeal({ bufferAmount: '100', feeAmount: '20', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await orch.payFromBuffer(deal.id, 'mission-ok', INSPECTOR_WALLET, '80');
    await expect(orch.payFromBuffer(deal.id, 'mission-too-much', INSPECTOR_WALLET, '0.0000001'))
      .rejects.toThrow(/insufficient buffer/i);
  });
});

describe('closing a deal whose buffer lives in the contract', () => {
  it('pays the platform fee out of the buffer, then returns the rest to the buyer', async () => {
    const deal = escrowDeal({ bufferAmount: '100', feeAmount: '20', bufferUsed: '30' });
    mockTokenBalance.mockResolvedValueOnce(500_000_000n as never); // 50.0000000 left
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.closeEscrow(deal.id);

    expect(mockPayPlatformFee).toHaveBeenCalledWith(
      'CONTRACT123', expect.any(Array), '20.0000000', expect.any(Number),
    );
    expect(mockRefundEarly).toHaveBeenCalledWith('CONTRACT123', expect.any(Array));
    expect(result).toEqual({
      txHash: 'tx-refund', amount: '50.0000000',
      feeTxHash: 'tx-platform-fee', feePaid: '20.0000000',
    });
    // The fee is a buffer draw and is accounted for as one.
    expect(deal.bufferUsed).toBe('50.0000000');
  });

  it('does not close the escrow if the fee payment fails, and keeps the reservation', async () => {
    const deal = escrowDeal({ bufferAmount: '100', feeAmount: '20' });
    const repo = fakeRepo(deal);
    mockPayPlatformFee.mockRejectedValueOnce(new Error('rpc timeout') as never);

    await expect(new ReleaseOrchestrator(repo).closeEscrow(deal.id)).rejects.toThrow(/rpc timeout/i);

    // Closing anyway would refund the fee to the buyer while the fee payment
    // may in fact have landed.
    expect(mockRefundEarly).not.toHaveBeenCalled();
    expect((repo as any).markBufferSpendUnconfirmed).toHaveBeenCalled();
    expect(deal.bufferUsed).toBe('20.0000000');
  });

  it('still closes a zero-fee deal', async () => {
    const deal = escrowDeal({ feeAmount: '0' });
    mockTokenBalance.mockResolvedValueOnce(0n as never);

    const result = await new ReleaseOrchestrator(fakeRepo(deal)).closeEscrow(deal.id);

    expect(mockPayPlatformFee).not.toHaveBeenCalled();
    expect(mockRefundEarly).toHaveBeenCalled();
    expect(result).toMatchObject({ txHash: 'tx-refund', amount: '0.0000000' });
  });
});

describe('detecting that every milestone has been released', () => {
  function milestoneRepo(deal: Record<string, any>) {
    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [
      { id: 'm1', seq: 1, pct: 50 },
      { id: 'm2', seq: 2, pct: 50 },
    ]);
    return repo as DealRepository;
  }

  // Regression guard. This used to read `isSettled`, which was equivalent under
  // v1 because releasing all of Total auto-settled the contract. v2 does not
  // auto-settle — settling would strand the unspent buffer — so `isSettled`
  // stays false after the final tranche. Left unchanged, the caller's
  // completion branch would never fire: the deal would never be marked
  // COMPLETED and the buyer's surplus would never come back.
  it('reports allReleased from released >= total, not from the settled flag', async () => {
    const deal = escrowDeal();
    mockIsSettled.mockResolvedValue(false as never);
    mockReleasedStroops.mockResolvedValueOnce(10_000_000_000n as never); // 1000
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);    // 1000

    const { allReleased } = await new ReleaseOrchestrator(milestoneRepo(deal)).releaseMilestone(deal.id, 'm2');

    expect(allReleased).toBe(true);
  });

  it('reports allReleased false while tranches remain', async () => {
    const deal = escrowDeal();
    mockReleasedStroops.mockResolvedValueOnce(5_000_000_000n as never);  // 500
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);    // 1000

    const { allReleased } = await new ReleaseOrchestrator(milestoneRepo(deal)).releaseMilestone(deal.id, 'm1');

    expect(allReleased).toBe(false);
  });
});

describe('end-to-end buffer lifecycle for a single deal', () => {
  it('fund -> two inspector payments -> sweep accounts for every unit exactly once', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    // 1) funding collects the buffer into the pool
    await orch.fundEscrow(deal.id);
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', BUFFER_KP.publicKey(), '100.0000000');

    // 2) two milestones each incur an inspector fee, drawn from the buffer.
    // The debit is now persisted by the reservation inside payFromBuffer, so
    // the test no longer has to hand-mutate bufferUsed to stand in for a
    // caller-side write — that gap between transfer and write WAS the bug.
    await orch.payFromBuffer(deal.id, 'mission-1', INSPECTOR_WALLET, '30');
    expect(deal.bufferUsed).toBe('30.0000000');
    await orch.payFromBuffer(deal.id, 'mission-2', INSPECTOR_WALLET, '25');
    expect(deal.bufferUsed).toBe('55.0000000');

    // 3) a third payment that would blow the remaining 45 is rejected outright
    await expect(orch.payFromBuffer(deal.id, 'mission-3', INSPECTOR_WALLET, '46'))
      .rejects.toThrow(/insufficient buffer/i);

    // 4) at completion, exactly the untouched remainder (100 - 55 = 45) goes to the buyer
    const swept = await orch.closeEscrow(deal.id);
    expect(swept).toEqual({ txHash: 'tx-transfer', amount: '45.0000000' });
  });
});

// ---------------------------------------------------------------------------
// Per-deal addresses (Confidentiality-Spec §R10).
//
// One address reused across every deal makes a trading house's whole book
// readable on the public ledger. Payouts therefore land in per-deal addresses —
// and the withdrawal path is where that either holds or quietly unravels.
// ---------------------------------------------------------------------------
describe('withdrawing across a party\'s per-deal addresses', () => {
  const DEST = 'GEXTERNAL_DESTINATION';
  const A = 'GADDR_ACCOUNT';
  const B = 'GADDR_DEAL_1';
  const C = 'GADDR_DEAL_2';

  function walletRepo(wallets: Array<{ publicKey: string; dealId: string | null }>): DealRepository {
    return {
      walletsForUser: jest.fn(async () => wallets),
      walletForUser: jest.fn(async () => wallets[0]?.publicKey),
    } as unknown as DealRepository;
  }

  function balances(map: Record<string, string>) {
    mockTokenBalance.mockImplementation(
      (async (_sac: string, who: string) => BigInt(Math.round(Number(map[who] ?? '0') * 1e7))) as any,
    );
  }

  it('pays each source in its OWN transaction, never linking the addresses', async () => {
    // A single transaction with several source accounts would put every one of
    // this party's per-deal addresses into one graph — exactly as linkable as
    // the shared wallet the per-deal scheme replaced.
    balances({ [A]: '10', [B]: '40', [C]: '100' });
    const orch = new ReleaseOrchestrator(walletRepo([
      { publicKey: A, dealId: null }, { publicKey: B, dealId: 'd1' }, { publicKey: C, dealId: 'd2' },
    ]));

    const r = await orch.withdraw('user-1', DEST, 'USDC', '60');

    expect(r.legs.map((l) => [l.from, l.amount])).toEqual([
      [A, '10.0000000'], [B, '40.0000000'], [C, '10.0000000'],
    ]);
    // One classic submission per source address.
    expect(fakeHorizonServer.submitTransaction).toHaveBeenCalledTimes(3);
  });

  it('does not sweep balances into one wallet first', async () => {
    // A consolidating transfer is the obvious implementation and undoes the
    // whole point: it links every per-deal address to the account wallet.
    balances({ [A]: '0', [B]: '50' });
    const orch = new ReleaseOrchestrator(walletRepo([
      { publicKey: A, dealId: null }, { publicKey: B, dealId: 'd1' },
    ]));

    const r = await orch.withdraw('user-1', DEST, 'USDC', '50');

    expect(r.legs).toEqual([{ from: B, amount: '50.0000000', txHash: 'tx-classic' }]);
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('reports the shortfall rather than paying out part of it silently', async () => {
    balances({ [A]: '5', [B]: '5' });
    const orch = new ReleaseOrchestrator(walletRepo([
      { publicKey: A, dealId: null }, { publicKey: B, dealId: 'd1' },
    ]));

    await expect(orch.withdraw('user-1', DEST, 'USDC', '100'))
      .rejects.toThrow(/insufficient USDC balance: 90\.0000000 short/);
  });

  it('still looks exactly like the old single-address withdrawal when there is one address', async () => {
    balances({ [A]: '500' });
    const orch = new ReleaseOrchestrator(walletRepo([{ publicKey: A, dealId: null }]));

    const r = await orch.withdraw('user-1', DEST, 'USDC', '120');

    expect(r).toMatchObject({ txHash: 'tx-classic', from: A, to: DEST, asset: 'USDC', amount: '120' });
    expect(fakeHorizonServer.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it('skips empty addresses instead of submitting zero-amount payments', async () => {
    balances({ [A]: '0', [B]: '0', [C]: '25' });
    const orch = new ReleaseOrchestrator(walletRepo([
      { publicKey: A, dealId: null }, { publicKey: B, dealId: 'd1' }, { publicKey: C, dealId: 'd2' },
    ]));

    await orch.withdraw('user-1', DEST, 'USDC', '25');
    expect(fakeHorizonServer.submitTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('provisioning is idempotent', () => {
  // Reachable in production: finalise/cosign provisions and then does more
  // work, so a later failure leaves the proposal un-executed with the contract
  // already deployed — and the obvious recovery, co-signing again, comes back
  // through provisionEscrow. Deploying a second contract would strand the
  // first (which may hold funds, and is the one the buyer's deposit
  // certificate names) and repoint the database at an empty one.
  it('returns the existing contract instead of deploying a second one', async () => {
    const deal = baseDeal({ escrowContractId: 'CONTRACT_ALREADY_THERE', timelockWindowSecs: 1234 });
    const repo = fakeRepo(deal);

    const r = await new ReleaseOrchestrator(repo).provisionEscrow(deal.id);

    expect(r).toEqual({ contractId: 'CONTRACT_ALREADY_THERE', timelockWindowSecs: 1234 });
    expect(mockDeployEscrowInstance).not.toHaveBeenCalled();
    // And must not rewrite the marker: the existing contract's construction is
    // what buffer_location describes.
    expect((repo as any).setEscrowContract).not.toHaveBeenCalled();
  });

  it('still deploys when the deal has no contract yet', async () => {
    const deal = baseDeal({ escrowContractId: null, bufferLocation: 'POOLED' });
    await new ReleaseOrchestrator(fakeRepo(deal)).provisionEscrow(deal.id);
    expect(mockDeployEscrowInstance).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The escrow is 2-of-3 between buyer, seller and SettlX. The pair that SIGNS
// on chain must be the pair that APPROVED in the platform — otherwise the
// threshold is satisfied by parties who never agreed, and "any two of three"
// is decoration.
// ---------------------------------------------------------------------------
describe('the approvers who agreed are the ones who sign', () => {
  const addrs = (calls: any[], i = 1) => (calls[0][i] as Array<{ address: string }>).map((a) => a.address);

  it('signs with buyer and seller when they settled between themselves', async () => {
    const deal = escrowDeal();
    const orch = new ReleaseOrchestrator(fakeRepo(deal));
    mockReleasedStroops.mockResolvedValueOnce(0n as never);
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);

    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [{ id: 'm1', seq: 1, pct: 100 }]);
    await new ReleaseOrchestrator(repo).releaseMilestone(deal.id, 'm1', ['BUYER', 'SELLER']);

    // SettlX is not on the critical path for a cooperative settlement.
    expect(addrs(mockReleaseTranche.mock.calls)).toEqual([BUYER_WALLET, SELLER_WALLET]);
    expect(addrs(mockReleaseTranche.mock.calls)).not.toContain(SETTLX_KP.publicKey());
  });

  it('signs with SettlX and the seller when SettlX unlocks a stalled buyer', async () => {
    const deal = escrowDeal();
    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [{ id: 'm1', seq: 1, pct: 100 }]);
    mockReleasedStroops.mockResolvedValueOnce(0n as never);
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);

    await new ReleaseOrchestrator(repo).releaseMilestone(deal.id, 'm1', ['SETTLX', 'SELLER']);

    expect(addrs(mockReleaseTranche.mock.calls)).toEqual([SETTLX_KP.publicKey(), SELLER_WALLET]);
  });

  // Buyer and seller wallets are custodial, so PLATFORM_SIGNER signs for those
  // addresses while the authorising address stays theirs. The separation is
  // structural, not cryptographic, until wallets are non-custodial — worth
  // pinning so nobody later reads it as three independent keys.
  it('authorises party addresses with the platform signing key', async () => {
    const deal = escrowDeal();
    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [{ id: 'm1', seq: 1, pct: 100 }]);
    mockReleasedStroops.mockResolvedValueOnce(0n as never);
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);

    await new ReleaseOrchestrator(repo).releaseMilestone(deal.id, 'm1', ['BUYER', 'SELLER']);

    const signers = mockReleaseTranche.mock.calls[0][1] as Array<{ address: string; key: any }>;
    for (const s of signers) expect(s.key).toBeDefined();
    expect(signers.map((s) => s.address)).toEqual([BUYER_WALLET, SELLER_WALLET]);
  });

  // Escrows deployed before the signer set changed list SettlX, Delubac and an
  // arbitration key, fixed at deployment. Their buyer and seller cannot satisfy
  // the threshold at all, so signing with them would fail — read the contract
  // rather than assume the current model.
  it('falls back to the platform keys on a legacy escrow', async () => {
    mockEscrowSigners.mockResolvedValue(
      [SETTLX_KP.publicKey(), DELUBAC_KP.publicKey(), ARBITRATION_KP.publicKey()] as never,
    );
    const deal = escrowDeal();
    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [{ id: 'm1', seq: 1, pct: 100 }]);
    mockReleasedStroops.mockResolvedValueOnce(0n as never);
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);

    await new ReleaseOrchestrator(repo).releaseMilestone(deal.id, 'm1', ['BUYER', 'SELLER']);

    expect(addrs(mockReleaseTranche.mock.calls)).toEqual([SETTLX_KP.publicKey(), ARBITRATION_KP.publicKey()]);
  });

  it('falls back to buyer + SettlX when the approver labels are unrecognised', async () => {
    // An older proposal may carry labels this mapping does not know. Refusing
    // to release money the parties already agreed to release is the worse
    // failure, so it proceeds rather than throwing.
    const deal = escrowDeal();
    const repo = fakeRepo(deal) as any;
    repo.listMilestones = jest.fn(async () => [{ id: 'm1', seq: 1, pct: 100 }]);
    mockReleasedStroops.mockResolvedValueOnce(0n as never);
    mockTotalStroops.mockResolvedValueOnce(10_000_000_000n as never);

    await new ReleaseOrchestrator(repo).releaseMilestone(deal.id, 'm1', ['DELUBAC', 'MYSTERY']);

    expect(addrs(mockReleaseTranche.mock.calls)).toEqual([BUYER_WALLET, SETTLX_KP.publicKey()]);
  });
});

describe('the SecureX treasury overview', () => {
  it('counts only the deals whose escrow is in the USDC mirror it sums: a fiat deal\'s is in its currency\'s token, a BTC deal\'s in mBTC', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const service = require('./securex.service');
    const spy = jest.spyOn(service, 'securex').mockReturnValue({
      escrow: '0xESCROW',
      sx: { tokenBalance: jest.fn(async () => 2_500_000n), tokenDecimals: jest.fn(async () => 6) },
    } as never);
    try {
      const repo = {
        list: jest.fn(async () => ({
          items: [
            { id: 'crypto', rail: 'CRYPTO', escrowContractId: '0x01' },
            { id: 'private', rail: null, escrowContractId: '0x02' },
            { id: 'fiat', rail: 'FIAT', currency: 'EUR', escrowContractId: '0x03' },
            { id: 'btc', rail: 'CRYPTO', currency: 'BTC', escrowContractId: '0x04' },
            { id: 'unfunded', rail: 'CRYPTO', escrowContractId: null },
          ],
        })),
      } as unknown as DealRepository;
      const view = await (new ReleaseOrchestrator(repo) as any).securexTreasuryOverview();
      expect(view.escrowTvl.USDC).toBe('2.5000000');
      expect(view.activeDealCount).toBe(2);
      // The rail is off here: the BTC deal is told apart, its amount unknown, never zero and never in the dollars.
      expect(view.btc).toEqual({ escrowTvl: null, activeDealCount: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  describe('with a Bitcoin rail', () => {
    const MBTC = '0x' + 'b7'.repeat(20);
    const overview = async (items: unknown[], mbtc: () => Promise<bigint>, mirror: string | null = MBTC) => {
      /* eslint-disable @typescript-eslint/no-var-requires */
      const asked: string[] = [];
      const spies = [
        jest.spyOn(require('./securex.service'), 'securex').mockReturnValue({
          escrow: '0xESCROW',
          sx: { tokenBalance: async () => 2_500_000n, tokenDecimals: async () => 6, withToken: (t: string) => { asked.push(t); return { tokenBalance: mbtc }; } },
        } as never),
        jest.spyOn(require('./rails/rail-of'), 'runningBtcMirror').mockReturnValue(mirror as never),
      ];
      try {
        const repo = { list: jest.fn(async () => ({ items })) } as unknown as DealRepository;
        return { view: await (new ReleaseOrchestrator(repo) as any).securexTreasuryOverview(), asked };
      } finally { for (const s of spies) s.mockRestore(); }
    };
    const usd = { id: 'usd', rail: 'CRYPTO', escrowContractId: '0x01' };
    const btc = { id: 'btc', rail: 'CRYPTO', currency: 'BTC', escrowContractId: '0x04' };

    it('gives the mBTC in the escrow and its deals beside the dollars, to the unit', async () => {
      const { view, asked } = await overview([usd, btc], async () => 135_801n);
      expect(view).toMatchObject({ escrowTvl: { USDC: '2.5000000' }, activeDealCount: 1, btc: { escrowTvl: '0.135801', activeDealCount: 1 } });
      expect(asked).toEqual([MBTC]);
    });
    it('still answers the dollars when mBTC cannot be read', async () => {
      const { view } = await overview([usd, btc], async () => { throw new Error('rpc down'); });
      expect(view).toMatchObject({ escrowTvl: { USDC: '2.5000000' }, btc: { escrowTvl: null, activeDealCount: 1 } });
    });
    it('says nothing of BTC on a deployment with no Bitcoin rail and no BTC deal', async () => {
      const { view } = await overview([usd], async () => 0n, null);
      expect(view).not.toHaveProperty('btc');
    });
  });
});
