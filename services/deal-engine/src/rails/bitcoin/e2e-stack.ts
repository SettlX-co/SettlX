import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';

/**
 * The local stack of rails/e2e-bitcoin.ts, all of it on this machine:
 *
 *   bitcoind on regtest and an Esplora API on it    Docker, e2e/bitcoin-regtest.compose.yml, kept between runs
 *   the SecureX stand-in                            a Hardhat node with the contracts, kept between runs
 *   a stand-in for Ethereum Sepolia                 a Hardhat node with the rail's contracts, one per run: the USD
 *                                                   rail that must go on while Bitcoin does whatever it does
 *   the engine                                      this working copy, `src/server.ts`, one per run, on a database of
 *                                                   its own, its keys drawn for the run
 *
 * Nothing here imports the engine: it reads its environment when it is loaded, and that is written by this module.
 * Only node, ethers and the files below.
 */

const ENGINE = resolve(__dirname, '../../..');
const REPO = resolve(ENGINE, '../..');
const COMPOSE = join(ENGINE, 'e2e', 'bitcoin-regtest.compose.yml');
/** Where the run writes: generated secrets, logs. Outside the repository unless told otherwise. */
export const WORK = resolve(process.env.E2E_BTC_DIR ?? join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'settlx-btc-e2e'));
/** The contracts repository, compiled (`npx hardhat compile`): its artifacts and its Hardhat. */
const CONTRACTS = resolve(process.env.PRIVATE_BLOCKCHAIN_DIR ?? join(REPO, '..', 'private blockchain'));

const port = (name: string, d: number) => Number(process.env[name] ?? d);
export const PORTS = {
  bitcoind: port('BTC_REGTEST_RPC_PORT', 4711),
  esplora: port('BTC_REGTEST_ESPLORA_PORT', 4712),
  /** What the engine is given as its explorer: the Esplora API behind a door this script can close (Door). */
  door: port('E2E_BTC_DOOR_PORT', 4713),
  securex: port('E2E_SECUREX_PORT', 8701),
  origin: port('E2E_ORIGIN_PORT', 8702),
  engine: port('E2E_ENGINE_PORT', 4701),
};
export const SECUREX_CHAIN_ID = 90211;
/** Ethereum Sepolia's id, on a local node: the registry knows its rails by it. */
const ORIGIN_CHAIN_ID = 11155111;
/** A public development key, Besu's: the SecureX stand-in's deployer and relay. Never of value. */
const BESU_DEV_KEY = '0x8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63';
const NODE_CONTAINER = 'settlx-btc-regtest-node';
export const ESPLORA_CONTAINER = 'settlx-btc-regtest-esplora';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Every wait below is multiplied by this: 1, or more on a machine that is busy with something else. */
const PATIENCE = Math.max(1, Number(process.env.E2E_PATIENCE ?? 1) || 1);

/** Poll `fn` until it answers something truthy; a throw counts as not yet. Past `ms`, a throw that says what was awaited. */
export async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, wait = 60_000, every = 250): Promise<T> {
  const ms = wait * PATIENCE;
  const end = Date.now() + ms;
  let last = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      last = '';
    } catch (e) { last = String((e as Error)?.message ?? e); }
    if (Date.now() > end) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}${last ? ` (last: ${last})` : ''}`);
    await sleep(every);
  }
}

// ---------------------------------------------------------------------------
// Bitcoin

function rpcPassword(): string {
  const file = join(WORK, 'regtest.env');
  if (!existsSync(file)) {
    mkdirSync(WORK, { recursive: true });
    writeFileSync(file, `BTC_REGTEST_RPC_PASSWORD=${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
  }
  const m = /^BTC_REGTEST_RPC_PASSWORD=(\S+)$/m.exec(readFileSync(file, 'utf8'));
  if (!m) throw new Error(`${file} has no BTC_REGTEST_RPC_PASSWORD`);
  return m[1];
}

export async function btc<T = any>(method: string, params: unknown[] = [], wallet?: string): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${PORTS.bitcoind}/${wallet ? `wallet/${wallet}` : ''}`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`settlx:${rpcPassword()}`).toString('base64')}` },
    body: JSON.stringify({ id: 1, method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json() as { result: T; error: { message: string } | null };
  if (body.error) throw new Error(`bitcoind ${method}: ${body.error.message}`);
  return body.result;
}

/** The wallet that plays every depositor, and the payees' own wallets are addresses of it. */
export const PAYER = 'e2e-payer';
/** Bitcoin Core answers amounts as decimals of 8 places: exact satoshis once rounded. */
export const toSats = (v: number | string): bigint => BigInt(Math.round(Number(v) * 1e8));
export const toBtc = (sats: bigint): string => ethers.formatUnits(sats, 8);

export async function esplora(path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${PORTS.esplora}${path}`, { signal: AbortSignal.timeout(10_000) });
  return { status: res.status, body: await res.text() };
}

/** The explorer has indexed the node's best block, and every transaction of its mempool. */
export async function explorerCaughtUp(): Promise<void> {
  await until('the explorer to catch up with the node', async () => {
    const best = await btc<string>('getbestblockhash');
    if ((await esplora('/blocks/tip/hash')).body.trim() !== best) return false;
    for (const txid of (await btc<string[]>('getrawmempool')).slice(0, 50)) if ((await esplora(`/tx/${txid}`)).status !== 200) return false;
    return true;
  }, 90_000);
}

/** Mine `n` blocks with what the mempool holds, and wait for the explorer to show them. */
export async function mine(n = 1): Promise<string[]> {
  const to = await btc<string>('getnewaddress', [], PAYER);
  const hashes = await btc<string[]>('generatetoaddress', [n, to]);
  await explorerCaughtUp();
  return hashes;
}

/**
 * A reorg: `block` and all above it invalidated, `n` blocks in their place, the first holding only `txs` (raw), the
 * others nothing; what the lost blocks held goes back to the mempool. The explorer is frozen for the instant of it:
 * mempool/electrs v3.2.0 dies on an assertion if it looks while the node's chain is shorter than the one it knows
 * (new_index/schema.rs:330), which a real reorg, whose new chain is longer when it is adopted, never shows it.
 */
export async function replaceFrom(block: string, n: number, txs: string[] = []): Promise<void> {
  const to = await btc<string>('getnewaddress', [], PAYER);
  pauseEsplora();
  try {
    const lost = (await btc<number>('getblockcount')) - (await btc<{ height: number }>('getblock', [block])).height + 1;
    if (n <= lost) throw new Error(`${n} blocks do not outweigh the ${lost} they replace`);
    await btc('invalidateblock', [block]);
    for (let i = 0; i < n; i++) await btc('generateblock', [to, i === 0 ? txs : []]);
  } finally { unpauseEsplora(); }
  await explorerCaughtUp();
}

/** What an address holds in the node's own UTXO set (not the explorer's word). */
export async function satsAt(address: string): Promise<bigint> {
  const r = await btc<{ success: boolean; total_amount: number }>('scantxoutset', ['start', [`addr(${address})`]]);
  if (!r.success) throw new Error('scantxoutset did not finish');
  return toSats(r.total_amount);
}

const estimates = async () => JSON.parse((await esplora('/fee-estimates')).body) as Record<string, number>;

/**
 * The rail refuses to quote or pay without a fee estimate, and a new regtest chain has none: Bitcoin Core estimates
 * from transactions it saw enter the mempool and get mined. So some are: a few a block, at 2 to 4 sat/vB, over enough
 * blocks for an estimate of a few blocks' target.
 */
async function feeHistory(): Promise<void> {
  if (Object.keys(await estimates()).length) return;
  console.log('  regtest has no fee history: mining some');
  const outputs: Record<string, number> = {};
  for (let i = 0; i < 150; i++) outputs[await btc<string>('getnewaddress', [], PAYER)] = 0.01;
  await btc('sendmany', ['', outputs], PAYER);
  await mine(1);
  for (let b = 0; b < 14; b++) {
    const coins = (await btc<any[]>('listunspent', [1, 9_999_999, [], true, { minimumAmount: 0.005, maximumAmount: 0.01 }], PAYER)).slice(0, 10);
    for (const [i, c] of coins.entries()) {
      const to = await btc<string>('getnewaddress', [], PAYER);
      await btc('send', [{ [to]: c.amount }, null, 'unset', 2 + (i % 3), { inputs: [{ txid: c.txid, vout: c.vout }], subtract_fee_from_outputs: [0] }], PAYER);
    }
    await btc('generatetoaddress', [1, await btc<string>('getnewaddress', [], PAYER)]);
  }
  await explorerCaughtUp();
  // The explorer keeps its answer for a minute.
  await until('the explorer to give a fee estimate', async () => Object.keys(await estimates()).length > 0, 120_000, 1_000);
}

function docker(args: string[], opts: { timeout?: number; env?: Record<string, string> } = {}): string {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: opts.timeout ?? 120_000, env: { ...process.env, ...opts.env } });
  if (r.status !== 0) throw new Error(`docker ${args.join(' ')}: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.trim();
}
const composeEnv = () => ({
  BTC_REGTEST_RPC_PASSWORD: rpcPassword(), BTC_REGTEST_RPC_PORT: String(PORTS.bitcoind), BTC_REGTEST_ESPLORA_PORT: String(PORTS.esplora),
});
export const pauseEsplora = () => docker(['pause', ESPLORA_CONTAINER]);
export const unpauseEsplora = () => docker(['unpause', ESPLORA_CONTAINER]);

async function bitcoinUp(): Promise<void> {
  const state = (name: string) => spawnSync('docker', ['inspect', '-f', '{{.State.Status}}', name], { encoding: 'utf8' }).stdout.trim();
  // A run that died with the explorer stopped left it paused.
  if (state(ESPLORA_CONTAINER) === 'paused') unpauseEsplora();
  if (state(NODE_CONTAINER) !== 'running' || state(ESPLORA_CONTAINER) !== 'running') {
    console.log('  starting bitcoind and the Esplora API (creating them can take minutes on a slow Docker disk)');
    docker(['compose', '-f', COMPOSE, 'up', '-d'], { timeout: 15 * 60_000, env: composeEnv() });
  }
  await until('bitcoind', () => btc('getblockchaininfo'), 120_000);
  if (!(await btc<string[]>('listwallets')).includes(PAYER)) {
    await btc('loadwallet', [PAYER]).catch(() => btc('createwallet', [PAYER]));
  }
  const to = await btc<string>('getnewaddress', [], PAYER);
  // The explorer indexes nothing until the node has a recent block; a coinbase is spendable 100 blocks on.
  await btc('generatetoaddress', [1, to]);
  if (toSats(await btc<number>('getbalance', [], PAYER)) < 100_000_000n) await btc('generatetoaddress', [110, to]);
  await explorerCaughtUp();
  await feeHistory();
}

// ---------------------------------------------------------------------------
// The door: the explorer as the engine reaches it

type Verdict = 'pass' | 'drop';
/**
 * A pass-through in front of the Esplora API. A scenario can hold one request (the engine is then provably at that
 * point, and can be killed there) and let it go or drop it unanswered, or shut the door, which refuses connections as
 * a stopped explorer does. It never changes a request or an answer.
 */
export class Door {
  private server: Server | null = null;
  private trap: { match: (method: string, path: string) => boolean; caught: () => void; verdict: Promise<Verdict> } | null = null;
  /** A trap not sprung yet is taken back. */
  release(): void { this.trap = null; }
  /** Every request the engine made, oldest first. */
  readonly seen: { method: string; path: string; at: number }[] = [];
  /** The bodies of the broadcasts that were let through. */
  readonly broadcast: string[] = [];

  async open(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((ok, no) => { server.once('error', no); server.listen(PORTS.door, '127.0.0.1', () => ok()); });
    this.server = server;
  }

  async shut(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((ok) => s.close(() => ok()));
  }

  /** Hold the next request that matches: `caught` resolves once it is held, `end` says what becomes of it. */
  hold(match: (method: string, path: string) => boolean): { caught: Promise<void>; end: (v: Verdict) => void } {
    let end!: (v: Verdict) => void;
    let caught!: () => void;
    const verdict = new Promise<Verdict>((r) => { end = r; });
    const p = new Promise<void>((r) => { caught = r; });
    this.trap = { match, caught, verdict };
    return { caught: p, end };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    this.seen.push({ method, path, at: Date.now() });
    const chunks: Buffer[] = [];
    try { for await (const c of req) chunks.push(c as Buffer); } catch { return; }
    const body = Buffer.concat(chunks);
    if (this.trap?.match(method, path)) {
      const t = this.trap;
      this.trap = null;
      t.caught();
      if (await t.verdict === 'drop') { req.socket.destroy(); return; }
    }
    if (method === 'POST' && path === '/tx') this.broadcast.push(body.toString());
    const up = request({ host: '127.0.0.1', port: PORTS.esplora, method, path, headers: { ...req.headers, host: `127.0.0.1:${PORTS.esplora}` } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    up.end(body);
  }
}

// ---------------------------------------------------------------------------
// The two EVM chains

async function rpc<T = any>(p: number, method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(5_000),
  });
  const j = await res.json() as { result: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function hardhatNode(p: number, chainId: number, log: string, keep: boolean): Promise<ChildProcess> {
  const cli = join(CONTRACTS, 'node_modules', 'hardhat', 'internal', 'cli', 'bootstrap.js');
  if (!existsSync(cli)) throw new Error(`no Hardhat in ${CONTRACTS}: set PRIVATE_BLOCKCHAIN_DIR to the contracts repository, installed and compiled`);
  const out = createWriteStream(log);
  await new Promise((r) => out.once('open', r));
  const child = spawn(process.execPath, [cli, 'node', '--hostname', '127.0.0.1', '--port', String(p)], {
    cwd: CONTRACTS, env: { ...process.env, ORIGIN_CHAIN_ID: String(chainId) }, stdio: ['ignore', out, out], detached: keep,
  });
  if (keep) child.unref();
  await until(`the node on port ${p}`, async () => Number(await rpc(p, 'eth_chainId')) === chainId, 90_000);
  // Gas-free, as SecureX is: a zero base fee stays zero while blocks are nearly empty.
  await rpc(p, 'hardhat_setNextBlockBaseFeePerGas', ['0x0']);
  return child;
}

const FREE = { gasPrice: 0 } as const;
async function deployer(p: number, chainId: number, key: string) {
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${p}`, chainId, { staticNetwork: true });
  const me = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const address = await me.getAddress();
  const artifact = (path: string) => JSON.parse(readFileSync(join(CONTRACTS, 'artifacts', 'contracts', path), 'utf8'));
  const at = (path: string, where: string) => new ethers.Contract(where, artifact(path).abi, me);
  const make = async (path: string, ...args: unknown[]) => {
    const a = artifact(path);
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, me).deploy(...args, FREE);
    await c.waitForDeployment();
    return new ethers.Contract(await c.getAddress(), a.abi, me);
  };
  const grant = async (c: ethers.Contract, role: string, to: string) => { await (await c.grantRole(await c[role](), to, FREE)).wait(); };
  return { address, at, make, grant };
}

export interface SecurexAddresses { token: string; escrow: string; issuer: string }

/** The SecureX stand-in: the one already running (its addresses in E2E_SECUREX_ADDRESSES), or one of our own, kept. */
async function securexUp(): Promise<SecurexAddresses> {
  const file = process.env.E2E_SECUREX_ADDRESSES ?? join(WORK, 'securex.json');
  const running = await rpc<string>(PORTS.securex, 'eth_chainId').then(Number, () => null);
  if (running !== null) {
    if (running !== SECUREX_CHAIN_ID) throw new Error(`port ${PORTS.securex} is chain ${running}, not the SecureX stand-in (${SECUREX_CHAIN_ID})`);
    if (!existsSync(file)) throw new Error(`a SecureX stand-in runs on port ${PORTS.securex} but ${file} does not say where its contracts are`);
    const a = JSON.parse(readFileSync(file, 'utf8')) as SecurexAddresses;
    if (await rpc(PORTS.securex, 'eth_getCode', [a.escrow, 'latest']) === '0x') throw new Error(`no escrow at ${a.escrow} on port ${PORTS.securex}`);
    await grantRelay(a);
    return a;
  }
  console.log('  starting the SecureX stand-in');
  mkdirSync(WORK, { recursive: true });
  await hardhatNode(PORTS.securex, SECUREX_CHAIN_ID, join(WORK, 'securex.log'), true);
  const d = await deployer(PORTS.securex, SECUREX_CHAIN_ID, BESU_DEV_KEY);
  const token = await d.make('MirrorToken.sol/MirrorToken.json', 'Mirror USDC', 'mUSDC', 6, d.address);
  const escrow = await d.make('DealEscrow.sol/DealEscrow.json', d.address, 86_400);
  const issuer = await d.make('Issuer.sol/Issuer.json', d.address);
  await d.grant(token, 'MINTER_ROLE', await issuer.getAddress());
  const a = { token: await token.getAddress(), escrow: await escrow.getAddress(), issuer: await issuer.getAddress() };
  writeFileSync(file, JSON.stringify(a, null, 2));
  await grantRelay(a);
  return a;
}

/** The relay creates deals and mints: the two roles deploy-devnet.ts grants it and the bare deploy.ts does not. */
async function grantRelay(a: SecurexAddresses): Promise<void> {
  const d = await deployer(PORTS.securex, SECUREX_CHAIN_ID, BESU_DEV_KEY);
  for (const [name, at, role] of [['DealEscrow', a.escrow, 'REGISTRAR_ROLE'], ['Issuer', a.issuer, 'ISSUER_ROLE']] as const) {
    const c = d.at(`${name}.sol/${name}.json`, at);
    if (!(await c.hasRole(await c[role](), d.address))) await d.grant(c, role, d.address);
  }
}

/**
 * The ML-DSA-65 verifier registered on the stand-in's escrow (scheme 2), deployed and registered the first time by the
 * contracts repository's own script; what a hybrid deal needs. The script's record is moved here: that repository keeps
 * the records of real deployments.
 */
export async function pqVerifier(escrow: string): Promise<string> {
  const d = await deployer(PORTS.securex, SECUREX_CHAIN_ID, BESU_DEV_KEY);
  const c = d.at('DealEscrow.sol/DealEscrow.json', escrow);
  const there = String(await c.pqVerifier(2));
  if (there !== ethers.ZeroAddress) return there;
  const record = join(CONTRACTS, `pq-verifiers-${SECUREX_CHAIN_ID}.json`);
  if (!existsSync(record)) {
    const cli = join(CONTRACTS, 'node_modules', 'hardhat', 'internal', 'cli', 'bootstrap.js');
    const r = spawnSync(process.execPath, [cli, 'run', '--no-compile', 'scripts/deploy-pq-verifiers.ts', '--network', 'besu'], {
      cwd: CONTRACTS, env: { ...process.env, BESU_RPC: `http://127.0.0.1:${PORTS.securex}` }, encoding: 'utf8', timeout: 180_000,
    });
    if (r.status !== 0) throw new Error(`deploy-pq-verifiers: ${r.error?.message ?? `${r.stdout}\n${r.stderr}`.trim().slice(-1_500)}`);
  }
  const { mlDsa65 } = JSON.parse(readFileSync(record, 'utf8')) as { mlDsa65: string };
  renameSync(record, join(WORK, `pq-verifiers-${Date.now()}.json`));
  await (await c.registerPqScheme(2, mlDsa65, FREE)).wait();
  return mlDsa65;
}

/** The stand-in for Ethereum Sepolia and its rail's contracts, no vaults; and a wallet of a buyer's with test tokens. */
async function originUp(operator: ethers.Wallet) {
  if (await rpc(PORTS.origin, 'eth_chainId').then(() => true, () => false)) throw new Error(`port ${PORTS.origin} is taken: stop what runs there, or set E2E_ORIGIN_PORT`);
  const node = await hardhatNode(PORTS.origin, ORIGIN_CHAIN_ID, join(WORK, 'origin.log'), false);
  // A new deployer each run: a deposit's reference is made of the contract's address, and the SecureX node, kept between
  // runs, would take the first deposit of a second run for the first run's and mint nothing.
  const key = ethers.hexlify(randomBytes(32));
  for (const a of [operator.address, new ethers.Wallet(key).address]) await rpc(PORTS.origin, 'hardhat_setBalance', [a, '0x3635C9ADC5DEA00000']);
  const d = await deployer(PORTS.origin, ORIGIN_CHAIN_ID, key);
  const token = await d.make('MirrorToken.sol/MirrorToken.json', 'USD Coin (test)', 'USDC', 6, d.address);
  await d.grant(token, 'MINTER_ROLE', d.address);
  const fees = await d.make('origin/FeeVault.sol/FeeVault.json', d.address);
  const payout = await d.make('origin/RedemptionPayout.sol/RedemptionPayout.json', await token.getAddress(), await fees.getAddress(), 20, 25_000_000_000n, d.address);
  const escrow = await d.make('origin/DepositEscrow.sol/DepositEscrow.json', await token.getAddress(), await payout.getAddress(), await fees.getAddress(), 20, d.address);
  await d.grant(escrow, 'SWEEPER_ROLE', operator.address);
  await d.grant(payout, 'PAYER_ROLE', operator.address);
  return {
    node,
    env: {
      RAILS_SEPOLIA_KEY: operator.privateKey, RAILS_SEPOLIA_RPC: `http://127.0.0.1:${PORTS.origin}`, RAILS_SEPOLIA_CONFIRMATIONS: '1',
      RAILS_SEPOLIA_ESCROW: await escrow.getAddress(), RAILS_SEPOLIA_PAYOUT: await payout.getAddress(), RAILS_SEPOLIA_TOKEN: await token.getAddress(),
    },
    /** A buyer's own deposit into the deposit contract, from a wallet the engine does not hold. */
    deposit: async (amount: bigint, accountRef: string): Promise<string> => {
      await (await token.mint(d.address, amount, FREE)).wait();
      await (await token.approve(await escrow.getAddress(), amount, FREE)).wait();
      const tx = await escrow.deposit(amount, accountRef, FREE);
      await tx.wait();
      await rpc(PORTS.origin, 'evm_mine');
      return tx.hash;
    },
    balance: async (who: string): Promise<bigint> => await token.balanceOf(who) as bigint,
  };
}

// ---------------------------------------------------------------------------
// The sanctions lists

/**
 * Funding screens both parties against four official lists, and waits while one is missing. The engine downloads them;
 * a local run must not depend on four publishers, so it is given a fresh copy in their formats: invented names, none of
 * them a party's.
 */
function sanctionsLists(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const rows = (f: (i: number, name: string) => string) =>
    Array.from({ length: 60 }, (_, i) => f(i, `ZZQ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}XV`)).join('\n');
  const files: Record<string, string> = {
    'OFAC.0': rows((i, n) => `${7000 + i},"${n}, Invented","individual","E2E",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"DOB 1901."`),
    'OFAC.1': '', 'OFAC.2': '', 'OFAC.3': '',
    'UN.0': `<?xml version="1.0" encoding="UTF-8"?><CONSOLIDATED_LIST><INDIVIDUALS>${rows((i, n) => `<INDIVIDUAL><DATAID>${i}</DATAID><FIRST_NAME>${n}</FIRST_NAME><SECOND_NAME>INVENTED</SECOND_NAME><UN_LIST_TYPE>E2E</UN_LIST_TYPE><REFERENCE_NUMBER>E2E.${i}</REFERENCE_NUMBER></INDIVIDUAL>`)}</INDIVIDUALS><ENTITIES></ENTITIES></CONSOLIDATED_LIST>`,
    'EU.0': 'Entity_LogicalId;Entity_EU_ReferenceNumber;Entity_SubjectType;Entity_Regulation_Programme;NameAlias_LastName;NameAlias_FirstName;NameAlias_MiddleName;NameAlias_WholeName;BirthDate_BirthDate;BirthDate_Year;Citizenship_CountryIso2Code\n'
      + rows((i, n) => `${5000 + i};E2E.${i};P;E2E;${n};Invented;;Invented ${n};;;`),
    'UK.0': 'Report Date: 01-Jan-2026\nLast Updated,Unique ID,OFSI Group ID,UN Reference Number,Name 6,Name 1,Name 2,Name 3,Name 4,Name 5,Name type,Alias strength,Title,Name non-latin script,Non-latin script type,Non-latin script language,Regime Name,Designation Type,Designation source,Sanctions Imposed,Other Information,UK Statement of Reasons,D.O.B,Nationality(/ies)\n'
      + rows((i, n) => `01/01/2026,E2E${9000 + i},${i},,${n},Invented,,,,,Primary name,,,,,,E2E,Individual,UK,Asset freeze,,,,`),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const meta = Object.fromEntries(['OFAC', 'UN', 'EU', 'UK'].map((id) => [id, {
    fetchedAt: new Date().toISOString(), sha256: createHash('sha256').update(Object.keys(files).filter((n) => n.startsWith(`${id}.`)).map((n) => files[n]).join('\u0000')).digest('hex'),
  }]));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
}

// ---------------------------------------------------------------------------
// The engine

/** The running service, as a child of this script: started, killed without warning, started again on the same database. */
export class Engine {
  private child: ChildProcess | null = null;
  constructor(private env: Record<string, string>, readonly logFile: string) {}

  get pid(): number | null { return this.child?.pid ?? null; }
  log(): string { return existsSync(this.logFile) ? readFileSync(this.logFile, 'utf8') : ''; }

  async start(over: Record<string, string> = {}): Promise<void> {
    if (await fetch(`http://127.0.0.1:${PORTS.engine}/`).then(() => true, () => false)) throw new Error(`port ${PORTS.engine} is taken: stop what runs there, or set E2E_ENGINE_PORT`);
    const out = createWriteStream(this.logFile, { flags: 'a' });
    await new Promise((r) => out.once('open', r));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: ENGINE, env: { ...this.env, ...over }, stdio: ['ignore', out, out] });
    this.child = child;
    await until('the engine to answer', async () => {
      if (child.exitCode !== null) throw new Error(`it exited with ${child.exitCode}: see ${this.logFile}`);
      return fetch(`http://127.0.0.1:${PORTS.engine}/`).then(() => true);
    }, 90_000);
  }

  /** At once, whatever it is doing: SIGKILL, TerminateProcess on Windows. */
  async kill(): Promise<void> {
    const c = this.child;
    this.child = null;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    const gone = new Promise<void>((r) => c.once('exit', () => r()));
    c.kill('SIGKILL');
    await gone;
  }
}

export interface Stack {
  engine: Engine;
  door: Door;
  origin: Awaited<ReturnType<typeof originUp>>;
  /** The engine's environment, given to this process too: the scenarios read the same database with the same keys. */
  env: Record<string, string>;
  down(): Promise<void>;
}

/** What a child process needs of ours, and nothing that could configure an engine. */
const inherited = () => Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'COMSPEC']
  .flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));

function runNode(args: string[], env: Record<string, string>, what: string): string {
  const r = spawnSync(process.execPath, args, { cwd: ENGINE, env, encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0) throw new Error(`${what}: ${r.error?.message ?? `${r.stdout}\n${r.stderr}`.trim().slice(-2_000)}`);
  return r.stdout;
}

/** The parts kept between runs: the node, the explorer, the SecureX stand-in. */
export async function up(): Promise<SecurexAddresses> {
  mkdirSync(WORK, { recursive: true });
  const [, securex] = await Promise.all([bitcoinUp(), securexUp()]);
  return securex;
}

/** Remove the two Bitcoin containers. The SecureX stand-in is left up. */
export function down(): void {
  docker(['compose', '-f', COMPOSE, 'down', '-v'], { timeout: 10 * 60_000, env: composeEnv() });
}

/** One deployment for one run: keys, a migrated database, an mBTC mirror, the USD rail, the engine. */
export async function deploy(): Promise<Stack> {
  const adminUrl = process.env.E2E_PG_URL;
  if (!adminUrl) throw new Error('E2E_PG_URL is not set: a Postgres this script may create databases on, e.g. postgres://user:password@127.0.0.1:5432/postgres');
  const securex = await up();
  const run = `btc_e2e_${Date.now()}`;
  const hex = () => randomBytes(32).toString('hex');
  const operator = new ethers.Wallet(`0x${hex()}`);
  const admin = new ethers.Wallet(`0x${hex()}`);
  const origin = await originUp(operator);
  const { default: postgres } = await import('postgres');
  const sql = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const door = new Door();
  let engine: Engine | null = null;
  const stop = async () => {
    await engine?.kill();
    await door.shut();
    origin.node.kill('SIGKILL');
    if (process.env.E2E_KEEP_DB !== '1') await sql.unsafe(`drop database if exists ${run} with (force)`).catch((e: Error) => console.error(`  could not drop ${run}: ${e.message}`));
    await sql.end();
  };
  try {
    // What a run that was killed left behind: dropped unless something still uses it.
    for (const { datname } of await sql`select datname from pg_database where datname like 'btc_e2e_%'`) await sql.unsafe(`drop database ${datname}`).catch(() => {});
    await sql.unsafe(`create database ${run}`);
    const database = new URL(adminUrl);
    database.pathname = `/${run}`;
    const lists = join(WORK, 'sanctions');
    sanctionsLists(lists);
    // An empty file for dotenv: a developer's own .env must not configure this engine.
    const noDotenv = join(WORK, 'empty.env');
    writeFileSync(noDotenv, '');
    const env: Record<string, string> = {
      ...inherited(), DOTENV_CONFIG_PATH: noDotenv, NODE_ENV: 'development', CHAIN: 'securex', HOST: '127.0.0.1', PORT: String(PORTS.engine),
      SECRET_PROVIDER: 'env', DATABASE_URL: database.toString(), JWT_SECRET: hex(),
      DATA_ROOT_KEY: randomBytes(32).toString('base64'), COMPLIANCE_ROOT_KEY: randomBytes(32).toString('base64'), DOC_ENCRYPTION_KEY: hex(),
      SANCTIONS_PATH: lists, PEP_SCREENING: 'off', MAIL_TRANSPORT: 'capture', RAILS_EVERY_MS: '2000',
      SECUREX_RPC: `http://127.0.0.1:${PORTS.securex}`, SECUREX_CHAIN_ID: String(SECUREX_CHAIN_ID),
      SECUREX_TOKEN: securex.token, SECUREX_ESCROW: securex.escrow, SECUREX_ISSUER: securex.issuer,
      SECUREX_REGISTRAR_KEY: BESU_DEV_KEY, SECUREX_PLATFORM_KEY: `0x${hex()}`, SECUREX_PLATFORM_PQ_SEED: `0x${hex()}`, SECUREX_HOT_WALLET_KEY: `0x${hex()}`,
      ...origin.env,
      E2E_API: `http://127.0.0.1:${PORTS.engine}`,
    };
    runNode(['node_modules/drizzle-kit/bin.cjs', 'migrate'], env, 'the migrations');
    // The mBTC mirror through its own script, with a cold admin key, as off the devnet; only this process ever has it.
    await rpc(PORTS.securex, 'hardhat_setBalance', [admin.address, '0x3635C9ADC5DEA00000']);
    const said = runNode(['--import', 'tsx', 'src/rails/bitcoin/deploy-mirror.ts'], { ...env, SECUREX_TOKEN_ADMIN_KEY: admin.privateKey }, 'btc:token');
    const token = /SECUREX_BTC_TOKEN=(0x[0-9a-fA-F]{40})/.exec(said)?.[1];
    if (!token) throw new Error(`btc:token named no token: ${said}`);
    Object.assign(env, {
      SECUREX_BTC_TOKEN: token, RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: `http://127.0.0.1:${PORTS.door}`,
      RAILS_BITCOIN_DEPOSIT_SEED: hex(), RAILS_BITCOIN_TREASURY_KEY: hex(),
    });
    await door.open();
    engine = new Engine(env, join(WORK, `${run}.log`));
    console.log(`  engine log: ${engine.logFile}`);
    return { engine, door, origin, env, down: stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
