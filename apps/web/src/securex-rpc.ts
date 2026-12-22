/**
 * The SecureX RPC, through the deployment's own proxy (deal-engine /v1/securex/rpc, eth_* methods only).
 *
 * Absolute, because ethers will not take a path: `new JsonRpcProvider('/rpc')` fails with "unsupported protocol" at
 * the first call. Resolved against the page's own origin, so it stays same-origin and behind the same proxy.
 */
export const RPC_URL = new URL(
  import.meta.env.VITE_SECUREX_RPC ?? `${import.meta.env.VITE_API_BASE ?? 'http://localhost:3000'}/v1/securex/rpc`,
  window.location.origin,
).toString();
