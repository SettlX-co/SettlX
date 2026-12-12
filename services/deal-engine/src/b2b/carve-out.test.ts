import { ethers } from 'ethers';
import { RiderTableError, riderTableHash } from '@settlx/securex';
import {
  NoCollectionAddressError, carveOutDecimals, carveOutRef, carveOutVerdict, riderAcceptGate, riderResignGate, riderSignGate, riderTable,
  sameRider,
} from './carve-out';
import { RIDER_SIGNATURE_REQUIRED } from './refusals';
import { payloadFor, type RiderTable, type SecurexEnv } from '../securex/actions';
import { checkApprovalSignature, type ApprovalDeal, type ApprovalDeps } from '../securex/approvals';

const PAYEE = '0x' + 'ab'.repeat(20);

describe("a back-to-back sale's rider table", () => {
  it('is the purchase amounts in base units, keyed by each milestone release nonce, in seq order', () => {
    const t = riderTable([{ seq: 2, trancheAmount: '350.00' }, { seq: 1, trancheAmount: '500.5' }], 6, PAYEE);
    expect(t).toEqual({ payee: ethers.getAddress(PAYEE), nonces: [101n, 102n], amounts: [500_500_000n, 350_000_000n] });
  });

  it('rounds a stored amount down to the token, as the DUE row will', () => {
    expect(riderTable([{ seq: 1, trancheAmount: '1.1234567' }], 6, PAYEE).amounts).toEqual([1_123_456n]);
  });

  it('refuses a milestone without an amount, no milestone at all, or no address', () => {
    expect(() => riderTable([{ seq: 1, trancheAmount: null }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '0' }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([], 6, PAYEE)).toThrow(/no milestones/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '1' }], 6, ethers.ZeroAddress)).toThrow(/collection address/);
  });

  it('compares two tables entry by entry, the payee whatever its case', () => {
    const a = riderTable([{ seq: 1, trancheAmount: '1' }], 6, PAYEE);
    expect(sameRider(a, { ...a, payee: a.payee.toLowerCase() })).toBe(true);
    expect(sameRider(a, { ...a, amounts: [2n] })).toBe(false);
    expect(sameRider(a, { ...a, nonces: [102n] })).toBe(false);
  });
});

describe('a carve-out on chain', () => {
  const on = { payee: PAYEE, releaseNonceUsed: true, carveOut: 500n };
  it('is paid once its release nonce is spent and the escrow holds the same amount for the collection address', () => {
    expect(carveOutVerdict(on, { amount: 500n }, PAYEE.toUpperCase().replace('0X', '0x'))).toBe('PAID');
  });
  it('is not released while the nonce is unspent', () => {
    expect(carveOutVerdict({ ...on, releaseNonceUsed: false }, { amount: 500n }, PAYEE)).toBe('NOT_RELEASED');
  });
  it('is a mismatch when the amount or the payee differs', () => {
    expect(carveOutVerdict(on, { amount: 501n }, PAYEE)).toBe('MISMATCH');
    expect(carveOutVerdict({ ...on, payee: '0x' + 'cd'.repeat(20) }, { amount: 500n }, PAYEE)).toBe('MISMATCH');
  });
  it('is referenced by the escrow deal and the release nonce', () => {
    expect(carveOutRef('0xABCD', 2)).toBe('carveout:0xabcd:102');
  });
});

describe('the decimals a carve-out is converted with', () => {
  it("are the DUE rows', once they agree with the sale token's", () => {
    expect(carveOutDecimals({ saleToken: 6, dueRows: 6 })).toBe(6);
  });
  // A DUE row converted with other decimals than its carve-out could never be paid (carveOutVerdict MISMATCH).
  it('refuse to build a table when the two differ', () => {
    expect(() => carveOutDecimals({ saleToken: 18, dueRows: 6 })).toThrow(RiderTableError);
  });
});

describe("the rider table's own refusals", () => {
  it('are RiderTableErrors, which a route may show the trader', () => {
    expect(() => riderTable([{ seq: 1, trancheAmount: null }], 6, PAYEE)).toThrow(RiderTableError);
    expect(() => riderTable([], 6, PAYEE)).toThrow(RiderTableError);
    expect(() => riderTable([{ seq: 1, trancheAmount: '1' }], 6, ethers.ZeroAddress)).toThrow(RiderTableError);
    expect(() => riderTable([{ seq: 100, trancheAmount: '1' }], 6, PAYEE)).toThrow(RiderTableError);
    expect(() => riderTable([{ seq: 1, trancheAmount: '1' }, { seq: 1, trancheAmount: '2' }], 6, PAYEE)).toThrow(RiderTableError);
  });
});

const TABLE = { payee: ethers.getAddress(PAYEE), nonces: [101n, 102n], amounts: [600_000_000n, 300_000_000n] };
const quiet = () => {};

describe("the rider's sign route", () => {
  it('refuses the end buyer as on any other deal, without reading anything', async () => {
    const readTable = jest.fn(async () => TABLE);
    const g = await riderSignGate('BUYER', readTable, quiet);
    expect(g).toEqual({ ok: false, refusal: { status: 403, error: "only the sale's seller signs its supplier's carve-out" } });
    expect(readTable).not.toHaveBeenCalled();
  });

  it('hands the trader the table rebuilt from the purchase', async () => {
    expect(await riderSignGate('SELLER', async () => TABLE, quiet)).toEqual({ ok: true, rider: TABLE });
  });

  it('answers 404 on a sale with no purchase linked', async () => {
    expect(await riderSignGate('SELLER', async () => null, quiet)).toMatchObject({ ok: false, refusal: { status: 404 } });
  });

  it('answers 409 with the reason without a hot wallet, or for a table the escrow would refuse', async () => {
    const noHot = await riderSignGate('SELLER', async () => { throw new NoCollectionAddressError(); }, quiet);
    expect(noHot).toEqual({ ok: false, refusal: { status: 409, error: new NoCollectionAddressError().message } });
    const bad = await riderSignGate('SELLER', async () => { throw new RiderTableError('purchase milestone 2 has no amount'); }, quiet);
    expect(bad).toEqual({ ok: false, refusal: { status: 409, error: 'purchase milestone 2 has no amount' } });
  });

  it('keeps any other failure to itself: a generic 502, the detail in the log', async () => {
    const warn = jest.fn();
    const g = await riderSignGate('SELLER', async () => { throw new Error('could not reach http://10.0.0.5:8545'); }, warn);
    expect(g).toMatchObject({ ok: false, refusal: { status: 502 } });
    expect(JSON.stringify(g)).not.toMatch(/10\.0\.0\.5/);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: 'could not reach http://10.0.0.5:8545' }), expect.any(String));
  });
});

describe("the rider's acceptance gate", () => {
  const sellerKey = ethers.Wallet.createRandom();
  const env: SecurexEnv = {
    chainId: 90210n, escrow: '0x' + 'ee'.repeat(20), decimals: 6, platform: '0x' + 'aa'.repeat(20),
    permitPayload: async () => { throw new Error('no permit here'); },
  };
  const sale: ApprovalDeal = {
    id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', settlementChain: 'securex',
    totalAmount: '1000.00', feeBps: 200, milestones: [{ seq: 1, pct: 60 }, { seq: 2, pct: 40 }],
    buyerId: 'buyer-user', sellerId: 'seller-user',
  };
  const deps: ApprovalDeps = {
    env: async () => env, dealKey: async (u) => (u === 'seller-user' ? sellerKey.address : null),
    dealPq: async () => null, partyKey: async (u) => (u === 'seller-user' ? { address: sellerKey.address, pqPublicKey: null } : null),
  };
  const verify = (rider: RiderTable, signature: string) =>
    checkApprovalSignature(deps, sale, 'SELLER', { kind: 'rider' }, { signature }, { rider });
  const signOver = async (rider: RiderTable) => {
    const p = await payloadFor(env, { ...sale, buyer: null, seller: sellerKey.address }, { kind: 'rider' }, { rider });
    return sellerKey.signTypedData(p.domain, p.types as any, p.value);
  };

  it('leaves a sale without a linked purchase alone', async () => {
    const readTable = jest.fn(async () => TABLE);
    expect(await riderAcceptGate(null, undefined, { readTable, verify, warn: quiet })).toEqual({ ok: true });
    expect(await riderAcceptGate('ACTIVE', undefined, { readTable, verify, warn: quiet })).toEqual({ ok: true });
    expect(readTable).not.toHaveBeenCalled();
  });

  it('refuses a linked sale accepted without the rider signature', async () => {
    const g = await riderAcceptGate('LINKED', undefined, { readTable: async () => TABLE, verify, warn: quiet });
    expect(g).toEqual({ ok: false, refusal: RIDER_SIGNATURE_REQUIRED });
  });

  it("keeps the trader's signature over the table rebuilt now, with that table's hash", async () => {
    const signature = await signOver(TABLE);
    const g = await riderAcceptGate('LINKED', signature, { readTable: async () => TABLE, verify, warn: quiet });
    expect(g).toEqual({
      ok: true, save: { party: 'SELLER', signature, meta: { tableHash: riderTableHash(TABLE.nonces, TABLE.amounts) } },
    });
  });

  it('refuses a signature over another or a stale table', async () => {
    const signature = await signOver({ ...TABLE, amounts: [600_000_000n, 300_000_001n] });
    const g = await riderAcceptGate('LINKED', signature, { readTable: async () => TABLE, verify, warn: quiet });
    expect(g).toMatchObject({ ok: false, refusal: { status: 400, code: 'SIGNATURE_INVALID' } });
  });

  // A linked sale whose table cannot be built is not accepted unchecked.
  it('fails closed when a linked sale has no table', async () => {
    const signature = await signOver(TABLE);
    const g = await riderAcceptGate('LINKED', signature, { readTable: async () => null, verify, warn: quiet });
    expect(g).toMatchObject({ ok: false, refusal: { status: 409 } });
  });

  it('answers 409 without a hot wallet, and a generic 502 for anything else', async () => {
    const signature = await signOver(TABLE);
    const noHot = await riderAcceptGate('LINKED', signature, {
      readTable: async () => { throw new NoCollectionAddressError(); }, verify, warn: quiet,
    });
    expect(noHot).toMatchObject({ ok: false, refusal: { status: 409, error: new NoCollectionAddressError().message } });
    const rpc = await riderAcceptGate('LINKED', signature, {
      readTable: async () => { throw new Error('missing revert data, rpc http://10.0.0.5'); }, verify, warn: quiet,
    });
    expect(rpc).toMatchObject({ ok: false, refusal: { status: 502 } });
    expect(JSON.stringify(rpc)).not.toMatch(/10\.0\.0\.5/);
  });

  // POST /v1/deals/:id/rider (final review I1): an accepted sale past PROPOSED cannot be accepted again, so a carve-out
  // signature that no longer matches the table (a hot wallet or an escrow that changed) is replaced here, checked as
  // at acceptance, or the sale could never be funded.
  describe('signed again on an accepted sale', () => {
    const ACCEPTED = { state: 'ACCEPTED', funded: false };
    const linked = async () => 'LINKED';

    it('refuses anyone but the trader as the sign route does, before anything is read', async () => {
      const readTable = jest.fn(async () => TABLE);
      const readLink = jest.fn(linked);
      for (const party of ['BUYER', null] as const) {
        const g = await riderResignGate(party, ACCEPTED, readLink, '0xsig', { readTable, verify, warn: quiet });
        expect(g).toEqual({ ok: false, refusal: { status: 403, error: "only the sale's seller signs its supplier's carve-out" } });
      }
      expect(readTable).not.toHaveBeenCalled();
      expect(readLink).not.toHaveBeenCalled();
    });

    it('is only for an accepted sale not yet funded', async () => {
      const signature = await signOver(TABLE);
      for (const s of [{ state: 'PROPOSED', funded: false }, { state: 'ACTIVE', funded: true }, { state: 'ACCEPTED', funded: true }]) {
        const g = await riderResignGate('SELLER', s, linked, signature, { readTable: async () => TABLE, verify, warn: quiet });
        expect(g).toMatchObject({ ok: false, refusal: { status: 409 } });
      }
    });

    it('answers 404 on a sale with no purchase linked', async () => {
      const signature = await signOver(TABLE);
      for (const state of [null, 'CANCELLED', 'ACTIVE']) {
        const g = await riderResignGate('SELLER', ACCEPTED, async () => state, signature, { readTable: async () => TABLE, verify, warn: quiet });
        expect(g).toMatchObject({ ok: false, refusal: { status: 404 } });
      }
    });

    it('keeps a new signature over the table rebuilt now, and refuses the stale one', async () => {
      const moved = { ...TABLE, payee: ethers.getAddress('0x' + 'cd'.repeat(20)) };
      const stale = await signOver(TABLE);
      const fresh = await signOver(moved);
      const refused = await riderResignGate('SELLER', ACCEPTED, linked, stale, { readTable: async () => moved, verify, warn: quiet });
      expect(refused).toMatchObject({ ok: false, refusal: { status: 400, code: 'SIGNATURE_INVALID' } });
      const g = await riderResignGate('SELLER', ACCEPTED, linked, fresh, { readTable: async () => moved, verify, warn: quiet });
      expect(g).toEqual({ ok: true, save: { party: 'SELLER', signature: fresh, meta: { tableHash: riderTableHash(moved.nonces, moved.amounts) } } });
    });

    it('wants a signature, and keeps a failed read to the log', async () => {
      const none = await riderResignGate('SELLER', ACCEPTED, linked, undefined, { readTable: async () => TABLE, verify, warn: quiet });
      expect(none).toEqual({ ok: false, refusal: RIDER_SIGNATURE_REQUIRED });
      const rpc = await riderResignGate('SELLER', ACCEPTED, linked, await signOver(TABLE), {
        readTable: async () => { throw new Error('rpc http://10.0.0.5'); }, verify, warn: quiet,
      });
      expect(rpc).toMatchObject({ ok: false, refusal: { status: 502 } });
      expect(JSON.stringify(rpc)).not.toMatch(/10\.0\.0\.5/);
    });
  });
});
