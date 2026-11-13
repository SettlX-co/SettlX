import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import type { TokenUnits } from '@settlx/shared';
import { notSent, NotSent } from '../outcome';
import { tokenUnitsOf, type EvmRail } from '../evm';
import { cosignerPost } from './cosigner';
import type { Cosignature, DestinationState, Finding, MoveRow, ReserveDriver, VaultRow } from './runner';
import { ForeignStampedKeys, isSettlxPair, type ExpectedKeys } from './stamped-keys';

/**
 * Reserve vaults on an EVM chain, custody v2: one driver per configured chain
 * with vaults (rails/reserves/index.ts). The planner and the runner work in
 * mirror units; this driver reads balances in mirror units (rounded down) and
 * sends exactly the token units they stand for (`units`: the token's own
 * decimals, read from it, unless a caller gives others).
 *
 * Each vault is built by the VaultFactory and owned by [owner0, cosigner,
 * cold]. owner0 is a fresh key per vault, generated here, and it is the only
 * owner key this service ever holds. A transfer out needs owner0 and the
 * co-signer, which signs only what its own policy allows; the cold key, on a
 * named person's hardware wallet, can cancel and recovers a vault if the
 * co-signer is lost. The operator key creates vaults, sweeps deposits into
 * them and parks spare float -- none of which can send money outside the
 * registry's own wallets. Guardians act from their own wallets, never
 * through this service. The factory stamps whatever pair the admin last set,
 * so a vault is opened only while that pair is SettlX's own (`expected`,
 * stamped-keys.ts), and each vault's owner 1 and owner 2 are read from the
 * vault itself, with owner 0 (final review I-1).
 *
 *   RAILS_TX_WAIT_MS  how long any send here waits for its receipt (default
 *                     TX_WAIT_MS, ten minutes). Past it the outcome is
 *                     unknown, not NotSent: the runner looks it up next pass.
 */
const abi = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;

export interface EvmVaultDeps {
  /** VaultFactory, connected to rail.operator. */
  factory: ethers.Contract;
  /** VaultRegistry, read-only. */
  registry: ethers.Contract;
  /** ReserveVault, connected to rail.operator. */
  vaultAt(address: string): ethers.Contract;
  cosign(body: { vault: string; to: string; amount: string; salt: string; reason: string }): Promise<{ signature: string }>;
  newServerKey(): ethers.Wallet | ethers.HDNodeWallet;
  now(): Date;
  /** How long a send waits for its receipt (default TX_WAIT_MS). */
  txWaitMs?: number;
}

/** A transaction's receipt is awaited this long before its outcome is called unknown. */
export const TX_WAIT_MS = 600_000;

/** RAILS_TX_WAIT_MS, read: a positive whole number of milliseconds, TX_WAIT_MS when unset. */
export function txWaitMsOf(raw: string | undefined): number {
  if (raw === undefined) return TX_WAIT_MS;
  const ms = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(ms) || ms <= 0) throw new Error(`RAILS_TX_WAIT_MS=${raw} is not a number of milliseconds`);
  return ms;
}

/**
 * The co-signer's signing route for `network`. Sepolia keeps the path it had
 * before there were other chains (the co-signer serves both); every other
 * chain is named in the path.
 */
export function cosignPath(network: string): string {
  return network === 'ethereum-sepolia' ? '/v1/sepolia/transfer-signature' : `/v1/evm/${network}/transfer-signature`;
}

export function evmVaultDeps(rail: EvmRail, factory: string, registry: string): EvmVaultDeps {
  return {
    factory: new ethers.Contract(factory, abi('VaultFactory'), rail.operator),
    registry: new ethers.Contract(registry, abi('VaultRegistry'), rail.provider),
    vaultAt: (a) => new ethers.Contract(a, abi('ReserveVault'), rail.operator),
    cosign: (b) => cosignerPost(cosignPath(rail.network), b),
    newServerKey: () => ethers.Wallet.createRandom(),
    now: () => new Date(),
    txWaitMs: txWaitMsOf(process.env.RAILS_TX_WAIT_MS),
  };
}

const TRANSFER_TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
const CANCEL_TYPES = { Cancel: [{ name: 'id', type: 'bytes32' }] };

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
/** VaultRegistry.Kind.Vault. */
const KIND_VAULT = 1;

/**
 * Owner 0's wallet, from the key stored for `vault`. A key that does not
 * parse (a corrupted or hand-edited row) is refused as NotSent with a message
 * that holds no key material and no cause: ethers echoes a non-hex key in
 * full, and the runner stores and logs a NotSent's message (audit DE:L-3).
 */
export function ownerZeroWallet(vault: VaultRow, serverSecret: string): ethers.Wallet {
  try {
    return new ethers.Wallet(serverSecret);
  } catch {
    throw new NotSent(`owner-0 key for vault ${vault.id} does not parse`);
  }
}

export function evmReserveDriver(
  rail: EvmRail, deps: EvmVaultDeps, expected: ExpectedKeys,
  opts: { network?: string; units?: () => Promise<TokenUnits> } = {},
): ReserveDriver {
  const network = opts.network ?? rail.network;
  // Never assumed: a token with 18 decimals moved as if it had 6 would move 10^12 times too little.
  const units = opts.units ?? (() => tokenUnitsOf(rail));
  /** Mirror units to the token units a contract call takes, exactly. */
  const tok = async (v: bigint) => (await units()).toToken(v);
  /** A token balance in mirror units, rounded down. */
  const mir = async (v: bigint) => (await units()).toMirror(v);
  const waitMs = deps.txWaitMs ?? TX_WAIT_MS;
  /** The receipt, or a plain Error (never NotSent: the transaction may still be mined) once `waitMs` has passed. */
  const receiptOf = async (tx: ethers.ContractTransactionResponse) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error(`transaction ${tx.hash}: no receipt after ${waitMs} ms; outcome unknown`)), waitMs);
    });
    try {
      // ethers stops polling at the same bound; the race holds even for a provider that ignores it.
      return await Promise.race([tx.wait(1, waitMs), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Each vault's owners, each read once: the factory sets them at construction and nothing changes them. */
  const owners = new Map<string, string>();
  const ownerAt = async (vault: VaultRow, i: 0 | 1 | 2): Promise<string> => {
    const k = `${vault.address}|${i}`;
    let o = owners.get(k);
    if (!o) {
      const v = deps.vaultAt(vault.address);
      o = String(await (i === 0 ? v.owner0() : i === 1 ? v.owner1() : v.owner2()));
      owners.set(k, o);
    }
    return o;
  };

  /**
   * Send and wait for the receipt, at most `waitMs`. NotSent when the
   * transaction certainly changed nothing (refused before broadcast, or
   * included and reverted); any other failure, a receipt that never came
   * included, leaves its outcome unknown. The operator's nonce is resynced on
   * every failure, so the next send is not wedged.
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
      r = await receiptOf(tx);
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

  /** The vault's EIP-712 domain: OpenZeppelin EIP712("SettlX reserve vault", "1"). */
  const domainOf = (vault: VaultRow) => ({ name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vault.address });

  return {
    network,
    oneOutflowPerVault: false,
    proposalWindowMs: PROPOSAL_WINDOW_MS,
    // An EIP-712 transfer signature has no expiry: the co-signer counts it until the id is spent.
    keepsCosignature: true,

    serverKeyDeclared: async (vault: VaultRow) => (await deps.registry.isCompromised(await ownerAt(vault, 0))) === true,
    cosignerKeyDeclared: async (vault: VaultRow) => (await deps.registry.isCompromised(await ownerAt(vault, 1))) === true,
    coldKeyDeclared: async (vault: VaultRow) => (await deps.registry.isCompromised(await ownerAt(vault, 2))) === true,
    expectedKeys: expected,
    stampedKeys: async (vault: VaultRow) => [await ownerAt(vault, 1), await ownerAt(vault, 2)],
    // The raw entry, as the co-signer reads it: listed as a vault even while its delay runs.
    vaultListed: async (vault: VaultRow) => Number((await deps.registry.entries(vault.address)).kind) === KIND_VAULT,

    async destinationState(to: string): Promise<DestinationState> {
      if ((await deps.registry.isCompromised(to)) === true) return 'declared';
      return (await deps.registry.isDestination(to)) === true ? 'listed' : 'unlisted';
    },

    hotAddress: () => rail.payout.target as string,
    hotBalance: async () => mir((await rail.token.balanceOf(await rail.payout.getAddress())) as bigint),
    inflowBalance: async () => mir((await rail.token.balanceOf(rail.escrow.target)) as bigint),
    vaultBalance: async (address) => mir((await rail.token.balanceOf(address)) as bigint),

    async createVault() {
      // The pair the factory would stamp now: never one SettlX does not hold, or the vault's other two owners
      // could be the multisig's (KeysChanged). Read before anything is sent.
      const [cosigner, cold] = [String(await deps.factory.cosigner()), String(await deps.factory.cold())];
      if (!isSettlxPair(expected, cosigner, cold)) throw new ForeignStampedKeys(network, cosigner, cold, expected, 'factory');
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
    sweep: async (vault, amount) => { const t = await tok(amount); return (await send(rail.escrow.sweepTo(vault, t))).hash; },
    park: async (vault, amount) => { const t = await tok(amount); return (await send(rail.payout.park(vault, t))).hash; },

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason'], notAfter?: Date, cosignature?: Cosignature) {
      const v = deps.vaultAt(vault.address);
      // Parsed outside the try below, whose notSent(e) would keep ethers' message, key and all.
      const owner0 = ownerZeroWallet(vault, serverSecret);
      let id: string; let mine: string; let signature: string; let tokens: bigint;
      try {
        tokens = await tok(amount);
        id = await v.transferId(to, tokens, ref);
        // Already on the chain (a pass that died after proposing): neither the co-signer nor the chain is asked again.
        const existing = await v.pending(id);
        if (existing.readyAt > 0n) return { readyAt: new Date(Number(existing.readyAt) * 1000) };
        if (notAfter && deps.now().getTime() > notAfter.getTime() - SEND_MARGIN_MS) throw new Error('too close to its deadline to send');
        mine = await owner0.signTypedData(domainOf(vault), TRANSFER_TYPES, { to, amount: tokens, salt: ref });
        if (cosignature?.stored) {
          // Given before, and still counted by the co-signer: the same signature, never a second request.
          signature = cosignature.stored;
        } else {
          ({ signature } = await deps.cosign({ vault: vault.address, to, amount: tokens.toString(), salt: ref, reason }));
          // Kept before it is broadcast: a crash between signing and sending must not lose it.
          await cosignature?.keep?.(signature);
        }
      } catch (e) {
        throw notSent(e); // nothing broadcast yet
      }
      const { hash } = await send(v.propose(to, tokens, ref, mine, signature));
      const p = await v.pending(id);
      return { readyAt: new Date(Number(p.readyAt) * 1000), tx: hash };
    },

    async findProposal(vault: VaultRow, move: MoveRow): Promise<Finding> {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, await tok(move.amount), move.ref);
      // Pending first, then spent: a transfer moves only from pending to spent.
      const p = await v.pending(id);
      if (p.readyAt > 0n) return { state: 'pending', readyAt: new Date(Number(p.readyAt) * 1000) };
      if (await v.spent(id)) return { state: 'spent', id };
      return { state: 'absent' };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, await tok(move.amount), move.ref);
      if (await v.spent(id)) return `already-done:${id}`;
      return (await send(v.execute(id))).hash;
    },

    async cancelMove(vault: VaultRow, serverSecret: string, move: MoveRow) {
      const owner0 = ownerZeroWallet(vault, serverSecret);
      const v = deps.vaultAt(vault.address);
      let id: string; let signature: string;
      try {
        id = await v.transferId(move.toAddress, await tok(move.amount), move.ref);
        // One healthy owner cancels (ReserveVault.cancel): owner 0's signature over Cancel(id), sent by the operator.
        signature = await owner0.signTypedData(domainOf(vault), CANCEL_TYPES, { id });
      } catch (e) {
        throw notSent(e); // nothing broadcast yet
      }
      return (await send(v.cancel(id, signature))).hash;
    },

    async retire(vault: VaultRow) {
      // The raw listing, not isVault (which also needs the delay to have passed): already removed means nothing to do.
      const { kind } = await deps.registry.entries(vault.address);
      if (Number(kind) !== 0) await send(deps.factory.retire(vault.address));
    },
  };
}
