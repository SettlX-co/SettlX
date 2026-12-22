import { RAILS_EVERY_MS, railsEveryMs } from './runtime';

describe('RAILS_EVERY_MS: how often the rails run', () => {
  it('is 15 seconds unless set', () => {
    expect(railsEveryMs({})).toBe(15_000);
    expect(railsEveryMs({ RAILS_EVERY_MS: '' })).toBe(15_000);
    expect(RAILS_EVERY_MS).toBe(15_000);
  });
  it('takes a whole number of milliseconds from a second to an hour', () => {
    expect(railsEveryMs({ RAILS_EVERY_MS: '1000' })).toBe(1_000);
    expect(railsEveryMs({ RAILS_EVERY_MS: '3600000' })).toBe(3_600_000);
  });
  it('refuses anything else, naming the variable, rather than defaulting', () => {
    for (const bad of ['0', '999', '3600001', '-2000', '2e3', '2000.5', '2s', ' 2000', '99999999999']) {
      expect(() => railsEveryMs({ RAILS_EVERY_MS: bad })).toThrow(/RAILS_EVERY_MS/);
    }
  });
});
