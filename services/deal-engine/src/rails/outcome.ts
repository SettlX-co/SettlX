/**
 * A transaction that certainly never reached the chain: refused before it
 * was sent (a co-signer refusal, a failed simulation, a rejected send) or
 * included and reverted, which changes nothing. Any other failure after a
 * transaction was handed to the network leaves its outcome unknown, and the
 * caller must look on the chain before deciding (reserves/runner.ts).
 */
export class NotSent extends Error {}

/** `e` as NotSent, keeping its message; NotSent itself is returned as is. */
export function notSent(e: unknown): NotSent {
  if (e instanceof NotSent) return e;
  return new NotSent(String((e as Error)?.message ?? e), { cause: e });
}
