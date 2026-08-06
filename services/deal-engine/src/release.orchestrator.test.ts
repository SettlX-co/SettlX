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

jest.mock('@settlx/settlement', () => ({
  __esModule: true,
  deployEscrowInstance: jest.fn(),
  mintToContract: (...a: any[]) => mockMintToContract(...a),
  transferToContract: (...a: any[]) => mockTransferToContract(...a),
  releaseTranche: jest.fn(),
  refundTimelock: jest.fn(),
  refundEarly: jest.fn(),
  isSettled: (...a: any[]) => mockIsSettled(...a),
  tokenBalance: (...a: any[]) => mockTokenBalance(...a),
  ensureTrustline: (...a: any[]) => mockEnsureTrustline(...a),
  sacFor: (currency: string) => `SAC_${currency}`,
  sponsorKeypair: jest.fn(),
  issuerKeypair: jest.fn(),
  toI128Stroops: jest.fn(),
  fromI128Stroops: (v: bigint) => (Number(v) / 1e7).toFixed(7),
  platformFeeBalances: jest.fn(),
  escrowDeadline: jest.fn(),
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
});

// Minimal fake repo: only the methods release.orchestrator.ts actually calls
// for the paths under test. Cast to DealRepository so the orchestrator's
// constructor is happy without dragging in a real Postgres connection.
function fakeRepo(deal: Record<string, any>): DealRepository {
  return {
    get: jest.fn(async (id: string) => (id === deal.id ? deal : undefined)),
    walletForUser: jest.fn(async (userId: string) => {
      if (userId === deal.buyerId) return BUYER_WALLET;
      if (userId === deal.sellerId) return SELLER_WALLET;
      throw new Error(`no wallet stub for ${userId}`);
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
  it('transfers from the pooled buffer account, not a fresh mint, when within budget', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '30' }); // 70 remaining
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const { txHash } = await orch.payFromBuffer(deal.id, INSPECTOR_WALLET, '50');

    expect(txHash).toBe('tx-transfer');
    expect(mockTransferToContract).toHaveBeenCalledWith(
      'SAC_USDC', BUFFER_KP.publicKey(), expect.anything(), INSPECTOR_WALLET, '50',
    );
    // must NOT have minted fresh funds for the inspector
    expect(mockMintToAccount).not.toHaveBeenCalled();
  });

  it('rejects a payment that would exceed THIS deal\'s remaining buffer', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '80' }); // 20 remaining
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    await expect(orch.payFromBuffer(deal.id, INSPECTOR_WALLET, '50')).rejects.toThrow(/insufficient buffer/i);
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('never lets one deal dip into the shared pool beyond its own slice, even mid-range', async () => {
    // Exactly at the ceiling must succeed; one stroop over must not.
    const atCeiling = baseDeal({ id: 'deal-at', bufferAmount: '100', bufferUsed: '0' });
    const overCeiling = baseDeal({ id: 'deal-over', bufferAmount: '100', bufferUsed: '0' });

    await new ReleaseOrchestrator(fakeRepo(atCeiling)).payFromBuffer(atCeiling.id, INSPECTOR_WALLET, '100');
    expect(mockTransferToContract).toHaveBeenCalledTimes(1);

    await expect(
      new ReleaseOrchestrator(fakeRepo(overCeiling)).payFromBuffer(overCeiling.id, INSPECTOR_WALLET, '100.0000001'),
    ).rejects.toThrow(/insufficient buffer/i);
  });
});

describe('returning unused buffer to the buyer at completion (sweepBuffer)', () => {
  it('transfers exactly the unused remainder to the buyer', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '35' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.sweepBuffer(deal.id);

    expect(result).toEqual({ txHash: 'tx-transfer', amount: '65.0000000' });
    expect(mockTransferToContract).toHaveBeenCalledWith(
      'SAC_USDC', BUFFER_KP.publicKey(), expect.anything(), BUYER_WALLET, '65.0000000',
    );
  });

  it('sweeps nothing (and transfers nothing) once the buffer is fully used', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '100' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.sweepBuffer(deal.id);

    expect(result).toBeNull();
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('degrades gracefully (no negative transfer) if bufferUsed ever overshoots bufferAmount', async () => {
    // Defensive case: should never happen once payFromBuffer's ceiling check
    // is in place, but sweepBuffer must not attempt a negative-amount
    // transfer if it somehow does.
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '140' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.sweepBuffer(deal.id);

    expect(result).toBeNull();
    expect(mockTransferToContract).not.toHaveBeenCalled();
  });

  it('sweeps the USDC-converted remainder for a cross-currency deal, matching what was actually collected', async () => {
    const deal = baseDeal({ fundingCurrency: 'EURC', bufferAmount: '100', bufferUsed: '55' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    const result = await orch.sweepBuffer(deal.id);

    // ceiling in USDC = 100 * 1.10 = 110; used 55 (already USDC, inspector
    // fees are always USDC) -> remaining 55
    expect(result).toEqual({ txHash: 'tx-transfer', amount: '55.0000000' });
  });
});

describe('end-to-end buffer lifecycle for a single deal', () => {
  it('fund -> two inspector payments -> sweep accounts for every unit exactly once', async () => {
    const deal = baseDeal({ bufferAmount: '100', bufferUsed: '0' });
    const orch = new ReleaseOrchestrator(fakeRepo(deal));

    // 1) funding collects the buffer into the pool
    await orch.fundEscrow(deal.id);
    expect(mockMintToAccount).toHaveBeenCalledWith('SAC_USDC', BUFFER_KP.publicKey(), '100.0000000');

    // 2) two milestones each incur an inspector fee, drawn from the buffer
    await orch.payFromBuffer(deal.id, INSPECTOR_WALLET, '30');
    deal.bufferUsed = '30'; // mirrors what server.ts's addBufferUsage would persist
    await orch.payFromBuffer(deal.id, INSPECTOR_WALLET, '25');
    deal.bufferUsed = '55';

    // 3) a third payment that would blow the remaining 45 is rejected outright
    await expect(orch.payFromBuffer(deal.id, INSPECTOR_WALLET, '46')).rejects.toThrow(/insufficient buffer/i);

    // 4) at completion, exactly the untouched remainder (100 - 55 = 45) goes to the buyer
    const swept = await orch.sweepBuffer(deal.id);
    expect(swept).toEqual({ txHash: 'tx-transfer', amount: '45.0000000' });
  });
});
