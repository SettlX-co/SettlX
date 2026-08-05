import {
  Keypair,
  Address,
  Contract,
  TransactionBuilder,
  Operation,
  Asset,
  Networks,
  xdr,
  hash,
  nativeToScVal,
  scValToNative,
  authorizeEntry,
  rpc,
} from '@stellar/stellar-sdk';
import { randomBytes } from 'node:crypto';

const RPC_URL = process.env.SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const WASM_HASH = () => req('ESCROW_WASM_HASH');
const BASE_FEE = '2000000';

const server = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') });

function req(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
function addr(s: string): xdr.ScVal {
  return new Address(s).toScVal();
}

export function sponsorKeypair(): Keypair {
  return Keypair.fromSecret(req('SPONSOR_SECRET'));
}
export function issuerKeypair(): Keypair {
  return Keypair.fromSecret(req('ISSUER_SECRET'));
}
export function sacFor(currency: 'USDC' | 'EURC'): string {
  return currency === 'USDC' ? req('USDC_SAC_ID') : req('EURC_SAC_ID');
}
export function issuerPubkey(): string {
  return req('ASSET_ISSUER_PUBKEY');
}

// --- amount helpers ---
export function toI128Stroops(amountDecimal: string): bigint {
  const [whole, frac = ''] = amountDecimal.split('.');
  const frac7 = (frac + '0000000').slice(0, 7);
  return BigInt(whole + frac7);
}
export function fromI128Stroops(v: bigint): string {
  const s = v.toString().padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}

// --- submit + poll ---
async function submitAndPoll(tx: any): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`submit failed: ${JSON.stringify(sent.errorResult)}`);
  }
  let res = await server.getTransaction(sent.hash);
  const deadline = Date.now() + 60_000;
  while (res.status === 'NOT_FOUND' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== 'SUCCESS') {
    throw new Error(`tx ${sent.hash} ended ${res.status}: ${JSON.stringify(res)}`);
  }
  return res as rpc.Api.GetSuccessfulTransactionResponse;
}

async function invokeSimple(
  signer: Keypair,
  op: xdr.Operation,
  sourcePublicKey?: string,  // tx source account; defaults to signer's own
) {
  const account = await server.getAccount(sourcePublicKey ?? signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  return submitAndPoll(prepared);
}

// --- classic trustline (onboarding) ---
export async function ensureTrustline(account: Keypair, currency: 'USDC' | 'EURC') {
  const asset = new Asset(currency, issuerPubkey());
  const acc = await server.getAccount(account.publicKey());
  const tx = new TransactionBuilder(acc, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(60)
    .build();
  tx.sign(account);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`changeTrust failed: ${JSON.stringify(sent.errorResult)}`);
  let res = await server.getTransaction(sent.hash);
  const deadline = Date.now() + 30_000;
  while (res.status === 'NOT_FOUND' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== 'SUCCESS') throw new Error(`changeTrust ${sent.hash} ${res.status}`);
  return sent.hash;
}

// --- balances ---
export async function tokenBalance(sac: string, who: string): Promise<bigint> {
  const c = new Contract(sac);
  const account = await server.getAccount(sponsorKeypair().publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(c.call('balance', addr(who)))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`balance sim failed: ${sim.error}`);
  return BigInt(scValToNative(sim.result!.retval) as any);
}

// --- deploy + configure, atomically ---
//
// The contract's `__constructor` (see contracts/escrow/src/lib.rs) runs as
// part of contract creation itself — the network guarantees it executes
// exactly once, atomically with deployment, in the SAME operation. There is
// deliberately no separate "deploy, then call init()" step: two sequential
// transactions would leave a window on the public ledger where the contract
// exists but isn't configured yet, and anyone watching the network could
// race the deployer's own follow-up call and take the contract over with
// their own buyer/seller/signers (an unauthenticated `init()` used to allow
// exactly that). Passing the config in as `constructorArgs` on the deploy
// operation itself closes that window entirely.
export async function deployEscrowInstance(args: {
  buyer: string;
  seller: string;
  tokenSac: string;
  signers: string[];
  threshold: number;
  timelockWindowSecs: number;
  // Absolute hard cap (from contract creation) on how far the rolling
  // timelock can ever be pushed out by repeated release_amount calls — see
  // the comment on Config.max_lifetime_secs in lib.rs. Optional here only
  // for caller convenience; defaults to 4x the rolling window, which is
  // generous for any realistic multi-milestone deal while still guaranteeing
  // the buyer an eventual no-signer refund path.
  maxLifetimeSecs?: number;
  totalDecimal: string;
}): Promise<string> {
  const deployer = sponsorKeypair();
  const account = await server.getAccount(deployer.publicKey());
  const maxLifetimeSecs = args.maxLifetimeSecs ?? args.timelockWindowSecs * 4;
  const op = Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash: Buffer.from(WASM_HASH(), 'hex'),
    salt: randomBytes(32),
    constructorArgs: [
      addr(args.buyer),
      addr(args.seller),
      addr(args.tokenSac),
      nativeToScVal(args.signers.map((s) => new Address(s))),
      nativeToScVal(args.threshold, { type: 'u32' }),
      nativeToScVal(BigInt(args.timelockWindowSecs), { type: 'u64' }),
      nativeToScVal(BigInt(maxLifetimeSecs), { type: 'u64' }),
      nativeToScVal(toI128Stroops(args.totalDecimal), { type: 'i128' }),
    ],
  });
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(deployer);
  const res = await submitAndPoll(prepared);
  return scValToNative(res.returnValue!) as string;
}

// --- funding (testnet: mint; prod: real deposit) ---
export async function mintToContract(tokenSac: string, toContractId: string, amountDecimal: string): Promise<string> {
  const c = new Contract(tokenSac);
  const op = c.call('mint', addr(toContractId), nativeToScVal(toI128Stroops(amountDecimal), { type: 'i128' }));
  const res = await invokeSimple(issuerKeypair(), op);
  return res.txHash;
}

// --- multi-party invoke (release / early refund) ---
async function invokeWithApprovers(
  contractId: string,
  fn: 'release_amount' | 'refund',
  approverKeys: Keypair[],
  extraArgs: xdr.ScVal[] = [],          // e.g. [amount] for release_amount
): Promise<string> {
  const submitter = sponsorKeypair();
  const c = new Contract(contractId);
  const op = c.call(
    fn,
    nativeToScVal(approverKeys.map((k) => new Address(k.publicKey()))),
    ...extraArgs,
  );

  const account = await server.getAccount(submitter.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);

  const validUntil = (await server.getLatestLedger()).sequence + 100;
  const signedAuth: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of sim.result?.auth ?? []) {
    if (entry.credentials().switch() === xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount()) {
      signedAuth.push(entry);
      continue;
    }
    const required = Address.fromScAddress(entry.credentials().address().address()).toString();
    const signer = approverKeys.find((k) => k.publicKey() === required);
    if (!signer) throw new Error(`no key for required auth address ${required}`);
    const signed = await authorizeEntry(entry, async (preimage) => signer.sign(hash(preimage.toXDR())), validUntil, PASSPHRASE);
    signedAuth.push(signed);
  }

  const freshAccount = await server.getAccount(submitter.publicKey());
  const hostFn = (op as any).body().invokeHostFunctionOp().hostFunction();
  const rebuilt = new TransactionBuilder(freshAccount, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: signedAuth }))
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(rebuilt);
  prepared.sign(submitter);
  const res = await submitAndPoll(prepared);
  return res.txHash;
}

export async function releaseTranche(
  contractId: string,
  approverKeys: Keypair[],
  amountDecimal: string,
): Promise<string> {
  const amount = nativeToScVal(toI128Stroops(amountDecimal), { type: 'i128' });
  return invokeWithApprovers(contractId, 'release_amount', approverKeys, [amount]);
}

export async function refundEarly(contractId: string, approverKeys: Keypair[]): Promise<string> {
  return invokeWithApprovers(contractId, 'refund', approverKeys);
}

// timelock refund after deadline — no approvers needed
export async function refundTimelock(contractId: string): Promise<string> {
  const submitter = sponsorKeypair();
  const c = new Contract(contractId);
  const op = c.call('refund', nativeToScVal([]));
  const res = await invokeSimple(submitter, op);
  return res.txHash;
}

async function readScalar<T>(contractId: string, method: string): Promise<T> {
  const c = new Contract(contractId);
  const account = await server.getAccount(sponsorKeypair().publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(c.call(method))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result!.retval) as T;
}

export const isSettled = (contractId: string) => readScalar<boolean>(contractId, 'is_settled');
export const releasedStroops = (contractId: string) => readScalar<bigint>(contractId, 'released');
export const totalStroops = (contractId: string) => readScalar<bigint>(contractId, 'total');

// Live rolling timelock deadline (last_activity + timelock_window), read directly
// from the contract — the DB has no fixed refundDeadline to trust since each
// validated milestone pushes this forward on-chain.
export async function escrowDeadline(contractId: string): Promise<Date> {
  const secs = await readScalar<bigint | number>(contractId, 'deadline');
  return new Date(Number(secs) * 1000);
}

export async function mintToAccount(tokenSac: string, toAccount: string, amountDecimal: string): Promise<string> {
  const c = new Contract(tokenSac);
  const op = c.call('mint', addr(toAccount), nativeToScVal(toI128Stroops(amountDecimal), { type: 'i128' }));
  const res = await invokeSimple(issuerKeypair(), op);
  return res.txHash;
}

/**
 * Transfer a SAC token from a CLASSIC account into a Soroban contract.
 * Used by the cross-currency funding flow: after the buyer swaps funding ccy
 * for payout ccy on the SDEX, the swapped tokens live in the buyer's classic
 * account; this moves them into the escrow contract.
 *
 * `from` signs (it is the source of funds). The token SAC `transfer` requires
 * the source's authorization, so `from` is both the auth source and submitter.
 */
export async function transferToContract(
  tokenSac: string,
  fromPublicKey: string,   // user wallet (source of funds + transfer `from`)
  signer: Keypair,         // platform signer (weight-1 signer on the wallet)
  toContractId: string,
  amountDecimal: string,
): Promise<string> {
  const c = new Contract(tokenSac);
  const op = c.call(
    'transfer',
    Address.fromString(fromPublicKey).toScVal(),  // from = user wallet
    Address.fromString(toContractId).toScVal(),   // to = escrow contract
    nativeToScVal(toI128Stroops(amountDecimal), { type: 'i128' }),
  );
  const res = await invokeSimple(signer, op, fromPublicKey);
  return res.txHash;
}
