import { computeHash, verifyChain } from './audit';

describe('audit hash chain', () => {
  it('produces deterministic hashes', () => {
    const input = { dealId: 'd1', actor: 'system', eventType: 'X', payload: { a: 1 }, prevHash: null };
    expect(computeHash(input)).toBe(computeHash(input));
  });

  it('verifies an intact chain', () => {
    const e1 = { dealId: 'd1', actor: 'system', eventType: 'A', payload: { n: 1 }, prevHash: null as string | null, thisHash: '' };
    e1.thisHash = computeHash(e1);
    const e2 = { dealId: 'd1', actor: 'system', eventType: 'B', payload: { n: 2 }, prevHash: e1.thisHash, thisHash: '' };
    e2.thisHash = computeHash(e2);
    expect(verifyChain([e1, e2])).toBe(true);
  });

  it('detects tampering', () => {
    const e1 = { dealId: 'd1', actor: 'system', eventType: 'A', payload: { n: 1 }, prevHash: null as string | null, thisHash: '' };
    e1.thisHash = computeHash(e1);
    const e2 = { dealId: 'd1', actor: 'system', eventType: 'B', payload: { n: 999 }, prevHash: e1.thisHash, thisHash: 'forged' };
    expect(verifyChain([e1, e2])).toBe(false);
  });
});
