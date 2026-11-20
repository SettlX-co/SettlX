/**
 * Where a party's on-chain address comes from.
 *
 * Under `platform` it is a custodial wallet whose sole signer is
 * PLATFORM_SIGNER. That is today's behaviour, and it is the reason the escrow's
 * 2-of-3 between buyer, seller and SettlX is enforced by this application
 * rather than by the chain: two of the three seats are signed by one key.
 *
 * Under `vault` it is the address the counterparty's own browser derived from
 * their vault and registered through `POST /v1/signing-keys`. The platform
 * holds no key for it and cannot sign in their place.
 *
 * ## Nothing here changes who SIGNS
 *
 * `release.orchestrator.ts` still hands PLATFORM_SIGNER to `authorizeEntry` for
 * party seats. Provisioning an escrow with a vault-derived address while that
 * is true produces an escrow that nobody can move — the contract demands a
 * signature from an address whose key nobody on this host has.
 *
 * The flag is what keeps those apart, and it is why the default is `platform`.
 * Do not set `vault` on a host holding real value until the signing path has
 * been inverted.
 */

export type PartyCustody = 'platform' | 'vault';

/** No key registered, under a mode where there is nothing to fall back to. */
export class PartyKeyMissingError extends Error {
  constructor(userId: string, dealId: string) {
    super(
      `no Stellar signing key registered by ${userId} for deal ${dealId}. Under ` +
        'PARTY_CUSTODY=vault the party derives their own address, so there is ' +
        'nothing to fall back to: a custodial wallet here would name an address ' +
        'the party does not hold, on an escrow that is about to be funded.',
    );
    this.name = 'PartyKeyMissingError';
  }
}

export function partyCustody(): PartyCustody {
  const raw = (process.env.PARTY_CUSTODY ?? 'platform').trim().toLowerCase();
  if (raw !== 'platform' && raw !== 'vault') {
    // Not a silent default. A typo that fell back to `platform` would keep the
    // platform signing for parties on a deployment that meant to stop, and
    // nothing downstream would look wrong.
    throw new Error(
      `PARTY_CUSTODY must be "platform" or "vault", got ${JSON.stringify(raw)}.`,
    );
  }
  return raw;
}

/**
 * What this needs from the repository, injected rather than imported so the
 * decision can be tested without a database.
 */
export interface PartyAddressDeps {
  walletForDeal(userId: string, dealId: string, opts: { mayCreate?: boolean }): Promise<string>;
  getSigningKey(subjectId: string, dealId?: string | null): Promise<{ publicKeyJwk: unknown } | null>;
}

export async function resolvePartyAddress(
  deps: PartyAddressDeps,
  userId: string,
  dealId: string,
  opts: { mayCreate?: boolean } = {},
): Promise<string> {
  if (partyCustody() === 'platform') {
    return deps.walletForDeal(userId, dealId, opts);
  }

  const row = await deps.getSigningKey(userId, dealId);
  if (!row) throw new PartyKeyMissingError(userId, dealId);

  const key = row.publicKeyJwk as { crv?: string; address?: string } | null;
  if (key?.crv !== 'ed25519' || typeof key.address !== 'string' || !key.address) {
    // A secp256k1 record is a SecureX address. Naming one as a Stellar escrow
    // signer would be accepted here and rejected by the contract.
    throw new Error(
      `the signing key ${userId} registered for deal ${dealId} is ` +
        `${JSON.stringify(key?.crv)}, not ed25519. A secp256k1 key is a SecureX ` +
        'address and cannot be a signer on a Stellar escrow.',
    );
  }
  return key.address;
}
