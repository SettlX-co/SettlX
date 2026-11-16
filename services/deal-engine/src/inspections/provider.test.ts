import { DEFAULT_PROVIDER, manualProvider, providerFor } from './provider';

describe('who carries an order to the inspection companies', () => {
  it('is the operator, by hand, until Outspection offers an API', async () => {
    expect(DEFAULT_PROVIDER).toBe('manual');
    expect(providerFor('manual')).toBe(manualProvider);
    // Nothing leaves the platform: the order waits in the operator queue.
    await expect(manualProvider.submit({} as any)).resolves.toBeUndefined();
    await expect(manualProvider.cancel({} as any)).resolves.toBeUndefined();
  });

  it('refuses the Outspection provider while it is not built', () => {
    expect(() => providerFor('outspection')).toThrow(/not built yet/);
  });
});
