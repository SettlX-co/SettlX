import { ethers } from 'ethers';
import { chargeActionName } from '../securex/actions';
import { SecurexSettlement, type SettlementDeps } from '../securex/settlement';
import { ChargeFailure } from './order-machine';
import {
  CHARGE_TIMEOUT_MS, chargeOverrides, classifyChargeError, feeText, securexFund, type SecurexFundDeps, type StoredSignature,
} from './securex-fund';

const ESCROW_ID = '0x' + 'ab'.repeat(32);
/** The SettlX seat: the address every charge SettlX sends pays (settlement.ts charge, env.platform). */
const SEAT = ethers.getAddress('0x' + 'aa'.repeat(20));
const BUYER = ethers.getAddress('0x' + 'b1'.repeat(20));
const sig = (amount: string): StoredSignature => ({ signature: '0xsig', meta: { amount } });

/** A fund over fakes: fee 150.00 accepted, the buyer's signature over 150 in a six-decimal token, a charge that lands. */
function harness(over: Partial<SecurexFundDeps> = {}) {
  const calls: { chargeBuffer: unknown[][]; nonceUsed: unknown[][]; paidWith: StoredSignature[] } = { chargeBuffer: [], nonceUsed: [], paidWith: [] };
  const deps: SecurexFundDeps = {
    decimals: 6,
    escrowDealId: ESCROW_ID,
    payee: SEAT,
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

  it('gives up waiting well inside the settle horizon', () => {
    expect(CHARGE_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60 * 1000);
  });

  it('never sends a charge it gave up on before the hand-off, and logs what became of it', async () => {
    let resume: () => void = () => undefined;
    const logged: Array<[Record<string, unknown>, string]> = [];
    const { fund, calls } = harness({
      timeoutMs: 20,
      logError: (detail, message) => logged.push([detail, message]),
      // A step before the send stalls (a pool wait, a slow read), then carries on as the settlement would.
      pay: async (_seq, _slot, s, client) => {
        await new Promise<void>((r) => { resume = r; });
        return client.chargeBuffer(ESCROW_ID, '0xplatform', BigInt(s.meta.amount), 1000n, ['0xa', '0xb']);
      },
    });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('not-sent');
    resume();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.chargeBuffer).toEqual([]);
    expect(logged).toEqual([[expect.objectContaining({ seq: 2, slot: 0, err: expect.stringMatching(/given up on/) }), expect.stringMatching(/failed later/)]]);
  });

  it('calls a charge it gave up on after the hand-off unknown, and logs its hash when it is mined later', async () => {
    let land: (v: { txHash: string }) => void = () => undefined;
    const logged: Array<[Record<string, unknown>, string]> = [];
    const { fund, calls } = harness({
      timeoutMs: 20,
      logError: (detail, message) => logged.push([detail, message]),
      sx: { chargeBuffer: (...a: unknown[]) => { calls.chargeBuffer.push(a); return new Promise((r) => { land = r; }); } } as any,
    });
    const f = await failure(fund.charge(2, 0));
    expect(f.kind).toBe('unknown');
    land({ txHash: '0xlate' });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.chargeBuffer).toHaveLength(1);
    expect(logged).toEqual([[expect.objectContaining({ txHash: '0xlate' }), expect.stringMatching(/mined later/)]]);
  });

  it("asks the escrow whether the charge's nonce, by milestone and slot, is used", async () => {
    const { fund, calls } = harness();
    expect(await fund.chargeExecuted(3, 2)).toBe(false);
    expect(calls.nonceUsed).toEqual([[ESCROW_ID, 'ChargeBuffer', 1203n]]);
    expect(await harness({ escrowDealId: null }).fund.chargeExecuted(3, 2)).toBe(false);
  });

  // The escrow keeps each operation's nonces apart: a release relayed with a
  // charge's number spends it in the release domain and moves no fee.
  it("reads a charge's number spent by a release as not charged, asking the charge domain only", async () => {
    const used = new Set([`Release:${1203n}`]);
    const asked: unknown[][] = [];
    const { fund } = harness({
      sx: { nonceUsed: async (...a: unknown[]) => { asked.push(a); return used.has(`${a[1]}:${a[2]}`); } } as any,
    });
    expect(await fund.chargeExecuted(3, 2)).toBe(false);
    expect(asked).toEqual([[ESCROW_ID, 'ChargeBuffer', 1203n]]);
    used.add(`ChargeBuffer:${1203n}`);
    expect(await fund.chargeExecuted(3, 2)).toBe(true);
  });

  it("reads what the slot's charge took from its transaction on the chain, in the fee's two decimals", async () => {
    const asked: unknown[][] = [];
    const sx = (found: unknown) => ({
      chargeOf: async (...a: unknown[]) => { asked.push(a); return found; },
    }) as any;
    const at = (found: unknown) => harness({ sx: sx(found) }).fund;
    expect(await at({ to: SEAT, amount: 450_000_000n, txHash: '0xlate' }).chargedFee(3, 2)).toEqual({ fee: '450.00', txHash: '0xlate' });
    expect(asked).toEqual([[ESCROW_ID, 1203n]]);
    expect(await at({ to: SEAT, amount: 1_234_500_000n, txHash: '0x2' }).chargedFee(1, 0)).toEqual({ fee: '1234.50', txHash: '0x2' });
    // Not a whole number of cents: stated without rounding it cannot be, so it is not stated.
    expect(await at({ to: SEAT, amount: 450_001_000n, txHash: '0x3' }).chargedFee(1, 0)).toBeNull();
    expect(await at(null).chargedFee(1, 0)).toBeNull();
    expect(await harness({ escrowDealId: null }).fund.chargedFee(1, 0)).toBeNull();
  });

  // The escrow pays a charge to any payee the buyer co-signs. One that spent the slot's nonce paying anyone but the
  // SettlX seat paid no inspection fee: it is never booked as one, or a cancellation would owe it back from SettlX.
  it('books a charge as the fee only when it paid the SettlX seat, and says so when it paid anyone else', async () => {
    const sx = (found: unknown) => ({ chargeOf: async () => found }) as any;
    const at = (found: unknown) => harness({ sx: sx(found) }).fund;
    expect(await at({ to: BUYER, amount: 5_000_000_000n, txHash: '0xdrain' }).chargedFee(1, 0)).toEqual({ foreignPayee: true, txHash: '0xdrain' });
    expect(await at({ to: SEAT.toLowerCase(), amount: 450_000_000n, txHash: '0xfee' }).chargedFee(1, 0)).toEqual({ fee: '450.00', txHash: '0xfee' });
  });

  it('turns base units into the fee exactly, or not at all', () => {
    expect(feeText(450_000_000n, 6)).toBe('450.00');
    expect(feeText(5n, 2)).toBe('0.05');
    expect(feeText(45n, 0)).toBe('45.00');
    expect(feeText(450_000_001n, 6)).toBeNull();
    expect(feeText(0n, 6)).toBeNull();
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

describe('the settlement, as the fund port hands it the checked signature', () => {
  const checked: StoredSignature = { signature: '0xchecked', meta: { amount: '150000000' } };
  const overwritten: StoredSignature = { signature: '0xoverwritten', meta: { amount: '200000000' } };
  const address = ethers.Wallet.createRandom().address;

  it('pays with the signature the port checked, not one stored over it since', async () => {
    const sent: unknown[][] = [];
    const deps: SettlementDeps = {
      sx: { chargeBuffer: async (...a: unknown[]) => { sent.push(a); return { txHash: '0xcharged' }; } } as any,
      env: async () => ({ chainId: 90210n, escrow: address, decimals: 6, platform: address, permitPayload: async () => { throw new Error('unused'); } }),
      dealKey: async () => address,
      // What securex_signatures holds by the time the settlement reads it: a racing acceptance's signature.
      signatures: async () => ({ BUYER: overwritten }),
      platform: () => ethers.Wallet.createRandom(),
      dealPq: async () => null, partyKey: async () => null, platformPqPublicKey: () => new Uint8Array(1952), platformPqCommitments: () => [], pqVerifier: () => null,
      pqBindingMismatch: async () => undefined,
      platformSign: async (p, _seat) => ethers.Wallet.createRandom().signTypedData(p.domain, p.types as any, p.value),
      milestones: async () => [{ id: 'm2', seq: 2, pct: 100 }],
    };
    const deal = { id: '00000000-0000-4000-8000-000000000001', totalAmount: '1000', feeBps: 50, buyerId: 'b', sellerId: 's', escrowContractId: ESCROW_ID };
    const { fund } = harness({
      sx: deps.sx as any,
      buyerSignature: async () => checked,
      // As server.ts inspectionFund wires it.
      pay: (seq, slot, s, client) => new SecurexSettlement({
        ...deps, ...chargeOverrides(chargeActionName(seq, slot), s, client, deps.sx, deps.signatures),
      }).charge(deal, seq, slot),
    });
    expect(await fund.charge(2, 1)).toEqual({ txHash: '0xcharged' });
    expect(sent).toHaveLength(1);
    const [escrowId, , amount, nonce, sigs] = sent[0] as [string, string, bigint, bigint, string[]];
    expect([escrowId, amount, nonce]).toEqual([ESCROW_ID, 150_000_000n, 1102n]);
    expect((sigs as string[])[0]).toBe('0xchecked');
    expect(sigs).not.toContain('0xoverwritten');
  });
});
