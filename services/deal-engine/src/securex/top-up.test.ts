import { ethers } from 'ethers';
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';
import { MAX_CHARGE_SLOT, MAX_TOP_UP_SEQ, NONCE } from './nonces';
import { parseTopUpAmount, permitDeadlineOk, topUpPayloads, topUpSignedBy, topUpSlot } from './top-up';
import { chainDealId, type SecurexEnv } from './actions';

const escrow = ethers.getAddress('0x' + 'ee'.repeat(20));
const env: SecurexEnv = {
  chainId: 90210n, escrow, decimals: 6, platform: ethers.getAddress('0x' + 'ab'.repeat(20)),
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: ethers.getAddress('0x' + 'cc'.repeat(20)) },
    types: { Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ] },
    value: { owner, spender: escrow, value, nonce: 0n, deadline },
  }),
};
const dealRowId = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

describe('the top-up nonce', () => {
  it('is clear of every other action of a deal', () => {
    const others = [NONCE.activate, NONCE.dispute, NONCE.refund, NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX,
      NONCE.release(1), NONCE.release(99), NONCE.charge(99, MAX_CHARGE_SLOT)];
    const topUps = [0, 1, MAX_TOP_UP_SEQ].map((n) => NONCE.topUp(n));
    expect(Math.max(...others.map(Number))).toBeLessThan(Number(NONCE.topUp(0)));
    expect(new Set([...others, ...topUps].map(String)).size).toBe(others.length + topUps.length);
    expect(NONCE.topUp(MAX_TOP_UP_SEQ)).toBeLessThan(3000n);
  });
});

describe('the amount', () => {
  const cap = 1_000_000_000n;
  it("reads a decimal in the token's units", () => {
    expect(parseTopUpAmount('12.5', 6, cap)).toEqual({ ok: true, value: 12_500_000n });
    expect(parseTopUpAmount(3, 6, cap)).toEqual({ ok: true, value: 3_000_000n });
  });
  it.each(['0', '-1', 'ten', '1.1234567', '1000.000001', ''])('refuses %p', (raw) => {
    expect(parseTopUpAmount(raw, 6, cap).ok).toBe(false);
  });
});

describe('the permit deadline', () => {
  it('is between two minutes and two hours away', () => {
    expect(permitDeadlineOk(1000 + 3600, 1000)).toBe(true);
    expect(permitDeadlineOk(1000 + 60, 1000)).toBe(false);
    expect(permitDeadlineOk(1000 + 3 * 3600, 1000)).toBe(false);
    expect(permitDeadlineOk(1000.5 + 3600, 1000)).toBe(false);
  });
});

describe('the two messages', () => {
  const buyer = ethers.Wallet.createRandom();

  it("bind the deal, the amount and the top-up's nonce", async () => {
    const p = await topUpPayloads(env, dealRowId, buyer.address, 5_000_000n, 3, 9_999n);
    expect(p.topUp.value).toEqual({ dealId: chainDealId(dealRowId), amount: 5_000_000n, nonce: NONCE.topUp(3) });
    expect(p.permit.value).toMatchObject({ owner: buyer.address, value: 5_000_000n, deadline: 9_999n });
  });

  it('are taken only when the buyer signed both, for this amount', async () => {
    const p = await topUpPayloads(env, dealRowId, buyer.address, 5_000_000n, 0, 9_999n);
    const permit = await buyer.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value);
    const topUp = await buyer.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
    expect(topUpSignedBy(p, { permit, topUp }, { address: buyer.address, pqPublicKey: null }, false)).toBe(true);
    const other = await topUpPayloads(env, dealRowId, buyer.address, 6_000_000n, 0, 9_999n);
    expect(topUpSignedBy(other, { permit, topUp }, { address: buyer.address, pqPublicKey: null }, false)).toBe(false);
    const stranger = ethers.Wallet.createRandom();
    const strangers = await stranger.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
    expect(topUpSignedBy(p, { permit, topUp: strangers }, { address: buyer.address, pqPublicKey: null }, false)).toBe(false);
    expect(topUpSignedBy(p, { permit, topUp: undefined }, { address: buyer.address, pqPublicKey: null }, false)).toBe(false);
  });

  it('take the TopUpBuffer message in both halves on a hybrid deal, and the permit in ECDSA', async () => {
    const p = await topUpPayloads(env, dealRowId, buyer.address, 5_000_000n, 0, 9_999n);
    const key = mlDsa65FromSeed(new Uint8Array(32).fill(4));
    const permit = await buyer.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value);
    const topUp = await signHybrid(buyer, p.topUp as any, key);
    const party = { address: buyer.address, pqPublicKey: ethers.hexlify(key.publicKey) };
    expect(topUpSignedBy(p, { permit, topUp }, party, true)).toBe(true);
    const bareTopUp = await buyer.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
    expect(topUpSignedBy(p, { permit, topUp: bareTopUp }, party, true)).toBe(false);
    expect(topUpSignedBy(p, { permit, topUp: bareTopUp }, { ...party, pqPublicKey: null }, false)).toBe(true);
  });

  it('refuse a top-up number past the nonce range', async () => {
    await expect(topUpPayloads(env, dealRowId, buyer.address, 1n, MAX_TOP_UP_SEQ + 1, 9_999n)).rejects.toThrow(/out of range/);
  });
});

describe('which number a top-up takes', () => {
  const row = (seq: number, status: string, amountBase = '50000000') => ({ id: `t${seq}`, seq, status, amountBase });

  it('takes the next number when nothing is pending, failed and done top-ups included', () => {
    expect(topUpSlot([row(0, 'DONE'), row(1, 'FAILED')], null, 7n)).toEqual({ kind: 'new', seq: 2 });
    expect(topUpSlot([], 0, 7n)).toEqual({ kind: 'new', seq: 0 });
    expect(topUpSlot([row(0, 'DONE')], 0, 7n)).toMatchObject({ kind: 'refused', code: 'TOPUP_STALE' });
  });

  it('retries an unconfirmed top-up under its own number, for its own amount only', () => {
    const pending = row(1, 'UNCONFIRMED');
    expect(topUpSlot([row(0, 'DONE'), pending], null, 50_000_000n)).toEqual({ kind: 'retry', row: pending });
    expect(topUpSlot([row(0, 'DONE'), pending], 1, 50_000_000n)).toEqual({ kind: 'retry', row: pending });
    expect(topUpSlot([row(0, 'DONE'), pending], null, 60_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_PENDING' });
    expect(topUpSlot([row(0, 'DONE'), pending], 2, 50_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_STALE' });
  });

  it('refuses any top-up while one is being relayed', () => {
    expect(topUpSlot([row(0, 'SIGNED')], 0, 50_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_PENDING' });
  });
});
