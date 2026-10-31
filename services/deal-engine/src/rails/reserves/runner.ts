import { randomBytes, randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { NotSent } from '../outcome';
import { planReserves, type Action, type Policy, type RailState, type VaultState } from './plan';
import { atRiskLine, classifyStamped, ForeignStampedKeys, foreignVaultLine, isMovable, isSettlxPair, quarantinedVaultLine, type ExpectedKeys } from './stamped-keys';

/**
 * Carries out the reserve plan on one rail, and runs moves that are due.
 *
 * Everything is recorded before or as it is done: a vault is stored before
 * it is used, a transfer out is stored with its once-only reference before
 * it is proposed, and a move is marked executed only after the chain did it.
 * A pass that dies half-way is repeated: the plan is recomputed from what the
 * chain and the records say, and a reference already proposed or executed is
 * recognised as such by the driver.
 *
 * A transfer out is recorded UNCONFIRMED, with `readyAt` set to a deadline
 * past which its proposal can no longer land. It stays unconfirmed until the
 * chain answers: a confirmed proposal takes the chain's own ready time; a
 * proposal that certainly never reached the chain (NotSent) is FAILED at
 * once; any other failure leaves the outcome unknown, and the next pass looks
 * the transfer up on the chain. Pending: an ordinary proposed move. Spent:
 * done. Absent past the deadline: FAILED. Until then its amount keeps
 * counting as pending, so it is never planned twice, and it is never executed.
 *
 * Where the co-signer's signature never expires (EVM, `keepsCosignature`),
 * a signature it gave counts against its limits until the transfer is spent,
 * so a co-signed move is never simply written off. The signature is stored in
 * the move's `signed` before the proposal is broadcast. A NotSent after that
 * keeps the move unconfirmed with its deadline already passed, and an absent
 * move past its deadline is re-broadcast: the same (to, amount, ref) with the
 * stored signature, under a fresh deadline, and the co-signer is not asked
 * again. Only a permanent refusal -- the vault's owner 0 or owner 1 (the
 * co-signer key) or the destination declared, or the destination no longer
 * listed -- marks it FAILED, and its error says the signature still counts
 * (runbook §9.4).
 *
 * A vault whose owner 0 is declared compromised (by two guardians or the
 * admin) is not planned from at all: no
 * request for it ever reaches the co-signer. It is logged once per process.
 *
 * A confirmed move whose execution reverts for a cause that cannot clear --
 * its destination declared or no longer a destination, or its source holding
 * less than its amount with nothing on its way into it -- is cancelled on the
 * chain with owner 0 and becomes CANCELLED with the cause in its error, so it
 * stops counting as pending out, pending in or a refill on its way (audit
 * DE:M-1). The move is marked CANCELLING before the cancel is sent: a cancel
 * whose outcome is unknown is looked up next pass, and a cancelled id reads
 * as spent on the chain, so a move carrying the mark is never executed and
 * never taken for executed. With owner 0 declared the engine cannot cancel:
 * the move stays PROPOSED and `reserve move stuck: <id> <cause>` is logged at
 * most once an hour; the cold key cancels it (runbook).
 *
 * Money goes only into vaults stamped with SettlX's own pair (final review
 * I-1). The admin multisig sets the pair the factory or registry stamps, at
 * once, so a compromised one could have vaults built with two keys it holds,
 * which then need nothing of SettlX to empty. The engine reads every vault's
 * owner 1 and owner 2 from the chain each pass (never from its own records)
 * and compares them with the pair it is configured with (stamped-keys.ts):
 * a vault that does not carry it is never swept, parked or drained into and
 * is never a refill source, whatever its status, and is logged at most once
 * an hour. The driver refuses to open a vault while the factory or registry
 * would stamp another pair, sending nothing; a vault that still comes back
 * with another pair (the keys changed during the build) is recorded
 * QUARANTINED, which no plan ever touches.
 */

export interface VaultRow {
  id: string;
  address: string;
  status: VaultState['status'];
  activeAt: Date;
  replaces: string | null;
}

export interface MoveRow {
  id: string;
  fromVault: string;
  toAddress: string;
  toVault: string | null;
  amount: bigint;
  reason: 'REFILL' | 'ROTATION' | 'SPREAD';
  status: 'PROPOSED' | 'EXECUTED' | 'CANCELLED' | 'FAILED';
  readyAt: Date;
  ref: string;
  signed: string | null;
  /**
   * Proposed, but whether the proposal reached the chain is not known yet.
   * While set, `readyAt` is the deadline after which it can no longer land.
   */
  unconfirmed: boolean;
  /**
   * The engine sent, or is about to send, an on-chain cancel of this move
   * (it can never execute): never executed again, and CANCELLED once the
   * chain shows its id spent. `error` then holds the cause.
   */
  cancelling?: boolean;
  /** Why it failed, was cancelled or did not run yet (the store's marks left out). */
  error?: string | null;
}

/** How a proposal gets the co-signer's signature: one already given, and where to keep a new one. */
export interface Cosignature {
  /** A co-signature already given for exactly this (to, amount, ref): used instead of asking the co-signer again. */
  stored?: string | null;
  /** Called with a new co-signature after the co-signer gave it and before anything is broadcast; it must persist it. */
  keep?(signature: string): Promise<void>;
}

/** Where a destination stands in the registry. */
export type DestinationState = 'listed' | 'declared' | 'unlisted';

/** Where a proposal stands on the chain, looked up by its (to, amount, ref). */
export type Finding =
  | { state: 'pending'; readyAt: Date; signed?: string }
  | { state: 'spent'; id: string }
  | { state: 'absent' };

/** What a rail must be able to do for its reserves. */
export interface ReserveDriver {
  network: string;
  oneOutflowPerVault: boolean;
  /** How long after a proposal is started it may still land on the chain: its deadline. */
  proposalWindowMs: number;
  /**
   * The co-signer's signature never expires on this rail (EVM): once given it
   * counts against the co-signer's limits until the transfer is spent, so a
   * co-signed move is re-broadcast with it rather than written off. False
   * where an authorisation expires within minutes (Stellar).
   */
  keepsCosignature: boolean;
  /** Whether the vault's owner 0 (the one key held here) is declared compromised in the registry (two guardians or the admin). */
  serverKeyDeclared(vault: VaultRow): Promise<boolean>;
  /** Whether the vault's owner 1 (the co-signer key) is declared compromised in the registry: its signature can never be used. */
  cosignerKeyDeclared(vault: VaultRow): Promise<boolean>;
  /** Whether the vault's owner 2 (the cold key) is declared compromised in the registry. */
  coldKeyDeclared(vault: VaultRow): Promise<boolean>;
  /** The pairs SettlX stamps on this rail, from the engine's own configuration (stamped-keys.ts). */
  expectedKeys: ExpectedKeys;
  /** The vault's owner 1 and owner 2 as the chain has them, read where owner 0 is (once: they never change). */
  stampedKeys(vault: VaultRow): Promise<[string, string]>;
  /**
   * Whether the registry still lists the vault as a vault (kind 1), even while
   * its delay runs -- the co-signer's own test for signing a REFILL out of it.
   * False once the vault itself is declared (two guardians or the admin) or the admin removed it:
   * then only a ROTATION may leave it, and nothing may enter it.
   */
  vaultListed(vault: VaultRow): Promise<boolean>;
  /** Whether `to` is still a listed destination, declared compromised, or neither. */
  destinationState(to: string): Promise<DestinationState>;
  hotAddress(): string;
  hotBalance(): Promise<bigint>;
  /** Deposits landed and not yet swept (Sepolia's deposit contract); 0 where deposits land in the hot wallet. */
  inflowBalance(): Promise<bigint>;
  vaultBalance(address: string): Promise<bigint>;
  /**
   * Open a fresh vault: owner 0 is a new key held here; owners 1 and 2 are the
   * co-signer's and the cold key, stamped by the registry. `serverSecret` is
   * owner 0's key, the only one this service ever holds. Returns when it may be used.
   * Throws ForeignStampedKeys, sending nothing, while the factory or registry
   * would stamp a pair that is not one of `expectedKeys`.
   */
  createVault(): Promise<{ address: string; owners: string[]; serverSecret: string; activeAt: Date }>;
  sweep(vault: string, amount: bigint): Promise<string>;
  park(vault: string, amount: bigint): Promise<string>;
  /**
   * Sign as owner 0 with `serverSecret` and obtain the co-signer's signature
   * for `reason` -- or use `cosignature.stored`, never asking again. A new
   * co-signature goes to `cosignature.keep` before anything is broadcast
   * (where it never expires). Throws NotSent when the proposal certainly never
   * reached the chain; any other throw means its outcome is unknown. Nothing
   * may land after `notAfter` (where the chain can bound it).
   */
  proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason'], notAfter?: Date, cosignature?: Cosignature): Promise<{ readyAt: Date; signed?: string; tx?: string }>;
  /** Look a move's proposal up on the chain. */
  findProposal(vault: VaultRow, move: MoveRow): Promise<Finding>;
  executeMove(vault: VaultRow, move: MoveRow): Promise<string>;
  /**
   * Cancel a pending move on the chain, signed by owner 0 with `serverSecret`
   * (EVM `cancel(id, sig)`, Soroban `cancel(owner, id)`). Throws NotSent when
   * the cancel certainly never reached the chain; any other throw leaves its
   * outcome unknown.
   */
  cancelMove(vault: VaultRow, serverSecret: string, move: MoveRow): Promise<string>;
  retire(vault: VaultRow): Promise<void>;
}

export interface ReserveStore {
  vaults(network: string): Promise<VaultRow[]>;
  moves(network: string, status: MoveRow['status']): Promise<MoveRow[]>;
  /** The vault's owner-0 key: the one owner key kept here. */
  serverSecret(vaultId: string): Promise<string>;
  /**
   * Store a new vault (ANNOUNCED, or QUARANTINED: out of every plan) with its
   * owner-0 key, and mark the vault it `replaces`, if any and still ACTIVE or
   * ANNOUNCED, ROTATING in the same transaction: all of it or none.
   */
  addVault(v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null; status?: 'ANNOUNCED' | 'QUARANTINED' }): Promise<string>;
  setVaultStatus(id: string, status: VaultState['status']): Promise<void>;
  /** Delete a retired vault's owner-key rows: nothing is kept for a vault that holds nothing. */
  deleteVaultKeys(vaultId: string): Promise<void>;
  addMove(m: Omit<MoveRow, 'status'> & { network: string }): Promise<void>;
  setMove(id: string, patch: Partial<Pick<MoveRow, 'status' | 'readyAt' | 'signed' | 'unconfirmed' | 'cancelling'>> & { proposeTx?: string; executeTx?: string; error?: string | null }): Promise<void>;
  /** Burned withdrawals on this rail not yet paid. */
  owed(network: string): Promise<bigint>;
}

/** Vaults (network|id) already logged as having a declared owner 0: logged once per process, not every pass. */
const declaredLogged = new Set<string>();
/** Vaults (network|id) already logged as no longer listed: likewise once per process. */
const delistedLogged = new Set<string>();
/** Vaults (network|id) already logged as having a stamped key (owner 1 or 2) declared: likewise once per process. */
const stampedLogged = new Set<string>();
/**
 * Lines that would otherwise repeat every pass -- about a move (stuck, its
 * cancel refused or not looked up, not run yet, draining into a vault with a
 * stamped key declared), a vault whose stamped pair is not SettlX's, or a
 * factory that would stamp one -- by network|kind|id, and when each was last
 * logged: at most once an hour per id and kind.
 */
const moveLogged = new Map<string, number>();
const MOVE_LOG_EVERY_MS = 3600_000;

/** Which stamped keys of a vault are declared, in words. */
const stampedKeys = (o1: boolean, o2: boolean) =>
  [...(o1 ? ['owner 1 (the co-signer key)'] : []), ...(o2 ? ['owner 2 (the cold key)'] : [])].join(' and ');
/**
 * What becomes of the money in a vault with a stamped key declared: with owner
 * 1 declared the co-signer can no longer sign, so only the runbook §4.4 manual
 * drain (owner 0 and the cold key) moves it; with only the cold key declared,
 * owner 0 and the co-signer still sign, and the engine drains it.
 */
const stampedFate = (o1: boolean) => (o1
  ? 'the engine cannot drain it: its money needs the runbook §4.4 manual drain (owner 0 and the cold key)'
  : 'the engine drains it into its replacement (owner 0 and the co-signer still sign; runbook §4.4)');

/** What a co-signed REFILL that can never be broadcast leaves behind (runbook §9.4). */
export const STILL_COUNTED = 'the co-signer still counts the signature until it is spent or the cold-key ceremony uses it';
/** The same for a ROTATION or SPREAD: the co-signer counts refills only, so nothing is held. */
export const NOT_COUNTED = 'the co-signer counts toward no refill limit for a rotation or spread, so it holds no headroom; the signature stays usable by the cold-key ceremony until the id is spent';

export async function reservesTick(
  d: ReserveDriver, s: ReserveStore, policy: Policy, log: (m: string, x?: unknown) => void, now = new Date(),
): Promise<{ done: Action[]; executed: number }> {
  // A QUARANTINED vault carries a stamped pair that is not SettlX's: it is in no plan at all.
  const stored = await s.vaults(d.network);
  const rows = stored.filter((v) => v.status !== 'RETIRED' && v.status !== 'QUARANTINED');
  const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);
  /** Log a line about move or vault `id` at most once an hour per `kind`. */
  const hourly = (kind: string, id: string, line: string, x?: unknown) => {
    const key = `${d.network}|${kind}|${id}`;
    const last = moveLogged.get(key);
    if (last !== undefined && now.getTime() - last < MOVE_LOG_EVERY_MS) return;
    moveLogged.set(key, now.getTime());
    log(line, x);
  };

  /** Why a co-signed move out of `from` to `to` can never be broadcast, or null while it still can. */
  const permanentlyRefused = async (from: VaultRow, to: string): Promise<string | null> => {
    if (await d.serverKeyDeclared(from)) return 'source server key declared';
    if (await d.cosignerKeyDeclared(from)) return 'source co-signer key declared';
    const dest = await d.destinationState(to);
    return dest === 'declared' ? 'destination declared' : dest === 'unlisted' ? 'destination no longer a destination' : null;
  };
  const writeOff = (m: Pick<MoveRow, 'id' | 'reason'>, why: string, cosigned: string, detail?: string) => s.setMove(m.id, {
    unconfirmed: false, status: 'FAILED', signed: cosigned,
    error: `${why}: ${m.reason === 'REFILL' ? STILL_COUNTED : NOT_COUNTED}${detail ? ` (${detail})` : ''}`.slice(0, 500),
  });

  /**
   * Propose a move already recorded (unconfirmed, `readyAt` = `deadline`) and
   * settle its record from the outcome. `stored` is a co-signature already
   * given for it; a new one is kept in the record before it is broadcast.
   * Rethrows the failure once it is recorded.
   */
  const propose = async (from: VaultRow, m: Pick<MoveRow, 'id' | 'toAddress' | 'amount' | 'ref' | 'reason'>, deadline: Date, stored: string | null) => {
    let cosigned = stored;
    const keep = async (signature: string) => {
      cosigned = signature; // known even if storing it fails: the failure below stores it again
      await s.setMove(m.id, { signed: signature });
    };
    try {
      const p = await d.proposeMove(from, await s.serverSecret(from.id), m.toAddress, m.amount, m.ref, m.reason, deadline, { stored, keep });
      await s.setMove(m.id, { unconfirmed: false, readyAt: p.readyAt, signed: p.signed ?? cosigned, proposeTx: p.tx, error: null });
    } catch (e) {
      if (!(e instanceof NotSent)) {
        // It may still land: left unconfirmed for the next pass to look up.
        await s.setMove(m.id, { unconfirmed: true, error: errorText(e), ...(cosigned ? { signed: cosigned } : {}) });
      } else if (!cosigned || !d.keepsCosignature) {
        await s.setMove(m.id, { unconfirmed: false, status: 'FAILED', error: errorText(e) });
      } else {
        // Co-signed and certainly not on the chain: the signature still counts, so it is re-broadcast unless it never can be.
        const why = await permanentlyRefused(from, m.toAddress).catch(() => null);
        if (why) await writeOff(m, why, cosigned, errorText(e));
        else await s.setMove(m.id, { unconfirmed: true, readyAt: now, signed: cosigned, error: `${errorText(e)}; co-signed, re-broadcast next pass`.slice(0, 500) });
      }
      throw e;
    }
  };

  // ---- proposals whose outcome is not known yet --------------------------------
  for (const m of (await s.moves(d.network, 'PROPOSED')).filter((x) => x.unconfirmed)) {
    const from = rows.find((v) => v.id === m.fromVault);
    if (!from) continue;
    try {
      const f = await d.findProposal(from, m);
      if (f.state === 'pending') {
        await s.setMove(m.id, { unconfirmed: false, readyAt: f.readyAt, signed: f.signed ?? m.signed, error: null });
      } else if (f.state === 'spent') {
        await s.setMove(m.id, { unconfirmed: false, status: 'EXECUTED', executeTx: `already-done:${f.id}`, error: null });
      } else if (now.getTime() > m.readyAt.getTime()) {
        if (d.keepsCosignature && m.signed) {
          // Co-signed, and nothing in flight can land any more: broadcast it again, never write it off while it can run.
          const why = await permanentlyRefused(from, m.toAddress);
          if (why) {
            await writeOff(m, why, m.signed);
          } else {
            const deadline = new Date(now.getTime() + d.proposalWindowMs);
            await s.setMove(m.id, { unconfirmed: true, readyAt: deadline, error: 're-broadcasting with the stored co-signature' });
            await propose(from, m, deadline, m.signed)
              .catch((e) => log(`${d.network}: move ${m.id} could not be re-broadcast`, errorText(e)));
          }
        } else {
          await s.setMove(m.id, { unconfirmed: false, status: 'FAILED', error: 'never reached the chain before its deadline' });
        }
      }
    } catch (e) {
      log(`${d.network}: move ${m.id} could not be looked up`, errorText(e));
    }
  }
  const pending = await s.moves(d.network, 'PROPOSED');

  // ---- moves that can never execute: cancelled on the chain -------------------
  /**
   * Why a confirmed move out of `from` can never execute, or null while it
   * still might: the vault re-checks the destination at execution, and moves
   * only what it holds. A source short of the amount can recover only through
   * a transfer on its way into it.
   */
  const stuckCause = async (from: VaultRow, m: MoveRow): Promise<string | null> => {
    const dest = await d.destinationState(m.toAddress);
    if (dest === 'declared') return 'its destination is declared compromised';
    if (dest === 'unlisted') return 'its destination is no longer a destination';
    const held = await d.vaultBalance(from.address);
    if (held >= m.amount) return null;
    const incoming = (await s.moves(d.network, 'PROPOSED')).some((x) => x.toVault === from.id);
    return incoming ? null : `its source holds ${held}, less than its ${m.amount}, and nothing is on its way into it`;
  };
  /**
   * Cancel `m` on the chain with owner 0, recorded CANCELLING first. `again`:
   * an earlier cancel of it may still land, so a refused one keeps the mark.
   */
  const cancelStuck = async (from: VaultRow, m: MoveRow, cause: string, again: boolean) => {
    let declared: boolean;
    try {
      declared = await d.serverKeyDeclared(from);
    } catch (e) {
      log(`${d.network}: move ${m.id} can never execute (${cause}), but whether owner 0 is declared could not be read; not cancelled this pass`, errorText(e));
      return;
    }
    if (declared) {
      // Its owner 0 can no longer cancel: the cold key must (runbook). It keeps counting meanwhile.
      hourly('stuck', m.id, `reserve move stuck: ${m.id} ${cause}`);
      return;
    }
    await s.setMove(m.id, { cancelling: true, error: cause });
    try {
      const tx = await d.cancelMove(from, await s.serverSecret(from.id), m);
      await s.setMove(m.id, { cancelling: false, status: 'CANCELLED', error: `cancelled by the engine (${tx}): ${cause}`.slice(0, 500) });
      log(`${d.network}: move ${m.id} cancelled on the chain: ${cause}`);
    } catch (e) {
      // Certainly not on the chain, and no earlier cancel can land: an ordinary proposed move again.
      if (e instanceof NotSent && !again) await s.setMove(m.id, { cancelling: false, error: `${cause}; its cancel was refused: ${errorText(e)}`.slice(0, 500) });
      hourly('cancel', m.id, `${d.network}: move ${m.id} could not be cancelled (${cause})`, errorText(e));
    }
  };
  /** A move carrying the CANCELLING mark: CANCELLED once its id is spent, the cancel sent again while it is pending. */
  const settleCancel = async (from: VaultRow, m: MoveRow) => {
    const f = await d.findProposal(from, m);
    const cause = m.error ?? 'it could never execute';
    if (f.state === 'spent') {
      await s.setMove(m.id, { cancelling: false, status: 'CANCELLED', error: `cancelled by the engine: ${cause}`.slice(0, 500) });
      log(`${d.network}: move ${m.id} cancelled on the chain: ${cause}`);
    } else if (f.state === 'pending') {
      await cancelStuck(from, m, cause, true);
    } else {
      log(`${d.network}: move ${m.id} is being cancelled, but the chain has no record of it`);
    }
  };

  // ---- moves whose delay has passed ------------------------------------------
  let executed = 0;
  for (const m of pending.filter((x) => !x.unconfirmed && x.readyAt.getTime() <= now.getTime())) {
    const from = rows.find((v) => v.id === m.fromVault);
    if (!from) continue;
    if (m.cancelling) {
      // Never executed: the id our cancel spends must never read as an execution.
      await settleCancel(from, m).catch((e) => hourly('lookup', m.id, `${d.network}: move ${m.id}: its cancel could not be looked up`, errorText(e)));
      continue;
    }
    try {
      const tx = await d.executeMove(from, m);
      await s.setMove(m.id, { status: 'EXECUTED', executeTx: tx, error: null });
      executed++;
    } catch (e) {
      await s.setMove(m.id, { error: errorText(e) });
      // A revert (NotSent) may be for good; any other failure may have executed it, so it is looked at again next pass.
      const cause = e instanceof NotSent
        ? await stuckCause(from, m).catch((x) => { log(`${d.network}: move ${m.id}: could not tell whether it can still execute`, errorText(x)); return null; })
        : null;
      if (cause) await cancelStuck(from, m, cause, false).catch((x) => hourly('cancel', m.id, `${d.network}: move ${m.id}: could not be cancelled`, errorText(x)));
      else hourly('run', m.id, `${d.network}: move ${m.id} could not run yet`, String(e));
    }
  }
  const stillPending = (await s.moves(d.network, 'PROPOSED'));

  // ---- the plan --------------------------------------------------------------
  const vaults: VaultState[] = await Promise.all(rows.map(async (v) => {
    const out = stillPending.filter((m) => m.fromVault === v.id);
    const into = stillPending.filter((m) => m.toVault === v.id);
    // Read before anything out of it is planned, so nothing out of it is ever asked of the co-signer.
    // A failed read is 'unknown': no move out of it this pass (fail closed), but its room is not taken for missing.
    const serverKey = await d.serverKeyDeclared(v).then((declared): VaultState['serverKey'] => {
      const key = `${d.network}|${v.id}`;
      if (declared && !declaredLogged.has(key)) {
        declaredLogged.add(key);
        log(`${d.network}: vault ${v.address} has its owner 0 (the server key) declared compromised; nothing is moved out of or into it, and the co-signer is not asked (runbook §4.2)`);
      }
      return declared ? 'declared' : 'healthy';
    }, (e): VaultState['serverKey'] => {
      log(`${d.network}: vault ${v.address}: could not read whether its owner 0 is declared; nothing moves out of or into it this pass`, errorText(e));
      return 'unknown';
    });
    // Likewise the listing: a delisted vault is never a refill source nor a home for money (the co-signer and the chain refuse both);
    // it is emptied by ROTATION into a replacement. A failed read is 'unknown': no refill out, nothing in, no replacement this pass.
    const listed = await d.vaultListed(v).then((yes): VaultState['listed'] => {
      const key = `${d.network}|${v.id}`;
      if (!yes && !delistedLogged.has(key)) {
        delistedLogged.add(key);
        log(`${d.network}: vault ${v.address} is no longer listed in the registry (declared or removed); no refill out of it and nothing into it, and the engine empties it into a replacement by ROTATION (runbook §4.2)`);
      }
      return yes ? 'listed' : 'delisted';
    }, (e): VaultState['listed'] => {
      log(`${d.network}: vault ${v.address}: could not read whether the registry still lists it; no refill out of it and nothing into it this pass`, errorText(e));
      return 'unknown';
    });
    // And its stamped keys, owner 1 (the co-signer's) and owner 2 (the cold key), which only the admin declares (runbook §4.4):
    // either declared, the vault is no refill source and no home for money, and is replaced. A failed read is 'unknown' for both.
    const stamped = await Promise.all([d.cosignerKeyDeclared(v), d.coldKeyDeclared(v)]).then(([o1, o2]) => {
      const key = `${d.network}|${v.id}`;
      if ((o1 || o2) && !stampedLogged.has(key)) {
        stampedLogged.add(key);
        log(`${d.network}: vault ${v.address} has ${stampedKeys(o1, o2)} declared compromised; no refill out of it and nothing into it, and the engine replaces it; ${stampedFate(o1)}`);
      }
      return { owner1Declared: o1, owner2Declared: o2 };
    }, (e) => {
      log(`${d.network}: vault ${v.address}: could not read whether its co-signer key or cold key is declared; nothing out of it or into it this pass`, errorText(e));
      return { owner1Declared: 'unknown' as const, owner2Declared: 'unknown' as const };
    });
    // And whether those two keys are SettlX's at all, read from the chain every pass, whatever the records say
    // or the vault's status: two keys the multisig chose would be two of its three owners (final review I-1).
    const stampedPair = await d.stampedKeys(v).then(([o1, o2]): VaultState['stampedPair'] => {
      const pair = classifyStamped(d.expectedKeys, o1, o2);
      if (pair === 'ours') return pair;
      hourly('foreign', v.id, foreignVaultLine(d.network, v.id, v.address, o1, o2, pair === 'foreign'));
      return pair;
    }, (e): VaultState['stampedPair'] => {
      log(`${d.network}: vault ${v.address}: could not read its stamped keys (owner 1, owner 2); nothing out of it or into it this pass`, errorText(e));
      return 'unknown';
    });
    return {
      id: v.id, status: v.status, balance: await d.vaultBalance(v.address), activeAt: v.activeAt, replaces: v.replaces,
      pendingOut: out.reduce((t, m) => t + m.amount, 0n), pendingIn: into.reduce((t, m) => t + m.amount, 0n),
      hasPendingOut: out.length > 0, serverKey, listed, ...stamped, stampedPair,
    };
  }));
  const state: RailState = {
    hot: await d.hotBalance(), inflow: await d.inflowBalance(), owed: await s.owed(d.network),
    refillsPending: stillPending.filter((m) => m.reason === 'REFILL').reduce((t, m) => t + m.amount, 0n),
    vaults, now,
  };
  // Money in a vault the engine cannot move (QUARANTINED, or a stamped pair that is not SettlX's, or unread) is no reserve:
  // the report and the rail limits leave it out of what is held, and it is said here, at most once an hour per network.
  // A QUARANTINED vault is in no plan, so its balance is read here, and a read that fails leaves it out of this pass's line.
  const atRisk = [
    ...vaults.filter((v) => !isMovable(v.status, v.stampedPair ?? 'ours')).map((v) => ({ id: v.id, balance: v.balance })),
    ...await Promise.all(stored.filter((v) => v.status === 'QUARANTINED').map(async (v) => ({
      id: v.id,
      balance: await d.vaultBalance(v.address).catch((e) => {
        hourly('atrisk-read', v.id, `${d.network}: vault ${v.address}: could not read the balance of a QUARANTINED vault`, errorText(e));
        return 0n;
      }),
    }))),
  ].filter((v) => v.balance > 0n);
  if (atRisk.length) {
    const total = atRisk.reduce((t, v) => t + v.balance, 0n);
    // Keyed on which vaults are at risk, so a vault that newly is says so at once, while an unchanged set repeats hourly.
    hourly('at-risk', atRisk.map((v) => v.id).sort().join(','), atRiskLine(d.network, ethers.formatUnits(total, policy.decimals), atRisk.map((v) => v.id)));
  }
  // A drain proposed into a vault before its stamped key was declared still lands there (the vault is listed):
  // say where that money ends up, and what it takes to get it out.
  for (const m of stillPending.filter((x) => x.reason === 'ROTATION' && x.toVault)) {
    const into = vaults.find((v) => v.id === m.toVault);
    if (!into || (into.owner1Declared !== true && into.owner2Declared !== true)) continue;
    const at = rows.find((r) => r.id === into.id)?.address ?? into.id;
    hourly('into', m.id, `${d.network}: move ${m.id} drains ${m.amount} into vault ${at}, which has ${stampedKeys(into.owner1Declared === true, into.owner2Declared === true)} declared compromised; once it lands, ${stampedFate(into.owner1Declared === true)}`);
  }
  const actions = planReserves(state, { ...policy, oneOutflowPerVault: d.oneOutflowPerVault });

  const done: Action[] = [];
  for (const a of actions) {
    try {
      const v = 'vaultId' in a ? rows.find((r) => r.id === a.vaultId) : undefined;
      switch (a.kind) {
        case 'activate':
          await s.setVaultStatus(a.vaultId, 'ACTIVE');
          break;
        case 'sweep':
          await d.sweep(v!.address, a.amount);
          break;
        case 'park':
          await d.park(v!.address, a.amount);
          break;
        case 'refill':
        case 'drain': {
          const to = a.kind === 'refill' ? d.hotAddress() : rows.find((r) => r.id === a.toVaultId)!.address;
          const ref = `0x${randomBytes(32).toString('hex')}`;
          // Recorded first, unconfirmed: a transfer proposed on the chain must never be one no record knows of.
          const id = randomUUID();
          const deadline = new Date(now.getTime() + d.proposalWindowMs);
          const reason = a.kind === 'refill' ? 'REFILL' : 'ROTATION';
          await s.addMove({
            id, network: d.network, fromVault: v!.id, toAddress: to, toVault: a.kind === 'drain' ? a.toVaultId : null,
            amount: a.amount, reason, readyAt: deadline, ref, signed: null, unconfirmed: true,
          });
          await propose(v!, { id, toAddress: to, amount: a.amount, ref, reason }, deadline, null);
          break;
        }
        case 'newVault': {
          const nv = await d.createVault();
          if (!isSettlxPair(d.expectedKeys, nv.owners[1] ?? '', nv.owners[2] ?? '')) {
            // The keys changed between the driver's check and the build. Kept, with its owner-0 key (which can
            // cancel a transfer out of it), but QUARANTINED: in no plan, and replacing nothing.
            const id = await s.addVault({ network: d.network, ...nv, replaces: null, status: 'QUARANTINED' });
            log(quarantinedVaultLine(d.network, id, nv.address, nv.owners[1] ?? '', nv.owners[2] ?? ''));
            continue;
          }
          // One write: the replacement stored and the vault it replaces ROTATING together, so a failure between
          // the two can never leave an old vault ACTIVE beside a replacement that stops it being replaced (DE:L-1).
          await s.addVault({ network: d.network, ...nv, replaces: a.replaces });
          break;
        }
        case 'retire':
          await d.retire(v!);
          await s.setVaultStatus(a.vaultId, 'RETIRED');
          // Planned only for an empty vault with nothing pending, and only after the chain retired it:
          // its owner-0 key has nothing left to sign (custody-check.ts expects no rows for a retired vault).
          await s.deleteVaultKeys(a.vaultId);
          break;
      }
      done.push(a);
    } catch (e) {
      // One action failing does not stop the others; the next pass plans again.
      if (e instanceof ForeignStampedKeys) hourly('keys', 'factory', e.message);
      else log(`${d.network}: ${a.kind} failed`, String((e as Error)?.message ?? e).slice(0, 300));
    }
  }
  return { done, executed };
}
