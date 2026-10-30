import { issueArrival, type FiatChain } from './moves';
import { bankOrigin } from './banks';
import { arrivalDepositRef } from './amounts';

const EUR = '0x00000000000000000000000000000000000000E1';
const BUYER = '0x00000000000000000000000000000000000000B1';

function chain(answer: { txHash: string | null }) {
  const calls: unknown[][] = [];
  const c: FiatChain = { issue: async (...args) => { calls.push(args); return answer; } };
  return { c, calls };
}

describe('issuing a confirmed arrival', () => {
  const arrival = { id: 'a-1', token: EUR, recipient: BUYER, issued: 499_000_000n, bankCode: 'DELUBAC' };

  it('issues the amount less 0.2% in the currency\'s token to the buyer\'s deal address, under the bank\'s origin, once per arrival', async () => {
    const { c, calls } = chain({ txHash: '0xabc' });
    await expect(issueArrival(c, arrival)).resolves.toEqual({ txHash: '0xabc' });
    expect(calls).toEqual([[EUR, BUYER, 499_000_000n, bankOrigin('DELUBAC'), arrivalDepositRef('a-1')]]);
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
