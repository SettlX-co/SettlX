import { Account, Address, BASE_FEE, Contract, Keypair, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import type { BaseFacts, Settlement } from './evm';

export interface ParsedEntry {
  fn: string; vault: string; a: string; b: string; to: string; amount: bigint;
  /** 64 hex characters, no 0x. */
  salt: string;
  credential: string; nested: number;
}

export class BadEntry extends Error {}

const addressArg = (v: xdr.ScVal, what: string): string => {
  if (v.switch().name !== 'scvAddress') throw new BadEntry(`${what} is not an address`);
  return Address.fromScAddress(v.address()).toString();
};

/**
 * Decode exactly what the co-signer is being asked to authorise. The function
 * name and nested calls are reported for the caller to refuse; for `propose`
 * the arguments must be exactly (address a, address b, address to,
 * i128 amount, bytes32 salt) -- the contract's own signature -- or this
 * throws, so the policy never judges values it had to guess at.
 */
export function parseProposeEntry(entryXdr: string): ParsedEntry {
  const e = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
  if (e.credentials().switch().name !== 'sorobanCredentialsAddress') throw new BadEntry('not an address credential');
  const credential = Address.fromScAddress(e.credentials().address().address()).toString();
  const root = e.rootInvocation();
  if (root.function().switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') throw new BadEntry('not a contract call');
  const call = root.function().contractFn();
  const fn = call.functionName().toString();
  const base = { fn, vault: Address.fromScAddress(call.contractAddress()).toString(), credential, nested: root.subInvocations().length };
  if (fn !== 'propose') return { ...base, a: '', b: '', to: '', amount: 0n, salt: '' };
  const args = call.args();
  if (args.length !== 5) throw new BadEntry('propose takes five arguments');
  if (args[3].switch().name !== 'scvI128') throw new BadEntry('amount is not an i128');
  if (args[4].switch().name !== 'scvBytes' || args[4].bytes().length !== 32) throw new BadEntry('salt is not 32 bytes');
  return {
    ...base,
    a: addressArg(args[0], 'a'), b: addressArg(args[1], 'b'), to: addressArg(args[2], 'to'),
    amount: scValToNative(args[3]) as bigint,
    salt: Buffer.from(args[4].bytes()).toString('hex'),
  };
}

/** A read-only contract call: (contract id, function, arguments) -> native value. */
export type View = (contract: string, fn: string, args: xdr.ScVal[]) => Promise<unknown>;

/** A View through simulation on the co-signer's own RPC. */
export function rpcView(server: rpc.Server, passphrase: string): View {
  return async (contract, fn, args) => {
    const source = new Account(Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
    if (!sim.result) throw new Error(`${fn}: no result`);
    return scValToNative(sim.result.retval);
  };
}

/** What this co-signer is configured with, never what a request says. */
export interface StellarChain {
  registry: string;
  /** The token's Stellar Asset Contract, for the hot wallet's balance. */
  asset: string;
  hot: string;
  cold: string;
  me: string;
  /** STELLAR_NEXT_COSIGNER / STELLAR_NEXT_COLD: as EvmChain's nextCosigner / nextCold. */
  nextCosigner?: string;
  nextCold?: string;
}

const KIND_VAULT = 1;
const KIND_HOT = 2;
const a = (s: string) => new Address(s).toScVal();

/** Everything the policy needs about a move, read from the co-signer's own RPC. Owners are read only from registry-built vaults. */
export async function readStellarFacts(view: View, c: StellarChain, vault: string, to: string): Promise<BaseFacts> {
  const [vaultBuilt, vaultKind, toBuilt, toKind, toLive, toCompromised, hotBalance] = await Promise.all([
    view(c.registry, 'from_registry', [a(vault)]),
    view(c.registry, 'kind_of', [a(vault)]),
    view(c.registry, 'from_registry', [a(to)]),
    view(c.registry, 'kind_of', [a(to)]),
    view(c.registry, 'is_destination', [a(to)]),
    view(c.registry, 'is_compromised', [a(to)]),
    view(c.asset, 'balance', [a(c.hot)]),
  ]);
  const owners = async (v: string) => (await view(v, 'owners', [])) as string[];
  const [vaultOwners, toOwners] = await Promise.all([vaultBuilt === true ? owners(vault) : null, toBuilt === true ? owners(to) : null]);
  // Owner 0 (the server key; the order [server, cosigner, cold] is fixed) and whether it is declared (two guardians or the admin).
  const server = vaultOwners?.[0];
  const serverDeclared = typeof server === 'string' ? await view(c.registry, 'is_compromised', [a(server)]) : null;
  // The destination's owner 1 and owner 2 (co-signer, cold key): neither may be declared.
  const toKeys = Array.isArray(toOwners) && toOwners.length === 3 ? [toOwners[1], toOwners[2]] : null;
  const toKeysDeclared = toKeys === null ? null : await Promise.all(toKeys.map((o) => view(c.registry, 'is_compromised', [a(String(o))])));
  return {
    vaultFromRegistry: vaultBuilt === true,
    vaultListed: Number(vaultKind) === KIND_VAULT,
    iAmOwner: vaultOwners?.[1] === c.me,
    destinationKind: toLive !== true ? 'none'
      : Number(toKind) === KIND_VAULT ? 'vault'
      : Number(toKind) === KIND_HOT && to === c.hot ? 'hot'
      : 'none',
    destinationFromRegistry: toBuilt === true,
    destinationOwnersOk: toOwners?.[1] === c.me && toOwners?.[2] === c.cold,
    destinationOwnersNext: c.nextCosigner !== undefined && toOwners?.[1] === c.nextCosigner
      && (toOwners?.[2] === c.cold || (c.nextCold !== undefined && toOwners?.[2] === c.nextCold)),
    destinationOwnersHealthy: toKeysDeclared !== null && toKeysDeclared.every((d) => d === false),
    destinationCompromised: toCompromised === true,
    hotBalance: BigInt(hotBalance as bigint),
    sourceServerHealthy: serverDeclared === false,
  };
}

/** The vault's own transfer_id(to, amount, salt), as hex: the key `proposed` events carry. */
export async function stellarTransferId(view: View, vault: string, to: string, amount: bigint, saltHex: string): Promise<string> {
  const id = await view(vault, 'transfer_id', [a(to), nativeToScVal(amount, { type: 'i128' }), nativeToScVal(Buffer.from(saltHex, 'hex'))]);
  return Buffer.from(id as Uint8Array).toString('hex');
}

/**
 * A signed refill stops counting toward the hot ceiling once its id is spent
 * (executed or cancelled: final for the id), or once THIS authorisation
 * expired without ever being proposed (final for this signature only -- the
 * same id may be authorised again). The latest ledger is read FIRST: if it is
 * already past `validUntil`, any proposal must have landed earlier and the
 * pending/spent reads that follow will see it.
 */
export async function stellarRefillSettled(
  view: View, latestLedger: () => Promise<number>, vault: string, idHex: string, validUntil: number | undefined,
): Promise<Settlement> {
  const latest = await latestLedger();
  const id = nativeToScVal(Buffer.from(idHex, 'hex'));
  const [spent, pending] = await Promise.all([view(vault, 'spent', [id]), view(vault, 'pending', [id])]);
  if (spent === true) return 'spent';
  if (pending !== null && pending !== undefined) return 'open';
  return validUntil !== undefined && latest > validUntil ? 'expired' : 'open';
}
