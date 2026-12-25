import { dirname } from 'node:path';
import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, xdr, nativeToScVal, type Transaction } from '@stellar/stellar-sdk';
import { NotSent } from './outcome';
import { invoke, readContract } from './soroban';

/**
 * A fake RPC that returns one address-credential auth entry for each named
 * signer (plus, if asked, one source-account entry) and records what was
 * finally sent. Its simulation is shaped as rpc.Server returns it: parsed.
 */
function fakeServer(authFor: string[], opts: { sourceEntry?: boolean; send?: any; tx?: any; simError?: string } = {}) {
  const sent: Transaction[] = [];
  const simulated: Transaction[] = [];
  const contract = StrKey.encodeContract(Buffer.alloc(32, 9));
  const invocation = () => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: new Address(contract).toScAddress(), functionName: 'propose', args: [] })),
    subInvocations: [] });
  const entry = (who: string) => new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(who).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() })),
    rootInvocation: invocation(),
  });
  const auth = authFor.map(entry);
  if (opts.sourceEntry) auth.push(new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation() }));
  const sim = opts.simError
    ? { _parsed: true, id: '1', latestLedger: 100, events: [], error: opts.simError }
    : {
      _parsed: true, id: '1', latestLedger: 100, minResourceFee: '100', events: [],
      transactionData: new SorobanDataBuilder(),
      result: { auth, retval: nativeToScVal(7, { type: 'u32' }) },
    };
  return {
    contract, sent, simulated,
    server: {
      getAccount: async (id: string) => new Account(id, '1'),
      getLatestLedger: async () => ({ sequence: 100 }),
      simulateTransaction: async (tx: Transaction) => { simulated.push(tx); return sim; },
      sendTransaction: async (tx: Transaction) => { sent.push(tx); return typeof opts.send === 'function' ? opts.send() : opts.send ?? { status: 'PENDING', hash: 'h' }; },
      getTransaction: async () => (typeof opts.tx === 'function' ? opts.tx() : opts.tx ?? { status: 'SUCCESS', returnValue: nativeToScVal(7, { type: 'u32' }) }),
    } as any,
  };
}

const addressOf = (e: xdr.SorobanAuthorizationEntry) => Address.fromScAddress(e.credentials().address().address()).toString();
const sentAuth = (tx: Transaction) => (tx.operations[0] as any).auth as xdr.SorobanAuthorizationEntry[];

test('signs local entries, hands the co-signer its own, and returns the value', async () => {
  const source = Keypair.random();
  const local = Keypair.random();
  const co = Keypair.random();
  const f = fakeServer([local.publicKey(), co.publicKey()]);
  const asked: Array<{ entry: string; until: number }> = [];
  const r = await invoke({ server: f.server, passphrase: Networks.TESTNET, source }, f.contract, 'propose', [], [local],
    async (e, until) => { asked.push({ entry: e, until }); return e; });
  expect(asked).toHaveLength(1);
  expect(addressOf(xdr.SorobanAuthorizationEntry.fromXDR(asked[0].entry, 'base64'))).toBe(co.publicKey());
  // Inside the co-signer's window (services/cosigner MAX_VALID_LEDGERS = 120 past its latest ledger).
  expect(asked[0].until).toBe(160);
  expect(r).toEqual({ hash: 'h', value: 7 });

  // What went out: the local entry signed for `until`, the co-signer's as returned, the envelope signed by the source.
  expect(f.sent).toHaveLength(1);
  const auth = sentAuth(f.sent[0]);
  expect(auth.map(addressOf)).toEqual([local.publicKey(), co.publicKey()]);
  expect(auth[0].credentials().address().signature().switch().name).not.toBe('scvVoid');
  expect(auth[0].credentials().address().signatureExpirationLedger()).toBe(160);
  expect(f.sent[0].signatures).toHaveLength(1);
  expect(source.verify(f.sent[0].hash(), f.sent[0].signatures[0].signature())).toBe(true);
  // Simulated again with the signed entries, so resources cover the signature checks.
  expect(f.simulated).toHaveLength(2);
  expect(sentAuth(f.simulated[1]).map(addressOf)).toEqual([local.publicKey(), co.publicKey()]);
});

test('the source account\'s own entries: a source-account credential rides on the envelope, an address credential is signed', async () => {
  const source = Keypair.random();
  const f = fakeServer([source.publicKey()], { sourceEntry: true });
  await invoke({ server: f.server, passphrase: Networks.TESTNET, source }, f.contract, 'create_vault', [], []);
  const auth = sentAuth(f.sent[0]);
  expect(auth).toHaveLength(2);
  expect(addressOf(auth[0])).toBe(source.publicKey());
  expect(auth[0].credentials().address().signature().switch().name).not.toBe('scvVoid');
  expect(auth[1].credentials().switch().name).toBe('sorobanCredentialsSourceAccount');
});

const deps = (f: ReturnType<typeof fakeServer>, extra: object = {}) => ({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random(), ...extra });

test('refuses to send when an auth entry has no signer: certainly not sent', async () => {
  const f = fakeServer([Keypair.random().publicKey()]);
  const r = invoke(deps(f), f.contract, 'propose', [], []);
  await expect(r).rejects.toThrow(/no signer for/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(f.sent).toHaveLength(0);
});

test('refuses an answer from the co-signer that is not the entry it was asked to sign', async () => {
  const co = Keypair.random();
  const other = Keypair.random();
  const f = fakeServer([co.publicKey()]);
  const swapped = fakeServer([other.publicKey()]);
  const r = invoke(deps(f), f.contract, 'propose', [], [],
    async () => (await swapped.server.simulateTransaction()).result.auth[0].toXDR('base64'));
  await expect(r).rejects.toThrow(/co-signer answered for/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(f.sent).toHaveLength(0);
});

test('a co-signer refusal, a failing simulation, a refused send or a failed transaction: certainly not sent', async () => {
  const co = fakeServer([Keypair.random().publicKey()]);
  const refusedByCosigner = invoke(deps(co), co.contract, 'propose', [], [], async () => { throw new Error('refill would overfill the hot wallet'); });
  await expect(refusedByCosigner).rejects.toThrow(/overfill/);
  await expect(refusedByCosigner).rejects.toBeInstanceOf(NotSent);
  expect(co.sent).toHaveLength(0);
  const simErr = fakeServer([], { simError: 'HostError: not a destination' });
  const s1 = invoke(deps(simErr), simErr.contract, 'propose', [], []);
  await expect(s1).rejects.toThrow(/propose: HostError: not a destination/);
  await expect(s1).rejects.toBeInstanceOf(NotSent);
  expect(simErr.sent).toHaveLength(0);
  for (const status of ['ERROR', 'TRY_AGAIN_LATER']) {
    const f = fakeServer([], { send: { status, hash: 'h' } });
    const r = invoke(deps(f), f.contract, 'propose', [], []);
    await expect(r).rejects.toThrow(/send failed/);
    await expect(r).rejects.toBeInstanceOf(NotSent);
  }
  const failed = fakeServer([], { tx: { status: 'FAILED' } });
  const r = invoke(deps(failed), failed.contract, 'propose', [], []);
  await expect(r).rejects.toThrow(/transaction h failed/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
});

test('a send that throws leaves the outcome unknown: not NotSent', async () => {
  const f = fakeServer([], { send: () => { throw new Error('socket hang up'); } });
  const r = invoke(deps(f), f.contract, 'propose', [], []);
  await expect(r).rejects.toThrow(/socket hang up/);
  await expect(r).rejects.not.toBeInstanceOf(NotSent);
});

test('the envelope never outlives the caller\'s deadline, and one too close to it is not sent', async () => {
  const clock = 1_000_000_000_000;
  const f = fakeServer([]);
  await invoke(deps(f, { clock: () => clock }), f.contract, 'propose', [], [], undefined, 1_000_000_000 + 90);
  expect(Number(f.sent[0].timeBounds!.maxTime)).toBe(1_000_000_000 + 90);
  const g = fakeServer([]);
  await invoke(deps(g, { clock: () => clock }), g.contract, 'propose', [], []);
  expect(Number(g.sent[0].timeBounds!.maxTime)).toBe(1_000_000_000 + 120);
  const late = fakeServer([]);
  const r = invoke(deps(late, { clock: () => clock }), late.contract, 'propose', [], [], undefined, 1_000_000_000 + 5);
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(late.sent).toHaveLength(0);
});

test('polls until the envelope\'s maxTime has passed, through RPC errors, and only then calls it unconfirmed', async () => {
  let clock = 1_000_000_000_000;
  let polls = 0;
  const f = fakeServer([], { tx: () => { polls++; if (polls % 5 === 0) throw new Error('rpc 502'); return { status: 'NOT_FOUND' }; } });
  const r = invoke(deps(f, { clock: () => clock, sleep: async (ms: number) => { clock += ms; } }), f.contract, 'propose', [], []);
  await expect(r).rejects.toThrow(/not confirmed/);
  await expect(r).rejects.not.toBeInstanceOf(NotSent);
  const maxTime = Number(f.sent[0].timeBounds!.maxTime);
  expect(clock / 1000).toBeGreaterThan(maxTime);
  expect(polls).toBeGreaterThan(60);
});

test('a transaction confirmed late in its window is still a success', async () => {
  let clock = 1_000_000_000_000;
  let polls = 0;
  const f = fakeServer([], { tx: () => (++polls < 50 ? { status: 'NOT_FOUND' } : { status: 'SUCCESS', returnValue: nativeToScVal(7, { type: 'u32' }) }) });
  await expect(invoke(deps(f, { clock: () => clock, sleep: async (ms: number) => { clock += ms; } }), f.contract, 'propose', [], []))
    .resolves.toEqual({ hash: 'h', value: 7 });
});

test('readContract simulates and returns the native value, sending nothing', async () => {
  const f = fakeServer([]);
  await expect(readContract({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'delay', [])).resolves.toBe(7);
  expect(f.sent).toHaveLength(0);
});

/**
 * Stellar testnet's own answer to getLatestLedger (ledger 6425746, 2026-12-24, protocol 30). Its StellarValue is of type 3
 * (STELLAR_VALUE_SIGNED_MS), which stellar-sdk before 16.4.0 cannot read: every call that signs an authorisation then stops
 * at getLatestLedger, before anything is sent. The settlement library makes the same call with its own copy of the SDK.
 */
const PROTOCOL_30_HEADER = 'AAAAHgQwWP4AUZn5sTIGXBOophqd1ZT7sgm1Em9QzwjAHMzkACFBIvRAstL5Q6tGpROYlU6XaYdly7aGr3fC+WhGPkQAAAAAay2gxQAAAAAAAAADAAABoqo8A0MAAAAAtV0Qsrt9KE7VwDpHpeG1kMkPV4NVRxzEUHu+ggTSPIsAAABATH0He4kMOIsXOgPk3YGKzubqA3XGa/FRjVbj4eRizBEll9yIjlFCBrmXzO32jZ5sZXHx0maOlYPH0TiGIJjTBYdzmlJZAQyNeG7VyONDvy1PSHx3vxUGku0d7zjd2B+oepvkCiiKnNYxfBDD1N2AyhdPJOZXy0FZ3gUErGuFwl4AYgySDeC2s6dkAAAAAHRRsRSeCgAAAAAAAAAAABYAcgAAAGQATEtAAAAAyBUrnzYyg8mvytcOFf0DpXErqVQj/6+onrTcsHpLJIjW2/2jlLFx7A1LlXvreIhTdsYPk/J+Oms5hCp2JjnQMZcb/S4Ol5iUjZkLLzDbNJt2ZEvTRY4q1wKSSGRm3LkiudagLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==';
/** The smallest LedgerCloseMeta (v0) around that header: no transactions, no upgrades, no SCP messages. */
const protocol30Meta = () => Buffer.concat([
  Buffer.alloc(4), Buffer.alloc(32), Buffer.from(PROTOCOL_30_HEADER, 'base64'), Buffer.alloc(4), // v0, then the header's hash, itself and its ext
  Buffer.alloc(32), Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4), // the empty transaction set, and three empty lists
]).toString('base64');

describe('a protocol 30 ledger header is read', () => {
  const settlement = dirname(require.resolve('@settlx/settlement/package.json'));
  test.each([
    ['the engine', '@stellar/stellar-sdk'],
    ['the settlement library', require.resolve('@stellar/stellar-sdk', { paths: [settlement] })],
  ])('by %s: invoke gets past getLatestLedger and sends', async (_who, sdk) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const server = new (require(sdk).rpc.Server)('https://rpc.invalid');
    server.httpClient.post = async (_url: string, body: { id: number; method: string }) => {
      expect(body.method).toBe('getLatestLedger');
      return { data: { jsonrpc: '2.0', id: body.id, result: {
        id: '09', protocolVersion: 30, sequence: 6425746, closeTime: '1798152389', headerXdr: PROTOCOL_30_HEADER, metadataXdr: protocol30Meta(),
      } } };
    };
    const local = Keypair.random();
    const f = fakeServer([local.publicKey()]);
    f.server.getLatestLedger = () => server.getLatestLedger();
    await expect(invoke(deps(f), f.contract, 'create_vault', [], [local])).resolves.toEqual({ hash: 'h', value: 7 });
    expect(sentAuth(f.sent[0])[0].credentials().address().signatureExpirationLedger()).toBe(6425746 + 60);
  });
});
