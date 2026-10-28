import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, xdr, nativeToScVal, type Transaction } from '@stellar/stellar-sdk';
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
      sendTransaction: async (tx: Transaction) => { sent.push(tx); return opts.send ?? { status: 'PENDING', hash: 'h' }; },
      getTransaction: async () => opts.tx ?? { status: 'SUCCESS', returnValue: nativeToScVal(7, { type: 'u32' }) },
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

test('the source account\'s own entry is covered by the envelope and passed through', async () => {
  const f = fakeServer([], { sourceEntry: true });
  await invoke({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'create_vault', [], []);
  const auth = sentAuth(f.sent[0]);
  expect(auth).toHaveLength(1);
  expect(auth[0].credentials().switch().name).toBe('sorobanCredentialsSourceAccount');
});

test('refuses to send when an auth entry has no signer', async () => {
  const f = fakeServer([Keypair.random().publicKey()]);
  await expect(invoke({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'propose', [], []))
    .rejects.toThrow(/no signer for/);
  expect(f.sent).toHaveLength(0);
});

test('refuses an answer from the co-signer that is not the entry it was asked to sign', async () => {
  const co = Keypair.random();
  const other = Keypair.random();
  const f = fakeServer([co.publicKey()]);
  const swapped = fakeServer([other.publicKey()]);
  await expect(invoke({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'propose', [], [],
    async () => (await swapped.server.simulateTransaction()).result.auth[0].toXDR('base64')))
    .rejects.toThrow(/co-signer answered for/);
  expect(f.sent).toHaveLength(0);
});

test('a failing simulation, a refused send or a failed transaction is an error', async () => {
  const d = (f: ReturnType<typeof fakeServer>) => ({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() });
  const simErr = fakeServer([], { simError: 'HostError: not a destination' });
  await expect(invoke(d(simErr), simErr.contract, 'propose', [], [])).rejects.toThrow(/propose: HostError: not a destination/);
  expect(simErr.sent).toHaveLength(0);
  const refused = fakeServer([], { send: { status: 'ERROR', hash: 'h' } });
  await expect(invoke(d(refused), refused.contract, 'propose', [], [])).rejects.toThrow(/send failed/);
  const later = fakeServer([], { send: { status: 'TRY_AGAIN_LATER', hash: 'h' } });
  await expect(invoke(d(later), later.contract, 'propose', [], [])).rejects.toThrow(/send failed/);
  const failed = fakeServer([], { tx: { status: 'FAILED' } });
  await expect(invoke(d(failed), failed.contract, 'propose', [], [])).rejects.toThrow(/transaction h failed/);
});

test('readContract simulates and returns the native value, sending nothing', async () => {
  const f = fakeServer([]);
  await expect(readContract({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'delay', [])).resolves.toBe(7);
  expect(f.sent).toHaveLength(0);
});
