import { randomBytes } from 'node:crypto';
import { Address, Keypair, StrKey, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { notSent, NotSent } from '../outcome';
import { assetBalance, type StellarRail } from '../stellar';
import { invoke, readContract, type InvokeDeps } from '../soroban';
import { cosignerPost } from './cosigner';
import type { DestinationState, Finding, MoveRow, ReserveDriver, VaultRow } from './runner';
import { ForeignStampedKeys, isSettlxPair, type ExpectedKeys } from './stamped-keys';

/**
 * Reserve vaults on Stellar, custody v2: Soroban vault contracts built by the
 * vault registry, owned by [owner0, cosigner, cold]. The contract enforces
 * the delay, the destination list and one-owner cancel; this service holds
 * owner0 only. Deposits land in the hot wallet (the treasury account) and
 * spare float is parked into vaults with a token transfer. Guardians act
 * from their own wallets, never through this service. The registry stamps
 * whatever pair the admin last set (set_keys), so a vault is opened only
 * while that pair is SettlX's own (`expected`, stamped-keys.ts), and each
 * vault's owner 1 and owner 2 are read from its owners(), with owner 0 (final
 * review I-1). A park is a plain token transfer, which nothing on chain
 * checks, so this is the only check before one.
 *
 * `move.signed` carries the vault's transfer id (hex) for Stellar moves. When
 * it was never recorded (a pass died after proposing), the id is derived
 * again from the vault's own transfer_id(to, amount, salt) view.
 *
 * The co-signer's authorisation is bounded by its validUntilLedger (at most
 * ~10 minutes ahead), after which the co-signer stops counting it: a move
 * that failed after co-signing is not kept for re-broadcast here
 * (`keepsCosignature` false), unlike Sepolia's never-expiring signature.
 */

/** What the co-signer is asked for at /v1/stellar/authorize, and what it answers. */
export type StellarAuthorize = (body: { entry: string; validUntilLedger: number; reason: MoveRow['reason'] }) => Promise<{ entry: string }>;

const TOKEN_DECIMALS = 7; // a Stellar Asset Contract counts in stroops
const KIND_NONE = 0;
const KIND_VAULT = 1;
/**
 * A proposal's deadline (and a vault creation's): the runner records it, and the envelope's maxTime
 * never passes it (soroban.ts), so a proposal not found on the chain after
 * it never will be. Covers the co-signer's answer (75 s at most) and the
 * envelope's two minutes, with room to spare.
 */
const PROPOSAL_WINDOW_MS = 10 * 60_000;
const TRANSFER_ID = /^[0-9a-f]{64}$/;

/**
 * Owner 0's keypair, from the secret stored for `vault`. A secret that does
 * not parse is refused as NotSent with a message that holds no key material
 * and no cause: the runner stores and logs a NotSent's message (audit DE:L-3).
 */
export function ownerZeroKeypair(vault: VaultRow, serverSecret: string): Keypair {
  try {
    return Keypair.fromSecret(serverSecret);
  } catch {
    throw new NotSent(`owner-0 key for vault ${vault.id} does not parse`);
  }
}

/** The address at which `registry` builds a vault for `saltHex`: known before it is built, from the registry and the salt alone. */
export function vaultAddressOf(passphrase: string, registry: string, saltHex: string): string {
  const from = new xdr.ContractIdPreimageFromAddress({ address: new Address(registry).toScAddress(), salt: Buffer.from(saltHex, 'hex') });
  return StrKey.encodeContract(hash(xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: hash(Buffer.from(passphrase)), contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(from),
  })).toXDR()));
}

/** A vault asked for whose creation has not been seen through: its owner 0, its salt, and when it can no longer land (ms). */
interface Opening { owner0: Keypair; salt: string; until: number }
/**
 * Openings not seen through, by registry. Kept for the process and not in the
 * driver, which is built again for every pass. Lost in a restart: the vault,
 * if it landed, is then one nobody holds owner 0 of, and empty for good.
 */
const openings = new Map<string, Opening>();

export function stellarReserveDriver(
  rail: StellarRail, registry: string, decimals: number, expected: ExpectedKeys,
  invokeFn = invoke, readFn = readContract,
  authorize: StellarAuthorize = (b) => cosignerPost('/v1/stellar/authorize', b),
): ReserveDriver {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > TOKEN_DECIMALS) {
    throw new Error(`rail decimals ${decimals} cannot be expressed in stroops (${TOKEN_DECIMALS} decimals)`);
  }
  const d: InvokeDeps = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
  const sac = rail.asset.contractId(rail.passphrase);
  const addr = (s: string) => new Address(s).toScVal();
  // The token contract counts in stroops (7 decimals); the planner and the
  // database count in the rail's units (`decimals`). Convert at this edge only:
  // out exactly, back in rounded down (a fraction of a unit is never counted as held).
  const scale = 10n ** BigInt(TOKEN_DECIMALS - decimals);
  const i128 = (n: bigint) => nativeToScVal(n * scale, { type: 'i128' });
  const fromStroops = (v: unknown) => BigInt((v as bigint | number | null) ?? 0) / scale;
  const bytes32 = (hex: string) => {
    const b = Buffer.from(hex.replace(/^0x/, ''), 'hex');
    if (b.length !== 32) throw new Error('expected 32 bytes');
    return nativeToScVal(b);
  };
  /** Each vault's owners in their fixed order [server, cosigner, cold], read once: the registry builds the vault with them and nothing changes them. */
  const ownersOf = new Map<string, string[]>();
  const ownersAt = async (vault: VaultRow): Promise<string[]> => {
    let owners = ownersOf.get(vault.address);
    if (!owners) {
      const read = (await readFn(d, vault.address, 'owners', [])) as string[];
      if (!Array.isArray(read) || read.length !== 3) throw new Error(`vault ${vault.address} does not report three owners`);
      owners = read.map(String);
      ownersOf.set(vault.address, owners);
    }
    return owners;
  };
  const ownerDeclared = async (vault: VaultRow, i: 0 | 1 | 2): Promise<boolean> =>
    (await readFn(d, registry, 'is_compromised', [addr((await ownersAt(vault))[i])])) === true;
  /** A move's transfer id: as recorded, or as the vault itself computes it from (to, amount, salt). */
  const idOf = async (vault: VaultRow, move: MoveRow): Promise<string> => {
    if (move.signed && TRANSFER_ID.test(move.signed)) return move.signed;
    const id = await readFn(d, vault.address, 'transfer_id', [addr(move.toAddress), i128(move.amount), bytes32(move.ref)]);
    return Buffer.from(id as Uint8Array).toString('hex');
  };

  /** The vault at `address`, checked to be the one opened with `owner0`, as the runner stores it. */
  const opened = async (address: string, owner0: Keypair) => {
    // The owners the vault itself was built with, in their fixed order [server, cosigner, cold].
    const owners = ((await readFn(d, address, 'owners', [])) as string[]).map(String);
    if (owners.length !== 3 || owners[0] !== owner0.publicKey()) {
      openings.delete(registry); // not ours, and never will be
      throw new Error(`vault ${address} is not owned by the owner 0 kept here`);
    }
    const delay = Number(await readFn(d, registry, 'delay', []));
    openings.delete(registry);
    return { address, owners, serverSecret: owner0.secret(), activeAt: new Date(Date.now() + delay * 1000) };
  };

  return {
    network: 'stellar-testnet',
    oneOutflowPerVault: false,
    proposalWindowMs: PROPOSAL_WINDOW_MS,
    keepsCosignature: false,

    // Index 0 is the key held here, index 1 the co-signer's, index 2 the cold key.
    serverKeyDeclared: (vault: VaultRow) => ownerDeclared(vault, 0),
    cosignerKeyDeclared: (vault: VaultRow) => ownerDeclared(vault, 1),
    coldKeyDeclared: (vault: VaultRow) => ownerDeclared(vault, 2),
    expectedKeys: expected,
    stampedKeys: async (vault: VaultRow) => { const o = await ownersAt(vault); return [o[1], o[2]]; },
    // As the co-signer reads it: kind_of is 1 while the registry lists the vault, 0 once declared or removed.
    vaultListed: async (vault: VaultRow) => Number(await readFn(d, registry, 'kind_of', [addr(vault.address)])) === KIND_VAULT,

    async destinationState(to: string): Promise<DestinationState> {
      if ((await readFn(d, registry, 'is_compromised', [addr(to)])) === true) return 'declared';
      return (await readFn(d, registry, 'is_destination', [addr(to)])) === true ? 'listed' : 'unlisted';
    },

    hotAddress: () => rail.treasury.publicKey(),
    hotBalance: () => assetBalance(rail, rail.treasury.publicKey(), decimals),
    inflowBalance: async () => 0n,
    vaultBalance: async (address) => fromStroops(await readFn(d, sac, 'balance', [addr(address)])),

    async createVault() {
      // One sent earlier whose outcome was never read: it may have landed, and its owner 0 is held only here. Asking for
      // another with a new key would leave it behind and pay for it again, every pass for as long as the answer stays unreadable.
      const earlier = openings.get(registry);
      if (earlier) {
        const address = vaultAddressOf(rail.passphrase, registry, earlier.salt);
        if (Number(await readFn(d, registry, 'kind_of', [addr(address)])) === KIND_VAULT) return opened(address, earlier.owner0);
        if (Date.now() <= earlier.until) throw new Error(`create_vault: vault ${address}: its outcome is not known yet; looked up again next pass`);
        openings.delete(registry); // it never landed, and no longer can
      }
      // The pair the registry would stamp now (keys(): cosigner, cold): never one SettlX does not hold, or the
      // vault's other two owners could be the multisig's (`keys` event). Read before anything is sent.
      const keys = await readFn(d, registry, 'keys', []);
      if (!Array.isArray(keys) || keys.length !== 2) throw new Error('registry.keys: expected (cosigner, cold)');
      const [cosigner, cold] = keys.map(String);
      if (!isSettlxPair(expected, cosigner, cold)) throw new ForeignStampedKeys('stellar-testnet', cosigner, cold, expected, 'registry');
      const owner0 = Keypair.random();
      const salt = randomBytes(32).toString('hex');
      const until = Date.now() + PROPOSAL_WINDOW_MS;
      openings.set(registry, { owner0, salt, until });
      try {
        const { value } = await invokeFn(d, registry, 'create_vault',
          [addr(rail.sponsor.publicKey()), addr(owner0.publicKey()), bytes32(salt)], [rail.sponsor], undefined, Math.floor(until / 1000));
        return await opened(String(value), owner0);
      } catch (e) {
        if (e instanceof NotSent) openings.delete(registry); // certainly not on the chain: nothing to look up
        throw e;
      }
    },

    async sweep() { throw new Error('Stellar deposits land in the hot wallet; nothing to sweep'); },

    park: async (vault, amount) => (await invokeFn(d, sac, 'transfer',
      [addr(rail.treasury.publicKey()), addr(vault), i128(amount)], [rail.treasury])).hash,

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason'], notAfter?: Date) {
      // Parsed outside the try below, whose notSent(e) would keep the parser's message.
      const owner0 = ownerZeroKeypair(vault, serverSecret);
      let args: ReturnType<typeof addr>[];
      try {
        const [, cosigner] = (await readFn(d, vault.address, 'owners', [])) as string[];
        args = [addr(owner0.publicKey()), addr(cosigner), addr(to), i128(amount), bytes32(ref)];
      } catch (e) {
        throw notSent(e); // the vault has not been invoked yet
      }
      // invoke throws NotSent itself for everything that certainly never reached the chain.
      const { hash, value } = await invokeFn(d, vault.address, 'propose', args, [owner0],
        async (entry, validUntilLedger) => (await authorize({ entry, validUntilLedger, reason })).entry,
        notAfter ? Math.floor(notAfter.getTime() / 1000) : undefined);
      const id = Buffer.from(value as Uint8Array).toString('hex');
      const p = await readFn(d, vault.address, 'pending', [bytes32(id)]);
      return { readyAt: new Date(Number(p?.ready_at ?? 0) * 1000), signed: id, tx: hash };
    },

    async findProposal(vault: VaultRow, move: MoveRow): Promise<Finding> {
      const id = await idOf(vault, move);
      // Pending first, then spent: a transfer moves only from pending to spent.
      const p = await readFn(d, vault.address, 'pending', [bytes32(id)]);
      if (p) return { state: 'pending', readyAt: new Date(Number(p.ready_at) * 1000), signed: id };
      if (await readFn(d, vault.address, 'spent', [bytes32(id)])) return { state: 'spent', id };
      return { state: 'absent' };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const id = await idOf(vault, move);
      if (await readFn(d, vault.address, 'spent', [bytes32(id)])) return `already-done:${id}`;
      return (await invokeFn(d, vault.address, 'execute', [bytes32(id)], [])).hash;
    },

    async cancelMove(vault: VaultRow, serverSecret: string, move: MoveRow) {
      const owner0 = ownerZeroKeypair(vault, serverSecret);
      let id: string;
      try {
        id = await idOf(vault, move);
      } catch (e) {
        throw notSent(e); // the vault has not been invoked yet
      }
      // One healthy owner cancels: cancel(owner, id), authorised by owner 0. invoke throws NotSent itself for what never reached the chain.
      return (await invokeFn(d, vault.address, 'cancel', [addr(owner0.publicKey()), bytes32(id)], [owner0])).hash;
    },

    async retire(vault: VaultRow) {
      // Already off the registry's list (retired earlier, or removed): nothing to do.
      if (Number(await readFn(d, registry, 'kind_of', [addr(vault.address)])) === KIND_NONE) return;
      await invokeFn(d, registry, 'retire_vault', [addr(rail.sponsor.publicKey()), addr(vault.address)], [rail.sponsor]);
    },
  };
}
