import { ethers } from 'ethers';
import { APPROVAL_PERMIT_MIN_SECS, checkApprovalSignature, type ApprovalDeal, type ApprovalDeps } from './approvals';
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';
import { FUNDING_PERMIT_MARGIN_SECS, payloadFor, type SecurexEnv } from './actions';

const buyerKey = ethers.Wallet.createRandom();
const sellerKey = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom();

const env: SecurexEnv = {
  chainId: 90210n, escrow: '0x' + 'ee'.repeat(20), decimals: 6, platform: '0x' + 'aa'.repeat(20),
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: '0x' + 'cc'.repeat(20) },
    types: { Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ] },
    value: { owner, spender: '0x' + 'ee'.repeat(20), value, nonce: 0n, deadline },
  }),
};

const deal: ApprovalDeal = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', settlementChain: 'securex',
  totalAmount: '1000.00', feeBps: 200, milestones: [{ seq: 1, pct: 60 }, { seq: 2, pct: 40 }],
  buyerId: 'buyer-user', sellerId: 'seller-user',
};

const NOW = 1_800_000_000_000;
const keys: Record<string, string | null> = { 'buyer-user': buyerKey.address, 'seller-user': sellerKey.address };
const deps: ApprovalDeps = {
  env: async () => env,
  dealKey: async (userId) => keys[userId] ?? null,
  dealPq: async () => null,
  partyKey: async (u) => (keys[u] ? { address: keys[u]!, pqPublicKey: null } : null),
  now: () => NOW,
};

async function sign(w: ethers.Wallet, action: any, extra: any = {}) {
  const p = await payloadFor(env, { ...deal, buyer: buyerKey.address, seller: sellerKey.address }, action, extra);
  return w.signTypedData(p.domain, p.types as any, p.value);
}

describe('approvals on a SecureX deal', () => {
  it('accept the party\'s own signature over the step, and hand it back', async () => {
    const signature = await sign(sellerKey, { kind: 'release', seq: 1 });
    const v = await checkApprovalSignature(deps, deal, 'SELLER', { kind: 'release', seq: 1 }, { signature });
    expect(v).toEqual({ ok: true, party: 'SELLER', signature, meta: {} });
  });

  it('refuse an approval with no signature', async () => {
    const v = await checkApprovalSignature(deps, deal, 'BUYER', { kind: 'activate' }, {});
    expect(v).toMatchObject({ ok: false, code: 'SIGNATURE_REQUIRED' });
  });

  it('refuse a signature from another key', async () => {
    const signature = await sign(stranger, { kind: 'activate' });
    const v = await checkApprovalSignature(deps, deal, 'BUYER', { kind: 'activate' }, { signature });
    expect(v).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
  });

  // A signature for milestone 1 must not approve milestone 2.
  it('refuse a signature over a different step', async () => {
    const signature = await sign(sellerKey, { kind: 'release', seq: 1 });
    const v = await checkApprovalSignature(deps, deal, 'SELLER', { kind: 'release', seq: 2 }, { signature });
    expect(v).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
  });

  it('refuse a party that has not registered a key for the deal', async () => {
    const d = { ...deal, buyerId: 'nobody' };
    const v = await checkApprovalSignature(deps, d, 'BUYER', { kind: 'activate' }, { signature: '0x00' });
    expect(v).toMatchObject({ ok: false, code: 'DEAL_KEY_REQUIRED' });
  });

  it('refuse Banque Delubac, which has no seat here', async () => {
    const v = await checkApprovalSignature(deps, deal, 'DELUBAC', { kind: 'refund' }, {});
    expect(v).toMatchObject({ ok: false, code: 'NO_SECUREX_SEAT', status: 409 });
  });

  it('need nothing from SettlX, which signs when the step executes', async () => {
    expect(await checkApprovalSignature(deps, deal, 'SETTLX', { kind: 'refund' }, {})).toEqual({ ok: true });
  });

  it('take a buyer\'s permit with its deadline, and refuse a stale one', async () => {
    const deadline = Math.floor(NOW / 1000) + 3600;
    const signature = await sign(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(deadline) });
    const ok = await checkApprovalSignature(deps, deal, 'BUYER', { kind: 'permit' }, { signature, permitDeadline: deadline });
    expect(ok).toMatchObject({ ok: true, meta: { permitDeadline: deadline } });

    const stale = Math.floor(NOW / 1000) + 30;
    const s2 = await sign(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(stale) });
    const no = await checkApprovalSignature(deps, deal, 'BUYER', { kind: 'permit' }, { signature: s2, permitDeadline: stale });
    expect(no).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
  });

  it('refuse a permit the funding would refuse: it must outlive the funding\'s own floor, with time to spare', async () => {
    const atApproval = async (secsLeft: number) => {
      const deadline = Math.floor(NOW / 1000) + secsLeft;
      const signature = await sign(buyerKey, { kind: 'permit' }, { permitDeadline: BigInt(deadline) });
      return checkApprovalSignature(deps, deal, 'BUYER', { kind: 'permit' }, { signature, permitDeadline: deadline });
    };
    expect(APPROVAL_PERMIT_MIN_SECS).toBeGreaterThan(FUNDING_PERMIT_MARGIN_SECS);
    expect(await atApproval(FUNDING_PERMIT_MARGIN_SECS + 60)).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(await atApproval(APPROVAL_PERMIT_MIN_SECS - 1)).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(await atApproval(APPROVAL_PERMIT_MIN_SECS)).toMatchObject({ ok: true });
  });
});

describe("a back-to-back sale's rider approval", () => {
  const rider = { payee: ethers.getAddress('0x' + 'ab'.repeat(20)), nonces: [101n, 102n], amounts: [500_000_000n, 300_000_000n] };

  it("takes the seller's signature over the table, and hands it back", async () => {
    const signature = await sign(sellerKey, { kind: 'rider' }, { rider });
    const v = await checkApprovalSignature(deps, deal, 'SELLER', { kind: 'rider' }, { signature }, { rider });
    expect(v).toEqual({ ok: true, party: 'SELLER', signature, meta: {} });
  });

  // The carve-out divides the seller's proceeds: the buyer neither signs it nor sees its table, even with a good signature.
  it('refuses the buyer, whatever they sign', async () => {
    const signature = await sign(buyerKey, { kind: 'rider' }, { rider });
    const v = await checkApprovalSignature(deps, deal, 'BUYER', { kind: 'rider' }, { signature }, { rider });
    expect(v).toMatchObject({ ok: false, status: 403 });
  });

  it('refuses a signature over another table', async () => {
    const signature = await sign(sellerKey, { kind: 'rider' }, { rider: { ...rider, amounts: [500_000_000n, 300_000_001n] } });
    const v = await checkApprovalSignature(deps, deal, 'SELLER', { kind: 'rider' }, { signature }, { rider });
    expect(v).toMatchObject({ ok: false, status: 400, code: 'SIGNATURE_INVALID' });
  });
});

describe('approvals on a Stellar deal', () => {
  it('are untouched: no signature asked for', async () => {
    const v = await checkApprovalSignature(deps, { ...deal, settlementChain: 'stellar' }, 'BUYER', { kind: 'activate' }, {});
    expect(v).toEqual({ ok: true });
  });
});

describe('approvals on a hybrid SecureX deal', () => {
  const buyerPq = mlDsa65FromSeed(new Uint8Array(32).fill(1));
  const hdeps: ApprovalDeps = {
    ...deps,
    dealPq: async () => ({ scheme: 2 }),
    partyKey: async (u) => (u === 'buyer-user' ? { address: buyerKey.address, pqPublicKey: ethers.hexlify(buyerPq.publicKey) } : null),
  };
  const payload = () => payloadFor(env, { ...deal, buyer: buyerKey.address, seller: sellerKey.address }, { kind: 'activate' });

  it('accept the buyer\'s hybrid signature over the step', async () => {
    const signature = await signHybrid(buyerKey, await payload() as any, buyerPq);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature })).toMatchObject({ ok: true, signature });
  });

  it('refuse a bare ECDSA signature, and a hybrid one under another post-quantum key', async () => {
    const p = await payload();
    const bare = await buyerKey.signTypedData(p.domain, p.types as any, p.value);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature: bare })).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    const wrong = await signHybrid(buyerKey, p as any, mlDsa65FromSeed(new Uint8Array(32).fill(9)));
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'activate' }, { signature: wrong })).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
  });

  it('ask a party with no post-quantum key on a hybrid deal to register again', async () => {
    const signature = await signHybrid(sellerKey, await payload() as any, buyerPq);
    expect(await checkApprovalSignature(hdeps, deal, 'SELLER', { kind: 'activate' }, { signature })).toMatchObject({ ok: false, code: 'DEAL_KEY_REQUIRED' });
  });

  it('keep the funding permit on ECDSA: it is the token\'s message, not the escrow\'s', async () => {
    const deadline = BigInt(Math.floor(NOW / 1000) + APPROVAL_PERMIT_MIN_SECS + 60);
    const p = await payloadFor(env, { ...deal, buyer: buyerKey.address, seller: sellerKey.address }, { kind: 'permit' }, { permitDeadline: deadline });
    const signature = await buyerKey.signTypedData(p.domain, p.types as any, p.value);
    expect(await checkApprovalSignature(hdeps, deal, 'BUYER', { kind: 'permit' }, { signature, permitDeadline: Number(deadline) })).toMatchObject({ ok: true });
  });
});
