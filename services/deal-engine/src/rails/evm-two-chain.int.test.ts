/**
 * Two EVM chains end to end, on two local Hardhat nodes (chain ids 31337 and
 * 31338, test chains to the contracts): a deposit on each, credited in mirror
 * units (chain B's token has 18 decimals, so its deposit is rounded down); one
 * withdrawal split across both, each leg within its own chain's backing and
 * paid exactly; and a payout refused on a chain that backs too little. The
 * SecureX side is a fake Issuer that keeps the backing per origin, as the real
 * one does. No registry and no vaults: the escrow sweeps into the payout.
 *
 * Opt-in, since it starts two Hardhat nodes from the private blockchain checkout:
 *   (cd "D:/Sermium/private blockchain" && npx hardhat compile)
 *   RAILS_TWO_CHAIN_IT=1 npx jest src/rails/evm-two-chain.int.test.ts
 * PRIVATE_BLOCKCHAIN_DIR overrides where that checkout is.
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';
import { tokenUnits, type EvmChainEntry } from '@settlx/shared';
import { checkLegs, proposeSplit, type RailLimits } from './availability';
import { creditEvmDeposits } from './evm-deposits';
import {
  buildEvmRail, depositEvent, devnetDeposit, evmOriginId, maxPayoutOf, payEvmWithdrawal, payoutFloat, sweepEscrow, tokenUnitsOf,
  type EvmRail,
} from './evm';

const RUN = process.env.RAILS_TWO_CHAIN_IT === '1';
const PB = process.env.PRIVATE_BLOCKCHAIN_DIR ?? resolve(__dirname, '../../../../../private blockchain');
/** Hardhat's account #0: a well-known development key, never anything of value. */
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const artifact = (p: string) => {
  const a = JSON.parse(readFileSync(join(PB, 'artifacts', 'contracts', p), 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode as string };
};

interface Chain {
  entry: EvmChainEntry; port: number; decimals: number;
  node?: ChildProcess; rail?: EvmRail; token?: ethers.Contract; escrow?: ethers.Contract;
}
const entry = (n: string, chainId: number, port: number): EvmChainEntry => ({
  network: `hardhat-${n}`, label: `Hardhat ${n.toUpperCase()}`, chainId, envPrefix: `HARDHAT_${n.toUpperCase()}`, testnet: true,
  confirmations: 1, maxRange: 1000, blockSeconds: 1, gasTopUp: '0.01', explorerTx: 'https://localhost.invalid/tx/{tx}',
  nativeSymbol: 'ETH', publicRpc: `https://localhost.invalid/${port}`,
});
/** Chain A: a 6-decimal token, as Circle's USDC. Chain B: an 18-decimal one, as BNB Chain's USDC. */
const A: Chain = { entry: entry('a', 31337, 8611), port: 8611, decimals: 6 };
const B: Chain = { entry: entry('b', 31338, 8612), port: 8612, decimals: 18 };

function startNode(c: Chain) {
  c.node = spawn(`npx hardhat node --port ${c.port}`, {
    cwd: PB, shell: true, stdio: 'ignore', detached: process.platform !== 'win32',
    env: { ...process.env, ORIGIN_CHAIN_ID: String(c.entry.chainId) },
  });
}

function stopNode(c: Chain) {
  const pid = c.node?.pid;
  if (!pid) return;
  // A node already gone is not an error, but the other node must still get its kill: log, never throw.
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM');
  } catch (e) {
    console.warn(`could not stop the Hardhat node on port ${c.port}: ${String(e)}`);
  }
}

async function ready(c: Chain) {
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${c.port}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      const j = await r.json() as { result?: string };
      if (j.result && Number(j.result) === c.entry.chainId) return;
    } catch { /* not up yet */ }
    if (Date.now() > until) throw new Error(`no Hardhat node answered on port ${c.port}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function deploy(c: Chain) {
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${c.port}`, c.entry.chainId, { staticNetwork: true });
  const me = new ethers.NonceManager(new ethers.Wallet(KEY, provider));
  const address = await me.getAddress();
  const make = async (p: string, ...args: unknown[]) => {
    const { abi, bytecode } = artifact(p);
    const k = await new ethers.ContractFactory(abi, bytecode, me).deploy(...args);
    await k.waitForDeployment();
    return new ethers.Contract(await k.getAddress(), abi, me);
  };
  const token = await make('MirrorToken.sol/MirrorToken.json', 'USD Coin (test)', 'USDC', c.decimals, address);
  await (await token.grantRole(await token.MINTER_ROLE(), address)).wait();
  const feeVault = await make('origin/FeeVault.sol/FeeVault.json', address);
  const payout = await make('origin/RedemptionPayout.sol/RedemptionPayout.json',
    await token.getAddress(), await feeVault.getAddress(), 20, 25_000n * 10n ** BigInt(c.decimals), address);
  // No registry: the escrow sweeps whole into the payout, whose float then pays the withdrawals.
  const escrow = await make('origin/DepositEscrow.sol/DepositEscrow.json',
    await token.getAddress(), await payout.getAddress(), await feeVault.getAddress(), 20, address);
  await (await escrow.grantRole(await escrow.SWEEPER_ROLE(), address)).wait();
  await (await payout.grantRole(await payout.PAYER_ROLE(), address)).wait();
  const P = c.entry.envPrefix;
  const env: Record<string, string> = {
    [`RAILS_${P}_KEY`]: KEY, [`RAILS_${P}_RPC`]: `http://127.0.0.1:${c.port}`,
    [`RAILS_${P}_ESCROW`]: await escrow.getAddress(), [`RAILS_${P}_PAYOUT`]: await payout.getAddress(),
    [`RAILS_${P}_TOKEN`]: await token.getAddress(), [`RAILS_${P}_TEST_TOKEN`]: '1',
  };
  c.rail = buildEvmRail(c.entry, env, (n) => env[n])!;
  c.token = token;
  c.escrow = escrow;
}

/** The SecureX side: an Issuer that keeps the backing per origin, as the real one does. */
const backing = new Map<string, bigint>();
const originOf = (c: Chain) => evmOriginId(c.rail!.chainId);

async function credit(c: Chain, accountRef: string): Promise<bigint[]> {
  const rail = c.rail!;
  // Two blocks on top: the deposit is past its one confirmation.
  await rail.provider.send('evm_mine', []);
  await rail.provider.send('evm_mine', []);
  // ethers caches the head for a few seconds: wait until the provider sees the blocks just mined, or the watcher
  // reads a stale head and finds the deposit not yet confirmed.
  const head = Number(await rail.provider.send('eth_blockNumber', []));
  for (let i = 0; (await rail.provider.getBlockNumber()) < head; i++) {
    if (i > 40) throw new Error('the provider never saw the new head');
    await new Promise((r) => setTimeout(r, 500));
  }
  const minted: bigint[] = [];
  await creditEvmDeposits({
    origin: rail.provider, escrow: rail.escrow, confirmations: 1, startBlock: 0, maxRange: rail.chain.maxRange,
    originId: originOf(c),
    cursor: { read: async () => null, write: async () => undefined },
    intentFor: async (ref) => (ref.toLowerCase() === accountRef.toLowerCase()
      ? { id: `intent-${c.entry.network}`, recipient: '0x000000000000000000000000000000000000bEEF' } : null),
    deposit: (ref) => depositEvent(rail, ref),
    issueDeposit: async (_to, amount, origin) => {
      minted.push(amount);
      backing.set(origin, (backing.get(origin) ?? 0n) + amount);
      return { txHash: `0xmint${minted.length}` };
    },
    recordCredit: async () => undefined,
    sweep: () => sweepEscrow(rail),
    toMirror: async (v) => (await tokenUnitsOf(rail)).toMirror(v),
  });
  return minted;
}

const limitsOf = async (c: Chain): Promise<RailLimits> => ({
  network: c.entry.network as RailLimits['network'],
  backing: backing.get(originOf(c)) ?? 0n,
  capacity: await payoutFloat(c.rail!),
  queued: 0n,
  maxPerWithdrawal: await maxPayoutOf(c.rail!),
});
const fmt = (v: bigint) => ethers.formatUnits(v, 6);

(RUN ? describe : describe.skip)('two EVM chains, two local Hardhat nodes', () => {
  jest.setTimeout(240_000);
  const refA = ethers.hexlify(ethers.randomBytes(32));
  const refB = ethers.hexlify(ethers.randomBytes(32));

  beforeAll(async () => {
    for (const c of [A, B]) startNode(c);
    for (const c of [A, B]) { await ready(c); await deploy(c); }
  });
  afterAll(() => { for (const c of [A, B]) stopNode(c); });

  it('credits a deposit on each chain in mirror units, the 18-decimal one rounded down', async () => {
    // A: 1,000 USDC through the rail itself (6 decimals): 998 credited.
    await devnetDeposit(A.rail!, 1_000_000_000n, refA);
    expect(await credit(A, refA)).toEqual([998_000_000n]);
    // B: 500.000000000000123456 straight into the escrow (18 decimals): its net, rounded down to mirror units.
    const amount = 500n * 10n ** 18n + 123_456n;
    const me = await B.rail!.operator.getAddress();
    await (await B.token!.mint(me, amount)).wait();
    await (await B.token!.approve(await B.rail!.escrow.getAddress(), amount)).wait();
    await (await B.escrow!.deposit(amount, refB)).wait();
    const net = amount - (amount * 20n) / 10_000n;
    expect(await credit(B, refB)).toEqual([tokenUnits(18).toMirror(net)]);
    // Each chain's float is what it backs: the sweep moved every credited unit into its payout.
    for (const c of [A, B]) expect(await payoutFloat(c.rail!)).toBe(backing.get(originOf(c)));
  });

  it('splits a withdrawal across both chains, each leg within its own backing and paid exactly', async () => {
    const limits = [await limitsOf(A), await limitsOf(B)];
    const total = limits[0].backing + limits[1].backing;
    // More on B than B backs is refused, whatever A holds.
    expect(checkLegs(limits, [{ network: limits[1].network, amount: limits[1].backing + 1n }], total, 6, fmt)).toMatch(/at most/);
    const legs = proposeSplit(limits, total)!;
    expect(legs.map((l) => l.network).sort()).toEqual([A.entry.network, B.entry.network].sort());
    for (const leg of legs) {
      const c = leg.network === A.entry.network ? A : B;
      expect(leg.amount).toBe(backing.get(originOf(c)));
      const to = ethers.Wallet.createRandom().address;
      await payEvmWithdrawal(c.rail!, to, leg.amount, BigInt(Date.now()));
      const gross = tokenUnits(c.decimals).toToken(leg.amount);
      expect(await c.token!.balanceOf(to)).toBe(gross - (gross * 20n) / 10_000n);
      backing.set(originOf(c), backing.get(originOf(c))! - leg.amount);
    }
  });

  it('refuses a payout on a chain that backs too little', async () => {
    const limits = [await limitsOf(A), await limitsOf(B)];
    expect(checkLegs(limits, [{ network: limits[0].network, amount: 1n }], 1n, 6, fmt)).toMatch(/no deposits back it/);
    expect(proposeSplit(limits, 1n)).toBeNull();
  });
});
