import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { payoutFloat, type SepoliaRail } from '../sepolia';
import type { MoveRow, ReserveDriver, VaultRow } from './runner';

/**
 * Reserve vaults on Sepolia: one ReserveVault contract per vault.
 *
 * Each vault has three owner keys, two of which sign a transfer out; it then
 * waits the vault's delay, and any one owner can cancel it meanwhile. A vault
 * can only pay an address the VaultRegistry lists (another vault, or the
 * payout contract that is the hot wallet), and a vault itself only counts
 * once the registry's delay after its announcement has passed -- so neither
 * a theft nor a rotation can redirect money without a visible wait.
 *
 * Deposits land in the deposit contract and are swept straight into vaults
 * (`sweepTo`), never into one standing treasury.
 */
/** The compiled vault, copied from the chain repo (ABI and bytecode only). */
const artifact: { abi: ethers.InterfaceAbi; bytecode: string } = JSON.parse(readFileSync(join(__dirname, 'ReserveVault.json'), 'utf8'));

export function sepoliaReserveDriver(rail: SepoliaRail, registryAddress: string, delaySecs: number): ReserveDriver {
  // Registry and payout administration belong to the governance key; the
  // operator key only sweeps deposits and pays withdrawals.
  const admin = rail.governance ?? rail.operator;
  const registry = new ethers.Contract(registryAddress, REGISTRY_ABI, admin);
  const escrow = new ethers.Contract(rail.escrow.target as string, ['function sweepTo(address vault, uint256 amount)'], rail.operator);
  const payoutAdmin = new ethers.Contract(rail.payout.target as string, ['function drain(address to, uint256 amount)'], admin);
  const vaultAt = (address: string) => new ethers.Contract(address, artifact.abi, rail.operator);

  const send = async (p: Promise<ethers.ContractTransactionResponse>) => {
    try {
      const tx = await p;
      const r = await tx.wait();
      if (!r || r.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
      return tx.hash;
    } catch (e) {
      rail.operator.reset();
      rail.governance?.reset();
      throw e;
    }
  };

  const transferTypes = { Transfer: [
    { name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' },
  ] };
  const domainOf = (vault: string) => ({ name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vault });

  return {
    network: 'ethereum-sepolia',
    oneOutflowPerVault: false,
    hotAddress: () => rail.payout.target as string,
    hotBalance: () => payoutFloat(rail),
    inflowBalance: async () => (await rail.token.balanceOf(rail.escrow.target)) as bigint,
    vaultBalance: async (address) => (await rail.token.balanceOf(address)) as bigint,

    async createVault() {
      const owners = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
      const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, rail.operator);
      let vault: ethers.BaseContract;
      try {
        vault = await factory.deploy(rail.token.target, registryAddress, delaySecs, owners.map((o) => o.address));
        await vault.waitForDeployment();
      } catch (e) {
        rail.operator.reset();
        throw e;
      }
      const address = await vault.getAddress();
      await send(registry.announce(address, 1));
      const wait = Number(await registry.delay());
      return {
        address, owners: owners.map((o) => o.address), secrets: owners.map((o) => o.privateKey),
        activeAt: new Date(Date.now() + wait * 1000),
      };
    },

    sweep: (vault, amount) => send(escrow.sweepTo(vault, amount)),
    park: (vault, amount) => send(payoutAdmin.drain(vault, amount)),

    async proposeMove(vault: VaultRow, secrets: string[], to: string, amount: bigint, ref: string) {
      const v = vaultAt(vault.address);
      const id = await v.transferId(to, amount, ref);
      const existing = await v.pending(id);
      if (existing.readyAt > 0n) return { readyAt: new Date(Number(existing.readyAt) * 1000) };
      const value = { to, amount, salt: ref };
      const [a, b] = secrets.slice(0, 2).map((s) => new ethers.Wallet(s));
      const tx = await send(v.propose(to, amount, ref,
        await a.signTypedData(domainOf(vault.address), transferTypes, value),
        await b.signTypedData(domainOf(vault.address), transferTypes, value)));
      const p = await v.pending(id);
      return { readyAt: new Date(Number(p.readyAt) * 1000), tx };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const v = vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, move.amount, move.ref);
      if (await v.spent(id)) return `already-done:${id}`;
      return send(v.execute(id));
    },

    async retire(vault: VaultRow) {
      if (await registry.isVault(vault.address)) await send(registry.remove(vault.address));
    },
  };
}

export const REGISTRY_ABI = [
  'function announce(address who, uint8 kind)',
  'function remove(address who)',
  'function delay() view returns (uint64)',
  'function isVault(address) view returns (bool)',
  'function isDestination(address) view returns (bool)',
  'function isCompromised(address) view returns (bool)',
  'function declareCompromised(address who)',
];

/**
 * Declare a wallet compromised on the chain (a guardian: the governance key).
 * From then on no vault pays it, nothing is swept into it, and a declared
 * payout contract refuses to pay. Final.
 */
export async function declareSepoliaCompromised(rail: SepoliaRail, registryAddress: string, who: string): Promise<string> {
  const registry = new ethers.Contract(registryAddress, REGISTRY_ABI, rail.governance ?? rail.operator);
  if (await registry.isCompromised(who)) return 'already-declared';
  const tx = await registry.declareCompromised(who);
  await tx.wait();
  return tx.hash;
}

/** Cancel a pending transfer out of a Sepolia vault: one owner's signature. */
export async function cancelSepoliaMove(rail: SepoliaRail, vaultAddress: string, move: MoveRow, ownerSecret: string): Promise<string> {
  const v = new ethers.Contract(vaultAddress, artifact.abi, rail.operator);
  const id = await v.transferId(move.toAddress, move.amount, move.ref);
  const sig = await new ethers.Wallet(ownerSecret).signTypedData(
    { name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vaultAddress },
    { Cancel: [{ name: 'id', type: 'bytes32' }] }, { id },
  );
  const tx = await v.cancel(id, sig);
  await tx.wait();
  return tx.hash;
}
