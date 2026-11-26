import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { rpc, scValToNative, nativeToScVal, type xdr } from '@stellar/stellar-sdk';
import type { AuditLog } from './audit';
import { EVM_NETWORK, STELLAR_NETWORK } from './server';
import { Misconfigured, RPC_TIMEOUT_MS, timed } from './timeout';
import { DEFAULT_MAX_HEAD_AGE_SECS } from './config';

/**
 * Runs on the co-signer host, not the deal-engine's: it must keep watching
 * when the deal-engine host is the thing that was taken. Pages the guardians
 * (ALERT_WEBHOOK_URL) on:
 *   - every registry and factory event, urgently: announcements, removals,
 *     compromise declarations (Compromised, now only when one takes effect:
 *     two guardians or the admin) and each guardian's vote towards one
 *     (CompromiseVoted), rescue-target vetoes (RescueTargetVetoed), protected
 *     keys, guardian removals scheduled and lapsed (GuardianRemovalLapsed),
 *     role grants and revocations, key changes (Stellar: announced, removed,
 *     compromis, cmp_vote, veto, crt_add, crt_rm, grd_add, grd_rm, grd_lapse,
 *     grd_out, keys). Routine vault creation and retirement page at low
 *     priority. A key change (KeysChanged, keys) also says what to do if
 *     nobody planned it: every vault built from then on carries the new pair,
 *     which may be two keys the multisig holds (final review I-1);
 *   - every rescue and every guardian co-signature on an admin rescue,
 *     urgently (the co-signer never signs rescues: they are manual incident
 *     procedures, and one appearing unannounced is the attack);
 *   - every cancel of a vault transfer (Cancelled, cancelled), urgently: the
 *     deal-engine cancels only moves that can never run, and the cold key only
 *     by a planned procedure, so one nobody planned is a stolen stamped key
 *     cancelling routine movement until the admin declares it;
 *   - any vault proposal whose id this co-signer did not sign, urgently
 *     (two other keys moved money: server + cold, which should never happen
 *     unattended);
 *   - every proposal at all, at a lower priority, so a human sees each move a
 *     day before it lands;
 *   - on Sepolia, the RedemptionPayout and the DepositEscrow, urgently: role
 *     grants, revocations and admin changes, the payout limit
 *     (MaxPayoutSet), pause and unpause, and the one-time GuardSet /
 *     RegistrySet. Once its guard is set, the payout's role changes and cap
 *     raises are scheduled one registry delay ahead (RoleChangeScheduled,
 *     MaxPayoutScheduled): each pages the day it is scheduled, while two
 *     guardians can still declare the payout, and so does each cancellation
 *     (RoleChangeCancelled, MaxPayoutCancelled), so a human sees every move.
 *     Once its registry is set, every escrow role change is scheduled the
 *     same way: its RoleChangeScheduled pages with what to do while there is
 *     time (ESCROW_ROLE_CHANGE_ADVICE), its RoleChangeCancelled too.
 *     An admin drain pages as Drained. Their routine events (Paid, Funded,
 *     Parked, Deposited, Swept) do not page; an event they should not emit
 *     does;
 *   - every transfer of the reserve token out of the payout contract above
 *     PAYOUT_ALERT_ABOVE, urgently: payouts, parks and admin drains alike;
 *   - a threshold that no longer catches a max payout's net leg, urgently:
 *     once at start, after each MaxPayoutScheduled that would cause it (a
 *     delay before it applies), and after each MaxPayoutSet that causes it.
 *   - every execution of a vault transfer (Executed, executed): urgent when the
 *     co-signer did not sign it, routine when it did (a watch-only watcher
 *     cannot tell and pages it as it pages a proposal);
 *   - every receipt of the reserve token by a vault (an ERC20 Transfer to it on
 *     Sepolia, a SAC transfer to it on Stellar): routine from the escrow, the
 *     payout (Stellar: the hot wallet) or another vault, urgent from anyone
 *     else; after UNKNOWN_SENDER_PAGES such pages in one pass, the rest of
 *     that pass collapse into one summary page, so a flood of dust transfers
 *     cannot bury other urgent pages.
 * So every proposal, rescue, co-signature, cancellation, execution and receipt
 * on a vault the factory or registry built is paged to the webhook, the routine
 * ones too (low priority), and each page is emailed to ALERT_EMAIL_TO as well
 * (mail.ts: spooled before the webhook post, sent after the pass); ALERT_WEBHOOK_URL must point at the admin team's
 * channel, and each guardian's watch-only watcher at that guardian's (runbook
 * §2, §8).
 * Only vaults the registry/factory built are watched for proposals, so an
 * unrelated contract emitting a same-shaped event cannot page anyone. On
 * Sepolia the vault logs are read by address -- the vaults the factory
 * created and the registry listed as built (KnownVaults) -- so such a
 * contract's logs are never even fetched, and cannot fill a log query; the
 * token's receipts are read by recipient (the vault) the same way, never every
 * transfer of the token. On Stellar the SAC's transfers are read by asset and
 * kept only when the recipient is a registry-built contract (from_registry).
 *
 * A watch-only monitor (a guardian's second watcher) has no audit log of
 * what the co-signer signed, so it cannot tell a co-signed proposal from one
 * the co-signer never saw: it pages every proposal at low priority, marked
 * "Co-signed by us: not checked (watch-only)". Everything else pages as above,
 * and so does an execution: low priority, marked "Co-signed by us: not checked (watch-only)".
 *
 * Liveness: after every pass in which every watch was healthy, the monitor
 * pings HEARTBEAT_URL, a dead-man check that pages when the pings stop. A
 * failed pass sends no ping; a failed ping is logged and sent again after
 * the next pass.
 *
 * Delivery is part of the poll: a page that cannot be delivered throws, the
 * poll aborts, and the cursor stays before the event, so it is paged again on
 * the next pass (a duplicate page is better than a lost one). A watch that
 * cannot make progress -- a failing poll, a cursor behind the head for longer
 * than the stall window, a Stellar cursor older than the RPC retains, a chain
 * head that is stale (older than MONITOR_MAX_HEAD_AGE_SECS by its own time,
 * or not advanced for that long) -- pages a stall, once per episode, and once
 * more on recovery, and sends no heartbeat while it lasts.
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
 * Pings the dead-man check; throws on a network error, a timeout or a non-2xx answer
 * that outlast the retries. A ping lost on the network or to a 5xx is retried within
 * the pass (healthchecks.io was unreachable from the co-signer host for single pings,
 * in bursts, and each missed ping counts against the check's grace); a 4xx means the
 * URL is wrong and is not retried.
 */
export async function heartbeat(url: string | undefined, retryDelaysMs: readonly number[] = [2_000, 5_000]): Promise<void> {
  if (!url) return; // dev only: config requires a URL otherwise
  let last = '';
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, retryDelaysMs[attempt - 1]));
    let r: Response;
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
    } catch (e) {
      last = fetchFailure(e);
      continue;
    }
    if (r.ok) return;
    last = `heartbeat answered HTTP ${r.status}`;
    if (r.status < 500) break;
  }
  throw new Error(last);
}

/** fetch's own message is a bare "fetch failed"; the reason (ECONNRESET, a TLS or DNS error) is in its cause. */
function fetchFailure(e: unknown): string {
  // Read by shape, not instanceof: undici's errors may come from another realm.
  const message = (x: unknown) => (typeof (x as { message?: unknown })?.message === 'string' ? (x as { message: string }).message : null);
  const outer = message(e);
  if (outer === null) return String(e);
  const cause = (e as { cause?: unknown }).cause;
  const inner = message(cause);
  if (inner === null) return outer;
  const code = (cause as { code?: unknown }).code;
  return `${outer} (${typeof code === 'string' ? `${code}: ` : ''}${inner})`;
}

/** A watch that cannot trust what it reads: paged as a stall in its own words, not as a failed poll. */
export class Stalled extends Error {}

/** (head number, head time in unix seconds) -> the problem with that head, or null when it can be trusted. */
export type HeadCheck = (number: number, timeSecs: number) => string | null;

/**
 * A frozen RPC -- a node out of sync, a balancer pinned to a stale backend, a
 * hostile provider -- still answers, and its head looks exactly like "caught
 * up": nothing is read, nothing pages, and the heartbeat stays green. So a
 * head is trusted only while its own time (block timestamp, ledger close
 * time) is within `maxAgeSecs` of the wall clock AND its number has advanced
 * within the last `maxAgeSecs`, measured across passes. A head that goes back
 * does not count as advancing. One per watch, kept for its whole life.
 */
export function headWatch(maxAgeSecs: number, now: () => number = Date.now): HeadCheck {
  let highest = -Infinity;
  let movedAt = now();
  return (number, timeSecs) => {
    const t = now();
    if (number > highest) { highest = number; movedAt = t; }
    if (!Number.isFinite(timeSecs)) return `the RPC gives no time for its head ${number}`;
    const age = Math.round(t / 1000 - timeSecs);
    if (age > maxAgeSecs) return `chain head ${number} is ${age} s old by its own time (limit ${maxAgeSecs} s)`;
    const still = Math.round((t - movedAt) / 1000);
    if (still > maxAgeSecs) return `chain head has stayed at ${highest} for ${still} s (limit ${maxAgeSecs} s)`;
    return null;
  };
}

/** What a thrown value says: an RPC client can throw a plain object, which String() would print as [object Object]. */
function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'object' && e !== null) {
    try { return JSON.stringify(e); } catch { /* circular: fall through */ }
  }
  return String(e);
}

/**
 * One watch pass at a time, with stall paging around it. `step` returns true
 * when the cursor has reached the head, and throws Stalled when the head
 * cannot be trusted. A stall pages once per episode and
 * once on recovery; a stall page that cannot be delivered is tried again on
 * the next tick. Resolves true when the pass was healthy: the step finished
 * and the watch is not behind the head for longer than the stall window.
 *
 * A poll that fails (the RPC errors or times out) is logged every time but
 * pages only once polls have failed without a break for `failGraceMs`
 * (MONITOR_POLL_FAIL_MINUTES): a public RPC's passing hiccup is not an
 * outage. Those passes still resolve false, so the heartbeat stops at once.
 */
export function ticker(name: string, step: () => Promise<boolean>, page: Page, maxLagMs: number,
  now: () => number = Date.now, failGraceMs = 0) {
  let lastCaughtUp = now();
  let failingSince: number | null = null;
  let paged = false;
  return async (): Promise<boolean> => {
    let problem: string | null = null;
    try {
      if (await step()) lastCaughtUp = now();
      else if (now() - lastCaughtUp > maxLagMs) problem = `behind the head for more than ${Math.round(maxLagMs / 60_000)} min`;
      failingSince = null;
    } catch (e) {
      if (e instanceof Stalled) {
        failingSince = null;
        problem = e.message;
        console.error(`${name} watch:`, problem);
      } else {
        const failed = `poll failed: ${errorText(e)}`;
        console.error(`${name} watch:`, failed);
        const t = now();
        failingSince ??= t;
        // Within the grace period nothing is paged either way: no stall yet, and no recovery from an earlier one.
        if (t - failingSince < failGraceMs) return false;
        problem = failGraceMs > 0 ? `${failed} (failing for ${Math.round((t - failingSince) / 60_000)} min)` : failed;
      }
    }
    try {
      if (problem && !paged) {
        await page(`${name} monitor stalled: ${problem}. Until it recovers nobody is watching ${name}, and the heartbeat stops. `
          + actionNeeded(STALLED_ADVICE), true);
        paged = true;
      } else if (!problem && paged) {
        await page(`${name} monitor recovered: it is watching ${name} again. The pages that follow cover the gap; read them.`, true);
        paged = false;
      }
    } catch (e) {
      console.error(`${name} stall page not delivered:`, e instanceof Error ? e.message : e);
    }
    return problem === null;
  };
}

/**
 * One monitor pass: every watch once, side by side (a tick never throws).
 * Then `after` (the mail step: it emails what the watches paged), whatever
 * their health; it must not throw either, and its own trouble is not the
 * watch's, so it never stops the heartbeat.
 * The heartbeat is pinged only when every watch was healthy, so a dead or
 * stuck watch silences it; a ping that fails is logged and the next pass
 * pings again. With no watch at all it never pings: nothing was watched.
 */
export async function monitorPass(ticks: (() => Promise<boolean>)[], beat: () => Promise<void>,
  after?: () => Promise<void>): Promise<void> {
  const healthy = await Promise.all(ticks.map((t) => t()));
  if (after) {
    try { await after(); } catch (e) { console.error('after-pass step failed:', e instanceof Error ? e.message : e); }
  }
  if (healthy.length === 0 || !healthy.every(Boolean)) return;
  try { await beat(); } catch (e) {
    console.error('heartbeat not delivered:', e instanceof Error ? e.message : e);
  }
}

export async function runMonitor(ticks: (() => Promise<boolean>)[], beat: () => Promise<void>, intervalMs = 30_000,
  after?: () => Promise<void>): Promise<never> {
  for (;;) {
    await monitorPass(ticks, beat, after);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const fmt = (v: unknown): string => {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (Array.isArray(v)) return `[${v.map(fmt).join(', ')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${k}: ${fmt(x)}`).join(', ')}}`;
  return String(v);
};
/** A unix time as "2026-11-26 16:12:48 UTC" (a value that is not a time is printed as it is). */
export const when = (seconds: unknown) => {
  const n = Number(seconds);
  return Number.isFinite(n) ? `${new Date(n * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC` : String(seconds);
};

/** The reserve token a chain's pages talk about: its decimals and the symbol its amounts are shown with. */
export interface TokenFormat { decimals: number; symbol: string }
/** EVM chains' reserve token: 6 decimals, shown as USDC (EvmWatch.decimals / symbol default to this). */
export const EVM_TOKEN: TokenFormat = { decimals: 6, symbol: 'USDC' };
/** Stellar's reserve asset: 7 decimals, shown as USDC (StellarWatch.decimals / symbol default to this). */
export const STELLAR_TOKEN: TokenFormat = { decimals: 7, symbol: 'USDC' };

/** A base-unit amount as a plain decimal, trailing zeros trimmed: 60000000 at 6 decimals is "60", 50016439 is "50.016439". */
export function trimmedUnits(value: bigint, decimals: number): string {
  return ethers.formatUnits(value, decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/** "60 USDC (60000000 base units)": the amount in tokens, and the raw base units beside it so it can be matched with the chain. */
export function tokenAmount(value: bigint, token: TokenFormat = EVM_TOKEN): string {
  return `${trimmedUnits(value, token.decimals)} ${token.symbol} (${value} base units)`;
}

/** An address with its role: "the escrow 0x...", "vault 0x...", "unknown address 0x...". The address is always whole, so it can be copied. */
const named = (role: string | null, address: string) => `${role ?? 'unknown address'} ${address}`;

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
  'event GuardianRemovalLapsed(address indexed who)',
  'event CompromiseVoted(address indexed who, address indexed by)',
  'event RescueTargetVetoed(address indexed who, address indexed by)',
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
  'event Executed(bytes32 indexed id, address indexed to, uint256 amount)',
  'event Cancelled(bytes32 indexed id)',
]);
/**
 * Said with every key change: the factory or registry now stamps that pair
 * into every new vault, and the multisig sets it at once. The new pair is
 * protected, so only the admin -- the party that may be compromised -- can
 * declare it; what the guardians can declare are the vaults built with it and
 * the addresses announced since (runbook §8).
 */
export const KEYS_CHANGED_ADVICE = 'If this key change was not planned (runbook §4.4, §4.9): stop the deal-engine now, '
  + 'and two guardians declare every vault built since and every address announced since (the new keys are protected: '
  + 'only the admin can declare them) (runbook §8)';
/** Said with every execution the co-signer did not sign: two other owners moved it (the cold key and owner 0, or a stolen key) (runbook §4.4). */
export const EXECUTED_ADVICE = 'an execution the co-signer did not sign means two other '
  + 'owners moved it (the cold key and owner 0), or a stolen key: if nobody planned it, follow runbook §4.4';
/** Urgent "unknown sender" receipt pages sent individually per pass and chain; the rest of the pass is one summary page. */
export const UNKNOWN_SENDER_PAGES = 5;
/**
 * Anyone can send dust to a vault, so unknown-sender receipts are capped per
 * pass and chain: the first UNKNOWN_SENDER_PAGES page one by one, the rest are
 * counted and summed and paged once by `flush`, urgently (the summary says how
 * many transfers' amounts could not be read, when any). One counter serves a
 * whole pass (EVM: every read window of a step); `flush` ends the pass and
 * starts the next with a fresh cap. A summary that cannot be delivered stays
 * owed: it is kept and sent by the next flush.
 */
export type UnknownSenders = ReturnType<typeof unknownSenders>;
export function unknownSenders(page: Page, chain: string, token: TokenFormat = EVM_TOKEN) {
  let paged = 0; let more = 0; let total = 0n; let unread = 0;
  const plural = (n: number) => (n === 1 ? 'transfer' : 'transfers');
  return {
    async page(text: string, amount: unknown): Promise<void> {
      if (paged < UNKNOWN_SENDER_PAGES) { paged++; await page(text, true); return; }
      more++;
      if (typeof amount === 'bigint') total += amount; else unread++;
    },
    async flush(): Promise<void> {
      if (more > 0) {
        await page(`${chain}: ${more} more ${plural(more)} from unknown senders into watched vaults this pass (only the first ${UNKNOWN_SENDER_PAGES} `
          + `are paged one by one), totalling ${tokenAmount(total, token)}`
          + `${unread > 0 ? ` (excluding ${unread} ${plural(unread)} whose amount could not be read)` : ''}. ${actionNeeded(RECEIVED_ADVICE)} `
          + 'The chain explorer lists every one of these transfers.', true);
      }
      paged = 0; more = 0; total = 0n; unread = 0;
    },
  };
}
/** Said with every stall: nobody is watching the chain until the recovery page (runbook §8, the monitor itself). */
export const STALLED_ADVICE = 'check the chain RPC and the co-signer host (runbook §8), and until the recovered page arrives have a guardian watch the contracts on the chain explorer';
/** Said with every transfer of the float out of the payout above the alert threshold (runbook §8). */
export const FLOAT_ADVICE = 'tie it to a redemption the deal-engine made, a planned park or an announced drain; if you cannot, '
  + 'a guardian pauses the payout and the Safe then revokes the key that moved it (runbook §8)';
/** Said with every receipt from a sender that is not the escrow, the payout or a vault (runbook §8). */
export const RECEIVED_ADVICE = 'a stranger funding a vault is not expected: investigate the sender (runbook §8)';
/** Said with every vault cancel (runbook §4.4). */
export const CANCELLED_ADVICE = 'a cancel nobody planned means a stolen stamped key (the co-signer or the cold key): '
  + 'the deal-engine cancels only moves that can never run, and logs each one; the admin declares a stolen key (runbook §4.4)';
/**
 * Said with every escrow RoleChangeScheduled (runbook §4.2, §8). The change
 * applies one registry delay later: a pause bounds what it reaches to what
 * arrived before the pause (the engine's sweeps help only while its vaults
 * stay listed), and only declaring the address the admin listed stops it.
 */
export const ESCROW_ROLE_CHANGE_ADVICE = 'If this escrow role change was not planned: one guardian pauses the escrow now, '
  + 'which bounds what the role can reach to what arrived before the pause (the deal-engine sweeps what it can, unless its '
  + 'vaults were delisted); two guardians declare any vault the admin listed, which stops it entirely (runbook §4.2, §8)';
const PAUSE_EVENTS = ['event Paused(address account)', 'event Unpaused(address account)'];
// private blockchain contracts/origin/RedemptionPayout.sol and DepositEscrow.sol (their role schedule: DelayedRoles.sol).
const PAYOUT = new ethers.Interface([
  'event MaxPayoutSet(uint256 previous, uint256 current)',
  'event MaxPayoutScheduled(uint256 value, uint64 at)',
  'event MaxPayoutCancelled(uint256 value)',
  'event RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)',
  'event RoleChangeCancelled(bytes32 indexed role, address indexed account, bool grant)',
  'event Drained(address indexed to, uint256 amount)',
  'event GuardSet(address guard)',
  'event Paid(bytes32 indexed redemptionRef, address indexed to, uint256 gross, uint256 fee, uint256 net)',
  'event Funded(address indexed from, uint256 amount)',
  'event Parked(address indexed vault, uint256 amount)',
  ...PAUSE_EVENTS,
  ...ROLE_EVENTS,
]);
const ESCROW = new ethers.Interface([
  'event RegistrySet(address registry)',
  'event RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)',
  'event RoleChangeCancelled(bytes32 indexed role, address indexed account, bool grant)',
  'event Deposited(bytes32 indexed depositRef, bytes32 indexed accountRef, address indexed depositor, address token, uint256 gross, uint256 fee, uint256 net)',
  'event Swept(address indexed to, uint256 amount)',
  ...PAUSE_EVENTS,
  ...ROLE_EVENTS,
]);
const ERC20 = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
/** VaultRegistry.Kind.Vault: an Announced of this kind comes only from announceVault, i.e. a factory-built vault. */
const KIND_VAULT = 1n;
/** Low priority: vault rotation. */
const ROUTINE = new Set(['VaultCreated', 'VaultRetired']);
/** Not paged at all: the payout's and the escrow's day-to-day traffic. Large float transfers page through the token watch. */
const TRAFFIC = new Set(['Paid', 'Funded', 'Parked', 'Deposited', 'Swept']);
const ROLES = new Map<string, string>([
  [ethers.ZeroHash, 'DEFAULT_ADMIN_ROLE'],
  ...['GUARDIAN_ROLE', 'FACTORY_ROLE', 'CREATOR_ROLE', 'PAYER_ROLE', 'PAUSER_ROLE', 'FUNDER_ROLE', 'SWEEPER_ROLE']
    .map((r) => [ethers.id(r), r] as [string, string]),
]);

/** Said with every vault proposal the co-signer did not sign: two other owners proposed it (runbook §4.2, §8). */
export const PROPOSED_ADVICE = 'two other owners proposed this move without the co-signer, which should never happen unattended: '
  + 'unless it is an announced manual move, the cold key cancels it, and two guardians declare the destination before it runs (runbook §4.2)';
/** Said with every vault proposal or execution a watch-only monitor cannot check against the co-signer's audit log (runbook §8, §9). */
export const WATCH_ONLY_ADVICE = "Compare with the co-signer's own page for the same proposal id: if that one is routine, this is routine; "
  + 'if there is none and nobody announced the move, treat it as not co-signed (runbook §8).';
/** Said with every urgent registry, factory, payout or escrow event that has no advice of its own (runbook §8). */
export const CHECK_ANNOUNCED_ADVICE = 'check that it was planned and announced (runbook §8)';
/** Said with every rescue event on a vault: rescues are manual incident procedures (runbook §4.2). */
export const RESCUE_ADVICE = 'a rescue is a manual incident procedure the co-signer never signs: unless it was announced, a guardian vetoes its target (runbook §4.2)';

/**
 * How a page ends. `ours` is whether the co-signer signed the proposal: true is routine, false is urgent
 * with `advice`, null is a watch-only monitor, which cannot know. `advice` is the existing text said when it was not.
 */
function coSigned(ours: boolean | null, advice: string): string {
  if (ours === null) return `Co-signed by us: not checked (watch-only). ${WATCH_ONLY_ADVICE}`;
  return ours ? 'Co-signed by us: yes. Routine: no action needed.' : `Co-signed by us: NO. ACTION NEEDED: ${advice}.`;
}

/** What a page that needs a human says: the advice it carries, introduced so it cannot be missed. */
const actionNeeded = (advice: string) => `ACTION NEEDED: ${advice}.`;

/** Event arguments that hold a token amount: shown in tokens with the base units beside them. */
const AMOUNT_ARGS = new Set(['amount', 'value', 'previous', 'current', 'gross', 'fee', 'net']);

function describe(ev: ethers.LogDescription, token?: TokenFormat): string {
  return `${ev.name}(${ev.fragment.inputs.map((p, i) => {
    const v = ev.args[i];
    if (token && p.type === 'uint256' && AMOUNT_ARGS.has(p.name) && typeof v === 'bigint') return `${p.name}=${tokenAmount(v, token)}`;
    return `${p.name}=${p.type === 'bytes32' && ROLES.has(v) ? ROLES.get(v) : fmt(v)}`;
  }).join(', ')})`;
}

/** The provider surface the EVM monitor needs (an ethers Provider fits). */
export interface EvmLogSource { getLogs(filter: ethers.Filter): Promise<ethers.Log[]> }
export interface EvmHeadSource extends EvmLogSource {
  getBlock(tag: 'latest'): Promise<{ number: number; timestamp: number } | null>;
}
/**
 * The vaults whose logs the Sepolia watch reads, lower-case: every vault
 * SEPOLIA_FACTORY created (VaultCreated) and every vault the registry lists
 * as factory-built (Announced with kind Vault, which only announceVault
 * emits: the same set as registry.factoryBuilt, whichever factory holds
 * FACTORY_ROLE). Learnt from the registry's and the factory's own logs, which
 * the watch reads anyway, up to block `syncedTo`; `save` persists both
 * beside the cursor (knownVaults). An address is never dropped: a retired
 * vault may still hold reserves.
 */
export interface KnownVaults { addresses: Set<string>; syncedTo: number; save: () => void }

/**
 * The known vaults saved at `path` for this registry and factory. A missing
 * file, an unreadable one, or one without a valid vault list (a list in which
 * every entry is an address) counts as missing: the list is read again from
 * `startBlock`. Keeping a `syncedTo` beside a list that lost entries would
 * leave those vaults unwatched for good. A file written for another registry
 * or factory is read again from `startBlock` too, keeping the vaults it holds.
 * Slower, never blind; each case is logged. Written whole to a temporary file
 * and renamed, so a crash leaves the old file or the new one.
 */
export function knownVaults(path: string, registry: string, factory: string, startBlock: number, label = 'Sepolia'): KnownVaults {
  const source = `${registry}/${factory}`.toLowerCase();
  const again = (why: string) => console.error(`${path}: ${why}; the ${label} vault list is read again from block ${startBlock}`);
  let saved: { source?: unknown; syncedTo?: unknown; vaults?: unknown } = {};
  if (existsSync(path)) {
    let parsed: unknown;
    let json = true;
    try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { json = false; }
    const v = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { vaults?: unknown }).vaults : undefined;
    if (!json) {
      again('not readable JSON');
    } else if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && ethers.isAddress(x))) {
      again('no valid vault list'); // {}, null, [], a number, a wrong shape: each one is logged and rebuilt
    } else {
      saved = parsed as typeof saved;
      if (saved.source !== source) again('written for another registry or factory');
    }
  }
  const addresses = new Set((Array.isArray(saved.vaults) ? saved.vaults as string[] : []).map((v) => v.toLowerCase()));
  const syncedTo = saved.source === source && typeof saved.syncedTo === 'number' && Number.isSafeInteger(saved.syncedTo)
    && saved.syncedTo >= startBlock - 1 ? saved.syncedTo : startBlock - 1;
  const k: KnownVaults = {
    addresses, syncedTo,
    save: () => {
      writeFileSync(`${path}.tmp`, JSON.stringify({ source, syncedTo: k.syncedTo, vaults: [...k.addresses] }), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    },
  };
  return k;
}

/** How a chain's pages and start-up errors name it: its label, its env prefix, and its alert threshold's variable. */
export interface EvmNames { label: string; prefix: string; alertVar: string }
/** Sepolia's, as every page said before there were other chains. */
export const SEPOLIA_NAMES: EvmNames = { label: 'Sepolia', prefix: 'SEPOLIA', alertVar: 'PAYOUT_ALERT_ABOVE' };

export interface EvmWatch {
  registry: string; factory: string;
  /** The vaults whose Proposed / RescueProposed / AdminRescueCosigned logs are read; grows as the watch reads. */
  vaults: KnownVaults;
  /** The RedemptionPayout, the DepositEscrow and the reserve token the payout pays out. */
  payout: string; escrow: string; token: string;
  /** Token base units: a transfer out of the payout above this pages. */
  payoutAlertAbove: bigint;
  /** The payout's immutable feeBps, read at start: a MaxPayoutSet is re-checked against the threshold with it. */
  payoutFeeBps: bigint;
  /** A guardian's watcher: no audit log of what the co-signer signed. */
  watchOnly?: boolean;
  /** The reserve token's decimals and the symbol its amounts are shown with (<PREFIX>_DECIMALS); 6 and USDC when unset. */
  decimals?: number;
  symbol?: string;
  /** The chain's network id, which the audit log files its signatures under; Sepolia when unset. */
  network?: string;
  /** How its pages name it; Sepolia's when unset. */
  names?: EvmNames;
  /** The widest log window asked of its RPC; EVM_SPAN when unset, never more. */
  span?: number;
  /** The chain's own confirmation depth (its registry entry): read that far behind the head, and never less than EVM_CONFIRMATIONS. */
  confirmations?: number;
}

const rpcRead = <T>(p: Promise<T>, what: string) => timed(p, RPC_TIMEOUT_MS, what);

/** The RedemptionPayout views the start-up check reads (an ethers Contract fits). */
export interface PayoutView { token(): Promise<string>; maxPayout(): Promise<bigint>; feeBps(): Promise<bigint> }

/**
 * The float watch sees token transfers, and RedemptionPayout caps the GROSS:
 * a payment of `maxPayout` sends `maxPayout - floor(maxPayout * feeBps / 10000)`
 * to the customer and the fee to the fee vault, as two transfers. Unless the
 * threshold is below that net leg, a stolen payer key paying maxPayout at a
 * time never pages. Returns the page to send, or null when the threshold
 * catches a max payout.
 */
export function payoutAlertProblem(payoutAlertAbove: bigint, maxPayout: bigint, feeBps: bigint, names: EvmNames = SEPOLIA_NAMES): string | null {
  const net = maxPayout - (maxPayout * feeBps) / 10_000n;
  if (payoutAlertAbove < net) return null;
  return `${names.label} payout: ${names.alertVar} does not catch a max payout: lower it. `
    + `(threshold ${payoutAlertAbove}, maxPayout ${maxPayout}, fee ${feeBps} bps: a max payout's net leg is ${net}; `
    + `set ${names.alertVar} below ${net} base units and restart the co-signer)`;
}

/**
 * At start: the float watch reads the chain's token's transfers (<PREFIX>_TOKEN) out of the payout,
 * so the payout must pay out that token, or this throws Misconfigured and the service exits.
 * A threshold that misses a max payout does not stop the service: the problem
 * is returned for the monitor to page URGENT, and signing carries on. A read
 * that fails or times out throws as it came (start.ts chainStart: that chain
 * is left out and its checks are tried again).
 * Returns the immutable feeBps, which MaxPayoutSet re-checks need.
 */
export async function checkPayout(payout: PayoutView, token: string, payoutAlertAbove: bigint, names: EvmNames = SEPOLIA_NAMES)
  : Promise<{ feeBps: bigint; problem: string | null }> {
  const [paysOut, max, bps] = await Promise.all([
    rpcRead(payout.token(), 'token'), rpcRead(payout.maxPayout(), 'maxPayout'), rpcRead(payout.feeBps(), 'feeBps'),
  ]);
  if (ethers.getAddress(paysOut) !== ethers.getAddress(token)) {
    throw new Misconfigured(`${names.prefix}_PAYOUT pays out ${paysOut}, not ${names.prefix}_TOKEN ${token}`);
  }
  const feeBps = BigInt(bps);
  return { feeBps, problem: payoutAlertProblem(payoutAlertAbove, BigInt(max), feeBps, names) };
}

/**
 * getLogs failures that mean "this range holds more than the provider returns
 * for one query" (Infura's 10,000-result cap, response-size caps), not "the
 * RPC is down". ethers wraps the node's error, so its inner error and info
 * are searched too.
 */
const OVERFULL = ['query returned more than', 'response size', 'too large', 'limit exceeded', '-32005'];
export function isOverfull(e: unknown): boolean {
  const text = (x: unknown, depth: number): string => {
    if (depth > 3 || x === null || x === undefined) return '';
    if (typeof x !== 'object') return String(x);
    const o = x as Record<string, unknown>;
    return ['message', 'shortMessage', 'code'].map((k) => (o[k] === undefined ? '' : String(o[k]))).join(' ')
      + ` ${text(o.error, depth + 1)} ${text(o.info, depth + 1)}`;
  };
  const t = text(e, 0).toLowerCase();
  return OVERFULL.some((m) => t.includes(m));
}

/**
 * A single block for which the RPC still refuses a log query with one of the
 * OVERFULL errors. Those also match some providers' rate limits, so this
 * blames the query, not the block. Never skipped: the cursor stops just
 * before the earliest such block and the watch stalls (paged) until the RPC
 * answers, or a human reads that block another way.
 */
export class OverfullBlock extends Stalled {
  constructor(readonly block: number, cause: unknown) {
    super(`the RPC refused the log query (too many results, or rate limited) at block ${block}; the watch stops before it `
      + `(${cause instanceof Error ? cause.message : String(cause)})`);
  }
}

/**
 * Every log matching `filter` in blocks [from, to]. A range too full for the
 * provider is split in two, down to single blocks, instead of being retried
 * whole on every pass: anyone can emit logs, and one over-full range would
 * otherwise blind the watch for good. Logs come back in block order.
 */
async function logsIn(src: EvmLogSource, filter: Omit<ethers.Filter, 'fromBlock' | 'toBlock'>, from: number, to: number): Promise<ethers.Log[]> {
  try {
    return await rpcRead(src.getLogs({ ...filter, fromBlock: from, toBlock: to }), 'getLogs');
  } catch (e) {
    if (!isOverfull(e)) throw e;
    if (from >= to) throw new OverfullBlock(from, e);
    const mid = Math.floor((from + to) / 2);
    return [...await logsIn(src, filter, from, mid), ...await logsIn(src, filter, mid + 1, to)];
  }
}

/** Addresses per vault-log query: providers cap the address list of one filter. */
const VAULT_BATCH = 100;

/** Adds the vault a VaultCreated (factory) or a vault Announced (registry) log names to `vaults`. */
function learnVault(w: EvmWatch, l: ethers.Log): void {
  const at = l.address.toLowerCase();
  if (at === w.factory.toLowerCase()) {
    const ev = FACTORY.parseLog(l);
    if (ev?.name === 'VaultCreated') w.vaults.addresses.add(String(ev.args.vault).toLowerCase());
  } else if (at === w.registry.toLowerCase()) {
    const ev = REGISTRY.parseLog(l);
    if (ev?.name === 'Announced' && BigInt(ev.args.kind) === KIND_VAULT) w.vaults.addresses.add(String(ev.args.who).toLowerCase());
  }
}

/** The reserve token as this chain's pages show it. */
const evmToken = (w: EvmWatch): TokenFormat => ({ decimals: w.decimals ?? EVM_TOKEN.decimals, symbol: w.symbol ?? EVM_TOKEN.symbol });

/** The role an address plays in this watch, for the pages: null when the monitor has no name for it. */
function evmRole(w: EvmWatch, address: string): string | null {
  const a = address.toLowerCase();
  if (a === w.escrow.toLowerCase()) return 'the escrow';
  if (a === w.payout.toLowerCase()) return 'the payout wallet';
  if (w.vaults.addresses.has(a)) return 'vault';
  if (a === w.registry.toLowerCase()) return 'the registry';
  if (a === w.factory.toLowerCase()) return 'the factory';
  if (a === w.token.toLowerCase()) return 'the reserve token contract';
  return null;
}

/**
 * Page on everything in blocks [fromBlock, toBlock] (`shared`: the pass's unknown-sender counter, flushed by the caller). Throws (cursor must not
 * move) if any read or page fails. Every log of the range is read before the
 * first page, so a range that fails to read has paged nothing.
 */
export async function pollEvm(src: EvmLogSource, w: EvmWatch, audit: AuditLog, page: Page, fromBlock: number, toBlock: number,
  shared?: UnknownSenders): Promise<void> {
  const n = w.names ?? SEPOLIA_NAMES;
  const network = w.network ?? EVM_NETWORK;
  const token = evmToken(w);
  const who = (address: unknown) => named(evmRole(w, String(address)), String(address));
  const contracts = new Map<string, [string, ethers.Interface]>([
    [w.registry.toLowerCase(), ['registry', REGISTRY]],
    [w.factory.toLowerCase(), ['factory', FACTORY]],
    [w.payout.toLowerCase(), ['payout', PAYOUT]],
    [w.escrow.toLowerCase(), ['escrow', ESCROW]],
  ]);
  const admin = [w.registry, w.factory, w.payout, w.escrow];
  const adminLogs = await logsIn(src, { address: admin }, fromBlock, toBlock);
  // A vault created in this range is read from this range on.
  for (const l of adminLogs) learnVault(w, l);
  const transfer = ERC20.getEvent('Transfer')!.topicHash;
  const floatLogs = await logsIn(src, { address: w.token, topics: [transfer, ethers.zeroPadValue(w.payout, 32)] }, fromBlock, toBlock);
  const topics = ['Proposed', 'RescueProposed', 'AdminRescueCosigned', 'Executed', 'Cancelled'].map((n) => VAULT.getEvent(n)!.topicHash);
  const vaults = [...w.vaults.addresses];
  const vaultLogs: ethers.Log[] = [];
  for (let i = 0; i < vaults.length; i += VAULT_BATCH) {
    const batch = vaults.slice(i, i + VAULT_BATCH);
    vaultLogs.push(...await logsIn(src, { address: batch, topics: [topics] }, fromBlock, toBlock));
    // The reserve token arriving in a vault: filtered by recipient (topics[2]), not every transfer of the token.
    vaultLogs.push(...await logsIn(src, { address: w.token, topics: [transfer, null, batch.map((v) => ethers.zeroPadValue(v, 32))] }, fromBlock, toBlock));
  }
  vaultLogs.sort((x, y) => x.blockNumber - y.blockNumber || (x.index ?? 0) - (y.index ?? 0));

  for (const l of adminLogs) {
    const known = contracts.get(l.address.toLowerCase());
    if (!known) continue;
    const [name, iface] = known;
    const ev = iface.parseLog(l);
    const where = `${n.label} ${name}`;
    if (!ev) {
      await page(`${where} emitted an unrecognised event (topic ${l.topics[0]}): this monitor cannot read it. `
        + `${actionNeeded('look the transaction up on the chain explorer and check what it did')} (tx ${l.transactionHash})`, true);
      continue;
    }
    if (TRAFFIC.has(ev.name)) continue;
    const advice = name === 'factory' && ev.name === 'KeysChanged' ? KEYS_CHANGED_ADVICE
      : name === 'escrow' && ev.name === 'RoleChangeScheduled' ? ESCROW_ROLE_CHANGE_ADVICE : CHECK_ANNOUNCED_ADVICE;
    const routine = ROUTINE.has(ev.name);
    await page(`${where} ${describe(ev, token)}. ${routine ? 'Routine: no action needed.' : actionNeeded(advice)} (tx ${l.transactionHash})`, !routine);
    if (name === 'payout' && (ev.name === 'MaxPayoutSet' || ev.name === 'MaxPayoutScheduled')) {
      const max = (ev.name === 'MaxPayoutSet' ? ev.args.current : ev.args.value) as bigint;
      const problem = payoutAlertProblem(w.payoutAlertAbove, max, w.payoutFeeBps, n);
      if (problem) await page(problem, true);
    }
  }

  // The float leaving the payout, whichever function moved it.
  for (const l of floatLogs) {
    if (l.address.toLowerCase() !== w.token.toLowerCase()) continue;
    const ev = ERC20.parseLog(l);
    if (!ev || String(ev.args.from).toLowerCase() !== w.payout.toLowerCase()) continue;
    const value = ev.args.value as bigint;
    if (value <= w.payoutAlertAbove) continue;
    await page(`${n.label}: the payout wallet ${ev.args.from} sent ${tokenAmount(value, token)} to ${who(ev.args.to)}, above the ${n.alertVar} `
      + `threshold of ${tokenAmount(w.payoutAlertAbove, token)}. ${actionNeeded(FLOAT_ADVICE)} (tx ${l.transactionHash})`, true);
  }

  // One counter per pass: evmStep passes its own across every window it reads; a direct call is one pass.
  const strangers = shared ?? unknownSenders(page, n.label, token);
  for (const l of vaultLogs) {
    const addr = l.address.toLowerCase();
    if (addr === w.token.toLowerCase()) {
      const t = ERC20.parseLog(l);
      const to = t ? String(t.args.to).toLowerCase() : '';
      if (!t || !w.vaults.addresses.has(to)) continue; // the RPC answered beyond the filter
      const from = String(t.args.from).toLowerCase();
      const source = from === w.escrow.toLowerCase() ? 'the escrow' : from === w.payout.toLowerCase() ? 'the payout wallet'
        : w.vaults.addresses.has(from) ? 'vault' : null;
      const text = source
        ? `${n.label}: vault ${t.args.to} received ${tokenAmount(t.args.value, token)} from ${named(source, t.args.from)}. Routine: no action needed. (tx ${l.transactionHash})`
        : `${n.label}: vault ${t.args.to} received ${tokenAmount(t.args.value, token)} from ${who(t.args.from)}, which is not the escrow, the payout wallet or a watched vault. `
          + `${actionNeeded(RECEIVED_ADVICE)} (tx ${l.transactionHash})`;
      if (source === null) await strangers.page(text, t.args.value);
      else await page(text, false);
      continue;
    }
    if (!w.vaults.addresses.has(addr)) continue; // the RPC answered beyond the filter
    const ev = VAULT.parseLog(l);
    if (!ev) continue;
    if (ev.name === 'Proposed') {
      const ours = w.watchOnly ? null : audit.proposalsSigned(network).has(`${addr}:${String(ev.args.id).toLowerCase()}`);
      await page(`${n.label}: vault ${l.address} proposed to move ${tokenAmount(ev.args.amount, token)} to ${who(ev.args.to)}. `
        + `It runs at ${when(ev.args.readyAt)} unless it is cancelled before then. ${coSigned(ours, PROPOSED_ADVICE)} `
        + `(proposal id ${ev.args.id}, tx ${l.transactionHash})`, ours === false);
    } else if (ev.name === 'Executed') {
      const ours = w.watchOnly ? null : audit.proposalsSigned(network).has(`${addr}:${String(ev.args.id).toLowerCase()}`);
      await page(`${n.label}: vault ${l.address} moved ${tokenAmount(ev.args.amount, token)} to ${who(ev.args.to)}. ${coSigned(ours, EXECUTED_ADVICE)} `
        + `(proposal id ${ev.args.id}, tx ${l.transactionHash})`, ours === false);
    } else if (ev.name === 'Cancelled') {
      await page(`${n.label}: a pending transfer was cancelled in vault ${l.address}. ${actionNeeded(CANCELLED_ADVICE)} `
        + `(proposal id ${ev.args.id}, tx ${l.transactionHash})`, true);
    } else {
      await page(`${n.label}: vault ${l.address} ${describe(ev)}. ${actionNeeded(RESCUE_ADVICE)} (tx ${l.transactionHash})`, true);
    }
  }
  if (!shared) await strangers.flush();
}

/**
 * Blocks behind the head before a block is read, so a short reorg cannot hide
 * an event behind the cursor: at least this many on every chain, more where
 * the chain's own depth is deeper (EvmWatch.confirmations: Arbitrum, BNB, Amoy).
 */
export const EVM_CONFIRMATIONS = 12;
const EVM_SPAN = 2000;
/** Chunks per pass, so a watch far behind reports "not caught up" instead of running one endless pass. */
const EVM_CHUNKS_PER_STEP = 20;

/**
 * One EVM pass: read up to the confirmed head and advance the cursor only
 * past chunks that were fully read AND paged. Returns true when caught up;
 * throws Stalled, after reading what it can, when the head is stale (`head`)
 * or a single block cannot be read (OverfullBlock: the cursor stops just
 * before it). A vault list behind the cursor (a first run of this version,
 * a new factory, a lost file) is first caught up, without paging, from the
 * registry's and the factory's logs.
 * `pending` holds start-up warnings: each is paged URGENT first and removed
 * only once delivered, so an undelivered one fails the pass and is tried again.
 */
export async function evmStep(src: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  cur: { lastDone: number }, onCursor: (block: number) => void, pending: string[] = [],
  head: HeadCheck = headWatch(DEFAULT_MAX_HEAD_AGE_SECS), strangers: UnknownSenders = unknownSenders(page, (w.names ?? SEPOLIA_NAMES).label, evmToken(w))): Promise<boolean> {
  const span = Math.min(EVM_SPAN, w.span ?? EVM_SPAN);
  while (pending.length > 0) {
    await page(pending[0], true);
    pending.shift();
  }
  // The head and the logs must come from the same node: behind a load
  // balancer, a backend that lags can answer getLogs for blocks it does not
  // have yet with nothing, and the cursor would pass them. Unlike Stellar's
  // getEvents, an EVM getLogs answer does not say how far its node had got,
  // so this cannot be checked here: the runbook requires SEPOLIA_RPC to be a
  // single node, not a balanced endpoint.
  const latest = await rpcRead(src.getBlock('latest'), 'getBlock');
  if (!latest) throw new Error('the RPC has no latest block');
  const stale = head(latest.number, latest.timestamp);
  const confirmed = latest.number - Math.max(EVM_CONFIRMATIONS, w.confirmations ?? 0);
  let budget = EVM_CHUNKS_PER_STEP;
  const created = [FACTORY.getEvent('VaultCreated')!.topicHash, REGISTRY.getEvent('Announced')!.topicHash];
  for (; budget > 0 && w.vaults.syncedTo < cur.lastDone; budget--) {
    const to = Math.min(cur.lastDone, w.vaults.syncedTo + span);
    for (const l of await logsIn(src, { address: [w.registry, w.factory], topics: [created] }, w.vaults.syncedTo + 1, to)) learnVault(w, l);
    w.vaults.syncedTo = to;
    w.vaults.save();
  }
  /** The vault list first, then the cursor: a crash between the two saves leaves the list ahead, never behind. */
  const done = (to: number) => {
    w.vaults.syncedTo = Math.max(w.vaults.syncedTo, to);
    w.vaults.save();
    cur.lastDone = to;
    onCursor(to);
  };
  // The unknown-sender summary of everything this step read goes out once, before the step ends or stalls.
  try {
    for (; budget > 0 && w.vaults.syncedTo >= cur.lastDone && confirmed > cur.lastDone; budget--) {
      const from = cur.lastDone + 1;
      const to = Math.min(confirmed, cur.lastDone + span);
      try {
        await pollEvm(src, w, audit, page, from, to, strangers);
      } catch (e) {
        if (!(e instanceof OverfullBlock) || e.block <= from) throw e;
        // Everything before the EARLIEST unreadable block is read and paged (another query of the chunk
        // may fail earlier than the first one did); the watch then stalls on that block.
        let first = e;
        for (;;) {
          try {
            await pollEvm(src, w, audit, page, from, first.block - 1, strangers);
            done(first.block - 1);
            break;
          } catch (e2) {
            if (!(e2 instanceof OverfullBlock)) throw e2;
            first = e2; // strictly earlier than before: the range read was [from, first.block - 1]
            if (first.block <= from) break;
          }
        }
        throw first;
      }
      done(to);
    }
  } catch (e) {
    await strangers.flush().catch((e2) => console.error(`${(w.names ?? SEPOLIA_NAMES).label} unknown-sender summary not delivered:`, e2 instanceof Error ? e2.message : e2));
    throw e;
  }
  await strangers.flush();
  if (stale) throw new Stalled(stale);
  return cur.lastDone >= confirmed;
}

/** One EVM chain's watch, one pass per call (see runMonitor); its pages and stalls carry the chain's name. */
export function evmTick(provider: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (block: number) => void, stallMs: number, pending: string[] = [],
  maxHeadAgeSecs = DEFAULT_MAX_HEAD_AGE_SECS, failGraceMs = 0): () => Promise<boolean> {
  const cur = { lastDone };
  const head = headWatch(maxHeadAgeSecs);
  const label = (w.names ?? SEPOLIA_NAMES).label;
  const strangers = unknownSenders(page, label, evmToken(w)); // kept across passes: a summary owed stays owed
  return ticker(label, () => evmStep(provider, w, audit, page, cur, onCursor, pending, head, strangers), page, stallMs, Date.now, failGraceMs);
}

// ---------------- Stellar ----------------

export interface StellarEventSource { getEvents(request: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> }
export interface StellarHeadSource extends StellarEventSource {
  /** `closeTime`: the ledger's close time, unix seconds as a string (Stellar RPC getLatestLedger). */
  getLatestLedger(): Promise<{ sequence: number; closeTime: string }>;
  getHealth(): Promise<{ oldestLedger: number }>;
}
export interface StellarWatch {
  registry: string; fromRegistry: (contract: string) => Promise<boolean>;
  /** The rail's Stellar Asset Contract (STELLAR_ASSET_CONTRACT): its transfers to a registry-built vault page as received. */
  asset: string;
  /** The hot wallet (STELLAR_HOT), the Stellar side's payout: a transfer from it into a vault is the routine refill. */
  hot: string;
  /** A guardian's watcher: no audit log of what the co-signer signed. */
  watchOnly?: boolean;
  /** The asset's decimals (STELLAR_DECIMALS) and the symbol its amounts are shown with; 7 and USDC when unset. */
  decimals?: number;
  symbol?: string;
}

/** What each registry event means, in the words of the runbook's Stellar registry table. */
const STELLAR_REGISTRY_MEANING: Record<string, string> = {
  announced: 'a vault or a destination was announced',
  removed: 'a vault or a destination was removed',
  compromis: 'an address was declared compromised',
  cmp_vote: 'a guardian voted to declare an address compromised; nothing changes until the declaration completes',
  veto: 'a vault was vetoed as a rescue target',
  crt_add: 'a vault creator was added',
  crt_rm: 'a vault creator was removed',
  grd_add: 'a guardian was added',
  grd_rm: 'a guardian removal was scheduled',
  grd_lapse: 'a scheduled guardian removal lapsed and was cleared',
  grd_out: 'a scheduled guardian removal became final',
  keys: 'the co-signer and cold keys stamped into every new vault were changed',
};
/** What each vault event that is not a proposal or an execution means. */
const STELLAR_VAULT_MEANING: Record<string, string> = {
  rescue: 'a rescue was proposed',
  cosigned: 'a guardian co-signed an admin rescue',
  cancelled: 'a pending transfer was cancelled',
};

const sym = (s: string) => nativeToScVal(s, { type: 'symbol' }).toXDR('base64');
const native = (v: xdr.ScVal | undefined) => (v === undefined ? undefined : scValToNative(v));

/**
 * Every event matching `filters` in ledgers [start, head], following the
 * cursor across pages. `seen.latest` is lowered to the lowest latestLedger
 * any response reports: the ledgers the answering backend actually had.
 */
async function* eventsIn(src: StellarEventSource, filters: rpc.Api.EventFilter[], start: number, head: number, limit: number,
  seen: { latest: number }) {
  const note = (r: rpc.Api.GetEventsResponse) => {
    const l = Number(r.latestLedger);
    seen.latest = Number.isFinite(l) ? Math.min(seen.latest, l) : -Infinity; // no latestLedger: trust no ledger
  };
  let r = await rpcRead(src.getEvents({ startLedger: start, filters, limit }), 'getEvents');
  note(r);
  for (;;) {
    let pastHead = false;
    for (const e of r.events) {
      if (e.ledger > head) { pastHead = true; break; }
      if (e.inSuccessfulContractCall !== false) yield e;
    }
    if (pastHead || r.events.length < limit) return;
    r = await rpcRead(src.getEvents({ cursor: r.cursor, filters, limit }), 'getEvents');
    note(r);
  }
}

/**
 * Page on everything in ledgers [startLedger, head]. Throws (cursor must not
 * move) if any read or page fails. Returns the last ledger the reads really
 * covered: `head`, or less when a getEvents answer says its backend only had
 * ledgers up to an earlier one. Behind a load balancer, getLatestLedger and
 * getEvents can reach different backends; one that lags returns fewer events
 * than exist and looks complete, so the cursor must stop where it said it
 * stopped. (An event past that ledger, from a backend that had it, may then
 * be paged twice: a duplicate, never a loss.)
 */
export async function pollStellar(src: StellarEventSource, w: StellarWatch, audit: AuditLog, page: Page,
  startLedger: number, head: number, pageSize = 200): Promise<number> {
  const seen = { latest: Infinity };
  const token: TokenFormat = { decimals: w.decimals ?? STELLAR_TOKEN.decimals, symbol: w.symbol ?? STELLAR_TOKEN.symbol };
  for await (const e of eventsIn(src, [{ type: 'contract', contractIds: [w.registry] }], startLedger, head, pageSize, seen)) {
    const name = String(native(e.topic[0]));
    const who = e.topic[1] ? ` ${fmt(native(e.topic[1]))}` : '';
    const meaning = STELLAR_REGISTRY_MEANING[name] ?? 'this monitor does not recognise this event';
    await page(`Stellar registry ${name}:${who} ${fmt(native(e.value))} (${meaning}). `
      + `${actionNeeded(name === 'keys' ? KEYS_CHANGED_ADVICE : CHECK_ANNOUNCED_ADVICE)} (tx ${e.txHash})`, true);
  }

  // stellar-rpc takes at most 5 topic filters per filter (tests pin this): a sixth vault event needs a second filter.
  const vaultTopics = ['proposed', 'rescue', 'cosigned', 'executed', 'cancelled'].map((n) => [sym(n), '*']);
  const built = new Map<string, boolean>();
  /** The role an address plays, for the pages; only what is already known (no extra read): a registry-built vault is one the pass has checked. */
  const role = (a: string, vault?: string): string | null => (a === w.hot ? 'the hot wallet' : a === w.registry ? 'the registry'
    : a === w.asset ? 'the reserve asset contract' : a === vault || built.get(a) === true ? 'vault' : null);
  /** A failed read aborts the pass rather than skipping the contract's events. */
  const isBuilt = async (contract: string) => {
    if (!built.has(contract)) built.set(contract, await rpcRead(w.fromRegistry(contract), 'from_registry'));
    return built.get(contract)!;
  };
  /** A destination's role: what the pass already knows, else (for a contract) one best-effort registry read; a failed read only leaves it unnamed. */
  const destination = async (a: string, vault: string): Promise<string> => {
    let r = role(a, vault);
    if (r === null && a.startsWith('C')) {
      try { r = (await isBuilt(a)) ? 'vault' : null; } catch { r = null; }
    }
    return named(r, a);
  };
  for await (const e of eventsIn(src, [{ type: 'contract', topics: vaultTopics }], startLedger, head, pageSize, seen)) {
    const vault = e.contractId?.contractId() ?? '';
    if (!vault || vault === w.registry) continue;
    if (!await isBuilt(vault)) continue;
    const name = String(native(e.topic[0]));
    const id = Buffer.from(native(e.topic[1]) as Uint8Array).toString('hex');
    if (name === 'proposed') {
      const [to, amount, readyAt] = native(e.value) as [string, bigint, bigint];
      const ours = w.watchOnly ? null : audit.proposalsSigned(STELLAR_NETWORK).has(`${vault}:${id}`);
      await page(`Stellar: vault ${vault} proposed to move ${tokenAmount(amount, token)} to ${await destination(to, vault)}. `
        + `It runs at ${when(readyAt)} unless it is cancelled before then. ${coSigned(ours, PROPOSED_ADVICE)} `
        + `(proposal id ${id}, tx ${e.txHash})`, ours === false);
    } else if (name === 'executed') {
      const [to, amount] = native(e.value) as [string, bigint];
      const ours = w.watchOnly ? null : audit.proposalsSigned(STELLAR_NETWORK).has(`${vault}:${id}`);
      await page(`Stellar: vault ${vault} moved ${tokenAmount(amount, token)} to ${await destination(to, vault)}. ${coSigned(ours, EXECUTED_ADVICE)} `
        + `(proposal id ${id}, tx ${e.txHash})`, ours === false);
    } else {
      const meaning = STELLAR_VAULT_MEANING[name] ?? `the vault reported ${name}`;
      const advice = name === 'cancelled' ? CANCELLED_ADVICE : RESCUE_ADVICE;
      await page(`Stellar: vault ${vault}: ${meaning} (id ${id}, by ${fmt(native(e.value))}). ${actionNeeded(advice)} (tx ${e.txHash})`, true);
    }
  }

  // The rail asset arriving in a vault: the SAC's transfer events (topics "transfer", from, to[, asset]; data the
  // amount, or a map holding it when the recipient is muxed), read by asset and kept when `to` is a registry-built contract.
  const strangers = unknownSenders(page, 'Stellar', token);
  const move = sym('transfer');
  const arrivals = [{ type: 'contract' as const, contractIds: [w.asset], topics: [[move, '*', '*'], [move, '*', '*', '*']] }];
  for await (const e of eventsIn(src, arrivals, startLedger, head, pageSize, seen)) {
    if (e.contractId?.contractId() !== w.asset || e.topic.length < 3 || native(e.topic[0]) !== 'transfer') continue;
    const [from, to] = [native(e.topic[1]), native(e.topic[2])];
    if (typeof from !== 'string' || typeof to !== 'string' || !to.startsWith('C')) continue; // only a contract can be a vault
    if (!await isBuilt(to)) continue;
    const data = native(e.value);
    const amount = typeof data === 'bigint' ? data : (data as { amount?: bigint } | undefined)?.amount;
    const source = from === w.hot ? 'the hot wallet' : from.startsWith('C') && await isBuilt(from) ? 'vault' : null;
    const shown = amount === undefined ? `an amount this monitor could not read (${fmt(data)})` : tokenAmount(amount, token);
    const text = source
      ? `Stellar: vault ${to} received ${shown} from ${named(source, from)}. Routine: no action needed. (tx ${e.txHash})`
      : `Stellar: vault ${to} received ${shown} from ${named(role(from), from)}, which is not the hot wallet or a registry-built vault. `
        + `${actionNeeded(RECEIVED_ADVICE)} (tx ${e.txHash})`;
    if (source === null) await strangers.page(text, amount); // an unreadable amount is counted, not summed
    else await page(text, false);
  }
  await strangers.flush();
  return Math.min(head, seen.latest);
}

/**
 * One Stellar pass. If the cursor is older than the oldest ledger the RPC
 * still holds, those events are gone for good: page the gap (urgently, and
 * before moving, so an undelivered page leaves the cursor where it was), then
 * resume at the oldest ledger instead of failing forever. Throws Stalled,
 * after reading what it can, when the head is stale (`check`).
 */
export async function stellarStep(src: StellarHeadSource, w: StellarWatch, audit: AuditLog, page: Page,
  cur: { lastDone: number }, onCursor: (ledger: number) => void, pageSize = 200,
  check: HeadCheck = headWatch(DEFAULT_MAX_HEAD_AGE_SECS)): Promise<boolean> {
  const latest = await rpcRead(src.getLatestLedger(), 'getLatestLedger');
  const head = latest.sequence;
  const stale = check(head, latest.closeTime === '' ? Number.NaN : Number(latest.closeTime));
  const { oldestLedger } = await rpcRead(src.getHealth(), 'getHealth');
  if (cur.lastDone + 1 < oldestLedger) {
    await page(`Stellar monitor: ledgers ${cur.lastDone + 1}..${oldestLedger - 1} were never watched `
      + `(older than the RPC retains), so nothing that happened in them was paged; it resumes at ledger ${oldestLedger}. `
      + actionNeeded('check those ledgers by hand'), true);
    cur.lastDone = oldestLedger - 1;
    onCursor(cur.lastDone);
  }
  if (head > cur.lastDone) {
    // Never past the ledger the events backend itself reported (pollStellar).
    const reached = await pollStellar(src, w, audit, page, cur.lastDone + 1, head, pageSize);
    if (reached > cur.lastDone) {
      cur.lastDone = reached;
      onCursor(reached);
    }
  }
  if (stale) throw new Stalled(stale);
  return cur.lastDone >= head;
}

/** The Stellar watch, one pass per call (see runMonitor). */
export function stellarTick(server: StellarHeadSource, w: StellarWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (ledger: number) => void, stallMs: number,
  maxHeadAgeSecs = DEFAULT_MAX_HEAD_AGE_SECS, failGraceMs = 0): () => Promise<boolean> {
  const cur = { lastDone };
  const head = headWatch(maxHeadAgeSecs);
  return ticker('Stellar', () => stellarStep(server, w, audit, page, cur, onCursor, undefined, head), page, stallMs, Date.now, failGraceMs);
}
