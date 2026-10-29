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
  'function owner0() view returns (address)',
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
const me = addr(); const cold = addr(); const hot = addr(); const registry = addr(); const token = addr(); const server = addr();
const chain: EvmChain = { registry, token, hot, cold, me };

function world(over: {
  built?: string[]; entries?: Record<string, [number, number]>; live?: string[]; compromised?: string[];
  /** owner1 and owner2; owner0 is `server` unless `owner0` names another. */
  owners?: Record<string, [string, string]>; owner0?: Record<string, string>; hotBalance?: bigint;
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
    const o0 = over.owner0?.[v] ?? server;
    t[v.toLowerCase()] = { owner0: () => [o0], owner1: () => [o1], owner2: () => [o2] };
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
    destinationKind: 'hot', destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
    destinationCompromised: false, hotBalance: 42n, sourceServerHealthy: true,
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

test('the source server key is owner index 0, read from the vault and checked against the registry', async () => {
  const vault = addr(); const key0 = addr();
  const base = { built: [vault], entries: { [vault]: [1, 0] as [number, number], [hot]: [2, 0] as [number, number] }, live: [vault, hot], owners: { [vault]: [me, cold] as [string, string] }, owner0: { [vault]: key0 } };
  expect((await readEvmFacts(fakeRunner(world(base)), chain, vault, hot)).sourceServerHealthy).toBe(true);
  // Declaring owner 0 is what the fact reports...
  const declared = fakeRunner(world({ ...base, compromised: [key0] }));
  expect((await readEvmFacts(declared, chain, vault, hot)).sourceServerHealthy).toBe(false);
  expect(declared.calls).toContain(`${vault.toLowerCase()}.owner0`);
  // ...and only owner 0: a declared owner 1 or owner 2 is not the server key.
  expect((await readEvmFacts(fakeRunner(world({ ...base, compromised: [me, cold] })), chain, vault, hot)).sourceServerHealthy).toBe(true);
});

test('a vault the factory did not build has no trusted owner 0: not healthy, and never asked', async () => {
  const vault = addr();
  const r = fakeRunner(world({ entries: { [vault]: [1, 0], [hot]: [2, 0] }, live: [vault, hot], owners: { [vault]: [me, cold] } }));
  expect((await readEvmFacts(r, chain, vault, hot)).sourceServerHealthy).toBe(false);
  expect(r.calls.some((c) => c.startsWith(vault.toLowerCase()))).toBe(false);
});

describe('the next co-signer (SEPOLIA_NEXT_COSIGNER / SEPOLIA_NEXT_COLD)', () => {
  const next = addr(); const nextCold = addr();
  const facts = async (destOwners: [string, string], c: EvmChain) => {
    const vault = addr(); const dest = addr();
    const r = fakeRunner(world({
      built: [vault, dest], entries: { [vault]: [1, 0], [dest]: [1, 0] }, live: [vault, dest],
      owners: { [vault]: [me, cold], [dest]: destOwners },
    }));
    return readEvmFacts(r, c, vault, dest);
  };
  test('a destination owned [*, next, cold] or [*, next, next cold] is the next pair', async () => {
    const c = { ...chain, nextCosigner: next, nextCold };
    expect(await facts([next, cold], c)).toMatchObject({ destinationOwnersOk: false, destinationOwnersNext: true });
    expect(await facts([next, nextCold], c)).toMatchObject({ destinationOwnersOk: false, destinationOwnersNext: true });
    expect(await facts([next, nextCold], { ...chain, nextCosigner: next })).toMatchObject({ destinationOwnersNext: false });
    expect(await facts([next, cold], { ...chain, nextCosigner: next })).toMatchObject({ destinationOwnersNext: true });
  });
  test('owner 1 must be the next co-signer, and owner 2 the cold key or the next cold key', async () => {
    const c = { ...chain, nextCosigner: next, nextCold };
    expect(await facts([me, nextCold], c)).toMatchObject({ destinationOwnersOk: false, destinationOwnersNext: false });
    expect(await facts([next, addr()], c)).toMatchObject({ destinationOwnersNext: false });
    expect(await facts([addr(), cold], c)).toMatchObject({ destinationOwnersNext: false });
    expect(await facts([me, cold], c)).toMatchObject({ destinationOwnersOk: true, destinationOwnersNext: false });
  });
  test('without a next co-signer configured nothing is the next pair', async () => {
    expect(await facts([next, cold], chain)).toMatchObject({ destinationOwnersNext: false });
  });
  test('a destination the factory did not build is never the next pair', async () => {
    const vault = addr(); const dest = addr();
    const r = fakeRunner(world({ built: [vault], entries: { [vault]: [1, 0], [dest]: [1, 0] }, live: [vault, dest], owners: { [vault]: [me, cold], [dest]: [next, cold] } }));
    expect(await readEvmFacts(r, { ...chain, nextCosigner: next }, vault, dest)).toMatchObject({ destinationOwnersNext: false });
  });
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

test('a destination vault is healthy only while neither its owner 1 nor its owner 2 is declared; its owner 0 is not checked', async () => {
  const vault = addr(); const dest = addr(); const dest0 = addr();
  const base = {
    built: [vault, dest], entries: { [vault]: [1, 0] as [number, number], [dest]: [1, 0] as [number, number] }, live: [vault, dest],
    owners: { [vault]: [me, cold] as [string, string], [dest]: [me, cold] as [string, string] }, owner0: { [dest]: dest0 },
  };
  expect((await readEvmFacts(fakeRunner(world(base)), chain, vault, dest)).destinationOwnersHealthy).toBe(true);
  expect((await readEvmFacts(fakeRunner(world({ ...base, compromised: [dest0] })), chain, vault, dest)).destinationOwnersHealthy).toBe(true);
  // The source's own keys are the same pair: declaring them is what the destination reports as well.
  expect((await readEvmFacts(fakeRunner(world({ ...base, compromised: [me] })), chain, vault, dest)).destinationOwnersHealthy).toBe(false);
  expect((await readEvmFacts(fakeRunner(world({ ...base, compromised: [cold] })), chain, vault, dest)).destinationOwnersHealthy).toBe(false);
  // The next pair, declared.
  const next = addr();
  const nb = { ...base, owners: { ...base.owners, [dest]: [next, cold] as [string, string] } };
  expect(await readEvmFacts(fakeRunner(world({ ...nb, compromised: [next] })), { ...chain, nextCosigner: next }, vault, dest))
    .toMatchObject({ destinationOwnersNext: true, destinationOwnersHealthy: false });
});
