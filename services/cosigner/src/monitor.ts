import { ethers } from 'ethers';
import { rpc, scValToNative, nativeToScVal, type xdr } from '@stellar/stellar-sdk';
import type { AuditLog } from './audit';
import { EVM_NETWORK, STELLAR_NETWORK } from './server';
import { RPC_TIMEOUT_MS, timed } from './timeout';

/**
 * Runs on the co-signer host, not the deal-engine's: it must keep watching
 * when the deal-engine host is the thing that was taken. Pages the guardians
 * (ALERT_WEBHOOK_URL) on:
 *   - every registry and factory event, urgently: announcements, removals,
 *     compromise declarations, protected keys, guardian removals, role
 *     grants and revocations, key changes (Stellar: announced, removed,
 *     compromis, crt_add, crt_rm, grd_add, grd_rm, grd_out, keys). Routine
 *     vault creation and retirement page at low priority;
 *   - every rescue and every guardian co-signature on an admin rescue,
 *     urgently (the co-signer never signs rescues: they are manual incident
 *     procedures, and one appearing unannounced is the attack);
 *   - any vault proposal whose id this co-signer did not sign, urgently
 *     (two other keys moved money: server + cold, which should never happen
 *     unattended);
 *   - every proposal at all, at a lower priority, so a human sees each move a
 *     day before it lands.
 * Only vaults the registry/factory built are watched for proposals, so an
 * unrelated contract emitting a same-shaped event cannot page anyone.
 *
 * Delivery is part of the poll: a page that cannot be delivered throws, the
 * poll aborts, and the cursor stays before the event, so it is paged again on
 * the next pass (a duplicate page is better than a lost one). A watch that
 * cannot make progress -- a failing poll, a cursor behind the head for longer
 * than the stall window, a Stellar cursor older than the RPC retains -- pages
 * a stall, once per episode, and once more on recovery.
 */
export type Page = (text: string, urgent: boolean) => Promise<void>;

/** Posts to the webhook; throws on a network error, a timeout or a non-2xx answer. */
export async function alert(url: string | undefined, text: string, urgent: boolean): Promise<void> {
  if (!url) { console.warn(`[alert${urgent ? ' URGENT' : ''}] ${text}`); return; } // dev only: config requires a URL otherwise
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: `${urgent ? 'URGENT ' : ''}${text}` }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`alert webhook answered HTTP ${r.status}`);
}

/**
 * One watch pass at a time, with stall paging around it. `step` returns true
 * when the cursor has reached the head. A stall pages once per episode and
 * once on recovery; a stall page that cannot be delivered is tried again on
 * the next tick.
 */
export function ticker(name: string, step: () => Promise<boolean>, page: Page, maxLagMs: number, now: () => number = Date.now) {
  let lastCaughtUp = now();
  let paged = false;
  return async (): Promise<void> => {
    let problem: string | null = null;
    try {
      if (await step()) lastCaughtUp = now();
      else if (now() - lastCaughtUp > maxLagMs) problem = `behind the head for more than ${Math.round(maxLagMs / 60_000)} min`;
    } catch (e) {
      problem = `poll failed: ${e instanceof Error ? e.message : String(e)}`;
      console.error(`${name} watch:`, problem);
    }
    try {
      if (problem && !paged) { await page(`${name} monitor stalled: ${problem}`, true); paged = true; }
      else if (!problem && paged) { await page(`${name} monitor recovered`, true); paged = false; }
    } catch (e) {
      console.error(`${name} stall page not delivered:`, e instanceof Error ? e.message : e);
    }
  };
}

const fmt = (v: unknown): string => {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (Array.isArray(v)) return `[${v.map(fmt).join(', ')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${k}: ${fmt(x)}`).join(', ')}}`;
  return String(v);
};
const when = (seconds: unknown) => {
  const n = Number(seconds);
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : String(seconds);
};

// ---------------- EVM ----------------

const ROLE_EVENTS = [
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleAdminChanged(bytes32 indexed role, bytes32 indexed previousAdminRole, bytes32 indexed newAdminRole)',
];
const REGISTRY = new ethers.Interface([
  'event Announced(address indexed who, uint8 kind, uint64 activeAt)',
  'event Removed(address indexed who)',
  'event Compromised(address indexed who, address indexed by)',
  'event KeyProtected(address indexed who)',
  'event GuardianRemovalScheduled(address indexed who, uint64 at)',
  ...ROLE_EVENTS,
]);
const FACTORY = new ethers.Interface([
  'event KeysChanged(address cosigner, address cold)',
  'event VaultCreated(address indexed vault, address owner0, address cosigner, address cold, uint64 activeAt)',
  'event VaultRetired(address indexed vault)',
  ...ROLE_EVENTS,
]);
const VAULT = new ethers.Interface([
  'event Proposed(bytes32 indexed id, address indexed to, uint256 amount, uint64 readyAt)',
  'event RescueProposed(bytes32 indexed id, address indexed signer)',
  'event AdminRescueCosigned(bytes32 indexed id, address indexed guardian)',
]);
const ROUTINE = new Set(['VaultCreated', 'VaultRetired']);
const ROLES = new Map<string, string>([
  [ethers.ZeroHash, 'DEFAULT_ADMIN_ROLE'],
  ...['GUARDIAN_ROLE', 'FACTORY_ROLE', 'CREATOR_ROLE'].map((r) => [ethers.id(r), r] as [string, string]),
]);

function describe(ev: ethers.LogDescription): string {
  return `${ev.name}(${ev.fragment.inputs.map((p, i) => {
    const v = ev.args[i];
    return `${p.name}=${p.type === 'bytes32' && ROLES.has(v) ? ROLES.get(v) : fmt(v)}`;
  }).join(', ')})`;
}

/** The provider surface the EVM monitor needs (an ethers Provider fits). */
export interface EvmLogSource { getLogs(filter: ethers.Filter): Promise<ethers.Log[]> }
export interface EvmHeadSource extends EvmLogSource { getBlockNumber(): Promise<number> }
export interface EvmWatch { registry: string; factory: string; factoryBuilt: (address: string) => Promise<boolean> }

const rpcRead = <T>(p: Promise<T>, what: string) => timed(p, RPC_TIMEOUT_MS, what);

/** Page on everything in blocks [fromBlock, toBlock]. Throws (cursor must not move) if any read or page fails. */
export async function pollEvm(src: EvmLogSource, w: EvmWatch, audit: AuditLog, page: Page, fromBlock: number, toBlock: number): Promise<void> {
  for (const l of await rpcRead(src.getLogs({ address: [w.registry, w.factory], fromBlock, toBlock }), 'getLogs')) {
    const isRegistry = l.address.toLowerCase() === w.registry.toLowerCase();
    const ev = (isRegistry ? REGISTRY : FACTORY).parseLog(l);
    const where = `Sepolia ${isRegistry ? 'registry' : 'factory'}`;
    if (!ev) { await page(`${where} unrecognised event ${l.topics[0]} (tx ${l.transactionHash})`, true); continue; }
    await page(`${where} ${describe(ev)} (tx ${l.transactionHash})`, !ROUTINE.has(ev.name));
  }

  const topics = ['Proposed', 'RescueProposed', 'AdminRescueCosigned'].map((n) => VAULT.getEvent(n)!.topicHash);
  const built = new Map<string, boolean>();
  for (const l of await rpcRead(src.getLogs({ topics: [topics], fromBlock, toBlock }), 'getLogs')) {
    const addr = l.address.toLowerCase();
    if (!built.has(addr)) built.set(addr, await rpcRead(w.factoryBuilt(l.address), 'factoryBuilt'));
    if (!built.get(addr)) continue;
    const ev = VAULT.parseLog(l);
    if (!ev) continue;
    if (ev.name === 'Proposed') {
      const ours = audit.proposalsSigned(EVM_NETWORK).has(`${addr}:${String(ev.args.id).toLowerCase()}`);
      await page(`Sepolia vault ${l.address} proposed ${ev.args.amount} to ${ev.args.to}, runs at ${when(ev.args.readyAt)}`
        + `${ours ? '' : ' -- NOT co-signed by us'} (id ${ev.args.id}, tx ${l.transactionHash})`, !ours);
    } else {
      await page(`Sepolia vault ${l.address} ${describe(ev)} (tx ${l.transactionHash})`, true);
    }
  }
}

/** Blocks behind the head before a block is read, so a short reorg cannot hide an event behind the cursor. */
export const EVM_CONFIRMATIONS = 12;
const EVM_SPAN = 2000;
/** Chunks per pass, so a watch far behind reports "not caught up" instead of running one endless pass. */
const EVM_CHUNKS_PER_STEP = 20;

/**
 * One EVM pass: read up to the confirmed head and advance the cursor only
 * past chunks that were fully read AND paged. Returns true when caught up.
 */
export async function evmStep(src: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  cur: { lastDone: number }, onCursor: (block: number) => void): Promise<boolean> {
  const head = (await rpcRead(src.getBlockNumber(), 'getBlockNumber')) - EVM_CONFIRMATIONS;
  for (let i = 0; i < EVM_CHUNKS_PER_STEP && head > cur.lastDone; i++) {
    const to = Math.min(head, cur.lastDone + EVM_SPAN);
    await pollEvm(src, w, audit, page, cur.lastDone + 1, to);
    cur.lastDone = to;
    onCursor(to);
  }
  return cur.lastDone >= head;
}

export async function watchEvm(provider: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (block: number) => void, stallMs: number, intervalMs = 30_000): Promise<never> {
  const cur = { lastDone };
  const tick = ticker('Sepolia', () => evmStep(provider, w, audit, page, cur, onCursor), page, stallMs);
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ---------------- Stellar ----------------

export interface StellarEventSource { getEvents(request: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> }
export interface StellarHeadSource extends StellarEventSource {
  getLatestLedger(): Promise<{ sequence: number }>;
  getHealth(): Promise<{ oldestLedger: number }>;
}
export interface StellarWatch { registry: string; fromRegistry: (contract: string) => Promise<boolean> }

const sym = (s: string) => nativeToScVal(s, { type: 'symbol' }).toXDR('base64');
const native = (v: xdr.ScVal | undefined) => (v === undefined ? undefined : scValToNative(v));

/** Every event matching `filters` in ledgers [start, head], following the cursor across pages. */
async function* eventsIn(src: StellarEventSource, filters: rpc.Api.EventFilter[], start: number, head: number, limit: number) {
  let r = await rpcRead(src.getEvents({ startLedger: start, filters, limit }), 'getEvents');
  for (;;) {
    let pastHead = false;
    for (const e of r.events) {
      if (e.ledger > head) { pastHead = true; break; }
      if (e.inSuccessfulContractCall !== false) yield e;
    }
    if (pastHead || r.events.length < limit) return;
    r = await rpcRead(src.getEvents({ cursor: r.cursor, filters, limit }), 'getEvents');
  }
}

/** Page on everything in ledgers [startLedger, head]. Throws (cursor must not move) if any read or page fails. */
export async function pollStellar(src: StellarEventSource, w: StellarWatch, audit: AuditLog, page: Page,
  startLedger: number, head: number, pageSize = 200): Promise<void> {
  for await (const e of eventsIn(src, [{ type: 'contract', contractIds: [w.registry] }], startLedger, head, pageSize)) {
    const name = String(native(e.topic[0]));
    const who = e.topic[1] ? ` ${fmt(native(e.topic[1]))}` : '';
    await page(`Stellar registry ${name}:${who} ${fmt(native(e.value))} (tx ${e.txHash})`, true);
  }

  const vaultTopics = ['proposed', 'rescue', 'cosigned'].map((n) => [sym(n), '*']);
  const built = new Map<string, boolean>();
  for await (const e of eventsIn(src, [{ type: 'contract', topics: vaultTopics }], startLedger, head, pageSize)) {
    const vault = e.contractId?.contractId() ?? '';
    if (!vault || vault === w.registry) continue;
    // A failed read aborts the pass rather than skipping the vault's events.
    if (!built.has(vault)) built.set(vault, await rpcRead(w.fromRegistry(vault), 'from_registry'));
    if (!built.get(vault)) continue;
    const name = String(native(e.topic[0]));
    const id = Buffer.from(native(e.topic[1]) as Uint8Array).toString('hex');
    if (name === 'proposed') {
      const [to, amount, readyAt] = native(e.value) as [string, bigint, bigint];
      const ours = audit.proposalsSigned(STELLAR_NETWORK).has(`${vault}:${id}`);
      await page(`Stellar vault ${vault} proposed ${amount} to ${to}, runs at ${when(readyAt)}`
        + `${ours ? '' : ' -- NOT co-signed by us'} (id ${id}, tx ${e.txHash})`, !ours);
    } else {
      await page(`Stellar vault ${vault} ${name} id=${id} by=${fmt(native(e.value))} (tx ${e.txHash})`, true);
    }
  }
}

/**
 * One Stellar pass. If the cursor is older than the oldest ledger the RPC
 * still holds, those events are gone for good: page the gap (urgently, and
 * before moving, so an undelivered page leaves the cursor where it was), then
 * resume at the oldest ledger instead of failing forever.
 */
export async function stellarStep(src: StellarHeadSource, w: StellarWatch, audit: AuditLog, page: Page,
  cur: { lastDone: number }, onCursor: (ledger: number) => void, pageSize = 200): Promise<boolean> {
  const head = (await rpcRead(src.getLatestLedger(), 'getLatestLedger')).sequence;
  const { oldestLedger } = await rpcRead(src.getHealth(), 'getHealth');
  if (cur.lastDone + 1 < oldestLedger) {
    await page(`Stellar monitor: ledgers ${cur.lastDone + 1}..${oldestLedger - 1} were never watched `
      + `(older than the RPC retains); resuming at ${oldestLedger}. Check those ledgers by hand.`, true);
    cur.lastDone = oldestLedger - 1;
    onCursor(cur.lastDone);
  }
  if (head > cur.lastDone) {
    await pollStellar(src, w, audit, page, cur.lastDone + 1, head, pageSize);
    cur.lastDone = head;
    onCursor(head);
  }
  return true;
}

export async function watchStellar(server: StellarHeadSource, w: StellarWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (ledger: number) => void, stallMs: number, intervalMs = 30_000): Promise<never> {
  const cur = { lastDone };
  const tick = ticker('Stellar', () => stellarStep(server, w, audit, page, cur, onCursor), page, stallMs);
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
