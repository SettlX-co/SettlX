import { Asset, Keypair, NotFoundError } from '@stellar/stellar-sdk';
import { receivesAsset } from './stellar';

const issuer = Keypair.random().publicKey();
const asset = new Asset('USDC', issuer);
const account = Keypair.random().publicKey();
const railWith = (loadAccount: (a: string) => Promise<unknown>) => ({ horizon: { loadAccount }, asset }) as any;

describe('receivesAsset: can a Stellar account be paid the rail asset?', () => {
  it('an account with the trustline can', async () => {
    const rail = railWith(async () => ({ balances: [{ asset_code: 'USDC', asset_issuer: issuer }] }));
    expect(await receivesAsset(rail, account)).toBe(true);
  });

  it('an account without it cannot', async () => {
    const rail = railWith(async () => ({ balances: [{ asset_type: 'native' }, { asset_code: 'USDC', asset_issuer: Keypair.random().publicKey() }] }));
    expect(await receivesAsset(rail, account)).toBe(false);
  });

  it('an account that does not exist cannot', async () => {
    const rail = railWith(async () => { throw new NotFoundError('Not Found', { status: 404 }); });
    expect(await receivesAsset(rail, account)).toBe(false);
  });

  it('a 404 however Horizon words it is "does not exist"', async () => {
    const rail = railWith(async () => { throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } }); });
    expect(await receivesAsset(rail, account)).toBe(false);
  });

  it('Horizon being unreachable or failing is not an answer: it throws', async () => {
    await expect(receivesAsset(railWith(async () => { throw new Error('connect ECONNREFUSED'); }), account)).rejects.toThrow(/ECONNREFUSED/);
    await expect(receivesAsset(railWith(async () => { throw Object.assign(new Error('bad gateway'), { response: { status: 502 } }); }), account))
      .rejects.toThrow(/bad gateway/);
  });
});
