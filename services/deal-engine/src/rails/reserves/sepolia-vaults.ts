import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { notSent, NotSent } from '../outcome';
import { payoutFloat, type SepoliaRail } from '../sepolia';
import { cosignerPost } from './cosigner';
import type { Finding, MoveRow, ReserveDriver, VaultRow } from './runner';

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

/**
 * A broadcast EVM transaction has no expiry: one whose receipt never came
 * back is given this long to show up on the chain before it is written off.
 */
const PROPOSAL_WINDOW_MS = 3600_000;
/** A proposal is not broadcast with less than this left before its deadline. */
const SEND_MARGIN_MS = 30 * 60_000;

/** ethers error codes for a transaction refused before it was broadcast (estimation or the node said no). */
const REFUSED_BEFORE_BROADCAST = new Set(['CALL_EXCEPTION', 'INSUFFICIENT_FUNDS', 'NONCE_EXPIRED', 'REPLACEMENT_UNDERPRICED', 'INVALID_ARGUMENT']);
const codeOf = (e: unknown) => (e as { code?: string })?.code;

export function sepoliaReserveDriver(rail: SepoliaRail, deps: SepoliaVaultDeps): ReserveDriver {
  /**
   * Send and wait for the receipt. NotSent when the transaction certainly
   * changed nothing (refused before broadcast, or included and reverted);
   * any other failure leaves its outcome unknown. The operator's nonce is
   * resynced on every failure, so the next send is not wedged.
   */
  const send = async (p: Promise<ethers.ContractTransactionResponse>) => {
    let tx: ethers.ContractTransactionResponse;
    try {
      tx = await p;
    } catch (e) {
      rail.operator.reset();
      throw REFUSED_BEFORE_BROADCAST.has(codeOf(e) ?? '') ? notSent(e) : e;
    }
    let r: ethers.ContractTransactionReceipt | null;
    try {
      r = await tx.wait();
    } catch (e) {
      rail.operator.reset();
      // ethers throws CALL_EXCEPTION with the receipt for a transaction that was included and reverted.
      if (codeOf(e) === 'CALL_EXCEPTION' && (e as { receipt?: unknown }).receipt) throw new NotSent(`transaction ${tx.hash} reverted`, { cause: e });
      throw e;
    }
    if (!r) { rail.operator.reset(); throw new Error(`transaction ${tx.hash}: no receipt`); }
    if (r.status !== 1) { rail.operator.reset(); throw new NotSent(`transaction ${tx.hash} reverted`); }
    return { hash: tx.hash, receipt: r };
  };

  return {
    network: 'ethereum-sepolia',
    oneOutflowPerVault: false,
    proposalWindowMs: PROPOSAL_WINDOW_MS,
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

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason'], notAfter?: Date) {
      const v = deps.vaultAt(vault.address);
      let id: string; let mine: string; let signature: string;
      try {
        id = await v.transferId(to, amount, ref);
        // Already on the chain (a pass that died after proposing): neither the co-signer nor the chain is asked again.
        const existing = await v.pending(id);
        if (existing.readyAt > 0n) return { readyAt: new Date(Number(existing.readyAt) * 1000) };
        if (notAfter && deps.now().getTime() > notAfter.getTime() - SEND_MARGIN_MS) throw new Error('too close to its deadline to send');
        const domain = { name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vault.address };
        mine = await new ethers.Wallet(serverSecret).signTypedData(domain, TRANSFER_TYPES, { to, amount, salt: ref });
        ({ signature } = await deps.cosign({ vault: vault.address, to, amount: amount.toString(), salt: ref, reason }));
      } catch (e) {
        throw notSent(e); // nothing broadcast yet
      }
      const { hash } = await send(v.propose(to, amount, ref, mine, signature));
      const p = await v.pending(id);
      return { readyAt: new Date(Number(p.readyAt) * 1000), tx: hash };
    },

    async findProposal(vault: VaultRow, move: MoveRow): Promise<Finding> {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, move.amount, move.ref);
      // Pending first, then spent: a transfer moves only from pending to spent.
      const p = await v.pending(id);
      if (p.readyAt > 0n) return { state: 'pending', readyAt: new Date(Number(p.readyAt) * 1000) };
      if (await v.spent(id)) return { state: 'spent', id };
      return { state: 'absent' };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, move.amount, move.ref);
      if (await v.spent(id)) return `already-done:${id}`;
      return (await send(v.execute(id))).hash;
    },

    async retire(vault: VaultRow) {
      // The raw listing, not isVault (which also needs the delay to have passed): already removed means nothing to do.
      const { kind } = await deps.registry.entries(vault.address);
      if (Number(kind) !== 0) await send(deps.factory.retire(vault.address));
    },
  };
}
