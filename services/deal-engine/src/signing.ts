/**
 * Verification of counterparty-signed application payloads.
 *
 * The implementation moved to `@settlx/shared` when the curve changed from
 * Ed25519 to secp256k1, because the browser now has to *produce* exactly what
 * this verifies and the two halves must not be written twice. `canonical()` in
 * particular is the bytes that are signed: a second copy of it that sorted
 * keys differently would reject every valid signature, and it would do so only
 * for payloads with more than one key.
 *
 * ## Why secp256k1
 *
 * `DealEscrow.sol` verifies counterparty approvals with `ECDSA.recover` over an
 * EIP-712 digest. Ed25519 cannot be recovered to an Ethereum address, so a deal
 * approved with an Ed25519 key could be approved in the application and never
 * released on chain — the application's record and the ledger's record
 * disagreeing about who agreed to what, which is the disagreement an audit
 * trail exists to prevent.
 *
 * The Ed25519 path is gone rather than deprecated. `apps/web/src/signing.ts`
 * derived Ed25519 keys but nothing ever imported it, so no key of that shape
 * was ever registered by any client, and there is nothing to migrate. If a
 * record of that shape somehow exists, `assertRegisteredKey` refuses it by
 * name rather than failing later with a signature mismatch nobody can explain.
 */
export {
  assertRegisteredKey,
  canonical,
  verifyPayload,
  type RegisteredKey,
} from '@settlx/shared';

import { assertRegisteredKey, verifyPayload } from '@settlx/shared';

/**
 * Verify `signature` over `payload` against a key as it came out of the
 * database.
 *
 * The stored value is `jsonb` and therefore `unknown`: it is whatever was
 * written, not necessarily what this code expects. So it is validated on the
 * way out, not only on the way in — a record that predates a format change, or
 * one written by a tool that bypassed the endpoint, must fail closed here
 * rather than be coerced into something `verifyPayload` will read.
 *
 * Returns false for a malformed record. The caller's only two answers are
 * "accepted" and "not accepted", and an unreadable key is not an acceptance.
 */
export async function verifySignature(
  storedKey: unknown,
  payload: unknown,
  signature: string,
): Promise<boolean> {
  let key;
  try {
    key = assertRegisteredKey(storedKey);
  } catch {
    return false;
  }
  return verifyPayload(key, payload, signature);
}
