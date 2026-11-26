import { ethers } from 'ethers';
import type { HotWallet } from '../accounts/hot-wallet';
import { lenderPaidIn, lenderStanding } from './lender-wallet';

/**
 * What one lender transaction paid a deal address: read from that
 * transaction's own receipt, never from every transfer the address ever got,
 * so an earlier loan's money on the same address pays nothing of this one.
 */

const TOKEN = ethers.getAddress('0x' + 'cc'.repeat(20));
const OTHER_TOKEN = ethers.getAddress('0x' + 'dd'.repeat(20));
const LENDER = ethers.getAddress('0x' + 'a1'.repeat(20));
const BUYER = ethers.getAddress('0x' + 'b1'.repeat(20));
const ELSEWHERE = ethers.getAddress('0x' + 'e1'.repeat(20));
const iface = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

function transferLog(token: string, from: string, to: string, value: bigint) {
  const { topics, data } = iface.encodeEventLog('Transfer', [from, to, value]);
  return { address: token, topics, data };
}

function lender(receipts: Record<string, { status: number; logs: unknown[] } | null>): HotWallet {
  return {
    address: LENDER,
    chainId: 90210,
    token: { getAddress: async () => TOKEN, interface: iface },
    provider: { getTransactionReceipt: async (tx: string) => receipts[tx] ?? null },
  } as unknown as HotWallet;
}

describe('what a lender transaction paid a deal address', () => {
  it('sums the lender\'s transfers to that address in that transaction, in the lender\'s token only', async () => {
    const lw = lender({
      '0xdis': {
        status: 1,
        logs: [
          transferLog(TOKEN, LENDER, BUYER, 500n),
          transferLog(OTHER_TOKEN, LENDER, BUYER, 9_999n),
          transferLog(TOKEN, LENDER, ELSEWHERE, 7n),
          transferLog(TOKEN, ELSEWHERE, BUYER, 3n),
        ],
      },
    });
    expect(await lenderPaidIn(lw, '0xdis', BUYER)).toBe(500n);
    expect(await lenderPaidIn(lw, '0xdis', BUYER.toLowerCase())).toBe(500n);
  });

  it('is nothing for a transaction not mined, or reverted', async () => {
    const lw = lender({ '0xrev': { status: 0, logs: [transferLog(TOKEN, LENDER, BUYER, 500n)] } });
    expect(await lenderPaidIn(lw, '0xnone', BUYER)).toBe(0n);
    expect(await lenderPaidIn(lw, '0xrev', BUYER)).toBe(0n);
  });

  it('does not count an earlier loan\'s transfer to the same address', async () => {
    const lw = lender({
      '0xold': { status: 1, logs: [transferLog(TOKEN, LENDER, BUYER, 500n)] },
      '0xdis': { status: 1, logs: [] },
    });
    expect(await lenderPaidIn(lw, '0xdis', BUYER)).toBe(0n);
  });
});

describe('how a loan transfer stands, read with the lender wallet', () => {
  const OLD_KEY = ethers.getAddress('0x' + 'a0'.repeat(20));
  function node(sentFrom: string | null, receipt: { status: number } | null, latestNonce: number): HotWallet {
    return {
      address: LENDER,
      chainId: 90210,
      token: { getAddress: async () => TOKEN, interface: iface },
      provider: {
        getTransaction: async () => (sentFrom ? { from: sentFrom } : null),
        getTransactionReceipt: async () => (receipt ? { ...receipt, logs: [] } : null),
        getTransactionCount: async () => latestNonce,
      },
    } as unknown as HotWallet;
  }

  it('reads it as the hot wallet module does when this lender key signed it, or the node no longer holds it', async () => {
    expect(await lenderStanding(node(LENDER, { status: 1 }, 8), { tx: '0xdis', nonce: 7 })).toBe('MINED');
    expect(await lenderStanding(node(LENDER, null, 7), { tx: '0xdis', nonce: 7 })).toBe('PENDING');
    expect(await lenderStanding(node(null, null, 9), { tx: '0xdis', nonce: 7 })).toBe('FAILED');
  });

  it('refuses to read one another lender key signed: its nonce is not this key\'s, so FAILED could be read wrongly', async () => {
    // A rotated SECUREX_LENDER_KEY: the new key's count is past the old transfer's nonce, which may still land.
    await expect(lenderStanding(node(OLD_KEY, null, 9), { tx: '0xdis', nonce: 7 })).rejects.toThrow(/another lender key/);
  });
});
