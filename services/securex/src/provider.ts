import { ethers } from 'ethers';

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
 * An HTTP request that does not reuse connections, and says when it has failed.
 *
 * ethers v6 sends JSON-RPC through `fetch`, which on modern Node is undici,
 * which keeps connections alive and reuses them. A reused connection that the
 * other end has quietly dropped does not fail fast: the request sits until
 * something times out, and with no timeout configured, "something" was the
 * caller's patience. That is what an intermittent settlement stall turned out
 * to be -- one run in three, reproducible with the reverse proxy removed
 * entirely, and diagnosed only when a run finally surfaced the underlying
 * `UND_ERR_CONNECT_TIMEOUT` instead of hanging.
 *
 * It is worth being clear about what this is NOT, because two plausible
 * suspects were measured and cleared. It is not the node: during a stall the
 * validator sat under 1% CPU with ZERO pending transactions, producing a block
 * per transaction. It is not the RPC rate limiter: disabling it reproduced the
 * stall unchanged.
 *
 * `Connection: close` costs a TCP and TLS handshake per request. A settlement
 * flow makes tens of requests, not thousands, and a handshake is worth
 * paying for a relay that never hangs.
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
