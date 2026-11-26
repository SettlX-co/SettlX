import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { MAX_CHARGE_SLOT, MAX_TOP_UP_SEQ, NONCE } from './nonces';
import type { DealForSigning, SecurexEnv } from './actions';
import { activateNonceRefusal, expectedRelease, releaseMismatch, releaseNonceSeq, wholeNumber } from './relay';

const env: SecurexEnv = {
  chainId: 90210n,
  escrow: '0x' + 'ee'.repeat(20),
  decimals: 6,
  platform: '0x' + 'aa'.repeat(20),
  permitPayload: async () => { throw new Error('no permit here'); },
};
const seller = ethers.getAddress('0x' + '02'.repeat(20));
const deal: DealForSigning = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90',
  totalAmount: '62000.00',
  feeBps: 200,
  milestones: [{ seq: 1, pct: 30 }, { seq: 2, pct: 33 }, { seq: 3, pct: 37 }],
  buyer: ethers.getAddress('0x' + '01'.repeat(20)),
  seller,
};
const SEQS = deal.milestones.map((m) => m.seq);

/** Every nonce an action other than a release can be signed with, on a deal with milestones 1 to 3. */
function otherActionsNonces(): bigint[] {
  const out = [NONCE.activate, NONCE.dispute, NONCE.refund, NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX];
  for (let slot = 0; slot <= MAX_CHARGE_SLOT; slot++) for (const seq of [1, 2, 3, 99]) out.push(NONCE.charge(seq, slot));
  for (let n = 0; n <= MAX_TOP_UP_SEQ; n++) out.push(NONCE.topUp(n));
  return out;
}

describe('a nonce or an amount in a relay body', () => {
  it('is a whole number, given as a number or a decimal string', () => {
    expect(wholeNumber(101)).toBe(101n);
    expect(wholeNumber('1001')).toBe(1001n);
    expect(wholeNumber('0')).toBe(0n);
    for (const raw of [-1, 1.5, '1.5', '-1', '0x65', '1e3', ' 1', '01', '', null, undefined, {}, Number.MAX_SAFE_INTEGER + 2]) {
      expect(wholeNumber(raw)).toBeNull();
    }
  });
});

describe('the relayed activation', () => {
  it('takes the activation nonce, and none given as that one', () => {
    expect(activateNonceRefusal('1')).toBeNull();
    expect(activateNonceRefusal(1)).toBeNull();
    expect(activateNonceRefusal(undefined)).toBeNull();
  });

  // A used nonce reads as "that action happened": an activation signed with a
  // charge's or a top-up's nonce would make SettlX read that fee as paid.
  it("refuses every other action's nonce with a 409 and a code", () => {
    for (const n of [...otherActionsNonces().filter((x) => x !== NONCE.activate), NONCE.release(1), NONCE.release(99), 2n]) {
      expect(activateNonceRefusal(n.toString())).toMatchObject({ status: 409, code: 'RELAY_NONCE_REFUSED' });
    }
  });

  it('refuses a nonce that is not a whole number', () => {
    expect(activateNonceRefusal('1.0')).toMatchObject({ status: 400 });
    expect(activateNonceRefusal('abc')).toMatchObject({ status: 400 });
  });
});

describe('the relayed release', () => {
  it("takes the release nonce of one of the deal's milestones, and says which", () => {
    expect(releaseNonceSeq('101', SEQS)).toEqual({ seq: 1, nonce: 101n });
    expect(releaseNonceSeq(103, SEQS)).toEqual({ seq: 3, nonce: 103n });
  });

  it("refuses the charge, top-up, destroy, dispute, refund and activation nonces with a 409 and a code", () => {
    for (const n of otherActionsNonces()) {
      const r = releaseNonceSeq(n.toString(), SEQS);
      expect('refusal' in r && r.refusal).toMatchObject({ status: 409, code: 'RELAY_NONCE_REFUSED' });
    }
  });

  it('refuses the release nonce of a milestone the deal does not have, and the numbers around the release range', () => {
    for (const n of [NONCE.release(4), NONCE.release(99), 100n, 200n, 2n, 10n ** 76n + 101n]) {
      const r = releaseNonceSeq(n.toString(), SEQS);
      expect('refusal' in r && r.refusal).toMatchObject({ status: 409, code: 'RELAY_NONCE_REFUSED' });
    }
    const r = releaseNonceSeq('one', SEQS);
    expect('refusal' in r && r.refusal).toMatchObject({ status: 400 });
  });

  it("pays what payloadFor's release of the milestone pays: its tranche, to the deal's seller", async () => {
    // 62,000.00 at six decimals: 30% and 33%, the last milestone what remains.
    expect(await expectedRelease(env, deal, 1)).toEqual({ to: seller, amount: 18_600_000_000n, nonce: 101n });
    expect(await expectedRelease(env, deal, 3)).toEqual({ to: seller, amount: 62_000_000_000n - 18_600_000_000n - 20_460_000_000n, nonce: 103n });
  });

  it('is refused unless it pays exactly that amount to exactly that address', async () => {
    const expected = await expectedRelease(env, deal, 1);
    expect(releaseMismatch({ to: seller.toLowerCase(), amount: '18600000000' }, expected)).toBeNull();
    for (const body of [
      { to: seller, amount: '1' },
      { to: seller, amount: '18600000001' },
      { to: deal.buyer, amount: '18600000000' },
      { to: 'not an address', amount: '18600000000' },
    ]) {
      expect(releaseMismatch(body, expected)).toMatchObject({ status: 409, code: 'RELAY_RELEASE_MISMATCH' });
    }
    expect(releaseMismatch({ to: seller, amount: '1.5' }, expected)).toMatchObject({ status: 400 });
  });
});

describe('the relay routes in server.ts', () => {
  // server.ts cannot be loaded in a test (it starts the server), so its
  // routes are read, as error-code-coverage.test.ts reads them.
  const server = readFileSync(join(__dirname, '..', 'server.ts'), 'utf8');
  const handler = (route: string) => {
    const start = server.indexOf(`app.post('${route}'`);
    expect(start).toBeGreaterThan(-1);
    const end = server.indexOf('\napp.', start + 1);
    return server.slice(start, end < 0 ? undefined : end);
  };
  const order = (body: string, marks: string[]) => {
    const at = marks.map((m) => body.indexOf(m));
    at.forEach((i, k) => expect([marks[k], i]).not.toEqual([marks[k], -1]));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  };

  it('activate: a party of a deal in the database or SettlX, with the activation nonce only', () => {
    const body = handler('/v1/securex/deals/:dealId/activate');
    order(body, ['await relayedDeal(', 'resolveApprover(', 'activateNonceRefusal(', 'riderBeforeActivation(', 'cfg.sx.activateDeal(']);
    expect(body).toContain('cfg.sx.activateDeal(dealId, NONCE.activate,');
  });

  // A linked sale's escrow funded outside the engine gets its rider here or is not activated (spec D1); the refusal is
  // answered before the try whose catch echoes the relay's own message.
  it("activate: a linked sale's rider is made sure of before the escrow is activated, and refused on its own", () => {
    const body = handler('/v1/securex/deals/:dealId/activate');
    order(body, ['riderBeforeActivation(', 'if (riderRefusal) return reply.code(riderRefusal.status).send(riderRefusal.body);', 'try {']);
  });

  // Final review M6: the escrow's parties, total and released amount are a party's or SettlX's to read.
  it('read: a party of a deal in the database or SettlX, before the escrow is read', () => {
    const start = server.indexOf("app.get('/v1/securex/deals/:dealId'");
    expect(start).toBeGreaterThan(-1);
    const body = server.slice(start, server.indexOf('\napp.', start + 1));
    order(body, ['await relayedDeal(', "resolveApprover(req, reply, deal, ['SETTLX', 'BUYER', 'SELLER'])", 'cfg.sx.readDeal(']);
  });

  // Final review I1: the trader signs the carve-out again on an accepted sale; nothing is kept before the gate passes,
  // and the audit is on the platform log with the sale alone.
  it('rider: the caller and the sale checked by the gate before the signature is kept, the audit on the platform log', () => {
    const body = handler('/v1/deals/:id/rider');
    order(body, ['loadDealForCaller(', 'riderResignGate(', 'repo.savePartySignature(', "repo.recordAudit(null, u.userId, 'B2B_RIDER_RESIGNED', { saleDealId: id })"]);
    expect(body).not.toContain('tableHash');
  });

  it("release: a party or SettlX, a milestone's release nonce, the inspection gate, then exactly that milestone's release", () => {
    const body = handler('/v1/securex/deals/:dealId/release');
    order(body, [
      'await relayedDeal(', 'resolveApprover(', 'releaseNonceSeq(', 'inspectionBlocksRelease(', 'expectedRelease(', 'releaseMismatch(', 'cfg.sx.releaseTo(',
    ]);
    // What is sent is what was checked, never the body's own values.
    expect(body).toContain('cfg.sx.releaseTo(dealId, expected.to, expected.amount, expected.nonce, sigs)');
  });

  // A relayed release pays the same release nonce as the cosign route, so whichever lands is the milestone's only
  // release: it must leave the database where cosign would, or the milestone stays ACCEPTED and the deal ACTIVE for ever.
  it('release: once it lands, the bookkeeping of the cosign route, through the same function', () => {
    const body = handler('/v1/securex/deals/:dealId/release');
    order(body, ['cfg.sx.releaseTo(', "state === 'Settled'", 'recordMilestoneReleased(milestoneReleasedDeps, deal.id, m, txHash, allReleased)']);
    // The row's state is the state machine's (maybeComplete), never written past it.
    expect(body).not.toContain('setSecurexDealState(');
    const cosign = handler('/v1/deals/:id/milestones/:seq/release/cosign');
    order(cosign, ['orch.releaseMilestone(', 'recordMilestoneReleased(milestoneReleasedDeps, id, m, txHash, allReleased)']);
    // The bookkeeping lives in milestone-released.ts only, not copied into either route.
    for (const b of [body, cosign]) {
      for (const step of ['closeInspectionOnRelease(', 'markMilestoneProposalExecuted(', 'maybeComplete(', 'closeEscrow(']) expect(b).not.toContain(step);
    }
  });

  it('activate: once it lands, the activation of the finalise route for a deal provisioned at finalisation, and its inspection orders either way', () => {
    const body = handler('/v1/securex/deals/:dealId/activate');
    order(body, ['cfg.sx.activateDeal(', 'await finalizeRelayedActivation(deal, dealId)']);
    expect(body).not.toContain('setSecurexDealState(');
    const start = server.indexOf('async function finalizeRelayedActivation(');
    expect(start).toBeGreaterThan(-1);
    const fn = server.slice(start, server.indexOf('\n}\n', start));
    order(fn, ["deal.state === 'ACCEPTED'", 'await finalizeActivation(deal.id)', "setSecurexDealState(chainDealId, 'ACTIVE')", 'await openInspectionOrders(deal.id)']);
    const finalize = server.slice(server.indexOf('async function finalizeActivation('), server.indexOf('async function activateDeal('));
    order(finalize, ["repo.finaliseWithLinkedPurchase(dealId, 'settlx+delubac')", 'await openInspectionOrders(dealId)']);
  });
});
