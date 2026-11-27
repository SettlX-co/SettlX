import { Keypair, Networks } from '@stellar/stellar-sdk';
import { MIRROR_UNITS, tokenUnits } from '@settlx/shared';

/**
 * What every function of rails/rail-of.ts says about a Stellar rail and an EVM rail. Written on the code before
 * the rail adapter (rail.ts) and kept as it was: the move to the adapter must not change a value.
 */

const STELLAR_ISSUER = Keypair.random().publicKey();
const SEPOLIA_ENV = {
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};
const STELLAR_ENV = {
  RAILS_STELLAR_SPONSOR_SECRET: Keypair.random().secret(),
  RAILS_STELLAR_TREASURY_SECRET: Keypair.random().secret(),
  RAILS_STELLAR_DEPOSIT_SEED: '77'.repeat(32),
  RAILS_STELLAR_ASSET_ISSUER: STELLAR_ISSUER,
  RAILS_STELLAR_FEE_ACCOUNT: Keypair.random().publicKey(),
};

describe('the rail-of facade, on a Stellar rail and an EVM rail', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const fresh = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k];
    Object.assign(process.env, SEPOLIA_ENV, STELLAR_ENV);
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    return mod;
  };

  it('describes each rail: label, testnet flag, explorer, kind, chain id and decimals', () => {
    const { railDescription } = fresh();
    expect(railDescription('stellar-testnet')).toEqual({
      network: 'stellar-testnet', kind: 'stellar', label: 'Stellar', testnet: true,
      explorerTx: 'https://stellar.expert/explorer/testnet/tx/{tx}',
    });
    expect(railDescription('ethereum-sepolia', 18)).toEqual({
      network: 'ethereum-sepolia', kind: 'evm', label: 'Ethereum Sepolia', testnet: true,
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', chainId: 11155111, decimals: 18,
    });
    expect(railDescription('ethereum-sepolia')).not.toHaveProperty('decimals');
    expect(() => railDescription('base-mainnet')).toThrow('base-mainnet is not a rail');
  });

  it('gives each rail its block time', () => {
    const { blockSecondsOf } = fresh();
    expect(blockSecondsOf('stellar-testnet')).toBe(5);
    expect(blockSecondsOf('ethereum-sepolia')).toBe(12);
  });

  it('finds each configured rail by its network, and throws naming one that is not configured', () => {
    const { railOf } = fresh();
    expect(railOf('stellar-testnet')).toMatchObject({ kind: 'stellar', network: 'stellar-testnet' });
    expect(railOf('ethereum-sepolia')).toMatchObject({ kind: 'evm', network: 'ethereum-sepolia' });
    expect(() => railOf('base-mainnet')).toThrow('this deployment has no base-mainnet rail');
  });

  it("gives each rail's origin: a hash of the Stellar passphrase, the chain id for an EVM chain", () => {
    const { originOf } = fresh();
    expect(originOf('stellar-testnet')).toBe(require('ethers').keccak256(require('ethers').toUtf8Bytes(`stellar:${Networks.TESTNET}`)));
    expect(originOf('ethereum-sepolia')).toBe('0x' + '0'.repeat(58) + 'aa36a7');
  });

  it('maps mirror amounts to the token: the identity on Stellar, the token decimals on an EVM chain', async () => {
    const { railOf, railUnitsOf } = fresh();
    const s = await railUnitsOf('stellar-testnet');
    expect(s.decimals).toBe(MIRROR_UNITS.decimals);
    expect([s.toToken(1_234_567n), s.toMirror(1_234_567n)]).toEqual([1_234_567n, 1_234_567n]);
    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(18));
    const u = await railUnitsOf('ethereum-sepolia');
    expect(u.decimals).toBe(18);
    expect(u.toToken(1_500_000n)).toBe(1_500_000_000_000_000_000n);
    expect(u.toMirror(2_000_000_000_000_000_000n)).toBe(2_000_000n);
  });

  it('reads the hot balance in mirror units: the Stellar treasury, or the EVM payout contract float', async () => {
    const { railOf, hotBalanceOf } = fresh();
    const stellar = railOf('stellar-testnet').rail as any;
    let asked = '';
    stellar.horizon = {
      loadAccount: async (a: string) => {
        asked = a;
        return { balances: [{ asset_code: 'USDC', asset_issuer: STELLAR_ISSUER, balance: '12.3456789' }] };
      },
    };
    expect(await hotBalanceOf('stellar-testnet', 6)).toBe(12_345_678n);
    expect(asked).toBe(stellar.treasury.publicKey());

    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(18));
    evm.token = { balanceOf: async () => 5_000_000_000_000_000_000n };
    evm.payout = { getAddress: async () => '0x' + '33'.repeat(20) };
    expect(await hotBalanceOf('ethereum-sepolia', 6)).toBe(5_000_000n);
  });

  it('caps one payment on an EVM chain by the payout contract, and not at all on Stellar', async () => {
    const { railOf, maxPerWithdrawalOf } = fresh();
    expect(await maxPerWithdrawalOf('stellar-testnet')).toBeNull();
    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(18));
    evm.payout = { maxPayout: async () => 250_000_000_000_000_000_000n };
    expect(await maxPerWithdrawalOf('ethereum-sepolia')).toBe(250_000_000n);
  });
});

describe('the rail adapters behind it', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const fresh = (withStellar = true) => {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k];
    Object.assign(process.env, SEPOLIA_ENV, withStellar ? STELLAR_ENV : {});
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    return mod;
  };
  const GOOD_G = Keypair.random().publicKey();
  const GOOD_0X = '0x' + 'ab'.repeat(20);

  it('lists the rails this deployment runs, the EVM chains first and Stellar last, and none it does not', () => {
    const all = fresh();
    expect(all.availableRailAdapters().map((a) => a.network)).toEqual(['ethereum-sepolia', 'stellar-testnet']);
    expect(all.runningNetworks()).toEqual(['ethereum-sepolia', 'stellar-testnet']);
    const evmOnly = fresh(false);
    expect(evmOnly.availableRailAdapters().map((a) => a.network)).toEqual(['ethereum-sepolia']);
    expect(() => evmOnly.railFor('stellar-testnet')).toThrow('this deployment has no stellar-testnet rail');
    // What a rail says of itself needs no configuration.
    expect(evmOnly.knownRail('stellar-testnet')?.label()).toBe('Stellar');
    expect(evmOnly.knownRail('base-mainnet')).toBeUndefined();
  });

  it('names the kind, the label, the asset and the explorer of each rail', () => {
    const { railFor } = fresh();
    const s = railFor('stellar-testnet');
    const e = railFor('ethereum-sepolia');
    expect([s.kind, s.label(), s.testnet(), s.assetCode(), s.blockSeconds()]).toEqual(['stellar', 'Stellar', true, 'USDC', 5]);
    expect(s.explorerTx()).toBe('https://stellar.expert/explorer/testnet/tx/{tx}');
    expect([e.kind, e.label(), e.testnet(), e.assetCode(), e.blockSeconds()]).toEqual(['evm', 'Ethereum Sepolia', true, 'USDC', 12]);
    expect(e.explorerTx()).toBe('https://sepolia.etherscan.io/tx/{tx}');
  });

  it("accepts a destination only in its own rail's format, with the refusals the app has always given", () => {
    const { railFor } = fresh();
    const s = railFor('stellar-testnet');
    const e = railFor('ethereum-sepolia');
    expect(s.validateDestination(GOOD_G)).toBeNull();
    expect(s.validateDestination(GOOD_0X)).toBe('the destination must be a Stellar account (G...)');
    expect(s.validateDestination('G' + 'A'.repeat(54))).toBe('the destination must be a Stellar account (G...)');
    expect(e.validateDestination(GOOD_0X)).toBeNull();
    expect(e.validateDestination(GOOD_G)).toBe('the destination must be an Ethereum address (0x...)');
    expect(e.validateDestination('0x1234')).toBe('the destination must be an Ethereum address (0x...)');
  });

  it('tells a payout error that cannot clear from one that can, per kind', () => {
    const { railFor } = fresh();
    const s = railFor('stellar-testnet');
    const e = railFor('ethereum-sepolia');
    for (const m of ['tx_failed: op_no_trust', 'op_no_destination', 'op_line_full', 'op_not_authorized', 'Invalid Address', 'bad address']) {
      expect([m, s.permanentPayoutError(m)]).toEqual([m, true]);
    }
    for (const m of ['execution reverted: DeclaredCompromised', 'NotADestination()', 'invalid address', 'Bad Address']) {
      expect([m, e.permanentPayoutError(m)]).toEqual([m, true]);
    }
    for (const m of ['timeout', 'status code 500', 'tx_insufficient_fee', 'nonce too low']) {
      expect([m, s.permanentPayoutError(m), e.permanentPayoutError(m)]).toEqual([m, false, false]);
    }
  });

  it('prepares a Stellar withdrawal only to an account that trusts the asset, with a memo and no nonce', async () => {
    const { railFor, railOf } = fresh();
    const stellar = railOf('stellar-testnet').rail as any;
    stellar.horizon = { loadAccount: async () => ({ balances: [] }) };
    expect(await railFor('stellar-testnet').prepareWithdrawal(GOOD_G, 5n))
      .toBe('that Stellar account does not exist or does not accept USDC from this issuer');
    stellar.horizon = { loadAccount: async () => ({ balances: [{ asset_code: 'USDC', asset_issuer: STELLAR_ISSUER }] }) };
    const ok = await railFor('stellar-testnet').prepareWithdrawal(GOOD_G, 5n) as { redemptionRef: string; payoutNonce: string | null };
    expect(ok.redemptionRef).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ok.payoutNonce).toBeNull();
  });

  it("prepares an EVM withdrawal under the reference the payout contract derives, and a public payout under the collection's nonce", async () => {
    const { railFor, railOf } = fresh();
    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(18));
    const calls: unknown[][] = [];
    evm.payout = { redemptionRef: async (...a: unknown[]) => { calls.push(a); return '0x' + 'cd'.repeat(32); } };
    const w = await railFor('ethereum-sepolia').prepareWithdrawal(GOOD_0X, 2_000_000n) as { redemptionRef: string; payoutNonce: string };
    expect(w.redemptionRef).toBe('0x' + 'cd'.repeat(32));
    expect(BigInt(w.payoutNonce)).toBeLessThan(2n ** 64n);
    expect(calls[0]).toEqual([GOOD_0X, 2_000_000_000_000_000_000n, BigInt(w.payoutNonce)]);
    expect(await railFor('ethereum-sepolia').publicRedemption(GOOD_0X, 3_000_000n, 'unused', 77n))
      .toEqual({ redemptionRef: '0x' + 'cd'.repeat(32), payoutNonce: '77' });
    expect(calls[1]).toEqual([GOOD_0X, 3_000_000_000_000_000_000n, 77n]);
    expect(await railFor('stellar-testnet').publicRedemption(GOOD_G, 3_000_000n, '0xseed', 77n))
      .toEqual({ redemptionRef: '0xseed', payoutNonce: null });
  });

  it('finds the payment that already settled a withdrawal: by memo on Stellar, by paid(ref) on an EVM chain', async () => {
    const { railFor, railOf } = fresh();
    const ref = '0x' + 'ee'.repeat(32);
    const stellar = railOf('stellar-testnet').rail as any;
    const account = stellar.treasury.publicKey();
    const memo = Buffer.from('ee'.repeat(32), 'hex').toString('base64');
    stellar.horizon = {
      transactions: () => ({ forAccount: (a: string) => ({ order: () => ({ limit: () => ({ call: async () => ({
        records: a === account ? [{ memo_type: 'hash', memo, source_account: account, hash: 'TXHASH' }] : [],
      }) }) }) }) }),
    };
    const q = { destination: GOOD_G, gross: 1n, redemptionRef: ref, payoutNonce: null };
    expect(await railFor('stellar-testnet').findPayment(q)).toBe('TXHASH');
    expect(await railFor('stellar-testnet').findPayment({ ...q, redemptionRef: '0x' + 'ff'.repeat(32) })).toBeNull();

    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(6));
    let paid = true;
    evm.payout = { redemptionRef: async () => ref, paid: async (r: string) => paid && r === ref };
    const eq = { destination: GOOD_0X, gross: 1n, redemptionRef: ref, payoutNonce: '5' };
    expect(await railFor('ethereum-sepolia').findPayment(eq)).toBe(`paid:${ref}`);
    paid = false;
    expect(await railFor('ethereum-sepolia').findPayment(eq)).toBeNull();
  });

  it('makes a deposit address: a funded Stellar account, or a reference for the deposit contract, each under its origin', async () => {
    const { railFor, railOf, originOf } = fresh();
    const stellar = railOf('stellar-testnet').rail as any;
    stellar.horizon = { loadAccount: async () => ({ balances: [{ asset_code: 'USDC', asset_issuer: STELLAR_ISSUER }] }) };
    const s = await railFor('stellar-testnet').openDeposit('dep-1');
    expect(s.account).toMatch(/^G[A-Z2-7]{55}$/);
    expect(s.origin).toBe(originOf('stellar-testnet'));
    expect(await railFor('stellar-testnet').openDeposit('dep-1')).toEqual(s);
    const e = await railFor('ethereum-sepolia').openDeposit('dep-1');
    expect(e.account).toMatch(/^0x[0-9a-f]{64}$/);
    expect(e.origin).toBe(originOf('ethereum-sepolia'));
  });
});

describe('what the app shows about each rail, from its adapter', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('gives the same fields and values describeRail gave: Stellar asset and issuer, EVM token, escrow and test token', async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k];
    Object.assign(process.env, SEPOLIA_ENV, STELLAR_ENV, { RAILS_STELLAR_ISSUER_SECRET: Keypair.random().secret(), RAILS_SEPOLIA_TEST_TOKEN: '1' });
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    const { railFor, railOf } = mod;
    expect(await railFor('stellar-testnet').view(true)).toEqual({
      network: 'stellar-testnet', kind: 'stellar', label: 'Stellar', testnet: true,
      explorerTx: 'https://stellar.expert/explorer/testnet/tx/{tx}',
      asset: { code: 'USDC', issuer: STELLAR_ISSUER }, devnet: true,
    });
    expect((await railFor('stellar-testnet').view(false)).devnet).toBe(false);
    const evm = railOf('ethereum-sepolia').rail as any;
    evm.units = Promise.resolve(tokenUnits(6));
    evm.token = { getAddress: async () => '0xTOKEN' };
    evm.escrow = { getAddress: async () => '0xESCROW' };
    expect(await railFor('ethereum-sepolia').view(true)).toEqual({
      network: 'ethereum-sepolia', kind: 'evm', label: 'Ethereum Sepolia', testnet: true,
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', chainId: 11155111, decimals: 6,
      asset: { code: 'USDC', token: '0xTOKEN' }, escrow: '0xESCROW', devnet: true, testToken: true,
    });
    evm.units = Promise.reject(new Error('rpc down'));
    expect(await railFor('ethereum-sepolia').view(true)).not.toHaveProperty('decimals');
  });
});

describe('a rail that is in the registry but not configured, and one that is not a rail', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const bare = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k];
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    return mod;
  };

  it('still reads its block time and description from the registry, and the facades that need the rail name it', () => {
    const { blockSecondsOf, railDescription, railFor, railOf } = bare();
    expect(blockSecondsOf('base-sepolia')).toBe(2);
    expect(railDescription('base-sepolia', 6)).toMatchObject({
      network: 'base-sepolia', kind: 'evm', label: 'Base Sepolia', testnet: true, chainId: 84532, decimals: 6,
    });
    expect(() => railFor('base-sepolia')).toThrow('this deployment has no base-sepolia rail');
    expect(() => railOf('base-sepolia')).toThrow('this deployment has no base-sepolia rail');
  });

  it('is not a rail when no kind answers to the network', () => {
    const { railDescription, railOf } = bare();
    expect(() => railDescription('dogecoin-mainnet')).toThrow('dogecoin-mainnet is not a rail');
    expect(() => railOf('dogecoin-mainnet')).toThrow('this deployment has no dogecoin-mainnet rail');
  });

  it('refuses a registered kind that has no typed reference, naming the network, instead of treating it as EVM', () => {
    const { railOf, registerRail } = bare();
    registerRail({ kind: 'bitcoin', network: 'bitcoin-testnet' } as any);
    expect(() => railOf('bitcoin-testnet')).toThrow('bitcoin-testnet is a bitcoin rail, which has no typed rail reference');
  });
});

describe('the withdrawal runner asks the rail what a permanent payout error is', () => {
  const { runWithdrawals } = require('./withdrawals') as typeof import('./withdrawals');
  const run = async (message: string, permanentError?: (m: string) => boolean) => {
    const row: any = {
      id: 'w1', status: 'BURNED', holder: '0xH', destination: 'D', gross: 1n, net: 1n, fee: 0n, redemptionRef: '0xr',
      permitDeadline: 0n, permitSignature: '0xs', attempts: 0,
    };
    const patches: any[] = [];
    await runWithdrawals({
      pending: async () => [row], burn: async () => ({ txHash: null }), treasuryBalance: async () => 10n,
      pay: async () => { throw new Error(message); }, update: async (_id: string, p: any) => { patches.push(p); },
      ...(permanentError ? { permanentError } : {}),
    });
    return patches[0].status as string | undefined;
  };

  it('is stuck at once on the error the rail names, and keeps retrying on one only another kind would call permanent', async () => {
    const stellar = (m: string) => /op_no_trust/.test(m);
    expect(await run('op_no_trust', stellar)).toBe('STUCK');
    expect(await run('NotADestination', stellar)).toBeUndefined();
    // Without a rail's own answer, the union of both kinds' errors decides, as before.
    expect(await run('NotADestination')).toBe('STUCK');
  });
});
