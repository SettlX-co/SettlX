import { ethers } from 'ethers';
import { MAX_RIDER_ENTRIES, RiderTableError } from './typed-data';

/** SecureX's chain id. Pinned so a misconfigured RPC URL fails loudly. */
export const SECUREX_CHAIN_ID = 90210;

/**
 * One provider, and one place the polling interval is set.
 *
 * `pollingInterval` is a PROPERTY, not a constructor option. Passing it into
 * the constructor is accepted and silently ignored -- which is how a chain
 * that mines in two seconds came to take about forty seconds per confirmation.
 * The block time is 2s, so poll a little under it.
 *
 * `staticNetwork` stops ethers re-querying `eth_chainId` before every call.
 * On a chain that produces a block only when there is something to put in one,
 * that chatter is most of the traffic the node ever sees.
 */
export function makeProvider(rpcUrl: string, chainId = SECUREX_CHAIN_ID): ethers.JsonRpcProvider {
  const p = new ethers.JsonRpcProvider(request(rpcUrl), { chainId, name: 'securex' }, {
    staticNetwork: true,
  });
  p.pollingInterval = 1000;
  return p;
}

/**
 * An HTTP request that does not reuse connections, and says when it failed.
 *
 * ethers v6 sends JSON-RPC through `fetch`, which on modern Node is undici,
 * which keeps connections alive and reuses them. A reused connection the far
 * end has quietly dropped does not fail fast, and with no timeout configured
 * it does not fail at all -- one run in this package surfaced
 * `UND_ERR_CONNECT_TIMEOUT` where the others simply hung.
 *
 * **This is NOT the fix for the intermittent settlement stall**, though it was
 * believed to be for a while. That was `tx.wait()` waiting on a block this
 * chain had no reason to produce; see `awaitReceipt` in `escrow.ts`. This
 * change stands on its own smaller merit: a relay should get an error rather
 * than silence when a connection has gone stale.
 *
 * `Connection: close` costs a handshake per request. A settlement flow makes
 * tens of requests, not thousands.
 */
function request(rpcUrl: string): ethers.FetchRequest {
  const req = new ethers.FetchRequest(rpcUrl);
  req.setHeader('Connection', 'close');
  // A ceiling on a single RPC call. Receipt polling has its own, much longer
  // deadline; this one only stops an individual request from hanging.
  req.timeout = 20_000;
  return req;
}

/**
 * Zero gas, stated at every send rather than relied on as a default.
 *
 * `gasPrice: 0` is what a zero-base-fee chain expects. The explicit `gasLimit`
 * skips an `eth_estimateGas` round trip that cannot fail usefully here.
 */
export const ZERO_GAS = { gasPrice: 0 } as const;
export const GAS_CREATE = { ...ZERO_GAS, gasLimit: 900_000 };
export const GAS_CALL = { ...ZERO_GAS, gasLimit: 250_000 };
/** `purge` also erases a rider: up to 2 x 99 storage slots cleared (DealEscrow MAX_RIDER_ENTRIES). */
export const GAS_PURGE = { ...ZERO_GAS, gasLimit: 2_000_000 };
/**
 * `setRider` writes two storage slots per entry, about 46.7k gas an entry in all (the contract's 99-entry test
 * measures 4.62M); the contract test bounds it at this. An entry count the escrow would refuse has no honest limit.
 */
export const gasForRider = (entries: number) => {
  if (!Number.isInteger(entries) || entries < 1 || entries > MAX_RIDER_ENTRIES) {
    throw new RiderTableError(`a rider has 1 to ${MAX_RIDER_ENTRIES} entries, not ${entries}`);
  }
  return { ...ZERO_GAS, gasLimit: 200_000 + 60_000 * entries };
};

/**
 * A call carrying a hybrid signature (ECDSA + ML-DSA-65) verifies a post-quantum signature on chain: 4.72M gas
 * worst case each (the chain repo's measurement), about 7.4M for a typical two-signer call. One class for all of them.
 */
export const GAS_HYBRID = { ...ZERO_GAS, gasLimit: 12_000_000 };
/** createHybrid: create plus the verifier snapshot and three seat commitments. */
export const GAS_CREATE_HYBRID = { ...ZERO_GAS, gasLimit: 1_200_000 };

/** Longer than a bare 65-byte ECDSA signature: a hybrid one. */
export const isHybridSignature = (sig: string) => ethers.dataLength(sig) > 65;

/** `base` for ECDSA-only signatures, GAS_HYBRID as soon as one of them is hybrid. */
export const gasForSignatures = (base: { gasPrice: 0; gasLimit: number }, sigs: string[]) =>
  (sigs.some(isHybridSignature) ? GAS_HYBRID : base);

/** A hybrid setRider: the rider's own gas plus one post-quantum verify (the seller's ApproveRider). */
export const gasForHybridRider = (entries: number) => ({ ...ZERO_GAS, gasLimit: gasForRider(entries).gasLimit + 5_000_000 });


/**
 * Wait for a receipt by ASKING for it, not by waiting to be told.
 *
 * Exported because anything talking to this chain needs it, not just this
 * package. `tx.wait()` subscribes to new blocks and re-checks on each one,
 * which is correct on a chain with a block schedule and wrong on SecureX:
 * `xemptyblockperiodseconds: 86400` means a block when a transaction arrives
 * and then nothing for a day. If the block carrying the transaction is
 * produced before `wait()` has subscribed, no further block ever comes and
 * the caller sits forever on a receipt that is already on the chain.
 *
 * Intermittent, invisible, and it has now been hit twice -- once inside this
 * package and once in a browser that built its own contract calls and used
 * `tx.wait()` directly. Hence an export rather than a private helper: the
 * second occurrence was a copy of the mistake, not a new one.
 */
export async function awaitReceipt(
  provider: ethers.Provider,
  txHash: string,
  timeoutMs = 150_000,
  pollMs = 1000,
): Promise<ethers.TransactionReceipt> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rc = await provider.getTransactionReceipt(txHash);
    if (rc) {
      if (rc.status === 0) {
        throw Object.assign(new Error(`transaction reverted: ${txHash}`), {
          code: 'CALL_EXCEPTION', receipt: rc,
        });
      }
      return rc;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `no receipt for ${txHash} within ${timeoutMs}ms. It may still be mined: ` +
          `read the state before deciding anything, and do not resend blindly.`,
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
