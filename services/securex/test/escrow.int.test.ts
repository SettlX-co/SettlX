import { assertMatchesCore } from '../src/typed-data';

/**
 * What can be checked without a chain.
 *
 * The settlement flow itself is `scripts/e2e.ts`, because it talks to a shared
 * live node and takes half a minute -- not because it is unreliable. It used
 * to be, and the cause was ethers reusing a dead HTTP connection rather than
 * anything about the chain or the test runner; `src/provider.ts` carries the
 * fix and `scripts/e2e.ts` carries the diagnosis.
 */
describe('the EIP-712 definitions', () => {
  it('have not drifted from @securex/core', () => {
    // The literals in typed-data.ts must equal the chain repo's source of
    // truth. If they ever do not, every counterparty signature recovers to a
    // random address and DealEscrow reverts with "not a party" -- which reads
    // like an authorisation bug and is a typo in a struct.
    let core;
    try {
      core = require('@securex/core');
    } catch {
      throw new Error(
        '@securex/core is not linked. This check is the only thing standing ' +
          'between a struct typo and an unreleasable deal, so it must not be skipped.',
      );
    }
    expect(() => assertMatchesCore(core)).not.toThrow();
  });
});
