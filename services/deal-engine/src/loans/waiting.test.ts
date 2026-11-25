import { returnsWaitingOnLoans } from './waiting';

const key = (dealId: string, subject: string, address: string) => ({
  deal_id: dealId, subject_id: subject, buyer_id: 'u-buyer', public_key_jwk: { address },
});

describe('returns waiting on a loan not seen delivered', () => {
  it("adds up what was collected from such a deal's buyer and is recorded nowhere: never a seller's, another deal's, or one recorded", async () => {
    const collected: Record<string, Array<{ ref: string; amount: bigint }>> = {
      '0xB1': [{ ref: 'a', amount: 300n }, { ref: 'b', amount: 40n }, { ref: 'credited', amount: 7n }],
      '0xS1': [{ ref: 's', amount: 999n }],
      '0xB2': [{ ref: 'other', amount: 555n }],
    };
    const asked: string[][] = [];
    const r = await returnsWaitingOnLoans({
      keys: [key('d1', 'u-buyer', '0xB1'), key('d1', 'u-seller', '0xS1'), key('d2', 'u-buyer', '0xB2')],
      undelivered: new Set(['d1']),
      addressOf: (jwk) => (jwk as { address: string }).address,
      collectedFrom: async (a) => collected[a] ?? [],
      recordedAmong: async (refs) => { asked.push(refs); return new Set(refs.filter((x) => x === 'credited')); },
    });
    expect(r).toEqual({ amount: 340n, transfers: 2 });
    expect(asked).toEqual([['a', 'b', 'credited']]);
  });

  it('reads nothing when no loan waits', async () => {
    const r = await returnsWaitingOnLoans({
      keys: [key('d1', 'u-buyer', '0xB1')],
      undelivered: new Set(),
      addressOf: () => { throw new Error('not read'); },
      collectedFrom: async () => { throw new Error('not read'); },
      recordedAmong: async () => { throw new Error('not read'); },
    });
    expect(r).toEqual({ amount: 0n, transfers: 0 });
  });
});
