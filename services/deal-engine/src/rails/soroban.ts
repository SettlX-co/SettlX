import {
  Account, Address, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, authorizeEntry, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';

/**
 * Call a Soroban contract with every signature it asks for.
 *
 * Simulate once to learn which addresses must authorise; sign the entries
 * whose address is a local signer; hand the co-signer its own entry (it
 * decodes and checks it before signing); simulate again with the signed
 * entries so resources cover the signature checks; then send and wait.
 * An entry nobody can sign is an error before anything is sent.
 */
export interface InvokeDeps {
  server: Pick<rpc.Server, 'simulateTransaction' | 'sendTransaction' | 'getTransaction' | 'getLatestLedger' | 'getAccount'>;
  passphrase: string;
  /** Pays fees and signs the envelope. */
  source: Keypair;
}

/**
 * How long a signed authorisation stays valid, in ledgers (~5 min). The
 * co-signer accepts at most 120 past its own latest ledger
 * (services/cosigner MAX_VALID_LEDGERS).
 */
const VALID_FOR_LEDGERS = 60;
const POLLS = 30;
const POLL_MS = 2000;

const credentialAddress = (e: xdr.SorobanAuthorizationEntry) => Address.fromScAddress(e.credentials().address().address()).toString();

export async function invoke(
  d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[], signers: Keypair[],
  cosign?: (entryXdr: string, validUntilLedger: number) => Promise<string>,
): Promise<{ hash: string; value: any }> {
  const build = async (op: xdr.Operation) => new TransactionBuilder(await d.server.getAccount(d.source.publicKey()),
    { fee: String(Number(BASE_FEE) * 100), networkPassphrase: d.passphrase }).addOperation(op).setTimeout(120).build();
  const call = new Contract(contract).call(fn, ...args);
  const first = await d.server.simulateTransaction(await build(call));
  if (rpc.Api.isSimulationError(first)) throw new Error(`${fn}: ${first.error}`);
  const until = (await d.server.getLatestLedger()).sequence + VALID_FOR_LEDGERS;
  const local = new Map(signers.map((k) => [k.publicKey(), k]));
  const signed: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of first.result?.auth ?? []) {
    if (entry.credentials().switch().name !== 'sorobanCredentialsAddress') { signed.push(entry); continue; }
    const who = credentialAddress(entry);
    if (who === d.source.publicKey()) { signed.push(entry); continue; } // covered by the envelope signature
    const k = local.get(who);
    if (k) { signed.push(await authorizeEntry(entry, k, until, d.passphrase)); continue; }
    if (!cosign) throw new Error(`${fn}: no signer for ${who}`);
    const back = xdr.SorobanAuthorizationEntry.fromXDR(await cosign(entry.toXDR('base64'), until), 'base64');
    if (back.credentials().switch().name !== 'sorobanCredentialsAddress' || credentialAddress(back) !== who) {
      throw new Error(`${fn}: the co-signer answered for another entry than ${who}`);
    }
    signed.push(back);
  }
  const withAuth = Operation.invokeHostFunction({ func: call.body().invokeHostFunctionOp().hostFunction(), auth: signed });
  const draft = await build(withAuth);
  const second = await d.server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(second)) throw new Error(`${fn}: ${second.error}`);
  const tx = rpc.assembleTransaction(draft, second).build();
  tx.sign(d.source);
  const sent = await d.server.sendTransaction(tx);
  // Not accepted: nothing was sent, and no polling will find it.
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new Error(`${fn}: send failed (${sent.status})`);
  for (let i = 0; i < POLLS; i++) {
    const r = await d.server.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
    if (r.status === 'FAILED') throw new Error(`${fn}: transaction ${sent.hash} failed`);
    await new Promise((ok) => setTimeout(ok, POLL_MS));
  }
  throw new Error(`${fn}: transaction ${sent.hash} not confirmed`);
}

/** A read-only call: simulated, never sent, so no account or sequence number is needed. */
export async function readContract(d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[]): Promise<any> {
  const tx = new TransactionBuilder(new Account(d.source.publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: d.passphrase })
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
  const sim = await d.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return sim.result ? scValToNative(sim.result.retval) : null;
}
