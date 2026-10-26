import 'dotenv/config';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { DealRepository } from '../../deal.repository';

/**
 * ONE-OFF, DEVNET: move Sepolia's reserves onto contracts that know about
 * compromise, and split governance from the operator.
 *
 *   (service stopped)  tsx src/rails/reserves/migrate-sepolia.ts  > new settings
 *
 * - a governance key (generated here if absent, funded with a little ETH)
 *   becomes admin of a new VaultRegistry, a new payout contract (guarded by
 *   the registry: it refuses to pay once declared compromised) and a new
 *   deposit contract; the operator key keeps only paying and sweeping;
 * - the old payout float is moved to the new payout contract;
 * - every active vault gets a fresh replacement under the new registry, also
 *   listed in the old registry so the old vault may pay it; the transfer is
 *   proposed with the old vault's owner keys and executes after its delay
 *   (the restarted service runs it and retires the old vault).
 * Prints the settings to put in .env.
 */

const ARTIFACTS = process.env.CHAIN_ARTIFACTS ?? '/home/apps/private blockchain/artifacts/contracts/origin';
const art = (p: string) => {
  const a = JSON.parse(readFileSync(join(ARTIFACTS, p), 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode as string };
};
const ENV = join(__dirname, '..', '..', '..', '.env');

async function main() {
  const env = process.env;
  const provider = new ethers.JsonRpcProvider(env.RAILS_SEPOLIA_RPC);
  const operator = new ethers.NonceManager(new ethers.Wallet(env.RAILS_SEPOLIA_KEY!, provider));
  const opAddr = await operator.getAddress();
  const registryDelay = Number(env.REGISTRY_DELAY_SECS ?? 60);
  const vaultDelay = Number(env.RAILS_VAULT_DELAY_SECS ?? 300);

  let govKey = env.RAILS_SEPOLIA_GOVERNANCE_KEY;
  if (!govKey) {
    govKey = ethers.Wallet.createRandom().privateKey;
    appendFileSync(ENV, `\n# Sepolia governance key: admin of registry, payout and deposit contracts; a guardian (devnet; prod: multisig)\nRAILS_SEPOLIA_GOVERNANCE_KEY=${govKey}\n`);
  }
  const gov = new ethers.NonceManager(new ethers.Wallet(govKey, provider));
  const govAddr = await gov.getAddress();
  if ((await provider.getBalance(govAddr)) < ethers.parseEther('0.02')) {
    await (await operator.sendTransaction({ to: govAddr, value: ethers.parseEther('0.05') })).wait();
  }
  console.log(`governance ${govAddr}, operator ${opAddr}`);

  const deploy = async (signer: ethers.Signer, p: string, ...args: unknown[]) => {
    const { abi, bytecode } = art(p);
    const c = await new ethers.ContractFactory(abi, bytecode, signer).deploy(...args);
    await c.waitForDeployment();
    return new ethers.Contract(await c.getAddress(), abi, signer);
  };
  const send = async (p: Promise<ethers.ContractTransactionResponse>) => (await p).wait();
  const U = 10n ** 6n;

  const registry = await deploy(gov, 'VaultRegistry.sol/VaultRegistry.json', registryDelay, govAddr);
  const payout = await deploy(gov, 'RedemptionPayout.sol/RedemptionPayout.json',
    env.RAILS_SEPOLIA_TOKEN, env.RAILS_SEPOLIA_FEE_VAULT, 20, 5_000_000n * U, govAddr);
  await send(payout.grantRole(await payout.PAYER_ROLE(), opAddr));
  await send(payout.setGuard(await registry.getAddress()));
  const escrow = await deploy(gov, 'DepositEscrow.sol/DepositEscrow.json',
    env.RAILS_SEPOLIA_TOKEN, env.RAILS_SEPOLIA_TREASURY, env.RAILS_SEPOLIA_FEE_VAULT, 20, govAddr);
  await send(escrow.setRegistry(await registry.getAddress()));
  await send(escrow.grantRole(await escrow.SWEEPER_ROLE(), opAddr));
  await send(registry.bootstrap([await payout.getAddress()], [2]));
  console.log(`registry ${await registry.getAddress()}, payout ${await payout.getAddress()}, escrow ${await escrow.getAddress()}`);

  // The old payout float, to the new payout contract (the old one has no guard, and its admin is the operator).
  const token = new ethers.Contract(env.RAILS_SEPOLIA_TOKEN!, ['function balanceOf(address) view returns (uint256)'], provider);
  const oldPayout = new ethers.Contract(env.RAILS_SEPOLIA_PAYOUT!, ['function drain(address to, uint256 amount)'], operator);
  const float = (await token.balanceOf(env.RAILS_SEPOLIA_PAYOUT)) as bigint;
  if (float > 0n) await send(oldPayout.drain(await payout.getAddress(), float));
  console.log(`moved the float: ${ethers.formatUnits(float, 6)}`);

  // Each active vault: a fresh replacement, listed in both registries, and the transfer proposed.
  const repo = new DealRepository();
  const oldRegistry = new ethers.Contract(env.RAILS_SEPOLIA_REGISTRY!, ['function announce(address who, uint8 kind)'], operator);
  const vaultArt = art('ReserveVault.sol/ReserveVault.json');
  const pairs: Array<{ old: any; fresh: string; freshId: string; balance: bigint }> = [];
  for (const v of (await repo.railVaults('ethereum-sepolia')).filter((x) => x.status === 'ACTIVE')) {
    const owners = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const fresh = await deploy(operator, 'ReserveVault.sol/ReserveVault.json',
      env.RAILS_SEPOLIA_TOKEN, await registry.getAddress(), vaultDelay, owners.map((o) => o.address));
    const freshAddr = await fresh.getAddress();
    await send(registry.announce(freshAddr, 1));
    await send(oldRegistry.announce(freshAddr, 1));
    const freshId = await repo.addRailVault({
      network: 'ethereum-sepolia', address: freshAddr, owners: owners.map((o) => o.address),
      secrets: owners.map((o) => o.privateKey), activeAt: new Date(Date.now() + registryDelay * 1000), replaces: v.id,
    });
    await repo.setRailVaultStatus(v.id, 'ROTATING');
    pairs.push({ old: v, fresh: freshAddr, freshId, balance: (await token.balanceOf(v.address)) as bigint });
    console.log(`vault ${v.address} -> ${freshAddr}`);
  }
  console.log(`waiting ${registryDelay + 15}s for the new vaults to be listed`);
  await new Promise((r) => setTimeout(r, (registryDelay + 15) * 1000));

  const chainId = (await provider.getNetwork()).chainId;
  for (const p of pairs) {
    if (p.balance === 0n) continue;
    const secrets = await repo.railVaultSecrets(p.old.id);
    const vault = new ethers.Contract(p.old.address, vaultArt.abi, operator);
    const ref = ethers.hexlify(ethers.randomBytes(32));
    const value = { to: p.fresh, amount: p.balance, salt: ref };
    const domain = { name: 'SettlX reserve vault', version: '1', chainId, verifyingContract: p.old.address };
    const types = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
    await repo.addRailVaultMove({
      network: 'ethereum-sepolia', fromVault: p.old.id, toAddress: p.fresh, toVault: p.freshId, amount: p.balance.toString(),
      reason: 'ROTATION', status: 'PROPOSED', readyAt: new Date(Date.now() + 7 * 86_400_000), ref,
    });
    await send(vault.propose(p.fresh, p.balance, ref,
      await new ethers.Wallet(secrets[0]).signTypedData(domain, types, value),
      await new ethers.Wallet(secrets[1]).signTypedData(domain, types, value)));
    const pd = await vault.pending(await vault.transferId(p.fresh, p.balance, ref));
    const moves = await repo.railVaultMoves('ethereum-sepolia', 'PROPOSED');
    const m = moves.find((x) => x.ref === ref)!;
    await repo.setRailVaultMove(m.id, { readyAt: new Date(Number(pd.readyAt) * 1000) });
    console.log(`proposed ${ethers.formatUnits(p.balance, 6)} from ${p.old.address}, runs ${new Date(Number(pd.readyAt) * 1000).toISOString()}`);
  }

  console.log('\nNEW SETTINGS');
  console.log(`RAILS_SEPOLIA_REGISTRY=${await registry.getAddress()}`);
  console.log(`RAILS_SEPOLIA_PAYOUT=${await payout.getAddress()}`);
  console.log(`RAILS_SEPOLIA_ESCROW=${await escrow.getAddress()}`);
  console.log(`RAILS_SEPOLIA_START_BLOCK=${await provider.getBlockNumber()}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
