import { randomBytes } from 'node:crypto';
import { LocalKeyService, setDealSecrets, DealErasedError } from './key-service';
import { encryptField, decryptField } from './field-crypto';

describe('erasing a deal destroys its key', () => {
  const keys = new LocalKeyService(randomBytes(32));
  const ctx = { scope: { kind: 'deal' as const, id: 'deal-1' }, table: 'deals', column: 'assetDescription', rowId: 'deal-1' };
  let secret: Buffer | 'erased' | null = randomBytes(32);
  beforeAll(() => setDealSecrets({ secretFor: async () => secret }));
  afterAll(() => setDealSecrets(null));

  it('reads the deal while its secret exists, and nothing once it is gone', async () => {
    secret = randomBytes(32);
    const stored = await encryptField(keys, ctx, '20 t raw cashew nuts');
    expect(await decryptField(keys, ctx, stored)).toBe('20 t raw cashew nuts');
    secret = 'erased';
    expect(await decryptField(keys, ctx, stored)).toBeNull();
    await expect(keys.dataKey(ctx.scope)).rejects.toBeInstanceOf(DealErasedError);
    expect(await encryptField(keys, ctx, 'anything')).toBeNull();
  });

  it('depends on the secret: the root key alone cannot rebuild it', async () => {
    secret = randomBytes(32);
    const withSecret = await keys.dataKey(ctx.scope);
    secret = null;
    const rootOnly = await keys.dataKey(ctx.scope);
    expect(withSecret.equals(rootOnly)).toBe(false);
  });
});
