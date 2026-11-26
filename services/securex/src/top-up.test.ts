import { ethers } from 'ethers';
import {
  ACTIVATE_TYPES, CHARGE_BUFFER_TYPES, DESTROY_TYPES, ESCROW_DOMAIN_NAME, ESCROW_DOMAIN_VERSION, REFUND_TYPES, RELEASE_TYPES,
  TOP_UP_BUFFER_TYPES, APPROVE_RIDER_TYPES, assertMatchesCore, topUpBufferPayload,
} from './typed-data';

const escrow = ethers.getAddress('0x' + 'ee'.repeat(20));
const dealId = ethers.id('deal');

describe('the top-up a buyer signs', () => {
  it('is the escrow-domain TopUpBuffer struct over the deal, the amount and the nonce', () => {
    const p = topUpBufferPayload(90210n, escrow, dealId, 250_000n, 2000n);
    expect(p.domain).toEqual({ name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: escrow });
    expect(p.types).toEqual({ TopUpBuffer: [
      { name: 'dealId', type: 'bytes32' }, { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' },
    ] });
    expect(p.value).toEqual({ dealId, amount: 250_000n, nonce: 2000n });
  });

  it('recovers to the wallet that signed it', async () => {
    const buyer = ethers.Wallet.createRandom();
    const p = topUpBufferPayload(90210n, escrow, dealId, 1n, 2000n);
    const sig = await buyer.signTypedData(p.domain, p.types as any, p.value);
    expect(ethers.verifyTypedData(p.domain, p.types as any, p.value, sig)).toBe(buyer.address);
  });
});

describe('the drift check', () => {
  const core = {
    ESCROW_DOMAIN_NAME, ESCROW_DOMAIN_VERSION, ACTIVATE_TYPES, RELEASE_TYPES, REFUND_TYPES, CHARGE_BUFFER_TYPES,
    DESTROY_TYPES, TOP_UP_BUFFER_TYPES, APPROVE_RIDER_TYPES,
  };

  it('passes literals that match', () => {
    expect(() => assertMatchesCore(core)).not.toThrow();
  });

  it('refuses a core without the top-up struct, or with another one', () => {
    expect(() => assertMatchesCore({ ...core, TOP_UP_BUFFER_TYPES: undefined })).toThrow(/TopUpBuffer/);
    expect(() => assertMatchesCore({ ...core, TOP_UP_BUFFER_TYPES: { TopUpBuffer: [{ name: 'dealId', type: 'bytes32' }] } }))
      .toThrow(/TopUpBuffer/);
  });

  it('refuses a core without the rider struct, or with another one', () => {
    expect(() => assertMatchesCore({ ...core, APPROVE_RIDER_TYPES: undefined })).toThrow(/ApproveRider/);
    expect(() => assertMatchesCore({ ...core, APPROVE_RIDER_TYPES: { ApproveRider: [{ name: 'dealId', type: 'bytes32' }] } }))
      .toThrow(/ApproveRider/);
  });
});
