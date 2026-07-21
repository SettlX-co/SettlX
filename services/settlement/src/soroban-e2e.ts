import 'dotenv/config';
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

// ---------------------------------------------------------------------------
// Config from env
// ---------------------------------------------------------------------------
const RPC_URL = process.env.SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const WASM_HASH = required('ESCROW_WASM_HASH');
const USDC_SAC = required('USDC_SAC_ID');
const ISSUER_SECRET = required('ISSUER_SECRET');
const ISSUER_PUBKEY = required('ASSET_ISSUER_PUBKEY');
const BASE_FEE = '2000000'; // 0.2 XLM inclusion fee, generous for testnet

const server = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') });

function required(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
function addr(s: string): xdr.ScVal {
  return new Address(s).toScVal();
}
function log(msg: string) {
  console.log(`\n=== ${msg} ===`);
}

// ---------------------------------------------------------------------------
// Generic submit + poll
// ---------------------------------------------------------------------------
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
    throw new Error(`tx ${sent.hash} ended ${res.status}: ${JSON.stringify(res, null, 2)}`);
  }
  console.log(`  ✅ tx ${sent.hash}`);
  return res as rpc.Api.GetSuccessfulTransactionResponse;
}

// Source-only-auth call: simulate (prepareTransaction), sign with source, submit.
async function invokeSimple(source: Keypair, op: xdr.Operation) {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  return submitAndPoll(prepared);
}

// ---------------------------------------------------------------------------
// Classic trustline (beneficiary onboarding step)
// ---------------------------------------------------------------------------
async function addTrustline(account: Keypair, assetCode: string, issuer: string) {
  const acc = await server.getAccount(account.publicKey());
  const asset = new Asset(assetCode, issuer);
  const tx = new TransactionBuilder(acc, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(60)
    .build();
  // changeTrust is a classic op — no Soroban prepare needed.
  tx.sign(account);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`changeTrust failed: ${JSON.stringify(sent.errorResult)}`);
  }
  let res = await server.getTransaction(sent.hash);
  const deadline = Date.now() + 30_000;
  while (res.status === 'NOT_FOUND' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== 'SUCCESS') {
    throw new Error(`changeTrust ${sent.hash} ${res.status}: ${JSON.stringify(res, null, 2)}`);
  }
  console.log(`  ✅ trustline ${assetCode} for ${account.publicKey().slice(0, 8)}…`);
}

// ---------------------------------------------------------------------------
// Multi-party invoke (release / early refund) with auth entries
// ---------------------------------------------------------------------------
async function invokeWithApprovers(
  contractId: string,
  fn: 'release' | 'refund',
  submitter: Keypair,
  approverKeys: Keypair[],
) {
  const c = new Contract(contractId);
  const approverAddrs = approverKeys.map((k) => new Address(k.publicKey()));
  const op = c.call(fn, nativeToScVal(approverAddrs, { type: 'Vec' }));

  const account = await server.getAccount(submitter.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation failed: ${sim.error}`);
  }

  const validUntil = (await server.getLatestLedger()).sequence + 100;
  const rawAuth = sim.result?.auth ?? [];
  console.log(`  auth entries from simulation: ${rawAuth.length}`);

  const signedAuth: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of rawAuth) {
    // Source-account credential (no address) -> signed implicitly by tx signer.
    if (
      entry.credentials().switch() ===
      xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount()
    ) {
      signedAuth.push(entry);
      continue;
    }
    const required = Address.fromScAddress(entry.credentials().address().address()).toString();
    const signer = approverKeys.find((k) => k.publicKey() === required);
    if (!signer) {
      throw new Error(`no key for required auth address ${required}`);
    }
    const signed = await authorizeEntry(
      entry,
      async (preimage) => signer.sign(hash(preimage.toXDR())),
      validUntil,
      PASSPHRASE,
    );
    signedAuth.push(signed);
    console.log(`  signed auth for ${required.slice(0, 8)}…`);
  }

  // Rebuild op with signed auth, prepare, sign, submit.
  const freshAccount = await server.getAccount(submitter.publicKey());
  const hostFn = (op as any).body().invokeHostFunctionOp().hostFunction();
  const rebuilt = new TransactionBuilder(freshAccount, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: signedAuth }))
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(rebuilt);
  prepared.sign(submitter);
  return submitAndPoll(prepared);
}

// ---------------------------------------------------------------------------
// Token + contract helpers
// ---------------------------------------------------------------------------
function toI128Stroops(amountDecimal: string): bigint {
  const [whole, frac = ''] = amountDecimal.split('.');
  const frac7 = (frac + '0000000').slice(0, 7);
  return BigInt(whole + frac7);
}

async function tokenBalance(sac: string, who: string): Promise<bigint> {
  const c = new Contract(sac);
  const issuer = await issuerKp();
  const account = await server.getAccount(issuer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(c.call('balance', addr(who)))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`balance sim failed: ${sim.error}`);
  return BigInt(scValToNative(sim.result!.retval) as any);
}

let _issuer: Keypair | null = null;
async function issuerKp() {
  if (!_issuer) _issuer = Keypair.fromSecret(ISSUER_SECRET);
  return _issuer;
}

async function deployInstance(deployer: Keypair): Promise<string> {
  const account = await server.getAccount(deployer.publicKey());
  const op = Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash: Buffer.from(WASM_HASH, 'hex'),
    salt: randomBytes(32),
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

async function fund(kp: Keypair) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot failed: ${r.status}`);
}

// ---------------------------------------------------------------------------
// Main scenario
// ---------------------------------------------------------------------------
async function main() {
  const issuer = await issuerKp();

  // Throwaway parties for an isolated test.
  const submitter = Keypair.random(); // acts as sponsor / fee payer
  const buyer = Keypair.random();
  const seller = Keypair.random();
  const settlx = Keypair.random();
  const delubac = Keypair.random();
  const arbitration = Keypair.random();

  log('Fund submitter (fee payer) and parties via Friendbot');
  await Promise.all([fund(submitter), fund(seller), fund(buyer)]);
  // Signers don't hold funds, but their accounts must exist to sign auth entries.
  await Promise.all([fund(settlx), fund(delubac)]);
  console.log('  submitter:', submitter.publicKey());
  console.log('  seller   :', seller.publicKey());

  log('Establish seller USDC trustline (beneficiary onboarding step)');
  await addTrustline(seller, 'USDC', ISSUER_PUBKEY);

  log('Deploy fresh escrow instance');
  const contractId = await deployInstance(submitter);
  console.log('  contract:', contractId);

  log('init(buyer, seller, USDC_SAC, [settlx,delubac,arbitration], threshold=2, deadline=now+60d)');
  const deadline = Math.floor(Date.now() / 1000) + 60 * 24 * 3600;
  const c = new Contract(contractId);
  await invokeSimple(
    submitter,
    c.call(
      'init',
      addr(buyer.publicKey()),
      addr(seller.publicKey()),
      addr(USDC_SAC),
      nativeToScVal(
        [
          new Address(settlx.publicKey()),
          new Address(delubac.publicKey()),
          new Address(arbitration.publicKey()),
        ],
        { type: 'Vec' },
      ),
      nativeToScVal(2, { type: 'u32' }),
      nativeToScVal(BigInt(deadline), { type: 'u64' }),
    ),
  );

  log('Mint 100 USDC from issuer into the escrow contract');
  const sac = new Contract(USDC_SAC);
  await invokeSimple(
    issuer,
    sac.call('mint', addr(contractId), nativeToScVal(toI128Stroops('100.00'), { type: 'i128' })),
  );
  const escrowBal = await tokenBalance(USDC_SAC, contractId);
  console.log('  escrow balance:', escrowBal.toString(), '(expect 1000000000)');

  log('Release: 2-of-3 (SettlX + Delubac) -> pays full balance to seller');
  await invokeWithApprovers(contractId, 'release', submitter, [settlx, delubac]);

  log('Assert balances');
  const sellerBal = await tokenBalance(USDC_SAC, seller.publicKey());
  const escrowAfter = await tokenBalance(USDC_SAC, contractId);
  console.log('  seller balance:', sellerBal.toString(), '(expect 1000000000)');
  console.log('  escrow balance:', escrowAfter.toString(), '(expect 0)');

  const released = await (async () => {
    const acc = await server.getAccount(submitter.publicKey());
    const tx = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(c.call('is_released'))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    return scValToNative(sim.result!.retval);
  })();
  console.log('  is_released:', released, '(expect true)');

  if (sellerBal === toI128Stroops('100.00') && escrowAfter === 0n && released === true) {
    console.log('\n🎉 SOROBAN ESCROW E2E PASSED — 2-of-3 release works end-to-end.');
  } else {
    throw new Error('assertions failed — see balances above');
  }
}

main().catch((e) => {
  console.error('\n❌ E2E FAILED:', e);
  process.exit(1);
});
