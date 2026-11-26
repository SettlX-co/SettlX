import { ethers } from 'ethers';
import { transferFromHotRecorded, transferStanding, type HotWallet } from './hot-wallet';

/**
 * The hot-wallet transfer a top-up sends (securex/runtime.ts topUpAccount):
 * written down before it is broadcast, and read back from the chain as
 * MINED, PENDING or FAILED, so a retry never sends the same money twice.
 */

const TOKEN = ethers.getAddress('0x' + 'cc'.repeat(20));
const key = ethers.Wallet.createRandom();
const to = ethers.getAddress('0x' + 'b1'.repeat(20));

function wallet(o: { receipts?: Array<{ status: number } | null>; latest?: number; recordFails?: boolean } = {}) {
  const events: string[] = [];
  const receipts = [...(o.receipts ?? [{ status: 1 }])];
  // As ethers' NonceManager: the nonce handed out counts the increments made before the call, and arrives later.
  let delta = 0;
  const hw = {
    address: key.address,
    chainId: 90210,
    token: {
      runner: {
        getNonce: () => { const n = 7 + delta; return new Promise((r) => setTimeout(() => r(n), 5)); },
        increment: () => { delta++; events.push('increment'); },
        reset: () => { delta = 0; events.push('reset'); },
        signer: {
          populateTransaction: async (tx: any) => ({ ...tx, chainId: 90210n, type: 0 }),
          signTransaction: (tx: any) => key.signTransaction(tx),
        },
      },
      getAddress: async () => TOKEN,
      interface: new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']),
    },
    provider: {
      broadcastTransaction: async (raw: string) => { events.push(`broadcast ${ethers.keccak256(raw)}`); },
      getTransactionReceipt: async () => (receipts.length > 1 ? receipts.shift() : receipts[0]) ?? null,
      getTransactionCount: async () => o.latest ?? 0,
    },
  } as unknown as HotWallet;
  const record = async (s: { tx: string; nonce: number }) => {
    events.push(`record ${s.tx} ${s.nonce}`);
    if (o.recordFails) throw new Error('the database went away');
  };
  return { hw, events, record };
}

describe('a recorded hot-wallet transfer', () => {
  it('is written down, hash and nonce, before the very transaction is broadcast', async () => {
    const { hw, events, record } = wallet();
    const tx = await transferFromHotRecorded(hw, to, 40_000_000n, record);
    expect(events).toEqual(['increment', `record ${tx} 7`, `broadcast ${tx}`]);
  });

  // N3: two sends of this process never take one nonce.
  it('takes its own nonce when another hot-wallet send is under way, and is sent after it', async () => {
    const { hw, events } = wallet();
    const record = async (s: { tx: string; nonce: number }) => {
      await new Promise((r) => setTimeout(r, 5));
      events.push(`record ${s.nonce}`);
    };
    await Promise.all([transferFromHotRecorded(hw, to, 1n, record), transferFromHotRecorded(hw, to, 2n, record)]);
    expect(events.filter((e) => !e.startsWith('broadcast')).filter((e) => e !== 'increment')).toEqual(['record 7', 'record 8']);
    expect(events.map((e) => e.split(' ')[0])).toEqual(['increment', 'record', 'broadcast', 'increment', 'record', 'broadcast']);
  });

  it('sent again at the nonce it was written down with, is the very same transaction, and the counter is read again after it', async () => {
    const first = wallet();
    const tx = await transferFromHotRecorded(first.hw, to, 40_000_000n, first.record);
    const again = wallet();
    expect(await transferFromHotRecorded(again.hw, to, 40_000_000n, again.record, { nonce: 7 })).toBe(tx);
    expect(again.events).toEqual([`record ${tx} 7`, `broadcast ${tx}`, 'reset']);
  });

  it('is never broadcast when it cannot be written down, and gives its nonce back', async () => {
    const { hw, events, record } = wallet({ recordFails: true });
    await expect(transferFromHotRecorded(hw, to, 40_000_000n, record)).rejects.toThrow(/database/);
    expect(events.some((e) => e.startsWith('broadcast'))).toBe(false);
    expect(events[events.length - 1]).toBe('reset');
  });
});

describe('how a recorded transfer stands', () => {
  const s = { tx: ethers.id('t'), nonce: 7 };
  it('is MINED or FAILED by its receipt', async () => {
    expect(await transferStanding(wallet({ receipts: [{ status: 1 }] }).hw, s)).toBe('MINED');
    expect(await transferStanding(wallet({ receipts: [{ status: 0 }] }).hw, s)).toBe('FAILED');
  });

  it('is PENDING without a receipt while its nonce is still free', async () => {
    expect(await transferStanding(wallet({ receipts: [null], latest: 7 }).hw, s)).toBe('PENDING');
  });

  it('is FAILED once another transaction took its nonce, unless it was itself mined in between', async () => {
    expect(await transferStanding(wallet({ receipts: [null], latest: 8 }).hw, s)).toBe('FAILED');
    expect(await transferStanding(wallet({ receipts: [null, { status: 1 }], latest: 8 }).hw, s)).toBe('MINED');
  });
});
