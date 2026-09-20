/**
 * `Buffer`, in the browser.
 *
 * `@securex/core` is the chain repo's cryptography behind a package boundary,
 * and it is written against Node's `Buffer` throughout -- ECIES wrapping,
 * Shamir shares, commitments. That is correct for its first callers, which
 * are a hardhat test suite and a service, and it is not something to "fix" by
 * rewriting a cipher's I/O types in a second place: a divergent copy of
 * crypto code is invisible until it produces bytes nobody can read.
 *
 * So the browser gets a `Buffer` instead. This must be imported for side
 * effects BEFORE anything that reaches the core -- which is why it sits at
 * the top of each entry point rather than inside the module that needs it.
 * Imported later, the failure is `Buffer is not defined` thrown from inside a
 * crypto call, which reads like a bundling problem rather than an ordering
 * one.
 */
import { Buffer } from 'buffer';

if (typeof globalThis.Buffer === 'undefined') {
  (globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
}
