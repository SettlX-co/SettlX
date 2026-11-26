import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { AuditLog } from './audit';
import { EVM_CONFIRMATIONS, evmTick, monitorPass, payoutAlertProblem, pollEvm, type EvmWatch, type KnownVaults } from './monitor';

const VAULT = new ethers.Interface(['event Proposed(bytes32 indexed id, address indexed to, uint256 amount, uint64 readyAt)']);
const a = () => ethers.Wallet.createRandom().address;
const vault = a();
const id = ethers.id('transfer');
const BASE = { label: 'Base Sepolia', prefix: 'BASE_SEPOLIA', alertVar: 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE' };
const known = (): KnownVaults => ({ addresses: new Set([vault.toLowerCase()]), syncedTo: 1_000_000, save: () => undefined });
const watch = (): EvmWatch => ({
  registry: a(), factory: a(), payout: a(), escrow: a(), token: a(), payoutAlertAbove: 1000n, payoutFeeBps: 0n, vaults: known(),
  network: 'base-sepolia', names: BASE,
});
const proposed = (): ethers.Log => {
  const { data, topics } = VAULT.encodeEventLog('Proposed', [id, a(), 5n, 100n]);
  return { address: vault, data, topics, transactionHash: '0x' + 'ee'.repeat(32), blockNumber: 5 } as unknown as ethers.Log;
};
/** Answers a log query with the logs at the addresses it names. */
const source = (logs: ethers.Log[]) => ({
  getLogs: async (f: ethers.Filter) => {
    const addrs = f.address ? (Array.isArray(f.address) ? f.address : [f.address]).map((x) => String(x).toLowerCase()) : null;
    return logs.filter((l) => !addrs || addrs.includes(l.address.toLowerCase()));
  },
});
const signedOn = (network: string) => {
  const audit = AuditLog.open(join(mkdtempSync(join(tmpdir(), 'mc-')), 'a.jsonl'));
  audit.append({ at: Date.now(), network, kind: 'evm', reason: 'REFILL', vault, to: a(), amount: '5', id: `${vault.toLowerCase()}:${id}`, decision: 'signed' });
  return audit;
};

describe('the watch of a chain other than Sepolia', () => {
  it("pages a proposal under its chain's name, checked against what was signed on that chain", async () => {
    const pages: Array<[string, boolean]> = [];
    const page = async (t: string, urgent: boolean) => { pages.push([t, urgent]); };
    await pollEvm(source([proposed()]), watch(), signedOn('base-sepolia'), page, 1, 10);
    expect(pages).toHaveLength(1);
    expect(pages[0][0]).toMatch(new RegExp(`^Base Sepolia: vault ${vault} proposed to move 0\\.000005 USDC \\(5 base units\\) to `));
    expect(pages[0][0]).toContain('Co-signed by us: yes. Routine: no action needed.');
    expect(pages[0][1]).toBe(false);
    pages.length = 0;
    // Signed on Sepolia, proposed on Base: not ours on Base.
    await pollEvm(source([proposed()]), watch(), signedOn('ethereum-sepolia'), page, 1, 10);
    expect(pages[0][0]).toContain('Co-signed by us: NO. ACTION NEEDED: ');
    expect(pages[0][1]).toBe(true);
  });

  it("names the chain and its own variable when its threshold misses a max payout", () => {
    expect(payoutAlertProblem(10_000n, 5_000n, 20n, BASE)).toMatch(/^Base Sepolia payout: BASE_SEPOLIA_PAYOUT_ALERT_ABOVE does not catch a max payout/);
    expect(payoutAlertProblem(10_000n, 5_000n, 20n)).toMatch(/^Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout/);
  });

  it("reads no closer to the head than its own confirmations, and never closer than 12 blocks", async () => {
    const readTo = async (confirmations?: number) => {
      const asked: number[] = [];
      const src = {
        getBlock: async () => ({ number: 10_000, timestamp: Math.floor(Date.now() / 1000) }),
        getLogs: async (f: ethers.Filter) => { asked.push(Number(f.toBlock)); return []; },
      };
      const t = evmTick(src, { ...watch(), confirmations, vaults: { ...known(), syncedTo: 9_000 } }, signedOn('base-sepolia'),
        async () => undefined, 9_000, () => undefined, 30 * 60_000);
      await t();
      return Math.max(...asked);
    };
    expect(await readTo(32)).toBe(10_000 - 32); // Polygon Amoy
    expect(await readTo(3)).toBe(10_000 - EVM_CONFIRMATIONS); // Sepolia's registry depth is less: 12 as before
    expect(await readTo(undefined)).toBe(10_000 - EVM_CONFIRMATIONS);
  });

  it('a stall on one chain pages that chain, and the heartbeat waits for every chain', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const pages: string[] = [];
    const page = async (t: string) => { pages.push(t); };
    const down = { getLogs: async () => [], getBlock: async () => { throw new Error('rpc down'); } };
    const base = evmTick(down, watch(), signedOn('base-sepolia'), page, 0, () => undefined, 30 * 60_000);
    const beats: number[] = [];
    await monitorPass([async () => true, base], async () => { beats.push(1); });
    expect(beats).toEqual([]);
    expect(pages).toEqual([expect.stringMatching(/^Base Sepolia monitor stalled: poll failed: rpc down\. Until it recovers nobody is watching Base Sepolia/)]);
    err.mockRestore();
  });
});
