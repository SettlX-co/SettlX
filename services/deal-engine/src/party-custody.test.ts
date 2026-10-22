import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * PARTY_CUSTODY=vault must not report healthy.
 *
 * `resolvePartyAddress` will hand the escrow an address the counterparty
 * derived from their own vault. The signing path has NOT been inverted to
 * match: `release.orchestrator` still passes PLATFORM_SIGNER to
 * `authorizeEntry` for the party seats, and the platform cannot produce a
 * signature for an address whose key it does not hold.
 *
 * So a deal created in this mode activates, takes the buyer's money, and can
 * then be neither released nor refunded. The failure is silent when it is
 * caused and total when it is found.
 *
 * `doctor.ts` reported this as `ok — parties hold their own keys`, which is
 * the most dangerous thing a health check can do: it is the sentence an
 * operator reads just before switching it on.
 *
 * These tests are source-pinned rather than behavioural because running the
 * doctor needs a database, a chain and a dozen secrets. What they guard is
 * the wording and the severity, which is the whole of the defect.
 */

const doctor = () => readFileSync(join(__dirname, 'doctor.ts'), 'utf8');

/** The PARTY_CUSTODY branch, isolated from the rest of the file. */
function custodyBranch(): string {
  const src = doctor();
  const start = src.indexOf("const custody = (process.env.PARTY_CUSTODY");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\n  for (const stale', start);
  return src.slice(start, end > start ? end : start + 2000);
}

describe('the PARTY_CUSTODY health check', () => {
  it('DOES NOT REPORT VAULT AS OK', () => {
    // The exact regression. A line reading "ok" beside this setting is an
    // invitation to turn it on.
    const branch = custodyBranch();
    const vaultArm = branch.slice(branch.indexOf("custody === 'vault'"));
    const arm = vaultArm.slice(0, vaultArm.indexOf('} else {'));

    expect(arm).not.toContain('line(OK');
    expect(arm).toContain('line(BAD');
  });

  it('says what actually breaks, not that something is unsupported', () => {
    // An operator who reads "not supported" tries it anyway. One who reads
    // "deals cannot be released or refunded" does not.
    const arm = custodyBranch();
    expect(arm).toMatch(/CANNOT BE RELEASED OR REFUNDED/i);
    expect(arm).toMatch(/PLATFORM_SIGNER/);
  });

  it('adds it to the problem list, so the exit status reflects it', () => {
    // `line(BAD, …)` prints. Only `problems.push` makes the checkup fail,
    // and a checkup that prints a disaster and exits zero is one CI ignores.
    const vaultArm = custodyBranch();
    const arm = vaultArm.slice(vaultArm.indexOf("custody === 'vault'"));
    expect(arm.slice(0, arm.indexOf('} else {'))).toContain('problems.push');
  });

  it('still warns about platform custody rather than calling it ok', () => {
    // The other mode is not healthy either -- under `platform` the escrow's
    // 2-of-3 is a database rule, not a chain rule. It is merely the one that
    // works, which is a different thing from being right.
    const branch = custodyBranch();
    const platformArm = branch.slice(branch.indexOf("custody === 'platform'"));
    expect(platformArm.slice(0, platformArm.indexOf('} else if'))).toContain('line(WARN');
  });

  it('PINS THE CLAIM AGAINST THE ORCHESTRATOR THAT MAKES IT TRUE', () => {
    // The warning is only honest while the signing path really does use
    // PLATFORM_SIGNER for party seats. If somebody inverts it, this test
    // fails and the warning has to be revisited rather than left standing as
    // a permanent scare about a problem that was fixed.
    const orchestrator = readFileSync(join(__dirname, 'release.orchestrator.ts'), 'utf8');
    expect(orchestrator).toContain('platformSigner()');
  });
});
