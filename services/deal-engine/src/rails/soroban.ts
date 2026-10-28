import {
  Account, Address, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, authorizeEntry, rpc, scValToNative, xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { notSent, NotSent } from './outcome';

/**
 * Call a Soroban contract with every signature it asks for.
 *
 * Simulate once to learn which addresses must authorise; sign the entries
 * whose address is a local signer (the source account's own included); hand
 * the co-signer its own entry (it decodes and checks it before signing);
 * simulate again with the signed entries so resources cover the signature
 * checks; then send and wait. An entry nobody can sign is an error before
 * anything is sent.
 *
 * Outcomes: anything that fails before the transaction is handed to the
 * network, a send the network refuses, and a transaction that fails on the
 * chain throw NotSent: the call certainly changed nothing. A send that throws,
 * or a transaction still unseen once its envelope's maxTime has passed,
 * throws a plain Error: the outcome is unknown and must be looked up.
 */
export interface InvokeDeps {
  server: Pick<rpc.Server, 'simulateTransaction' | 'sendTransaction' | 'getTransaction' | 'getLatestLedger' | 'getAccount'>;
  passphrase: string;
  /** Pays fees and signs the envelope. */
  source: Keypair;
  /** Test seams: the clock (ms) and the wait between polls. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * How long a signed authorisation stays valid, in ledgers (~5 min). The
 * co-signer accepts at most 120 past its own latest ledger
 * (services/cosigner MAX_VALID_LEDGERS).
 */
const VALID_FOR_LEDGERS = 60;
/** How long the envelope may wait to be included, at most. */
const ENVELOPE_SECS = 120;
/** An envelope with less time than this left before the caller's deadline is not sent. */
const MIN_ENVELOPE_SECS = 30;
/** After maxTime, how long to keep looking for a late answer from the RPC. */
const GRACE_SECS = 10;
const POLL_MS = 2000;

const credentialAddress = (e: xdr.SorobanAuthorizationEntry) => Address.fromScAddress(e.credentials().address().address()).toString();

/**
 * `notAfter` (unix seconds): the envelope's maxTime is never later, so
 * nothing this call sends can land after it.
 */
export async function invoke(
  d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[], signers: Keypair[],
  cosign?: (entryXdr: string, validUntilLedger: number) => Promise<string>,
  notAfter?: number,
): Promise<{ hash: string; value: any }> {
  const clock = d.clock ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const nowS = () => Math.floor(clock() / 1000);

  let tx: Transaction;
  try {
    const build = async (op: xdr.Operation) => {
      const maxTime = Math.min(nowS() + ENVELOPE_SECS, notAfter ?? Infinity);
      if (maxTime < nowS() + MIN_ENVELOPE_SECS) throw new Error(`${fn}: too close to its deadline to send`);
      return new TransactionBuilder(await d.server.getAccount(d.source.publicKey()), {
        fee: String(Number(BASE_FEE) * 100), networkPassphrase: d.passphrase, timebounds: { minTime: 0, maxTime },
      }).addOperation(op).build();
    };
    const call = new Contract(contract).call(fn, ...args);
    const first = await d.server.simulateTransaction(await build(call));
    if (rpc.Api.isSimulationError(first)) throw new Error(`${fn}: ${first.error}`);
    const until = (await d.server.getLatestLedger()).sequence + VALID_FOR_LEDGERS;
    // The source signs its own address-credential entries like any local signer.
    const local = new Map([d.source, ...signers].map((k) => [k.publicKey(), k]));
    const signed: xdr.SorobanAuthorizationEntry[] = [];
    for (const entry of first.result?.auth ?? []) {
      // A source-account credential is covered by the envelope signature.
      if (entry.credentials().switch().name !== 'sorobanCredentialsAddress') { signed.push(entry); continue; }
      const who = credentialAddress(entry);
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
    tx = rpc.assembleTransaction(draft, second).build();
    tx.sign(d.source);
  } catch (e) {
    throw notSent(e); // nothing has been handed to the network yet
  }

  // A throw here leaves the outcome unknown: the RPC may have taken it.
  const sent = await d.server.sendTransaction(tx);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new NotSent(`${fn}: send failed (${sent.status})`);
  const maxTime = Number(tx.timeBounds!.maxTime);
  for (;;) {
    let r: Awaited<ReturnType<InvokeDeps['server']['getTransaction']>> | null = null;
    try { r = await d.server.getTransaction(sent.hash); } catch { /* a failed read is no answer: keep looking */ }
    if (r?.status === 'SUCCESS') return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
    if (r?.status === 'FAILED') throw new NotSent(`${fn}: transaction ${sent.hash} failed`);
    if (nowS() > maxTime + GRACE_SECS) throw new Error(`${fn}: transaction ${sent.hash} not confirmed by its time limit`);
    await sleep(POLL_MS);
  }
}

/** A read-only call: simulated, never sent, so no account or sequence number is needed. */
export async function readContract(d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[]): Promise<any> {
  const tx = new TransactionBuilder(new Account(d.source.publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: d.passphrase })
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
  const sim = await d.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return sim.result ? scValToNative(sim.result.retval) : null;
}
