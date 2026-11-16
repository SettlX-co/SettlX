import { ChargeFailure } from './order-machine';
import { CHARGE_TIMEOUT_MS, classifyChargeError, securexFund, type SecurexFundDeps, type StoredSignature } from './securex-fund';

const ESCROW_ID = '0x' + 'ab'.repeat(32);
const sig = (amount: string): StoredSignature => ({ signature: '0xsig', meta: { amount } });

/** A fund over fakes: fee 150.00 accepted, the buyer's signature over 150 in a six-decimal token, a charge that lands. */
function harness(over: Partial<SecurexFundDeps> = {}) {
  const calls: { chargeBuffer: unknown[][]; nonceUsed: unknown[][]; paidWith: StoredSignature[] } = { chargeBuffer: [], nonceUsed: [], paidWith: [] };
  const deps: SecurexFundDeps = {
    decimals: 6,
    escrowDealId: ESCROW_ID,
    sx: {
      readDeal: async () => ({ buffer: 1_000_000_000n, bufferSpent: 250_000_000n } as any),
      nonceUsed: async (...a: unknown[]) => { calls.nonceUsed.push(a); return false; },
      chargeBuffer: async (...a: unknown[]) => { calls.chargeBuffer.push(a); return { txHash: '0xcharged' }; },
    } as any,
    acceptedFee: async () => '150.00',
    buyerSignature: async () => sig('150000000'),
    // As the settlement does: the last step hands the transaction to the client.
    pay: async (_seq, _slot, s, client) => {
      calls.paidWith.push(s);
      return client.chargeBuffer(ESCROW_ID, '0xplatform', BigInt(s.meta.amount), 1000n, ['0xa', '0xb']);
    },
    chain: { getTransactionReceipt: async () => null, getTransaction: async () => null } as any,
    ...over,
  };
  return { fund: securexFund(deps), calls };
}

async function failure(p: Promise<unknown>): Promise<ChargeFailure> {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(ChargeFailure);
  return e as ChargeFailure;
}

describe('the guaranty fund on SecureX', () => {
  it('holds the buffer less what was spent', async () => {
    expect(await harness().fund.remaining()).toBe(750_000_000n);
  });

  it('pays the accepted fee with the signature it checked', async () => {
    const { fund, calls } = harness();
    expect(await fund.charge(2, 1)).toEqual({ txHash: '0xcharged' });
    expect(calls.paidWith).toEqual([sig('150000000')]);
    expect(calls.chargeBuffer[0][2]).toBe(150_000_000n);
  });

  it('refuses, unsent, a kept signature over another amount than the accepted fee', async () => {
    const { fund, calls } = harness({ buyerSignature: async () => sig('200000000') });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('not-sent');
    expect(f.message).toMatch(/another amount/);
    expect(calls.paidWith).toEqual([]);
  });

  it('refuses, unsent, a signature with no readable amount', async () => {
    const { fund } = harness({ buyerSignature: async () => sig('one hundred') });
    expect((await failure(fund.charge(2, 0))).kind).toBe('not-sent');
  });

  it('refuses, unsent, with no accepted fee, no buyer signature or no escrow', async () => {
    expect((await failure(harness({ acceptedFee: async () => null }).fund.charge(2, 0))).kind).toBe('not-sent');
    expect((await failure(harness({ buyerSignature: async () => null }).fund.charge(2, 0))).kind).toBe('not-sent');
    expect((await failure(harness({ escrowDealId: null }).fund.charge(2, 0))).kind).toBe('not-sent');
  });

  it('calls a throw before the hand-off not sent (a missing quorum, an amount of zero)', async () => {
    const { fund } = harness({ pay: async () => { throw new Error('charge-2 needs two signatures, has 1'); } });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('not-sent');
    expect(f.txHash).toBeUndefined();
  });

  it('calls a mined revert reverted, with its hash', async () => {
    const reverted = Object.assign(new Error('transaction reverted: 0xdead'), {
      code: 'CALL_EXCEPTION', receipt: { status: 0, hash: '0xdead' }, txHash: '0xdead',
    });
    const { fund } = harness({ sx: { chargeBuffer: async () => { throw reverted; } } as any });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('reverted');
    expect(f.txHash).toBe('0xdead');
  });

  it('calls a receipt timeout after the hand-off unknown, with the hash the client knew', async () => {
    const lost = Object.assign(new Error('no receipt for 0xbeef within 150000ms'), { txHash: '0xbeef' });
    const { fund } = harness({ sx: { chargeBuffer: async () => { throw lost; } } as any });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('unknown');
    expect(f.txHash).toBe('0xbeef');
  });

  it('calls a send the node errored on unknown, with no hash', async () => {
    const { fund } = harness({ sx: { chargeBuffer: async () => { throw new Error('socket hang up'); } } as any });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('unknown');
    expect(f.txHash).toBeUndefined();
  });

  it('gives up waiting well inside the settle horizon, as unknown, even before the hand-off', async () => {
    expect(CHARGE_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60 * 1000);
    let late: (v: { txHash: string }) => void = () => undefined;
    const { fund } = harness({ timeoutMs: 20, pay: () => new Promise((r) => { late = r; }) });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('unknown');
    late({ txHash: '0xlate' });
  });

  it("asks the escrow whether the charge's nonce, by milestone and slot, is used", async () => {
    const { fund, calls } = harness();
    expect(await fund.chargeExecuted(3, 2)).toBe(false);
    expect(calls.nonceUsed).toEqual([[ESCROW_ID, 1203n]]);
    expect(await harness({ escrowDealId: null }).fund.chargeExecuted(3, 2)).toBe(false);
  });

  it('tells a mined, a reverted, a pending and an unknown transaction apart', async () => {
    const chain = (receipt: unknown, tx: unknown) => ({ getTransactionReceipt: async () => receipt, getTransaction: async () => tx }) as any;
    expect(await harness({ chain: chain({ status: 1 }, null) }).fund.txState('0x1')).toBe('mined-ok');
    expect(await harness({ chain: chain({ status: 0 }, null) }).fund.txState('0x1')).toBe('mined-reverted');
    expect(await harness({ chain: chain(null, { hash: '0x1' }) }).fund.txState('0x1')).toBe('pending');
    expect(await harness({ chain: chain(null, null) }).fund.txState('0x1')).toBe('unknown-or-dropped');
  });
});

describe('classifyChargeError', () => {
  it('takes the hash from the receipt when the error has none of its own', () => {
    const f = classifyChargeError({ message: 'reverted', receipt: { status: 0, hash: '0xr' } }, true);
    expect([f.kind, f.txHash]).toEqual(['reverted', '0xr']);
  });

  it('never calls anything before the hand-off other than not sent', () => {
    expect(classifyChargeError({ message: 'x', receipt: { status: 0, hash: '0xr' } }, false).kind).toBe('not-sent');
  });
});
