import { ethers } from 'ethers';
import { NONCE, MAX_CHARGE_SLOT, MAX_MILESTONE_SEQ, MAX_TOP_UP_SEQ } from './nonces';
import {
  parseAction, payloadFor, amountsOf, trancheOf, chainDealId, displayToBase, chargeActionName, type SecurexEnv, type DealForSigning,
} from './actions';
import { APPROVE_RIDER_TYPES, riderTableHash } from '@settlx/securex';

const env: SecurexEnv = {
  chainId: 90210n,
  escrow: '0x' + 'ee'.repeat(20),
  decimals: 6,
  platform: '0x' + 'aa'.repeat(20),
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: '0x' + 'cc'.repeat(20) },
    types: { Permit: [] },
    value: { owner, value, deadline, nonce: 0n },
  }),
};

const buyer = ethers.getAddress('0x' + '01'.repeat(20));
const seller = ethers.getAddress('0x' + '02'.repeat(20));
const deal: DealForSigning = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90',
  totalAmount: '62000.00',
  feeBps: 200,
  milestones: [{ seq: 1, pct: 30 }, { seq: 2, pct: 33 }, { seq: 3, pct: 37 }],
  buyer, seller,
};

describe('the nonce table', () => {
  it('gives every action of a deal its own nonce', () => {
    const all = [NONCE.activate, NONCE.release(1), NONCE.release(2), NONCE.dispute, NONCE.refund, NONCE.charge(1)];
    expect(new Set(all.map(String)).size).toBe(all.length);
  });

  it('gives each inspection order of each milestone its own charge nonce', () => {
    // What the charge domain needs: one number per (milestone, slot) across the whole table.
    const charges = [];
    for (let slot = 0; slot <= MAX_CHARGE_SLOT; slot++) for (let seq = 1; seq <= MAX_MILESTONE_SEQ; seq++) charges.push(NONCE.charge(seq, slot));
    expect(new Set(charges.map(String)).size).toBe(charges.length);
    // The escrow keeps operations apart by itself; the numbers stay apart too, so
    // one number names one step of a deal in logs and audits.
    const others = [NONCE.activate, NONCE.release(1), NONCE.release(99), NONCE.dispute, NONCE.refund,
      NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX];
    const all = [...charges, ...others];
    expect(new Set(all.map(String)).size).toBe(all.length);
    // Slot 0 is today's nonce: charges already signed keep working.
    expect(NONCE.charge(3, 0)).toBe(NONCE.charge(3));
    expect(NONCE.charge(3, 1)).toBe(1103n);
  });

  // A used charge nonce is read as "that order's fee was charged": out of
  // range, a milestone's charge would be another order's, e.g. milestone 101's
  // charge is milestone 1's slot-1 charge, 1101. Releases share the bound.
  it.each([0, 100, 101, 601, 700, 800, 901, 1900, -1, 1.5, NaN])('refuses milestone %p for a release or a charge', (seq) => {
    expect(() => NONCE.release(seq)).toThrow(/out of range/);
    expect(() => NONCE.charge(seq)).toThrow(/out of range/);
    expect(() => chargeActionName(seq)).toThrow(/out of range/);
  });

  it.each([-1, MAX_CHARGE_SLOT + 1, 0.5])('refuses charge slot %p', (slot) => {
    expect(() => NONCE.charge(1, slot)).toThrow(/out of range/);
    expect(() => chargeActionName(1, slot)).toThrow(/out of range/);
  });

  it.each([-1, MAX_TOP_UP_SEQ + 1, 2.5])('refuses top-up %p', (n) => {
    expect(() => NONCE.topUp(n)).toThrow(/out of range/);
  });

  it('keeps every release, charge, top-up and fixed nonce of a deal apart across the whole range', () => {
    const all: bigint[] = [NONCE.activate, NONCE.dispute, NONCE.refund, NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX];
    for (let seq = 1; seq <= MAX_MILESTONE_SEQ; seq++) {
      all.push(NONCE.release(seq));
      for (let slot = 0; slot <= MAX_CHARGE_SLOT; slot++) all.push(NONCE.charge(seq, slot));
    }
    for (let n = 0; n <= MAX_TOP_UP_SEQ; n++) all.push(NONCE.topUp(n));
    expect(new Set(all.map(String)).size).toBe(all.length);
  });
});

describe('the money, in base units', () => {
  it('takes ten per cent on top for the fund and the fee out of it', () => {
    const a = amountsOf(deal, 6);
    expect(a.total).toBe(62_000_000_000n);
    expect(a.buffer).toBe(6_200_000_000n);
    expect(a.fee).toBe(1_240_000_000n);
    expect(a.toFund).toBe(68_200_000_000n);
  });

  // Rounding each tranche and summing would miss the total by a unit or
  // two, and a deal that never releases its last unit never settles.
  it('gives the last milestone the remainder, so the tranches add up exactly', () => {
    const odd = { ...deal, totalAmount: '100.01', milestones: [{ seq: 1, pct: 33 }, { seq: 2, pct: 33 }, { seq: 3, pct: 34 }] };
    const total = amountsOf(odd, 6).total;
    const sum = [1, 2, 3].map((s) => trancheOf(odd, total, s)).reduce((a, b) => a + b, 0n);
    expect(sum).toBe(total);
  });

  it('refuses a deal whose milestones do not add up to 100%', () => {
    const bad = { ...deal, milestones: [{ seq: 1, pct: 50 }, { seq: 2, pct: 40 }] };
    expect(() => trancheOf(bad, 1000n, 1)).toThrow(/100/);
  });
});

describe('what each party signs', () => {
  it('reads action names from the URL', () => {
    expect(parseAction('activate')).toEqual({ kind: 'activate' });
    expect(parseAction('release-2')).toEqual({ kind: 'release', seq: 2 });
    expect(parseAction('charge-3')).toEqual({ kind: 'charge', seq: 3 });
    expect(parseAction('release-x')).toBeNull();
    expect(parseAction('steal')).toBeNull();
  });

  it('reads a charge slot after the milestone, and only on a charge', () => {
    expect(parseAction('charge-3-2')).toEqual({ kind: 'charge', seq: 3, slot: 2 });
    expect(parseAction('charge-3-9')).toBeNull();
    expect(parseAction('charge-3-0')).toBeNull();
    expect(parseAction('release-3-2')).toBeNull();
    expect(chargeActionName(3)).toBe('charge-3');
    expect(chargeActionName(3, 2)).toBe('charge-3-2');
  });

  it('reads only the numbers the nonce table holds, written as chargeActionName writes them', () => {
    expect(parseAction(`charge-3-${MAX_CHARGE_SLOT}`)).toEqual({ kind: 'charge', seq: 3, slot: MAX_CHARGE_SLOT });
    expect(parseAction(`charge-3-${MAX_CHARGE_SLOT + 1}`)).toBeNull();
    expect(parseAction('charge-3-10')).toBeNull();
    expect(parseAction(`release-${MAX_MILESTONE_SEQ}`)).toEqual({ kind: 'release', seq: MAX_MILESTONE_SEQ });
    for (const raw of ['release-0', 'charge-0', 'release-100', 'charge-901', 'release-03', 'charge-3-02']) {
      expect(parseAction(raw)).toBeNull();
    }
  });

  it("charges a later inspection order of a milestone with that order's nonce", async () => {
    const p = await payloadFor(env, deal, { kind: 'charge', seq: 3, slot: 1 }, { chargeAmount: 150_000_000n });
    expect(p.value.nonce).toBe(NONCE.charge(3, 1));
  });

  it('signs activation with the activate nonce, on the escrow domain', async () => {
    const p = await payloadFor(env, deal, { kind: 'activate' });
    expect(p.value).toEqual({ dealId: chainDealId(deal.id), nonce: NONCE.activate });
    expect(p.domain.verifyingContract).toBe(env.escrow);
    expect(p.domain.chainId).toBe(90210n);
  });

  it('releases a milestone to the seller, for its tranche, with its own nonce', async () => {
    const p = await payloadFor(env, deal, { kind: 'release', seq: 2 });
    expect(p.value).toEqual({
      dealId: chainDealId(deal.id), to: seller, amount: 20_460_000_000n, nonce: NONCE.release(2),
    });
  });

  it('asks the buyer to permit exactly the price plus the fund', async () => {
    const p = await payloadFor(env, deal, { kind: 'permit' });
    expect(p.value.owner).toBe(buyer);
    expect(p.value.value).toBe(68_200_000_000n);
  });

  it('charges the fund to the SettlX seat, for the stated amount', async () => {
    const p = await payloadFor(env, deal, { kind: 'charge', seq: 3 }, { chargeAmount: 150_000_000n });
    expect(p.value).toEqual({ dealId: chainDealId(deal.id), to: env.platform, amount: 150_000_000n, nonce: NONCE.charge(3) });
  });

  // Two signers of one action must sign the same bytes, without talking.
  it('builds the same payload every time for the same action', async () => {
    const a = await payloadFor(env, deal, { kind: 'release', seq: 1 });
    const b = await payloadFor(env, deal, { kind: 'release', seq: 1 });
    expect(JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
      .toBe(JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  });

  it('refuses a payload for a party that has not registered a deal key', async () => {
    await expect(payloadFor(env, { ...deal, seller: null }, { kind: 'release', seq: 1 })).rejects.toThrow(/seller/);
    await expect(payloadFor(env, { ...deal, buyer: null }, { kind: 'permit' })).rejects.toThrow(/buyer/);
  });
});

describe('display amounts', () => {
  it('convert to base units, rounding a seventh decimal down rather than up', () => {
    expect(displayToBase('150.0000000', 6)).toBe(150_000_000n);
    expect(displayToBase('12.3456789', 6)).toBe(12_345_678n);
    expect(displayToBase('7', 6)).toBe(7_000_000n);
  });
});

describe('the rider step', () => {
  it("parses 'rider' and builds the ApproveRider payload over the table's hash, with the rider nonce", async () => {
    expect(parseAction('rider')).toEqual({ kind: 'rider' });
    const rider = { payee: '0x' + 'ab'.repeat(20), nonces: [101n], amounts: [5n] };
    const p = await payloadFor(env, deal, { kind: 'rider' }, { rider });
    expect(p.types).toEqual(APPROVE_RIDER_TYPES);
    expect(p.value).toEqual({ dealId: chainDealId(deal.id), payee: rider.payee, tableHash: riderTableHash([101n], [5n]), nonce: 1n });
  });
  it('refuses to build it without a table', async () => {
    await expect(payloadFor(env, deal, { kind: 'rider' })).rejects.toThrow(/table/);
  });
});
