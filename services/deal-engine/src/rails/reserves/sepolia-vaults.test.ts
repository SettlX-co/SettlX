import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { NotSent } from '../outcome';
import { DEFAULT_POLICY } from './plan';
import { reservesTick, type ReserveDriver, type ReserveStore } from './runner';
import { sepoliaReserveDriver, TX_WAIT_MS, txWaitMsOf, type SepoliaVaultDeps } from './sepolia-vaults';
import { ForeignStampedKeys, type ExpectedKeys } from './stamped-keys';

/** SettlX's own stamped pair, as RAILS_SEPOLIA_COSIGNER / RAILS_SEPOLIA_COLD configure it. */
const EXPECTED: ExpectedKeys = { cosigner: '0xCO', cold: '0xCOLD' };

function fakeRail() {
  const calls: string[] = [];
  return {
    calls,
    rail: {
      chainId: 11155111n,
      operator: { reset: () => calls.push('reset') },
      escrow: { target: '0xescrow', sweepTo: async (v: string, a: bigint) => { calls.push(`sweepTo ${v} ${a}`); return { hash: '0xs', wait: async () => ({ status: 1 }) }; } },
      payout: { target: '0xpayout', park: async (v: string, a: bigint) => { calls.push(`park ${v} ${a}`); return { hash: '0xp', wait: async () => ({ status: 1 }) }; } },
      token: { balanceOf: async () => 0n, decimals: async () => 6n },
    } as any,
  };
}

const vaultRow = (address: string) => ({ id: 'v', address, status: 'ACTIVE' as const, activeAt: new Date(0), replaces: null });

test('createVault keeps exactly one key: the new owner 0', async () => {
  const { rail } = fakeRail();
  const server = ethers.Wallet.createRandom();
  const deps: SepoliaVaultDeps = {
    factory: { cosigner: async () => '0xCO', cold: async () => '0xCOLD', create: async (o: string) => ({ hash: '0xc', wait: async () => ({ status: 1, logs: [{ vault: '0xV', owner0: o }] }) }), interface: { parseLog: (l: any) => ({ name: 'VaultCreated', args: { vault: l.vault, owner0: l.owner0, cosigner: '0xCO', cold: '0xCOLD', activeAt: 1_000n } }) } } as any,
    registry: {} as any, vaultAt: () => ({}) as any, cosign: async () => ({ signature: '0x' }),
    newServerKey: () => server, now: () => new Date(0),
  };
  const v = await sepoliaReserveDriver(rail, deps, EXPECTED).createVault();
  expect(v).toEqual({ address: '0xV', owners: [server.address, '0xCO', '0xCOLD'], serverSecret: server.privateKey, activeAt: new Date(1_000_000) });
});

test('createVault refuses a vault the factory built for some other owner 0', async () => {
  const { rail } = fakeRail();
  const deps: SepoliaVaultDeps = {
    factory: { cosigner: async () => '0xCO', cold: async () => '0xCOLD', create: async () => ({ hash: '0xc', wait: async () => ({ status: 1, logs: [{}] }) }), interface: { parseLog: () => ({ name: 'VaultCreated', args: { vault: '0xV', owner0: ethers.Wallet.createRandom().address, cosigner: '0xCO', cold: '0xCOLD', activeAt: 1n } }) } } as any,
    registry: {} as any, vaultAt: () => ({}) as any, cosign: async () => ({ signature: '0x' }),
    newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
  };
  await expect(sepoliaReserveDriver(rail, deps, EXPECTED).createVault()).rejects.toThrow(/owner 0/);
});

test('proposeMove signs as owner 0 and asks the co-signer for the second signature', async () => {
  const { rail } = fakeRail();
  const server = ethers.Wallet.createRandom();
  const vaultAddr = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  let proposed: any[] = [];
  let asked: any;
  let readyAt = 0n;
  const deps: SepoliaVaultDeps = {
    factory: {} as any, registry: {} as any, newServerKey: () => server, now: () => new Date(0),
    cosign: async (b) => { asked = b; return { signature: '0xcosig' }; },
    vaultAt: () => ({
      transferId: async () => '0xid', pending: async () => ({ readyAt }),
      propose: async (...a: any[]) => { proposed = a; readyAt = 5_000n; return { hash: '0xt', wait: async () => ({ status: 1 }) }; },
    }) as any,
  };
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  const r = await d.proposeMove(vaultRow(vaultAddr), server.privateKey, to, 5n, salt, 'REFILL');
  // Exactly the body services/cosigner/src/server.ts parses: amount as a decimal string.
  expect(asked).toEqual({ vault: vaultAddr, to, amount: '5', salt, reason: 'REFILL' });
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vaultAddr };
  const types = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
  expect(proposed.slice(0, 3)).toEqual([to, 5n, salt]);
  expect(ethers.verifyTypedData(domain, types, { to, amount: 5n, salt }, proposed[3])).toBe(server.address);
  expect(proposed[4]).toBe('0xcosig');
  expect(r).toEqual({ readyAt: new Date(5_000_000), tx: '0xt' });
});

test('a transfer already proposed on the chain is not co-signed or proposed again', async () => {
  const { rail } = fakeRail();
  let cosigned = 0;
  let proposed = 0;
  const deps: SepoliaVaultDeps = {
    factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
    cosign: async () => { cosigned++; return { signature: '0x' }; },
    vaultAt: () => ({
      transferId: async () => '0xid', pending: async () => ({ readyAt: 7n }),
      propose: async () => { proposed++; return { hash: '0xt', wait: async () => ({ status: 1 }) }; },
    }) as any,
  };
  const r = await sepoliaReserveDriver(rail, deps, EXPECTED).proposeMove(vaultRow(ethers.Wallet.createRandom().address),
    ethers.Wallet.createRandom().privateKey, ethers.Wallet.createRandom().address, 1n, ethers.hexlify(ethers.randomBytes(32)), 'ROTATION');
  expect(r).toEqual({ readyAt: new Date(7_000) });
  expect(cosigned).toBe(0);
  expect(proposed).toBe(0);
});

test('a co-signer refusal sends nothing to the chain', async () => {
  const { rail } = fakeRail();
  let proposed = 0;
  const deps: SepoliaVaultDeps = {
    factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
    cosign: async () => { throw new Error('refused: above the per-move limit'); },
    vaultAt: () => ({
      transferId: async () => '0xid', pending: async () => ({ readyAt: 0n }),
      propose: async () => { proposed++; return { hash: '0xt', wait: async () => ({ status: 1 }) }; },
    }) as any,
  };
  const r = sepoliaReserveDriver(rail, deps, EXPECTED).proposeMove(vaultRow(ethers.Wallet.createRandom().address),
    ethers.Wallet.createRandom().privateKey, ethers.Wallet.createRandom().address, 1n, ethers.hexlify(ethers.randomBytes(32)), 'REFILL');
  await expect(r).rejects.toThrow(/per-move limit/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(proposed).toBe(0);
});

test('park goes through the payout contract, not the admin drain', async () => {
  const { rail, calls } = fakeRail();
  const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as any;
  await sepoliaReserveDriver(rail, deps, EXPECTED).park('0xV', 7n);
  expect(calls).toContain('park 0xV 7');
});

test('deposits are swept into a vault through sweepTo, never the old treasury sweep', async () => {
  const { rail, calls } = fakeRail();
  const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as any;
  await expect(sepoliaReserveDriver(rail, deps, EXPECTED).sweep('0xV', 9n)).resolves.toBe('0xs');
  expect(calls).toEqual(['sweepTo 0xV 9']);
});

test('a reverted transaction resyncs the operator nonce and fails', async () => {
  const { rail, calls } = fakeRail();
  rail.payout.park = async () => ({ hash: '0xp', wait: async () => ({ status: 0 }) });
  const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as any;
  const r = sepoliaReserveDriver(rail, deps, EXPECTED).park('0xV', 7n);
  await expect(r).rejects.toThrow(/reverted/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(calls).toContain('reset');
});

const plainDeps = () => ({ factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as any);
const ethersError = (code: string, extra: object = {}) => Object.assign(new Error(code), { code, ...extra });

test('which failures certainly never reached the chain, and which leave the outcome unknown', async () => {
  const cases: Array<[string, () => any, boolean]> = [
    // Refused before broadcast: gas estimation reverted, or the node rejected the transaction.
    ['estimate reverted', () => Promise.reject(ethersError('CALL_EXCEPTION')), true],
    ['insufficient funds', () => Promise.reject(ethersError('INSUFFICIENT_FUNDS')), true],
    ['nonce too low', () => Promise.reject(ethersError('NONCE_EXPIRED')), true],
    // Included and reverted: changed nothing.
    ['reverted receipt', () => Promise.resolve({ hash: '0xp', wait: () => Promise.reject(ethersError('CALL_EXCEPTION', { receipt: { status: 0 } })) }), true],
    // Handed to the network, answer lost: unknown.
    ['send timed out', () => Promise.reject(ethersError('TIMEOUT')), false],
    ['send network error', () => Promise.reject(ethersError('NETWORK_ERROR')), false],
    ['receipt wait failed', () => Promise.resolve({ hash: '0xp', wait: () => Promise.reject(ethersError('SERVER_ERROR')) }), false],
    ['no receipt', () => Promise.resolve({ hash: '0xp', wait: async () => null }), false],
  ];
  for (const [what, park, definite] of cases) {
    const { rail } = fakeRail();
    rail.payout.park = park;
    const e = await sepoliaReserveDriver(rail, plainDeps(), EXPECTED).park('0xV', 7n).catch((x) => x);
    expect([what, e instanceof NotSent]).toEqual([what, definite]);
  }
});

test('proposeMove: a proposal too close to its deadline is not sent, and the co-signer is not asked', async () => {
  const { rail } = fakeRail();
  let cosigned = 0;
  const deps: SepoliaVaultDeps = {
    factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(10_000_000),
    cosign: async () => { cosigned++; return { signature: '0x' }; },
    vaultAt: () => ({ transferId: async () => '0xid', pending: async () => ({ readyAt: 0n }), propose: async () => { throw new Error('must not propose'); } }) as any,
  };
  const r = sepoliaReserveDriver(rail, deps, EXPECTED).proposeMove(vaultRow(ethers.Wallet.createRandom().address), ethers.Wallet.createRandom().privateKey,
    ethers.Wallet.createRandom().address, 1n, ethers.hexlify(ethers.randomBytes(32)), 'REFILL', new Date(10_000_000 + 60_000));
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(cosigned).toBe(0);
});

test('findProposal looks a move up by (to, amount, ref): pending, spent or absent', async () => {
  const { rail } = fakeRail();
  const state: { readyAt: bigint; spent: boolean } = { readyAt: 0n, spent: false };
  const asked: any[] = [];
  const deps = { ...plainDeps(), vaultAt: () => ({
    transferId: async (...a: any[]) => { asked.push(a); return '0xid'; },
    pending: async () => ({ readyAt: state.readyAt }), spent: async () => state.spent,
  }) } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  const move = { id: 'm', fromVault: 'v', toAddress: '0xHOT', toVault: null, amount: 9n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x02', signed: null, unconfirmed: true };
  await expect(d.findProposal(vaultRow('0xA'), move)).resolves.toEqual({ state: 'absent' });
  expect(asked[0]).toEqual(['0xHOT', 9n, '0x02']);
  state.readyAt = 5_000n;
  await expect(d.findProposal(vaultRow('0xA'), move)).resolves.toEqual({ state: 'pending', readyAt: new Date(5_000_000) });
  state.readyAt = 0n; state.spent = true;
  await expect(d.findProposal(vaultRow('0xA'), move)).resolves.toEqual({ state: 'spent', id: '0xid' });
  expect(d.proposalWindowMs).toBe(3600_000);
});

test('retire goes through the factory, and only for a vault the registry still lists, active or not', async () => {
  const { rail } = fakeRail();
  const retired: string[] = [];
  // The raw listing (kind), not isVault: a listed vault still inside its delay is retired too.
  const kinds: Record<string, bigint> = { '0xA': 1n, '0xB': 0n };
  const deps = {
    factory: { retire: async (v: string) => { retired.push(v); return { hash: '0xr', wait: async () => ({ status: 1 }) }; } },
    registry: { isVault: async () => false, entries: async (v: string) => ({ kind: kinds[v], activeAt: 99_999_999_999n }) },
    vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
  } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  await d.retire(vaultRow('0xA'));
  await d.retire(vaultRow('0xB'));
  expect(retired).toEqual(['0xA']);
});

test('executeMove runs a due transfer once', async () => {
  const { rail } = fakeRail();
  const spent = new Set<string>();
  const deps = {
    factory: {}, registry: {}, cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
    vaultAt: () => ({
      transferId: async () => '0xid', spent: async (id: string) => spent.has(id),
      execute: async (id: string) => { spent.add(id); return { hash: '0xe', wait: async () => ({ status: 1 }) }; },
    }),
  } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  const move = { id: 'm', fromVault: 'v', toAddress: '0xHOT', toVault: null, amount: 1n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x01', signed: null, unconfirmed: false };
  await expect(d.executeMove(vaultRow('0xA'), move)).resolves.toBe('0xe');
  await expect(d.executeMove(vaultRow('0xA'), move)).resolves.toBe('already-done:0xid');
});

test('the committed ABIs carry the v2 interface the driver calls', () => {
  const abi = (n: string) => new ethers.Interface(JSON.parse(readFileSync(join(__dirname, 'abi', `${n}.json`), 'utf8')).abi);
  const factory = abi('VaultFactory');
  expect(factory.getFunction('create')!.format()).toBe('create(address)');
  expect(factory.getFunction('retire')!.format()).toBe('retire(address)');
  expect(factory.getEvent('VaultCreated')!.format()).toBe('VaultCreated(address,address,address,address,uint64)');
  const vault = abi('ReserveVault');
  expect(vault.getFunction('propose')!.format()).toBe('propose(address,uint256,bytes32,bytes,bytes)');
  for (const f of ['transferId', 'pending', 'spent', 'execute']) expect(vault.getFunction(f)).toBeTruthy();
  expect(vault.getFunction('cancel')!.format()).toBe('cancel(bytes32,bytes)');
  for (const f of ['isCompromised', 'isDestination', 'entries']) expect(abi('VaultRegistry').getFunction(f)).toBeTruthy();
  expect(abi('VaultRegistry').getFunction('isVault')).toBeTruthy();
  expect(abi('RedemptionPayout').getFunction('park')!.format()).toBe('park(address,uint256)');
});

// ---- refills stop after a guardian action; a co-signature is never lost ----

const proposeDeps = (over: Partial<SepoliaVaultDeps> & { order?: string[]; wait?: () => Promise<unknown>; proposeFails?: unknown } = {}): SepoliaVaultDeps => {
  const order = over.order ?? [];
  let readyAt = 0n;
  return {
    factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
    cosign: async () => { order.push('cosign'); return { signature: '0xcosig' }; },
    vaultAt: () => ({
      transferId: async () => '0xid', pending: async () => ({ readyAt }),
      propose: async (...a: any[]) => {
        order.push(`propose ${a[4]}`);
        if (over.proposeFails) throw over.proposeFails;
        return { hash: '0xt', wait: over.wait ?? (async () => { readyAt = 5_000n; return { status: 1 }; }) };
      },
    }) as any,
    ...over,
  };
};
const proposeArgs = () => [vaultRow(ethers.Wallet.createRandom().address), ethers.Wallet.createRandom().privateKey,
  ethers.Wallet.createRandom().address, 1n, ethers.hexlify(ethers.randomBytes(32)), 'REFILL'] as const;

test('the co-signature is kept before the proposal is broadcast', async () => {
  const { rail } = fakeRail();
  const order: string[] = [];
  const d = sepoliaReserveDriver(rail, proposeDeps({ order }), EXPECTED);
  expect(d.keepsCosignature).toBe(true);
  await d.proposeMove(...proposeArgs(), undefined, { keep: async (sig) => { order.push(`keep ${sig}`); } });
  expect(order).toEqual(['cosign', 'keep 0xcosig', 'propose 0xcosig']);
});

test('a stored co-signature is broadcast as is, and the co-signer is not asked again', async () => {
  const { rail } = fakeRail();
  const order: string[] = [];
  const kept: string[] = [];
  const r = await sepoliaReserveDriver(rail, proposeDeps({ order }), EXPECTED).proposeMove(...proposeArgs(), undefined,
    { stored: '0xstored', keep: async (s) => { kept.push(s); } });
  expect(order).toEqual(['propose 0xstored']);
  expect(kept).toEqual([]);
  expect(r).toEqual({ readyAt: new Date(5_000_000), tx: '0xt' });
});

test('a co-signature that could not be kept is never broadcast', async () => {
  const { rail } = fakeRail();
  const order: string[] = [];
  const r = sepoliaReserveDriver(rail, proposeDeps({ order }), EXPECTED).proposeMove(...proposeArgs(), undefined, { keep: async () => { throw new Error('db down'); } });
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(order).toEqual(['cosign']);
});

test('estimateGas reverting after the co-signer signed is NotSent, with the co-signature already kept', async () => {
  const { rail } = fakeRail();
  const kept: string[] = [];
  const r = sepoliaReserveDriver(rail, proposeDeps({ proposeFails: ethersError('CALL_EXCEPTION') }), EXPECTED)
    .proposeMove(...proposeArgs(), undefined, { keep: async (s) => { kept.push(s); } });
  await expect(r).rejects.toBeInstanceOf(NotSent);
  expect(kept).toEqual(['0xcosig']);
});

describe('every send waits for its receipt at most RAILS_TX_WAIT_MS', () => {
  const never = () => new Promise<never>(() => undefined);

  test('a transaction that never confirms is an unknown outcome, not NotSent, and the operator nonce is resynced', async () => {
    const { rail, calls } = fakeRail();
    rail.payout.park = async () => ({ hash: '0xp', wait: never });
    const started = Date.now();
    const e = await sepoliaReserveDriver(rail, { ...plainDeps(), txWaitMs: 50 }, EXPECTED).park('0xV', 7n).catch((x) => x);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(NotSent);
    expect(String(e.message)).toMatch(/0xp: no receipt after 50 ms/);
    expect(calls).toContain('reset');
  });

  test('a proposal whose receipt never comes is left for the next pass to look up, its co-signature kept', async () => {
    const { rail } = fakeRail();
    const kept: string[] = [];
    const e = await sepoliaReserveDriver(rail, proposeDeps({ wait: never, txWaitMs: 50 }), EXPECTED)
      .proposeMove(...proposeArgs(), undefined, { keep: async (s) => { kept.push(s); } }).catch((x) => x);
    expect(e).not.toBeInstanceOf(NotSent);
    expect(String(e.message)).toMatch(/no receipt after 50 ms/);
    expect(kept).toEqual(['0xcosig']);
  });

  test('the default is ten minutes; anything but a positive whole number of ms is refused', () => {
    expect(TX_WAIT_MS).toBe(600_000);
    expect(txWaitMsOf(undefined)).toBe(600_000);
    expect(txWaitMsOf('1000')).toBe(1000);
    for (const bad of ['soon', '0', '-5', '1.5', '']) expect(() => txWaitMsOf(bad)).toThrow(/RAILS_TX_WAIT_MS/);
  });
});

test('whether a vault\'s owner 0 is declared is read from the vault and the registry', async () => {
  const { rail } = fakeRail();
  const owner0 = ethers.Wallet.createRandom().address;
  const declared = new Set<string>();
  const asked: string[] = [];
  const deps = {
    ...plainDeps(),
    registry: { isCompromised: async (a: string) => { asked.push(`isCompromised ${a}`); return declared.has(a); } },
    vaultAt: (v: string) => ({ owner0: async () => { asked.push(`owner0 ${v}`); return owner0; } }),
  } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  await expect(d.serverKeyDeclared(vaultRow('0xA'))).resolves.toBe(false);
  declared.add(owner0);
  await expect(d.serverKeyDeclared(vaultRow('0xA'))).resolves.toBe(true);
  // Owner 0 never changes: read once per vault.
  expect(asked).toEqual(['owner0 0xA', `isCompromised ${owner0}`, `isCompromised ${owner0}`]);
});

test('whether a vault\'s owner 1 (the co-signer key) is declared is read from the vault and the registry', async () => {
  const { rail } = fakeRail();
  const owner0 = ethers.Wallet.createRandom().address;
  const owner1 = ethers.Wallet.createRandom().address;
  const declared = new Set<string>([owner0]);
  const asked: string[] = [];
  const deps = {
    ...plainDeps(),
    registry: { isCompromised: async (a: string) => { asked.push(`isCompromised ${a}`); return declared.has(a); } },
    vaultAt: (v: string) => ({
      owner0: async () => { asked.push(`owner0 ${v}`); return owner0; },
      owner1: async () => { asked.push(`owner1 ${v}`); return owner1; },
    }),
  } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  // Owner 0 declared is not owner 1 declared.
  await expect(d.cosignerKeyDeclared(vaultRow('0xA'))).resolves.toBe(false);
  declared.add(owner1);
  await expect(d.cosignerKeyDeclared(vaultRow('0xA'))).resolves.toBe(true);
  expect(asked).toEqual(['owner1 0xA', `isCompromised ${owner1}`, `isCompromised ${owner1}`]);
});

test('a destination is listed, declared, or no longer a destination', async () => {
  const { rail } = fakeRail();
  const reg = { declared: new Set<string>(), listed: new Set<string>(['0xHOT']) };
  const deps = { ...plainDeps(), registry: { isCompromised: async (a: string) => reg.declared.has(a), isDestination: async (a: string) => reg.listed.has(a) } } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  await expect(d.destinationState('0xHOT')).resolves.toBe('listed');
  await expect(d.destinationState('0xOTHER')).resolves.toBe('unlisted');
  reg.declared.add('0xHOT');
  await expect(d.destinationState('0xHOT')).resolves.toBe('declared');
});

test('a vault is listed while the registry holds it as a vault (kind 1), even before its delay has passed', async () => {
  const { rail } = fakeRail();
  const kinds = new Map<string, number>([['0xA', 1], ['0xH', 2]]);
  const deps = { ...plainDeps(), registry: { entries: async (a: string) => ({ kind: BigInt(kinds.get(a) ?? 0), activeAt: 9_999_999_999n }) } } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  await expect(d.vaultListed(vaultRow('0xA'))).resolves.toBe(true);
  // Declared or removed: the registry deletes the entry.
  kinds.delete('0xA');
  await expect(d.vaultListed(vaultRow('0xA'))).resolves.toBe(false);
  // Listed as something else is not listed as a vault.
  await expect(d.vaultListed(vaultRow('0xH'))).resolves.toBe(false);
});

describe('DE:L-3: an owner-0 key that does not parse never reaches an error message', () => {
  // Not hex, and with a trailing newline: ethers 6 echoes such a value in full in its own error.
  const BAD = `0x${'ab'.repeat(31)}zz\n`;
  const leaks = (text: string) => text.includes('abab');

  it('ethers itself would have printed it', () => {
    expect(() => new ethers.Wallet(BAD)).toThrow(/abab/);
  });

  it('proposeMove refuses it as NotSent with only the vault id, before the co-signer or the chain is asked', async () => {
    const { rail } = fakeRail();
    let asked = 0;
    const deps: SepoliaVaultDeps = {
      factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
      cosign: async () => { asked++; return { signature: '0x' }; },
      vaultAt: () => ({ transferId: async () => { asked++; return '0xid'; }, pending: async () => ({ readyAt: 0n }), propose: async () => { asked++; return {}; } }) as any,
    };
    const e = await sepoliaReserveDriver(rail, deps, EXPECTED).proposeMove(vaultRow(ethers.Wallet.createRandom().address), BAD,
      ethers.Wallet.createRandom().address, 1n, ethers.hexlify(ethers.randomBytes(32)), 'REFILL').catch((x) => x);
    expect(e).toBeInstanceOf(NotSent);
    expect(e.message).toBe('owner-0 key for vault v does not parse');
    expect(e.cause).toBeUndefined();
    expect(leaks(String(e.stack))).toBe(false);
    expect(asked).toBe(0);
  });

  it('the move the runner records keeps only that message', async () => {
    const { rail } = fakeRail();
    const deps: SepoliaVaultDeps = {
      factory: {} as any, registry: {} as any, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
      cosign: async () => ({ signature: '0x' }), vaultAt: () => ({}) as any,
    };
    const real = sepoliaReserveDriver(rail, deps, EXPECTED);
    // The real proposeMove; the registry and balances answered here.
    const d: ReserveDriver = {
      ...real, serverKeyDeclared: async () => false, cosignerKeyDeclared: async () => false, coldKeyDeclared: async () => false, vaultListed: async () => true,
      stampedKeys: async () => [EXPECTED.cosigner, EXPECTED.cold],
      destinationState: async () => 'listed', hotBalance: async () => 0n, inflowBalance: async () => 0n, vaultBalance: async () => 400_000_000_000n,
    };
    const moves: any[] = [];
    const logs: string[] = [];
    const store: ReserveStore = {
      vaults: async () => [{ id: 'v', address: ethers.Wallet.createRandom().address, status: 'ACTIVE', activeAt: new Date(0), replaces: null }],
      moves: async (_n, status) => moves.filter((m) => m.status === status),
      serverSecret: async () => BAD,
      addVault: async () => 'x', setVaultStatus: async () => {}, deleteVaultKeys: async () => {},
      addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
      setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id), patch); },
      owed: async () => 100_000_000_000n,
    };
    await reservesTick(d, store, DEFAULT_POLICY(1_000_000n), (m, x) => { logs.push(`${m} ${String(x ?? '')}`); }, new Date(86_400_000));
    expect(moves).toHaveLength(1);
    expect(moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', error: 'owner-0 key for vault v does not parse' }));
    expect(logs.some(leaks)).toBe(false);
  });
});

describe('cancelMove (DE:M-1): one healthy owner cancels a transfer that can never execute', () => {
  const move = (to: string) => ({ id: 'm', fromVault: 'v', toAddress: to, toVault: null, amount: 3n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: ethers.hexlify(ethers.randomBytes(32)), signed: null, unconfirmed: false });

  it('signs Cancel(id) in the vault\'s EIP-712 domain as owner 0, and the operator sends cancel(id, sig)', async () => {
    const { rail } = fakeRail();
    const owner0 = ethers.Wallet.createRandom();
    const vaultAddr = ethers.Wallet.createRandom().address;
    const m = move(ethers.Wallet.createRandom().address);
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [m.toAddress, m.amount, m.ref]));
    let sent: any[] = [];
    const deps = {
      factory: {}, registry: {}, cosign: async () => { throw new Error('the co-signer is never asked for a cancel'); }, newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
      vaultAt: () => ({ transferId: async () => id, cancel: async (...a: any[]) => { sent = a; return { hash: '0xc', wait: async () => ({ status: 1 }) }; } }),
    } as any;
    await expect(sepoliaReserveDriver(rail, deps, EXPECTED).cancelMove(vaultRow(vaultAddr), owner0.privateKey, m)).resolves.toBe('0xc');
    expect(sent[0]).toBe(id);
    const domain = { name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vaultAddr };
    expect(ethers.verifyTypedData(domain, { Cancel: [{ name: 'id', type: 'bytes32' }] }, { id }, sent[1])).toBe(owner0.address);
  });

  it('a cancel the chain refuses before broadcast is NotSent; one whose receipt never comes is not', async () => {
    const { rail } = fakeRail();
    const refused = { factory: {}, registry: {}, cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0),
      vaultAt: () => ({ transferId: async () => ethers.ZeroHash, cancel: async () => { throw Object.assign(new Error('execution reverted: SignerCompromised'), { code: 'CALL_EXCEPTION' }); } }) } as any;
    await expect(sepoliaReserveDriver(rail, refused, EXPECTED).cancelMove(vaultRow(ethers.Wallet.createRandom().address), ethers.Wallet.createRandom().privateKey, move('0xB'))).rejects.toBeInstanceOf(NotSent);
    const lost = { ...refused, txWaitMs: 5, vaultAt: () => ({ transferId: async () => ethers.ZeroHash, cancel: async () => ({ hash: '0xc', wait: () => new Promise(() => {}) }) }) };
    const e = await sepoliaReserveDriver(rail, lost, EXPECTED).cancelMove(vaultRow(ethers.Wallet.createRandom().address), ethers.Wallet.createRandom().privateKey, move('0xB')).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(NotSent);
  });
});

test('whether a vault\'s owner 2 (the cold key) is declared is read from the vault, once, and the registry (DE:L-2)', async () => {
  const { rail } = fakeRail();
  const owner2 = ethers.Wallet.createRandom().address;
  const declared = new Set<string>();
  const asked: string[] = [];
  const deps = {
    ...plainDeps(),
    registry: { isCompromised: async (a: string) => { asked.push(`isCompromised ${a}`); return declared.has(a); } },
    vaultAt: (v: string) => ({ owner2: async () => { asked.push(`owner2 ${v}`); return owner2; } }),
  } as any;
  const d = sepoliaReserveDriver(rail, deps, EXPECTED);
  await expect(d.coldKeyDeclared(vaultRow('0xA'))).resolves.toBe(false);
  declared.add(owner2);
  await expect(d.coldKeyDeclared(vaultRow('0xA'))).resolves.toBe(true);
  expect(asked).toEqual(['owner2 0xA', `isCompromised ${owner2}`, `isCompromised ${owner2}`]);
});

describe('the stamped pair (final review I-1)', () => {
  const created = (cosigner: string, cold: string, sent: string[]) => ({
    ...plainDeps(),
    factory: {
      cosigner: async () => cosigner, cold: async () => cold,
      create: async (o: string) => { sent.push(`create ${o}`); return { hash: '0xc', wait: async () => ({ status: 1, logs: [{ vault: '0xV', owner0: o }] }) }; },
      interface: { parseLog: (l: any) => ({ name: 'VaultCreated', args: { vault: l.vault, owner0: l.owner0, cosigner, cold, activeAt: 1n } }) },
    },
  }) as any;

  test('no vault is opened while the factory stamps a pair that is not SettlX\'s: nothing is sent', async () => {
    const { rail } = fakeRail();
    for (const [co, cold] of [['0xA', '0xB'], ['0xCO', '0xB'], ['0xA', '0xCOLD'], ['0xCOLD', '0xCO']]) {
      const sent: string[] = [];
      const e = await sepoliaReserveDriver(rail, created(co, cold, sent), EXPECTED).createVault().catch((x) => x);
      expect(e).toBeInstanceOf(ForeignStampedKeys);
      expect(e.message).toBe(`ethereum-sepolia: the factory stamps keys that are not SettlX's (${co}, ${cold}): the multisig changed the keys; `
        + 'no vault is opened until it stamps (0xCO, 0xCOLD) again (runbook §8, KeysChanged / keys)');
      expect(sent).toEqual([]);
    }
  });

  test('a vault is opened while the factory stamps SettlX\'s pair, the next pair during a replacement included', async () => {
    const { rail } = fakeRail();
    const next: ExpectedKeys = { ...EXPECTED, nextCosigner: '0xNEXT', nextCold: '0xNCOLD' };
    for (const [co, cold] of [['0xco', '0xcold'], ['0xNEXT', '0xCOLD'], ['0xNEXT', '0xNCOLD']]) {
      const sent: string[] = [];
      const v = await sepoliaReserveDriver(rail, created(co, cold, sent), next).createVault();
      expect(v.owners.slice(1)).toEqual([co, cold]);
      expect(sent).toHaveLength(1);
    }
  });

  test('stampedKeys reads owner 1 and owner 2 from the vault itself, once each, beside owner 0', async () => {
    const { rail } = fakeRail();
    const asked: string[] = [];
    const deps = {
      ...plainDeps(),
      vaultAt: (v: string) => ({
        owner1: async () => { asked.push(`owner1 ${v}`); return '0xO1'; },
        owner2: async () => { asked.push(`owner2 ${v}`); return '0xO2'; },
      }),
    } as any;
    const d = sepoliaReserveDriver(rail, deps, EXPECTED);
    expect(d.expectedKeys).toBe(EXPECTED);
    await expect(d.stampedKeys(vaultRow('0xA'))).resolves.toEqual(['0xO1', '0xO2']);
    await expect(d.stampedKeys(vaultRow('0xA'))).resolves.toEqual(['0xO1', '0xO2']);
    expect(asked).toEqual(['owner1 0xA', 'owner2 0xA']);
  });
});
