import {
  deriveDealIdentity,
  dealSalt,
  signPayload,
  toRegisteredKey,
} from '@settlx/shared';
import { verifySignature } from './signing';

const PASS = 'correct horse';

/**
 * `verifySignature` reads a key out of a `jsonb` column, so its input is
 * whatever is in the database rather than whatever the endpoint validated.
 * These cover that gap specifically; the cryptography itself is covered in
 * `packages/shared/src/deal-identity.test.ts` and is not repeated here.
 */
describe('verifySignature over a stored key', () => {
  const payload = { dealId: 'deal-1', sha256: 'abc', docType: 'BILL_OF_LADING' };

  it('accepts a signature from the key that was registered', async () => {
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const sig = await signPayload(wallet, payload);
    await expect(verifySignature(toRegisteredKey(identity), payload, sig)).resolves.toBe(true);
  });

  it('refuses an Ed25519 record left over from the old scheme', async () => {
    // Nothing ever registered one -- apps/web/src/signing.ts had no importers
    // -- but a record of that shape must fail closed here rather than be
    // coerced into something the verifier will read and then reject for a
    // reason nobody can trace back to the curve.
    const { wallet } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const sig = await signPayload(wallet, payload);
    const legacy = { kty: 'OKP', crv: 'Ed25519', x: 'SGVsbG8gdGhlcmUsIHRoaXMgaXMgMzIgYnl0ZXM' };
    await expect(verifySignature(legacy, payload, sig)).resolves.toBe(false);
  });

  it('refuses a stored record whose address does not match its public key', async () => {
    // A row written by something that bypassed the endpoint. If this returned
    // true, an approval would verify against a key that is not the party the
    // escrow checks on chain.
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const other = await deriveDealIdentity(PASS, dealSalt('deal-2'));
    const sig = await signPayload(wallet, payload);
    const tampered = { ...toRegisteredKey(identity), address: other.identity.address };
    await expect(verifySignature(tampered, payload, sig)).resolves.toBe(false);
  });

  it('refuses null, undefined and a string where a key should be', async () => {
    const { wallet } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const sig = await signPayload(wallet, payload);
    for (const bad of [null, undefined, 'not a key', 42, []]) {
      await expect(verifySignature(bad, payload, sig)).resolves.toBe(false);
    }
  });

  it('refuses a signature made for a different deal by the same user', async () => {
    const one = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const two = await deriveDealIdentity(PASS, dealSalt('deal-2'));
    const sig = await signPayload(two.wallet, payload);
    await expect(verifySignature(toRegisteredKey(one.identity), payload, sig)).resolves.toBe(false);
  });
});
