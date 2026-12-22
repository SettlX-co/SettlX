import { connect, type Securex } from '@settlx/securex';
import { secretOrUndefined } from './secrets';

/**
 * The platform's relay, server-side, where it belongs.
 *
 * ## What this moves, and why it is the whole point
 *
 * `DealEscrow` never lets a counterparty's signature be supplied by anyone
 * else — that is enforced on chain by `ECDSA.recover`. But *someone* has to
 * put the transaction on the wire, pay for it, and hold `REGISTRAR_ROLE`. In
 * the design that someone is the platform, which is what lets a counterparty
 * approve a deal with no wallet, no gas and no prompt.
 *
 * The demonstration screen did that in the browser so the flow could be
 * watched without a backend. That was labelled as a demonstration and it was
 * the one dishonest thing on the page: a relay key in a browser is a relay
 * key every user of that page holds. This is the honest version — the key is
 * in this process's environment and a browser never sees it.
 *
 * ## What the relay still cannot do
 *
 * Everything that matters. It cannot activate a deal (two counterparty
 * signatures, recovered on chain), it cannot release funds (a quorum, likewise),
 * and it cannot fund one — `fund` pulls with `transferFrom(msg.sender, ...)`,
 * so it must come from the account holding the tokens. The relay carries
 * other people's signatures to a contract that checks them. If this key were
 * stolen, the thief could create deals and waste gas that costs nothing; they
 * could not move a single token out of an escrow.
 *
 * ## Configuration is refused rather than defaulted
 *
 * A missing address here would not fail loudly — `ethers` will happily build
 * a contract object for the zero address and every call would revert with
 * something unhelpful. So absence is an error at construction.
 */

export interface SecurexConfigured {
  sx: Securex;
  escrow: string;
  token: string;
  chainId: number;
}

let cached: SecurexConfigured | null | undefined;

/**
 * The configured relay, or null when this deployment has no SecureX.
 *
 * Null rather than a throw: a Stellar deployment is a legitimate
 * configuration and its routes should 503 rather than crash the service at
 * boot. A deployment that *means* to be on SecureX and is misconfigured gets
 * the specific complaint below instead.
 */
export function securex(): SecurexConfigured | null {
  if (cached !== undefined) return cached;

  const rpcUrl = process.env.SECUREX_RPC;
  const escrow = process.env.SECUREX_ESCROW;
  const token = process.env.SECUREX_TOKEN;
  const registrarKey = secretOrUndefined('SECUREX_REGISTRAR_KEY');
  const chainId = Number(process.env.SECUREX_CHAIN_ID ?? 0);

  if (!rpcUrl && !escrow && !token && !registrarKey) {
    cached = null;
    return cached;
  }

  const missing = [
    ['SECUREX_RPC', rpcUrl], ['SECUREX_ESCROW', escrow],
    ['SECUREX_TOKEN', token], ['SECUREX_REGISTRAR_KEY', registrarKey],
  ].filter(([, v]) => !v).map(([k]) => k);

  if (missing.length) {
    throw new Error(
      `SecureX is partly configured and cannot be used: missing ${missing.join(', ')}. ` +
        `Refusing a partial configuration -- ethers builds a contract object for the ` +
        `zero address without complaint, and every call would then revert with ` +
        `something that says nothing about the real problem.`,
    );
  }
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error(`SECUREX_CHAIN_ID must be a positive integer, got ${JSON.stringify(process.env.SECUREX_CHAIN_ID)}`);
  }

  cached = {
    sx: connect({
      rpcUrl: rpcUrl!, escrow: escrow!, token: token!,
      registrarKey: registrarKey!, chainId,
      // Devnet test money only (Securex.devnetIssue refuses other chains).
      issuer: process.env.SECUREX_ISSUER || undefined,
    }),
    escrow: escrow!,
    token: token!,
    chainId,
  };
  return cached;
}

/** For tests: forget the memoised connection so env changes take effect. */
export function resetSecurex(): void {
  cached = undefined;
}
