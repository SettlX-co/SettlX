import { ethers } from 'ethers';
import type { ChainFacts } from './policy';

/** Chain facts without the pending-refill total, which the server derives from the audit log. */
export type BaseFacts = Omit<ChainFacts, 'pendingRefills'>;

/**
 * The EIP-712 message ReserveVault.transferDigest hashes: domain
 * ("SettlX reserve vault", "1", chainId, vault) and
 * Transfer(address to,uint256 amount,bytes32 salt). Nothing else is ever
 * signed with the co-signer's EVM key.
 */
export function evmTransferTypedData(chainId: bigint, vault: string, to: string, amount: bigint, salt: string) {
  return {
    domain: { name: 'SettlX reserve vault', version: '1', chainId, verifyingContract: vault },
    types: { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] },
    value: { to, amount, salt },
  };
}

/** ReserveVault.transferId: keccak256(abi.encode(to, amount, salt)). */
export function evmTransferId(to: string, amount: bigint, salt: string): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, amount, salt]));
}

// Minimal fragments of the contracts in contract-deltas.md; the deal-engine's ABI files are not ours to depend on.
const REGISTRY = [
  'function factoryBuilt(address) view returns (bool)',
  'function entries(address) view returns (uint8 kind, uint64 activeAt)',
  'function isDestination(address) view returns (bool)',
  'function isCompromised(address) view returns (bool)',
];
const VAULT = [
  'function owner0() view returns (address)',
  'function owner1() view returns (address)',
  'function owner2() view returns (address)',
  'function spent(bytes32) view returns (bool)',
];
const ERC20 = ['function balanceOf(address) view returns (uint256)'];

const KIND_VAULT = 1;
const KIND_PAYOUT = 2;

/** What this co-signer is configured with, never what a request says. */
export interface EvmChain {
  registry: string;
  token: string;
  /** The RedemptionPayout contract: the only "hot" destination a refill may go to. */
  hot: string;
  /** The cold key: owner 2 of every vault this co-signer will move money into. */
  cold: string;
  /** This co-signer's own address: owner 1 of every vault it co-signs for. */
  me: string;
  /**
   * SEPOLIA_NEXT_COSIGNER: the co-signer taking over. A vault it co-owns
   * (owner 1) with the cold key or `nextCold` (owner 2) is a rotation
   * destination too (policy.ts), so this co-signer can empty its vaults into
   * its successor's.
   */
  nextCosigner?: string;
  /** SEPOLIA_NEXT_COLD: the cold key taking over, together with `nextCosigner` only. */
  nextCold?: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Everything the policy needs about a move, read from the co-signer's own RPC.
 * Liveness of the destination comes from the registry's own `isDestination`
 * (the chain's clock, not ours). A vault's owners are read only from a vault
 * the factory built: anything else could answer whatever it likes.
 */
export async function readEvmFacts(runner: ethers.ContractRunner, c: EvmChain, vault: string, to: string): Promise<BaseFacts> {
  const r = new ethers.Contract(c.registry, REGISTRY, runner);
  const [vaultBuilt, vaultEntry, toBuilt, toEntry, toLive, toCompromised, hotBalance] = await Promise.all([
    r.factoryBuilt(vault) as Promise<boolean>,
    r.entries(vault) as Promise<ethers.Result>,
    r.factoryBuilt(to) as Promise<boolean>,
    r.entries(to) as Promise<ethers.Result>,
    r.isDestination(to) as Promise<boolean>,
    r.isCompromised(to) as Promise<boolean>,
    new ethers.Contract(c.token, ERC20, runner).balanceOf(c.hot) as Promise<bigint>,
  ]);
  const owners = async (v: string): Promise<[string, string]> => {
    const k = new ethers.Contract(v, VAULT, runner);
    return Promise.all([k.owner1() as Promise<string>, k.owner2() as Promise<string>]);
  };
  // Owner 0 (the server key) of the source vault, and whether it is declared (two guardians or the admin).
  const serverDeclared = async (v: string): Promise<boolean> =>
    r.isCompromised(await (new ethers.Contract(v, VAULT, runner).owner0() as Promise<string>)) as Promise<boolean>;
  const [vaultOwners, toOwners, sourceServerDeclared] = await Promise.all([
    vaultBuilt ? owners(vault) : null, toBuilt ? owners(to) : null, vaultBuilt ? serverDeclared(vault) : null,
  ]);
  // The destination's owner 1 and owner 2 (co-signer, cold key): neither may be declared.
  const toOwnersDeclared = toOwners === null ? null : await Promise.all(toOwners.map((o) => r.isCompromised(o) as Promise<boolean>));
  const toKind = Number(toEntry[0]);
  return {
    vaultFromRegistry: vaultBuilt,
    // Listed even while its delay runs, so a draining vault still qualifies; a not-yet-active one holds nothing.
    vaultListed: Number(vaultEntry[0]) === KIND_VAULT,
    iAmOwner: vaultOwners !== null && same(vaultOwners[0], c.me),
    destinationKind: !toLive ? 'none'
      : toKind === KIND_VAULT ? 'vault'
      : toKind === KIND_PAYOUT && same(to, c.hot) ? 'hot'
      : 'none',
    destinationFromRegistry: toBuilt,
    destinationOwnersOk: toOwners !== null && same(toOwners[0], c.me) && same(toOwners[1], c.cold),
    destinationOwnersNext: toOwners !== null && c.nextCosigner !== undefined && same(toOwners[0], c.nextCosigner)
      && (same(toOwners[1], c.cold) || (c.nextCold !== undefined && same(toOwners[1], c.nextCold))),
    destinationOwnersHealthy: toOwnersDeclared !== null && toOwnersDeclared.every((d) => d === false),
    destinationCompromised: toCompromised,
    hotBalance,
    sourceServerHealthy: sourceServerDeclared === false,
  };
}

/**
 * Where a signed transfer stands on chain:
 *   - `spent`: the vault executed or cancelled this id. Final for the id: no
 *     signature over it can ever be used again.
 *   - `expired`: (Stellar only) this one authorisation ran out unproposed.
 *     Final for that signature only; the same id may be signed again.
 *   - `open`: it may still be proposed or executed, so it counts.
 */
export type Settlement = 'spent' | 'expired' | 'open';

/**
 * A signed refill stops counting toward the hot ceiling once the vault marks
 * its id spent (executed or cancelled). Until then it may still be proposed:
 * an EVM signature does not expire.
 */
export async function evmRefillSettled(runner: ethers.ContractRunner, vault: string, transferId: string): Promise<Settlement> {
  return (await new ethers.Contract(vault, VAULT, runner).spent(transferId)) === true ? 'spent' : 'open';
}
