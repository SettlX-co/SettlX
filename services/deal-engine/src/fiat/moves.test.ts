import { burnSentOrder, issueArrival, reissueReturnedOrder, type FiatChain } from './moves';
import { bankOrigin } from './banks';
import { arrivalDepositRef, wireRedemptionRef, wireReissueRef } from './amounts';

const EUR = '0x00000000000000000000000000000000000000E1';
const BUYER = '0x00000000000000000000000000000000000000B1';

function chain(answer: { txHash: string | null }) {
  const calls: unknown[][] = [];
  const c: FiatChain = {
    issue: async (...args) => { calls.push(['issue', ...args]); return answer; },
    redeemFromHot: async (...args) => { calls.push(['redeem', ...args]); return answer; },
  };
  return { c, calls };
}

describe('issuing a confirmed arrival', () => {
  const arrival = { id: 'a-1', token: EUR, recipient: BUYER, issued: 499_000_000n, bankCode: 'DELUBAC' };

  it('issues the amount less 0.2% in the currency\'s token to the buyer\'s deal address, under the bank\'s origin, once per arrival', async () => {
    const { c, calls } = chain({ txHash: '0xabc' });
    await expect(issueArrival(c, arrival)).resolves.toEqual({ txHash: '0xabc' });
    expect(calls).toEqual([['issue', EUR, BUYER, 499_000_000n, bankOrigin('DELUBAC'), arrivalDepositRef('a-1')]]);
  });

  it('passes the Issuer\'s "already used" through, so a retry after a crash issues nothing twice', async () => {
    const { c, calls } = chain({ txHash: null });
    await expect(issueArrival(c, arrival)).resolves.toEqual({ txHash: null });
    expect(calls).toHaveLength(1);
  });

  it('refuses to issue nothing', async () => {
    const { c, calls } = chain({ txHash: '0xabc' });
    await expect(issueArrival(c, { ...arrival, issued: 0n })).rejects.toThrow(/nothing/);
    expect(calls).toHaveLength(0);
  });
});

const HOT = '0x00000000000000000000000000000000000000F0';

describe('a wire order sent, or returned', () => {
  const order = { id: 'o-1', token: EUR, gross: 1_000_000_000n, attempt: 1, bankCode: 'DELUBAC' };

  it('burns the order\'s gross from the hot wallet under the bank\'s origin once the bank marks it sent, with a reference of its own per attempt', async () => {
    const { c, calls } = chain({ txHash: '0xburn' });
    await expect(burnSentOrder(c, order)).resolves.toEqual({ txHash: '0xburn' });
    expect(calls).toEqual([['redeem', EUR, 1_000_000_000n, bankOrigin('DELUBAC'), wireRedemptionRef('o-1', 1)]]);
  });

  it('issues the gross again to the hot wallet under the bank\'s origin when the wire came back', async () => {
    const { c, calls } = chain({ txHash: '0xissue' });
    await expect(reissueReturnedOrder(c, { ...order, hotWallet: HOT })).resolves.toEqual({ txHash: '0xissue' });
    expect(calls).toEqual([['issue', EUR, HOT, 1_000_000_000n, bankOrigin('DELUBAC'), wireReissueRef('o-1', 1)]]);
  });

  it('uses new references when the order is sent again after a return', async () => {
    const { c, calls } = chain({ txHash: '0x2' });
    await burnSentOrder(c, { ...order, attempt: 2 });
    await reissueReturnedOrder(c, { ...order, attempt: 2, hotWallet: HOT });
    expect(calls[0][4]).toBe(wireRedemptionRef('o-1', 2));
    expect(calls[1][5]).toBe(wireReissueRef('o-1', 2));
    expect(wireRedemptionRef('o-1', 2)).not.toBe(wireRedemptionRef('o-1', 1));
    expect(wireReissueRef('o-1', 2)).not.toBe(wireReissueRef('o-1', 1));
  });

  it('passes the Issuer\'s "already used" through, so a retry burns or issues nothing twice', async () => {
    const { c } = chain({ txHash: null });
    await expect(burnSentOrder(c, order)).resolves.toEqual({ txHash: null });
    await expect(reissueReturnedOrder(c, { ...order, hotWallet: HOT })).resolves.toEqual({ txHash: null });
  });

  it('never burns or issues for an order not sent yet, or for nothing', async () => {
    const { c, calls } = chain({ txHash: '0x' });
    await expect(burnSentOrder(c, { ...order, attempt: 0 })).rejects.toThrow(/not sent/);
    await expect(reissueReturnedOrder(c, { ...order, attempt: 0, hotWallet: HOT })).rejects.toThrow(/not sent/);
    await expect(burnSentOrder(c, { ...order, gross: 0n })).rejects.toThrow(/nothing/);
    expect(calls).toEqual([]);
  });
});
