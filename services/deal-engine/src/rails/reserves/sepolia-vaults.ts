import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { payoutFloat, type SepoliaRail } from '../sepolia';
import { cosignerPost } from './cosigner';
import type { MoveRow, ReserveDriver, VaultRow } from './runner';

/**
 * Reserve vaults on Sepolia, custody v2.
 *
 * Each vault is built by the VaultFactory and owned by [owner0, cosigner,
 * cold]. owner0 is a fresh key per vault, generated here, and it is the only
 * owner key this service ever holds. A transfer out needs owner0 and the
 * co-signer, which signs only what its own policy allows; the cold key, on a
 * named person's hardware wallet, can cancel and recovers a vault if the
 * co-signer is lost. The operator key creates vaults, sweeps deposits into
 * them and parks spare float -- none of which can send money outside the
 * registry's own wallets. Guardians act from their own wallets, never
 * through this service.
 */
const abi = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;

export interface SepoliaVaultDeps {
  /** VaultFactory, connected to rail.operator. */
  factory: ethers.Contract;
  /** VaultRegistry, read-only. */
  registry: ethers.Contract;
  /** ReserveVault, connected to rail.operator. */
  vaultAt(address: string): ethers.Contract;
  cosign(body: { vault: string; to: string; amount: string; salt: string; reason: string }): Promise<{ signature: string }>;
  newServerKey(): ethers.Wallet | ethers.HDNodeWallet;
  now(): Date;
}

export function sepoliaVaultDeps(rail: SepoliaRail, factory: string, registry: string): SepoliaVaultDeps {
  return {
    factory: new ethers.Contract(factory, abi('VaultFactory'), rail.operator),
    registry: new ethers.Contract(registry, abi('VaultRegistry'), rail.provider),
    vaultAt: (a) => new ethers.Contract(a, abi('ReserveVault'), rail.operator),
    cosign: (b) => cosignerPost('/v1/sepolia/transfer-signature', b),
    newServerKey: () => ethers.Wallet.createRandom(),
    now: () => new Date(),
  };
}

const TRANSFER_TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };

export function sepoliaReserveDriver(rail: SepoliaRail, deps: SepoliaVaultDeps): ReserveDriver {
  const send = async (p: Promise<ethers.ContractTransactionResponse>) => {
    try {
      const tx = await p;
      const r = await tx.wait();
      if (!r || r.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
      return { hash: tx.hash, receipt: r };
    } catch (e) {
      rail.operator.reset();
      throw e;
    }
  };

  return {
    network: 'ethereum-sepolia',
    oneOutflowPerVault: false,
    hotAddress: () => rail.payout.target as string,
    hotBalance: () => payoutFloat(rail),
    inflowBalance: async () => (await rail.token.balanceOf(rail.escrow.target)) as bigint,
    vaultBalance: async (address) => (await rail.token.balanceOf(address)) as bigint,

    async createVault() {
      const server = deps.newServerKey();
      const { receipt } = await send(deps.factory.create(server.address));
      const ev = receipt.logs.map((l: any) => { try { return deps.factory.interface.parseLog(l); } catch { return null; } })
        .find((e: any) => e?.name === 'VaultCreated');
      if (!ev) throw new Error('factory did not report the vault');
      // The key kept here must be the vault's owner 0, or the vault could never move without the cold key.
      if (String(ev.args.owner0).toLowerCase() !== server.address.toLowerCase()) throw new Error('factory built the vault for another owner 0');
      return {
        address: ev.args.vault as string,
        owners: [server.address, ev.args.cosigner as string, ev.args.cold as string],
        serverSecret: server.privateKey,
        activeAt: ev.args.activeAt ? new Date(Number(ev.args.activeAt) * 1000) : deps.now(),
      };
    },

    // Both refuse anything but a vault the registry lists (DepositEscrow.sweepTo, RedemptionPayout.park).
    sweep: async (vault, amount) => (await send(rail.escrow.sweepTo(vault, amount))).hash,
    park: async (vault, amount) => (await send(rail.payout.park(vault, amount))).hash,

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(to, amount, ref);
      // Already on the chain (a pass that died after proposing): neither the co-signer nor the chain is asked again.
      const existing = await v.pending(id);
      if (existing.readyAt > 0n) return { readyAt: new Date(Number(existing.readyAt) * 1000) };
      const domain = { name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vault.address };
      const mine = await new ethers.Wallet(serverSecret).signTypedData(domain, TRANSFER_TYPES, { to, amount, salt: ref });
      const { signature } = await deps.cosign({ vault: vault.address, to, amount: amount.toString(), salt: ref, reason });
      const { hash } = await send(v.propose(to, amount, ref, mine, signature));
      const p = await v.pending(id);
      return { readyAt: new Date(Number(p.readyAt) * 1000), tx: hash };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, move.amount, move.ref);
      if (await v.spent(id)) return `already-done:${id}`;
      return (await send(v.execute(id))).hash;
    },

    async retire(vault: VaultRow) {
      if (await deps.registry.isVault(vault.address)) await send(deps.factory.retire(vault.address));
    },
  };
}
