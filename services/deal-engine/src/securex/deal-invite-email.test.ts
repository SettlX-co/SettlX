// POST /v1/securex/deals records the deal row first and puts it on chain after; a failure in between leaves an orphan
// DRAFT. The invitation email names the deal, so it is queued only after the last step that can fail, never inside
// repo.create (review I-3). server.ts cannot be loaded in a test (it starts the server), so the route is read, as
// securex/relay.test.ts reads the relay routes. POST /v1/deals keeps the hook inside create: create is its last step.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const server = readFileSync(join(__dirname, '..', 'server.ts'), 'utf8');
const handler = (route: string) => {
  const start = server.indexOf(`app.post('${route}'`);
  expect(start).toBeGreaterThan(-1);
  const end = server.indexOf('\napp.', start + 1);
  return server.slice(start, end < 0 ? undefined : end);
};

describe('the invitation email on the deal creation routes', () => {
  it('POST /v1/securex/deals opts out of the hook in create and queues after milestones and the chain, before the attach and the audit', () => {
    const body = handler('/v1/securex/deals');
    expect(body).toMatch(/repo\.create\(\{[\s\S]*?\}, \{ queueInviteEmail: false \}\)/);
    const at = (m: string) => { const i = body.indexOf(m); expect([m, i]).not.toEqual([m, -1]); return i; };
    const queued = at('repo.queueInviteEmailsForDeal(');
    expect(queued).toBeGreaterThan(at('repo.replaceMilestones('));
    expect(queued).toBeGreaterThan(at('cfg.sx.createDeal('));
    // Right after the chain call: the deal is then live, and the escrow attach or the audit failing must not skip it.
    expect(queued).toBeLessThan(at('repo.attachSecurexEscrow('));
    expect(queued).toBeLessThan(at("'SECUREX_DEAL_CREATED'"));
    // Once, and only on the success path: not in a catch that answers a failure.
    expect(body.split('repo.queueInviteEmailsForDeal(').length).toBe(2);
    const reply201 = body.indexOf('reply.code(201)');
    expect(queued).toBeLessThan(reply201);
    expect(body.lastIndexOf('catch', queued)).toBeLessThan(at('cfg.sx.createDeal('));
  });

  it('POST /v1/deals keeps the hook inside create (create is its last step that can fail)', () => {
    const body = handler('/v1/deals');
    expect(body).toContain('repo.create({');
    expect(body).not.toContain('queueInviteEmail: false');
  });
});
