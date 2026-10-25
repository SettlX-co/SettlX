import { ethers } from 'ethers';

/**
 * Where a party's on-chain address comes from, per chain.
 *
 * ## The two chains disagree about what provisioning even is
 *
 * On Stellar an account must be *created* before it can hold anything: funded
 * above the base reserve, given a trustline per asset, its master key
 * disabled. `provisionUserWallet` in `@settlx/settlement` does all of that and
 * costs real XLM, which is why `deal.repository.ts` treats losing a race as
 * "the freshly funded account is simply abandoned".
 *
 * On SecureX none of that exists. Gas is zero, an ERC-20 balance needs no
 * setup, and an address is just twenty bytes. There is nothing to provision.
 *
 * ## Why the SecureX address is one nobody can sign with
 *
 * This is the part worth reading before changing it.
 *
 * SettlX's model gives each counterparty a key **derived in their own
 * browser** from a passphrase the platform never sees (`apps/web/src/signing.ts`).
 * The platform therefore *cannot* know a party's real address until that
 * client registers it — and it must not invent one, because an address the
 * platform holds the key to is an address the platform can sign as, which
 * would make the escrow's 2-of-3 decorative.
 *
 * But `contacts.public_key` is `NOT NULL` and is written when a contact is
 * created, which is before any of that has happened. So the row gets an
 * address whose private key is **generated and immediately discarded**.
 *
 * That is deliberate and it fails closed. Nobody — not the counterparty, not
 * the platform — can produce a signature for it, so if any code path ever
 * mistakes it for a usable party address, the escrow rejects the signature
 * and the deal stops. The alternative, an address the platform can sign for,
 * would let exactly that mistake succeed silently and settle a deal against a
 * key the counterparty never held.
 *
 * `status` says `UNCLAIMED` so these are findable in one query.
 *
 * **This is a staging post, not the design.** The real party address for a
 * SecureX deal is the per-deal key the client registers through
 * `POST /v1/signing-keys`, and reconciling `user_wallets` with `signing_keys`
 * — so a deal reads its party addresses from what the client actually holds —
 * is the next task in the port, not something this file pretends to have done.
 */

export type ChainName = 'stellar' | 'securex';

/** Which chain this deployment settles on. Defaults to Stellar, the incumbent. */
export function activeChain(): ChainName {
  const raw = (process.env.CHAIN ?? 'stellar').trim().toLowerCase();
  if (raw !== 'stellar' && raw !== 'securex') {
    throw new Error(
      `CHAIN must be "stellar" or "securex", got ${JSON.stringify(raw)}. ` +
        `Defaulting silently would settle deals on a chain nobody chose.`,
    );
  }
  return raw;
}

/**
 * Which chain ONE deal settles on.
 *
 * Stamped on the row at creation, and read from there -- never from the
 * deployment setting. Switching a deployment to SecureX must not move a deal
 * already escrowed on Stellar: its money is in a Soroban contract, and every
 * later step has to go to that contract. Rows from before the column existed
 * are Stellar's, except the SecureX demonstration's, which recorded its chain
 * in the deal context.
 */
export function chainOf(deal: { settlementChain?: string | null; context?: any }): ChainName {
  if (deal.settlementChain === 'securex' || deal.settlementChain === 'stellar') return deal.settlementChain;
  return deal.context?.chain === 'securex' ? 'securex' : 'stellar';
}

export interface ProvisionedAddress {
  publicKey: string;
  /** Stellar needs these; SecureX has no concept of either. */
  usdcTrustline: boolean;
  eurcTrustline: boolean;
  masterKeyDisabled: boolean;
  status: 'ACTIVE' | 'UNCLAIMED';
}

/**
 * An address for a party, on whichever chain this deployment uses.
 *
 * Kept out of `deal.repository.ts` so the repository has one call and no
 * `if (chain)` in the middle of a database transaction.
 */
export async function provisionAddress(): Promise<ProvisionedAddress> {
  if (activeChain() === 'securex') {
    // Generated and discarded in the same expression: there is no variable
    // holding the private key and nothing to leak. See the header for why an
    // unsignable address is the safe choice rather than a lazy one.
    return {
      publicKey: ethers.Wallet.createRandom().address,
      usdcTrustline: false,
      eurcTrustline: false,
      masterKeyDisabled: false,
      status: 'UNCLAIMED',
    };
  }

  const { provisionUserWallet } = await import('@settlx/settlement');
  const { publicKey } = await provisionUserWallet();
  return {
    publicKey,
    usdcTrustline: true,
    eurcTrustline: true,
    masterKeyDisabled: true,
    status: 'ACTIVE',
  };
}
