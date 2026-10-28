import { ethers } from 'ethers';
import { evmTransferTypedData, evmTransferId, readEvmFacts, evmRefillSettled, type EvmChain } from './evm';

test('the typed data is what ReserveVault verifies', async () => {
  const w = ethers.Wallet.createRandom();
  const vault = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const { domain, types, value } = evmTransferTypedData(11155111n, vault, to, 5n, salt);
  expect(domain).toEqual({ name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vault });
  const sig = await w.signTypedData(domain, types, value);
  expect(ethers.verifyTypedData(domain, types, value, sig)).toBe(w.address);
});

test('the digest equals transferDigest as the contract computes it', () => {
  const vault = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const t = evmTransferTypedData(11155111n, vault, to, 9n, salt);
  const enc = ethers.AbiCoder.defaultAbiCoder();
  // OpenZeppelin EIP712("SettlX reserve vault", "1") + TRANSFER_TYPEHASH, written out by hand.
  const domainSep = ethers.keccak256(enc.encode(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'], [
    ethers.id('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
    ethers.id('SettlX reserve vault'), ethers.id('1'), 11155111n, vault,
  ]));
  const structHash = ethers.keccak256(enc.encode(['bytes32', 'address', 'uint256', 'bytes32'], [
    ethers.id('Transfer(address to,uint256 amount,bytes32 salt)'), to, 9n, salt,
  ]));
  const want = ethers.keccak256(ethers.concat(['0x1901', domainSep, structHash]));
  expect(ethers.TypedDataEncoder.hash(t.domain, t.types, t.value)).toBe(want);
});

test('the transfer id matches the contract', () => {
  const to = '0x0000000000000000000000000000000000000001';
  const salt = '0x' + '11'.repeat(32);
  const want = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, 5n, salt]));
  expect(evmTransferId(to, 5n, salt)).toBe(want);
});

// ---- chain facts, read through a fake contract runner ----

const FRAGMENTS = [
  'function factoryBuilt(address) view returns (bool)',
  'function entries(address) view returns (uint8 kind, uint64 activeAt)',
  'function isDestination(address) view returns (bool)',
  'function isCompromised(address) view returns (bool)',
  'function owner1() view returns (address)',
  'function owner2() view returns (address)',
  'function balanceOf(address) view returns (uint256)',
  'function spent(bytes32) view returns (bool)',
];
type Table = Record<string, Record<string, (args: ethers.Result) => unknown[]>>;

function fakeRunner(table: Table): ethers.ContractRunner & { calls: string[] } {
  const iface = new ethers.Interface(FRAGMENTS);
  const calls: string[] = [];
  return {
    provider: null,
    calls,
    call: async (tx: ethers.TransactionRequest) => {
      const f = iface.parseTransaction({ data: tx.data as string })!;
      const to = String(tx.to).toLowerCase();
      calls.push(`${to}.${f.name}`);
      const fn = table[to]?.[f.name];
      if (!fn) throw new Error(`revert: no ${f.name} on ${to}`);
      return iface.encodeFunctionResult(f.fragment, fn(f.args));
    },
  } as any;
}

const addr = () => ethers.Wallet.createRandom().address;
const me = addr(); const cold = addr(); const hot = addr(); const registry = addr(); const token = addr();
const chain: EvmChain = { registry, token, hot, cold, me };

function world(over: {
  built?: string[]; entries?: Record<string, [number, number]>; live?: string[]; compromised?: string[];
  owners?: Record<string, [string, string]>; hotBalance?: bigint;
}): Table {
  const has = (list: string[] | undefined, a: string) => (list ?? []).some((x) => x.toLowerCase() === a.toLowerCase());
  const t: Table = {
    [registry.toLowerCase()]: {
      factoryBuilt: ([a]) => [has(over.built, a)],
      entries: ([a]) => {
        const k = Object.keys(over.entries ?? {}).find((x) => x.toLowerCase() === a.toLowerCase());
        return k ? over.entries![k] : [0, 0];
      },
      isDestination: ([a]) => [has(over.live, a)],
      isCompromised: ([a]) => [has(over.compromised, a)],
    },
    [token.toLowerCase()]: { balanceOf: ([a]) => [a.toLowerCase() === hot.toLowerCase() ? (over.hotBalance ?? 0n) : 0n] },
  };
  for (const [v, [o1, o2]] of Object.entries(over.owners ?? {})) {
    t[v.toLowerCase()] = { owner1: () => [o1], owner2: () => [o2] };
  }
  return t;
}

test('a refill from a co-owned factory vault to the configured hot wallet', async () => {
  const vault = addr();
  const r = fakeRunner(world({
    built: [vault], entries: { [vault]: [1, 0], [hot]: [2, 0] }, live: [vault, hot],
    owners: { [vault]: [me, cold] }, hotBalance: 42n,
  }));
  expect(await readEvmFacts(r, chain, vault, hot)).toEqual({
    vaultFromRegistry: true, vaultListed: true, iAmOwner: true,
    destinationKind: 'hot', destinationFromRegistry: false, destinationOwnersOk: false,
    destinationCompromised: false, hotBalance: 42n,
  });
});

test('a rotation into a factory vault co-owned by this co-signer and the configured cold key', async () => {
  const vault = addr(); const dest = addr();
  const r = fakeRunner(world({
    built: [vault, dest], entries: { [vault]: [1, 0], [dest]: [1, 0] }, live: [vault, dest],
    owners: { [vault]: [me, cold], [dest]: [me, cold] },
  }));
  const f = await readEvmFacts(r, chain, vault, dest);
  expect(f).toMatchObject({ destinationKind: 'vault', destinationFromRegistry: true, destinationOwnersOk: true });
});

test('a destination vault with someone else as cold key is not ok', async () => {
  const vault = addr(); const dest = addr();
  const r = fakeRunner(world({
    built: [vault, dest], entries: { [vault]: [1, 0], [dest]: [1, 0] }, live: [vault, dest],
    owners: { [vault]: [me, cold], [dest]: [me, addr()] },
  }));
  expect((await readEvmFacts(r, chain, vault, dest)).destinationOwnersOk).toBe(false);
});

test('a listed vault the factory did not build is never asked for its owners', async () => {
  const vault = addr(); const dest = addr();
  const r = fakeRunner(world({ built: [vault], entries: { [vault]: [1, 0], [dest]: [1, 0] }, live: [vault, dest], owners: { [vault]: [me, cold] } }));
  const f = await readEvmFacts(r, chain, vault, dest);
  expect(f).toMatchObject({ destinationKind: 'vault', destinationFromRegistry: false, destinationOwnersOk: false });
  expect(r.calls.some((c) => c.startsWith(dest.toLowerCase()))).toBe(false);
});

test('a vault this key does not co-own, a pending destination and another payout are all reported', async () => {
  const vault = addr(); const otherPayout = addr();
  const r = fakeRunner(world({
    built: [vault], entries: { [vault]: [1, 0], [otherPayout]: [2, 0], [hot]: [2, 0] }, live: [vault, otherPayout],
    owners: { [vault]: [addr(), cold] },
  }));
  expect((await readEvmFacts(r, chain, vault, otherPayout))).toMatchObject({ iAmOwner: false, destinationKind: 'none' });
  // the hot wallet is listed but its delay has not passed: not a destination yet
  expect((await readEvmFacts(r, chain, vault, hot)).destinationKind).toBe('none');
});

test('a declared destination and a delisted source vault', async () => {
  const vault = addr();
  const r = fakeRunner(world({ built: [vault], entries: { [hot]: [2, 0] }, live: [hot], compromised: [hot], owners: { [vault]: [me, cold] } }));
  expect(await readEvmFacts(r, chain, vault, hot)).toMatchObject({ vaultFromRegistry: true, vaultListed: false, destinationCompromised: true });
});

test('a signed refill is settled once the vault marks its id spent', async () => {
  const vault = addr();
  const id = '0x' + 'ab'.repeat(32);
  const spent = new Set<string>();
  const r = fakeRunner({ [vault.toLowerCase()]: { spent: ([x]) => [spent.has(x)] } });
  expect(await evmRefillSettled(r, vault, id)).toBe('open');
  spent.add(id);
  expect(await evmRefillSettled(r, vault, id)).toBe('spent');
});
