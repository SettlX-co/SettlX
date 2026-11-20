import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { evmChainById } from '@settlx/shared';
import {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TimeoutInfinite, TransactionBuilder,
  authorizeEntry, buildAuthorizationEntryPreimage, hash, nativeToScVal, rpc, xdr,
} from '@stellar/stellar-sdk';

/**
 * custody:sign -- build, sign and combine a reserve vault's proposal by hand.
 *
 * For the incidents the deal-engine cannot handle itself (runbook §4.2-§4.4,
 * §9.3-§9.4): owner 0 and the cold key, the co-signer and the cold key, an
 * owner rescue, a multisig rescue, a cancel. It runs on any machine with this
 * repository: it reads no `.env`, no database and no SettlX service, and it
 * never sends a transaction. What it writes is handed to Etherscan, the
 * Safe, Stellar Lab or the Stellar CLI by a person.
 *
 *   build    the exact proposal the vault expects, printed for review, and a
 *            payload file. EVM: `--amount` is in the token's own base units
 *            and a move names the token's decimals (`--decimals`, its
 *            decimals() on the explorer), so the review shows the amount in
 *            tokens, as /v1/rails/reserves does: on an 18-decimal token a
 *            figure meant for a 6-decimal one is off by 10^12, and shows it.
 *            The EIP-712 typed data and digest of
 *            ReserveVault's Transfer / Rescue / AdminRescue / Cancel, plus a
 *            `<out>.eip712.json` any wallet signs with eth_signTypedData_v4
 *            (`cast wallet sign --ledger --data --from-file`). Stellar: the
 *            Soroban invocation and one unsigned authorisation entry per
 *            owner who must authorise it, with the preimage a Ledger or
 *            Freighter signs (signAuthEntry) and its hash.
 *   show     re-check a payload and print it again.
 *   sign     sign a payload with a key file (`--key-file`, never the
 *            environment). The file must be readable by its owner only on
 *            POSIX. The key is never printed; the signature is.
 *   combine  check one or two signatures against the payload and print the
 *            submission: the vault call and its calldata (EVM), or a
 *            transaction envelope for Stellar Lab (Stellar). With `--rpc` a
 *            Stellar envelope is simulated and assembled (a read, nothing
 *            sent), which also checks the signatures on the network.
 *
 * Every payload is re-derived from its fields when read: a payload edited
 * after review (other digest, other entry) is refused, not signed.
 *
 * The deal-engine host's own part (owner 0's key, the co-signer's signature)
 * is `custody:sign:host` (host-sign.ts), which writes signature files in the
 * same format.
 */

export const FORMAT = 'settlx-custody-sign/1';
export type Kind = 'transfer' | 'rescue' | 'admin-rescue' | 'cancel';
const KINDS: readonly Kind[] = ['transfer', 'rescue', 'admin-rescue', 'cancel'];

const fail = (why: string): never => { throw new Error(why); };
const isHex32 = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s);
const kindOf = (k: unknown): Kind => (KINDS.includes(k as Kind) ? (k as Kind) : fail(`kind must be one of ${KINDS.join(', ')}`));

// ---------------------------------------------------------------- EVM ----

/** ReserveVault's EIP-712 domain (OpenZeppelin EIP712("SettlX reserve vault", "1")) and its four signed types. */
const DOMAIN_TYPE = [
  { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
];
const MOVE_TYPE = [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }];
const PRIMARY: Record<Kind, string> = { transfer: 'Transfer', rescue: 'Rescue', 'admin-rescue': 'AdminRescue', cancel: 'Cancel' };
/** The vault function each kind is submitted through, and the digest view that cross-checks it on Etherscan. */
const EVM_CALL: Record<Kind, { fn: string; view: string }> = {
  transfer: { fn: 'propose', view: 'transferDigest(to, amount, salt)' },
  rescue: { fn: 'proposeRescue', view: 'rescueDigest(to, amount, salt)' },
  'admin-rescue': { fn: 'adminRescue', view: 'adminRescueDigest(to, amount, salt)' },
  cancel: { fn: 'cancel', view: 'cancelDigest(id)' },
};

export interface EvmMove {
  kind: Kind;
  chainId: bigint;
  vault: string;
  /** transfer, rescue, admin-rescue */
  to?: string; amount?: bigint; salt?: string;
  /** cancel: the id to cancel */
  id?: string;
}

/** The typed data exactly as eth_signTypedData_v4 takes it (and as `cast wallet sign --data` reads it). */
export function evmTypedData(m: EvmMove) {
  const primaryType = PRIMARY[m.kind];
  // A JSON number, as wallets and `cast` expect it; every real chain id fits one.
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: Number(m.chainId), verifyingContract: m.vault };
  const message: Record<string, string> = m.kind === 'cancel'
    ? { id: m.id! }
    : { to: m.to!, amount: m.amount!.toString(), salt: m.salt! };
  const fields = m.kind === 'cancel' ? [{ name: 'id', type: 'bytes32' }] : MOVE_TYPE;
  return { types: { EIP712Domain: DOMAIN_TYPE, [primaryType]: fields }, primaryType, domain, message };
}

function ethersTyped(m: EvmMove) {
  const t = evmTypedData(m);
  const { EIP712Domain: _drop, ...types } = t.types;
  return { domain: { ...t.domain, chainId: m.chainId }, types, message: t.message };
}

/** The digest the vault's own transferDigest / rescueDigest / adminRescueDigest / cancelDigest returns. */
export function evmDigest(m: EvmMove): string {
  const t = ethersTyped(m);
  return ethers.TypedDataEncoder.hash(t.domain, t.types, t.message);
}

/** ReserveVault.transferId(to, amount, salt) = keccak256(abi.encode(to, amount, salt)). */
export function evmTransferId(to: string, amount: bigint, salt: string): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, amount, salt]));
}

export interface EvmPayload {
  format: typeof FORMAT;
  chain: 'evm';
  kind: Kind;
  chainId: string;
  vault: string;
  to?: string; amount?: string; salt?: string;
  /** A move's token decimals, as the builder gave them: for the review only (the vault signs base units). */
  decimals?: number;
  /** The transfer's id: computed for a move, given for a cancel. */
  id: string;
  /** The vault's owners [owner0, owner1, owner2] as read from it, when given: signers are checked against them. */
  owners?: string[];
  /** admin-rescue: the senior guardian expected to sign, when given. */
  guardian?: string;
  typedData: ReturnType<typeof evmTypedData>;
  digest: string;
}

const evmAddress = (what: string, v: unknown): string => {
  if (typeof v !== 'string') return fail(`${what} is required`);
  try { return ethers.getAddress(v); } catch { return fail(`${what} is not an EVM address`); }
};
const amountOf = (v: unknown): bigint => {
  if (typeof v !== 'string' && typeof v !== 'bigint') return fail('amount is required');
  if (typeof v === 'string' && !/^[0-9]{1,78}$/.test(v)) return fail('amount must be a whole number of base units');
  const n = BigInt(v);
  if (n <= 0n) fail('amount must be above 0');
  return n;
};

export function buildEvmPayload(i: {
  kind: Kind; chainId: string | bigint; vault: string; to?: string; amount?: string | bigint; salt?: string; id?: string;
  owners?: string[]; guardian?: string; decimals?: number;
}): EvmPayload {
  const kind = kindOf(i.kind);
  if (!/^[0-9]{1,15}$/.test(String(i.chainId)) || BigInt(i.chainId) === 0n) fail('chain id must be a positive number');
  const chainId = BigInt(i.chainId);
  const vault = evmAddress('vault', i.vault);
  const owners = i.owners === undefined ? undefined : i.owners.map((o, n) => evmAddress(`owner ${n}`, o));
  if (owners && (owners.length !== 3 || new Set(owners).size !== 3)) fail('owners must be the three different owners [owner0, owner1, owner2]');
  if (i.guardian !== undefined && kind !== 'admin-rescue') fail('a guardian only signs an admin-rescue');
  const guardian = i.guardian === undefined ? undefined : evmAddress('guardian', i.guardian);
  let m: EvmMove;
  if (i.decimals !== undefined && (!Number.isSafeInteger(i.decimals) || i.decimals < 0 || i.decimals > 77)) {
    fail("decimals must be the token's decimals, a whole number from 0 to 77");
  }
  if (kind === 'cancel') {
    if (i.to !== undefined || i.amount !== undefined || i.salt !== undefined || i.decimals !== undefined) fail('a cancel takes only the id');
    if (!isHex32(i.id)) fail('id must be 0x and 32 bytes of hex');
    m = { kind, chainId, vault, id: i.id!.toLowerCase() };
  } else {
    if (i.id !== undefined) fail('the id of a move is computed from to, amount and salt');
    const to = evmAddress('to', i.to);
    if (to === vault) fail('to is the vault itself');
    if (!isHex32(i.salt)) fail('salt must be 0x and 32 bytes of hex');
    m = { kind, chainId, vault, to, amount: amountOf(i.amount), salt: i.salt!.toLowerCase() };
  }
  return {
    format: FORMAT, chain: 'evm', kind, chainId: chainId.toString(), vault,
    ...(m.to ? { to: m.to, amount: m.amount!.toString(), salt: m.salt } : {}),
    ...(i.decimals !== undefined ? { decimals: i.decimals } : {}),
    id: m.kind === 'cancel' ? m.id! : evmTransferId(m.to!, m.amount!, m.salt!),
    ...(owners ? { owners } : {}), ...(guardian ? { guardian } : {}),
    typedData: evmTypedData(m), digest: evmDigest(m),
  };
}

/** A payload as read from a file: rebuilt from its fields; refused if its typed data or digest say anything else. */
export function checkEvmPayload(p: any): EvmPayload {
  if (p?.format !== FORMAT || p?.chain !== 'evm') fail('not an EVM custody:sign payload');
  const fresh = buildEvmPayload({
    kind: p.kind, chainId: p.chainId, vault: p.vault, to: p.to, amount: p.amount, salt: p.salt,
    id: p.kind === 'cancel' ? p.id : undefined, owners: p.owners, guardian: p.guardian, decimals: p.decimals,
  });
  if (p.id !== fresh.id) fail('the payload\'s id is not the one its fields give');
  if (p.digest !== fresh.digest) fail('the payload\'s digest is not the one its fields give: it was edited');
  if (JSON.stringify(p.typedData) !== JSON.stringify(fresh.typedData)) fail('the payload\'s typed data is not the one its fields give: it was edited');
  return fresh;
}

const moveOf = (p: EvmPayload): EvmMove => ({
  kind: p.kind, chainId: BigInt(p.chainId), vault: p.vault,
  ...(p.kind === 'cancel' ? { id: p.id } : { to: p.to, amount: BigInt(p.amount!), salt: p.salt }),
});

export interface EvmSignature {
  format: typeof FORMAT; chain: 'evm'; kind: Kind; chainId: string; vault: string; digest: string;
  signer: string; signature: string;
}

/** Who may sign this payload: an owner (move, rescue, cancel) or the senior guardian (admin-rescue), as far as the payload names them. */
function checkEvmSigner(p: EvmPayload, signer: string): void {
  if (p.kind === 'admin-rescue') {
    if (p.owners?.includes(signer)) fail(`${signer} is an owner of the vault: an admin rescue is co-signed by a senior guardian`);
    if (p.guardian && p.guardian !== signer) fail(`${signer} is not the guardian ${p.guardian} the payload names`);
  } else if (p.owners && !p.owners.includes(signer)) {
    fail(`${signer} is not an owner of the vault (${p.owners.join(', ')})`);
  }
}

/** A signature over the payload's digest, recovered and checked. `signature` is the 65-byte hex a wallet returns. */
export function evmSignatureFrom(p: EvmPayload, signature: string): EvmSignature {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) fail('an EVM signature is 0x and 65 bytes of hex');
  let sig: ethers.Signature; let signer: string;
  // Normalised to v = 27/28, the form OpenZeppelin's ECDSA.recover takes (some wallets answer 0/1).
  try { sig = ethers.Signature.from(signature); signer = ethers.recoverAddress(p.digest, sig); } catch { return fail('not a valid signature'); }
  checkEvmSigner(p, signer);
  return { format: FORMAT, chain: 'evm', kind: p.kind, chainId: p.chainId, vault: p.vault, digest: p.digest, signer, signature: sig.serialized };
}

export async function signEvm(p: EvmPayload, privateKey: string): Promise<EvmSignature> {
  let wallet: ethers.Wallet;
  // ethers echoes a bad key in its error: never let that reach the terminal.
  try { wallet = new ethers.Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`); } catch { return fail('the key file does not hold an EVM private key'); }
  checkEvmSigner(p, wallet.address);
  const t = ethersTyped(moveOf(p));
  const signature = await wallet.signTypedData(t.domain, t.types, t.message);
  return evmSignatureFrom(p, signature);
}

/** The compiled ReserveVault ABI (a copy of the private blockchain repo's build). */
const vaultAbi = () => new ethers.Interface(JSON.parse(readFileSync(join(__dirname, 'abi', 'ReserveVault.json'), 'utf8')).abi);

export interface EvmSubmission {
  vault: string; fn: string; args: [string, string][]; calldata: string; signers: string[]; id: string;
  /** Who must send it: anyone, or the registry's admin (the Safe) for adminRescue. */
  sender: string;
}

/** The vault call that carries the signatures. Checks every signature again; never sends anything. */
/**
 * The co-signer's signature, given as such (`--cosigner-sig`): it must be by
 * the vault's owner 1, the co-signer stamped into it (owner order [server,
 * cosigner, cold] is fixed). Only a transfer carries one, and only a payload
 * that names the vault's owners can say who owner 1 is. A co-signer being
 * replaced (NEXT_COSIGNER) still signs as owner 1 of the vault it empties:
 * the next co-signer owns only the destination.
 */
function checkEvmCosigner(p: EvmPayload, s: EvmSignature): void {
  if (p.kind !== 'transfer') fail('only a transfer (propose) carries a co-signature');
  if (!p.owners) fail('checking a co-signature needs the vault\'s owners: build the payload with --owners');
  if (s.signer !== p.owners![1]) fail(`the co-signature is by ${s.signer}, not by owner 1, the co-signer ${p.owners![1]}`);
}

/**
 * `cosigner`, when given, is the co-signer's signature: checked to be owner
 * 1's, and passed as propose's second signature (sigB), as in the cold-key
 * ceremony `propose(to, amount, ref, sigCold, <stored co-signature>)`.
 */
export function combineEvm(p: EvmPayload, given: EvmSignature[], opts: { cosigner?: EvmSignature } = {}): EvmSubmission {
  const sigs = opts.cosigner ? [...given, opts.cosigner] : given;
  for (const s of sigs) {
    if (s.digest !== p.digest || s.vault !== p.vault || s.chainId !== p.chainId) fail(`a signature by ${s.signer} is for another proposal`);
    const again = evmSignatureFrom(p, s.signature);
    if (again.signer !== s.signer) fail(`a signature file says ${s.signer} but the signature is ${again.signer}'s`);
  }
  const need = p.kind === 'transfer' ? 2 : 1;
  if (sigs.length !== need) fail(`${EVM_CALL[p.kind].fn} takes ${need} signature${need > 1 ? 's' : ''}, not ${sigs.length}`);
  if (need === 2 && sigs[0].signer === sigs[1].signer) fail('the two signatures are by the same key: propose needs two different owners');
  if (opts.cosigner) checkEvmCosigner(p, evmSignatureFrom(p, opts.cosigner.signature));
  const fn = EVM_CALL[p.kind].fn;
  const args: [string, string][] = p.kind === 'cancel'
    ? [['id', p.id], ['sig', sigs[0].signature]]
    : [['to', p.to!], ['amount', p.amount!], ['salt', p.salt!],
      ...(p.kind === 'transfer' ? [['sigA', sigs[0].signature], ['sigB', sigs[1].signature]] as [string, string][]
        : [[p.kind === 'rescue' ? 'sig' : 'guardianSig', sigs[0].signature]] as [string, string][])];
  return {
    vault: p.vault, fn, args, calldata: vaultAbi().encodeFunctionData(fn, args.map(([, v]) => v)),
    signers: sigs.map((s) => s.signer), id: p.id,
    sender: p.kind === 'admin-rescue' ? 'the registry admin (the Safe): Transaction Builder, custom data' : 'anyone (Etherscan Write tab, or any wallet)',
  };
}

// ------------------------------------------------------------ Stellar ----

/** Where each kind goes on the Soroban vault (contracts/reserve-vault/src/lib.rs) and who must authorise it. */
export interface StellarArgs {
  /** transfer: propose(a, b, to, amount, salt) -- a and b both authorise */
  a?: string; b?: string;
  /** rescue: rescue(owner, to, amount, salt); cancel: cancel(owner, id) -- the owner authorises */
  owner?: string;
  /** admin-rescue: admin_rescue(guardian, to, amount, salt) -- the guardian and the registry admin authorise */
  guardian?: string;
  to?: string;
  /** In stroops (the Stellar Asset Contract's i128). */
  amount?: string;
  /** 32 bytes, hex without 0x. */
  salt?: string;
  /** cancel: the transfer id, hex without 0x. */
  id?: string;
}

export interface StellarSigner { address: string; entry: string; preimage: string; hash: string }

export interface StellarPayload {
  format: typeof FORMAT;
  chain: 'stellar';
  kind: Kind;
  passphrase: string;
  vault: string;
  fn: string;
  args: StellarArgs;
  /** The transfer id the vault will give this move (transfer_id(to, amount, salt)); for a cancel, the id. */
  id: string;
  /** Last ledger at which the signatures are valid. */
  validUntilLedger: number;
  /** admin-rescue: the registry admin account. It authorises as the transaction's source (its envelope signatures). */
  admin?: string;
  /** One unsigned authorisation entry per address that must authorise, in the contract's require_auth order. */
  signers: StellarSigner[];
}

const STELLAR_FN: Record<Kind, string> = { transfer: 'propose', rescue: 'rescue', 'admin-rescue': 'admin_rescue', cancel: 'cancel' };
const account = (what: string, v: unknown): string =>
  (typeof v === 'string' && StrKey.isValidEd25519PublicKey(v) ? v : fail(`${what} must be a Stellar account (G...)`));
const contractId = (what: string, v: unknown): string =>
  (typeof v === 'string' && StrKey.isValidContract(v) ? v : fail(`${what} must be a contract (C...)`));
const anyAddress = (what: string, v: unknown): string =>
  (typeof v === 'string' && (StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v)) ? v : fail(`${what} must be a Stellar address`));
const hex32 = (what: string, v: unknown): string => {
  const s = typeof v === 'string' ? v.replace(/^0x/, '').toLowerCase() : '';
  return /^[0-9a-f]{64}$/.test(s) ? s : fail(`${what} must be 32 bytes of hex`);
};
const I128_MAX = (1n << 127n) - 1n;

/** The passphrase for `testnet` / `public`, or one given in full. */
export function passphraseOf(network: string): string {
  return network === 'testnet' ? Networks.TESTNET : network === 'public' ? Networks.PUBLIC : network;
}

/** The vault's transfer_id: sha256(to as ScVal XDR || amount as 16 big-endian bytes || salt). */
export function stellarTransferId(to: string, amount: bigint, saltHex: string): string {
  const be = Buffer.alloc(16);
  let n = BigInt.asUintN(128, amount);
  for (let i = 15; i >= 0; i--) { be[i] = Number(n & 0xffn); n >>= 8n; }
  return hash(Buffer.concat([new Address(to).toScVal().toXDR(), be, Buffer.from(saltHex, 'hex')])).toString('hex');
}

/** Validates the arguments for `kind` and returns them in the contract's order, with who must authorise. */
function stellarCall(kind: Kind, a: StellarArgs) {
  const allowed: Record<Kind, (keyof StellarArgs)[]> = {
    transfer: ['a', 'b', 'to', 'amount', 'salt'], rescue: ['owner', 'to', 'amount', 'salt'],
    'admin-rescue': ['guardian', 'to', 'amount', 'salt'], cancel: ['owner', 'id'],
  };
  for (const k of Object.keys(a) as (keyof StellarArgs)[]) {
    if (a[k] !== undefined && !allowed[kind].includes(k)) fail(`${STELLAR_FN[kind]} does not take ${k}`);
  }
  const addr = (v: string) => new Address(v).toScVal();
  const bytes = (h: string) => nativeToScVal(Buffer.from(h, 'hex'));
  if (kind === 'cancel') {
    const owner = account('owner', a.owner); const id = hex32('id', a.id);
    return { args: { owner, id }, scvals: [addr(owner), bytes(id)], authorisers: [owner], id };
  }
  const to = contractOrAccountTo(kind, a.to);
  if (typeof a.amount !== 'string' || !/^[0-9]{1,39}$/.test(a.amount)) fail('amount must be a whole number of stroops');
  const amount = BigInt(a.amount!);
  if (amount <= 0n || amount > I128_MAX) fail('amount must be above 0 and fit an i128');
  const salt = hex32('salt', a.salt);
  const tail = [addr(to), nativeToScVal(amount, { type: 'i128' }), bytes(salt)];
  const id = stellarTransferId(to, amount, salt);
  const common = { to, amount: amount.toString(), salt };
  if (kind === 'transfer') {
    const x = account('a', a.a); const y = account('b', a.b);
    if (x === y) fail('a and b must be two different owners');
    return { args: { a: x, b: y, ...common }, scvals: [addr(x), addr(y), ...tail], authorisers: [x, y], id };
  }
  if (kind === 'rescue') {
    const owner = account('owner', a.owner);
    return { args: { owner, ...common }, scvals: [addr(owner), ...tail], authorisers: [owner], id };
  }
  const guardian = account('guardian', a.guardian);
  return { args: { guardian, ...common }, scvals: [addr(guardian), ...tail], authorisers: [guardian], id };
}

/** A transfer goes to any listed address (a vault C... or the treasury G...); a rescue only to another vault. */
function contractOrAccountTo(kind: Kind, to: unknown): string {
  return kind === 'transfer' ? anyAddress('to', to) : contractId('to (a rescue goes to another vault)', to);
}

export function stellarInvocation(vault: string, fn: string, args: xdr.ScVal[]): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(vault).toScAddress(), functionName: fn, args })),
    // The vault calls the registry and the target vault only for reads: nothing nested asks for auth.
    subInvocations: [],
  });
}

function unsignedEntry(address: string, invocation: xdr.SorobanAuthorizedInvocation, validUntil: number, nonce: xdr.Int64) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(address).toScAddress(), nonce, signatureExpirationLedger: validUntil, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: invocation,
  });
}

const randomNonce = () => new xdr.Int64(BigInt.asIntN(64, BigInt(`0x${randomBytes(8).toString('hex')}`)));

function signerOf(entry: xdr.SorobanAuthorizationEntry, passphrase: string): StellarSigner {
  const c = entry.credentials().address();
  const preimage = buildAuthorizationEntryPreimage(entry, c.signatureExpirationLedger(), passphrase);
  return {
    address: Address.fromScAddress(c.address()).toString(), entry: entry.toXDR('base64'),
    preimage: preimage.toXDR('base64'), hash: hash(preimage.toXDR()).toString('hex'),
  };
}

export function buildStellarPayload(i: {
  kind: Kind; passphrase: string; vault: string; args: StellarArgs; validUntilLedger: number; admin?: string;
  /** Test seam: the nonce of each entry, in authoriser order. */
  nonces?: bigint[];
}): StellarPayload {
  const kind = kindOf(i.kind);
  if (typeof i.passphrase !== 'string' || !i.passphrase) fail('the network passphrase is required');
  const vault = contractId('vault', i.vault);
  if (!Number.isSafeInteger(i.validUntilLedger) || i.validUntilLedger <= 0 || i.validUntilLedger > 0xffffffff) fail('valid-until-ledger must be a ledger number');
  const call = stellarCall(kind, i.args);
  if ('to' in call.args && call.args.to === vault) fail('to is the vault itself');
  if (i.admin !== undefined && kind !== 'admin-rescue') fail('only an admin-rescue names the admin');
  const admin = kind === 'admin-rescue' ? account('admin (the registry admin account)', i.admin) : undefined;
  if (admin && admin === (call.args as StellarArgs).guardian) fail('the guardian and the admin must be different accounts');
  const fn = STELLAR_FN[kind];
  const invocation = stellarInvocation(vault, fn, call.scvals);
  const signers = call.authorisers.map((who, n) => {
    const nonce = i.nonces?.[n] !== undefined ? new xdr.Int64(i.nonces[n]) : randomNonce();
    return signerOf(unsignedEntry(who, invocation, i.validUntilLedger, nonce), i.passphrase);
  });
  return {
    format: FORMAT, chain: 'stellar', kind, passphrase: i.passphrase, vault, fn, args: call.args, id: call.id,
    validUntilLedger: i.validUntilLedger, ...(admin ? { admin } : {}), signers,
  };
}

/** A payload as read from a file: its invocation rebuilt from its arguments, each entry checked against it. */
export function checkStellarPayload(p: any): StellarPayload {
  if (p?.format !== FORMAT || p?.chain !== 'stellar') fail('not a Stellar custody:sign payload');
  if (!Array.isArray(p.signers)) fail('the payload has no signers');
  const nonces = p.signers.map((s: any) => {
    let e: xdr.SorobanAuthorizationEntry;
    try { e = xdr.SorobanAuthorizationEntry.fromXDR(String(s?.entry), 'base64'); } catch { return fail('a signer entry is not XDR'); }
    if (e.credentials().switch().name !== 'sorobanCredentialsAddress') fail('a signer entry is not an address credential');
    return BigInt(e.credentials().address().nonce().toString());
  });
  const fresh = buildStellarPayload({
    kind: p.kind, passphrase: p.passphrase, vault: p.vault, args: p.args ?? {}, validUntilLedger: p.validUntilLedger, admin: p.admin, nonces,
  });
  if (p.fn !== fresh.fn || p.id !== fresh.id) fail('the payload\'s function or id is not the one its fields give');
  if (JSON.stringify(p.signers) !== JSON.stringify(fresh.signers)) fail('the payload\'s entries are not the ones its fields give: it was edited');
  return fresh;
}

export interface StellarSignature { format: typeof FORMAT; chain: 'stellar'; kind: Kind; vault: string; signer: string; entry: string; validUntilLedger: number }

const sameInvocation = (a: xdr.SorobanAuthorizedInvocation, b: xdr.SorobanAuthorizedInvocation) => a.toXDR('base64') === b.toXDR('base64');

/**
 * Check a signed entry (from `sign`, the co-signer, Stellar Lab or Freighter)
 * against the payload: one of its signers, the very same invocation, and an
 * ed25519 signature by that account's own key over the entry's own preimage.
 */
export function stellarSignatureFrom(p: StellarPayload, signedXdr: string): StellarSignature {
  let e: xdr.SorobanAuthorizationEntry;
  try { e = xdr.SorobanAuthorizationEntry.fromXDR(signedXdr, 'base64'); } catch { return fail('not a signed authorisation entry (base64 XDR)'); }
  if (e.credentials().switch().name !== 'sorobanCredentialsAddress') fail('not an address credential');
  const c = e.credentials().address();
  const signer = Address.fromScAddress(c.address()).toString();
  const mine = p.signers.find((s) => s.address === signer) ?? fail(`${signer} is not asked to authorise this payload (${p.signers.map((s) => s.address).join(', ')})`);
  const want = xdr.SorobanAuthorizationEntry.fromXDR(mine.entry, 'base64').rootInvocation();
  if (!sameInvocation(e.rootInvocation(), want)) fail(`the entry signed by ${signer} is for another call`);
  const sig = c.signature();
  const items = sig.switch().name === 'scvVec' ? (sig.vec() ?? []) : [];
  if (items.length !== 1 || items[0].switch().name !== 'scvMap') fail(`the entry by ${signer} carries no single signature`);
  let fields: Map<string, xdr.ScVal>;
  try { fields = new Map((items[0].map() ?? []).map((m) => [m.key().sym().toString(), m.val()])); } catch { return fail(`the entry by ${signer} has a malformed signature`); }
  const pk = fields.get('public_key'); const s = fields.get('signature');
  if (!pk || !s || pk.switch().name !== 'scvBytes' || s.switch().name !== 'scvBytes') fail(`the entry by ${signer} has a malformed signature`);
  if (StrKey.encodeEd25519PublicKey(Buffer.from(pk!.bytes())) !== signer) fail(`the entry by ${signer} is signed by another key`);
  const payload = hash(buildAuthorizationEntryPreimage(e, c.signatureExpirationLedger(), p.passphrase).toXDR());
  if (!Keypair.fromPublicKey(signer).verify(payload, Buffer.from(s!.bytes()))) fail(`the signature by ${signer} does not verify (other network, nonce or expiry)`);
  return { format: FORMAT, chain: 'stellar', kind: p.kind, vault: p.vault, signer, entry: e.toXDR('base64'), validUntilLedger: c.signatureExpirationLedger() };
}

/** A raw ed25519 signature (a Ledger's, over the hash `build` printed) put into the signer's entry. */
export async function stellarSignatureFromRaw(p: StellarPayload, signer: string, signatureHex: string): Promise<StellarSignature> {
  const mine = p.signers.find((s) => s.address === signer) ?? fail(`${signer} is not asked to authorise this payload`);
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) fail('a raw Stellar signature is 64 bytes of hex');
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(mine.entry, 'base64');
  let signed: xdr.SorobanAuthorizationEntry;
  try {
    signed = await authorizeEntry(entry, async () => ({ signature: Buffer.from(signatureHex, 'hex'), publicKey: signer }), p.validUntilLedger, p.passphrase);
  } catch { return fail(`the signature by ${signer} does not verify over this payload`); }
  return stellarSignatureFrom(p, signed.toXDR('base64'));
}

export async function signStellar(p: StellarPayload, secret: string): Promise<StellarSignature> {
  let kp: Keypair;
  try { kp = Keypair.fromSecret(secret); } catch { return fail('the key file does not hold a Stellar secret key (S...)'); }
  const mine = p.signers.find((s) => s.address === kp.publicKey()) ?? fail(`${kp.publicKey()} is not asked to authorise this payload (${p.signers.map((s) => s.address).join(', ')})`);
  const signed = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(mine.entry, 'base64'), kp, p.validUntilLedger, p.passphrase);
  return stellarSignatureFrom(p, signed.toXDR('base64'));
}

/** The vault call with every authorisation in place: an InvokeHostFunction operation. */
/**
 * `cosigner`, when given, is the co-signer's authorisation. The co-signer
 * signs only a `propose`, and only as its second signer `b`
 * (services/cosigner refuses anything else), so it must be b's.
 */
export function combineStellarOperation(p: StellarPayload, given: StellarSignature[], opts: { cosigner?: StellarSignature } = {}): xdr.Operation {
  const sigs = opts.cosigner ? [...given, opts.cosigner] : given;
  if (opts.cosigner) {
    if (p.kind !== 'transfer') fail('only a transfer (propose) carries a co-signature');
    const c = stellarSignatureFrom(p, opts.cosigner.entry);
    if (c.signer !== p.args.b) fail(`the co-signature is by ${c.signer}, not by b, the co-signer ${p.args.b}`);
  }
  const by = new Map<string, StellarSignature>();
  for (const s of sigs) {
    const again = stellarSignatureFrom(p, s.entry);
    if (by.has(again.signer)) fail(`two signatures by ${again.signer}`);
    by.set(again.signer, again);
  }
  const missing = p.signers.filter((s) => !by.has(s.address)).map((s) => s.address);
  if (missing.length) fail(`missing the authorisation of ${missing.join(', ')}`);
  const invocation = xdr.SorobanAuthorizationEntry.fromXDR(p.signers[0].entry, 'base64').rootInvocation();
  const auth = p.signers.map((s) => xdr.SorobanAuthorizationEntry.fromXDR(by.get(s.address)!.entry, 'base64'));
  // The admin authorises an admin rescue as the transaction's source: its envelope signatures carry it.
  if (p.admin) auth.unshift(new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation }));
  const call = new Contract(p.vault).call(p.fn, ...invocation.function().contractFn().args());
  return Operation.invokeHostFunction({ func: call.body().invokeHostFunctionOp().hostFunction(), auth });
}

/**
 * An unsigned envelope around the combined operation. `sequence` is the
 * source account's CURRENT sequence number (the envelope uses the next one).
 * Not yet simulated: it carries no resources until simulated and assembled
 * (`--rpc`, or `stellar tx simulate`).
 */
export function stellarEnvelope(p: StellarPayload, op: xdr.Operation, source: string, sequence: string): string {
  account('source', source);
  if (p.admin && source !== p.admin) fail(`an admin rescue must be sent by the admin account ${p.admin} (its envelope signatures authorise it)`);
  if (!/^[0-9]{1,19}$/.test(sequence)) fail('sequence must be the source account\'s current sequence number');
  return new TransactionBuilder(new Account(source, sequence), { fee: String(Number(BASE_FEE) * 100), networkPassphrase: p.passphrase })
    .addOperation(op).setTimeout(TimeoutInfinite).build().toXDR();
}

/** Simulate (a read: nothing is sent) and assemble, so the envelope carries its resources. Also verifies every signature on the network. */
export async function stellarPrepared(p: StellarPayload, op: xdr.Operation, source: string, server: Pick<rpc.Server, 'getAccount' | 'simulateTransaction'>): Promise<string> {
  account('source', source);
  if (p.admin && source !== p.admin) fail(`an admin rescue must be sent by the admin account ${p.admin}`);
  const acct = await server.getAccount(source);
  const tx = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: p.passphrase })
    .addOperation(op).setTimeout(TimeoutInfinite).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) fail(`simulation failed: ${sim.error}`);
  return rpc.assembleTransaction(tx, sim).build().toXDR();
}

// --------------------------------------------------------- key files ----

/**
 * A key from a file named on the command line: never the environment. On
 * POSIX a file any other user can read is refused (chmod 600). The content
 * is never echoed, not even in an error.
 */
export function readKeyFile(path: string, platform: NodeJS.Platform = process.platform): string {
  let st;
  try { st = statSync(path); } catch (e) { return fail(`cannot read the key file ${path}${(e as NodeJS.ErrnoException).code ? ` (${(e as NodeJS.ErrnoException).code})` : ''}`); }
  if (!st.isFile()) fail(`the key file ${path} is not a file`);
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    fail(`the key file ${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}): chmod 600 it first`);
  }
  const v = readFileSync(path, 'utf8').trim();
  if (!v) fail(`the key file ${path} is empty`);
  return v;
}

// ------------------------------------------------------- files, output ----

export type Payload = EvmPayload | StellarPayload;
export type Signature = EvmSignature | StellarSignature;

export function checkPayload(p: any): Payload {
  return p?.chain === 'stellar' ? checkStellarPayload(p) : checkEvmPayload(p);
}

export function readPayload(path: string): Payload {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return fail(`cannot read the payload ${path}`); }
  return checkPayload(raw);
}

/** Never overwrites: a signature or payload file is evidence of what was signed. */
export function writeNew(path: string, content: string): void {
  if (existsSync(path)) fail(`${path} exists: choose another --out`);
  writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** What a person checks before signing: every field that decides where money goes. */
export function describe(p: Payload): string[] {
  const out = ['== custody:sign: REVIEW BEFORE SIGNING ==', `kind      ${p.kind}`];
  if (p.chain === 'evm') {
    const label = p.chainId === '11155111' ? 'Sepolia' : evmChainById(p.chainId)?.label;
    out.push(`chain     EVM, chain id ${p.chainId}${label ? ` (${label})` : ''}`, `vault     ${p.vault}`);
    if (p.kind === 'cancel') out.push(`id        ${p.id}`);
    else {
      out.push(`to        ${p.to}`, p.decimals !== undefined
        ? `amount    ${p.amount} token base units = ${ethers.formatUnits(BigInt(p.amount!), p.decimals)} tokens at ${p.decimals} decimals (/v1/rails/reserves shows tokens)`
        : `amount    ${p.amount} token base units; this payload does not say the token's decimals: `
          + 'read its decimals() before signing (at 18 decimals an amount is 10^12 times what it is at 6)');
      out.push(`salt      ${p.salt}`, `id        ${p.id}  (transferId(to, amount, salt))`);
    }
    if (p.owners) out.push(`owners    ${p.owners.join(', ')}  [owner0, owner1, owner2]`);
    if (p.guardian) out.push(`guardian  ${p.guardian}`);
    out.push(`signs     EIP-712 ${p.typedData.primaryType}, domain {"SettlX reserve vault", "1", ${p.chainId}, ${p.vault}}`);
    out.push(`digest    ${p.digest}  (must equal the vault's ${EVM_CALL[p.kind].view} on Etherscan's Read tab)`);
    out.push(`submit    ${EVM_CALL[p.kind].fn}(...)${p.kind === 'admin-rescue' ? ' from the Safe' : ', by anyone'}`);
  } else {
    out.push(`chain     Stellar, "${p.passphrase}"`, `vault     ${p.vault}`, `call      ${p.fn}(${Object.entries(p.args).map(([k, v]) => `${k}=${v}`).join(', ')})`);
    if (p.args.amount) out.push(`amount    ${p.args.amount} stroops`);
    out.push(`id        ${p.id}  (${p.kind === 'cancel' ? 'to cancel' : 'the vault\'s transfer_id(to, amount, salt)'})`);
    out.push(`valid to  ledger ${p.validUntilLedger}`);
    if (p.admin) out.push(`admin     ${p.admin}  (authorises as the transaction's source)`);
    for (const s of p.signers) out.push(`signer    ${s.address}  preimage hash ${s.hash}`);
  }
  return out;
}

function describeSubmission(s: EvmSubmission): string[] {
  return [
    '== custody:sign: SUBMISSION (nothing has been sent) ==',
    `send to   ${s.vault}  (the vault)`,
    `sender    ${s.sender}`,
    `function  ${s.fn}`,
    ...s.args.map(([k, v]) => `  ${k.padEnd(11)} ${v}`),
    `signed by ${s.signers.join(', ')}`,
    `id        ${s.id}  (execute(id) after the delay; the Proposed page shows the same id)`,
    `calldata  ${s.calldata}`,
  ];
}

// ---------------------------------------------------------------- CLI ----

const USAGE = `custody:sign <build|show|sign|combine> ...  (reads no .env; never sends anything)

build --chain evm --chain-id <id> --vault <0x..> --kind transfer|rescue|admin-rescue --to <0x..> --amount <token base units>
      --decimals <the token's decimals()> --salt <0x..32 bytes|new> [--owners <o0,o1,o2>] [--guardian <0x..>] --out <payload.json>
build --chain evm --chain-id <id> --vault <0x..> --kind cancel --id <0x..> [--owners <o0,o1,o2>] --out <payload.json>
build --chain stellar --network testnet|public|"<passphrase>" --vault <C..> --valid-until-ledger <n> --out <payload.json>
      --kind transfer --a <G..> --b <G..> --to <C..|G..> --amount <stroops> --salt <hex|new>
      --kind rescue --owner <G..> --to <C..> --amount <stroops> --salt <hex|new>
      --kind admin-rescue --guardian <G..> --admin <G..> --to <C..> --amount <stroops> --salt <hex|new>
      --kind cancel --owner <G..> --id <hex>
show    --payload <payload.json>
sign    --payload <payload.json> --key-file <file> --out <sig.json>
combine --payload <payload.json> --sig <sig.json|0x65-byte hex|signed entry XDR|G..:64-byte hex> [--sig ...] [--out <file>]
        [--cosigner-sig <sig>]  the co-signer's signature, checked to be owner 1's (EVM, needs --owners) or b's (Stellar)
        Stellar also: --source <G..> and either --rpc <url> (simulates and assembles; sends nothing) or --sequence <current seq>`;

export async function cli(argv: string[], out: (line: string) => void = (l) => console.log(l)): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!['build', 'show', 'sign', 'combine'].includes(cmd)) fail(USAGE);
  const { values: v } = parseArgs({
    args: rest, strict: true, allowPositionals: false,
    options: {
      chain: { type: 'string' }, 'chain-id': { type: 'string' }, network: { type: 'string' }, vault: { type: 'string' },
      kind: { type: 'string' }, to: { type: 'string' }, amount: { type: 'string' }, decimals: { type: 'string' }, salt: { type: 'string' }, id: { type: 'string' },
      owners: { type: 'string' }, guardian: { type: 'string' }, admin: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' },
      owner: { type: 'string' }, 'valid-until-ledger': { type: 'string' }, out: { type: 'string' }, payload: { type: 'string' },
      'key-file': { type: 'string' }, sig: { type: 'string', multiple: true }, 'cosigner-sig': { type: 'string' }, source: { type: 'string' }, sequence: { type: 'string' },
      rpc: { type: 'string' },
    },
  });
  const need = (k: keyof typeof v): string => (typeof v[k] === 'string' && v[k] ? (v[k] as string) : fail(`--${k} is required\n\n${USAGE}`));
  const salt = (chain: 'evm' | 'stellar') => {
    const s = need('salt');
    if (s !== 'new') return s;
    const fresh = randomBytes(32).toString('hex');
    return chain === 'evm' ? `0x${fresh}` : fresh;
  };

  if (cmd === 'build') {
    const outPath = need('out');
    let p: Payload;
    if (need('chain') === 'evm') {
      const kind = kindOf(need('kind'));
      p = buildEvmPayload({
        kind, chainId: need('chain-id'), vault: need('vault'),
        ...(kind === 'cancel' ? { id: need('id') } : {
          to: need('to'), amount: need('amount'), salt: salt('evm'),
          decimals: /^[0-9]{1,2}$/.test(need('decimals')) ? Number(v.decimals) : fail("--decimals must be the token's decimals, e.g. 6 or 18"),
        }),
        owners: v.owners?.split(',').map((s) => s.trim()), guardian: v.guardian,
      });
    } else if (v.chain === 'stellar') {
      const kind = kindOf(need('kind'));
      const vu = need('valid-until-ledger');
      if (!/^[0-9]{1,10}$/.test(vu)) fail('--valid-until-ledger must be a ledger number');
      const move = kind === 'cancel' ? {} : { to: need('to'), amount: need('amount'), salt: salt('stellar') };
      p = buildStellarPayload({
        kind, passphrase: passphraseOf(need('network')), vault: need('vault'), validUntilLedger: Number(vu), admin: v.admin,
        args: { a: v.a, b: v.b, owner: v.owner, guardian: v.guardian, id: v.id, ...move },
      });
    } else {
      return fail('--chain must be evm or stellar');
    }
    writeNew(outPath, json(p));
    describe(p).forEach((l) => out(l));
    out(`payload   ${outPath}`);
    if (p.chain === 'evm') {
      const typed = outPath.replace(/\.json$/, '') + '.eip712.json';
      writeNew(typed, json(p.typedData));
      out(`wallet    ${typed}  (eth_signTypedData_v4; e.g. cast wallet sign --ledger --data --from-file ${typed})`);
    } else {
      for (const s of p.signers) out(`entry     ${s.address}: ${s.entry}`);
      out('Each signer: custody:sign sign --key-file, or sign the entry in Stellar Lab / Freighter, or the preimage hash on a Ledger.');
    }
    return;
  }

  const p = readPayload(need('payload'));
  if (cmd === 'show') { describe(p).forEach((l) => out(l)); return; }

  if (cmd === 'sign') {
    const outPath = need('out');
    const key = readKeyFile(need('key-file'));
    describe(p).forEach((l) => out(l));
    const s = p.chain === 'evm' ? await signEvm(p, key) : await signStellar(p, key);
    writeNew(outPath, json(s));
    out(`signed by ${s.signer}`);
    out(p.chain === 'evm' ? `signature ${(s as EvmSignature).signature}` : `entry     ${(s as StellarSignature).entry}`);
    out(`written   ${outPath}`);
    return;
  }

  if (cmd === 'combine') {
    const raw = v.sig ?? [];
    const co = v['cosigner-sig'];
    if (!raw.length && !co) fail(`--sig is required\n\n${USAGE}`);
    describe(p).forEach((l) => out(l));
    if (p.chain === 'evm') {
      const evmSig = (x: string) => (x.startsWith('0x') ? evmSignatureFrom(p, x) : evmSigFile(p, x));
      const sub = combineEvm(p, raw.map(evmSig), co ? { cosigner: evmSig(co) } : {});
      describeSubmission(sub).forEach((l) => out(l));
      if (v.out) writeNew(v.out, json(sub));
      return;
    }
    const stellarSig = async (x: string) => {
      const raw2 = /^G[A-Z2-7]{55}:[0-9a-fA-F]{128}$/.test(x) ? x.split(':') : null;
      if (raw2) return stellarSignatureFromRaw(p, raw2[0], raw2[1]);
      return existsSync(x) ? stellarSigFile(p, x) : stellarSignatureFrom(p, x);
    };
    const given: StellarSignature[] = [];
    for (const x of raw) given.push(await stellarSig(x));
    const cosigner = co ? await stellarSig(co) : undefined;
    const sigs = cosigner ? [...given, cosigner] : given;
    const op = combineStellarOperation(p, given, cosigner ? { cosigner } : {});
    const source = need('source');
    let envelope: string; let note: string;
    if (v.rpc) {
      envelope = await stellarPrepared(p, op, source, new rpc.Server(v.rpc, { allowHttp: v.rpc.startsWith('http://') }));
      note = 'simulated and assembled: sign it (Stellar Lab: Sign transaction) with the source account, then submit';
    } else {
      envelope = stellarEnvelope(p, op, source, need('sequence'));
      note = 'NOT simulated: simulate and assemble it first (stellar tx simulate, or run combine again with --rpc), then sign and submit';
    }
    out('== custody:sign: SUBMISSION (nothing has been sent) ==');
    for (const s of sigs) out(`authorised ${s.signer} (valid to ledger ${s.validUntilLedger})`);
    if (p.admin) out(`admin      ${p.admin} authorises as the source: its envelope needs the admin signers' threshold`);
    out(`source     ${source}`);
    out(`envelope   ${envelope}`);
    out(note);
    if (v.out) writeNew(v.out, json({ envelope, source, signers: sigs.map((s) => s.signer), id: p.id }));
    return;
  }
  fail(USAGE);
}

function evmSigFile(p: EvmPayload, path: string): EvmSignature {
  let s: any;
  try { s = JSON.parse(readFileSync(path, 'utf8')); } catch { return fail(`cannot read the signature ${path}`); }
  if (s?.format !== FORMAT || s?.chain !== 'evm') fail(`${path} is not an EVM signature file`);
  if (s.digest !== p.digest) fail(`${path} signs another digest than this payload's`);
  const again = evmSignatureFrom(p, s.signature);
  if (again.signer !== s.signer) fail(`${path} says ${s.signer} but the signature is ${again.signer}'s`);
  return again;
}

function stellarSigFile(p: StellarPayload, path: string): StellarSignature {
  let s: any;
  try { s = JSON.parse(readFileSync(path, 'utf8')); } catch { return fail(`cannot read the signature ${path}`); }
  if (s?.format !== FORMAT || s?.chain !== 'stellar') fail(`${path} is not a Stellar signature file`);
  return stellarSignatureFrom(p, String(s.entry));
}

if (require.main === module) {
  cli(process.argv.slice(2)).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
