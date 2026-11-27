/**
 * The BTC mirror deployed by deployBtcMirror on a local Hardhat node (chain id
 * 31337, a test chain), next to a real Issuer: the mirror reads back as mBTC
 * with 6 decimals, the Issuer is its one minter, and the Issuer issues and
 * redeems it under each Bitcoin network's origin, keeping the three backings
 * apart (a redemption on regtest cannot draw on the testnet's backing).
 *
 * Opt-in, since it starts a Hardhat node from the private blockchain checkout:
 *   (cd "D:/Sermium/private blockchain" && npx hardhat compile)
 *   RAILS_BTC_MIRROR_IT=1 npx jest src/rails/bitcoin/deploy-mirror.int.test.ts
 * PRIVATE_BLOCKCHAIN_DIR overrides where that checkout is.
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';
import { BITCOIN_NETWORKS, BTC_UNITS, bitcoinOriginId } from '@settlx/shared';
import { deployBtcMirror } from './deploy-mirror';

const RUN = process.env.RAILS_BTC_MIRROR_IT === '1';
const PB = process.env.PRIVATE_BLOCKCHAIN_DIR ?? resolve(__dirname, '../../../../../../private blockchain');
const PORT = 8613;
/** Hardhat's account #0 and #1: well-known development keys, never anything of value. */
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const artifact = (p: string) => {
  const a = JSON.parse(readFileSync(join(PB, 'artifacts', 'contracts', p), 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode as string };
};

let node: ChildProcess | undefined;
const stop = () => {
  const pid = node?.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM');
  } catch (e) { console.warn(`could not stop the Hardhat node on port ${PORT}: ${String(e)}`); }
};

async function ready() {
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (((await r.json()) as { result?: string }).result) return;
    } catch { /* not up yet */ }
    if (Date.now() > until) throw new Error(`no Hardhat node answered on port ${PORT}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

(RUN ? describe : describe.skip)('the BTC mirror on a local chain', () => {
  jest.setTimeout(180_000);
  beforeAll(async () => {
    node = spawn(`npx hardhat node --port ${PORT}`, { cwd: PB, shell: true, stdio: 'ignore', detached: process.platform !== 'win32' });
    await ready();
  });
  afterAll(stop);

  it('deploys as mBTC with 6 decimals, minted only by the Issuer, and keeps each Bitcoin origin\'s backing apart', async () => {
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`, 31337, { staticNetwork: true });
    const admin = new ethers.NonceManager(new ethers.Wallet(KEY, provider));
    const me = await admin.getAddress();
    const issuerArt = artifact('Issuer.sol/Issuer.json');
    const issuerDeployed = await new ethers.ContractFactory(issuerArt.abi, issuerArt.bytecode, admin).deploy(me);
    await issuerDeployed.waitForDeployment();
    const issuer = new ethers.Contract(await issuerDeployed.getAddress(), issuerArt.abi, admin);
    await (await issuer.grantRole(await issuer.ISSUER_ROLE(), me)).wait();

    const logs: string[] = [];
    const mirrorArt = JSON.parse(readFileSync(join(__dirname, '../../fiat/MirrorToken.json'), 'utf8'));
    const { address, symbol, decimals } = await deployBtcMirror({
      admin, issuer: await issuer.getAddress(), artifact: mirrorArt,
      awaitReceipt: async (hash) => { await provider.waitForTransaction(hash); }, log: (m) => logs.push(m),
    });
    expect([symbol, decimals]).toEqual(['mBTC', 6]);
    expect(logs[0]).toContain(address);

    const token = new ethers.Contract(address, mirrorArt.abi, admin);
    expect(await token.name()).toBe('Mirror BTC');
    expect(await token.hasRole(await token.MINTER_ROLE(), await issuer.getAddress())).toBe(true);
    expect(await token.hasRole(await token.MINTER_ROLE(), me)).toBe(false);
    // The admin cannot mint: only the Issuer can.
    await expect(token.mint.staticCall(me, 1n)).rejects.toBeTruthy();

    // 1 BTC is 100,000,000 sat: 1,000,000 mirror units; 150 sat is 1 unit, the other 50 stay on Bitcoin.
    const origins = BITCOIN_NETWORKS.map((n) => bitcoinOriginId(n.network, n.genesisHash));
    const [mainnet, testnet, regtest] = origins;
    const holder = ethers.Wallet.createRandom().address;
    const one = BTC_UNITS.toMirror(100_000_000n);
    expect(one).toBe(1_000_000n);
    expect(BTC_UNITS.toMirror(150n)).toBe(1n);
    for (const [i, origin] of origins.entries()) {
      await (await issuer.issue(address, holder, one, origin, ethers.id(`btc-deposit-${i}`))).wait();
    }
    expect(await token.balanceOf(holder)).toBe(3n * one);
    for (const origin of origins) expect(await issuer.backing(address, origin)).toBe(one);

    // Redeeming draws on the origin it names: burning on regtest uses the regtest's backing alone.
    const holderWallet = ethers.Wallet.createRandom().connect(provider);
    await (await admin.sendTransaction({ to: holderWallet.address, value: ethers.parseEther('1') })).wait();
    await (await issuer.issue(address, holderWallet.address, 2n * one, regtest, ethers.id('btc-deposit-x'))).wait();
    await (await token.connect(holderWallet).getFunction('approve')(await issuer.getAddress(), 3n * one)).wait();
    await expect(issuer.redeem.staticCall(address, holderWallet.address, 3n * one, regtest, ethers.id('r1'))).rejects.toBeTruthy();
    await (await issuer.redeem(address, holderWallet.address, 2n * one, regtest, ethers.id('r2'))).wait();
    expect(await issuer.backing(address, regtest)).toBe(one);
    expect(await issuer.backing(address, mainnet)).toBe(one);
    expect(await issuer.backing(address, testnet)).toBe(one);
  });
});
