import { seqParam } from './routes';

describe("a milestone's number in an inspection route", () => {
  it('is a whole number from 1 to 99', () => {
    expect(seqParam('1')).toBe(1);
    expect(seqParam('2')).toBe(2);
    expect(seqParam('99')).toBe(99);
  });

  it('is refused otherwise, rather than reaching the repository as NaN', () => {
    for (const raw of ['0', '100', '1.5', '-1', 'abc', '', ' 2', '2 ', '0x2', '1e1', undefined]) expect(seqParam(raw)).toBeNull();
  });
});
