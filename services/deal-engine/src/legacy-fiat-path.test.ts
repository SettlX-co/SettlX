/**
 * The old fiat deal path stays gone (platform modes part C): a fiat deal was
 * funded by a deal-scoped bank transfer request, finalising stopped at
 * AWAITING_FUNDING until it was confirmed, and each release both credited the
 * seller the released tokens and queued a PAYOUT wire. A public fiat deal is
 * now funded from what its wires issued to the buyer's deal address and its
 * seller is paid once, by a wire order. Read off server.ts, as the coverage
 * tests do.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const server = readFileSync(join(__dirname, 'server.ts'), 'utf8');

it('no release queues a wire on top of the released tokens', () => {
  expect(server).not.toMatch(/direction:\s*'PAYOUT'/);
});

it('finalising never stops at AWAITING_FUNDING for a bank transfer', () => {
  expect(server).not.toContain('AWAITING_FUNDING');
});

it('a transfer request is never created for a deal', () => {
  const calls = [...server.matchAll(/createBankTransferRequest\(\{([^}]*)\}/g)].map((m) => m[1]);
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) expect(c).not.toMatch(/dealId/);
});
