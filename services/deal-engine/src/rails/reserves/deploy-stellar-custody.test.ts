import { randomBytes } from 'node:crypto';
import {
  Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, hash, nativeToScVal, scValToNative, xdr, type Transaction,
} from '@stellar/stellar-sdk';
import { adminCalls, deployCustody, validateCustody, type CustodyInput } from './deploy-stellar-custody';

const G = () => Keypair.random().publicKey();
const CTOKEN = StrKey.encodeContract(randomBytes(32));
const CREG = StrKey.encodeContract(randomBytes(32));

const input = (over: Partial<CustodyInput> = {}): CustodyInput => ({
  admin: G(), cosigner: G(), cold: G(), guardians: [G(), G()], hot: G(), operator: G(), ...over,
});

describe('validateCustody', () => {
  test('accepts a well-formed set', () => { expect(() => validateCustody(input())).not.toThrow(); });
  test('refuses an invalid address in any role', () => {
    for (const k of ['admin', 'cosigner', 'cold', 'hot', 'operator'] as const) {
      expect(() => validateCustody(input({ [k]: 'nope' }))).toThrow(/not a Stellar account address/);
    }
    expect(() => validateCustody(input({ guardians: [G(), 'nope'] }))).toThrow(/guardian 2/);
    // a contract address is not an account
    expect(() => validateCustody(input({ admin: CREG }))).toThrow(/admin/);
  });
  test('needs two distinct guardians', () => {
    expect(() => validateCustody(input({ guardians: [G()] }))).toThrow(/at least two/);
    const g = G();
    expect(() => validateCustody(input({ guardians: [g, g] }))).toThrow(/distinct/);
  });
  test('guardians differ from admin, cosigner, cold, hot and operator', () => {
    const p = input();
    for (const k of ['admin', 'cosigner', 'cold', 'hot', 'operator'] as const) {
      expect(() => validateCustody({ ...p, guardians: [p[k], G()] })).toThrow(/guardian must not be/);
    }
  });
  test('cosigner differs from cold; hot differs from both', () => {
    const k = G();
    expect(() => validateCustody(input({ cosigner: k, cold: k }))).toThrow(/different/);
    const p = input();
    expect(() => validateCustody({ ...p, hot: p.cosigner })).toThrow(/hot must not/);
    expect(() => validateCustody({ ...p, hot: p.cold })).toThrow(/hot must not/);
  });
  test('admin is neither a stamped key nor the operator', () => {
    const p = input();
    expect(() => validateCustody({ ...p, admin: p.cosigner })).toThrow(/admin must not/);
    expect(() => validateCustody({ ...p, admin: p.cold })).toThrow(/admin must not/);
    expect(() => validateCustody({ ...p, admin: p.operator })).toThrow(/operator must not be the admin/);
  });
});

const UPLOAD = 'hostFunctionTypeUploadContractWasm';
const CREATE = 'hostFunctionTypeCreateContractV2';
const hostOf = (tx: Transaction) => tx.toEnvelope().v1().tx().operations()[0].body().invokeHostFunctionOp().hostFunction();
/** What a simulated or sent transaction asks for: the host function's kind, and the contract function if any. */
const kind = (tx: Transaction) => {
  const host = hostOf(tx);
  const name = host.switch().name;
  return name === 'hostFunctionTypeInvokeContract' ? `call:${host.invokeContract().functionName().toString()}` : name;
};

function fake(p: CustodyInput, delay: number, over: { reads?: Record<string, any>; failOn?: string; stuck?: boolean } = {}) {
  const log: string[] = [];
  const sent: Transaction[] = [];
  const reads: Record<string, any> = {
    admin: new Address(p.admin).toScVal(),
    delay: nativeToScVal(delay, { type: 'u64' }),
    guardian_removal_delay: nativeToScVal(REMOVAL, { type: 'u64' }),
    is_protected: nativeToScVal(true),
    is_destination: nativeToScVal(true),
    ...over.reads,
  };
  const server = {
    getAccount: async (id: string) => new Account(id, '1'),
    simulateTransaction: async (tx: Transaction) => {
      const k = kind(tx); log.push(`sim:${k}`);
      if (over.failOn === k) return { _parsed: true, id: '1', latestLedger: 1, events: [], error: 'boom' };
      return {
        _parsed: true, id: '1', latestLedger: 1, minResourceFee: '100', events: [], transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: k.startsWith('call:') ? reads[k.slice(5)] : xdr.ScVal.scvVoid() },
      };
    },
    sendTransaction: async (tx: Transaction) => { sent.push(tx); log.push(`send:${kind(tx)}`); return { status: 'PENDING', hash: `h${sent.length}` }; },
    getTransaction: async (h: string) => {
      if (over.stuck) return { status: 'NOT_FOUND' };
      const tx = sent[Number(h.slice(1)) - 1];
      return { status: 'SUCCESS', returnValue: kind(tx) === CREATE ? new Address(CREG).toScVal() : undefined };
    },
  } as any;
  return { server, log, sent };
}

const REMOVAL = 1209600;
const WASM: Record<string, Buffer> = { 'reserve_vault.wasm': Buffer.from('vault-wasm'), 'vault_registry.wasm': Buffer.from('registry-wasm') };
const deps = (server: any, operator: Keypair) => ({
  server, passphrase: Networks.TESTNET, source: operator, tokenContract: CTOKEN,
  readWasm: (f: string) => WASM[f], salt: Buffer.alloc(32, 5), sleep: async () => {},
});

test('uploads both wasm files, then deploys the registry with the multisig as admin, then reads it back', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400);
  const rec = await deployCustody(deps(f.server, operator), p, 86400, '/unused');

  // Each upload is on the ledger (sent and confirmed) before the next step; the deploy comes last, reads after it.
  expect(f.log.filter((l) => l.startsWith('send:'))).toEqual([`send:${UPLOAD}`, `send:${UPLOAD}`, `send:${CREATE}`]);
  expect(f.log.indexOf(`send:${CREATE}`)).toBeGreaterThan(f.log.lastIndexOf(`send:${UPLOAD}`));
  expect(f.log.slice(f.log.indexOf(`send:${CREATE}`) + 1).every((l) => l.startsWith('sim:call:'))).toBe(true);
  expect(f.log.filter((l) => l.startsWith('sim:call:')).map((l) => l.slice(9)).sort())
    .toEqual(['admin', 'delay', 'guardian_removal_delay', 'is_destination', 'is_protected', 'is_protected']);
  // Everything sent is signed by the operator.
  for (const tx of f.sent) expect(tx.signatures).toHaveLength(1);

  // The upload carries the wasm; the deploy names the uploaded registry and passes the vault's hash.
  const uploads = f.sent.slice(0, 2).map((tx) => Buffer.from(hostOf(tx).wasm()).toString());
  expect(uploads).toEqual(['vault-wasm', 'registry-wasm']);
  const create = hostOf(f.sent[2]).createContractV2();
  expect(Buffer.from(create.executable().wasmHash())).toEqual(hash(WASM['vault_registry.wasm']));
  expect(Address.fromScAddress(create.contractIdPreimage().fromAddress().address()).toString()).toBe(operator.publicKey());
  const args = create.constructorArgs().map((a) => scValToNative(a));
  expect(args[0]).toBe(p.admin);
  expect(args[1]).toBe(86400n);
  // 14 days by default: an honest guardian outlasts a planted one's seniority and its rescue
  expect(args[2]).toBe(1209600n);
  expect(Buffer.from(args[3])).toEqual(hash(WASM['reserve_vault.wasm']));
  expect(args.slice(4)).toEqual([CTOKEN, p.cosigner, p.cold, p.hot]);

  expect(rec).toEqual({
    registry: CREG, vaultWasmHash: hash(WASM['reserve_vault.wasm']).toString('hex'), admin: p.admin, cosigner: p.cosigner,
    cold: p.cold, hot: p.hot, guardians: p.guardians, delay: 86400, guardianRemovalDelay: 1209600,
  });
  expect(adminCalls(rec, operator.publicKey())).toEqual([
    `add_creator(${operator.publicKey()})`, ...p.guardians.map((g) => `add_guardian(${g})`),
  ]);
});

test('invalid input fails before any network call', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400);
  await expect(deployCustody(deps(f.server, operator), { ...p, guardians: [p.cosigner, G()] }, 86400, '/unused')).rejects.toThrow(/guardian must not/);
  expect(f.log).toEqual([]);
});

test('a guardian-removal delay given explicitly is passed, and one below three delays fails before any network call', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 300, { reads: { guardian_removal_delay: nativeToScVal(900, { type: 'u64' }) } });
  const rec = await deployCustody(deps(f.server, operator), p, 300, '/unused', 900);
  expect(scValToNative(hostOf(f.sent[2]).createContractV2().constructorArgs()[2])).toBe(900n);
  expect(rec.guardianRemovalDelay).toBe(900);
  for (const bad of [899, 0, 900.5, NaN, 365 * 86400 + 1]) {
    const g = fake(p, 300);
    await expect(deployCustody(deps(g.server, operator), p, 300, '/unused', bad)).rejects.toThrow(/guardian-removal delay/);
    expect(g.log).toEqual([]);
  }
});

test('a missing wasm build fails before anything is sent', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400);
  const d = { ...deps(f.server, operator), readWasm: (file: string) => { if (file === 'vault_registry.wasm') throw new Error('ENOENT'); return WASM[file]; } };
  await expect(deployCustody(d, p, 86400, '/unused')).rejects.toThrow(/ENOENT/);
  expect(f.log).toEqual([]);
});

test('a failed simulation stops the sequence', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400, { failOn: CREATE });
  await expect(deployCustody(deps(f.server, operator), p, 86400, '/unused')).rejects.toThrow(/deploy vault-registry: boom/);
  expect(f.log.filter((l) => l.startsWith('send:'))).toHaveLength(2);
});

test('an unconfirmed upload stops before anything depends on it', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400, { stuck: true });
  await expect(deployCustody(deps(f.server, operator), p, 86400, '/unused')).rejects.toThrow(/not confirmed/);
  expect(f.sent).toHaveLength(1);
});

test('a registry that does not read back as asked is reported', async () => {
  const operator = Keypair.random();
  const p = input({ operator: operator.publicKey() });
  const f = fake(p, 86400, { reads: {
    delay: nativeToScVal(60, { type: 'u64' }), guardian_removal_delay: nativeToScVal(3 * 86400, { type: 'u64' }), is_protected: nativeToScVal(false),
  } });
  await expect(deployCustody(deps(f.server, operator), p, 86400, '/unused'))
    .rejects.toThrow(/delay, guardian_removal_delay, cosigner not protected, cold not protected/);
});

test('the signer must be the operator that will become creator', async () => {
  const p = input();
  const f = fake(p, 86400);
  await expect(deployCustody(deps(f.server, Keypair.random()), p, 86400, '/unused')).rejects.toThrow(/operator must be the key/);
  expect(f.log).toEqual([]);
});
