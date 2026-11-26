import { ESCROW_ABI } from '@settlx/securex';
import { ethers } from 'ethers';
import { releaseTxRefusal } from './release-proof';

// The transaction an operator names when recording a release the bookkeeping missed (b2b/routes.ts record-release):
// it must be this milestone's release of this sale, mined, by the escrow.
const ESCROW = '0x00000000000000000000000000000000000e5c70';
const DEAL = ethers.id('sale-1');
const OTHER_DEAL = ethers.id('sale-2');
const SELLER = '0x5e11e7000000000000000000000000000000beef';
const iface = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const RELEASED = ethers.id('Released(bytes32)');
const NONCE_M2 = 102n;

const call = (dealId = DEAL, nonce = NONCE_M2) => iface.encodeFunctionData('release', [dealId, SELLER, 400n, nonce, []]);
const tx = (over: Partial<{ to: string | null; data: string }> = {}) => ({ to: ESCROW, data: call(), ...over });
const receipt = (over: Partial<{ status: number | null; to: string | null; logs: Array<{ address: string; topics: string[] }> }> = {}) => ({
  status: 1, to: ESCROW, logs: [{ address: ESCROW, topics: [RELEASED, DEAL] }], ...over,
});
const I = { escrow: ESCROW, dealId: DEAL, nonce: NONCE_M2 };

describe("checking the operator's release transaction", () => {
  it("accepts this milestone's release of this sale, mined and logged by the escrow", () => {
    expect(releaseTxRefusal(tx(), receipt(), I)).toBeNull();
    // Addresses compare whatever their case.
    expect(releaseTxRefusal(tx({ to: ESCROW.toUpperCase().replace('0X', '0x') }), receipt({ to: ESCROW.toUpperCase().replace('0X', '0x') }), I)).toBeNull();
  });

  it('refuses a transaction not found or not mined, and one that reverted', () => {
    expect(releaseTxRefusal(null, null, I)).toMatch(/not mined/);
    expect(releaseTxRefusal(tx(), null, I)).toMatch(/not mined/);
    expect(releaseTxRefusal(tx(), receipt({ status: 0 }), I)).toMatch(/reverted/);
  });

  it('refuses a transaction sent anywhere but the escrow', () => {
    expect(releaseTxRefusal(tx({ to: SELLER }), receipt({ to: SELLER }), I)).toMatch(/escrow/);
  });

  it("refuses another milestone's release, another deal's, or a call that is no release", () => {
    expect(releaseTxRefusal(tx({ data: call(DEAL, 101n) }), receipt(), I)).toMatch(/milestone/);
    expect(releaseTxRefusal(tx({ data: call(OTHER_DEAL) }), receipt({ logs: [{ address: ESCROW, topics: [RELEASED, OTHER_DEAL] }] }), I)).toMatch(/milestone/);
    expect(releaseTxRefusal(tx({ data: '0xdeadbeef' }), receipt(), I)).toMatch(/milestone/);
  });

  it("refuses one whose receipt has no Released of this deal from the escrow", () => {
    expect(releaseTxRefusal(tx(), receipt({ logs: [] }), I)).toMatch(/Released/);
    expect(releaseTxRefusal(tx(), receipt({ logs: [{ address: SELLER, topics: [RELEASED, DEAL] }] }), I)).toMatch(/Released/);
    expect(releaseTxRefusal(tx(), receipt({ logs: [{ address: ESCROW, topics: [RELEASED, OTHER_DEAL] }] }), I)).toMatch(/Released/);
  });
});
